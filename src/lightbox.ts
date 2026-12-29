import { Platform, TFile, requestUrl, setIcon } from 'obsidian';
import type { HeicExifInfo } from './decode/webcodecs-heic';
import { getMessages } from './i18n';
import { BackgroundMode, FilmstripPosition, FlashViewSettings } from './settings';

export type { BackgroundMode, FlashViewSettings };
export type HeicViewerSettings = FlashViewSettings;

export const LIGHTBOX_ZOOM_TRIGGER = 1.25;

export function backgroundColorFor(mode: BackgroundMode, custom: string): string {
    switch (mode) {
        case 'black': return '#000000';
        case 'white': return '#ffffff';
        case 'custom': return custom || '#161616';
        default: return 'transparent';
    }
}

export function setInvert(img: HTMLElement, invert: boolean) {
    img.setCssStyles({ filter: invert ? 'invert(1) hue-rotate(180deg)' : '' });
}

export interface LightboxItem {
    id: string;
    kind: 'heic' | 'standard';
    name: string;
    file?: TFile;
    url?: string;
    previewUrl?: string;
    fullUrl?: string;
    thumbUrl?: string;
    downscaled?: boolean;
    externalUrl?: string;
}

export type LightboxDecodeEngine = 'webcodecs' | 'wasm' | 'native';

export interface LightboxImageInfo {
    width: number;
    height: number;
    fileSize: number;
    bitDepth?: number;
    colorSpace?: 'srgb' | 'display-p3';
    hdrTransfer?: 'none' | 'pq' | 'hlg';
    hasAlpha?: boolean;
    engine?: LightboxDecodeEngine;
    exif?: HeicExifInfo;
    path?: string;
}

export interface LightboxHost {
    settings: HeicViewerSettings;
    resolveHeicInline(file: TFile, highPriority: boolean): Promise<{ url: string; fullUrl?: string; downscaled: boolean }>;
    resolveHeicFull(file: TFile): Promise<string | null>;
    resolveHeicQuickThumb(file: TFile): Promise<string | null>;
    resolveImageInfo(file: TFile): Promise<LightboxImageInfo | null>;
    openExternalFile(file: TFile): void;
    revealInFolder(file: TFile): void;
    saveSettings?: () => Promise<void> | void;
}

function formatFileSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb >= 100 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
    const mb = kb / 1024;
    return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

function formatExposure(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds >= 1) return `${Number(seconds.toFixed(2))} s`;
    return `1/${Math.max(1, Math.round(1 / seconds))} s`;
}

function formatNumber(value: number, digits = 1): string {
    const rounded = Number(value.toFixed(digits));
    return String(rounded);
}

function formatExifDate(raw: string): string {
    const match = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(raw);
    if (match) return `${match[1]}-${match[2]}-${match[3]} ${match[4]}`;
    return raw;
}

type LightboxBackground = 'default' | 'black' | 'white';

export class ImageLightbox {
    private root: HTMLElement;
    private topBarEl!: HTMLElement;
    private titleGroupEl!: HTMLElement;
    private controlsEl!: HTMLElement;
    private stageEl!: HTMLElement;
    private dockEl!: HTMLElement;
    private imgEl!: HTMLImageElement;
    private loaderEl!: HTMLElement;
    private loaderTextEl!: HTMLElement;
    private toastEl!: HTMLElement;
    private prevBtn: HTMLButtonElement | null = null;
    private nextBtn: HTMLButtonElement | null = null;
    private nameEl!: HTMLElement;
    private counterEl!: HTMLElement;
    private statusBadgeEl!: HTMLButtonElement;
    private filmstripEl: HTMLElement | null = null;
    private filmstripBtn: HTMLButtonElement | null = null;
    private toggleChromeBtn: HTMLButtonElement | null = null;
    private revealBtn: HTMLButtonElement | null = null;
    private openExtBtn: HTMLButtonElement | null = null;
    private infoBtn: HTMLButtonElement | null = null;
    private exportBtn: HTMLButtonElement | null = null;
    private infoPanelEl: HTMLElement | null = null;
    private infoBodyEl: HTMLElement | null = null;
    private exportMenuEl: HTMLElement | null = null;
    private filmstripMenuEl: HTMLElement | null = null;
    private filmstripToggleBtn: HTMLButtonElement | null = null;
    private filmstripPosBtns = new Map<FilmstripPosition, HTMLButtonElement>();
    private filmstripSizeInput: HTMLInputElement | null = null;
    private filmstripSizeValueEl: HTMLElement | null = null;
    private thumbEls: HTMLElement[] = [];

    private infoOpen = false;
    private infoToken = 0;
    private exportOpen = false;
    private filmstripMenuOpen = false;
    private filmstripDirty = false;
    private shareReady: { itemId: string; blob: Blob; fileName: string } | null = null;

    private isMobile = false;
    private closed = false;
    private usingModal = false;
    private currentIndex: number;
    private loadToken = 0;
    private fullRequestedIds = new Set<string>();
    private retriedEvictedIds = new Set<string>();
    private preloadedUrls = new Set<string>();
    private thumbRequestedIds = new Set<string>();
    private ownedTempUrls = new Set<string>();

    private scale = 1;
    private tx = 0;
    private ty = 0;
    private rotation = 0;
    private readonly MIN_SCALE = 0.2;
    private readonly MAX_SCALE = 8;

    private background: LightboxBackground = 'default';
    private invert = false;
    private filmstripVisible: boolean;
    private filmstripPosition: FilmstripPosition;
    private filmstripSize: number;
    private chromeHidden = false;
    private titleHovered = false;
    private controlsHovered = false;

    private toastTimer: number | null = null;
    private titleHideTimer: number | null = null;
    private controlsHideTimer: number | null = null;
    private singleTapTimer: number | null = null;
    private lastTap: { x: number; y: number; time: number } | null = null;

    private pointers = new Map<number, { x: number; y: number }>();
    private pinchStartDistance = 0;
    private pinchStartScale = 1;
    private panStart: { x: number; y: number; tx: number; ty: number } | null = null;
    private swipeStart: { x: number; y: number; time: number; axis: null | 'x' | 'y' } | null = null;
    private tapStart: { x: number; y: number; time: number; onImage: boolean } | null = null;

    private onKeyDown = (event: KeyboardEvent) => {
        if (this.closed) return;

        const key = event.key;
        const lower = key.toLowerCase();
        const mod = event.ctrlKey || event.metaKey;

        if (mod && lower === 'c') {
            const selectedText = activeWindow.getSelection()?.toString() ?? '';
            if (selectedText.length > 0) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            void this.copyCurrentImage();
            return;
        }
        if (mod && !event.altKey) {
            if (key === '+' || key === '=' || key === '-') {
                event.preventDefault();
                event.stopPropagation();
                this.zoomBy(key === '-' ? 1 / 1.25 : 1.25);
                return;
            }
            if (key === '0') {
                event.preventDefault();
                event.stopPropagation();
                this.resetTransform(true);
                return;
            }
            return;
        }
        if (event.altKey) return;

        switch (key) {
            case 'Escape':
                event.preventDefault();
                event.stopPropagation();
                if (this.filmstripMenuOpen) {
                    this.closeFilmstripMenu();
                } else if (this.exportOpen) {
                    this.closeExportMenu();
                } else if (this.infoOpen) {
                    this.toggleInfo(false);
                } else {
                    this.close();
                }
                return;
            case 'ArrowLeft':
            case 'PageUp':
                event.preventDefault();
                event.stopPropagation();
                this.navigate(-1);
                return;
            case 'ArrowRight':
            case 'PageDown':
                event.preventDefault();
                event.stopPropagation();
                this.navigate(1);
                return;
            case ' ':
                event.preventDefault();
                event.stopPropagation();
                this.navigate(event.shiftKey ? -1 : 1);
                return;
            case 'Home':
                event.preventDefault();
                event.stopPropagation();
                if (this.items.length > 1) this.goTo(0);
                return;
            case 'End':
                event.preventDefault();
                event.stopPropagation();
                if (this.items.length > 1) this.goTo(this.items.length - 1);
                return;
            case '+':
            case '=':
                event.preventDefault();
                event.stopPropagation();
                this.zoomBy(1.25);
                return;
            case '-':
            case '_':
                event.preventDefault();
                event.stopPropagation();
                this.zoomBy(1 / 1.25);
                return;
            case '0':
                event.preventDefault();
                event.stopPropagation();
                this.resetTransform(true);
                return;
            case 'ArrowUp':
            case 'ArrowDown':
                event.preventDefault();
                event.stopPropagation();
                this.zoomBy(key === 'ArrowUp' ? 1.25 : 1 / 1.25);
                return;
            default:
                break;
        }

        if (lower === 'a' || lower === 'k') {
            event.preventDefault();
            event.stopPropagation();
            this.navigate(-1);
        } else if (lower === 'd' || lower === 'j') {
            event.preventDefault();
            event.stopPropagation();
            this.navigate(1);
        } else if (lower === 'r') {
            event.preventDefault();
            event.stopPropagation();
            this.rotateBy(event.shiftKey ? -90 : 90);
        } else if (lower === 'i') {
            event.preventDefault();
            event.stopPropagation();
            this.toggleInvert();
        } else if (lower === 'e') {
            event.preventDefault();
            event.stopPropagation();
            this.toggleInfo();
        } else if (lower === 'b') {
            event.preventDefault();
            event.stopPropagation();
            this.cycleBackground();
        } else if (lower === 't' && this.items.length > 1) {
            event.preventDefault();
            event.stopPropagation();
            this.toggleFilmstrip();
        } else if (lower === 'h') {
            event.preventDefault();
            event.stopPropagation();
            this.toggleChromeHidden(true);
        }
    };

    private onDialogCancel = (event: Event) => {
        event.preventDefault();
        this.close();
    };

    private onResize = () => {
        if (!this.closed) {
            if (this.scale > 1.001) {
                this.clampPan();
            }
            this.applyTransform(false);
            if (this.filmstripMenuOpen) {
                this.positionFilmstripMenu();
            }
        }
    };

    constructor(
        private items: LightboxItem[],
        initialIndex: number,
        private host: LightboxHost
    ) {
        this.currentIndex = Math.max(0, Math.min(items.length - 1, initialIndex));
        this.invert = host.settings.invertColors;
        this.filmstripVisible = items.length > 1 && host.settings.showFilmstrip;
        this.filmstripPosition = host.settings.filmstripPosition || 'bottom';
        this.filmstripSize = Math.min(192, Math.max(36, Math.round(host.settings.filmstripSize || 48)));
        this.isMobile = Platform.isMobile || activeDocument.body.classList.contains('is-mobile');

        for (const item of items) {
            if (item.previewUrl && item.previewUrl.startsWith('blob:')) {
                this.ownedTempUrls.add(item.previewUrl);
            }
        }

        const supportsDialog = typeof HTMLDialogElement !== 'undefined';
        this.root = activeDocument.createElement(supportsDialog ? 'dialog' : 'div');
        this.root.tabIndex = -1;
        this.root.addClass('heic-lightbox');
        this.root.addClass(`heic-filmstrip-${this.filmstripPosition}`);
        this.root.toggleClass('is-mobile', this.isMobile);
        this.root.setCssProps({ '--heic-thumb-size': `${this.filmstripSize}px` });
        this.applyBackground();

        // 1. Compact translucent top bar (behind image by default on desktop; elevates on hover;
        //    in front on mobile and toggled by single-tapping the photo)
        this.buildTopBar();

        // 2. Full-viewport image stage with subtle breathing padding
        this.stageEl = this.root.createDiv({ cls: 'heic-lightbox-stage' });

        this.imgEl = this.stageEl.createEl('img', { cls: 'heic-lightbox-image' });
        this.imgEl.draggable = false;
        setInvert(this.imgEl, this.invert);
        this.imgEl.addEventListener('load', () => {
            if (!this.closed) {
                if (this.scale > 1.001) {
                    this.clampPan();
                }
                this.applyTransform(false);
            }
        });
        this.imgEl.addEventListener('error', () => {
            if (this.closed) return;
            const item = this.currentItem;
            if (item && item.kind === 'heic' && item.file && !this.retriedEvictedIds.has(item.id)) {
                this.retriedEvictedIds.add(item.id);
                item.url = undefined;
                item.fullUrl = undefined;
                this.showCurrentItem();
            }
        });

        this.buildNavArrows();

        // 3. Dedicated bottom filmstrip dock (collapses to 0 height when hidden or single image)
        this.buildBottomDock();

        // Floating overlays: loader and toast
        this.loaderEl = this.stageEl.createDiv({ cls: 'heic-lightbox-loader' });
        const msg = getMessages();
        this.loaderEl.createDiv({ cls: 'heic-lightbox-spinner-ring' });
        this.loaderTextEl = this.loaderEl.createDiv({ cls: 'heic-lightbox-loader-text', text: msg.decodingHeic });

        this.toastEl = this.root.createDiv({ cls: 'heic-lightbox-toast' });

        // Floating photo info card and popovers
        this.buildInfoPanel();
        this.root.addEventListener('pointerdown', event => {
            const target = event.target as Node | null;
            if (!target) return;
            if (this.exportOpen && !this.exportMenuEl?.contains(target) && !this.exportBtn?.contains(target)) {
                this.closeExportMenu();
            }
            if (this.filmstripMenuOpen && !this.filmstripMenuEl?.contains(target) && !this.filmstripBtn?.contains(target)) {
                this.closeFilmstripMenu();
            }
        }, true);

        this.applyChromeState();
        this.bindTopBarHoverElevate();
        this.bindGestures();
    }

    open() {
        activeDocument.body.addClass('heic-lightbox-open');
        activeDocument.body.appendChild(this.root);
        activeWindow.addEventListener('keydown', this.onKeyDown, { capture: true });
        activeWindow.addEventListener('resize', this.onResize);

        const dialog = this.root as unknown as { showModal?: () => void };
        if (typeof dialog.showModal === 'function') {
            try {
                this.root.addEventListener('cancel', this.onDialogCancel);
                dialog.showModal();
                this.usingModal = true;
            } catch {
                this.usingModal = false;
            }
        }
        try {
            this.root.focus({ preventScroll: true });
        } catch {
            // Ignore focus errors.
        }

        this.showCurrentItem();
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        if (this.toastTimer !== null) {
            window.clearTimeout(this.toastTimer);
            this.toastTimer = null;
        }
        this.clearHoverHideTimers();
        if (this.singleTapTimer !== null) {
            window.clearTimeout(this.singleTapTimer);
            this.singleTapTimer = null;
        }
        this.infoToken++;
        this.infoOpen = false;
        this.closeExportMenu();
        this.closeFilmstripMenu();
        if (this.filmstripDirty) {
            this.filmstripDirty = false;
            void this.host.saveSettings?.();
        }
        this.shareReady = null;
        for (const tempUrl of this.ownedTempUrls) {
            URL.revokeObjectURL(tempUrl);
        }
        this.ownedTempUrls.clear();
        activeWindow.removeEventListener('keydown', this.onKeyDown, { capture: true });
        activeWindow.removeEventListener('resize', this.onResize);
        activeDocument.body.removeClass('heic-lightbox-open');
        if (this.usingModal) {
            this.root.removeEventListener('cancel', this.onDialogCancel);
            const dialog = this.root as unknown as { close?: () => void };
            try {
                dialog.close?.();
            } catch {
                // Ignore if already closed.
            }
            this.usingModal = false;
        }
        this.root.remove();
    }

    /* ---- Navigation & Item Loading ---------------------------------------- */

    private get currentItem(): LightboxItem {
        return this.items[this.currentIndex];
    }

    private navigate(delta: number) {
        if (this.items.length <= 1) return;
        const count = this.items.length;
        let next = this.currentIndex + delta;
        if (this.host.settings.loopNavigation) {
            next = ((next % count) + count) % count;
        } else {
            if (next < 0 || next >= count) {
                const msg = getMessages();
                this.showToast(next < 0 ? msg.alreadyFirstImage : msg.alreadyLastImage);
                return;
            }
        }
        if (next === this.currentIndex) return;
        this.goTo(next);
    }

    private goTo(index: number) {
        if (index < 0 || index >= this.items.length || index === this.currentIndex) return;
        this.currentIndex = index;
        this.resetTransform(false);
        this.showCurrentItem();
    }

    private revokeOwnedTempUrl(url?: string) {
        if (!url || !this.ownedTempUrls.has(url)) return;
        this.ownedTempUrls.delete(url);
        URL.revokeObjectURL(url);
    }

    private showCurrentItem() {
        const item = this.currentItem;
        const token = ++this.loadToken;

        this.updateChrome();
        this.updateActiveThumbnail();
        this.closeExportMenu();
        this.shareReady = null;
        if (this.infoOpen) void this.refreshInfoPanel();

        if (item.kind === 'standard') {
            this.setLoading(false);
            if (item.url) {
                this.imgEl.removeClass('is-invisible');
                this.imgEl.src = item.url;
                this.imgEl.alt = item.name;
            }
            this.schedulePrefetchNeighbors();
            return;
        }

        // HEIC item: already decoded to sharp inline/full URL
        const readyUrl = item.fullUrl || item.url;
        if (readyUrl) {
            this.setLoading(false);
            this.imgEl.removeClass('is-invisible');
            this.imgEl.src = readyUrl;
            this.imgEl.alt = item.name;
            this.schedulePrefetchNeighbors();
            return;
        }

        // HEIC item still decoding: show temporary EXIF preview immediately if we have one,
        // otherwise show spinner; in BOTH cases resolve the sharp decode and upgrade automatically!
        if (item.previewUrl) {
            this.setLoading(false);
            this.imgEl.removeClass('is-invisible');
            this.imgEl.src = item.previewUrl;
            this.imgEl.alt = item.name;
        } else {
            this.imgEl.addClass('is-invisible');
            this.setLoading(true, getMessages().decodingFile(item.name));
        }

        if (!item.file) {
            this.setLoading(false);
            this.showToast(getMessages().unableToLoadImage);
            return;
        }

        void this.host.resolveHeicInline(item.file, true)
            .then(res => {
                const oldPreview = item.previewUrl;
                item.url = res.url;
                item.fullUrl = res.fullUrl;
                item.downscaled = res.downscaled;
                item.thumbUrl = res.url;
                item.previewUrl = undefined;
                this.updateThumbnailVisual(this.items.indexOf(item), res.url);

                if (this.closed || this.loadToken !== token) {
                    this.revokeOwnedTempUrl(oldPreview);
                    return;
                }
                this.setLoading(false);
                this.imgEl.removeClass('is-invisible');
                this.imgEl.src = res.fullUrl || res.url;
                this.imgEl.alt = item.name;
                if (oldPreview) {
                    window.setTimeout(() => this.revokeOwnedTempUrl(oldPreview), 1000);
                }
                if (this.scale >= LIGHTBOX_ZOOM_TRIGGER) {
                    this.maybeRequestFullRes();
                }
                this.schedulePrefetchNeighbors();
            })
            .catch(() => {
                if (this.closed || this.loadToken !== token) return;
                this.setLoading(false);
                if (!item.previewUrl) {
                    this.showToast(getMessages().decodeFailed(item.name));
                }
            });
    }

    private schedulePrefetchNeighbors() {
        if (this.items.length <= 1) return;
        const idx = this.currentIndex;
        const count = this.items.length;
        const neighborIndices: number[] = [];

        const pushNeighbor = (raw: number) => {
            let target = raw;
            if (this.host.settings.loopNavigation) {
                target = ((raw % count) + count) % count;
            } else if (raw < 0 || raw >= count) {
                return;
            }
            if (target !== idx && !neighborIndices.includes(target)) {
                neighborIndices.push(target);
            }
        };

        pushNeighbor(idx + 1);
        pushNeighbor(idx - 1);

        window.setTimeout(() => {
            if (this.closed) return;
            for (const ni of neighborIndices) {
                const neighbor = this.items[ni];
                if (!neighbor) continue;
                if (neighbor.kind === 'standard') {
                    if (neighbor.url && !this.preloadedUrls.has(neighbor.url)) {
                        this.preloadedUrls.add(neighbor.url);
                        const preload = new Image();
                        preload.src = neighbor.url;
                    }
                } else if (neighbor.kind === 'heic' && neighbor.file && !neighbor.url) {
                    void this.host.resolveHeicInline(neighbor.file, false)
                        .then(res => {
                            const oldPreview = neighbor.previewUrl;
                            neighbor.url = res.url;
                            neighbor.fullUrl = res.fullUrl;
                            neighbor.downscaled = res.downscaled;
                            neighbor.thumbUrl = res.url;
                            neighbor.previewUrl = undefined;
                            this.revokeOwnedTempUrl(oldPreview);
                            if (!this.closed) {
                                this.updateThumbnailVisual(ni, res.url);
                            }
                        })
                        .catch(() => {
                            // Ignore background prefetch errors.
                        });
                }
            }

            if (this.filmstripVisible) {
                this.populateNearbyHeicThumbnails();
            }
        }, 60);
    }

    private populateNearbyHeicThumbnails() {
        const start = Math.max(0, this.currentIndex - 5);
        const end = Math.min(this.items.length - 1, this.currentIndex + 5);
        for (let i = start; i <= end; i++) {
            const item = this.items[i];
            if (!item || item.kind !== 'heic' || item.thumbUrl || !item.file) continue;
            if (this.thumbRequestedIds.has(item.id)) continue;
            this.thumbRequestedIds.add(item.id);
            void this.host.resolveHeicQuickThumb(item.file)
                .then(thumbUrl => {
                    if (thumbUrl && !item.thumbUrl) {
                        item.thumbUrl = thumbUrl;
                        if (!this.closed) {
                            this.updateThumbnailVisual(i, thumbUrl);
                        }
                    }
                })
                .catch(() => {
                    // Ignore quick thumb error.
                });
        }
    }

    private maybeRequestFullRes() {
        const item = this.currentItem;
        if (!item || item.kind !== 'heic' || !item.file) return;
        if (!item.downscaled || item.fullUrl) return;
        if (this.fullRequestedIds.has(item.id)) return;

        this.fullRequestedIds.add(item.id);
        const itemId = item.id;
        void this.host.resolveHeicFull(item.file)
            .then(fullUrl => {
                if (!fullUrl) {
                    this.fullRequestedIds.delete(itemId);
                    return;
                }
                item.fullUrl = fullUrl;
                if (!this.closed && this.currentItem.id === itemId) {
                    this.imgEl.src = fullUrl;
                }
            })
            .catch(() => {
                this.fullRequestedIds.delete(itemId);
            });
    }

    private setLoading(loading: boolean, text?: string) {
        this.loaderEl.toggleClass('is-visible', loading);
        if (text) this.loaderTextEl.setText(text);
    }

    private showToast(message: string, duration = 1000) {
        this.toastEl.setText(message);
        this.toastEl.addClass('is-visible');
        if (this.toastTimer !== null) {
            window.clearTimeout(this.toastTimer);
        }
        this.toastTimer = window.setTimeout(() => {
            this.toastEl.removeClass('is-visible');
            this.toastTimer = null;
        }, duration);
    }

    /* ---- Controls & Chrome ------------------------------------------------ */

    private applyBackground() {
        let color: string;
        if (this.background === 'black') {
            color = '#000000';
        } else if (this.background === 'white') {
            color = '#ffffff';
        } else if (this.host.settings.backgroundMode === 'transparent') {
            color = 'var(--background-primary)';
        } else {
            color = backgroundColorFor(this.host.settings.backgroundMode, this.host.settings.customBackgroundColor);
        }
        this.root.setCssProps({ '--heic-lightbox-bg': color });
        this.root.toggleClass('heic-bg-dark', this.background === 'black');
        this.root.toggleClass('heic-bg-light', this.background === 'white');
    }

    private toggleInvert() {
        this.invert = !this.invert;
        setInvert(this.imgEl, this.invert);
        const msg = getMessages();
        this.showToast(this.invert ? msg.invertOn : msg.invertOff);
    }

    private cycleBackground() {
        this.background =
            this.background === 'default' ? 'black' :
            this.background === 'black' ? 'white' : 'default';
        this.applyBackground();
        const msg = getMessages();
        const label = this.background === 'black' ? msg.bgBlack : this.background === 'white' ? msg.bgWhite : msg.bgDefault;
        this.showToast(label);
    }

    private rotateBy(deltaDeg: number) {
        this.rotation += deltaDeg;
        this.shareReady = null;
        if (this.scale > 1.001) {
            this.clampPan();
        }
        this.applyTransform(true);
        this.updateStatusBadge();
        const norm = ((this.rotation % 360) + 360) % 360;
        this.showToast(`${norm}°`);
    }

    private syncDockVisibility() {
        if (!this.dockEl) return;
        const show = !this.chromeHidden && this.items.length > 1 && this.filmstripVisible;
        this.dockEl.toggleClass('is-hidden', !show);
        this.root.toggleClass('has-dock-visible', show);
    }

    private toggleFilmstrip() {
        if (this.items.length <= 1) return;
        this.filmstripVisible = !this.filmstripVisible;
        this.syncDockVisibility();
        this.syncFilmstripButtonState();
        this.syncFilmstripMenuState();
        if (this.scale > 1.001) {
            this.clampPan();
        }
        this.applyTransform(false);
        if (this.filmstripMenuOpen) {
            this.positionFilmstripMenu();
        }
        if (this.filmstripVisible) {
            this.updateActiveThumbnail();
            this.populateNearbyHeicThumbnails();
        }
    }

    private syncFilmstripButtonState() {
        this.filmstripBtn?.toggleClass('is-active', this.filmstripVisible || this.filmstripMenuOpen);
    }

    private clearHoverHideTimers() {
        if (this.titleHideTimer !== null) {
            window.clearTimeout(this.titleHideTimer);
            this.titleHideTimer = null;
        }
        if (this.controlsHideTimer !== null) {
            window.clearTimeout(this.controlsHideTimer);
            this.controlsHideTimer = null;
        }
    }

    private hasFilenameSelection(): boolean {
        const sel = activeWindow.getSelection();
        if (!sel || sel.isCollapsed) return false;
        const anchor = sel.anchorNode;
        const focus = sel.focusNode;
        return Boolean(
            (anchor && this.nameEl.contains(anchor)) ||
            (focus && this.nameEl.contains(focus))
        );
    }

    private applyChromeState() {
        this.root.toggleClass('is-chrome-hidden', this.chromeHidden);
        this.syncDockVisibility();
        this.updateTopBarOcclusion();
        if (this.toggleChromeBtn) {
            const msg = getMessages();
            setIcon(this.toggleChromeBtn, this.chromeHidden ? 'eye' : 'eye-off');
            const label = this.chromeHidden ? msg.showChromeShortcut : msg.hideChromeShortcut;
            this.toggleChromeBtn.setAttribute('title', label);
            this.toggleChromeBtn.setAttribute('aria-label', label);
        }
    }

    private toggleChromeHidden(showToast = false) {
        this.chromeHidden = !this.chromeHidden;
        if (this.chromeHidden) {
            this.clearHoverHideTimers();
            this.titleHovered = false;
            this.controlsHovered = false;
            if (this.infoOpen) this.toggleInfo(false);
            if (this.exportOpen) this.closeExportMenu();
            if (this.filmstripMenuOpen) this.closeFilmstripMenu();
        }
        this.applyChromeState();
        if (showToast) {
            const msg = getMessages();
            this.showToast(this.chromeHidden ? msg.chromeHiddenToast : msg.chromeShownToast);
        }
    }

    private isNearRect(rect: DOMRect, x: number, y: number): boolean {
        return (
            rect.width > 0 &&
            rect.height > 0 &&
            x >= rect.left - 20 &&
            x <= rect.right + 20 &&
            y >= 0 &&
            y <= Math.max(60, rect.bottom + 14)
        );
    }

    private getDisplayedImageRect(): { left: number; top: number; right: number; bottom: number } | null {
        const nw = this.imgEl.naturalWidth;
        const nh = this.imgEl.naturalHeight;
        if (nw <= 0 || nh <= 0 || this.imgEl.hasClass('is-invisible')) return null;
        const boxW = this.imgEl.clientWidth;
        const boxH = this.imgEl.clientHeight;
        if (boxW <= 0 || boxH <= 0) return null;

        const stageRect = this.stageEl.getBoundingClientRect();
        const containScale = Math.min(boxW / nw, boxH / nh);
        const baseW = nw * containScale;
        const baseH = nh * containScale;
        const normRot = ((this.rotation % 360) + 360) % 360;
        const swap = normRot === 90 || normRot === 270;
        const effScale = this.scale * this.computeRotationFitScale();
        const drawnW = (swap ? baseH : baseW) * effScale;
        const drawnH = (swap ? baseW : baseH) * effScale;

        const cx = stageRect.left + stageRect.width / 2 + this.tx;
        const cy = stageRect.top + stageRect.height / 2 + this.ty;
        return {
            left: cx - drawnW / 2,
            top: cy - drawnH / 2,
            right: cx + drawnW / 2,
            bottom: cy + drawnH / 2
        };
    }

    private rectsOverlap(
        a: { left: number; top: number; right: number; bottom: number },
        b: DOMRect,
        gap = 8
    ): boolean {
        if (b.width <= 0 || b.height <= 0) return false;
        return (
            a.left < b.right + gap &&
            a.right > b.left - gap &&
            a.top < b.bottom + gap &&
            a.bottom > b.top - gap
        );
    }

    private updateTopBarOcclusion() {
        if (!this.topBarEl || !this.stageEl || !this.imgEl) return;
        if (this.isMobile || this.chromeHidden) {
            this.topBarEl.removeClass('is-occluded');
            this.titleGroupEl.removeClass('is-occluded');
            this.controlsEl.removeClass('is-occluded');
            return;
        }

        const imgRect = this.getDisplayedImageRect();
        const split = this.topBarEl.hasClass('is-split');

        if (split) {
            this.topBarEl.removeClass('is-occluded');
            const titleCollides = imgRect !== null && this.rectsOverlap(imgRect, this.titleGroupEl.getBoundingClientRect());
            const controlsCollides = imgRect !== null && this.rectsOverlap(imgRect, this.controlsEl.getBoundingClientRect());
            const titleOccluded = titleCollides && !this.titleHovered && !this.hasFilenameSelection();
            const controlsOccluded = controlsCollides && !this.controlsHovered && !this.infoOpen && !this.exportOpen && !this.filmstripMenuOpen;
            this.titleGroupEl.toggleClass('is-occluded', titleOccluded);
            this.controlsEl.toggleClass('is-occluded', controlsOccluded);
        } else {
            this.titleGroupEl.removeClass('is-occluded');
            this.controlsEl.removeClass('is-occluded');
            const barCollides = imgRect !== null && this.rectsOverlap(imgRect, this.topBarEl.getBoundingClientRect());
            const barOccluded = barCollides && !this.titleHovered && !this.controlsHovered && !this.hasFilenameSelection() && !this.infoOpen && !this.exportOpen && !this.filmstripMenuOpen;
            this.topBarEl.toggleClass('is-occluded', barOccluded);
        }
    }

    private bindTopBarHoverElevate() {
        const setTitleHover = (active: boolean) => {
            if (active) {
                if (this.titleHideTimer !== null) {
                    window.clearTimeout(this.titleHideTimer);
                    this.titleHideTimer = null;
                }
                if (!this.titleHovered) {
                    this.titleHovered = true;
                    this.updateTopBarOcclusion();
                }
            } else if (this.titleHovered && this.titleHideTimer === null) {
                this.titleHideTimer = window.setTimeout(() => {
                    this.titleHideTimer = null;
                    if (!this.closed) {
                        this.titleHovered = false;
                        this.updateTopBarOcclusion();
                    }
                }, 220);
            }
        };

        const setControlsHover = (active: boolean) => {
            if (active) {
                if (this.controlsHideTimer !== null) {
                    window.clearTimeout(this.controlsHideTimer);
                    this.controlsHideTimer = null;
                }
                if (!this.controlsHovered) {
                    this.controlsHovered = true;
                    this.updateTopBarOcclusion();
                }
            } else if (this.controlsHovered && this.controlsHideTimer === null) {
                this.controlsHideTimer = window.setTimeout(() => {
                    this.controlsHideTimer = null;
                    if (!this.closed) {
                        this.controlsHovered = false;
                        this.updateTopBarOcclusion();
                    }
                }, 220);
            }
        };

        this.root.addEventListener('pointermove', event => {
            if (this.isMobile || this.chromeHidden || this.closed || event.pointerType === 'touch') return;
            const split = this.topBarEl.hasClass('is-split');
            const target = event.target as Node;

            if (split) {
                const nearTitle =
                    this.isNearRect(this.titleGroupEl.getBoundingClientRect(), event.clientX, event.clientY) ||
                    (this.titleHovered && this.titleGroupEl.contains(target));
                const nearControls =
                    this.isNearRect(this.controlsEl.getBoundingClientRect(), event.clientX, event.clientY) ||
                    (this.controlsHovered && this.controlsEl.contains(target));

                if (nearTitle) {
                    setTitleHover(true);
                } else if (event.buttons === 0) {
                    setTitleHover(false);
                }

                if (nearControls) {
                    setControlsHover(true);
                } else if (event.buttons === 0) {
                    setControlsHover(false);
                }
            } else {
                const nearBar =
                    this.isNearRect(this.topBarEl.getBoundingClientRect(), event.clientX, event.clientY) ||
                    (this.controlsHovered && this.topBarEl.contains(target));
                if (nearBar) {
                    setControlsHover(true);
                } else if (event.buttons === 0) {
                    setControlsHover(false);
                }
            }
        });

        this.root.addEventListener('pointerleave', () => {
            if (this.isMobile || this.closed) return;
            setTitleHover(false);
            setControlsHover(false);
        });
    }

    private buildTopBar() {
        const useSplit = !this.isMobile && this.host.settings.topBarLayout !== 'center';
        this.topBarEl = this.root.createDiv({
            cls: `heic-lightbox-topbar ${useSplit ? 'is-split' : 'is-center'}`
        });
        if (!useSplit) {
            this.topBarEl.addEventListener('pointerdown', event => event.stopPropagation());
            this.topBarEl.addEventListener('click', event => event.stopPropagation());
        }

        // Top-left: filename + counter + zoom/rotation reset pill
        const titleGroup = this.topBarEl.createDiv({ cls: 'heic-lightbox-title-group' });
        this.titleGroupEl = titleGroup;
        titleGroup.addEventListener('pointerdown', event => event.stopPropagation());
        titleGroup.addEventListener('click', event => event.stopPropagation());

        this.nameEl = titleGroup.createSpan({ cls: 'heic-lightbox-filename' });
        this.counterEl = titleGroup.createSpan({ cls: 'heic-lightbox-counter' });

        const msg = getMessages();
        this.statusBadgeEl = titleGroup.createEl('button', {
            cls: 'heic-lightbox-status-reset is-hidden',
            attr: { type: 'button', title: msg.resetTransformShortcut, 'aria-label': msg.resetTransform }
        });
        this.statusBadgeEl.addEventListener('click', event => {
            event.stopPropagation();
            this.statusBadgeEl.blur();
            this.resetTransform(true);
        });

        // Top-right: toolbar buttons pill
        const bar = this.topBarEl.createDiv({ cls: 'heic-lightbox-controls' });
        this.controlsEl = bar;
        bar.addEventListener('pointerdown', event => event.stopPropagation());
        bar.addEventListener('click', event => event.stopPropagation());

        this.button(bar, 'rotate-cw', msg.rotate90, () => this.rotateBy(90));
        this.button(bar, 'copy', msg.copyImage, () => { void this.copyCurrentImage(); });
        this.infoBtn = this.button(bar, 'info', msg.infoButton, () => this.toggleInfo());
        this.exportBtn = this.button(bar, 'download', msg.exportMenu, () => this.toggleExportMenu());

        if (Platform.isDesktopApp) {
            this.revealBtn = this.button(bar, 'folder-open', msg.revealInFolder, () => {
                const file = this.currentItem.file;
                if (file) this.host.revealInFolder(file);
            });
            this.openExtBtn = this.button(bar, 'external-link', msg.openInDefaultApp, () => {
                const item = this.currentItem;
                if (item.file) {
                    this.host.openExternalFile(item.file);
                } else if (item.externalUrl) {
                    window.open(item.externalUrl, '_blank', 'noopener,noreferrer');
                }
            });
        }

        bar.createSpan({ cls: 'heic-lightbox-divider', attr: { 'aria-hidden': 'true' } });

        if (this.items.length > 1) {
            this.filmstripBtn = this.button(bar, 'images', msg.toggleFilmstrip, () => this.toggleFilmstripMenu());
            this.syncFilmstripButtonState();
        }

        this.toggleChromeBtn = this.button(bar, 'eye-off', msg.hideChromeShortcut, () => this.toggleChromeHidden(!this.isMobile));
        this.button(bar, 'contrast', msg.invertShortcut, () => this.toggleInvert());
        this.button(bar, 'paintbrush', msg.cycleBackgroundShortcut, () => this.cycleBackground());
        this.button(bar, 'zoom-out', msg.zoomOutShortcut, () => this.zoomBy(1 / 1.35));
        this.button(bar, 'zoom-in', msg.zoomInShortcut, () => this.zoomBy(1.35));

        bar.createSpan({ cls: 'heic-lightbox-divider', attr: { 'aria-hidden': 'true' } });

        const closeBtn = this.button(bar, 'x', msg.closeShortcut, () => this.close());
        closeBtn.addClass('heic-lightbox-close');
    }

    private button(
        bar: HTMLElement,
        icon: string,
        label: string,
        onClick: () => void
    ): HTMLButtonElement {
        const btn = bar.createEl('button', {
            cls: 'heic-lightbox-button',
            attr: { 'aria-label': label, title: label, type: 'button' }
        });
        setIcon(btn, icon);
        btn.addEventListener('click', event => {
            event.stopPropagation();
            btn.blur();
            onClick();
        });
        return btn;
    }

    private buildNavArrows() {
        if (this.items.length <= 1) return;

        const makeArrow = (side: 'left' | 'right', icon: string, label: string, delta: number) => {
            const btn = this.stageEl.createEl('button', {
                cls: `heic-lightbox-nav heic-lightbox-nav-${side}`,
                attr: { 'aria-label': label, title: label, type: 'button' }
            });
            setIcon(btn, icon);
            btn.addEventListener('pointerdown', event => event.stopPropagation());
            btn.addEventListener('click', event => {
                event.stopPropagation();
                btn.blur();
                this.navigate(delta);
            });
            return btn;
        };

        const msg = getMessages();
        this.prevBtn = makeArrow('left', 'chevron-left', msg.prevImageShortcut, -1);
        this.nextBtn = makeArrow('right', 'chevron-right', msg.nextImageShortcut, 1);
    }

    private buildBottomDock() {
        const showDock = this.items.length > 1 && this.filmstripVisible;
        this.dockEl = this.root.createDiv({ cls: `heic-lightbox-dock${showDock ? '' : ' is-hidden'}` });
        this.dockEl.addEventListener('pointerdown', event => event.stopPropagation());
        this.dockEl.addEventListener('click', event => event.stopPropagation());

        if (this.items.length > 1) {
            this.filmstripEl = this.dockEl.createDiv({ cls: 'heic-lightbox-filmstrip' });
            this.filmstripEl.addEventListener('wheel', event => {
                event.stopPropagation();
                const isVerticalStrip = this.filmstripPosition === 'left' || this.filmstripPosition === 'right';
                if (!isVerticalStrip && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                    event.preventDefault();
                    this.filmstripEl!.scrollLeft += event.deltaY;
                }
            }, { passive: false });

            this.thumbEls = this.items.map((item, idx) => {
                const tile = this.filmstripEl!.createEl('button', {
                    cls: 'heic-lightbox-thumb',
                    attr: { type: 'button', title: `${idx + 1}. ${item.name}`, 'aria-label': item.name }
                });
                const initialThumb = item.thumbUrl || item.url || item.previewUrl;
                if (initialThumb) {
                    this.mountThumbImage(tile, initialThumb, item.name);
                } else {
                    tile.setText('HEIC');
                }
                tile.addEventListener('click', event => {
                    event.stopPropagation();
                    tile.blur();
                    this.goTo(idx);
                });
                return tile;
            });
        }
    }

    private mountThumbImage(tile: HTMLElement, src: string, alt: string) {
        tile.empty();
        const img = tile.createEl('img', {
            cls: 'heic-lightbox-thumb-img',
            attr: { src, alt, loading: 'lazy', decoding: 'async' }
        });
        img.draggable = false;
    }

    private updateThumbnailVisual(index: number, src: string) {
        const tile = this.thumbEls[index];
        const item = this.items[index];
        if (!tile || !item) return;
        const existingImg = tile.querySelector('img');
        if (existingImg) {
            if (existingImg.getAttribute('src') !== src) {
                existingImg.setAttribute('src', src);
            }
            return;
        }
        this.mountThumbImage(tile, src, item.name);
    }

    private updateActiveThumbnail() {
        if (this.thumbEls.length === 0) return;
        this.thumbEls.forEach((el, i) => {
            el.toggleClass('is-active', i === this.currentIndex);
        });
        const activeTile = this.thumbEls[this.currentIndex];
        if (activeTile && this.filmstripVisible) {
            const isVerticalStrip = this.filmstripPosition === 'left' || this.filmstripPosition === 'right';
            try {
                activeTile.scrollIntoView(
                    isVerticalStrip
                        ? { behavior: 'smooth', inline: 'nearest', block: 'center' }
                        : { behavior: 'smooth', inline: 'center', block: 'nearest' }
                );
            } catch {
                // Ignore if not supported.
            }
        }
    }

    private updateChrome() {
        const item = this.currentItem;
        this.nameEl.setText(item.name);
        this.nameEl.setAttribute('title', item.name);

        if (this.items.length > 1) {
            this.counterEl.setText(`${this.currentIndex + 1} / ${this.items.length}`);
            this.counterEl.removeClass('is-hidden');
        } else {
            this.counterEl.addClass('is-hidden');
        }

        if (this.prevBtn && this.nextBtn) {
            const loop = this.host.settings.loopNavigation;
            this.prevBtn.disabled = !loop && this.currentIndex === 0;
            this.nextBtn.disabled = !loop && this.currentIndex === this.items.length - 1;
        }

        if (this.revealBtn) {
            this.revealBtn.toggleClass('is-hidden', !item.file);
        }
        if (this.openExtBtn) {
            this.openExtBtn.toggleClass('is-hidden', !(item.file || item.externalUrl));
        }

        this.updateStatusBadge();
    }

    private updateStatusBadge() {
        const normRot = ((this.rotation % 360) + 360) % 360;
        const zoomed = Math.abs(this.scale - 1) > 0.02;
        if (!zoomed && normRot === 0) {
            this.statusBadgeEl.addClass('is-hidden');
            return;
        }
        const parts: string[] = [];
        if (zoomed) parts.push(`${Math.round(this.scale * 100)}%`);
        if (normRot !== 0) parts.push(`${normRot}°`);
        this.statusBadgeEl.setText(parts.join(' · '));
        this.statusBadgeEl.removeClass('is-hidden');
    }

    /* ---- Zoom / Pan / Rotation Math --------------------------------------- */

    private computeRotationFitScale(): number {
        const normRot = ((this.rotation % 360) + 360) % 360;
        if (normRot !== 90 && normRot !== 270) return 1;
        const nw = this.imgEl.naturalWidth;
        const nh = this.imgEl.naturalHeight;
        const boxW = this.imgEl.clientWidth || this.stageEl.clientWidth || activeWindow.innerWidth || 1;
        const boxH = this.imgEl.clientHeight || this.stageEl.clientHeight || activeWindow.innerHeight || 1;
        if (nw <= 0 || nh <= 0) return 1;

        const containScale = Math.min(boxW / nw, boxH / nh);
        const rw = nw * containScale;
        const rh = nh * containScale;
        if (rw <= 0 || rh <= 0) return 1;
        return Math.min(boxW / rh, boxH / rw);
    }

    private zoomBy(factor: number, clientX?: number, clientY?: number) {
        this.setScale(this.scale * factor, true, clientX, clientY);
    }

    private setScale(value: number, showToast = false, clientX?: number, clientY?: number) {
        const prevScale = this.scale;
        const nextScale = Math.min(this.MAX_SCALE, Math.max(this.MIN_SCALE, value));
        this.scale = nextScale;

        if (this.scale <= 1.001) {
            this.tx = 0;
            this.ty = 0;
        } else {
            if (clientX !== undefined && clientY !== undefined && prevScale > 0) {
                const stageRect = this.stageEl.getBoundingClientRect();
                const mx = clientX - (stageRect.left + stageRect.width / 2);
                const my = clientY - (stageRect.top + stageRect.height / 2);
                const ratio = nextScale / prevScale;
                this.tx = mx - (mx - this.tx) * ratio;
                this.ty = my - (my - this.ty) * ratio;
            }
            this.clampPan();
        }

        if (this.scale >= LIGHTBOX_ZOOM_TRIGGER) {
            this.maybeRequestFullRes();
        }
        this.applyTransform(false);
        this.updateStatusBadge();
        if (showToast) {
            this.showToast(`${Math.round(this.scale * 100)}%`);
        }
    }

    private clampPan() {
        if (this.scale <= 1.001) {
            this.tx = 0;
            this.ty = 0;
            return;
        }
        const nw = this.imgEl.naturalWidth;
        const nh = this.imgEl.naturalHeight;
        const boxW = this.imgEl.clientWidth;
        const boxH = this.imgEl.clientHeight;
        if (nw <= 0 || nh <= 0 || boxW <= 0 || boxH <= 0) return;

        const containScale = Math.min(boxW / nw, boxH / nh);
        const baseW = nw * containScale;
        const baseH = nh * containScale;
        const normRot = ((this.rotation % 360) + 360) % 360;
        const swap = normRot === 90 || normRot === 270;
        const effScale = this.scale * this.computeRotationFitScale();
        const drawnW = (swap ? baseH : baseW) * effScale;
        const drawnH = (swap ? baseW : baseH) * effScale;

        const maxTx = Math.max(0, (drawnW - boxW) / 2);
        const maxTy = Math.max(0, (drawnH - boxH) / 2);
        this.tx = Math.max(-maxTx, Math.min(maxTx, this.tx));
        this.ty = Math.max(-maxTy, Math.min(maxTy, this.ty));
    }

    private resetTransform(showToast: boolean) {
        this.scale = 1;
        this.tx = 0;
        this.ty = 0;
        this.rotation = 0;
        this.shareReady = null;
        this.applyTransform(showToast);
        this.updateStatusBadge();
        if (showToast) {
            this.showToast('100%');
        }
    }

    private applyTransform(animate: boolean) {
        const fit = this.computeRotationFitScale();
        const effScale = this.scale * fit;
        this.imgEl.setCssStyles({
            transition: animate ? 'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)' : 'none',
            transform: `translate(${this.tx}px, ${this.ty}px) scale(${effScale}) rotate(${this.rotation}deg)`
        });
        this.updateTopBarOcclusion();
    }

    private isPointInsideDisplayedImage(clientX: number, clientY: number): boolean {
        const nw = this.imgEl.naturalWidth;
        const nh = this.imgEl.naturalHeight;
        if (nw <= 0 || nh <= 0) return false;
        const rect = this.imgEl.getBoundingClientRect();
        const normRot = ((this.rotation % 360) + 360) % 360;
        const effW = normRot === 90 || normRot === 270 ? nh : nw;
        const effH = normRot === 90 || normRot === 270 ? nw : nh;
        const fit = Math.min(rect.width / effW, rect.height / effH);
        const drawnW = effW * fit;
        const drawnH = effH * fit;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        return (
            clientX >= cx - drawnW / 2 &&
            clientX <= cx + drawnW / 2 &&
            clientY >= cy - drawnH / 2 &&
            clientY <= cy + drawnH / 2
        );
    }

    /* ---- Copy Image to Clipboard ------------------------------------------ */

    private async copyCurrentImage() {
        const msg = getMessages();
        const item = this.currentItem;
        if (!this.imgEl.src || this.imgEl.naturalWidth === 0) {
            this.showToast(msg.imageNotLoadedYet);
            return;
        }

        try {
            const pngBlob = await this.renderCurrentImageToBlob(item, 'image/png');
            if (!pngBlob) {
                this.showToast(msg.copyFailed);
                return;
            }

            if (Platform.isDesktopApp) {
                try {
                    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Electron native clipboard API is desktop-only.
                    const electron = require('electron') as {
                        clipboard?: { writeImage: (img: unknown) => void };
                        nativeImage?: { createFromBuffer: (buf: Buffer) => unknown };
                    };
                    if (electron.clipboard && electron.nativeImage) {
                        const ab = await pngBlob.arrayBuffer();
                        const nImg = electron.nativeImage.createFromBuffer(Buffer.from(ab));
                        electron.clipboard.writeImage(nImg);
                        this.showToast(msg.copiedToClipboard);
                        return;
                    }
                } catch {
                    // Fall through to Web Clipboard API.
                }
            }

            if (navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem !== 'undefined') {
                await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
                this.showToast(msg.copiedToClipboard);
                return;
            }

            this.showToast(msg.copyNotSupported);
        } catch {
            this.showToast(msg.copyFailed);
        }
    }

    private async renderCurrentImageToBlob(
        item: LightboxItem,
        mime: 'image/png' | 'image/jpeg',
        quality?: number
    ): Promise<Blob | null> {
        const normRot = ((this.rotation % 360) + 360) % 360;
        const drawSource = (source: CanvasImageSource, w: number, h: number): Promise<Blob | null> => {
            const swap = normRot === 90 || normRot === 270;
            const canvas = activeDocument.createElement('canvas');
            canvas.width = swap ? h : w;
            canvas.height = swap ? w : h;
            const ctx = canvas.getContext('2d');
            if (!ctx) return Promise.resolve(null);
            if (mime === 'image/jpeg') {
                // JPEG has no alpha: flatten transparent regions onto white.
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
            }
            ctx.save();
            ctx.translate(canvas.width / 2, canvas.height / 2);
            if (normRot !== 0) {
                ctx.rotate((normRot * Math.PI) / 180);
            }
            ctx.drawImage(source, -w / 2, -h / 2, w, h);
            ctx.restore();
            return new Promise(resolve => {
                try {
                    canvas.toBlob(b => resolve(b), mime, quality);
                } catch {
                    resolve(null);
                }
            });
        };

        try {
            const blob = await drawSource(this.imgEl, this.imgEl.naturalWidth, this.imgEl.naturalHeight);
            if (blob && blob.size > 0) return blob;
        } catch {
            // Likely a CORS-tainted external image; retry via Obsidian requestUrl below.
        }

        const remoteUrl = item.externalUrl || item.url;
        if (remoteUrl && /^https?:\/\//i.test(remoteUrl)) {
            const res = await requestUrl({ url: remoteUrl });
            const rawBlob = new Blob([res.arrayBuffer]);
            const bmp = await createImageBitmap(rawBlob);
            try {
                return await drawSource(bmp, bmp.width, bmp.height);
            } finally {
                bmp.close();
            }
        }
        return null;
    }

    /* ---- Photo Info Card & Embed Link ------------------------------------- */

    private buildInfoPanel() {
        const panel = this.root.createDiv({ cls: 'heic-lightbox-info is-hidden' });
        panel.addEventListener('pointerdown', event => event.stopPropagation());
        panel.addEventListener('click', event => event.stopPropagation());

        const header = panel.createDiv({ cls: 'heic-lightbox-info-header' });
        header.createSpan({ cls: 'heic-lightbox-info-title', text: getMessages().infoTitle });
        const closeBtn = header.createEl('button', {
            cls: 'heic-lightbox-info-close',
            attr: { type: 'button', 'aria-label': getMessages().closeShortcut, title: getMessages().closeShortcut }
        });
        setIcon(closeBtn, 'x');
        closeBtn.addEventListener('click', event => {
            event.stopPropagation();
            closeBtn.blur();
            this.toggleInfo(false);
        });

        this.infoBodyEl = panel.createDiv({ cls: 'heic-lightbox-info-body' });
        this.infoPanelEl = panel;
    }

    private toggleInfo(force?: boolean) {
        const open = force ?? !this.infoOpen;
        if (open === this.infoOpen && force !== undefined) {
            if (open) void this.refreshInfoPanel();
            return;
        }
        this.infoOpen = open;
        this.infoBtn?.toggleClass('is-active', open);
        this.infoPanelEl?.toggleClass('is-hidden', !open);
        this.applyChromeState();
        if (open) {
            void this.refreshInfoPanel();
        } else {
            this.infoToken++;
        }
    }

    private async refreshInfoPanel() {
        if (!this.infoOpen || !this.infoBodyEl) return;
        const token = ++this.infoToken;
        const item = this.currentItem;
        const msg = getMessages();
        const body = this.infoBodyEl;
        body.empty();
        body.createDiv({ cls: 'heic-info-empty', text: msg.infoLoading });

        let info: LightboxImageInfo | null = null;
        if (item.file) {
            try {
                info = await this.host.resolveImageInfo(item.file);
            } catch {
                info = null;
            }
        }
        if (this.closed || token !== this.infoToken || !this.infoOpen) return;

        const width = info?.width || this.imgEl.naturalWidth || 0;
        const height = info?.height || this.imgEl.naturalHeight || 0;
        const fileSize = info?.fileSize ?? item.file?.stat.size ?? 0;
        const engine = info?.engine ?? (item.kind === 'heic' ? undefined : 'native');

        body.empty();

        // Hero badge line: 4032×3024 · 2.1 MB · 10-bit HDR · Display P3 · Hardware
        const badges: string[] = [];
        if (width > 0 && height > 0) badges.push(`${width}×${height}`);
        if (fileSize > 0) badges.push(formatFileSize(fileSize));
        if (info?.bitDepth) badges.push(`${info.bitDepth}-bit`);
        if (info?.hdrTransfer && info.hdrTransfer !== 'none') {
            badges.push(info.hdrTransfer === 'pq' ? `${msg.hdrBadge} (PQ)` : `${msg.hdrBadge} (HLG)`);
        }
        if (info?.colorSpace === 'display-p3') badges.push(msg.colorP3);
        else if (info?.colorSpace === 'srgb') badges.push(msg.colorSrgb);
        if (info?.hasAlpha) badges.push('Alpha');
        if (engine === 'webcodecs') badges.push(msg.engineHardware);
        else if (engine === 'wasm') badges.push(msg.engineWasm);
        else if (engine === 'native') badges.push(msg.engineNative);

        if (badges.length > 0) {
            const badgeWrap = body.createDiv({ cls: 'heic-info-badges' });
            for (const text of badges) {
                badgeWrap.createSpan({ cls: 'heic-info-badge', text });
            }
        }

        const addRow = (section: HTMLElement, label: string, value: string) => {
            if (!value) return;
            const row = section.createDiv({ cls: 'heic-info-row' });
            row.createSpan({ cls: 'heic-info-label', text: label });
            row.createSpan({ cls: 'heic-info-value', text: value });
        };

        const imageSection = body.createDiv({ cls: 'heic-info-section' });
        imageSection.createDiv({ cls: 'heic-info-section-title', text: msg.infoSectionImage });
        addRow(imageSection, msg.infoResolution, width > 0 && height > 0 ? `${width}×${height}` : '');
        addRow(imageSection, msg.infoFileSize, fileSize > 0 ? formatFileSize(fileSize) : '');
        if (info?.colorSpace) {
            addRow(imageSection, msg.infoColor, info.colorSpace === 'display-p3' ? msg.colorP3 : msg.colorSrgb);
        }
        if (info?.bitDepth) {
            addRow(imageSection, msg.infoBitDepth, `${info.bitDepth}-bit`);
        }
        if (engine) {
            addRow(
                imageSection,
                msg.infoEngine,
                engine === 'webcodecs' ? msg.engineHardware : engine === 'wasm' ? msg.engineWasm : msg.engineNative
            );
        }

        const exif = info?.exif;
        if (exif) {
            const camera = [exif.make, exif.model]
                .filter((part): part is string => Boolean(part && part.trim().length > 0))
                .join(' ');
            const cameraLabel = camera && exif.make && exif.model && exif.model.toLowerCase().includes(exif.make.toLowerCase())
                ? exif.model
                : camera;
            const rows: Array<[string, string]> = [];
            if (cameraLabel) rows.push([msg.infoCamera, cameraLabel]);
            if (exif.lensModel) rows.push([msg.infoLens, exif.lensModel]);
            if (exif.focalLength !== undefined) {
                const focal = `${formatNumber(exif.focalLength)} mm`;
                rows.push([
                    msg.infoFocalLength,
                    exif.focalLength35 !== undefined && Math.abs(exif.focalLength35 - exif.focalLength) > 0.5
                        ? `${focal} (≈ ${formatNumber(exif.focalLength35)} mm)`
                        : focal
                ]);
            }
            if (exif.fNumber !== undefined) rows.push([msg.infoAperture, `f/${formatNumber(exif.fNumber, 2)}`]);
            if (exif.exposureTime !== undefined) rows.push([msg.infoShutter, formatExposure(exif.exposureTime)]);
            if (exif.iso !== undefined) rows.push([msg.infoIso, formatNumber(exif.iso, 0)]);
            if (exif.dateTimeOriginal) rows.push([msg.infoTakenAt, formatExifDate(exif.dateTimeOriginal)]);

            if (rows.length > 0) {
                const exifSection = body.createDiv({ cls: 'heic-info-section' });
                exifSection.createDiv({ cls: 'heic-info-section-title', text: msg.infoSectionCapture });
                for (const [label, value] of rows) {
                    addRow(exifSection, label, value);
                }
            }
        }

        const vaultPath = info?.path ?? item.file?.path;
        if (vaultPath) {
            const linkSection = body.createDiv({ cls: 'heic-info-section' });
            linkSection.createDiv({ cls: 'heic-info-section-title', text: msg.infoSectionLink });
            linkSection.createDiv({ cls: 'heic-info-path', text: vaultPath });
            const copyBtn = linkSection.createEl('button', {
                cls: 'heic-info-copy-btn',
                attr: { type: 'button' }
            });
            setIcon(copyBtn.createSpan({ cls: 'heic-info-copy-icon' }), 'link');
            copyBtn.createSpan({ text: msg.copyEmbedLink });
            copyBtn.addEventListener('click', event => {
                event.stopPropagation();
                copyBtn.blur();
                const embed = `![[${vaultPath}]]`;
                void this.copyText(embed).then(ok => {
                    this.showToast(ok ? msg.embedLinkCopied : msg.copyTextFailed);
                });
            });
        }

        if (body.childElementCount === 0 && badges.length === 0) {
            body.createDiv({ cls: 'heic-info-empty', text: msg.infoUnavailable });
        }
    }

    private async copyText(text: string): Promise<boolean> {
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch {
            // Fall back to execCommand below.
        }
        try {
            const ta = activeDocument.createElement('textarea');
            ta.value = text;
            ta.addClass('heic-offscreen-textarea');
            activeDocument.body.appendChild(ta);
            ta.select();
            const ok = activeDocument.execCommand('copy');
            ta.remove();
            return ok;
        } catch {
            return false;
        }
    }

    /* ---- Export As JPG/PNG & System Share --------------------------------- */

    private buildExportMenu() {
        const menu = this.root.createDiv({ cls: 'heic-lightbox-export-menu is-hidden' });
        menu.addEventListener('pointerdown', event => event.stopPropagation());
        menu.addEventListener('click', event => event.stopPropagation());

        const msg = getMessages();
        const addItem = (icon: string, label: string, onClick: () => void) => {
            const btn = menu.createEl('button', { cls: 'heic-export-item', attr: { type: 'button' } });
            setIcon(btn.createSpan({ cls: 'heic-export-icon' }), icon);
            btn.createSpan({ text: label });
            btn.addEventListener('click', event => {
                event.stopPropagation();
                btn.blur();
                onClick();
            });
        };

        addItem('file-image', msg.exportJpg, () => { void this.exportCurrentImage('image/jpeg'); });
        addItem('image', msg.exportPng, () => { void this.exportCurrentImage('image/png'); });

        const nav = navigator as Navigator & { share?: unknown };
        if (typeof nav.share === 'function') {
            addItem('share-2', msg.shareImage, () => { void this.shareCurrentImage(); });
        }
        this.exportMenuEl = menu;
    }

    private toggleExportMenu(force?: boolean) {
        const open = force ?? !this.exportOpen;
        if (open) {
            if (this.filmstripMenuOpen) this.closeFilmstripMenu();
            if (!this.exportMenuEl) this.buildExportMenu();
        }
        this.exportOpen = open;
        this.exportMenuEl?.toggleClass('is-hidden', !open);
        this.exportBtn?.toggleClass('is-active', open);
        this.applyChromeState();
        if (open) {
            // Anchor the popover under the export button (works for split/center/mobile layouts).
            const anchor = (this.exportBtn ?? this.controlsEl).getBoundingClientRect();
            const menuWidth = this.exportMenuEl?.offsetWidth || 190;
            const menuHeight = this.exportMenuEl?.offsetHeight || 140;
            const rightDockReserve = (
                !this.isMobile &&
                this.root.hasClass('heic-filmstrip-right') &&
                this.root.hasClass('has-dock-visible')
            ) ? (this.dockEl?.offsetWidth || 0) : 0;
            const maxLeft = activeWindow.innerWidth - rightDockReserve - menuWidth - 10;
            const left = Math.max(10, Math.min(maxLeft, anchor.right - menuWidth));
            const top = Math.max(10, Math.min(activeWindow.innerHeight - menuHeight - 10, anchor.bottom + 8));
            this.exportMenuEl?.setCssProps({
                '--heic-export-top': `${top}px`,
                '--heic-export-left': `${left}px`,
                '--heic-export-right': 'auto'
            });
            // Pre-render a JPEG in the background so the OS share sheet can be summoned
            // synchronously from the next user click (important for iOS gesture rules).
            const nav = navigator as Navigator & { share?: unknown };
            if (typeof nav.share === 'function') {
                void this.prepareShareBlob();
            }
        }
    }

    private closeExportMenu() {
        if (!this.exportOpen) return;
        this.exportOpen = false;
        this.exportMenuEl?.addClass('is-hidden');
        this.exportBtn?.removeClass('is-active');
        this.applyChromeState();
    }

    /* ---- Filmstrip Quick Settings Popover --------------------------------- */

    private buildFilmstripMenu() {
        const menu = this.root.createDiv({ cls: 'heic-lightbox-filmstrip-menu is-hidden' });
        menu.addEventListener('pointerdown', event => event.stopPropagation());
        menu.addEventListener('click', event => event.stopPropagation());

        const msg = getMessages();

        // Row 1: Visibility toggle
        const toggleRow = menu.createDiv({ cls: 'heic-filmstrip-menu-row' });
        toggleRow.createSpan({ cls: 'heic-filmstrip-menu-label', text: msg.filmstripVisibleLabel });
        const toggleBtn = toggleRow.createEl('button', {
            cls: 'heic-filmstrip-switch',
            attr: { type: 'button', role: 'switch', 'aria-label': msg.filmstripVisibleLabel }
        });
        toggleBtn.createSpan({ cls: 'heic-filmstrip-switch-knob' });
        toggleBtn.addEventListener('click', event => {
            event.stopPropagation();
            toggleBtn.blur();
            this.toggleFilmstrip();
        });
        this.filmstripToggleBtn = toggleBtn;

        // Row 2: Position segmented control (Left / Bottom / Right)
        const posSection = menu.createDiv({ cls: 'heic-filmstrip-menu-section' });
        posSection.createDiv({ cls: 'heic-filmstrip-menu-label', text: msg.filmstripPositionLabel });
        const posGroup = posSection.createDiv({ cls: 'heic-filmstrip-pos-group' });
        const positions: Array<{ value: FilmstripPosition; icon: string; label: string }> = [
            { value: 'left', icon: 'panel-left', label: msg.filmstripPosLeftShort },
            { value: 'bottom', icon: 'panel-bottom', label: msg.filmstripPosBottomShort },
            { value: 'right', icon: 'panel-right', label: msg.filmstripPosRightShort },
        ];
        this.filmstripPosBtns.clear();
        for (const item of positions) {
            const btn = posGroup.createEl('button', {
                cls: 'heic-filmstrip-pos-btn',
                attr: { type: 'button', 'aria-label': item.label }
            });
            setIcon(btn.createSpan({ cls: 'heic-filmstrip-pos-icon' }), item.icon);
            btn.createSpan({ text: item.label });
            btn.addEventListener('click', event => {
                event.stopPropagation();
                btn.blur();
                this.setFilmstripPosition(item.value);
            });
            this.filmstripPosBtns.set(item.value, btn);
        }

        // Row 3: Thumbnail size slider (36..192 px)
        const sizeSection = menu.createDiv({ cls: 'heic-filmstrip-menu-section' });
        const sizeHeader = sizeSection.createDiv({ cls: 'heic-filmstrip-menu-row' });
        sizeHeader.createSpan({ cls: 'heic-filmstrip-menu-label', text: msg.filmstripSizeLabel });
        this.filmstripSizeValueEl = sizeHeader.createSpan({
            cls: 'heic-filmstrip-size-value',
            text: `${this.filmstripSize} px`
        });

        const slider = sizeSection.createEl('input', {
            cls: 'heic-filmstrip-size-slider',
            attr: {
                type: 'range',
                min: '36',
                max: '192',
                step: '4',
                value: String(this.filmstripSize),
                'aria-label': msg.filmstripSizeLabel
            }
        });
        slider.addEventListener('input', () => {
            this.setFilmstripSize(Number(slider.value), false);
        });
        slider.addEventListener('change', () => {
            this.setFilmstripSize(Number(slider.value), true);
        });
        this.filmstripSizeInput = slider;

        this.filmstripMenuEl = menu;
        this.syncFilmstripMenuState();
    }

    private syncFilmstripMenuState() {
        if (this.filmstripToggleBtn) {
            this.filmstripToggleBtn.toggleClass('is-on', this.filmstripVisible);
            this.filmstripToggleBtn.setAttribute('aria-checked', String(this.filmstripVisible));
        }
        for (const [pos, btn] of this.filmstripPosBtns) {
            btn.toggleClass('is-active', pos === this.filmstripPosition);
        }
        if (this.filmstripSizeInput && Number(this.filmstripSizeInput.value) !== this.filmstripSize) {
            this.filmstripSizeInput.value = String(this.filmstripSize);
        }
        if (this.filmstripSizeValueEl) {
            this.filmstripSizeValueEl.setText(`${this.filmstripSize} px`);
        }
    }

    private positionFilmstripMenu() {
        if (!this.filmstripMenuEl) return;
        const anchor = (this.filmstripBtn ?? this.controlsEl).getBoundingClientRect();
        const menuWidth = this.filmstripMenuEl.offsetWidth || 236;
        const menuHeight = this.filmstripMenuEl.offsetHeight || 176;
        const rightDockReserve = (
            !this.isMobile &&
            this.root.hasClass('heic-filmstrip-right') &&
            this.root.hasClass('has-dock-visible')
        ) ? (this.dockEl?.offsetWidth || 0) : 0;
        const maxLeft = activeWindow.innerWidth - rightDockReserve - menuWidth - 10;
        const preferredLeft = anchor.left + anchor.width / 2 - menuWidth / 2;
        const left = Math.max(10, Math.min(maxLeft, preferredLeft));
        const top = Math.max(10, Math.min(activeWindow.innerHeight - menuHeight - 10, anchor.bottom + 8));
        this.filmstripMenuEl.setCssProps({
            '--heic-filmstrip-menu-top': `${top}px`,
            '--heic-filmstrip-menu-left': `${left}px`
        });
    }

    private toggleFilmstripMenu(force?: boolean) {
        if (this.items.length <= 1) return;
        const open = force ?? !this.filmstripMenuOpen;
        if (open) {
            if (this.exportOpen) this.closeExportMenu();
            if (!this.filmstripMenuEl) this.buildFilmstripMenu();
        }
        this.filmstripMenuOpen = open;
        this.filmstripMenuEl?.toggleClass('is-hidden', !open);
        this.syncFilmstripButtonState();
        this.syncFilmstripMenuState();
        this.applyChromeState();
        if (open) {
            this.positionFilmstripMenu();
        }
    }

    private closeFilmstripMenu() {
        if (!this.filmstripMenuOpen) return;
        this.filmstripMenuOpen = false;
        this.filmstripMenuEl?.addClass('is-hidden');
        this.syncFilmstripButtonState();
        this.applyChromeState();
    }

    private setFilmstripPosition(pos: FilmstripPosition) {
        const changed = this.filmstripPosition !== pos;
        this.filmstripPosition = pos;
        this.host.settings.filmstripPosition = pos;
        this.root.removeClass('heic-filmstrip-bottom', 'heic-filmstrip-left', 'heic-filmstrip-right');
        this.root.addClass(`heic-filmstrip-${pos}`);

        if (!this.filmstripVisible) {
            this.filmstripVisible = true;
            this.syncDockVisibility();
            this.syncFilmstripButtonState();
            this.populateNearbyHeicThumbnails();
        }

        this.syncFilmstripMenuState();
        if (this.scale > 1.001) {
            this.clampPan();
        }
        this.applyTransform(false);
        this.updateActiveThumbnail();
        if (this.filmstripMenuOpen) {
            this.positionFilmstripMenu();
        }
        if (changed) {
            this.filmstripDirty = false;
            void this.host.saveSettings?.();
        }
    }

    private setFilmstripSize(rawSize: number, commit: boolean) {
        const clamped = Math.min(192, Math.max(36, Math.round(rawSize)));
        const changed = this.filmstripSize !== clamped;
        this.filmstripSize = clamped;
        this.host.settings.filmstripSize = clamped;
        this.root.setCssProps({ '--heic-thumb-size': `${clamped}px` });

        if (!this.filmstripVisible) {
            this.filmstripVisible = true;
            this.syncDockVisibility();
            this.syncFilmstripButtonState();
            this.populateNearbyHeicThumbnails();
        }

        this.syncFilmstripMenuState();
        if (this.scale > 1.001) {
            this.clampPan();
        }
        this.applyTransform(false);
        if (this.filmstripMenuOpen) {
            this.positionFilmstripMenu();
        }
        if (changed) {
            this.filmstripDirty = true;
        }
        if (commit && this.filmstripDirty) {
            this.filmstripDirty = false;
            void this.host.saveSettings?.();
        }
    }

    private async prepareShareBlob(): Promise<void> {
        const item = this.currentItem;
        if (!item || !this.imgEl.src || this.imgEl.naturalWidth === 0) return;
        if (this.shareReady?.itemId === item.id) return;
        const blob = await this.renderCurrentImageToBlob(item, 'image/jpeg', 0.92);
        if (!blob || this.closed) return;
        const baseName = this.fileBaseName(item);
        this.shareReady = { itemId: item.id, blob, fileName: `${baseName}.jpg` };
    }

    private fileBaseName(item: LightboxItem): string {
        if (item.file?.basename) return item.file.basename;
        const stripped = item.name.replace(/\.[^./\\]+$/, '');
        return stripped || 'image';
    }

    private async tryShareFile(blob: Blob, fileName: string, title: string): Promise<boolean> {
        const nav = navigator as Navigator & {
            canShare?: (data: ShareData) => boolean;
            share?: (data: ShareData) => Promise<void>;
        };
        if (typeof nav.share !== 'function' || typeof File === 'undefined') return false;
        const file = new File([blob], fileName, { type: blob.type || 'image/jpeg' });
        const data: ShareData = { files: [file], title, text: fileName };
        if (typeof nav.canShare === 'function' && !nav.canShare(data)) return false;
        await nav.share(data);
        return true;
    }

    private triggerDownload(blob: Blob, fileName: string) {
        const url = URL.createObjectURL(blob);
        const anchor = activeDocument.createElement('a');
        anchor.href = url;
        anchor.download = fileName;
        anchor.addClass('heic-download-anchor');
        activeDocument.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    }

    private async exportCurrentImage(mime: 'image/jpeg' | 'image/png') {
        this.closeExportMenu();
        const msg = getMessages();
        const item = this.currentItem;
        if (!item || !this.imgEl.src || this.imgEl.naturalWidth === 0) {
            this.showToast(msg.imageNotLoadedYet);
            return;
        }
        // On mobile, JPG export reuses the pre-rendered blob and hands it to the OS
        // share sheet before any await, so iOS still sees the click's user activation.
        const ready = this.shareReady && this.shareReady.itemId === item.id ? this.shareReady : null;
        if (this.isMobile && mime === 'image/jpeg' && ready) {
            try {
                const shared = await this.tryShareFile(ready.blob, ready.fileName, item.name);
                if (shared) {
                    this.toastEl.removeClass('is-visible');
                    return;
                }
            } catch (err) {
                if ((err as { name?: string } | null)?.name === 'AbortError') {
                    this.showToast(msg.shareCancelled);
                    return;
                }
            }
            this.triggerDownload(ready.blob, ready.fileName);
            this.showToast(msg.exportSaved(ready.fileName));
            return;
        }

        this.showToast(msg.exportPreparing, 30000);
        try {
            const blob = await this.renderCurrentImageToBlob(item, mime, mime === 'image/jpeg' ? 0.92 : undefined);
            if (!blob) {
                this.showToast(msg.exportFailed);
                return;
            }
            const fileName = `${this.fileBaseName(item)}.${mime === 'image/png' ? 'png' : 'jpg'}`;
            if (this.isMobile) {
                const shared = await this.tryShareFile(blob, fileName, item.name);
                if (shared) {
                    this.toastEl.removeClass('is-visible');
                    return;
                }
            }
            this.triggerDownload(blob, fileName);
            this.showToast(msg.exportSaved(fileName));
        } catch (err) {
            if ((err as { name?: string } | null)?.name === 'AbortError') {
                this.showToast(msg.shareCancelled);
            } else {
                this.showToast(msg.exportFailed);
            }
        }
    }

    private async shareCurrentImage() {
        this.closeExportMenu();
        const msg = getMessages();
        const item = this.currentItem;
        if (!item || !this.imgEl.src || this.imgEl.naturalWidth === 0) {
            this.showToast(msg.imageNotLoadedYet);
            return;
        }

        const ready = this.shareReady && this.shareReady.itemId === item.id ? this.shareReady : null;
        if (ready) {
            // Call navigator.share synchronously while the click's user activation is still alive.
            try {
                const shared = await this.tryShareFile(ready.blob, ready.fileName, item.name);
                if (!shared) {
                    this.triggerDownload(ready.blob, ready.fileName);
                    this.showToast(msg.exportSaved(ready.fileName));
                }
            } catch (err) {
                if ((err as { name?: string } | null)?.name === 'AbortError') {
                    this.showToast(msg.shareCancelled);
                } else {
                    this.showToast(msg.shareFailed);
                }
            }
            return;
        }

        this.showToast(msg.exportPreparing, 30000);
        try {
            const blob = await this.renderCurrentImageToBlob(item, 'image/jpeg', 0.92);
            if (!blob) {
                this.showToast(msg.exportFailed);
                return;
            }
            const fileName = `${this.fileBaseName(item)}.jpg`;
            const shared = await this.tryShareFile(blob, fileName, item.name);
            if (shared) {
                this.toastEl.removeClass('is-visible');
                return;
            }
            this.triggerDownload(blob, fileName);
            this.showToast(msg.exportSaved(fileName));
        } catch (err) {
            if ((err as { name?: string } | null)?.name === 'AbortError') {
                this.showToast(msg.shareCancelled);
            } else {
                this.showToast(msg.shareFailed);
            }
        }
    }

    /* ---- Pointer / Touch / Wheel Gestures --------------------------------- */

    private pointerDistance(): number {
        const [a, b] = [...this.pointers.values()];
        return Math.hypot(a.x - b.x, a.y - b.y);
    }

    private bindGestures() {
        const surface = this.stageEl;

        surface.addEventListener('pointerdown', event => {
            if (event.button !== 0 && event.pointerType === 'mouse') return;
            try {
                surface.setPointerCapture(event.pointerId);
            } catch {
                // Ignore synthetic capture failures.
            }
            this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

            if (this.pointers.size === 1) {
                const onImage = this.isPointInsideDisplayedImage(event.clientX, event.clientY);
                this.tapStart = { x: event.clientX, y: event.clientY, time: Date.now(), onImage };
                if (this.scale > 1.01) {
                    this.panStart = { x: event.clientX, y: event.clientY, tx: this.tx, ty: this.ty };
                    this.swipeStart = null;
                    surface.addClass('is-grabbing');
                } else {
                    this.panStart = null;
                    this.swipeStart = { x: event.clientX, y: event.clientY, time: Date.now(), axis: null };
                }
            } else if (this.pointers.size === 2) {
                this.tapStart = null;
                this.panStart = null;
                this.swipeStart = null;
                this.pinchStartDistance = this.pointerDistance();
                this.pinchStartScale = this.scale;
            }
        });

        surface.addEventListener('pointermove', event => {
            const p = this.pointers.get(event.pointerId);
            if (!p) return;
            p.x = event.clientX;
            p.y = event.clientY;

            if (this.tapStart && Math.hypot(event.clientX - this.tapStart.x, event.clientY - this.tapStart.y) > 10) {
                this.tapStart = null;
            }

            if (this.pointers.size === 2 && this.pinchStartDistance > 0) {
                this.setScale(this.pinchStartScale * (this.pointerDistance() / this.pinchStartDistance), false);
            } else if (this.pointers.size === 1 && this.panStart) {
                const rawTx = this.panStart.tx + (event.clientX - this.panStart.x);
                const rawTy = this.panStart.ty + (event.clientY - this.panStart.y);
                this.tx = rawTx;
                this.ty = rawTy;
                this.clampPan();
                if (this.tx !== rawTx) {
                    this.panStart.x = event.clientX;
                    this.panStart.tx = this.tx;
                }
                if (this.ty !== rawTy) {
                    this.panStart.y = event.clientY;
                    this.panStart.ty = this.ty;
                }
                this.applyTransform(false);
            } else if (this.pointers.size === 1 && this.swipeStart) {
                const dx = event.clientX - this.swipeStart.x;
                const dy = event.clientY - this.swipeStart.y;
                if (this.swipeStart.axis === null) {
                    if (this.items.length > 1 && Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.2) {
                        this.swipeStart.axis = 'x';
                    } else if (this.isMobile && dy > 14 && dy > Math.abs(dx) * 1.2) {
                        this.swipeStart.axis = 'y';
                    }
                }
                if (this.swipeStart.axis === 'x') {
                    this.tx = dx * 0.55;
                    this.applyTransform(false);
                } else if (this.swipeStart.axis === 'y') {
                    this.ty = Math.max(0, dy * 0.85);
                    this.applyTransform(false);
                }
            }
        });

        const endPointer = (event: PointerEvent) => {
            if (!this.pointers.delete(event.pointerId)) return;
            if (this.pointers.size < 2) this.pinchStartDistance = 0;

            if (this.pointers.size === 0) {
                const tap = this.tapStart;
                const swipe = this.swipeStart;
                this.tapStart = null;
                this.panStart = null;
                this.swipeStart = null;
                surface.removeClass('is-grabbing');

                if (swipe && swipe.axis === 'x') {
                    const dx = event.clientX - swipe.x;
                    const dt = Date.now() - swipe.time;
                    const threshold = dt < 260 ? 35 : 65;
                    if (Math.abs(dx) >= threshold) {
                        this.navigate(dx > 0 ? -1 : 1);
                    } else {
                        this.tx = 0;
                        this.applyTransform(true);
                    }
                    return;
                }

                if (swipe && swipe.axis === 'y') {
                    const dy = event.clientY - swipe.y;
                    const dt = Date.now() - swipe.time;
                    const threshold = dt < 260 ? 55 : 95;
                    if (dy >= threshold) {
                        this.close();
                    } else {
                        this.ty = 0;
                        this.applyTransform(true);
                    }
                    return;
                }

                if (tap && Date.now() - tap.time < 320) {
                    const now = Date.now();
                    const prev = this.lastTap;
                    const isDouble = prev !== null
                        && (now - prev.time) < 280
                        && Math.hypot(tap.x - prev.x, tap.y - prev.y) < 30;

                    if (isDouble) {
                        this.lastTap = null;
                        if (this.singleTapTimer !== null) {
                            window.clearTimeout(this.singleTapTimer);
                            this.singleTapTimer = null;
                        }
                        if (this.scale > 1.05) {
                            this.setScale(1, true);
                        } else {
                            this.setScale(2, true, tap.x, tap.y);
                        }
                        return;
                    }

                    this.lastTap = { x: tap.x, y: tap.y, time: now };

                    if (this.scale <= 1.01) {
                        if (!tap.onImage) {
                            this.close();
                        } else {
                            if (this.singleTapTimer !== null) {
                                window.clearTimeout(this.singleTapTimer);
                            }
                            this.singleTapTimer = window.setTimeout(() => {
                                this.singleTapTimer = null;
                                if (!this.closed && this.scale <= 1.01) {
                                    if (this.isMobile) {
                                        this.toggleChromeHidden(false);
                                    } else {
                                        this.close();
                                    }
                                }
                            }, 250);
                        }
                    }
                }
            }
        };

        surface.addEventListener('pointerup', endPointer);
        surface.addEventListener('pointercancel', endPointer);

        surface.addEventListener('wheel', event => {
            event.preventDefault();
            const factor = Math.exp(-event.deltaY * 0.0018);
            this.setScale(this.scale * factor, true, event.clientX, event.clientY);
        }, { passive: false });
    }
}
