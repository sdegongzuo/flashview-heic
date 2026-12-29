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
    private items: GalleryGridItem[] = [];
    private activeIndex = 0;
    private openToken = 0;
    private loadingIds = new Set<string>();
    private resolvedUrls = new Map<string, string>();
    private visibleIndices: number[] = [];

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
            this.renderTiles(searchInput.value);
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
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }
        this.overlayEl?.remove();
        this.overlayEl = null;
        this.searchInputEl = null;
        this.countEl = null;
        this.gridEl = null;
        this.loadingIds.clear();
        this.visibleIndices = [];
    }

    private renderTiles(rawQuery: string): void {
        if (!this.gridEl) return;
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }
        this.gridEl.empty();

        const query = rawQuery.trim().toLowerCase();
        const matches: number[] = [];
        for (let i = 0; i < this.items.length; i++) {
            if (!query || this.items[i].name.toLowerCase().includes(query)) {
                matches.push(i);
            }
        }
        this.visibleIndices = matches;
        this.countEl?.setText(this.messages.countLabel(matches.length, this.items.length));

        if (matches.length === 0) {
            this.gridEl.createDiv({ cls: 'heic-grid-empty', text: this.messages.emptyResult });
            return;
        }

        const listEl = this.gridEl.createDiv({ cls: 'heic-grid-tiles' });
        const token = this.openToken;
        const pendingTiles = new Map<Element, { item: GalleryGridItem; imgBox: HTMLElement }>();

        for (const index of matches) {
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
                this.mountImage(imgBox, knownUrl, item.name);
            } else {
                imgBox.createSpan({ cls: 'heic-grid-placeholder', text: 'HEIC' });
                pendingTiles.set(tile, { item, imgBox });
            }

            tile.createDiv({ cls: 'heic-grid-caption', text: item.name });
            tile.addEventListener('click', event => {
                event.stopPropagation();
                this.close();
                this.onSelect(index);
            });
        }

        if (pendingTiles.size === 0) return;

        const loadEntry = (entry: { item: GalleryGridItem; imgBox: HTMLElement }) => {
            const { item, imgBox } = entry;
            const cached = this.resolvedUrls.get(item.id);
            if (cached) {
                this.mountImage(imgBox, cached, item.name);
                return;
            }
            if (this.loadingIds.has(item.id)) return;
            this.loadingIds.add(item.id);
            void item.resolveThumb()
                .then(url => {
                    this.loadingIds.delete(item.id);
                    if (!url) return;
                    this.resolvedUrls.set(item.id, url);
                    if (token !== this.openToken || !imgBox.isConnected) return;
                    this.mountImage(imgBox, url, item.name);
                })
                .catch(() => {
                    this.loadingIds.delete(item.id);
                });
        };

        if (typeof IntersectionObserver !== 'undefined') {
            this.observer = new IntersectionObserver(
                entries => {
                    for (const ioEntry of entries) {
                        if (!ioEntry.isIntersecting) continue;
                        const data = pendingTiles.get(ioEntry.target);
                        if (!data) continue;
                        pendingTiles.delete(ioEntry.target);
                        this.observer?.unobserve(ioEntry.target);
                        loadEntry(data);
                    }
                },
                { root: this.gridEl, rootMargin: '220px 0px' }
            );
            for (const el of pendingTiles.keys()) {
                this.observer.observe(el);
            }
        } else {
            let count = 0;
            for (const data of pendingTiles.values()) {
                if (count++ >= 24) break;
                loadEntry(data);
            }
        }
    }

    private mountImage(imgBox: HTMLElement, src: string, alt: string): void {
        imgBox.empty();
        const img = imgBox.createEl('img', {
            cls: 'heic-grid-thumb-img',
            attr: { src, alt, loading: 'lazy', decoding: 'async' }
        });
        img.draggable = false;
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
