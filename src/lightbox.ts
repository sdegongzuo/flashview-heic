import { App, Modal, Platform, TFile, requestUrl, setIcon } from 'obsidian';
import type { HeicExifInfo } from './decode/webcodecs-heic';
import { AnnotateOverlay } from './features/annotate-editor';
import { isDarkTheme, isMostlyLightSource } from './features/auto-invert';
import { drawWatermark } from './features/export-watermark';
import { CompareItemOption, CompareOverlay } from './features/compare-view';
import {
    GalleryGridHostActions,
    GalleryGridItem,
    GalleryGridOverlay,
    GalleryGridPreferences,
    GalleryGridSelectOptions,
    GridActionResult,
    GridMoveResult,
    GridPreviewResult,
    GridRenameResult,
    GridTrashResult
} from './features/gallery-grid';
import { computeGridThumbEdge, extractExt, type GridFitMode } from './features/gallery-grid-logic';
import { arrayBufferToBase64 } from './features/note-image-utils';
import { LivePhotoController } from './features/live-photo';
import { ZoomMinimap } from './features/minimap';
import { computeOneToOneForElement, isAtOneToOneScale } from './features/pixel-zoom';
import { ShortcutsOverlay } from './features/shortcuts-overlay';
import { SlideshowController } from './features/slideshow';
import {
    GalleryScope,
    buildMapLinks,
    findImageBacklinks,
    formatGpsCoordinates,
    formatPhotoCaption,
    freezeTrashNote,
    freezeTrashTarget,
    renameVaultImage,
    trashFrozenVaultImage,
    trashVaultImage
} from './features/vault-actions';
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

const GRID_IMAGE_MIME_BY_EXT: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    jfif: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    avif: 'image/avif',
    ico: 'image/x-icon',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    heic: 'image/heic',
    heif: 'image/heif',
    hif: 'image/heif'
};

function gridMimeForExtension(ext: string): string {
    return GRID_IMAGE_MIME_BY_EXT[ext.replace(/^\.+/, '').toLowerCase()] ?? 'application/octet-stream';
}

function surfaceFromCssColor(raw: string): 'dark' | 'light' | null {
    const color = raw.trim().toLowerCase();
    if (!color) return null;
    if (color === 'black') return 'dark';
    if (color === 'white') return 'light';
    const luminance = (r: number, g: number, b: number): number => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(color);
    if (hex) {
        const h = hex[1];
        const full = h.length === 3 ? h.split('').map(ch => ch + ch).join('') : h;
        const r = parseInt(full.slice(0, 2), 16);
        const g = parseInt(full.slice(2, 4), 16);
        const b = parseInt(full.slice(4, 6), 16);
        if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
        return luminance(r, g, b) < 0.5 ? 'dark' : 'light';
    }
    const rgb = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)/.exec(color);
    if (rgb) {
        const r = Number(rgb[1]);
        const g = Number(rgb[2]);
        const b = Number(rgb[3]);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
            return luminance(r, g, b) < 0.5 ? 'dark' : 'light';
        }
    }
    return null;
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
    app?: App;
    settings: HeicViewerSettings;
    resolveHeicInline(file: TFile, highPriority: boolean): Promise<{ url: string; fullUrl?: string; downscaled: boolean }>;
    resolveHeicFull(file: TFile): Promise<string | null>;
    resolveHeicQuickThumb(file: TFile): Promise<string | null>;
    resolveStandardThumb?(file: TFile): Promise<string | null>;
    resolveGridThumb?(file: TFile, fit: GridFitMode, edge: number): Promise<string | null>;
    resolveFilmstripThumb?(file: TFile, edge: number): Promise<string | null>;
    resolveImageInfo(file: TFile): Promise<LightboxImageInfo | null>;
    collectGalleryForScope?: (file: TFile, scope: GalleryScope) => { items: LightboxItem[]; initialIndex: number };
    openExternalFile(file: TFile): void;
    revealInFolder(file: TFile): void;
    saveSettings?: () => Promise<void> | void;
    onClosed?: () => void;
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

class LightboxModalHost extends Modal {
    private mounted = false;
    private closing = false;

    constructor(app: App, private lightbox: ImageLightbox) {
        super(app);
    }

    onOpen(): void {
        this.mounted = true;
        this.containerEl.addClass('heic-lightbox-modal-container');
        this.modalEl.addClass('heic-lightbox-modal');
        this.contentEl.addClass('heic-lightbox-modal-content');
        this.lightbox.mountInHostModal(this.contentEl, this);
    }

    close(): void {
        if (this.closing) return;
        // Give the lightbox (and its annotate discard guard) a chance to keep the
        // modal on screen before Obsidian tears the content down.
        if (this.mounted && !this.lightbox.requestHostModalClose()) return;
        this.closing = true;
        super.close();
    }

    onClose(): void {
        this.contentEl.empty();
        if (this.mounted) {
            this.mounted = false;
            this.lightbox.onHostModalClosed();
        }
    }
}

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
    private previousFocus: HTMLElement | null = null;
    private prevBtn: HTMLButtonElement | null = null;
    private nextBtn: HTMLButtonElement | null = null;
    private nameEl!: HTMLElement;
    private renameBtn: HTMLButtonElement | null = null;
    private renameWrapEl: HTMLElement | null = null;
    private renameInputEl: HTMLInputElement | null = null;
    private counterBtn!: HTMLButtonElement;
    private scopeMenuEl: HTMLElement | null = null;
    private scopeBtns = new Map<GalleryScope, HTMLButtonElement>();
    private statusBadgeEl!: HTMLButtonElement;
    private filmstripEl: HTMLElement | null = null;
    private filmstripBtn: HTMLButtonElement | null = null;
    private gridBtn: HTMLButtonElement | null = null;
    private compareBtn: HTMLButtonElement | null = null;
    private slideshowBtn: HTMLButtonElement | null = null;
    private annotateBtn: HTMLButtonElement | null = null;
    private trashBtn: HTMLButtonElement | null = null;
    private oneToOneBtn: HTMLButtonElement | null = null;
    private toggleChromeBtn: HTMLButtonElement | null = null;
    private revealBtn: HTMLButtonElement | null = null;
    private openExtBtn: HTMLButtonElement | null = null;
    private infoBtn: HTMLButtonElement | null = null;
    private exportBtn: HTMLButtonElement | null = null;
    private moreBtn: HTMLButtonElement | null = null;
    private shortcutsBtn: HTMLButtonElement | null = null;
    private infoPanelEl: HTMLElement | null = null;
    private infoBodyEl: HTMLElement | null = null;
    private exportMenuEl: HTMLElement | null = null;
    private moreMenuEl: HTMLElement | null = null;
    private trashMenuEl: HTMLElement | null = null;
    private trashRemoveEmbedsInput: HTMLInputElement | null = null;
    private trashCancelBtn: HTMLButtonElement | null = null;
    private trashConfirmBtn: HTMLButtonElement | null = null;
    private filmstripMenuEl: HTMLElement | null = null;
    private filmstripToggleBtn: HTMLButtonElement | null = null;
    private filmstripPosBtns = new Map<FilmstripPosition, HTMLButtonElement>();
    private filmstripSizeInput: HTMLInputElement | null = null;
    private filmstripSizeValueEl: HTMLElement | null = null;
    private thumbEls: HTMLElement[] = [];

    private livePhoto: LivePhotoController | null = null;
    private slideshow: SlideshowController | null = null;
    private compareOverlay: CompareOverlay | null = null;
    private annotateOverlay: AnnotateOverlay | null = null;
    private gridOverlay: GalleryGridOverlay | null = null;
    private shortcutsOverlay: ShortcutsOverlay | null = null;
    private minimap: ZoomMinimap | null = null;

    private initialNoteItems: LightboxItem[] = [];
    private itemRotations = new Map<string, number>();
    private currentScope: GalleryScope = 'note';
    private hasNoteScope = true;
    private scopeMenuOpen = false;
    private renaming = false;
    private trashConfirmOpen = false;
    private infoOpen = false;
    private infoToken = 0;
    private exportOpen = false;
    private moreMenuOpen = false;
    private filmstripMenuOpen = false;
    private filmstripDirty = false;
    private shareReady: { itemId: string; blob: Blob; fileName: string; watermark: string } | null = null;

    private isMobile = false;
    private closed = false;
    private usingModal = false;
    private hostModal: Modal | null = null;
    private currentIndex: number;
    private loadToken = 0;
    private fullRequestedIds = new Set<string>();
    private retriedEvictedIds = new Set<string>();
    private preloadedUrls = new Set<string>();
    private filmstripThumbEdges = new Map<string, number>();
    private ownedTempUrls = new Set<string>();

    private scale = 1;
    private tx = 0;
    private ty = 0;
    private rotation = 0;
    private readonly MIN_SCALE = 0.2;
    private readonly MAX_SCALE = 8;

    private background: LightboxBackground = 'default';
    private invert = false;
    private invertTouched = false;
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
    private prefetchTimer: number | null = null;
    private lastTap: { x: number; y: number; time: number } | null = null;

    private pointers = new Map<number, { x: number; y: number }>();
    private pinchStartDistance = 0;
    private pinchStartScale = 1;
    private panStart: { x: number; y: number; tx: number; ty: number } | null = null;
    private swipeStart: { x: number; y: number; time: number; axis: null | 'x' | 'y' } | null = null;
    private tapStart: { x: number; y: number; time: number; onImage: boolean } | null = null;
    private cachedStageRect: DOMRect | null = null;
    private cachedImgW = 0;
    private cachedImgH = 0;
    private cachedStageW = 0;
    private cachedStageH = 0;
    private gestureRafId: number | null = null;
    private gestureEndTimer: number | null = null;
    private gesturePendingAnimate = false;

    private onKeyDown = (event: KeyboardEvent) => {
        if (this.closed) return;
        if (event.isComposing || event.keyCode === 229) return;

        if (this.shortcutsOverlay?.isOpen()) {
            this.shortcutsOverlay.handleKeyDown(event);
            return;
        }
        if (this.gridOverlay?.isOpen()) {
            this.gridOverlay.handleKeyDown(event);
            return;
        }
        if (this.annotateOverlay?.isOpen()) {
            this.annotateOverlay.handleKeyDown(event);
            return;
        }
        if (this.compareOverlay?.isOpen()) {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                this.compareOverlay.close();
            }
            return;
        }
        if (this.renaming) {
            return;
        }
        if (this.trashConfirmOpen) {
            // Only Escape is handled globally. Enter/Space are left to the focused
            // button so tabbing to Cancel and pressing Enter cannot trigger deletion.
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                this.closeTrashConfirm();
            }
            return;
        }

        const key = event.key;
        const lower = key.toLowerCase();
        const mod = event.ctrlKey || event.metaKey;

        // Let form controls and keyboard-focused buttons handle their own keys natively
        // (range sliders, checkboxes, Space/Enter button activation) instead of being
        // hijacked as lightbox shortcuts.
        const target = event.target as HTMLElement | null;
        if (target && typeof target.tagName === 'string') {
            const tag = target.tagName;
            if (target.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
                return;
            }
            if (tag === 'BUTTON' && (key === ' ' || key === 'Enter')) {
                return;
            }
        }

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
                this.resetTransformAndRotation(true);
                return;
            }
            return;
        }
        if (event.altKey) return;

        switch (key) {
            case 'Escape':
                event.preventDefault();
                event.stopPropagation();
                if (this.moreMenuOpen) {
                    this.closeMoreMenu();
                } else if (this.scopeMenuOpen) {
                    this.closeScopeMenu();
                } else if (this.filmstripMenuOpen) {
                    this.closeFilmstripMenu();
                } else if (this.exportOpen) {
                    this.closeExportMenu();
                } else if (this.infoOpen) {
                    this.toggleInfo(false);
                } else if (this.slideshow?.isActive()) {
                    this.slideshow.stop();
                } else {
                    this.close();
                }
                return;
            case 'Delete':
                if (this.currentItem?.file && this.host.app) {
                    event.preventDefault();
                    event.stopPropagation();
                    this.openTrashConfirm();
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
                if (this.slideshow?.isActive() && !event.shiftKey) {
                    this.slideshow.toggle();
                } else {
                    this.navigate(event.shiftKey ? -1 : 1);
                }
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
                this.resetTransformAndRotation(true);
                return;
            case '1':
                event.preventDefault();
                event.stopPropagation();
                this.toggleOneToOneZoom();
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

        if (key === '?' || (key === '/' && event.shiftKey)) {
            event.preventDefault();
            event.stopPropagation();
            this.toggleShortcuts();
            return;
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
        } else if (lower === 'g' && this.items.length > 1) {
            event.preventDefault();
            event.stopPropagation();
            this.openGrid();
        } else if (lower === 'c') {
            event.preventDefault();
            event.stopPropagation();
            this.openCompare();
        } else if (lower === 'm') {
            event.preventDefault();
            event.stopPropagation();
            this.openAnnotate();
        } else if (lower === 'p' && this.items.length > 1) {
            event.preventDefault();
            event.stopPropagation();
            this.toggleSlideshow();
        } else if (lower === 'h') {
            event.preventDefault();
            event.stopPropagation();
            this.toggleChromeHidden(true);
        }
    };

    private onDialogCancel = (event: Event) => {
        event.preventDefault();
        if (this.gridOverlay?.isOpen()) {
            this.gridOverlay.handleEscape();
            return;
        }
        this.close();
    };

    private onResize = () => {
        if (!this.closed) {
            this.invalidateLayoutCache();
            if (this.scale > 1.001) {
                this.clampPan();
            }
            this.applyTransform(false);
            if (this.filmstripMenuOpen) {
                this.positionFilmstripMenu();
            }
            if (this.scopeMenuOpen) {
                this.positionScopeMenu();
            }
            if (this.trashConfirmOpen) {
                this.positionTrashConfirm();
            }
            if (this.moreMenuOpen) {
                this.positionMoreMenu();
            }
        }
    };

    constructor(
        private items: LightboxItem[],
        initialIndex: number,
        private host: LightboxHost,
        initialScope: GalleryScope = 'note'
    ) {
        this.initialNoteItems = initialScope === 'note' ? [...items] : [];
        this.hasNoteScope = initialScope === 'note';
        this.currentScope = initialScope;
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

        // 1. Compact translucent top bar
        this.buildTopBar();

        // 2. Full-viewport image stage with subtle breathing padding
        this.stageEl = this.root.createDiv({ cls: 'heic-lightbox-stage' });

        this.imgEl = this.stageEl.createEl('img', { cls: 'heic-lightbox-image' });
        this.imgEl.draggable = false;
        setInvert(this.imgEl, this.invert);
        this.imgEl.addEventListener('load', () => {
            if (!this.closed) {
                this.invalidateLayoutCache();
                this.applyAutoInvert();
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
                return;
            }
            // Only surface a failure when an image was actually requested; clearing src or
            // switching to an item with no URL must not show a stale error toast.
            if (this.imgEl.getAttribute('src')) {
                this.setLoading(false);
                this.showToast(getMessages().unableToLoadImage);
            }
        });

        this.buildNavArrows();

        // 3. Dedicated filmstrip dock (collapses to 0 height when hidden or single image)
        this.buildBottomDock();

        // Floating overlays: loader, toast, Live Photo, Minimap, Slideshow
        this.loaderEl = this.stageEl.createDiv({ cls: 'heic-lightbox-loader' });
        const msg = getMessages();
        this.loaderEl.createDiv({ cls: 'heic-lightbox-spinner-ring' });
        this.loaderTextEl = this.loaderEl.createDiv({ cls: 'heic-lightbox-loader-text', text: msg.decodingHeic });

        this.toastEl = this.root.createDiv({
            cls: 'heic-lightbox-toast',
            attr: { role: 'status', 'aria-live': 'polite' }
        });

        this.livePhoto = new LivePhotoController(this.stageEl, {
            liveBadge: msg.liveBadge,
            livePlaying: msg.livePlaying,
            liveHint: msg.liveHint,
            muteToggle: msg.liveMuteToggle
        });

        this.minimap = new ZoomMinimap(this.stageEl, (tx, ty) => {
            this.tx = tx;
            this.ty = ty;
            this.clampPan();
            this.applyTransform(false);
        });

        this.slideshow = new SlideshowController(
            this.root,
            () => this.advanceSlideshow(),
            playing => {
                this.slideshowBtn?.toggleClass('is-active', playing);
                this.slideshowBtn?.setAttribute('aria-pressed', String(playing));
            },
            {
                playing: msg.slideshowPlaying,
                paused: msg.slideshowPaused,
                stop: msg.slideshowStop,
                secondsShort: msg.slideshowSecondsShort
            }
        );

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
            if (this.scopeMenuOpen && !this.scopeMenuEl?.contains(target) && !this.counterBtn?.contains(target)) {
                this.closeScopeMenu();
            }
            if (this.trashConfirmOpen && !this.trashMenuEl?.contains(target) && !this.trashBtn?.contains(target)) {
                this.closeTrashConfirm();
            }
            if (this.moreMenuOpen && !this.moreMenuEl?.contains(target) && !this.moreBtn?.contains(target)) {
                this.closeMoreMenu();
            }
        }, true);

        this.applyChromeState();
        this.bindTopBarHoverElevate();
        this.bindGestures();
    }

    open() {
        const active = activeDocument.activeElement as HTMLElement | null;
        this.previousFocus = active && active !== activeDocument.body && typeof active.focus === 'function' ? active : null;
        activeDocument.body.addClass('heic-lightbox-open');
        activeWindow.addEventListener('keydown', this.onKeyDown, { capture: true });
        activeWindow.addEventListener('resize', this.onResize);

        // On mobile, host the lightbox inside an Obsidian Modal so Obsidian (including its
        // native mobile interface) dismisses its own chrome and routes back-button/close
        // handling through the modal lifecycle.
        if (this.isMobile && this.host.app) {
            const modal = new LightboxModalHost(this.host.app, this);
            this.hostModal = modal;
            try {
                modal.open();
            } catch {
                this.hostModal = null;
                try {
                    modal.close();
                } catch {
                    // Ignore if the host modal failed to close.
                }
            }
            if (this.hostModal && this.root.isConnected) {
                return;
            }
        if (this.hostModal) {
            // Fall through only when modal host did not stay open and lightbox was not closed.
            this.hostModal = null;
            try {
                modal.close();
            } catch {
                // Ignore if the host modal failed to close.
            }
        }
        }
        if (this.closed) return;

        activeDocument.body.appendChild(this.root);
        this.activateDialog();
        this.showCurrentItem();
    }

    mountInHostModal(container: HTMLElement, host: Modal) {
        if (this.closed || this.hostModal !== host) return;
        container.appendChild(this.root);
        this.activateDialog();
        this.showCurrentItem();
    }

    /** Called by the mobile host modal before it closes; false keeps the modal open for the annotate discard guard. */
    requestHostModalClose(): boolean {
        if (this.closed) return true;
        if (this.gridOverlay?.isOpen()) {
            this.gridOverlay.handleEscape();
            return false;
        }
        if (this.annotateOverlay?.isOpen()) {
            return this.annotateOverlay.requestClose();
        }
        return true;
    }

    onHostModalClosed() {
        this.hostModal = null;
        if (!this.closed) {
            // The host has already emptied its content, so cleanup can no longer be deferred.
            this.close(true);
        }
    }

    private activateDialog() {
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
    }

    close(force = false) {
        if (this.closed) return;
        if (!force && this.annotateOverlay?.isOpen()) {
            // Route interactive closes through the annotate overlay's discard guard.
            if (!this.annotateOverlay.requestClose()) return;
        }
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
        this.closeMoreMenu();
        this.closeFilmstripMenu();
        this.closeScopeMenu();
        this.closeTrashConfirm();
        if (this.prefetchTimer !== null) {
            window.clearTimeout(this.prefetchTimer);
            this.prefetchTimer = null;
        }
        if (this.gestureRafId !== null) {
            activeWindow.cancelAnimationFrame(this.gestureRafId);
            this.gestureRafId = null;
        }
        if (this.gestureEndTimer !== null) {
            window.clearTimeout(this.gestureEndTimer);
            this.gestureEndTimer = null;
        }
        this.cancelInlineRename();
        this.livePhoto?.dispose();
        this.livePhoto = null;
        this.slideshow?.dispose();
        this.slideshow = null;
        this.compareOverlay?.close();
        this.compareOverlay = null;
        this.annotateOverlay?.close();
        this.annotateOverlay = null;
        this.gridOverlay?.close();
        this.gridOverlay = null;
        this.shortcutsOverlay?.close();
        this.shortcutsOverlay = null;
        this.minimap?.dispose();
        this.minimap = null;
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
        const hostModal = this.hostModal;
        this.hostModal = null;
        if (hostModal) {
            try {
                hostModal.close();
            } catch {
                // Ignore if the host modal is already closed.
            }
        }
        this.host.onClosed?.();
        const previous = this.previousFocus;
        this.previousFocus = null;
        if (previous?.isConnected) {
            try {
                previous.focus({ preventScroll: true });
            } catch {
                // Ignore focus errors if the previous element is gone.
            }
        }
    }

    /* ---- Navigation & Item Loading ---------------------------------------- */

    private get currentItem(): LightboxItem {
        return this.items[this.currentIndex];
    }

    private navigate(delta: number, fromSlideshow = false) {
        if (this.items.length <= 1) return;
        const count = this.items.length;
        let next = this.currentIndex + delta;
        if (this.host.settings.loopNavigation) {
            next = ((next % count) + count) % count;
        } else {
            if (next < 0 || next >= count) {
                if (!fromSlideshow) {
                    const msg = getMessages();
                    this.showToast(next < 0 ? msg.alreadyFirstImage : msg.alreadyLastImage);
                }
                return;
            }
        }
        if (next === this.currentIndex) return;
        if (!fromSlideshow) {
            this.slideshow?.notifyUserInteraction();
        }
        this.goTo(next, fromSlideshow);
    }

    private goTo(index: number, fromSlideshow = false) {
        if (index < 0 || index >= this.items.length || index === this.currentIndex) return;
        if (!fromSlideshow) {
            this.slideshow?.notifyUserInteraction();
        }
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
        if (!item) return;
        this.rotation = this.getStoredRotation(item);
        this.livePhoto?.setRotation(this.rotation);
        if (this.prefetchTimer !== null) {
            window.clearTimeout(this.prefetchTimer);
            this.prefetchTimer = null;
        }
        const token = ++this.loadToken;

        this.cancelInlineRename();
        this.closeTrashConfirm();
        this.updateChrome();
        this.updateActiveThumbnail();
        this.populateNearbyHeicThumbnails();
        this.closeExportMenu();
        this.closeMoreMenu();
        this.closeScopeMenu();
        this.shareReady = null;
        if (this.infoOpen) void this.refreshInfoPanel();
        if (this.livePhoto && this.host.app) {
            this.livePhoto.setRotation(this.rotation);
            void this.livePhoto.load(this.host.app, item.file);
        }

        if (item.kind === 'standard') {
            this.setLoading(false);
            if (item.url) {
                this.imgEl.removeClass('is-invisible');
                this.imgEl.src = item.url;
                this.imgEl.alt = item.name;
            } else {
                // Never leave the previous image visible/copyable when the new item has no URL.
                this.imgEl.removeAttribute('src');
                this.imgEl.addClass('is-invisible');
                this.showToast(getMessages().unableToLoadImage);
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
            // Drop any previous item's image so annotate/copy can never act on a stale picture.
            this.imgEl.removeAttribute('src');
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

        if (this.prefetchTimer !== null) {
            window.clearTimeout(this.prefetchTimer);
            this.prefetchTimer = null;
        }
        const token = this.loadToken;
        this.prefetchTimer = window.setTimeout(() => {
            this.prefetchTimer = null;
            if (this.closed || this.loadToken !== token) return;
            for (const ni of neighborIndices) {
                if (this.closed || this.loadToken !== token) return;
                const neighbor = this.items[ni];
                if (!neighbor) continue;
                if (neighbor.kind === 'standard') {
                    if (this.isMobile) continue;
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

            if (this.filmstripVisible && !this.closed && this.loadToken === token) {
                this.populateNearbyHeicThumbnails();
            }
        }, 60);
    }

    private currentFilmstripThumbEdge(): number {
        const dpr = typeof activeWindow !== 'undefined' ? (activeWindow.devicePixelRatio || 1) : 1;
        return computeGridThumbEdge(this.filmstripSize, dpr);
    }

    private populateNearbyHeicThumbnails() {
        if (!this.filmstripVisible || this.closed) return;
        const hasMounted = this.thumbEls.length > 0;
        const start = hasMounted ? this.filmstripWindowStart : Math.max(0, this.currentIndex - 5);
        const end = hasMounted ? this.filmstripWindowEnd : Math.min(this.items.length - 1, this.currentIndex + 5);
        const edge = this.currentFilmstripThumbEdge();
        for (let i = start; i <= end; i++) {
            const item = this.items[i];
            if (!item || !item.file) continue;
            const canResolve = typeof this.host.resolveFilmstripThumb === 'function' || (item.kind === 'heic'
                ? typeof this.host.resolveHeicQuickThumb === 'function'
                : typeof this.host.resolveStandardThumb === 'function');
            if (!canResolve) continue;
            // Re-request only when the size bucket changed since our last request for this item.
            if (this.filmstripThumbEdges.get(item.id) === edge) continue;
            this.filmstripThumbEdges.set(item.id, edge);
            const request = this.host.resolveFilmstripThumb
                ? this.host.resolveFilmstripThumb(item.file, edge)
                : (item.kind === 'heic'
                    ? this.host.resolveHeicQuickThumb(item.file)
                    : (this.host.resolveStandardThumb ? this.host.resolveStandardThumb(item.file) : Promise.resolve(null)));
            void request
                .then(thumbUrl => {
                    if (!thumbUrl || this.closed || this.filmstripThumbEdges.get(item.id) !== edge) return;
                    item.thumbUrl = thumbUrl;
                    const liveIndex = this.items.findIndex(entry => entry.id === item.id);
                    if (liveIndex >= 0) this.updateThumbnailVisual(liveIndex, thumbUrl);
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

        const themeSurface: 'dark' | 'light' = isDarkTheme(activeDocument) ? 'dark' : 'light';
        let surface: 'dark' | 'light' = themeSurface;
        if (this.background === 'black') {
            surface = 'dark';
        } else if (this.background === 'white') {
            surface = 'light';
        } else if (this.host.settings.backgroundMode === 'transparent') {
            surface = themeSurface;
        } else {
            const configured = backgroundColorFor(this.host.settings.backgroundMode, this.host.settings.customBackgroundColor);
            surface = surfaceFromCssColor(configured) ?? themeSurface;
        }
        this.root.dataset.heicSurface = surface;
    }

    /** Re-evaluate theme-derived surface colors (called on Obsidian css-change). */
    refreshSurface(): void {
        if (this.closed) return;
        this.applyBackground();
    }

    private applyAutoInvert(): void {
        if (this.invertTouched) return;
        const settings = this.host.settings;
        let next = settings.invertColors;
        if (settings.autoInvertWhiteInDark && isDarkTheme(activeDocument)) {
            const w = this.imgEl.naturalWidth;
            const h = this.imgEl.naturalHeight;
            if (isMostlyLightSource(this.imgEl, w, h, activeDocument) === true) {
                next = true;
            }
        }
        this.invert = next;
        setInvert(this.imgEl, this.invert);
    }

    /** Watermark text for exports and shares (never used for clipboard copies). */
    private exportWatermarkText(): string {
        const settings = this.host.settings;
        if (!settings.exportWatermarkEnabled) return '';
        return (settings.exportWatermarkText || '').trim();
    }

    private toggleInvert() {
        this.invertTouched = true;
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
        this.livePhoto?.setRotation(this.rotation);
        if (this.scale > 1.001) {
            this.clampPan();
        }
        this.applyTransform(true);
        this.updateStatusBadge();
        const norm = ((this.rotation % 360) + 360) % 360;
        const item = this.currentItem;
        if (item) this.itemRotations.set(item.id, norm);
        this.showToast(`${norm}°`);
    }

    private getStoredRotation(item: LightboxItem | undefined): number {
        if (!item) return 0;
        const raw = this.itemRotations.get(item.id) ?? 0;
        return ((raw % 360) + 360) % 360;
    }

    private resetTransformAndRotation(showToast: boolean) {
        const item = this.currentItem;
        if (item) this.itemRotations.set(item.id, 0);
        this.resetTransform(showToast);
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
        this.filmstripBtn?.setAttribute('aria-pressed', String(this.filmstripVisible));
        this.filmstripBtn?.setAttribute('aria-expanded', String(this.filmstripMenuOpen));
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
        this.updateMinimap();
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
            if (this.moreMenuOpen) this.closeMoreMenu();
            if (this.filmstripMenuOpen) this.closeFilmstripMenu();
            if (this.scopeMenuOpen) this.closeScopeMenu();
            if (this.trashConfirmOpen) this.closeTrashConfirm();
            if (this.renaming) this.cancelInlineRename();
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
            const titleOccluded = titleCollides && !this.titleHovered && !this.hasFilenameSelection() && !this.renaming && !this.scopeMenuOpen;
            const controlsOccluded = controlsCollides && !this.controlsHovered && !this.infoOpen && !this.exportOpen && !this.moreMenuOpen && !this.filmstripMenuOpen && !this.trashConfirmOpen;
            this.titleGroupEl.toggleClass('is-occluded', titleOccluded);
            this.controlsEl.toggleClass('is-occluded', controlsOccluded);
        } else {
            this.titleGroupEl.removeClass('is-occluded');
            this.controlsEl.removeClass('is-occluded');
            const barCollides = imgRect !== null && this.rectsOverlap(imgRect, this.topBarEl.getBoundingClientRect());
            const barOccluded = barCollides && !this.titleHovered && !this.controlsHovered && !this.hasFilenameSelection() && !this.renaming && !this.scopeMenuOpen && !this.infoOpen && !this.exportOpen && !this.moreMenuOpen && !this.filmstripMenuOpen && !this.trashConfirmOpen;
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

        // Top-left: filename + inline rename + clickable counter/scope + zoom/rotation reset pill
        const titleGroup = this.topBarEl.createDiv({ cls: 'heic-lightbox-title-group' });
        this.titleGroupEl = titleGroup;
        titleGroup.addEventListener('pointerdown', event => event.stopPropagation());
        titleGroup.addEventListener('click', event => event.stopPropagation());

        const msg = getMessages();
        this.nameEl = titleGroup.createSpan({ cls: 'heic-lightbox-filename' });

        if (this.host.app) {
            this.renameBtn = titleGroup.createEl('button', {
                cls: 'heic-lightbox-inline-btn',
                attr: { type: 'button', title: msg.renameImageBtn, 'aria-label': msg.renameImageBtn }
            });
            setIcon(this.renameBtn, 'pencil');
            this.renameBtn.addEventListener('click', event => {
                event.stopPropagation();
                if (event.detail > 0) this.renameBtn?.blur();
                this.openInlineRename();
            });
        }

        this.counterBtn = titleGroup.createEl('button', {
            cls: 'heic-lightbox-counter-btn',
            attr: { type: 'button', title: msg.scopeButtonTitle, 'aria-label': msg.scopeButtonTitle }
        });
        this.counterBtn.addEventListener('click', event => {
            event.stopPropagation();
            if (event.detail > 0) this.counterBtn.blur();
            if (this.currentItem?.file && this.host.collectGalleryForScope) {
                this.toggleScopeMenu();
            }
        });

        this.statusBadgeEl = titleGroup.createEl('button', {
            cls: 'heic-lightbox-status-reset is-hidden',
            attr: { type: 'button', title: msg.resetTransformShortcut, 'aria-label': msg.resetTransform }
        });
        this.statusBadgeEl.addEventListener('click', event => {
            event.stopPropagation();
            if (event.detail > 0) this.statusBadgeEl.blur();
            this.resetTransformAndRotation(true);
        });

        // Top-right: toolbar buttons pill
        const bar = this.topBarEl.createDiv({ cls: 'heic-lightbox-controls' });
        this.controlsEl = bar;
        bar.addEventListener('pointerdown', event => event.stopPropagation());
        bar.addEventListener('click', event => event.stopPropagation());

        // Mobile always uses the compact toolbar so the bar stays inside the pill and the
        // remaining actions live in the overflow menu.
        const compactToolbar = this.isMobile || this.host.settings.toolbarStyle !== 'expanded';
        const modKey = Platform.isMacOS ? '⌘' : 'Ctrl';

        // Group 1: Core image actions
        this.button(bar, 'rotate-cw', msg.rotate90, () => this.rotateBy(90));
        this.annotateBtn = this.button(bar, 'crop', msg.annotateButton, () => this.openAnnotate());
        this.button(bar, 'copy', msg.copyImage(modKey), () => { void this.copyCurrentImage(); });
        this.infoBtn = this.button(bar, 'info', msg.infoButton, () => this.toggleInfo());
        this.exportBtn = this.button(bar, 'download', msg.exportMenu, () => this.toggleExportMenu());

        if (!compactToolbar) {
            if (this.host.app) {
                this.trashBtn = this.button(bar, 'trash-2', msg.trashImageBtn, () => this.openTrashConfirm());
            }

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
        }

        bar.createSpan({ cls: 'heic-lightbox-divider', attr: { 'aria-hidden': 'true' } });

        // Group 2: Gallery, view & zoom controls
        if (!compactToolbar) {
            this.gridBtn = this.button(bar, 'layout-grid', msg.gridButton, () => this.openGrid());
            this.compareBtn = this.button(bar, 'columns-2', msg.compareButton, () => this.openCompare());
            this.slideshowBtn = this.button(bar, 'play', msg.slideshowButton, () => this.toggleSlideshow());
        }

        this.filmstripBtn = this.button(bar, 'images', msg.toggleFilmstrip, () => this.toggleFilmstripMenu());
        this.syncFilmstripButtonState();

        if (!compactToolbar) {
            this.toggleChromeBtn = this.button(bar, 'eye-off', msg.hideChromeShortcut, () => this.toggleChromeHidden(!this.isMobile));
            this.button(bar, 'contrast', msg.invertShortcut, () => this.toggleInvert());
            this.button(bar, 'paintbrush', msg.cycleBackgroundShortcut, () => this.cycleBackground());
        }

        // On mobile pinch-to-zoom is available; keep zoom actions in the overflow menu.
        if (!this.isMobile) {
            this.button(bar, 'zoom-out', msg.zoomOutShortcut, () => this.zoomBy(1 / 1.35));
            this.oneToOneBtn = bar.createEl('button', {
                cls: 'heic-lightbox-button heic-lightbox-one-to-one',
                text: '1:1',
                attr: { type: 'button', title: msg.oneToOneShortcut, 'aria-label': msg.oneToOneShortcut }
            });
            this.oneToOneBtn.addEventListener('click', event => {
                event.stopPropagation();
                if (event.detail > 0) this.oneToOneBtn?.blur();
                this.toggleOneToOneZoom();
            });
            this.button(bar, 'zoom-in', msg.zoomInShortcut, () => this.zoomBy(1.35));
        }

        if (compactToolbar) {
            this.moreBtn = this.button(bar, 'ellipsis', msg.moreMenuButton, () => this.toggleMoreMenu());
        } else {
            this.shortcutsBtn = this.button(bar, 'help-circle', msg.shortcutsButton, () => this.toggleShortcuts());
        }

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
            if (event.detail > 0) btn.blur();
            onClick();
        });
        return btn;
    }

    private buildNavArrows() {
        const makeArrow = (side: 'left' | 'right', icon: string, label: string, delta: number) => {
            const btn = this.stageEl.createEl('button', {
                cls: `heic-lightbox-nav heic-lightbox-nav-${side}`,
                attr: { 'aria-label': label, title: label, type: 'button' }
            });
            setIcon(btn, icon);
            btn.addEventListener('pointerdown', event => event.stopPropagation());
            btn.addEventListener('click', event => {
                event.stopPropagation();
                if (event.detail > 0) btn.blur();
                this.navigate(delta);
            });
            return btn;
        };

        const msg = getMessages();
        this.prevBtn = makeArrow('left', 'chevron-left', msg.prevImageShortcut, -1);
        this.nextBtn = makeArrow('right', 'chevron-right', msg.nextImageShortcut, 1);
        this.syncMultiImageControls();
    }

    private syncMultiImageControls() {
        const multi = this.items.length > 1;
        this.prevBtn?.toggleClass('is-hidden', !multi);
        this.nextBtn?.toggleClass('is-hidden', !multi);
        this.filmstripBtn?.toggleClass('is-hidden', !multi);
        this.gridBtn?.toggleClass('is-hidden', !multi);
        this.compareBtn?.toggleClass('is-hidden', !multi);
        this.slideshowBtn?.toggleClass('is-hidden', !multi);
    }

    private buildBottomDock() {
        const showDock = this.items.length > 1 && this.filmstripVisible;
        this.dockEl = this.root.createDiv({ cls: `heic-lightbox-dock${showDock ? '' : ' is-hidden'}` });
        this.dockEl.addEventListener('pointerdown', event => event.stopPropagation());
        this.dockEl.addEventListener('click', event => event.stopPropagation());

        this.filmstripEl = this.dockEl.createDiv({ cls: 'heic-lightbox-filmstrip' });
        this.filmstripEl.addEventListener('wheel', event => {
            event.stopPropagation();
            const isVerticalStrip = this.filmstripPosition === 'left' || this.filmstripPosition === 'right';
            if (!isVerticalStrip && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                event.preventDefault();
                this.filmstripEl!.scrollLeft += event.deltaY;
            }
        }, { passive: false });

        this.rebuildFilmstripTiles();
    }

    private filmstripWindowStart = 0;
    private filmstripWindowEnd = -1;
    private static readonly FILMSTRIP_VIRTUAL_THRESHOLD = 40;
    private static readonly FILMSTRIP_WINDOW_RADIUS = 20;

    private rebuildFilmstripTiles() {
        if (!this.filmstripEl) return;
        this.filmstripEl.empty();
        this.thumbEls = [];
        this.filmstripWindowStart = 0;
        this.filmstripWindowEnd = -1;
        if (this.items.length <= 1) return;

        const total = this.items.length;
        const start = total > ImageLightbox.FILMSTRIP_VIRTUAL_THRESHOLD
            ? Math.max(0, this.currentIndex - ImageLightbox.FILMSTRIP_WINDOW_RADIUS)
            : 0;
        const end = total > ImageLightbox.FILMSTRIP_VIRTUAL_THRESHOLD
            ? Math.min(total - 1, this.currentIndex + ImageLightbox.FILMSTRIP_WINDOW_RADIUS)
            : total - 1;

        this.filmstripWindowStart = start;
        this.filmstripWindowEnd = end;
        this.thumbEls = new Array<HTMLButtonElement>(total);

        for (let idx = start; idx <= end; idx++) {
            const item = this.items[idx];
            const tile = this.filmstripEl.createEl('button', {
                cls: 'heic-lightbox-thumb',
                attr: { type: 'button', title: `${idx + 1}. ${item.name}`, 'aria-label': item.name }
            });
            const initialThumb = item.thumbUrl || (item.kind === 'standard' && item.file ? undefined : (item.url || item.previewUrl));
            if (initialThumb) {
                this.mountThumbImage(tile, initialThumb, item.name);
            } else {
                tile.setText(item.kind === 'heic' ? 'HEIC' : (item.file?.extension || 'IMG').toUpperCase());
            }
            tile.addEventListener('click', event => {
                event.stopPropagation();
                if (event.detail > 0) tile.blur();
                this.goTo(idx);
            });
            this.thumbEls[idx] = tile;
        }
        this.populateNearbyHeicThumbnails();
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
        if (this.items.length > ImageLightbox.FILMSTRIP_VIRTUAL_THRESHOLD) {
            const pad = 12;
            const outOfWindow =
                this.currentIndex < this.filmstripWindowStart + (this.filmstripWindowStart > 0 ? pad : 0) ||
                this.currentIndex > this.filmstripWindowEnd - (this.filmstripWindowEnd < this.items.length - 1 ? pad : 0);
            if (outOfWindow) {
                this.rebuildFilmstripTiles();
            }
        }
        if (this.thumbEls.length === 0) return;
        for (let i = this.filmstripWindowStart; i <= this.filmstripWindowEnd; i++) {
            const el = this.thumbEls[i];
            if (el) el.toggleClass('is-active', i === this.currentIndex);
        }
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
        if (!item) return;
        this.nameEl.setText(item.name);
        this.nameEl.setAttribute('title', item.name);

        const canSwitchScope = Boolean(item.file && this.host.collectGalleryForScope);
        if (this.items.length > 1 || canSwitchScope) {
            const msg = getMessages();
            const scopeShort = this.currentScope === 'folder'
                ? msg.scopeFolder
                : this.currentScope === 'vault'
                    ? msg.scopeVault
                    : '';
            const countText = `${this.currentIndex + 1} / ${this.items.length}`;
            const label = scopeShort ? `${scopeShort} · ${countText}` : countText;
            this.counterBtn.setText(canSwitchScope ? `${label} ▾` : label);
            this.counterBtn.toggleClass('is-clickable', canSwitchScope);
            this.counterBtn.removeClass('is-hidden');
        } else {
            this.counterBtn.addClass('is-hidden');
        }

        if (this.renameBtn) {
            this.renameBtn.toggleClass('is-hidden', !item.file || !this.host.app);
        }
        if (this.trashBtn) {
            this.trashBtn.toggleClass('is-hidden', !item.file || !this.host.app);
        }

        this.syncMultiImageControls();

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

    private invalidateLayoutCache() {
        this.cachedStageRect = null;
        this.cachedImgW = 0;
        this.cachedImgH = 0;
        this.cachedStageW = 0;
        this.cachedStageH = 0;
    }

    private ensureLayoutCache() {
        if (this.cachedStageRect === null && this.stageEl) {
            this.cachedStageRect = this.stageEl.getBoundingClientRect();
            this.cachedStageW = this.stageEl.clientWidth;
            this.cachedStageH = this.stageEl.clientHeight;
        }
        if ((this.cachedImgW <= 0 || this.cachedImgH <= 0) && this.imgEl) {
            this.cachedImgW = this.imgEl.clientWidth;
            this.cachedImgH = this.imgEl.clientHeight;
        }
    }

    private scheduleGestureTransform() {
        this.gesturePendingAnimate = false;
        if (this.gestureRafId !== null) return;
        this.gestureRafId = activeWindow.requestAnimationFrame(() => {
            this.gestureRafId = null;
            if (this.closed) return;
            this.applyTransform(this.gesturePendingAnimate, true);
        });
    }

    private flushGestureEnd() {
        if (this.gestureRafId !== null) {
            activeWindow.cancelAnimationFrame(this.gestureRafId);
            this.gestureRafId = null;
        }
        if (this.gestureEndTimer !== null) {
            window.clearTimeout(this.gestureEndTimer);
            this.gestureEndTimer = null;
        }
        this.applyTransform(false, false);
        this.updateStatusBadge();
    }

    private scheduleGestureSettle() {
        if (this.gestureEndTimer !== null) {
            window.clearTimeout(this.gestureEndTimer);
        }
        this.gestureEndTimer = window.setTimeout(() => {
            this.gestureEndTimer = null;
            this.invalidateLayoutCache();
            if (!this.closed && this.pointers.size === 0) {
                this.flushGestureEnd();
            }
        }, 140);
    }

    private computeRotationFitScale(): number {
        const normRot = ((this.rotation % 360) + 360) % 360;
        if (normRot !== 90 && normRot !== 270) return 1;
        const nw = this.imgEl.naturalWidth;
        const nh = this.imgEl.naturalHeight;
        const boxW = this.cachedImgW || this.imgEl.clientWidth || this.cachedStageW || this.stageEl.clientWidth || activeWindow.innerWidth || 1;
        const boxH = this.cachedImgH || this.imgEl.clientHeight || this.cachedStageH || this.stageEl.clientHeight || activeWindow.innerHeight || 1;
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

    private setScale(
        value: number,
        showToast = false,
        clientX?: number,
        clientY?: number,
        interactive = false
    ) {
        const prevScale = this.scale;
        const nextScale = Math.min(this.MAX_SCALE, Math.max(this.MIN_SCALE, value));
        this.scale = nextScale;

        if (this.scale <= 1.001) {
            this.tx = 0;
            this.ty = 0;
        } else {
            if (clientX !== undefined && clientY !== undefined && prevScale > 0) {
                if (interactive) this.ensureLayoutCache();
                const stageRect = (interactive && this.cachedStageRect)
                    ? this.cachedStageRect
                    : this.stageEl.getBoundingClientRect();
                const mx = clientX - (stageRect.left + stageRect.width / 2);
                const my = clientY - (stageRect.top + stageRect.height / 2);
                const ratio = nextScale / prevScale;
                this.tx = mx - (mx - this.tx) * ratio;
                this.ty = my - (my - this.ty) * ratio;
            }
            this.clampPan(interactive);
        }

        if (this.scale >= LIGHTBOX_ZOOM_TRIGGER) {
            this.maybeRequestFullRes();
        }
        if (interactive) {
            this.scheduleGestureTransform();
        } else {
            this.applyTransform(false, false);
            this.updateStatusBadge();
        }
        if (showToast) {
            this.showToast(`${Math.round(this.scale * 100)}%`);
        }
    }

    private clampPan(useCache = false) {
        if (this.scale <= 1.001) {
            this.tx = 0;
            this.ty = 0;
            return;
        }
        if (useCache) this.ensureLayoutCache();
        const nw = this.imgEl.naturalWidth;
        const nh = this.imgEl.naturalHeight;
        const boxW = useCache ? (this.cachedImgW || this.imgEl.clientWidth) : this.imgEl.clientWidth;
        const boxH = useCache ? (this.cachedImgH || this.imgEl.clientHeight) : this.imgEl.clientHeight;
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
        this.livePhoto?.setRotation(0);
        this.applyTransform(showToast);
        this.updateStatusBadge();
        if (showToast) {
            this.showToast('100%');
        }
    }

    private applyTransform(animate: boolean, interactive = false) {
        const fit = this.computeRotationFitScale();
        const effScale = this.scale * fit;
        this.imgEl.setCssStyles({
            transition: animate ? 'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)' : 'none',
            transform: `translate(${this.tx}px, ${this.ty}px) scale(${effScale}) rotate(${this.rotation}deg)`
        });
        if (!interactive) {
            this.updateTopBarOcclusion();
            this.updateMinimap();
            this.updateOneToOneButtonState();
        }
    }

    private updateMinimap() {
        if (!this.minimap || !this.imgEl || !this.stageEl) return;
        this.minimap.update({
            src: this.imgEl.currentSrc || this.imgEl.src || '',
            naturalWidth: this.imgEl.naturalWidth,
            naturalHeight: this.imgEl.naturalHeight,
            stageWidth: this.stageEl.clientWidth,
            stageHeight: this.stageEl.clientHeight,
            boxWidth: this.imgEl.clientWidth,
            boxHeight: this.imgEl.clientHeight,
            scale: this.scale,
            rotation: this.rotation,
            tx: this.tx,
            ty: this.ty,
            chromeHidden: this.chromeHidden || this.imgEl.hasClass('is-invisible')
        });
    }

    private updateOneToOneButtonState() {
        if (!this.oneToOneBtn) return;
        const target = computeOneToOneForElement(
            this.imgEl,
            this.stageEl,
            this.rotation,
            this.MIN_SCALE,
            this.MAX_SCALE
        );
        const active = target !== null && Math.abs(target - 1) > 0.05 && isAtOneToOneScale(this.scale, target);
        this.oneToOneBtn.toggleClass('is-active', active);
    }

    private toggleOneToOneZoom(clientX?: number, clientY?: number) {
        const msg = getMessages();
        const target = computeOneToOneForElement(
            this.imgEl,
            this.stageEl,
            this.rotation,
            this.MIN_SCALE,
            this.MAX_SCALE
        );
        if (target === null) {
            this.showToast(msg.imageNotLoadedYet);
            return;
        }
        if (isAtOneToOneScale(this.scale, target)) {
            this.setScale(1, false);
            this.showToast(msg.fitToScreenToast);
        } else {
            this.setScale(target, false, clientX, clientY);
            this.showToast(msg.oneToOneToast(Math.round(target * 100)));
        }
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

    private async writePngBlobToClipboard(pngBlob: Blob): Promise<'ok' | 'unsupported'> {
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
                    return 'ok';
                }
            } catch {
                // Fall through to Web Clipboard API.
            }
        }

        if (navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem !== 'undefined') {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
            return 'ok';
        }
        return 'unsupported';
    }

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
            const status = await this.writePngBlobToClipboard(pngBlob);
            this.showToast(status === 'ok' ? msg.copiedToClipboard : msg.copyNotSupported);
        } catch {
            this.showToast(msg.copyFailed);
        }
    }

    private loadImageElement(url: string): Promise<HTMLImageElement> {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.decoding = 'async';
            img.onload = () => {
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    resolve(img);
                    return;
                }
                reject(new Error('Image has no intrinsic size'));
            };
            img.onerror = () => reject(new Error('Failed to load image'));
            img.src = url;
        });
    }

    private async loadDrawableForItem(item: LightboxItem): Promise<{
        source: CanvasImageSource | null;
        width: number;
        height: number;
        close?: () => void;
    }> {
        // Standard images can reuse the already-loaded on-screen element. HEIC items always
        // go through loadImageElement on a real decoded URL so we never grab the temporary
        // EXIF preview or a URL whose img load has not finished yet.
        if (item.kind === 'standard' && item === this.currentItem && this.imgEl.complete && this.imgEl.src && this.imgEl.naturalWidth > 0 && this.imgEl.naturalHeight > 0) {
            return {
                source: this.imgEl,
                width: this.imgEl.naturalWidth,
                height: this.imgEl.naturalHeight
            };
        }

        const candidates: string[] = [];
        const add = (url?: string) => {
            if (url && !candidates.includes(url)) candidates.push(url);
        };

        if (item.kind === 'standard') {
            add(item.url);
            add(item.fullUrl);
            add(item.previewUrl);
            add(item.externalUrl);
        } else if (this.isMobile) {
            // Copy/export: use a real decoded body when available. Never silently
            // export the EXIF/quick thumbnail as if it were the original image.
            const ready = item.fullUrl || (item.url && !item.downscaled ? item.url : undefined);
            if (ready) add(ready);
            if (item.file && (!item.fullUrl || item.downscaled)) {
                try {
                    const res = await this.host.resolveHeicInline(item.file, true);
                    item.url = res.url;
                    item.fullUrl = res.fullUrl;
                    item.downscaled = res.downscaled;
                    if (res.fullUrl) add(res.fullUrl);
                    if (res.url) add(res.url);
                } catch {
                    // Fall through to an already-decoded copy below.
                }
            }
            add(item.url);
        } else {
            // Desktop copy/export also accepts only real decoded URLs (never EXIF previewUrl/thumbUrl).
            const ready = item.fullUrl || (item.url && !item.downscaled ? item.url : undefined);
            if (ready) add(ready);
            add(item.url);
            if (!item.url && item.file && (!item.fullUrl || item.downscaled)) {
                try {
                    const res = await this.host.resolveHeicInline(item.file, true);
                    item.url = res.url;
                    item.fullUrl = res.fullUrl;
                    item.downscaled = res.downscaled;
                    if (!item.thumbUrl) item.thumbUrl = res.url;
                    const liveIdx = this.items.indexOf(item);
                    if (liveIdx >= 0 && !this.closed) {
                        this.updateThumbnailVisual(liveIdx, res.url);
                    }
                    if (res.fullUrl) candidates.unshift(res.fullUrl);
                    if (res.url) candidates.unshift(res.url);
                } catch {
                    // Fall back to any existing URL below.
                }
            }
        }

        for (const url of candidates) {
            try {
                const img = await this.loadImageElement(url);
                return { source: img, width: img.naturalWidth, height: img.naturalHeight };
            } catch {
                // Try the next candidate URL.
            }
        }

        return { source: null, width: 0, height: 0 };
    }

    private async renderCurrentImageToBlob(
        item: LightboxItem,
        mime: 'image/png' | 'image/jpeg',
        quality?: number,
        watermark = '',
        rotationDeg?: number
    ): Promise<Blob | null> {
        const rawRot = rotationDeg !== undefined
            ? rotationDeg
            : (item === this.currentItem ? this.rotation : this.getStoredRotation(item));
        const normRot = ((rawRot % 360) + 360) % 360;
        const drawSource = async (source: CanvasImageSource, w: number, h: number): Promise<Blob | null> => {
            if (w <= 0 || h <= 0) return null;
            const swap = normRot === 90 || normRot === 270;
            const canvas = activeDocument.createElement('canvas');
            canvas.width = swap ? h : w;
            canvas.height = swap ? w : h;
            try {
                const ctx = canvas.getContext('2d');
                if (!ctx) return null;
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
                if (watermark) {
                    drawWatermark(ctx, canvas.width, canvas.height, watermark);
                }
                return await new Promise<Blob | null>(resolve => {
                    try {
                        canvas.toBlob(b => resolve(b), mime, quality);
                    } catch {
                        resolve(null);
                    }
                });
            } finally {
                canvas.width = 0;
                canvas.height = 0;
            }
        };

        const drawable = await this.loadDrawableForItem(item);
        try {
            if (drawable.source) {
                const blob = await drawSource(drawable.source, drawable.width, drawable.height);
                if (blob && blob.size > 0) return blob;
            }
        } catch {
            // Likely a CORS-tainted external image; retry via Obsidian requestUrl below.
        } finally {
            drawable.close?.();
        }

        const remoteUrl = item.externalUrl || item.url;
        if (remoteUrl && /^https?:\/\//i.test(remoteUrl)) {
            try {
                const res = await requestUrl({ url: remoteUrl });
                const rawBlob = new Blob([res.arrayBuffer]);
                const bmp = await createImageBitmap(rawBlob);
                try {
                    const blob = await drawSource(bmp, bmp.width, bmp.height);
                    return blob && blob.size > 0 ? blob : null;
                } finally {
                    bmp.close();
                }
            } catch {
                return null;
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
            if (event.detail > 0) closeBtn.blur();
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
        this.infoBtn?.setAttribute('aria-expanded', String(open));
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

            if (exif.gpsLatitude !== undefined && exif.gpsLongitude !== undefined) {
                const locSection = body.createDiv({ cls: 'heic-info-section' });
                locSection.createDiv({ cls: 'heic-info-section-title', text: msg.infoSectionLocation });
                addRow(
                    locSection,
                    msg.infoCoordinates,
                    formatGpsCoordinates(exif.gpsLatitude, exif.gpsLongitude, exif.gpsAltitude)
                );
                const links = buildMapLinks(exif.gpsLatitude, exif.gpsLongitude);
                const mapWrap = locSection.createDiv({ cls: 'heic-info-map-links' });
                const mapEntries: Array<[string, string]> = [
                    [msg.mapOpenOsm, links.osm],
                    [msg.mapOpenGoogle, links.google],
                    [msg.mapOpenApple, links.apple],
                    [msg.mapOpenAmap, links.amap]
                ];
                for (const [label, href] of mapEntries) {
                    mapWrap.createEl('a', {
                        cls: 'heic-info-map-link',
                        text: label,
                        attr: { href, target: '_blank', rel: 'noopener noreferrer' }
                    });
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
                if (event.detail > 0) copyBtn.blur();
                const embed = `![[${vaultPath}]]`;
                void this.copyText(embed).then(ok => {
                    this.showToast(ok ? msg.embedLinkCopied : msg.copyTextFailed);
                });
            });

            const chipsRow = linkSection.createDiv({ cls: 'heic-info-copy-chips' });

            const resizedBtn = chipsRow.createEl('button', {
                cls: 'heic-info-chip-btn',
                text: msg.copyResizedEmbed,
                attr: { type: 'button' }
            });
            resizedBtn.addEventListener('click', event => {
                event.stopPropagation();
                if (event.detail > 0) resizedBtn.blur();
                void this.copyText(`![[${vaultPath}|600]]`).then(ok => {
                    this.showToast(ok ? msg.resizedEmbedCopied : msg.copyTextFailed);
                });
            });

            const captionText = formatPhotoCaption(item.name, { width, height, exif: info?.exif });
            if (captionText) {
                const captionBtn = chipsRow.createEl('button', {
                    cls: 'heic-info-chip-btn',
                    text: msg.copyCaption,
                    attr: { type: 'button', title: captionText }
                });
                captionBtn.addEventListener('click', event => {
                    event.stopPropagation();
                    if (event.detail > 0) captionBtn.blur();
                    void this.copyText(captionText).then(ok => {
                        this.showToast(ok ? msg.captionCopied : msg.copyTextFailed);
                    });
                });
            }
        }

        if (item.file && this.host.app) {
            const app = this.host.app;
            const backlinks = findImageBacklinks(app, item.file);
            const blSection = body.createDiv({ cls: 'heic-info-section' });
            const titleText = backlinks.length > 0
                ? `${msg.infoSectionBacklinks} (${backlinks.length})`
                : msg.infoSectionBacklinks;
            blSection.createDiv({ cls: 'heic-info-section-title', text: titleText });

            if (backlinks.length === 0) {
                blSection.createDiv({ cls: 'heic-info-backlinks-empty', text: msg.infoNoBacklinks });
            } else {
                const listEl = blSection.createDiv({ cls: 'heic-info-backlinks' });
                for (const note of backlinks) {
                    const noteBtn = listEl.createEl('button', {
                        cls: 'heic-info-backlink-item',
                        attr: { type: 'button', title: note.path }
                    });
                    setIcon(noteBtn.createSpan({ cls: 'heic-info-backlink-icon' }), 'file-text');
                    noteBtn.createSpan({ cls: 'heic-info-backlink-name', text: note.basename });
                    noteBtn.addEventListener('click', event => {
                        event.stopPropagation();
                        if (event.detail > 0) noteBtn.blur();
                        this.close();
                        void app.workspace.getLeaf(false).openFile(note);
                    });
                }
            }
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
                if (event.detail > 0) btn.blur();
                onClick();
            });
        };

        addItem('file-image', msg.exportJpg, () => { void this.exportCurrentImage('image/jpeg'); });
        addItem('image', msg.exportPng, () => { void this.exportCurrentImage('image/png'); });

        const nav = navigator as Navigator & { share?: unknown };
        if (typeof nav.share === 'function') {
            addItem('share-2', msg.shareImage, () => { void this.shareCurrentImage(); });
        }
        menu.createDiv({ cls: 'heic-export-note', text: msg.exportNoExifNote });
        this.exportMenuEl = menu;
    }

    private toggleExportMenu(force?: boolean) {
        const open = force ?? !this.exportOpen;
        if (open) {
            this.closeAllPopovers();
            if (!this.exportMenuEl) this.buildExportMenu();
        }
        this.exportOpen = open;
        this.exportMenuEl?.toggleClass('is-hidden', !open);
        this.exportBtn?.toggleClass('is-active', open);
        this.exportBtn?.setAttribute('aria-expanded', String(open));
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

    /** Close every mutually exclusive top-bar popover. */
    private closeAllPopovers() {
        this.closeExportMenu();
        this.closeMoreMenu();
        this.closeFilmstripMenu();
        this.closeScopeMenu();
        this.closeTrashConfirm();
    }

    private closeExportMenu() {
        if (!this.exportOpen) return;
        this.exportOpen = false;
        this.exportMenuEl?.addClass('is-hidden');
        this.exportBtn?.removeClass('is-active');
        this.exportBtn?.setAttribute('aria-expanded', 'false');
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
            if (event.detail > 0) toggleBtn.blur();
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
                if (event.detail > 0) btn.blur();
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
            this.closeAllPopovers();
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
        }
        this.populateNearbyHeicThumbnails();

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
        if (this.shareReady?.itemId === item.id && this.shareReady.watermark === this.exportWatermarkText()) return;
        const watermark = this.exportWatermarkText();
        const blob = await this.renderCurrentImageToBlob(item, 'image/jpeg', 0.92, watermark);
        if (!blob || this.closed) return;
        const baseName = this.fileBaseName(item);
        this.shareReady = { itemId: item.id, blob, fileName: `${baseName}.jpg`, watermark };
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
        const ready = this.shareReady && this.shareReady.itemId === item.id && this.shareReady.watermark === this.exportWatermarkText()
            ? this.shareReady
            : null;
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
            const blob = await this.renderCurrentImageToBlob(item, mime, mime === 'image/jpeg' ? 0.92 : undefined, this.exportWatermarkText());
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

        const ready = this.shareReady && this.shareReady.itemId === item.id && this.shareReady.watermark === this.exportWatermarkText()
            ? this.shareReady
            : null;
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
            const blob = await this.renderCurrentImageToBlob(item, 'image/jpeg', 0.92, this.exportWatermarkText());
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

    /* ---- Inline Rename (#1) ----------------------------------------------- */

    private openInlineRename() {
        const item = this.currentItem;
        if (!item?.file || !this.host.app || this.renaming) return;
        this.slideshow?.stop();
        this.closeAllPopovers();

        this.renaming = true;
        this.nameEl.addClass('is-hidden');
        this.renameBtn?.addClass('is-hidden');

        const msg = getMessages();
        const wrap = activeDocument.createElement('div');
        wrap.addClass('heic-lightbox-rename-wrap');

        const input = wrap.createEl('input', {
            cls: 'heic-lightbox-rename-input',
            attr: { type: 'text', value: item.file.basename, 'aria-label': msg.renameImageBtn }
        });
        const extTag = wrap.createSpan({
            cls: 'heic-lightbox-rename-ext',
            text: `.${item.file.extension}`
        });
        void extTag;

        const okBtn = wrap.createEl('button', {
            cls: 'heic-lightbox-inline-btn heic-lightbox-rename-ok',
            attr: { type: 'button', title: msg.renameConfirm, 'aria-label': msg.renameConfirm }
        });
        setIcon(okBtn, 'check');
        okBtn.addEventListener('click', event => {
            event.stopPropagation();
            void this.commitInlineRename();
        });

        const cancelBtn = wrap.createEl('button', {
            cls: 'heic-lightbox-inline-btn',
            attr: { type: 'button', title: msg.renameCancel, 'aria-label': msg.renameCancel }
        });
        setIcon(cancelBtn, 'x');
        cancelBtn.addEventListener('click', event => {
            event.stopPropagation();
            this.cancelInlineRename();
        });

        input.addEventListener('keydown', event => {
            const legacyKeyCode = (event as unknown as { keyCode?: number }).keyCode;
            if (event.isComposing || legacyKeyCode === 229) return;
            event.stopPropagation();
            if (event.key === 'Enter') {
                event.preventDefault();
                void this.commitInlineRename();
            } else if (event.key === 'Escape') {
                event.preventDefault();
                this.cancelInlineRename();
            }
        });

        this.titleGroupEl.insertBefore(wrap, this.counterBtn);
        this.renameWrapEl = wrap;
        this.renameInputEl = input;
        this.updateTopBarOcclusion();
        input.focus();
        input.select();
    }

    private cancelInlineRename() {
        if (!this.renaming) return;
        this.renaming = false;
        this.renameWrapEl?.remove();
        this.renameWrapEl = null;
        this.renameInputEl = null;
        this.nameEl.removeClass('is-hidden');
        if (this.renameBtn && this.currentItem?.file && this.host.app) {
            this.renameBtn.removeClass('is-hidden');
        }
        this.updateTopBarOcclusion();
    }

    private async commitInlineRename() {
        const item = this.currentItem;
        const app = this.host.app;
        const raw = this.renameInputEl?.value ?? '';
        if (!item?.file || !app) {
            this.cancelInlineRename();
            return;
        }
        const msg = getMessages();
        const result = await renameVaultImage(app, item.file, raw);
        if (!result.ok) {
            if (result.reason === 'unchanged') {
                this.cancelInlineRename();
                return;
            }
            const errText = result.reason === 'empty'
                ? msg.renameEmpty
                : result.reason === 'exists'
                    ? msg.renameExists
                    : msg.renameFailed;
            this.showToast(errText);
            this.renameInputEl?.focus();
            return;
        }

        const updated = result.file;
        item.file = updated;
        item.name = updated.name;
        this.cancelInlineRename();
        this.updateChrome();
        const tile = this.thumbEls[this.currentIndex];
        if (tile) {
            tile.setAttribute('title', `${this.currentIndex + 1}. ${updated.name}`);
            tile.setAttribute('aria-label', updated.name);
        }
        if (this.infoOpen) void this.refreshInfoPanel();
        this.showToast(msg.renameSuccess(updated.name));
    }

    /* ---- Move to Trash (#2) ----------------------------------------------- */

    private buildTrashConfirm() {
        const menu = this.root.createDiv({ cls: 'heic-lightbox-trash-menu is-hidden' });
        menu.addEventListener('pointerdown', event => event.stopPropagation());
        menu.addEventListener('click', event => event.stopPropagation());

        const msg = getMessages();
        menu.createDiv({ cls: 'heic-trash-title', text: msg.trashConfirmTitle });

        const checkLabel = menu.createEl('label', { cls: 'heic-trash-checkbox-row' });
        const checkbox = checkLabel.createEl('input', {
            cls: 'heic-trash-checkbox',
            attr: { type: 'checkbox' }
        });
        checkbox.checked = this.currentScope === 'note';
        checkLabel.createSpan({ text: msg.trashRemoveEmbeds });
        this.trashRemoveEmbedsInput = checkbox;

        const actions = menu.createDiv({ cls: 'heic-trash-actions' });
        const cancelBtn = actions.createEl('button', {
            cls: 'heic-trash-btn',
            text: msg.trashCancelBtn,
            attr: { type: 'button' }
        });
        cancelBtn.addEventListener('click', event => {
            event.stopPropagation();
            this.closeTrashConfirm();
        });

        const confirmBtn = actions.createEl('button', {
            cls: 'heic-trash-btn is-danger',
            text: msg.trashConfirmBtn,
            attr: { type: 'button' }
        });
        confirmBtn.addEventListener('click', event => {
            event.stopPropagation();
            void this.confirmTrashCurrentImage();
        });

        this.trashCancelBtn = cancelBtn;
        this.trashConfirmBtn = confirmBtn;
        this.trashMenuEl = menu;
    }

    private openTrashConfirm() {
        if (!this.currentItem?.file || !this.host.app) return;
        this.slideshow?.stop();
        this.closeAllPopovers();
        if (!this.trashMenuEl) this.buildTrashConfirm();
        if (this.trashRemoveEmbedsInput) {
            this.trashRemoveEmbedsInput.checked = this.currentScope === 'note';
        }
        this.trashConfirmOpen = true;
        this.trashMenuEl?.removeClass('is-hidden');
        this.trashBtn?.addClass('is-active');
        this.trashBtn?.setAttribute('aria-expanded', 'true');
        this.applyChromeState();
        this.positionTrashConfirm();
        // Default focus to the safe (cancel) action for destructive confirmation.
        try {
            this.trashCancelBtn?.focus({ preventScroll: true });
        } catch {
            // Ignore focus errors while the menu is being positioned.
        }
    }

    private positionTrashConfirm() {
        if (!this.trashMenuEl) return;
        const anchor = (this.trashBtn ?? this.moreBtn ?? this.controlsEl).getBoundingClientRect();
        const menuWidth = this.trashMenuEl.offsetWidth || 250;
        const menuHeight = this.trashMenuEl.offsetHeight || 130;
        const rightDockReserve = (
            !this.isMobile &&
            this.root.hasClass('heic-filmstrip-right') &&
            this.root.hasClass('has-dock-visible')
        ) ? (this.dockEl?.offsetWidth || 0) : 0;
        const maxLeft = activeWindow.innerWidth - rightDockReserve - menuWidth - 10;
        const left = Math.max(10, Math.min(maxLeft, anchor.right - menuWidth));
        const top = Math.max(10, Math.min(activeWindow.innerHeight - menuHeight - 10, anchor.bottom + 8));
        this.trashMenuEl.setCssProps({
            '--heic-trash-top': `${top}px`,
            '--heic-trash-left': `${left}px`
        });
    }

    private closeTrashConfirm() {
        if (!this.trashConfirmOpen) return;
        this.trashConfirmOpen = false;
        this.trashMenuEl?.addClass('is-hidden');
        this.trashBtn?.removeClass('is-active');
        this.trashBtn?.setAttribute('aria-expanded', 'false');
        this.applyChromeState();
        if (!this.closed) {
            try {
                this.trashBtn?.focus({ preventScroll: true });
            } catch {
                // Ignore focus errors if the trigger is gone.
            }
        }
    }

    private async confirmTrashCurrentImage() {
        const item = this.currentItem;
        const app = this.host.app;
        if (!item?.file || !app) {
            this.closeTrashConfirm();
            return;
        }
        const removeEmbeds = Boolean(this.trashRemoveEmbedsInput?.checked);
        const fileName = item.name;
        const frozenFile = item.file;
        this.closeTrashConfirm();

        const msg = getMessages();
        const { trashed, removedEmbeds, embedCleanupSkipped } = await trashVaultImage(app, frozenFile, removeEmbeds);
        if (!trashed) {
            this.showToast(msg.trashFailed);
            return;
        }

        // Remove only items belonging to the frozen trashed file (never whatever
        // tile happens to sit at currentIndex after the async trash completed).
        const prevCurrent = this.currentItem;
        const prevCurrentIndex = this.currentIndex;
        const matchesTrashed = (it: LightboxItem) =>
            it === item || it.file === frozenFile || it.id === item.id;
        this.initialNoteItems = this.initialNoteItems.filter(it => !matchesTrashed(it));
        const kept: LightboxItem[] = [];
        let removedBeforeCurrent = 0;
        for (let i = 0; i < this.items.length; i++) {
            if (matchesTrashed(this.items[i])) {
                if (i < prevCurrentIndex) removedBeforeCurrent++;
                continue;
            }
            kept.push(this.items[i]);
        }
        this.items = kept;

        if (this.items.length === 0) {
            this.close();
            return;
        }

        const currentStillPresent = prevCurrent ? this.items.indexOf(prevCurrent) : -1;
        this.currentIndex = currentStillPresent >= 0
            ? currentStillPresent
            : Math.min(Math.max(0, prevCurrentIndex - removedBeforeCurrent), this.items.length - 1);
        this.rebuildFilmstripTiles();
        this.syncMultiImageControls();
        this.syncDockVisibility();
        this.resetTransform(false);
        this.showCurrentItem();
        const parts = [removedEmbeds > 0 ? msg.trashSuccessWithEmbeds(fileName, removedEmbeds) : msg.trashSuccess(fileName)];
        if (embedCleanupSkipped) parts.push(msg.trashEmbedsSkippedChangedNote);
        this.showToast(parts.join(' · '));
    }

    /* ---- Gallery Scope Switcher (#8) -------------------------------------- */

    private buildScopeMenu() {
        const menu = this.root.createDiv({ cls: 'heic-lightbox-scope-menu is-hidden' });
        menu.addEventListener('pointerdown', event => event.stopPropagation());
        menu.addEventListener('click', event => event.stopPropagation());

        const msg = getMessages();
        menu.createDiv({ cls: 'heic-scope-menu-title', text: msg.scopeMenuLabel });

        const scopes: Array<{ value: GalleryScope; icon: string; label: string }> = [];
        if (this.hasNoteScope && this.initialNoteItems.length > 0) {
            scopes.push({ value: 'note', icon: 'file-text', label: msg.scopeNote });
        }
        scopes.push({ value: 'folder', icon: 'folder', label: msg.scopeFolder });
        scopes.push({ value: 'vault', icon: 'library', label: msg.scopeVault });

        this.scopeBtns.clear();
        for (const entry of scopes) {
            const btn = menu.createEl('button', {
                cls: 'heic-scope-item',
                attr: { type: 'button' }
            });
            setIcon(btn.createSpan({ cls: 'heic-scope-icon' }), entry.icon);
            btn.createSpan({ text: entry.label });
            btn.addEventListener('click', event => {
                event.stopPropagation();
                if (event.detail > 0) btn.blur();
                this.switchGalleryScope(entry.value);
            });
            this.scopeBtns.set(entry.value, btn);
        }

        this.scopeMenuEl = menu;
        this.syncScopeMenuState();
    }

    private syncScopeMenuState() {
        for (const [scope, btn] of this.scopeBtns) {
            btn.toggleClass('is-active', scope === this.currentScope);
        }
    }

    private positionScopeMenu() {
        if (!this.scopeMenuEl) return;
        const anchor = (this.counterBtn ?? this.titleGroupEl).getBoundingClientRect();
        const menuWidth = this.scopeMenuEl.offsetWidth || 176;
        const left = Math.max(10, Math.min(activeWindow.innerWidth - menuWidth - 10, anchor.left));
        const top = Math.max(10, anchor.bottom + 8);
        this.scopeMenuEl.setCssProps({
            '--heic-scope-top': `${top}px`,
            '--heic-scope-left': `${left}px`
        });
    }

    private toggleScopeMenu(force?: boolean) {
        const open = force ?? !this.scopeMenuOpen;
        if (open) {
            this.closeAllPopovers();
            if (!this.scopeMenuEl) this.buildScopeMenu();
        }
        this.scopeMenuOpen = open;
        this.scopeMenuEl?.toggleClass('is-hidden', !open);
        this.counterBtn?.setAttribute('aria-expanded', String(open));
        this.syncScopeMenuState();
        this.applyChromeState();
        if (open) {
            this.positionScopeMenu();
        }
    }

    private closeScopeMenu() {
        if (!this.scopeMenuOpen) return;
        this.scopeMenuOpen = false;
        this.scopeMenuEl?.addClass('is-hidden');
        this.counterBtn?.setAttribute('aria-expanded', 'false');
        this.applyChromeState();
    }

    private switchGalleryScope(scope: GalleryScope) {
        this.closeScopeMenu();
        if (scope === this.currentScope) return;
        const current = this.currentItem;
        const msg = getMessages();

        let nextItems: LightboxItem[] = [];
        let nextIndex = 0;

        if (scope === 'note') {
            nextItems = [...this.initialNoteItems];
            const matchIdx = current?.file
                ? nextItems.findIndex(it => it.file?.path === current.file?.path)
                : nextItems.findIndex(it => it.id === current?.id);
            nextIndex = matchIdx >= 0 ? matchIdx : 0;
        } else if (current?.file && this.host.collectGalleryForScope) {
            const res = this.host.collectGalleryForScope(current.file, scope);
            nextItems = res.items;
            nextIndex = res.initialIndex;
        }

        if (nextItems.length === 0) return;

        this.slideshow?.stop();
        this.currentScope = scope;
        this.items = nextItems;
        this.currentIndex = Math.max(0, Math.min(nextItems.length - 1, nextIndex));
        if (this.items.length > 1 && this.host.settings.showFilmstrip) {
            this.filmstripVisible = true;
        }
        this.rebuildFilmstripTiles();
        this.syncMultiImageControls();
        this.syncDockVisibility();
        this.syncFilmstripButtonState();
        this.syncFilmstripMenuState();
        this.resetTransform(false);
        this.showCurrentItem();

        const label = scope === 'note' ? msg.scopeNote : scope === 'folder' ? msg.scopeFolder : msg.scopeVault;
        this.showToast(msg.scopeSwitched(label, this.items.length));
    }

    /* ---- Compare Two Images (#5) ------------------------------------------ */

    private openCompare(rightIndexParam?: number) {
        const msg = getMessages();
        if (this.items.length < 2) {
            this.showToast(msg.compareNeedTwo);
            return;
        }
        this.slideshow?.stop();
        this.livePhoto?.stop();
        this.closeAllPopovers();
        this.cancelInlineRename();
        if (this.infoOpen) this.toggleInfo(false);

        if (!this.compareOverlay) {
            this.compareOverlay = new CompareOverlay(this.root, {
                title: msg.compareTitle,
                modeSideBySide: msg.compareSideBySide,
                modeCurtain: msg.compareCurtain,
                resetZoom: msg.compareResetZoom,
                swap: msg.compareSwap,
                close: msg.closeShortcut,
                selectSecondImage: msg.compareSelectSecond,
                loading: msg.compareLoading,
                failed: msg.compareFailed
            });
        }

        const options: CompareItemOption[] = this.items.map(item => ({
            id: item.id,
            name: item.name,
            resolveUrl: async () => {
                if (item.kind === 'standard') return item.url ?? null;
                if (item.fullUrl || item.url) return item.fullUrl || item.url || null;
                if (!item.file) return item.previewUrl ?? null;
                try {
                    const res = await this.host.resolveHeicInline(item.file, true);
                    item.url = res.url;
                    item.fullUrl = res.fullUrl;
                    item.downscaled = res.downscaled;
                    return res.fullUrl || res.url;
                } catch {
                    return item.previewUrl ?? null;
                }
            }
        }));

        const rightIndex = rightIndexParam !== undefined
            && rightIndexParam >= 0
            && rightIndexParam < this.items.length
            && rightIndexParam !== this.currentIndex
            ? rightIndexParam
            : (this.currentIndex + 1) % this.items.length;
        this.compareOverlay.open(options, this.currentIndex, rightIndex);
    }

    /* ---- Crop & Annotate (#6) --------------------------------------------- */

    private openAnnotate() {
        const msg = getMessages();
        if (!this.imgEl.src || this.imgEl.naturalWidth === 0) {
            this.showToast(msg.imageNotLoadedYet);
            return;
        }
        this.slideshow?.stop();
        this.livePhoto?.stop();
        this.closeAllPopovers();
        this.cancelInlineRename();
        if (this.infoOpen) this.toggleInfo(false);

        if (!this.annotateOverlay) {
            this.annotateOverlay = new AnnotateOverlay(
                this.root,
                {
                    title: msg.annotateTitle,
                    toolCrop: msg.annotateCrop,
                    toolRect: msg.annotateRect,
                    toolArrow: msg.annotateArrow,
                    toolPen: msg.annotatePen,
                    toolMosaic: msg.annotateMosaic,
                    applyCrop: msg.annotateApplyCrop,
                    resetCrop: msg.annotateResetCrop,
                    undo: msg.annotateUndo(Platform.isMacOS ? '⌘' : 'Ctrl'),
                    clear: msg.annotateClear,
                    copyImage: msg.annotateCopy,
                    exportPng: msg.annotateExportPng,
                    exportJpg: msg.annotateExportJpg,
                    close: msg.closeShortcut,
                    copiedToast: msg.annotateCopied,
                    cropAppliedToast: msg.annotateCropApplied,
                    nothingToUndo: msg.annotateNothingToUndo,
                    discardConfirm: msg.annotateDiscardConfirm
                },
                {
                    onCopyBlob: async blob => {
                        const status = await this.writePngBlobToClipboard(blob);
                        this.showToast(status === 'ok' ? msg.annotateCopied : msg.copyNotSupported);
                    },
                    onExportBlob: async (blob, mime) => {
                        const item = this.currentItem;
                        const ext = mime === 'image/png' ? 'png' : 'jpg';
                        const fileName = `${this.fileBaseName(item)}-edited.${ext}`;
                        if (this.isMobile) {
                            try {
                                const shared = await this.tryShareFile(blob, fileName, item.name);
                                if (shared) return;
                            } catch {
                                // Fall through to download.
                            }
                        }
                        this.triggerDownload(blob, fileName);
                        this.showToast(msg.exportSaved(fileName));
                    },
                    onToast: text => this.showToast(text)
                }
            );
        }

        this.annotateOverlay.open(this.imgEl, this.rotation);
    }

    /* ---- Slideshow (#10) -------------------------------------------------- */

    private toggleSlideshow() {
        if (this.items.length <= 1 || !this.slideshow) return;
        this.closeAllPopovers();
        this.slideshow.toggle();
    }

    /* ---- Gallery Grid View (G) -------------------------------------------- */

    private openGrid() {
        const msg = getMessages();
        if (this.items.length < 2) {
            this.showToast(msg.gridNeedTwo);
            return;
        }
        this.slideshow?.stop();
        this.livePhoto?.stop();
        this.closeAllPopovers();
        this.cancelInlineRename();
        if (this.infoOpen) this.toggleInfo(false);
        if (this.shortcutsOverlay?.isOpen()) {
            this.shortcutsOverlay.close();
            this.shortcutsBtn?.setAttribute('aria-expanded', 'false');
        }

        if (!this.gridOverlay) {
            this.gridOverlay = new GalleryGridOverlay(
                this.root,
                getMessages(),
                (index, opts) => this.handleGridSelect(index, opts),
                () => {
                    this.gridBtn?.setAttribute('aria-expanded', 'false');
                    // Grid close() already restores previousFocus; only fall back to root
                    // when focus was dropped to body or a detached element.
                    const activeEl = activeDocument.activeElement as HTMLElement | null;
                    if (!this.closed && (!activeEl || activeEl === activeDocument.body || !activeEl.isConnected)) {
                        try {
                            this.root.focus({ preventScroll: true });
                        } catch {
                            // Ignore focus errors.
                        }
                    }
                },
                {
                    isMobile: this.isMobile,
                    settings: this.getGridSettingsSnapshot(),
                    onSettingsChange: patch => {
                        Object.assign(this.host.settings, patch);
                        void this.host.saveSettings?.();
                    },
                    getInitialRotations: () => {
                        const map = new Map<number, number>();
                        this.items.forEach((it, i) => {
                            map.set(i, this.getStoredRotation(it));
                        });
                        return map;
                    },
                    getCurrentScope: () => this.currentScope,
                    actions: this.buildGridActions()
                }
            );
        }

        this.gridOverlay.open(this.buildGridItems(), this.currentIndex);
        this.gridBtn?.setAttribute('aria-expanded', 'true');
    }

    private handleGridSelect(index: number, opts?: GalleryGridSelectOptions) {
        if (index < 0 || index >= this.items.length) return;
        if (opts?.compareWithCurrent) {
            if (index === this.currentIndex) return;
            this.openCompare(index);
            return;
        }
        if (index !== this.currentIndex) {
            this.goTo(index);
        }
        if (opts?.startSlideshow) {
            this.closeAllPopovers();
            this.slideshow?.start();
            return;
        }
        if (opts?.openInfo) {
            this.toggleInfo(true);
        }
    }

    private buildGridItems(): GalleryGridItem[] {
        return this.items.map((item, idx) => ({
            id: item.id,
            name: item.name,
            originalIndex: idx,
            ext: extractExt(item.name),
            mtime: item.file?.stat?.mtime,
            size: item.file?.stat?.size,
            canTrash: Boolean(item.file && this.host.app),
            canRename: Boolean(item.file && this.host.app),
            canMove: Boolean(item.file && this.host.app),
            canReveal: Platform.isDesktopApp && Boolean(item.file || item.externalUrl),
            canOpenExternal: Platform.isDesktopApp && Boolean(item.file || item.externalUrl),
            canCopyPath: Boolean(item.file || item.externalUrl),
            canCopyEmbed: Boolean(item.file?.path),
            canCopyBase64: Boolean(item.file),
            initialThumbUrl: item.file && this.host.resolveGridThumb
                ? undefined
                : (item.thumbUrl || (item.kind === 'standard' && item.file ? undefined : (item.url || item.previewUrl))),
            resolveThumb: async (fit: GridFitMode = 'cover', edge = 256) => {
                if (item.file && this.host.resolveGridThumb) {
                    try {
                        // Grid thumbnails never overwrite item.thumbUrl (shared with filmstrip & hover).
                        const gridThumb = await this.host.resolveGridThumb(item.file, fit, edge);
                        if (gridThumb) return gridThumb;
                    } catch {
                        // Fall through to the existing thumbnail below.
                    }
                    return item.thumbUrl ?? item.previewUrl ?? (item.kind === 'standard' ? item.url : null) ?? null;
                }
                if (item.kind === 'standard') {
                    if (item.file && this.host.resolveStandardThumb) {
                        try {
                            const thumb = await this.host.resolveStandardThumb(item.file);
                            if (thumb) {
                                item.thumbUrl = thumb;
                                return thumb;
                            }
                        } catch {
                            // Keep any existing thumbnail below; never mount the full original.
                        }
                    }
                    return item.thumbUrl ?? null;
                }
                if (item.thumbUrl || item.url) return item.thumbUrl || item.url || null;
                if (!item.file) return item.previewUrl ?? null;
                try {
                    const thumb = await this.host.resolveHeicQuickThumb(item.file);
                    if (thumb && !item.thumbUrl) {
                        item.thumbUrl = thumb;
                        const liveIdx = this.items.indexOf(item);
                        if (liveIdx >= 0 && !this.closed) {
                            this.updateThumbnailVisual(liveIdx, thumb);
                        }
                    }
                    return thumb ?? item.previewUrl ?? null;
                } catch {
                    return item.previewUrl ?? null;
                }
            }
        }));
    }

    private buildGridActions(): GalleryGridHostActions {
        return {
            onCycleBackground: () => this.cycleBackground(),
            onRotate: (index, delta) => this.gridRotate(index, delta),
            onCopyEmbed: index => this.gridCopyEmbed(index),
            onCopyPath: index => this.gridCopyPath(index),
            onCopyImage: index => this.gridCopyImage(index),
            onCopyBase64: index => this.gridCopyBase64(index),
            onExportCopy: index => this.gridExportCopy(index),
            onRevealInExplorer: index => this.gridReveal(index),
            onOpenExternal: index => this.gridOpenExternal(index),
            onCopyBatchEmbeds: indices => this.gridCopyBatchEmbeds(indices),
            onCopyBatchPaths: indices => this.gridCopyBatchPaths(indices),
            onRename: (index, newBase) => this.gridRename(index, newBase),
            onMove: (indices, folderPath) => this.gridMove(indices, folderPath),
            onTrash: (indices, removeEmbeds) => this.gridTrash(indices, removeEmbeds),
            resolvePreview: (index, signal, allowFullDecode) => this.gridResolvePreview(index, signal, allowFullDecode)
        };
    }

    private getGridSettingsSnapshot(): GalleryGridPreferences {
        const s = this.host.settings;
        return {
            gridTileSize: s.gridTileSize,
            gridMobileTileSize: s.gridMobileTileSize,
            gridFitMode: s.gridFitMode,
            gridShowFilenames: s.gridShowFilenames,
            gridDensity: s.gridDensity,
            gridDefaultSort: s.gridDefaultSort,
            gridGroupByDate: s.gridGroupByDate,
            gridHoverPreview: s.gridHoverPreview
        };
    }

    private gridRotate(index: number, deltaDeg: number): number {
        const item = this.items[index];
        if (!item) return 0;
        const base = index === this.currentIndex ? this.rotation : this.getStoredRotation(item);
        const norm = ((base + deltaDeg) % 360 + 360) % 360;
        this.itemRotations.set(item.id, norm);
        if (index === this.currentIndex) {
            this.rotation = norm;
            this.shareReady = null;
            this.livePhoto?.setRotation(norm);
            if (this.scale > 1.001) this.clampPan();
            this.applyTransform(true);
            this.updateStatusBadge();
        }
        return norm;
    }

    private getItemPath(item: LightboxItem | undefined): string | null {
        if (!item) return null;
        if (item.file?.path) return item.file.path;
        if (item.externalUrl) return item.externalUrl;
        return null;
    }

    private async gridCopyEmbed(index: number): Promise<GridActionResult> {
        const msg = getMessages();
        const item = this.items[index];
        const path = item?.file?.path;
        if (!path) return { ok: false, message: msg.copyTextFailed };
        const ok = await this.copyText(`![[${path}]]`);
        return ok ? { ok: true, message: msg.embedLinkCopied } : { ok: false, message: msg.copyTextFailed };
    }

    private async gridCopyPath(index: number): Promise<GridActionResult> {
        const msg = getMessages();
        const path = this.getItemPath(this.items[index]);
        if (!path) return { ok: false, message: msg.noticeCopyFailed };
        const ok = await this.copyText(path);
        return ok ? { ok: true, message: msg.noticeCopied } : { ok: false, message: msg.noticeCopyFailed };
    }

    private async gridCopyBatchEmbeds(indices: number[]): Promise<GridActionResult> {
        const msg = getMessages();
        const links: string[] = [];
        for (const index of indices) {
            const path = this.items[index]?.file?.path;
            if (path) links.push(`![[${path}]]`);
        }
        if (links.length === 0) return { ok: false, message: msg.copyTextFailed };
        const ok = await this.copyText(links.join('\n'));
        return ok
            ? { ok: true, message: msg.gridCopiedEmbeds(links.length) }
            : { ok: false, message: msg.copyTextFailed };
    }

    private async gridCopyBatchPaths(indices: number[]): Promise<GridActionResult> {
        const msg = getMessages();
        const paths: string[] = [];
        for (const index of indices) {
            const path = this.getItemPath(this.items[index]);
            if (path) paths.push(path);
        }
        if (paths.length === 0) return { ok: false, message: msg.copyTextFailed };
        const ok = await this.copyText(paths.join('\n'));
        return ok
            ? { ok: true, message: msg.gridCopiedPaths(paths.length) }
            : { ok: false, message: msg.copyTextFailed };
    }

    private async gridCopyImage(index: number): Promise<GridActionResult> {
        const msg = getMessages();
        const item = this.items[index];
        if (!item) return { ok: false, message: msg.copyFailed };
        try {
            const blob = await this.renderCurrentImageToBlob(item, 'image/png');
            if (!blob) return { ok: false, message: msg.copyFailed };
            const status = await this.writePngBlobToClipboard(blob);
            return status === 'ok'
                ? { ok: true, message: msg.copiedToClipboard }
                : { ok: false, message: msg.copyNotSupported };
        } catch {
            return { ok: false, message: msg.copyFailed };
        }
    }

    private async gridCopyBase64(index: number): Promise<GridActionResult> {
        const msg = getMessages();
        const item = this.items[index];
        const file = item?.file;
        const app = this.host.app;
        if (!file || !app) return { ok: false, message: msg.noticeCopyFailed };
        if ((file.stat?.size ?? 0) > 20 * 1024 * 1024) {
            return { ok: false, message: msg.noticeBase64TooLarge };
        }
        try {
            const buffer = await app.vault.readBinary(file);
            const base64 = arrayBufferToBase64(buffer);
            const mime = gridMimeForExtension(file.extension || extractExt(file.name));
            const ok = await this.copyText(`data:${mime};base64,${base64}`);
            return ok
                ? { ok: true, message: msg.noticeBase64Copied }
                : { ok: false, message: msg.copyFailed };
        } catch {
            return { ok: false, message: msg.copyFailed };
        }
    }

    private async gridExportCopy(index: number): Promise<GridActionResult> {
        const msg = getMessages();
        const item = this.items[index];
        if (!item) return { ok: false, message: msg.exportFailed };
        try {
            const blob = await this.renderCurrentImageToBlob(item, 'image/jpeg', 0.92, this.exportWatermarkText());
            if (!blob) return { ok: false, message: msg.exportFailed };
            const fileName = `${this.fileBaseName(item)}.jpg`;
            if (this.isMobile) {
                try {
                    const shared = await this.tryShareFile(blob, fileName, item.name);
                    if (shared) return { ok: true, message: msg.exportSaved(fileName) };
                } catch (err) {
                    const name = (err as { name?: string } | null)?.name;
                    if (name === 'AbortError') return { ok: false, message: msg.shareCancelled };
                    return { ok: false, message: msg.shareFailed };
                }
            }
            this.triggerDownload(blob, fileName);
            return { ok: true, message: msg.exportSaved(fileName) };
        } catch {
            return { ok: false, message: msg.exportFailed };
        }
    }

    private gridReveal(index: number): void {
        const item = this.items[index];
        if (item?.file) this.host.revealInFolder(item.file);
    }

    private gridOpenExternal(index: number): void {
        const item = this.items[index];
        if (!item) return;
        if (item.file) {
            this.host.openExternalFile(item.file);
            return;
        }
        if (Platform.isDesktopApp && item.externalUrl) {
            try {
                activeWindow.open(item.externalUrl, '_blank', 'noopener,noreferrer');
            } catch {
                // Ignore popup failures.
            }
        }
    }

    private migrateItemIdentity(item: LightboxItem, oldId: string, oldPath: string, newFile: TFile): void {
        const newPath = newFile.path;
        const newId = oldPath && oldId.includes(oldPath)
            ? oldId.split(oldPath).join(newPath)
            : `${oldId}@${newPath}`;
        if (newId !== oldId) {
            const migrateSet = (set: Set<string>) => {
                if (set.has(oldId)) {
                    set.delete(oldId);
                    set.add(newId);
                }
            };
            migrateSet(this.fullRequestedIds);
            migrateSet(this.retriedEvictedIds);
            if (this.filmstripThumbEdges.has(oldId)) {
                const edge = this.filmstripThumbEdges.get(oldId)!;
                this.filmstripThumbEdges.delete(oldId);
                this.filmstripThumbEdges.set(newId, edge);
            }
            migrateSet(this.preloadedUrls);
            if (this.itemRotations.has(oldId)) {
                const rot = this.itemRotations.get(oldId) ?? 0;
                this.itemRotations.delete(oldId);
                this.itemRotations.set(newId, rot);
            }
            item.id = newId;
        }
        item.file = newFile;
        item.name = newFile.name;
    }

    /** Collects every item (current scope + original note scope) pointing at `file`, with its current id. */
    private collectItemsForFile(file: TFile): Array<{ item: LightboxItem; oldId: string }> {
        const seen = new Set<LightboxItem>();
        const out: Array<{ item: LightboxItem; oldId: string }> = [];
        for (const list of [this.items, this.initialNoteItems]) {
            for (const it of list) {
                if (seen.has(it)) continue;
                const same = it.file === file || Boolean(file.path && it.file && it.file.path === file.path);
                if (!same) continue;
                seen.add(it);
                out.push({ item: it, oldId: it.id });
            }
        }
        return out;
    }

    /** Migrates identity/caches for items collected before a rename/move and refreshes stale standard URLs. */
    private migrateCollectedItems(
        collected: Array<{ item: LightboxItem; oldId: string }>,
        oldPath: string,
        newFile: TFile,
        app: App
    ): void {
        for (const entry of collected) {
            this.migrateItemIdentity(entry.item, entry.oldId, oldPath, newFile);
            if (entry.item.kind === 'standard' && typeof app.vault.getResourcePath === 'function') {
                try {
                    entry.item.url = app.vault.getResourcePath(newFile);
                    entry.item.fullUrl = undefined;
                    entry.item.previewUrl = undefined;
                    entry.item.thumbUrl = undefined;
                } catch {
                    // Keep existing URLs if resource path resolution fails.
                }
            }
        }
    }

    private async gridRename(index: number, newBase: string): Promise<GridRenameResult> {
        const item = this.items[index];
        const app = this.host.app;
        if (!item?.file || !app) return { ok: false, error: 'failed' };
        const file = item.file;
        const oldPath = file.path;
        if (app.vault.getAbstractFileByPath(oldPath) !== file) return { ok: false, error: 'failed' };
        const collected = this.collectItemsForFile(file);
        try {
            const result = await renameVaultImage(app, file, newBase);
            if (!result.ok) return { ok: false, error: result.reason };
            this.migrateCollectedItems(collected, oldPath, result.file, app);
            this.shareReady = null;
            const touched = new Set(collected.map(entry => entry.item));
            for (let i = 0; i < this.items.length; i++) {
                const it = this.items[i];
                if (!touched.has(it)) continue;
                const tile = this.thumbEls[i];
                if (tile) {
                    tile.setAttribute('title', `${i + 1}. ${it.name}`);
                    tile.setAttribute('aria-label', it.name);
                }
            }
            if (this.gridOverlay?.isOpen()) {
                this.gridOverlay.refreshItems(this.buildGridItems(), this.currentIndex, { type: 'rename' });
            }
            const current = this.items[this.currentIndex];
            if (current && touched.has(current)) {
                this.updateChrome();
                if (this.infoOpen) void this.refreshInfoPanel();
            }
            return { ok: true, name: result.file.name };
        } catch {
            return { ok: false, error: 'failed' };
        }
    }

    private normalizeGridFolderPath(raw: string): string {
        return raw.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '');
    }

    private async gridMove(indices: number[], folderPath: string): Promise<GridMoveResult> {
        const app = this.host.app;
        if (!app) return { ok: false, moved: 0, failed: 0, error: 'noApp' };
        const normalized = this.normalizeGridFolderPath(folderPath);
        if (normalized) {
            const target = app.vault.getAbstractFileByPath(normalized);
            if (!target || !Array.isArray((target as unknown as { children?: unknown }).children)) {
                return { ok: false, moved: 0, failed: 0, error: 'invalid' };
            }
        }
        const unique = Array.from(new Set(indices)).filter(i => i >= 0 && i < this.items.length && Boolean(this.items[i]?.file));
        if (unique.length === 0) return { ok: false, moved: 0, failed: 0, error: 'invalid' };
        const parentOf = (file: TFile): string => (file.parent && !file.parent.isRoot() ? file.parent.path : '');
        // Deduplicate selected tiles by physical file so duplicate embeds move once.
        const files: TFile[] = [];
        const seenPaths = new Set<string>();
        for (const idx of unique) {
            const file = this.items[idx].file!;
            if (seenPaths.has(file.path)) continue;
            seenPaths.add(file.path);
            files.push(file);
        }
        const candidates = files.filter(file => parentOf(file) !== normalized);
        if (candidates.length === 0) return { ok: false, moved: 0, failed: 0, error: 'same' };

        let moved = 0;
        let failed = 0;
        const movedItems = new Set<LightboxItem>();
        for (const file of candidates) {
            const oldPath = file.path;
            // Re-verify target identity right before moving.
            if (app.vault.getAbstractFileByPath(oldPath) !== file) {
                failed++;
                continue;
            }
            const destPath = normalized ? `${normalized}/${file.name}` : file.name;
            const existing = app.vault.getAbstractFileByPath(destPath);
            if (existing && existing !== file) {
                failed++;
                continue;
            }
            const collected = this.collectItemsForFile(file);
            try {
                await app.fileManager.renameFile(file, destPath);
                const after = app.vault.getAbstractFileByPath(destPath);
                const newFile = after instanceof TFile ? after : file;
                this.migrateCollectedItems(collected, oldPath, newFile, app);
                this.shareReady = null;
                moved++;
                for (const entry of collected) movedItems.add(entry.item);
            } catch {
                failed++;
            }
        }
        if (moved === 0) return { ok: false, moved: 0, failed, error: 'failed' };

        if (this.currentScope === 'folder') {
            // Images moved out of the folder gallery leave the current grid scope.
            // Note-scope items (initialNoteItems) are kept: FileManager updates the
            // note's links so the moved image is still referenced there.
            const keptItems: LightboxItem[] = [];
            const keptOld: number[] = [];
            for (let i = 0; i < this.items.length; i++) {
                if (movedItems.has(this.items[i])) continue;
                keptItems.push(this.items[i]);
                keptOld.push(i);
            }
            if (keptItems.length === 0) {
                this.gridOverlay?.close();
                this.close();
                return { ok: true, moved, failed };
            }
            const pos = keptOld.indexOf(this.currentIndex);
            const newCurrent = pos >= 0
                ? pos
                : Math.min(keptOld.filter(i => i < this.currentIndex).length, keptItems.length - 1);
            this.items = keptItems;
            this.currentIndex = newCurrent;
            this.rebuildFilmstripTiles();
            this.syncMultiImageControls();
            this.syncDockVisibility();
            this.syncFilmstripButtonState();
            this.resetTransform(false);
            this.showCurrentItem();
            if (this.gridOverlay?.isOpen()) {
                this.gridOverlay.refreshItems(this.buildGridItems(), this.currentIndex, {
                    type: 'move',
                    keptOriginalIndices: keptOld
                });
            }
        } else if (this.gridOverlay?.isOpen()) {
            this.gridOverlay.refreshItems(this.buildGridItems(), this.currentIndex, { type: 'move' });
        }
        return { ok: true, moved, failed };
    }

    private async gridTrash(indices: number[], removeEmbeds: boolean): Promise<GridTrashResult> {
        const app = this.host.app;
        const unique = Array.from(new Set(indices)).filter(i => i >= 0 && i < this.items.length);
        let trashed = 0;
        let failed = 0;
        let skipped = 0;
        let removedEmbeds = 0;
        let embedCleanupSkipped = false;
        if (!app) {
            return { trashed: 0, failed: 0, skipped: unique.length, removedEmbeds: 0 };
        }
        // Deduplicate selected tiles by physical file: several embeds may point to the same TFile.
        const files: TFile[] = [];
        const seenPaths = new Set<string>();
        for (const idx of unique) {
            const file = this.items[idx]?.file;
            if (!file) {
                skipped++;
                continue;
            }
            if (seenPaths.has(file.path)) continue;
            seenPaths.add(file.path);
            files.push(file);
        }
        if (files.length === 0) return { trashed: 0, failed, skipped, removedEmbeds: 0 };

        // Freeze the source note once at confirmation time; later active-file changes
        // must never redirect embed cleanup to another note.
        const frozenNote = freezeTrashNote(app, removeEmbeds);
        // Freeze every target and its affected tiles synchronously before the first await.
        const pendingTargets: Array<{
            file: TFile;
            filePath: string;
            frozen: NonNullable<ReturnType<typeof freezeTrashTarget>>;
            collected: Array<{ item: LightboxItem; oldId: string }>;
        }> = [];
        for (const file of files) {
            const filePath = file.path;
            const frozen = freezeTrashTarget(app, file, frozenNote);
            if (!frozen) {
                skipped++;
                continue;
            }
            pendingTargets.push({ file, filePath, frozen, collected: this.collectItemsForFile(file) });
        }

        const trashedPaths = new Set<string>();
        const trashedIds = new Set<string>();
        const trashedFiles = new Set<TFile>();
        for (const entry of pendingTargets) {
            const { file, filePath, frozen, collected } = entry;
            const res = await trashFrozenVaultImage(app, frozen);
            if (!res.trashed) {
                failed++;
                continue;
            }
            trashed++;
            removedEmbeds += res.removedEmbeds;
            if (res.embedCleanupSkipped) embedCleanupSkipped = true;
            trashedPaths.add(filePath);
            trashedFiles.add(file);
            for (const entry of collected) {
                trashedIds.add(entry.item.id);
                trashedIds.add(entry.oldId);
            }
        }
        if (trashed === 0) return { trashed: 0, failed, skipped, removedEmbeds: 0 };

        this.initialNoteItems = this.initialNoteItems.filter(it => {
            if (trashedIds.has(it.id)) return false;
            if (it.file && (trashedPaths.has(it.file.path) || trashedFiles.has(it.file))) return false;
            return true;
        });
        const keptItems: LightboxItem[] = [];
        const keptOld: number[] = [];
        for (let i = 0; i < this.items.length; i++) {
            const it = this.items[i];
            const isTrashed = trashedIds.has(it.id)
                || Boolean(it.file && (trashedPaths.has(it.file.path) || trashedFiles.has(it.file)));
            if (isTrashed) continue;
            keptItems.push(it);
            keptOld.push(i);
        }
        if (keptItems.length === 0) {
            this.gridOverlay?.close();
            this.close();
            return embedCleanupSkipped ? { trashed, failed, skipped, removedEmbeds, embedCleanupSkipped } : { trashed, failed, skipped, removedEmbeds };
        }
        const pos = keptOld.indexOf(this.currentIndex);
        const newCurrent = pos >= 0
            ? pos
            : Math.min(keptOld.filter(i => i < this.currentIndex).length, keptItems.length - 1);
        this.items = keptItems;
        this.currentIndex = newCurrent;
        this.rebuildFilmstripTiles();
        this.syncMultiImageControls();
        this.syncDockVisibility();
        this.syncFilmstripButtonState();
        this.resetTransform(false);
        this.showCurrentItem();
        if (this.gridOverlay?.isOpen()) {
            this.gridOverlay.refreshItems(this.buildGridItems(), this.currentIndex, {
                type: 'trash',
                keptOriginalIndices: keptOld
            });
        }
        return embedCleanupSkipped ? { trashed, failed, skipped, removedEmbeds, embedCleanupSkipped } : { trashed, failed, skipped, removedEmbeds };
    }

    private async gridResolvePreview(
        index: number,
        signal: AbortSignal,
        allowFullDecode: boolean
    ): Promise<GridPreviewResult | null> {
        const item = this.items[index];
        if (!item || signal.aborted) return null;
        const aborted = () => signal.aborted;
        if (item.kind === 'standard') {
            if (allowFullDecode && !this.isMobile) {
                const url = item.url || item.fullUrl || item.previewUrl || item.externalUrl || null;
                return url ? { url, ownedByGrid: false } : null;
            }
            // Peek/hover: thumbnails only. Never mount the original local image.
            if (item.thumbUrl) return { url: item.thumbUrl, ownedByGrid: false };
            if (!item.file) {
                // External images have no separate thumbnail; reuse what the grid tile already shows.
                const tileUrl = item.previewUrl || item.url || item.externalUrl || null;
                return tileUrl ? { url: tileUrl, ownedByGrid: false } : null;
            }
            if (this.host.resolveStandardThumb) {
                try {
                    const thumb = await this.host.resolveStandardThumb(item.file);
                    if (aborted()) return null;
                    if (thumb) {
                        item.thumbUrl = thumb;
                        return { url: thumb, ownedByGrid: false };
                    }
                } catch {
                    // No thumbnail available: do not fall back to the full image.
                }
            }
            return null;
        }
        const canFull = allowFullDecode && !this.isMobile;
        if (!canFull) {
            // Peek/hover: thumbnails only, never the full decoded body.
            if (item.thumbUrl) return { url: item.thumbUrl, ownedByGrid: false };
            if (item.file) {
                try {
                    const thumb = await this.host.resolveHeicQuickThumb(item.file);
                    if (aborted()) return null;
                    if (thumb) {
                        if (!item.thumbUrl) item.thumbUrl = thumb;
                        return { url: thumb, ownedByGrid: false };
                    }
                } catch {
                    // Fall back to a small EXIF preview if one exists.
                }
            }
            if (item.previewUrl) return { url: item.previewUrl, ownedByGrid: false };
            return null;
        }
        const ready = item.fullUrl || (item.url && !item.downscaled ? item.url : undefined);
        if (ready) return { url: ready, ownedByGrid: false };
        if (item.previewUrl) return { url: item.previewUrl, ownedByGrid: false };
        if (!item.file) return item.url ? { url: item.url, ownedByGrid: false } : null;
        try {
            const res = await this.host.resolveHeicInline(item.file, true);
            if (aborted()) return null;
            item.url = res.url;
            item.fullUrl = res.fullUrl;
            item.downscaled = res.downscaled;
            if (!item.thumbUrl) item.thumbUrl = res.url;
            const liveIdx = this.items.indexOf(item);
            if (liveIdx >= 0 && !this.closed) {
                this.updateThumbnailVisual(liveIdx, res.url);
            }
            const url = res.fullUrl || res.url || item.url;
            return url ? { url, ownedByGrid: false } : null;
        } catch {
            const fallback = item.url || item.previewUrl || item.thumbUrl || null;
            return fallback ? { url: fallback, ownedByGrid: false } : null;
        }
    }

    /* ---- Keyboard Shortcuts Cheatsheet (?) -------------------------------- */

    private toggleShortcuts() {
        this.closeAllPopovers();

        if (!this.shortcutsOverlay) {
            this.shortcutsOverlay = new ShortcutsOverlay(this.root, () => {
                const msg = getMessages();
                return {
                    title: msg.shortcutsTitle,
                    close: msg.closeShortcut,
                    groups: [
                        {
                            title: msg.shortcutsGroupNav,
                            items: [
                                { keys: ['←', '→', 'PageUp', 'PageDown'], desc: msg.shortcutNavPrevNext },
                                { keys: ['A', 'D', 'J', 'K'], desc: msg.shortcutNavVim },
                                { keys: ['Shift+Space'], desc: msg.shortcutNavPrevAlt },
                                { keys: ['Home', 'End'], desc: msg.shortcutNavFirstLast },
                                { keys: ['G'], desc: msg.shortcutNavGrid },
                                { keys: ['P'], desc: msg.shortcutNavSlideshow },
                            ]
                        },
                        {
                            title: msg.shortcutsGroupView,
                            items: [
                                { keys: ['+', '-', '=', '↑', '↓'], desc: msg.shortcutViewZoom },
                                { keys: ['0'], desc: msg.shortcutViewReset },
                                { keys: ['1'], desc: msg.shortcutViewOneToOne },
                                { keys: ['R', 'Shift+R'], desc: msg.shortcutViewRotate },
                                { keys: ['T'], desc: msg.shortcutViewFilmstrip },
                                { keys: ['H'], desc: msg.shortcutViewChrome },
                                { keys: ['B'], desc: msg.shortcutViewBg },
                                { keys: ['I'], desc: msg.shortcutViewInvert },
                            ]
                        },
                        {
                            title: msg.shortcutsGroupTools,
                            items: [
                                { keys: ['E'], desc: msg.shortcutToolInfo },
                                { keys: ['C'], desc: msg.shortcutToolCompare },
                                { keys: ['M'], desc: msg.shortcutToolAnnotate },
                                { keys: [Platform.isMacOS ? '⌘C' : 'Ctrl+C'], desc: msg.shortcutToolCopy },
                                { keys: ['Delete'], desc: msg.shortcutToolTrash },
                                { keys: ['?'], desc: msg.shortcutToolShortcuts },
                                { keys: ['Esc'], desc: msg.shortcutToolClose },
                            ]
                        }
                    ]
                };
            });
        }
        this.shortcutsOverlay.toggle();
        this.shortcutsBtn?.setAttribute('aria-expanded', String(this.shortcutsOverlay.isOpen()));
    }

    /* ---- Compact Toolbar Overflow Menu (⋯) -------------------------------- */

    private populateMoreMenu() {
        if (!this.moreMenuEl) {
            const menu = this.root.createDiv({ cls: 'heic-lightbox-more-menu is-hidden' });
            menu.addEventListener('pointerdown', event => event.stopPropagation());
            menu.addEventListener('click', event => event.stopPropagation());
            this.moreMenuEl = menu;
        }
        const menu = this.moreMenuEl;
        menu.empty();

        const msg = getMessages();
        const item = this.currentItem;
        const multi = this.items.length > 1;

        const addItem = (
            icon: string,
            label: string,
            shortcut: string,
            onClick: () => void,
            options?: { active?: boolean; danger?: boolean }
        ) => {
            const btn = menu.createEl('button', {
                cls: `heic-more-item${options?.active ? ' is-active' : ''}${options?.danger ? ' is-danger' : ''}`,
                attr: { type: 'button' }
            });
            setIcon(btn.createSpan({ cls: 'heic-more-icon' }), icon);
            btn.createSpan({ cls: 'heic-more-label', text: label });
            if (shortcut) {
                btn.createSpan({ cls: 'heic-more-shortcut', text: shortcut });
            }
            btn.addEventListener('click', event => {
                event.stopPropagation();
                if (event.detail > 0) btn.blur();
                this.closeMoreMenu();
                onClick();
            });
        };

        const addDivider = () => {
            menu.createDiv({ cls: 'heic-more-divider' });
        };

        if (multi) {
            addItem('layout-grid', msg.gridTitle, 'G', () => this.openGrid());
            addItem('columns-2', msg.compareTitle, 'C', () => this.openCompare());
            addItem('play', msg.slideshowButton.replace(/\s*\(P\)\s*$/, ''), 'P', () => this.toggleSlideshow(), {
                active: Boolean(this.slideshow?.isPlaying())
            });
            addDivider();
        }

        if (this.isMobile) {
            addItem('zoom-out', msg.zoomOutShortcut.replace(/\s*\([^)]*\)\s*$/, ''), '', () => this.zoomBy(1 / 1.35));
            addItem('scan', msg.oneToOneShortcut.replace(/\s*\([^)]*\)\s*$/, ''), '', () => this.toggleOneToOneZoom());
            addItem('zoom-in', msg.zoomInShortcut.replace(/\s*\([^)]*\)\s*$/, ''), '', () => this.zoomBy(1.35));
            addDivider();
        }

        addItem(
            this.chromeHidden ? 'eye' : 'eye-off',
            (this.chromeHidden ? msg.showChromeShortcut : msg.hideChromeShortcut).replace(/\s*\(H\)\s*$/, ''),
            'H',
            () => this.toggleChromeHidden(!this.isMobile)
        );
        addItem('contrast', msg.invertShortcut.replace(/\s*\(I\)\s*$/, ''), 'I', () => this.toggleInvert(), {
            active: this.invert
        });
        addItem('paintbrush', msg.cycleBackgroundShortcut.replace(/\s*\(B\)\s*$/, ''), 'B', () => this.cycleBackground());

        const hasDesktopActions = Platform.isDesktopApp && Boolean(item?.file || item?.externalUrl);
        const hasTrash = Boolean(item?.file && this.host.app);
        if (hasDesktopActions || hasTrash) {
            addDivider();
            if (Platform.isDesktopApp && item?.file) {
                addItem('folder-open', msg.revealInFolder, '', () => {
                    if (item.file) this.host.revealInFolder(item.file);
                });
            }
            if (Platform.isDesktopApp && (item?.file || item?.externalUrl)) {
                addItem('external-link', msg.openInDefaultApp, '', () => {
                    if (item.file) {
                        this.host.openExternalFile(item.file);
                    } else if (item.externalUrl) {
                        window.open(item.externalUrl, '_blank', 'noopener,noreferrer');
                    }
                });
            }
            if (hasTrash) {
                addItem('trash-2', msg.trashConfirmBtn, 'Del', () => this.openTrashConfirm(), { danger: true });
            }
        }

        addDivider();
        addItem('help-circle', msg.shortcutsTitle, '?', () => this.toggleShortcuts());
    }

    private positionMoreMenu() {
        if (!this.moreMenuEl) return;
        const anchor = (this.moreBtn ?? this.controlsEl).getBoundingClientRect();
        const menuWidth = this.moreMenuEl.offsetWidth || 226;
        const menuHeight = this.moreMenuEl.offsetHeight || 280;
        const rightDockReserve = (
            !this.isMobile &&
            this.root.hasClass('heic-filmstrip-right') &&
            this.root.hasClass('has-dock-visible')
        ) ? (this.dockEl?.offsetWidth || 0) : 0;
        const maxLeft = activeWindow.innerWidth - rightDockReserve - menuWidth - 10;
        const left = Math.max(10, Math.min(maxLeft, anchor.right - menuWidth));
        const top = Math.max(10, Math.min(activeWindow.innerHeight - menuHeight - 10, anchor.bottom + 8));
        this.moreMenuEl.setCssProps({
            '--heic-more-top': `${top}px`,
            '--heic-more-left': `${left}px`
        });
    }

    private toggleMoreMenu(force?: boolean) {
        const open = force ?? !this.moreMenuOpen;
        if (open) {
            this.closeAllPopovers();
            this.populateMoreMenu();
        }
        this.moreMenuOpen = open;
        this.moreMenuEl?.toggleClass('is-hidden', !open);
        this.moreBtn?.toggleClass('is-active', open);
        this.moreBtn?.setAttribute('aria-expanded', String(open));
        this.applyChromeState();
        if (open) {
            this.positionMoreMenu();
        }
    }

    private closeMoreMenu() {
        if (!this.moreMenuOpen) return;
        this.moreMenuOpen = false;
        this.moreMenuEl?.addClass('is-hidden');
        this.moreBtn?.removeClass('is-active');
        this.moreBtn?.setAttribute('aria-expanded', 'false');
        this.applyChromeState();
    }

    private advanceSlideshow(): boolean {
        if (this.closed || this.items.length <= 1) return false;
        const count = this.items.length;
        const next = this.currentIndex + 1;
        if (next >= count) {
            if (!this.host.settings.loopNavigation) {
                return false;
            }
            this.goTo(0, true);
            return true;
        }
        this.goTo(next, true);
        return true;
    }

    /* ---- Pointer / Touch / Wheel Gestures --------------------------------- */

    private pointerDistance(): number {
        const [a, b] = [...this.pointers.values()];
        return Math.hypot(a.x - b.x, a.y - b.y);
    }

    private pointerMidpoint(): { x: number; y: number } {
        const [a, b] = [...this.pointers.values()];
        return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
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
            this.invalidateLayoutCache();
            this.ensureLayoutCache();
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
                const mid = this.pointerMidpoint();
                this.setScale(
                    this.pinchStartScale * (this.pointerDistance() / this.pinchStartDistance),
                    false,
                    mid.x,
                    mid.y,
                    true
                );
            } else if (this.pointers.size === 1 && this.panStart) {
                const rawTx = this.panStart.tx + (event.clientX - this.panStart.x);
                const rawTy = this.panStart.ty + (event.clientY - this.panStart.y);
                this.tx = rawTx;
                this.ty = rawTy;
                this.clampPan(true);
                if (this.tx !== rawTx) {
                    this.panStart.x = event.clientX;
                    this.panStart.tx = this.tx;
                }
                if (this.ty !== rawTy) {
                    this.panStart.y = event.clientY;
                    this.panStart.ty = this.ty;
                }
                this.scheduleGestureTransform();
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
                    this.scheduleGestureTransform();
                } else if (this.swipeStart.axis === 'y') {
                    this.ty = Math.max(0, dy * 0.85);
                    this.scheduleGestureTransform();
                }
            }
        });

        const endPointer = (event: PointerEvent) => {
            if (!this.pointers.delete(event.pointerId)) return;
            if (this.pointers.size < 2) this.pinchStartDistance = 0;

            if (this.pointers.size === 1) {
                // Seamless handoff from two-finger pinch to single-finger pan.
                const [remaining] = [...this.pointers.values()];
                if (remaining && this.scale > 1.01) {
                    this.panStart = { x: remaining.x, y: remaining.y, tx: this.tx, ty: this.ty };
                    this.swipeStart = null;
                    surface.addClass('is-grabbing');
                } else {
                    this.panStart = null;
                }
                return;
            }

            if (this.pointers.size === 0) {
                this.flushGestureEnd();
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
                        } else if (this.host.settings.doubleClickZoomMode === '1to1') {
                            this.toggleOneToOneZoom(tap.x, tap.y);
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
            if (this.gestureEndTimer === null) {
                this.invalidateLayoutCache();
            }
            const factor = Math.exp(-event.deltaY * 0.0018);
            this.setScale(this.scale * factor, true, event.clientX, event.clientY, true);
            this.scheduleGestureSettle();
        }, { passive: false });
    }
}
