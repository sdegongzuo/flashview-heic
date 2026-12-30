import { App, ItemView, Notice, Platform, TFile, WorkspaceLeaf, setIcon } from 'obsidian';
import { getMessages } from '../i18n';
import { formatBytesCompact } from './batch-utils';
import { confirmDialog } from './modals';

export const VIEW_TYPE_IMAGE_LIBRARY = 'flashview-image-library';

const LIBRARY_IMAGE_EXTS = new Set([
    'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif', 'ico', 'jfif', 'tif', 'tiff', 'heic', 'heif', 'hif'
]);

export type LibraryFilter = 'all' | 'unused';

/**
 * Safety gate run right before trashing a selected image. The link index must
 * be resolved and the freshly re-read reference count must be zero; otherwise
 * the image is skipped ("skip-referenced") or reported missing.
 */
/** Extracts the vault path from a thumbnail cache key (`path|mtime|size`). Paths may contain `|`. */
export function thumbPathFromKey(key: string): string {
    const sizeSep = key.lastIndexOf('|');
    if (sizeSep < 0) return key;
    const mtimeSep = key.lastIndexOf('|', sizeSep - 1);
    if (mtimeSep < 0) return key;
    return key.slice(0, mtimeSep);
}

export function canTrashImage(
    indexReady: boolean,
    exists: boolean,
    referenceCount: number
): 'trash' | 'skip-referenced' | 'missing' {
    if (!exists) return 'missing';
    if (!indexReady || referenceCount > 0) return 'skip-referenced';
    return 'trash';
}

/**
 * Tracks whether Obsidian's link index is safe to use for unused-image
 * deletion. Readiness from the initial cache coverage check (or a 'resolved'
 * event) is invalidated whenever a Markdown note changes; it only becomes
 * ready again after the next 'resolved' event, so stale resolvedLinks can
 * never authorize a delete.
 */
export class LinkIndexState {
    private resolved = false;
    private dirty = false;

    /** A Markdown note changed (create / modify / delete / rename / cache update). */
    invalidate(): void {
        this.dirty = true;
    }

    /** Obsidian finished resolving links after the last change. */
    markResolved(): void {
        this.dirty = false;
        this.resolved = true;
    }

    isReady(app: App): boolean {
        if (this.dirty) return false;
        if (this.resolved) return true;
        const cache = app.metadataCache;
        const resolvedLinks = cache?.resolvedLinks ?? {};
        const markdownFiles = app.vault.getMarkdownFiles();
        if (markdownFiles.length === 0) {
            this.resolved = true;
            return true;
        }
        // The cache exposes an entry (possibly empty) for every Markdown file once resolved.
        if (Object.keys(resolvedLinks).length > 0 && markdownFiles.every(f => Object.prototype.hasOwnProperty.call(resolvedLinks, f.path))) {
            this.resolved = true;
            return true;
        }
        return false;
    }
}

function isMarkdownFile(file: { extension?: string; name?: string } | null | undefined): boolean {
    const ext = file?.extension ?? (file?.name ?? '').split('.').pop() ?? '';
    return ext.toLowerCase() === 'md';
}

function isMarkdownPath(path: string): boolean {
    return path.toLowerCase().endsWith('.md');
}

export interface TrashUnreferencedDeps {
    /** Re-checks whether the link index is resolved; called before every file. */
    refreshIndex: () => boolean;
    /** Re-reads the live reference count for one path (never a cached map). */
    countReferences: (path: string) => number;
    /** Returns the current vault file only when it is still the same object. */
    getExisting: (path: string) => TFile | null;
    trash: (file: TFile) => Promise<void>;
}

export interface TrashUnreferencedResult {
    trashed: TFile[];
    failedPaths: string[];
    skippedPaths: string[];
}

/**
 * Trashes selected images one by one. Index readiness and the live reference
 * count are re-read before every delete, because awaiting one trashFile() may
 * let a note reference another selected image meanwhile.
 */
export async function trashUnreferencedImages(
    files: TFile[],
    deps: TrashUnreferencedDeps
): Promise<TrashUnreferencedResult> {
    const result: TrashUnreferencedResult = { trashed: [], failedPaths: [], skippedPaths: [] };
    for (const file of files) {
        const indexReady = deps.refreshIndex();
        const existing = deps.getExisting(file.path);
        const decision = canTrashImage(indexReady, existing !== null, deps.countReferences(file.path));
        if (decision === 'missing') {
            result.failedPaths.push(file.path);
            continue;
        }
        if (decision === 'skip-referenced' || !existing) {
            result.skippedPaths.push(file.path);
            continue;
        }
        try {
            await deps.trash(existing);
            result.trashed.push(file);
        } catch {
            result.failedPaths.push(file.path);
        }
    }
    return result;
}
type LibrarySort = 'newest' | 'oldest' | 'largest' | 'name';

export interface ImageLibraryHost {
    app: App;
    resolveThumb(file: TFile): Promise<string | null>;
    openInLightbox(file: TFile): void;
    openBatch(files: TFile[]): void;
    onClosed?: () => void;
}

export interface ImageLibraryPreset {
    filter?: LibraryFilter;
    query?: string;
}

const THUMB_CONCURRENCY = Platform.isMobileApp ? 1 : 2;
const MAX_THUMB_CACHE = Platform.isMobileApp ? 60 : 120;

interface ThumbJob {
    file: TFile;
    imgBox: HTMLElement;
    token: number;
    mtime: number;
    size: number;
}

export class ImageLibraryView extends ItemView {
    private allFiles: TFile[] = [];
    private shownFiles: TFile[] = [];
    private unusedMap = new Map<string, boolean>();
    private selected = new Set<string>();
    private thumbCache = new Map<string, string>();
    private query = '';
    private filter: LibraryFilter = 'all';
    private sort: LibrarySort = 'newest';
    private refreshTimer: number | null = null;
    private searchTimer: number | null = null;
    private observer: IntersectionObserver | null = null;
    private unloadObserver: IntersectionObserver | null = null;
    private activeThumbBoxes = new Set<HTMLElement>();
    private sentinelObserver: IntersectionObserver | null = null;
    private renderedCount = 0;
    private static readonly PAGE_SIZE = 60;
    private loadQueue: ThumbJob[] = [];
    private activeLoads = 0;
    private renderToken = 0;
    /** Link index gate: invalidated by Markdown changes, restored only on 'resolved'. */
    private indexState = new LinkIndexState();
    /** Cached result of indexState.isReady() for render/delete checks. */
    private indexReady = false;
    private linksVersion = 0;
    private deleting = false;

    private countEl: HTMLElement | null = null;
    private selectedEl: HTMLElement | null = null;
    private gridEl: HTMLElement | null = null;
    private searchInput: HTMLInputElement | null = null;
    private filterSelect: HTMLSelectElement | null = null;
    private sortSelect: HTMLSelectElement | null = null;
    private deleteBtn: HTMLButtonElement | null = null;
    private batchBtn: HTMLButtonElement | null = null;
    private selectAllBtn: HTMLButtonElement | null = null;
    private clearBtn: HTMLButtonElement | null = null;
    private bodyEl: HTMLElement | null = null;

    constructor(leaf: WorkspaceLeaf, private host: ImageLibraryHost) {
        super(leaf);
    }

    getViewType(): string {
        return VIEW_TYPE_IMAGE_LIBRARY;
    }

    getDisplayText(): string {
        return getMessages().libraryTitle;
    }

    getIcon(): string {
        return 'images';
    }

    async onOpen(): Promise<void> {
        this.buildUi();
        const vault = this.host.app.vault;
        const invalidateIndex = (): void => {
            this.indexState.invalidate();
            this.indexReady = false;
            this.linksVersion++;
            this.scheduleRefresh();
        };
        this.registerEvent(vault.on('create', file => {
            if (isMarkdownFile(file)) invalidateIndex();
            if (file instanceof TFile && this.isImageFile(file)) this.scheduleRefresh();
        }));
        this.registerEvent(vault.on('delete', file => {
            if (isMarkdownFile(file)) invalidateIndex();
            if (file instanceof TFile && this.isImageFile(file)) {
                this.selected.delete(file.path);
                this.invalidateThumbs(file.path);
                this.scheduleRefresh();
            }
        }));
        this.registerEvent(vault.on('rename', (file, oldPath) => {
            if (isMarkdownFile(file) || isMarkdownPath(oldPath)) invalidateIndex();
            if (file instanceof TFile && this.isImageFile(file)) {
                if (this.selected.delete(oldPath)) this.selected.add(file.path);
                this.invalidateThumbs(oldPath);
                this.scheduleRefresh();
            }
        }));
        this.registerEvent(vault.on('modify', file => {
            if (isMarkdownFile(file)) invalidateIndex();
            if (file instanceof TFile && this.isImageFile(file)) {
                this.invalidateThumbs(file.path);
                this.scheduleRefresh();
            }
        }));
        this.registerEvent(this.host.app.metadataCache.on('changed', file => {
            if (isMarkdownFile(file)) invalidateIndex();
        }));
        this.registerEvent(this.host.app.metadataCache.on('resolved', () => {
            this.indexState.markResolved();
            this.indexReady = true;
            this.linksVersion++;
            this.scheduleRefresh();
        }));
        this.refresh();
    }

    async onClose(): Promise<void> {
        if (this.refreshTimer !== null) {
            window.clearTimeout(this.refreshTimer);
            this.refreshTimer = null;
        }
        if (this.searchTimer !== null) {
            window.clearTimeout(this.searchTimer);
            this.searchTimer = null;
        }
        this.renderToken++;
        this.teardownLoads();
        this.thumbCache.clear();
        this.selected.clear();
        this.unusedMap.clear();
        this.allFiles = [];
        this.shownFiles = [];
        this.contentEl.empty();
        this.host.onClosed?.();
    }

    /** Applies a preset filter/query (used by the "clean up unused images" command). */
    applyPreset(preset: ImageLibraryPreset): void {
        if (preset.filter) this.filter = preset.filter;
        if (preset.query !== undefined) this.query = preset.query;
        if (this.filterSelect) this.filterSelect.value = this.filter;
        if (this.searchInput) this.searchInput.value = this.query;
        this.shownFiles = this.computeShown();
        this.pruneSelectionToShown();
        this.refresh();
    }

    private isImageFile(file: TFile): boolean {
        return LIBRARY_IMAGE_EXTS.has(file.extension.toLowerCase());
    }

    private thumbKey(file: TFile): string {
        return `${file.path}|${file.stat.mtime}|${file.stat.size}`;
    }

    private getCachedThumb(file: TFile): string | undefined {
        const key = this.thumbKey(file);
        const cached = this.thumbCache.get(key);
        if (cached === undefined) return undefined;
        // Move to the end so the Map behaves as an LRU list.
        this.thumbCache.delete(key);
        this.thumbCache.set(key, cached);
        return cached;
    }

    private setCachedThumb(file: TFile, url: string): void {
        const key = this.thumbKey(file);
        if (this.thumbCache.has(key)) this.thumbCache.delete(key);
        this.thumbCache.set(key, url);
        while (this.thumbCache.size > MAX_THUMB_CACHE) {
            const oldest = this.thumbCache.keys().next();
            if (oldest.done) break;
            this.thumbCache.delete(oldest.value);
        }
    }

    private invalidateThumbs(path: string): void {
        for (const key of [...this.thumbCache.keys()]) {
            if (thumbPathFromKey(key) === path) this.thumbCache.delete(key);
        }
    }

    private scheduleRefresh(): void {
        if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
        this.refreshTimer = window.setTimeout(() => {
            this.refreshTimer = null;
            this.refresh();
        }, 350);
    }

    private detectIndexReady(): boolean {
        this.indexReady = this.indexState.isReady(this.host.app);
        return this.indexReady;
    }

    /** Builds reference counts for every target path in a single pass over resolvedLinks. */
    private buildBacklinkCounts(): Map<string, number> {
        const counts = new Map<string, number>();
        const resolved = this.host.app.metadataCache?.resolvedLinks ?? {};
        for (const targets of Object.values(resolved)) {
            if (!targets) continue;
            for (const [target, n] of Object.entries(targets)) {
                if (!n || n <= 0) continue;
                counts.set(target, (counts.get(target) ?? 0) + n);
            }
        }
        return counts;
    }

    private buildUi(): void {
        const msg = getMessages();
        const root = this.contentEl;
        root.empty();
        root.addClass('flashview-library');

        const header = root.createDiv({ cls: 'flashview-library-header' });
        const titleWrap = header.createDiv({ cls: 'flashview-library-title-wrap' });
        titleWrap.createSpan({ cls: 'flashview-library-title', text: msg.libraryTitle });
        this.countEl = titleWrap.createSpan({ cls: 'flashview-library-count', attr: { 'aria-live': 'polite' } });
        this.selectedEl = header.createSpan({ cls: 'flashview-library-selected', attr: { 'aria-live': 'polite' } });

        const toolbar = root.createDiv({ cls: 'flashview-library-toolbar' });

        const searchWrap = toolbar.createDiv({ cls: 'flashview-library-search' });
        setIcon(searchWrap.createSpan({ cls: 'flashview-library-search-icon' }), 'search');
        const searchInput = searchWrap.createEl('input', {
            cls: 'flashview-library-search-input',
            attr: {
                type: 'search',
                placeholder: msg.librarySearchPlaceholder,
                'aria-label': msg.librarySearchPlaceholder
            }
        });
        searchInput.value = this.query;
        searchInput.addEventListener('input', () => {
            if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
            const value = searchInput.value;
            this.searchTimer = window.setTimeout(() => {
                this.searchTimer = null;
                this.query = value;
                this.shownFiles = this.computeShown();
                this.pruneSelectionToShown();
                this.render();
            }, 140);
        });
        this.searchInput = searchInput;

        const filterSelect = toolbar.createEl('select', {
            cls: 'dropdown flashview-library-select',
            attr: { 'aria-label': msg.libraryFilterLabel }
        });
        filterSelect.createEl('option', { text: msg.libraryFilterAll, value: 'all' });
        filterSelect.createEl('option', { text: msg.libraryFilterUnused, value: 'unused' });
        filterSelect.value = this.filter;
        filterSelect.addEventListener('change', () => {
            this.filter = filterSelect.value === 'unused' ? 'unused' : 'all';
            this.shownFiles = this.computeShown();
            this.pruneSelectionToShown();
            this.render();
        });
        this.filterSelect = filterSelect;

        const sortSelect = toolbar.createEl('select', {
            cls: 'dropdown flashview-library-select',
            attr: { 'aria-label': msg.librarySortLabel }
        });
        sortSelect.createEl('option', { text: msg.librarySortNewest, value: 'newest' });
        sortSelect.createEl('option', { text: msg.librarySortOldest, value: 'oldest' });
        sortSelect.createEl('option', { text: msg.librarySortLargest, value: 'largest' });
        sortSelect.createEl('option', { text: msg.librarySortName, value: 'name' });
        sortSelect.value = this.sort;
        sortSelect.addEventListener('change', () => {
            const value = sortSelect.value;
            this.sort = value === 'oldest' || value === 'largest' || value === 'name' ? value : 'newest';
            this.render();
        });
        this.sortSelect = sortSelect;

        const actions = toolbar.createDiv({ cls: 'flashview-library-actions' });

        const refreshBtn = this.iconButton(actions, 'refresh-cw', msg.libraryRefresh, () => this.refresh());
        refreshBtn.addClass('flashview-library-icon-btn');

        this.selectAllBtn = actions.createEl('button', { cls: 'flashview-library-btn', text: msg.librarySelectAll, attr: { type: 'button' } });
        this.selectAllBtn.addEventListener('click', () => {
            for (const file of this.shownFiles) this.selected.add(file.path);
            this.updateSelectionState();
            this.syncTileSelection();
        });

        this.clearBtn = actions.createEl('button', { cls: 'flashview-library-btn', text: msg.libraryClearSelection, attr: { type: 'button' } });
        this.clearBtn.addEventListener('click', () => {
            this.selected.clear();
            this.updateSelectionState();
            this.syncTileSelection();
        });

        this.batchBtn = actions.createEl('button', { cls: 'flashview-library-btn mod-cta', text: msg.libraryBatchSelected, attr: { type: 'button' } });
        this.batchBtn.addEventListener('click', () => {
            const files = this.selectedFiles();
            if (files.length === 0) return;
            this.host.openBatch(files);
        });

        this.deleteBtn = actions.createEl('button', { cls: 'flashview-library-btn mod-warning', text: msg.libraryDeleteSelected, attr: { type: 'button' } });
        this.deleteBtn.addEventListener('click', () => { void this.deleteSelected(); });

        this.bodyEl = root.createDiv({ cls: 'flashview-library-body' });
    }

    private iconButton(parent: HTMLElement, icon: string, label: string, onClick: () => void): HTMLButtonElement {
        const btn = parent.createEl('button', {
            cls: 'clickable-icon flashview-library-icon-btn',
            attr: { type: 'button', 'aria-label': label, title: label }
        });
        setIcon(btn, icon);
        btn.addEventListener('click', onClick);
        return btn;
    }

    private pruneSelectionToShown(): void {
        const shown = new Set(this.shownFiles.map(f => f.path));
        for (const path of [...this.selected]) {
            if (!shown.has(path)) this.selected.delete(path);
        }
    }

    private refresh(): void {
        if (!this.bodyEl) return;
        const vault = this.host.app.vault;
        this.allFiles = vault.getFiles().filter(f => this.isImageFile(f));
        this.detectIndexReady();
        const counts = this.buildBacklinkCounts();
        this.unusedMap.clear();
        for (const file of this.allFiles) {
            // Unused is a candidate flag only: it requires a resolved link index.
            this.unusedMap.set(file.path, this.indexReady && (counts.get(file.path) ?? 0) === 0);
        }
        const validPaths = new Set(this.allFiles.map(f => f.path));
        for (const path of [...this.selected]) {
            if (!validPaths.has(path)) this.selected.delete(path);
        }
        for (const key of [...this.thumbCache.keys()]) {
            if (!validPaths.has(thumbPathFromKey(key))) this.thumbCache.delete(key);
        }
        this.render();
    }

    private computeShown(): TFile[] {
        const query = this.query.trim().toLowerCase();
        const list = this.allFiles.filter(file => {
            if (this.filter === 'unused' && !this.unusedMap.get(file.path)) return false;
            if (query && !file.path.toLowerCase().includes(query)) return false;
            return true;
        });
        const byName = (a: TFile, b: TFile) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
        switch (this.sort) {
            case 'oldest':
                list.sort((a, b) => (a.stat.mtime - b.stat.mtime) || byName(a, b));
                break;
            case 'largest':
                list.sort((a, b) => (b.stat.size - a.stat.size) || byName(a, b));
                break;
            case 'name':
                list.sort(byName);
                break;
            default:
                list.sort((a, b) => (b.stat.mtime - a.stat.mtime) || byName(a, b));
                break;
        }
        return list;
    }

    private render(): void {
        if (!this.bodyEl) return;
        const msg = getMessages();
        this.renderToken++;
        this.teardownLoads();
        this.shownFiles = this.computeShown();
        this.pruneSelectionToShown();

        const totalSize = this.shownFiles.reduce((sum, f) => sum + (f.stat.size || 0), 0);
        this.countEl?.setText(`${msg.libraryCount(this.shownFiles.length, this.allFiles.length)} · ${formatBytesCompact(totalSize)}`);
        this.updateSelectionState();

        const body = this.bodyEl;
        body.empty();

        if (this.filter === 'unused') {
            body.createDiv({
                cls: 'flashview-modal-note flashview-library-unused-note',
                text: this.indexReady ? msg.libraryUnusedNote : msg.libraryIndexing
            });
        }

        if (this.shownFiles.length === 0) {
            if (this.filter === 'unused' && !this.indexReady) return;
            const hasFilter = this.filter !== 'all' || this.query.trim().length > 0;
            if (hasFilter && this.allFiles.length > 0) {
                const empty = body.createDiv({ cls: 'flashview-library-empty' });
                empty.createDiv({ cls: 'flashview-library-empty-text', text: msg.libraryNoMatch });
                const clearBtn = empty.createEl('button', {
                    cls: 'flashview-library-btn flashview-library-empty-btn',
                    text: msg.libraryClearFilter,
                    attr: { type: 'button' }
                });
                clearBtn.addEventListener('click', () => {
                    this.query = '';
                    this.filter = 'all';
                    if (this.searchInput) this.searchInput.value = '';
                    if (this.filterSelect) this.filterSelect.value = 'all';
                    this.shownFiles = this.computeShown();
                    this.pruneSelectionToShown();
                    this.render();
                });
            } else {
                body.createDiv({ cls: 'flashview-library-empty', text: msg.libraryEmpty });
            }
            return;
        }

        const grid = body.createDiv({ cls: 'flashview-library-grid' });
        this.gridEl = grid;
        this.renderedCount = 0;
        const token = this.renderToken;
        const pending = new Map<Element, { file: TFile; imgBox: HTMLElement }>();
        const boxFiles = new Map<HTMLElement, TFile>();
        const unloadedBoxes = new WeakSet<HTMLElement>();
        const root = this.bodyEl;

        if (typeof IntersectionObserver !== 'undefined') {
            this.observer = new IntersectionObserver(entries => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) continue;
                    const data = pending.get(entry.target);
                    if (!data) continue;
                    pending.delete(entry.target);
                    this.observer?.unobserve(entry.target);
                    if (!data.imgBox.querySelector('img')) {
                        this.enqueueThumb(data.file, data.imgBox, token);
                    }
                }
            }, { root, rootMargin: '320px 0px' });

            // Drop decoded <img> elements once cards scroll more than ~2-3 screens away,
            // keeping only a lightweight placeholder; remount when they approach again.
            this.unloadObserver = new IntersectionObserver(entries => {
                if (token !== this.renderToken) return;
                const farBoxes = new Set<HTMLElement>();
                for (const entry of entries) {
                    const box = entry.target as HTMLElement;
                    const file = boxFiles.get(box);
                    if (!file) continue;
                    if (entry.isIntersecting) {
                        if (unloadedBoxes.has(box) && !box.querySelector('img')) {
                            const cached = this.getCachedThumb(file);
                            if (cached) this.mountThumb(box, cached, file.name, file);
                            else this.enqueueThumb(file, box, token);
                        }
                    } else {
                        if (!pending.has(box)) unloadedBoxes.add(box);
                        farBoxes.add(box);
                        box.querySelectorAll('img').forEach(img => {
                            img.removeAttribute('src');
                            img.remove();
                        });
                        if (!box.querySelector('.flashview-library-thumb-placeholder')) {
                            box.createSpan({ cls: 'flashview-library-thumb-placeholder', text: file.extension.toUpperCase() });
                        }
                    }
                }
                if (farBoxes.size > 0) {
                    this.loadQueue = this.loadQueue.filter(j => !farBoxes.has(j.imgBox));
                }
            }, { root, rootMargin: '1200px 0px' });
        }

        const sentinel = body.createDiv({ cls: 'flashview-library-sentinel' });

        const appendBatch = () => {
            if (token !== this.renderToken || !grid.isConnected) return;
            const start = this.renderedCount;
            const end = Math.min(this.shownFiles.length, start + ImageLibraryView.PAGE_SIZE);
            for (let i = start; i < end; i++) {
                const file = this.shownFiles[i];
                const isSelected = this.selected.has(file.path);
                const tile = grid.createDiv({
                    cls: `flashview-library-tile${isSelected ? ' is-selected' : ''}`,
                    attr: { 'data-path': file.path }
                });

                const check = tile.createEl('input', {
                    cls: 'flashview-library-check',
                    attr: { type: 'checkbox', 'aria-label': file.name }
                });
                check.checked = isSelected;
                check.addEventListener('click', event => event.stopPropagation());
                check.addEventListener('change', () => {
                    if (check.checked) this.selected.add(file.path);
                    else this.selected.delete(file.path);
                    tile.toggleClass('is-selected', check.checked);
                    this.updateSelectionState();
                });

                const thumbBox = tile.createEl('button', {
                    cls: 'flashview-library-thumb',
                    attr: { type: 'button', title: file.name, 'aria-label': file.name }
                });
                thumbBox.addEventListener('click', () => this.host.openInLightbox(file));

                boxFiles.set(thumbBox, file);
                const cached = this.getCachedThumb(file);
                if (cached) {
                    this.mountThumb(thumbBox, cached, file.name, file);
                    this.unloadObserver?.observe(thumbBox);
                } else {
                    thumbBox.createSpan({ cls: 'flashview-library-thumb-placeholder', text: file.extension.toUpperCase() });
                    if (this.observer) {
                        pending.set(thumbBox, { file, imgBox: thumbBox });
                        this.observer.observe(thumbBox);
                    }
                    if (this.unloadObserver) {
                        this.unloadObserver.observe(thumbBox);
                    } else {
                        this.enqueueThumb(file, thumbBox, token);
                    }
                }

                if (this.unusedMap.get(file.path)) {
                    tile.createSpan({ cls: 'flashview-library-badge', text: msg.libraryUnusedBadge });
                }

                const caption = tile.createDiv({ cls: 'flashview-library-caption' });
                caption.createSpan({ cls: 'flashview-library-name', text: file.name, attr: { title: file.path } });
                caption.createSpan({ cls: 'flashview-library-meta', text: `${file.extension.toUpperCase()} · ${formatBytesCompact(file.stat.size)}` });
            }
            this.renderedCount = end;
            if (this.renderedCount >= this.shownFiles.length) {
                this.sentinelObserver?.disconnect();
                this.sentinelObserver = null;
                sentinel.remove();
            }
        };

        appendBatch();

        if (this.renderedCount < this.shownFiles.length && typeof IntersectionObserver !== 'undefined') {
            this.sentinelObserver = new IntersectionObserver(entries => {
                if (entries.some(e => e.isIntersecting)) {
                    appendBatch();
                }
            }, { root, rootMargin: '600px 0px' });
            this.sentinelObserver.observe(sentinel);
        }
    }

    private enqueueThumb(file: TFile, imgBox: HTMLElement, token: number): void {
        if (!imgBox.isConnected || imgBox.querySelector('img')) return;
        if (this.activeThumbBoxes.has(imgBox) || this.loadQueue.some(j => j.imgBox === imgBox)) return;
        this.loadQueue.push({ file, imgBox, token, mtime: file.stat.mtime, size: file.stat.size });
        this.pumpThumbs();
    }

    private pumpThumbs(): void {
        while (this.activeLoads < THUMB_CONCURRENCY && this.loadQueue.length > 0) {
            const job = this.loadQueue.shift();
            if (!job) return;
            if (job.token !== this.renderToken) continue;
            if (!job.imgBox.isConnected || job.imgBox.querySelector('img')) continue;
            if (job.file.stat.mtime !== job.mtime || job.file.stat.size !== job.size) continue;
            const cached = this.getCachedThumb(job.file);
            if (cached) {
                this.mountThumb(job.imgBox, cached, job.file.name, job.file);
                continue;
            }
            this.activeLoads++;
            this.activeThumbBoxes.add(job.imgBox);
            void this.host.resolveThumb(job.file)
                .then(url => {
                    if (!url) return;
                    // Check render token and file identity BEFORE writing to the cache,
                    // so a task finishing after onClose() cannot repopulate it.
                    if (job.token !== this.renderToken) return;
                    if (job.file.stat.mtime !== job.mtime || job.file.stat.size !== job.size) return;
                    if (this.host.app.vault.getAbstractFileByPath(job.file.path) !== job.file) return;
                    this.setCachedThumb(job.file, url);
                    // Only mount if the card is still near the viewport (or no unload observer).
                    if (job.imgBox.isConnected && !job.imgBox.querySelector('img') && (!this.unloadObserver || this.isBoxNearViewport(job.imgBox))) {
                        this.mountThumb(job.imgBox, url, job.file.name, job.file);
                    }
                })
                .catch(() => {
                    // Leave the placeholder in place when a thumbnail cannot be generated.
                })
                .finally(() => {
                    this.activeThumbBoxes.delete(job.imgBox);
                    this.activeLoads--;
                    this.pumpThumbs();
                });
        }
    }

    private mountThumb(box: HTMLElement, src: string, alt: string, file?: TFile): void {
        box.empty();
        const img = box.createEl('img', {
            cls: 'flashview-library-thumb-img',
            attr: { src, alt, loading: 'lazy', decoding: 'async' }
        });
        img.draggable = false;
        if (file && src.startsWith('blob:')) {
            const key = this.thumbKey(file);
            img.addEventListener('error', () => {
                img.removeAttribute('src');
                img.remove();
                if (this.thumbCache.get(key) === src) {
                    this.thumbCache.delete(key);
                }
                if (box.isConnected && !box.firstElementChild) {
                    box.createSpan({ cls: 'flashview-library-thumb-placeholder', text: file.extension.toUpperCase() });
                }
                if (box.isConnected) {
                    this.enqueueThumb(file, box, this.renderToken);
                }
            }, { once: true });
        }
    }

    private isBoxNearViewport(box: HTMLElement): boolean {
        const root = this.bodyEl;
        if (!root) return true;
        const r = box.getBoundingClientRect();
        const rr = root.getBoundingClientRect();
        return r.bottom >= rr.top - 1200 && r.top <= rr.bottom + 1200;
    }

    private teardownLoads(): void {
        this.observer?.disconnect();
        this.observer = null;
        this.unloadObserver?.disconnect();
        this.unloadObserver = null;
        this.sentinelObserver?.disconnect();
        this.sentinelObserver = null;
        this.loadQueue = [];
        this.activeThumbBoxes.clear();
    }

    private selectedFiles(): TFile[] {
        const byPath = new Map(this.allFiles.map(f => [f.path, f]));
        const files: TFile[] = [];
        for (const path of this.selected) {
            const file = byPath.get(path);
            if (file) files.push(file);
        }
        return files;
    }

    private updateSelectionState(): void {
        const count = this.selected.size;
        const shownSelected = this.shownFiles.filter(f => this.selected.has(f.path)).length;
        this.selectedEl?.setText(count > 0 ? getMessages().librarySelected(count) : '');
        this.selectedEl?.toggleClass('is-visible', count > 0);
        if (this.deleteBtn) {
            this.deleteBtn.disabled = count === 0 || this.deleting;
            this.deleteBtn.toggleClass('is-hidden', count === 0);
        }
        if (this.batchBtn) {
            this.batchBtn.disabled = count === 0;
            this.batchBtn.toggleClass('is-hidden', count === 0);
        }
        if (this.clearBtn) {
            this.clearBtn.disabled = count === 0;
            this.clearBtn.toggleClass('is-hidden', count === 0);
        }
        if (this.selectAllBtn) {
            this.selectAllBtn.disabled = this.shownFiles.length === 0 || shownSelected === this.shownFiles.length;
            this.selectAllBtn.toggleClass('is-hidden', this.shownFiles.length === 0);
        }
    }

    private syncTileSelection(): void {
        this.gridEl?.querySelectorAll('.flashview-library-tile').forEach(el => {
            if (!(el instanceof HTMLElement)) return;
            const path = el.getAttribute('data-path') ?? '';
            const isSelected = this.selected.has(path);
            el.toggleClass('is-selected', isSelected);
            const check = el.querySelector('input.flashview-library-check');
            if (check instanceof HTMLInputElement) check.checked = isSelected;
        });
    }

    private async deleteSelected(): Promise<void> {
        if (this.deleting) return;
        const files = this.selectedFiles();
        if (files.length === 0) return;
        this.deleting = true;
        if (this.deleteBtn) this.deleteBtn.disabled = true;
        try {
        const msg = getMessages();
        const shownSet = new Set(this.shownFiles.map(f => f.path));
        const hidden = files.filter(f => !shownSet.has(f.path)).length;
        const sample = files.slice(0, 6).map(f => f.path).join(', ') + (files.length > 6 ? `, +${files.length - 6}` : '');
        const confirmed = await confirmDialog(this.host.app, {
            title: msg.trashConfirmTitle,
            body: msg.libraryConfirmDeleteBody(files.length, sample, hidden),
            confirmText: msg.trashConfirmBtn,
            danger: true
        });
        if (!confirmed) return;

        // References are re-checked right before each trash, but only rebuild the
        // full resolvedLinks count map when the link index actually changed (avoids O(N*M)).
        const byPath = new Map(files.map(f => [f.path, f]));
        let counts = new Map<string, number>();
        let builtVersion = -1;
        let builtResolvedRef: unknown = null;
        const outcome = await trashUnreferencedImages(files, {
            refreshIndex: () => {
                this.detectIndexReady();
                const currentRef = this.host.app.metadataCache?.resolvedLinks ?? null;
                if (this.indexReady && (builtVersion !== this.linksVersion || builtResolvedRef !== currentRef)) {
                    counts = this.buildBacklinkCounts();
                    builtVersion = this.linksVersion;
                    builtResolvedRef = currentRef;
                }
                return this.indexReady;
            },
            countReferences: path => counts.get(path) ?? 0,
            getExisting: path => {
                const fresh = this.host.app.vault.getAbstractFileByPath(path);
                const original = byPath.get(path);
                return original && fresh instanceof TFile && fresh === original ? fresh : null;
            },
            trash: async file => {
                await this.host.app.fileManager.trashFile(file);
            }
        });
        for (const file of outcome.trashed) {
            this.selected.delete(file.path);
            this.invalidateThumbs(file.path);
        }
        for (const path of outcome.skippedPaths) this.selected.delete(path);
        for (const path of outcome.failedPaths) {
            if (!this.host.app.vault.getAbstractFileByPath(path)) this.selected.delete(path);
        }
        const trashed = outcome.trashed.length;
        const skippedReferenced = outcome.skippedPaths.length;
        const failed = outcome.failedPaths.length;
        if (trashed > 0) new Notice(msg.libraryMovedToTrash(trashed), 4000);
        if (skippedReferenced > 0) new Notice(msg.librarySkipReferenced(skippedReferenced), 6000);
        if (failed > 0) new Notice(msg.libraryTrashFailed(failed), 5000);
        this.refresh();
        } finally {
            this.deleting = false;
            this.updateSelectionState();
        }
    }
}
