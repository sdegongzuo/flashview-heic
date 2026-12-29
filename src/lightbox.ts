import { Platform, TFile, requestUrl, setIcon } from 'obsidian';
import { getMessages } from './i18n';
import { BackgroundMode, FlashViewSettings } from './settings';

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

export interface LightboxHost {
    settings: HeicViewerSettings;
    resolveHeicInline(file: TFile, highPriority: boolean): Promise<{ url: string; fullUrl?: string; downscaled: boolean }>;
    resolveHeicFull(file: TFile): Promise<string | null>;
    resolveHeicQuickThumb(file: TFile): Promise<string | null>;
    openExternalFile(file: TFile): void;
    revealInFolder(file: TFile): void;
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
    private thumbEls: HTMLElement[] = [];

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
    private chromeHidden = false;
    private topBarElevated = false;

    private toastTimer: number | null = null;
    private peekHideTimer: number | null = null;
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
                this.close();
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
            this.applyTransform(false);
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
        this.root.toggleClass('is-mobile', this.isMobile);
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
        if (this.peekHideTimer !== null) {
            window.clearTimeout(this.peekHideTimer);
            this.peekHideTimer = null;
        }
        if (this.singleTapTimer !== null) {
            window.clearTimeout(this.singleTapTimer);
            this.singleTapTimer = null;
        }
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

    private showToast(message: string) {
        this.toastEl.setText(message);
        this.toastEl.addClass('is-visible');
        if (this.toastTimer !== null) {
            window.clearTimeout(this.toastTimer);
        }
        this.toastTimer = window.setTimeout(() => {
            this.toastEl.removeClass('is-visible');
            this.toastTimer = null;
        }, 1000);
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
        this.applyTransform(true);
        this.updateStatusBadge();
        const norm = ((this.rotation % 360) + 360) % 360;
        this.showToast(`${norm}°`);
    }

    private syncDockVisibility() {
        if (!this.dockEl) return;
        const show = !this.chromeHidden && this.items.length > 1 && this.filmstripVisible;
        this.dockEl.toggleClass('is-hidden', !show);
    }

    private toggleFilmstrip() {
        if (this.items.length <= 1) return;
        this.filmstripVisible = !this.filmstripVisible;
        this.syncDockVisibility();
        this.filmstripBtn?.toggleClass('is-active', this.filmstripVisible);
        this.applyTransform(false);
        if (this.filmstripVisible) {
            this.updateActiveThumbnail();
            this.populateNearbyHeicThumbnails();
        }
    }

    private clearPeekHideTimer() {
        if (this.peekHideTimer !== null) {
            window.clearTimeout(this.peekHideTimer);
            this.peekHideTimer = null;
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
        this.topBarEl.toggleClass('is-elevated', this.isMobile || this.topBarElevated);
        this.syncDockVisibility();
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
            this.clearPeekHideTimer();
            this.topBarElevated = false;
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
            x >= rect.left - 18 &&
            x <= rect.right + 18 &&
            y >= 0 &&
            y <= Math.max(56, rect.bottom + 10)
        );
    }

    private bindTopBarHoverElevate() {
        this.root.addEventListener('pointermove', event => {
            if (this.isMobile || this.chromeHidden || this.closed || event.pointerType === 'touch') return;
            const split = this.topBarEl.hasClass('is-split');
            const nearBar = split
                ? this.isNearRect(this.titleGroupEl.getBoundingClientRect(), event.clientX, event.clientY) ||
                  this.isNearRect(this.controlsEl.getBoundingClientRect(), event.clientX, event.clientY)
                : this.isNearRect(this.topBarEl.getBoundingClientRect(), event.clientX, event.clientY);
            const target = event.target as Node;
            const inInteractive = this.topBarElevated && (
                split
                    ? this.titleGroupEl.contains(target) || this.controlsEl.contains(target)
                    : this.topBarEl.contains(target)
            );

            if (nearBar || inInteractive || this.hasFilenameSelection()) {
                this.clearPeekHideTimer();
                if (!this.topBarElevated) {
                    this.topBarElevated = true;
                    this.applyChromeState();
                }
            } else if (this.topBarElevated && event.buttons === 0) {
                if (this.peekHideTimer === null) {
                    this.peekHideTimer = window.setTimeout(() => {
                        this.peekHideTimer = null;
                        if (!this.closed && !this.hasFilenameSelection()) {
                            this.topBarElevated = false;
                            this.applyChromeState();
                        }
                    }, 180);
                }
            }
        });

        this.root.addEventListener('pointerleave', () => {
            if (this.isMobile || !this.topBarElevated || this.closed) return;
            this.clearPeekHideTimer();
            this.peekHideTimer = window.setTimeout(() => {
                this.peekHideTimer = null;
                if (!this.closed && !this.hasFilenameSelection()) {
                    this.topBarElevated = false;
                    this.applyChromeState();
                }
            }, 180);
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

        if (this.items.length > 1) {
            this.filmstripBtn = this.button(bar, 'images', msg.toggleFilmstrip, () => this.toggleFilmstrip());
            this.filmstripBtn.toggleClass('is-active', this.filmstripVisible);
        }

        this.toggleChromeBtn = this.button(bar, 'eye-off', msg.hideChromeShortcut, () => this.toggleChromeHidden(!this.isMobile));
        this.button(bar, 'contrast', msg.invertShortcut, () => this.toggleInvert());
        this.button(bar, 'paintbrush', msg.cycleBackgroundShortcut, () => this.cycleBackground());
        this.button(bar, 'zoom-out', msg.zoomOutShortcut, () => this.zoomBy(1 / 1.35));
        this.button(bar, 'zoom-in', msg.zoomInShortcut, () => this.zoomBy(1.35));
        this.button(bar, 'x', msg.closeShortcut, () => this.close());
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
                if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                    event.preventDefault();
                    event.stopPropagation();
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
            try {
                activeTile.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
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
        } else if (clientX !== undefined && clientY !== undefined && prevScale > 0) {
            const stageRect = this.stageEl.getBoundingClientRect();
            const mx = clientX - (stageRect.left + stageRect.width / 2);
            const my = clientY - (stageRect.top + stageRect.height / 2);
            const ratio = nextScale / prevScale;
            this.tx = mx - (mx - this.tx) * ratio;
            this.ty = my - (my - this.ty) * ratio;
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

    private resetTransform(showToast: boolean) {
        this.scale = 1;
        this.tx = 0;
        this.ty = 0;
        this.rotation = 0;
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
            const pngBlob = await this.renderCurrentImageToPngBlob(item);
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

    private async renderCurrentImageToPngBlob(item: LightboxItem): Promise<Blob | null> {
        const normRot = ((this.rotation % 360) + 360) % 360;
        const drawSourceToPng = (source: CanvasImageSource, w: number, h: number): Promise<Blob | null> => {
            const swap = normRot === 90 || normRot === 270;
            const canvas = activeDocument.createElement('canvas');
            canvas.width = swap ? h : w;
            canvas.height = swap ? w : h;
            const ctx = canvas.getContext('2d');
            if (!ctx) return Promise.resolve(null);
            ctx.save();
            ctx.translate(canvas.width / 2, canvas.height / 2);
            if (normRot !== 0) {
                ctx.rotate((normRot * Math.PI) / 180);
            }
            ctx.drawImage(source, -w / 2, -h / 2, w, h);
            ctx.restore();
            return new Promise(resolve => canvas.toBlob(b => resolve(b), 'image/png'));
        };

        try {
            const blob = await drawSourceToPng(this.imgEl, this.imgEl.naturalWidth, this.imgEl.naturalHeight);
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
                return await drawSourceToPng(bmp, bmp.width, bmp.height);
            } finally {
                bmp.close();
            }
        }
        return null;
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
                this.tx = this.panStart.tx + (event.clientX - this.panStart.x);
                this.ty = this.panStart.ty + (event.clientY - this.panStart.y);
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
