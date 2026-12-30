import { setIcon } from 'obsidian';

export interface GalleryGridItem {
    id: string;
    name: string;
    initialThumbUrl?: string;
    resolveThumb: () => Promise<string | null>;
}

export interface GalleryGridMessages {
    title: string;
    searchPlaceholder: string;
    emptyResult: string;
    close: string;
    countLabel: (shown: number, total: number) => string;
}

export class GalleryGridOverlay {
    private overlayEl: HTMLElement | null = null;
    private searchInputEl: HTMLInputElement | null = null;
    private countEl: HTMLElement | null = null;
    private gridEl: HTMLElement | null = null;
    private observer: IntersectionObserver | null = null;
    private sentinelObserver: IntersectionObserver | null = null;
    private searchTimer: number | null = null;
    private items: GalleryGridItem[] = [];
    private activeIndex = 0;
    private openToken = 0;
    private loadingIds = new Set<string>();
    private loadQueue: Array<{ item: GalleryGridItem; imgBox: HTMLElement; token: number }> = [];
    private activeLoads = 0;
    private static readonly THUMB_CONCURRENCY = 2;
    private static readonly PAGE_SIZE = 120;
    private resolvedUrls = new Map<string, string>();
    private visibleIndices: number[] = [];
    private renderedMatches = 0;

    constructor(
        private container: HTMLElement,
        private messages: GalleryGridMessages,
        private onSelect: (index: number) => void
    ) {}

    isOpen(): boolean {
        return this.overlayEl !== null;
    }

    open(items: GalleryGridItem[], currentIndex: number): void {
        this.close();
        this.items = items;
        this.activeIndex = Math.max(0, Math.min(items.length - 1, currentIndex));
        this.openToken++;
        this.loadingIds.clear();
        this.resolvedUrls.clear();
        for (const item of items) {
            if (item.initialThumbUrl) {
                this.resolvedUrls.set(item.id, item.initialThumbUrl);
            }
        }

        const overlay = this.container.createDiv({ cls: 'heic-grid-overlay' });
        overlay.addEventListener('pointerdown', event => event.stopPropagation());
        overlay.addEventListener('click', event => event.stopPropagation());

        const header = overlay.createDiv({ cls: 'heic-grid-header' });
        const titleWrap = header.createDiv({ cls: 'heic-grid-title-wrap' });
        titleWrap.createSpan({ cls: 'heic-grid-title', text: this.messages.title });
        this.countEl = titleWrap.createSpan({ cls: 'heic-grid-count' });

        const searchWrap = header.createDiv({ cls: 'heic-grid-search-wrap' });
        const searchIcon = searchWrap.createSpan({ cls: 'heic-grid-search-icon' });
        setIcon(searchIcon, 'search');

        const searchInput = searchWrap.createEl('input', {
            cls: 'heic-grid-search-input',
            attr: {
                type: 'search',
                placeholder: this.messages.searchPlaceholder,
                'aria-label': this.messages.searchPlaceholder
            }
        });
        searchInput.addEventListener('input', () => {
            if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
            const value = searchInput.value;
            this.searchTimer = window.setTimeout(() => {
                this.searchTimer = null;
                this.renderTiles(value);
            }, 130);
        });
        searchInput.addEventListener('keydown', event => {
            event.stopPropagation();
            if (event.key === 'Escape') {
                event.preventDefault();
                if (searchInput.value.length > 0) {
                    searchInput.value = '';
                    this.renderTiles('');
                } else {
                    this.close();
                }
            } else if (event.key === 'Enter' && this.visibleIndices.length > 0) {
                event.preventDefault();
                const targetIndex = this.visibleIndices[0];
                this.close();
                this.onSelect(targetIndex);
            }
        });
        this.searchInputEl = searchInput;

        const closeBtn = header.createEl('button', {
            cls: 'heic-grid-close-btn',
            attr: {
                type: 'button',
                title: this.messages.close,
                'aria-label': this.messages.close
            }
        });
        setIcon(closeBtn, 'x');
        closeBtn.addEventListener('click', event => {
            event.stopPropagation();
            this.close();
        });

        const grid = overlay.createDiv({ cls: 'heic-grid-scroll' });
        this.gridEl = grid;
        this.overlayEl = overlay;

        this.renderTiles('');
        this.scrollActiveIntoView();
    }

    handleKeyDown(event: KeyboardEvent): void {
        if (!this.isOpen()) return;
        const key = event.key;
        if (key === 'Escape' || (key.toLowerCase() === 'g' && !event.ctrlKey && !event.metaKey && !event.altKey)) {
            if (activeDocument.activeElement === this.searchInputEl && key !== 'Escape') {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            this.close();
        }
    }

    close(): void {
        this.openToken++;
        if (this.searchTimer !== null) {
            window.clearTimeout(this.searchTimer);
            this.searchTimer = null;
        }
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }
        if (this.sentinelObserver) {
            this.sentinelObserver.disconnect();
            this.sentinelObserver = null;
        }
        this.overlayEl?.remove();
        this.overlayEl = null;
        this.searchInputEl = null;
        this.countEl = null;
        this.gridEl = null;
        this.loadingIds.clear();
        this.loadQueue = [];
        this.resolvedUrls.clear();
        this.visibleIndices = [];
        this.renderedMatches = 0;
    }

    private renderTiles(rawQuery: string): void {
        if (!this.gridEl) return;
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }
        if (this.sentinelObserver) {
            this.sentinelObserver.disconnect();
            this.sentinelObserver = null;
        }
        this.loadQueue = [];
        this.gridEl.empty();

        const query = rawQuery.trim().toLowerCase();
        const matches: number[] = [];
        for (let i = 0; i < this.items.length; i++) {
            if (!query || this.items[i].name.toLowerCase().includes(query)) {
                matches.push(i);
            }
        }
        this.visibleIndices = matches;
        this.renderedMatches = 0;
        this.countEl?.setText(this.messages.countLabel(matches.length, this.items.length));

        if (matches.length === 0) {
            this.gridEl.createDiv({ cls: 'heic-grid-empty', text: this.messages.emptyResult });
            return;
        }

        const listEl = this.gridEl.createDiv({ cls: 'heic-grid-tiles' });
        const sentinel = this.gridEl.createDiv({ cls: 'heic-grid-sentinel' });
        const token = this.openToken;
        const pendingTiles = new Map<Element, { item: GalleryGridItem; imgBox: HTMLElement }>();

        if (typeof IntersectionObserver !== 'undefined') {
            this.observer = new IntersectionObserver(
                entries => {
                    for (const ioEntry of entries) {
                        if (!ioEntry.isIntersecting) continue;
                        const data = pendingTiles.get(ioEntry.target);
                        if (!data) continue;
                        pendingTiles.delete(ioEntry.target);
                        this.observer?.unobserve(ioEntry.target);
                        this.enqueueThumb(data.item, data.imgBox, token);
                    }
                },
                { root: this.gridEl, rootMargin: '220px 0px' }
            );
        }

        const activeMatchPos = matches.indexOf(this.activeIndex);
        const initialLimit = activeMatchPos >= 0
            ? Math.min(matches.length, Math.max(GalleryGridOverlay.PAGE_SIZE, activeMatchPos + 60))
            : Math.min(matches.length, GalleryGridOverlay.PAGE_SIZE);

        const appendUpTo = (targetCount: number) => {
            if (token !== this.openToken || !listEl.isConnected) return;
            const end = Math.min(matches.length, targetCount);
            for (let mIdx = this.renderedMatches; mIdx < end; mIdx++) {
                const index = matches[mIdx];
                const item = this.items[index];
                const tile = listEl.createEl('button', {
                    cls: `heic-grid-tile${index === this.activeIndex ? ' is-current' : ''}`,
                    attr: {
                        type: 'button',
                        title: `${index + 1}. ${item.name}`,
                        'aria-label': item.name
                    }
                });

                const imgBox = tile.createDiv({ cls: 'heic-grid-thumb-box' });
                const knownUrl = this.resolvedUrls.get(item.id);
                if (knownUrl) {
                    this.mountImage(imgBox, knownUrl, item.name, item);
                } else {
                    imgBox.createSpan({ cls: 'heic-grid-placeholder', text: 'HEIC' });
                    if (this.observer) {
                        pendingTiles.set(tile, { item, imgBox });
                        this.observer.observe(tile);
                    } else if (mIdx < 24) {
                        this.enqueueThumb(item, imgBox, token);
                    }
                }

                tile.createDiv({ cls: 'heic-grid-caption', text: item.name });
                tile.addEventListener('click', event => {
                    event.stopPropagation();
                    this.close();
                    this.onSelect(index);
                });
            }
            this.renderedMatches = end;
            if (this.renderedMatches >= matches.length) {
                this.sentinelObserver?.disconnect();
                this.sentinelObserver = null;
                sentinel.remove();
            }
        };

        appendUpTo(initialLimit);

        if (this.renderedMatches < matches.length && typeof IntersectionObserver !== 'undefined') {
            this.sentinelObserver = new IntersectionObserver(
                entries => {
                    if (entries.some(e => e.isIntersecting)) {
                        appendUpTo(this.renderedMatches + GalleryGridOverlay.PAGE_SIZE);
                    }
                },
                { root: this.gridEl, rootMargin: '400px 0px' }
            );
            this.sentinelObserver.observe(sentinel);
        }
    }

    private enqueueThumb(item: GalleryGridItem, imgBox: HTMLElement, token: number): void {
        const cached = this.resolvedUrls.get(item.id);
        if (cached) {
            this.mountImage(imgBox, cached, item.name);
            return;
        }
        if (this.loadingIds.has(item.id)) return;
        this.loadQueue.push({ item, imgBox, token });
        this.pumpThumbs();
    }

    private pumpThumbs(): void {
        while (this.activeLoads < GalleryGridOverlay.THUMB_CONCURRENCY && this.loadQueue.length > 0) {
            const job = this.loadQueue.shift();
            if (!job) return;
            if (job.token !== this.openToken || !job.imgBox.isConnected) continue;
            const cached = this.resolvedUrls.get(job.item.id);
            if (cached) {
                this.mountImage(job.imgBox, cached, job.item.name, job.item);
                continue;
            }
            if (this.loadingIds.has(job.item.id)) continue;
            this.loadingIds.add(job.item.id);
            this.activeLoads++;
            void job.item.resolveThumb()
                .then(url => {
                    this.loadingIds.delete(job.item.id);
                    if (!url) return;
                    if (job.token !== this.openToken || !job.imgBox.isConnected) return;
                    this.resolvedUrls.set(job.item.id, url);
                    this.mountImage(job.imgBox, url, job.item.name, job.item);
                })
                .catch(() => {
                    this.loadingIds.delete(job.item.id);
                })
                .finally(() => {
                    this.activeLoads--;
                    this.pumpThumbs();
                });
        }
    }

    private mountImage(imgBox: HTMLElement, src: string, alt: string, item?: GalleryGridItem): void {
        imgBox.empty();
        const img = imgBox.createEl('img', {
            cls: 'heic-grid-thumb-img',
            attr: { src, alt, loading: 'lazy', decoding: 'async' }
        });
        img.draggable = false;
        if (item && src.startsWith('blob:')) {
            img.addEventListener('error', () => {
                if (this.resolvedUrls.get(item.id) === src) {
                    this.resolvedUrls.delete(item.id);
                    if (imgBox.isConnected) {
                        this.enqueueThumb(item, imgBox, this.openToken);
                    }
                }
            }, { once: true });
        }
    }

    private scrollActiveIntoView(): void {
        const currentTile = this.gridEl?.querySelector('.heic-grid-tile.is-current');
        if (currentTile && typeof (currentTile as HTMLElement).scrollIntoView === 'function') {
            try {
                (currentTile as HTMLElement).scrollIntoView({ block: 'center', inline: 'nearest' });
            } catch {
                // Ignore unsupported scrollIntoView options.
            }
        }
    }
}
