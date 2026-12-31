import { Platform, setIcon } from 'obsidian';
import type { MessageTable } from '../i18n';
import {
    DESKTOP_DEFAULT_TILE_SIZE,
    DESKTOP_TILE_SIZES,
    MOBILE_DEFAULT_TILE_SIZE,
    MOBILE_TILE_SIZES,
    clampTileSize,
    collectAvailableExts,
    computeGridNavTarget,
    computeGridThumbEdge,
    computeInitialRenderCount,
    computeRangeSelection,
    computeVisibleItems,
    computeWheelZoomSize,
    computeZoomScrollTop,
    defaultTileSize,
    extractExt,
    getAvailableSortModes,
    groupVisibleItemsByDate,
    nextInitialFillCount,
    pruneHiddenSelection,
    reconcileStateAfterRefresh,
    resolveActiveAfterFilter,
    sameGroupKeys,
    sameOriginalOrder,
    stepTileSize,
    type GridDateGroup,
    type GridDensity,
    type GridExtCount,
    type GridFitMode,
    type GridNavKey,
    type GridRefreshMutation,
    type GridSortMode,
    type GridSourceItem
} from './gallery-grid-logic';

export interface GalleryGridItem extends GridSourceItem {
    initialThumbUrl?: string;
    resolveThumb: (fit?: GridFitMode, edge?: number) => Promise<string | null>;
}

export interface GalleryGridSelectOptions {
    startSlideshow?: boolean;
    openInfo?: boolean;
    compareWithCurrent?: boolean;
}

export interface GalleryGridPreferences {
    gridTileSize: number;
    gridMobileTileSize: number;
    gridFitMode: GridFitMode;
    gridShowFilenames: boolean;
    gridDensity: GridDensity;
    gridDefaultSort: GridSortMode;
    gridGroupByDate: boolean;
    gridHoverPreview: boolean;
}

export interface GridActionResult {
    ok: boolean;
    message?: string;
}

export interface GridRenameResult {
    ok: boolean;
    error?: 'empty' | 'unchanged' | 'exists' | 'failed';
    name?: string;
}

export interface GridMoveResult {
    ok: boolean;
    moved: number;
    failed: number;
    error?: 'invalid' | 'same' | 'failed' | 'noApp';
}

export interface GridTrashResult {
    trashed: number;
    failed: number;
    skipped: number;
    removedEmbeds: number;
    embedCleanupSkipped?: boolean;
}

export interface GridPreviewResult {
    url: string;
    ownedByGrid: boolean;
}

export interface GalleryGridHostActions {
    onCycleBackground: () => void;
    onRotate: (index: number, deltaDeg: number) => number;
    onCopyEmbed: (index: number) => Promise<GridActionResult>;
    onCopyPath: (index: number) => Promise<GridActionResult>;
    onCopyImage: (index: number) => Promise<GridActionResult>;
    onCopyBase64: (index: number) => Promise<GridActionResult>;
    onExportCopy: (index: number) => Promise<GridActionResult>;
    onRevealInExplorer: (index: number) => void;
    onOpenExternal: (index: number) => void;
    onCopyBatchEmbeds: (indices: number[]) => Promise<GridActionResult>;
    onCopyBatchPaths: (indices: number[]) => Promise<GridActionResult>;
    onRename: (index: number, newBase: string) => Promise<GridRenameResult>;
    onMove: (indices: number[], folderPath: string) => Promise<GridMoveResult>;
    onTrash: (indices: number[], removeEmbeds: boolean) => Promise<GridTrashResult>;
    resolvePreview: (index: number, signal: AbortSignal, allowFullDecode: boolean) => Promise<GridPreviewResult | null>;
}

export interface GalleryGridOptions {
    isMobile: boolean;
    settings: GalleryGridPreferences;
    onSettingsChange?: (patch: Partial<GalleryGridPreferences>) => void;
    initialRotations?: Map<number, number>;
    getInitialRotations?: () => Map<number, number>;
    currentScope?: string;
    getCurrentScope?: () => string;
    actions: GalleryGridHostActions;
}

interface TileRecord {
    item: GalleryGridItem;
    imgBox: HTMLElement;
    tile: HTMLElement;
}

interface RenderPlanEntry {
    group?: { key: string; count: number };
    item?: GalleryGridItem;
}

interface MenuState {
    el: HTMLElement;
    backdrop: HTMLElement;
    anchor: HTMLElement | null;
    items: HTMLButtonElement[];
    kind: 'context' | 'sort' | 'view';
}

interface MenuEntry {
    label: string;
    icon?: string | null;
    danger?: boolean;
    onSelect: () => void;
}

interface PeekState {
    el: HTMLElement;
    card: HTMLElement;
    img: HTMLImageElement;
    loader: HTMLElement;
    title: HTMLElement;
    index: number;
    previousFocus: HTMLElement | null;
}

type ModalKind = 'rename' | 'move' | 'trash' | 'help';

interface ModalState {
    kind: ModalKind;
    backdrop: HTMLElement;
    card: HTMLElement;
    previousFocus: HTMLElement | null;
}

interface IsolationSnapshot {
    el: HTMLElement;
    hadInert: boolean;
    ariaHidden: string | null;
}

export class GalleryGridOverlay {
    private static readonly PAGE_SIZE = 60;
    private static readonly THUMB_CONCURRENCY = Platform.isMobileApp ? 1 : 2;

    private overlayEl: HTMLElement | null = null;
    private headerEl: HTMLElement | null = null;
    private extBarEl: HTMLElement | null = null;
    private selectionBarEl: HTMLElement | null = null;
    private selectionCountEl: HTMLElement | null = null;
    private selectBtn: HTMLButtonElement | null = null;
    private selectBtnLabel: HTMLElement | null = null;
    private scrollerEl: HTMLElement | null = null;
    private listEl: HTMLElement | null = null;
    private emptyEl: HTMLElement | null = null;
    private jumpBtn: HTMLButtonElement | null = null;
    private closeBtnEl: HTMLButtonElement | null = null;
    private appendMoreTiles: (() => void) | null = null;
    private pureRestoreBtn: HTMLButtonElement | null = null;
    private portalEl: HTMLElement | null = null;
    private toastEl: HTMLElement | null = null;
    private searchInputEl: HTMLInputElement | null = null;
    private clearSearchBtn: HTMLButtonElement | null = null;
    private countBtn: HTMLButtonElement | null = null;
    private sortBtn: HTMLButtonElement | null = null;
    private sortBtnLabel: HTMLElement | null = null;
    private viewBtn: HTMLButtonElement | null = null;
    private sizeSlider: HTMLInputElement | null = null;
    private sizeResetBtn: HTMLButtonElement | null = null;

    private observer: IntersectionObserver | null = null;
    private unloadObserver: IntersectionObserver | null = null;
    private sentinelObserver: IntersectionObserver | null = null;
    private initialFillRaf: number | null = null;

    private items: GalleryGridItem[] = [];
    private itemByOriginal = new Map<number, GalleryGridItem>();
    private visibleItems: GridSourceItem[] = [];
    private groups: GridDateGroup[] | null = null;
    private renderPlan: RenderPlanEntry[] = [];
    private renderedEntries = 0;
    private renderedTiles = 0;
    private currentOriginalIndex = 0;
    private activeOriginalIndex: number | null = null;
    private appliedQuery = '';
    private sortMode: GridSortMode = 'default';
    private shuffleSeed = 1;
    private extFilter: string | null = null;
    private userMovedInQuery = false;
    private groupByDate = false;
    private multiSelect = false;
    private selected = new Set<number>();
    private selectionAnchor: number | null = null;
    private rotations = new Map<number, number>();
    private prefs: GalleryGridPreferences = {
        gridTileSize: DESKTOP_DEFAULT_TILE_SIZE,
        gridMobileTileSize: MOBILE_DEFAULT_TILE_SIZE,
        gridFitMode: 'cover',
        gridShowFilenames: true,
        gridDensity: 'comfortable',
        gridDefaultSort: 'default',
        gridGroupByDate: false,
        gridHoverPreview: false
    };
    private pureMode = false;
    private pureRevealed = false;
    private modalState: ModalState | null = null;
    private modalBusy = false;
    private activeMenu: MenuState | null = null;
    private peekState: PeekState | null = null;
    private peekAbort: AbortController | null = null;
    private peekToken = 0;
    private peekOwnedUrl: string | null = null;
    private hoverEl: HTMLElement | null = null;
    private hoverImg: HTMLImageElement | null = null;
    private hoverNameEl: HTMLElement | null = null;
    private hoverAbort: AbortController | null = null;
    private hoverToken = 0;
    private hoverTimer: number | null = null;
    private hoverOrigIndex: number | null = null;
    private hoverOwnedUrl: string | null = null;
    private previewChain: Promise<void> = Promise.resolve();

    private tileEls = new Map<number, HTMLElement>();
    private tileRecords = new Map<number, TileRecord>();
    private resolvedUrls = new Map<string, string>();
    private retriedBlobIds = new Set<string>();
    // Maps originalIndex -> unique load token so an old task never clears a newer task's lock.
    private loadingIndices = new Map<number, number>();
    private thumbLoadSeq = 0;
    // Bumped on every structural render so in-flight loads from a previous layout are dropped.
    private thumbGeneration = 0;
    private loadQueue: Array<{ item: GalleryGridItem; imgBox: HTMLElement; token: number }> = [];
    private activeThumbBoxes = new Set<HTMLElement>();
    private activeLoads = 0;

    private openToken = 0;
    private previousFocus: HTMLElement | null = null;
    private isolationSnapshots: IsolationSnapshot[] = [];
    private searchTimer: number | null = null;
    private isComposing = false;
    private settingsTimer: number | null = null;
    private pendingSettings: Partial<GalleryGridPreferences> = {};
    private toastTimer: number | null = null;
    private pureHideTimer: number | null = null;
    private longPressTimer: number | null = null;
    private longPressStart: { x: number; y: number } | null = null;
    private suppressClickUntil = 0;
    private jumpRaf: number | null = null;
    private pinch: { d0: number; size0: number; anchor: HTMLElement | null } | null = null;

    private onWindowResize = () => {
        if (!this.overlayEl) return;
        if (this.activeMenu || this.hoverEl) {
            this.cancelHoverPreview();
            this.closeMenu(false);
        }
        this.updateJumpButton();
    };

    constructor(
        private container: HTMLElement,
        private messages: MessageTable,
        private onSelect: (index: number, opts?: GalleryGridSelectOptions) => void,
        private onClosed?: () => void,
        private options?: GalleryGridOptions
    ) {}

    private get isMobile(): boolean {
        return this.options?.isMobile ?? Platform.isMobileApp;
    }

    private get actions(): GalleryGridHostActions | null {
        return this.options?.actions ?? null;
    }

    private getCurrentScope(): string {
        return this.options?.getCurrentScope?.() ?? this.options?.currentScope ?? 'note';
    }

    isOpen(): boolean {
        return this.overlayEl !== null;
    }

    /* ---- Lifecycle --------------------------------------------------------- */

    open(items: GalleryGridItem[], currentIndex: number): void {
        if (this.overlayEl) this.close();
        this.items = items;
        this.itemByOriginal = new Map(items.map(item => [item.originalIndex, item]));
        const clamped = Math.max(0, Math.min(Math.max(0, items.length - 1), currentIndex));
        this.currentOriginalIndex = items[clamped]?.originalIndex ?? 0;
        this.activeOriginalIndex = this.itemByOriginal.has(this.currentOriginalIndex)
            ? this.currentOriginalIndex
            : (items[0]?.originalIndex ?? null);
        this.previousFocus = (activeDocument.activeElement as HTMLElement | null) ?? null;

        this.syncPreferencesFromOptions();
        const initialRot = this.options?.getInitialRotations?.() ?? this.options?.initialRotations;
        this.rotations = new Map(initialRot ?? []);
        this.sortMode = this.prefs.gridDefaultSort;
        this.groupByDate = this.prefs.gridGroupByDate;
        this.appliedQuery = '';
        this.extFilter = null;
        this.userMovedInQuery = false;
        this.multiSelect = false;
        this.selected.clear();
        this.selectionAnchor = null;
        this.pureMode = false;
        this.pureRevealed = false;
        this.modalState = null;
        this.modalBusy = false;
        this.activeMenu = null;
        this.peekState = null;
        this.openToken++;
        this.isComposing = false;
        this.suppressClickUntil = 0;
        this.loadingIndices.clear();
        this.retriedBlobIds.clear();
        this.resolvedUrls.clear();
        this.loadQueue = [];
        this.activeThumbBoxes.clear();
        for (const item of items) {
            if (item.initialThumbUrl) this.resolvedUrls.set(item.id, item.initialThumbUrl);
        }

        const overlay = this.container.createDiv({
            cls: 'heic-grid-overlay',
            attr: {
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': this.messages.gridTitle,
                tabindex: '-1'
            }
        });
        this.overlayEl = overlay;
        overlay.toggleClass('is-mobile', this.isMobile);
        this.container.addClass('is-grid-open');

        // Isolate everything behind the grid, snapshotting exact prior attributes.
        this.isolationSnapshots = [];
        for (const child of Array.from(this.container.children)) {
            if (child === overlay) continue;
            if (!(child instanceof HTMLElement)) continue;
            this.isolationSnapshots.push({
                el: child,
                hadInert: child.hasAttribute('inert'),
                ariaHidden: child.getAttribute('aria-hidden')
            });
            child.setAttribute('inert', '');
            child.setAttribute('aria-hidden', 'true');
        }

        overlay.addEventListener('pointerdown', event => {
            event.stopPropagation();
            this.cancelHoverPreview();
        });
        overlay.addEventListener('click', event => event.stopPropagation());
        overlay.addEventListener('keydown', event => event.stopPropagation());
        overlay.addEventListener('pointermove', event => this.handlePurePointerMove(event));
        overlay.addEventListener('wheel', event => {
            if (this.pureMode) this.cancelHoverPreview();
        }, { passive: true });

        this.buildHeader(overlay);
        this.extBarEl = overlay.createDiv({ cls: 'heic-grid-extbar is-hidden' });
        this.buildSelectionBar(overlay);

        this.scrollerEl = overlay.createDiv({ cls: 'heic-grid-scroll', attr: { tabindex: '-1' } });
        this.scrollerEl.addEventListener('wheel', event => this.handleScrollerWheel(event), { passive: false });
        this.scrollerEl.addEventListener('scroll', () => {
            this.scheduleJumpUpdate();
            this.cancelHoverPreview();
        }, { passive: true });
        this.scrollerEl.addEventListener('touchstart', event => this.handleTouchStart(event), { passive: true });
        this.scrollerEl.addEventListener('touchmove', event => this.handleTouchMove(event), { passive: false });
        this.scrollerEl.addEventListener('touchend', event => this.handleTouchEnd(event), { passive: true });
        this.scrollerEl.addEventListener('touchcancel', () => { this.pinch = null; }, { passive: true });

        this.pureRestoreBtn = this.makeButton(overlay, 'heic-grid-pure-restore is-hidden', 'eye', this.messages.gridExitPure, () => this.setPureMode(false));
        this.pureRestoreBtn.addEventListener('pointerenter', () => {
            if (this.pureMode) this.revealPure(true);
        });
        this.pureRestoreBtn.addEventListener('pointerleave', () => {
            if (this.pureMode && !this.isMobile) this.schedulePureHide();
        });

        this.jumpBtn = this.makeButton(overlay, 'heic-grid-jump-current is-hidden', 'target', this.messages.gridJumpCurrent, () => this.scrollToCurrent(), this.messages.gridJumpCurrent);
        this.portalEl = overlay.createDiv({ cls: 'heic-grid-portal' });

        activeWindow.addEventListener('resize', this.onWindowResize);

        this.applyPrefsToDom();
        this.applyFilters({ scrollActive: false });
        this.scheduleJumpUpdate();
        this.scrollActiveIntoView('center');

        if (this.isMobile) {
            try {
                overlay.focus({ preventScroll: true });
            } catch {
                // Ignore focus errors.
            }
        } else {
            this.focusActiveTile();
        }
    }

    close(): void {
        if (!this.overlayEl) return;
        this.flushSettings();
        this.cancelHoverPreview();
        this.closePeek(false);
        this.closeMenu(false);
        this.closeModal(false);
        this.clearLongPress();
        this.openToken++;
        this.peekToken++;
        this.hoverToken++;
        if (this.searchTimer !== null) {
            window.clearTimeout(this.searchTimer);
            this.searchTimer = null;
        }
        if (this.toastTimer !== null) {
            window.clearTimeout(this.toastTimer);
            this.toastTimer = null;
        }
        if (this.pureHideTimer !== null) {
            window.clearTimeout(this.pureHideTimer);
            this.pureHideTimer = null;
        }
        if (this.jumpRaf !== null) {
            activeWindow.cancelAnimationFrame(this.jumpRaf);
            this.jumpRaf = null;
        }
        this.observer?.disconnect();
        this.observer = null;
        this.unloadObserver?.disconnect();
        this.unloadObserver = null;
        this.sentinelObserver?.disconnect();
        this.sentinelObserver = null;
        if (this.initialFillRaf !== null) {
            activeWindow.cancelAnimationFrame(this.initialFillRaf);
            this.initialFillRaf = null;
        }
        activeWindow.removeEventListener('resize', this.onWindowResize);

        const overlay = this.overlayEl;
        overlay.remove();
        this.overlayEl = null;
        this.headerEl = null;
        this.extBarEl = null;
        this.selectionBarEl = null;
        this.selectionCountEl = null;
        this.selectBtn = null;
        this.selectBtnLabel = null;
        this.scrollerEl = null;
        this.listEl = null;
        this.emptyEl = null;
        this.jumpBtn = null;
        this.closeBtnEl = null;
        this.appendMoreTiles = null;
        this.pureRestoreBtn = null;
        this.portalEl = null;
        this.toastEl = null;
        this.searchInputEl = null;
        this.clearSearchBtn = null;
        this.countBtn = null;
        this.sortBtn = null;
        this.sortBtnLabel = null;
        this.viewBtn = null;
        this.sizeSlider = null;
        this.sizeResetBtn = null;
        this.hoverEl = null;
        this.hoverImg = null;
        this.hoverNameEl = null;

        this.thumbGeneration++;
        this.loadingIndices.clear();
        this.loadQueue = [];
        this.activeThumbBoxes.clear();
        this.resolvedUrls.clear();
        this.retriedBlobIds.clear();
        this.tileEls.clear();
        this.tileRecords.clear();
        this.visibleItems = [];
        this.groups = null;
        this.renderPlan = [];
        this.renderedEntries = 0;
        this.renderedTiles = 0;

        this.restoreIsolation();
        this.container.removeClass('is-grid-open');

        const previous = this.previousFocus;
        this.previousFocus = null;
        if (previous && previous.isConnected) {
            try {
                previous.focus({ preventScroll: true });
            } catch {
                // Ignore focus errors.
            }
        }
        this.onClosed?.();
    }

    private restoreIsolation(): void {
        for (const snap of this.isolationSnapshots) {
            if (snap.hadInert) snap.el.setAttribute('inert', '');
            else snap.el.removeAttribute('inert');
            if (snap.ariaHidden === null) snap.el.removeAttribute('aria-hidden');
            else snap.el.setAttribute('aria-hidden', snap.ariaHidden);
        }
        this.isolationSnapshots = [];
    }

    private syncPreferencesFromOptions(): void {
        const s = this.options?.settings;
        if (!s) return;
        this.prefs = {
            gridTileSize: clampTileSize(s.gridTileSize, false),
            gridMobileTileSize: clampTileSize(s.gridMobileTileSize, true),
            gridFitMode: s.gridFitMode === 'contain' ? 'contain' : 'cover',
            gridShowFilenames: s.gridShowFilenames !== false,
            gridDensity: s.gridDensity === 'compact' ? 'compact' : 'comfortable',
            gridDefaultSort: s.gridDefaultSort ?? 'default',
            gridGroupByDate: Boolean(s.gridGroupByDate),
            gridHoverPreview: Boolean(s.gridHoverPreview)
        };
    }

    /* ---- DOM Construction -------------------------------------------------- */

    private makeButton(
        parent: HTMLElement,
        cls: string,
        icon: string | null,
        label: string,
        handler: (event: MouseEvent) => void,
        text?: string,
        title?: string
    ): HTMLButtonElement {
        const btn = parent.createEl('button', {
            cls,
            attr: { type: 'button', 'aria-label': label, title: title ?? label }
        });
        if (icon) {
            const iconEl = btn.createSpan({ cls: 'heic-grid-btn-icon' });
            try {
                setIcon(iconEl, icon);
            } catch {
                // Ignore icon failures in non-Obsidian environments.
            }
        }
        if (text !== undefined) {
            btn.createSpan({ cls: 'heic-grid-btn-label', text });
        }
        btn.addEventListener('pointerdown', event => event.stopPropagation());
        btn.addEventListener('click', event => {
            event.stopPropagation();
            handler(event);
            if (event.detail > 0) {
                try {
                    btn.blur();
                } catch {
                    // Ignore blur errors.
                }
            }
        });
        return btn;
    }

    private buildHeader(overlay: HTMLElement): void {
        const msg = this.messages;
        const header = overlay.createDiv({ cls: 'heic-grid-header' });
        this.headerEl = header;

        const titleWrap = header.createDiv({ cls: 'heic-grid-title-wrap' });
        titleWrap.createSpan({ cls: 'heic-grid-title', text: msg.gridTitle });
        this.countBtn = titleWrap.createEl('button', {
            cls: 'heic-grid-count-btn',
            attr: { type: 'button', title: msg.gridJumpCurrent, 'aria-label': msg.gridJumpCurrent }
        });
        this.countBtn.addEventListener('click', event => {
            event.stopPropagation();
            this.scrollToCurrent();
        });

        const searchWrap = header.createDiv({ cls: 'heic-grid-search-wrap' });
        const searchIcon = searchWrap.createSpan({ cls: 'heic-grid-search-icon' });
        try {
            setIcon(searchIcon, 'search');
        } catch {
            // Ignore icon failures.
        }
        const input = searchWrap.createEl('input', {
            cls: 'heic-grid-search-input',
            attr: {
                type: 'search',
                placeholder: msg.gridSearchPlaceholder,
                'aria-label': msg.gridSearchPlaceholder,
                autocomplete: 'off',
                spellcheck: 'false'
            }
        });
        this.searchInputEl = input;
        this.clearSearchBtn = searchWrap.createEl('button', {
            cls: 'heic-grid-search-clear is-hidden',
            attr: { type: 'button', title: msg.gridClearSearch, 'aria-label': msg.gridClearSearch }
        });
        try {
            setIcon(this.clearSearchBtn, 'x');
        } catch {
            // Ignore icon failures.
        }
        this.clearSearchBtn.addEventListener('pointerdown', event => event.stopPropagation());
        this.clearSearchBtn.addEventListener('click', event => {
            event.stopPropagation();
            this.clearSearch(true);
        });
        input.addEventListener('input', () => {
            this.updateClearSearchButton();
            if (this.isComposing) return;
            this.scheduleSearch(input.value);
        });
        input.addEventListener('compositionstart', () => {
            this.isComposing = true;
        });
        input.addEventListener('compositionend', () => {
            this.isComposing = false;
            this.updateClearSearchButton();
            this.scheduleSearch(input.value);
        });

        const zoomWrap = header.createDiv({ cls: 'heic-grid-zoom' });
        this.makeButton(zoomWrap, 'heic-grid-tool-btn heic-grid-zoom-btn heic-grid-zoom-out', 'minus', msg.gridZoomOut, () => {
            this.setTileSize(stepTileSize(this.currentTileSize(), -1, this.isMobile), { anchorActive: true, persist: true });
        });
        const slider = zoomWrap.createEl('input', {
            cls: 'heic-grid-size-slider',
            attr: { type: 'range', 'aria-label': msg.settingGridTileSizeName }
        });
        this.sizeSlider = slider;
        slider.addEventListener('input', () => {
            const value = Number(slider.value);
            if (Number.isFinite(value)) {
                this.setTileSize(value, { anchorActive: true, persist: true });
            }
        });
        slider.addEventListener('pointerdown', event => event.stopPropagation());
        this.sizeResetBtn = zoomWrap.createEl('button', {
            cls: 'heic-grid-size-value',
            attr: { type: 'button', title: msg.gridZoomReset(defaultTileSize(this.isMobile)), 'aria-label': msg.gridZoomReset(defaultTileSize(this.isMobile)) }
        });
        this.sizeResetBtn.addEventListener('pointerdown', event => event.stopPropagation());
        this.sizeResetBtn.addEventListener('click', event => {
            event.stopPropagation();
            this.setTileSize(defaultTileSize(this.isMobile), { anchorActive: true, persist: true });
            if (event.detail > 0) this.sizeResetBtn?.blur();
        });
        this.makeButton(zoomWrap, 'heic-grid-tool-btn heic-grid-zoom-btn heic-grid-zoom-in', 'plus', msg.gridZoomIn, () => {
            this.setTileSize(stepTileSize(this.currentTileSize(), 1, this.isMobile), { anchorActive: true, persist: true });
        });

        this.sortBtn = this.makeButton(header, 'heic-grid-tool-btn heic-grid-sort-btn', 'arrow-up-down', msg.gridSortButton, () => {
            if (this.sortBtn) this.openSortMenu(this.sortBtn);
        }, msg.gridSortButton);
        this.sortBtn.setAttribute('aria-haspopup', 'menu');
        this.sortBtn.setAttribute('aria-expanded', 'false');
        this.sortBtnLabel = this.sortBtn.querySelector('.heic-grid-btn-label');

        this.viewBtn = this.makeButton(header, 'heic-grid-tool-btn heic-grid-view-btn', 'sliders-horizontal', msg.gridViewButton, () => {
            if (this.viewBtn) this.openViewMenu(this.viewBtn);
        }, msg.gridViewButton);
        this.viewBtn.setAttribute('aria-haspopup', 'menu');
        this.viewBtn.setAttribute('aria-expanded', 'false');

        this.selectBtn = this.makeButton(header, 'heic-grid-tool-btn heic-grid-select-btn', 'check-square', msg.gridSelectButton, () => {
            this.toggleMultiMode();
        }, msg.gridSelectButton);
        this.selectBtnLabel = this.selectBtn.querySelector('.heic-grid-btn-label');

        this.makeButton(header, 'heic-grid-tool-btn heic-grid-icon-btn heic-grid-help-btn', 'help-circle', msg.gridHelpButton, () => {
            this.openHelpModal();
        });
        this.closeBtnEl = this.makeButton(header, 'heic-grid-tool-btn heic-grid-icon-btn heic-grid-close-btn', 'x', msg.gridClose, () => {
            this.close();
        });
    }

    private buildSelectionBar(overlay: HTMLElement): void {
        const msg = this.messages;
        const bar = overlay.createDiv({ cls: 'heic-grid-selection-bar is-hidden', attr: { role: 'toolbar', 'aria-label': msg.gridSelectionCount(0) } });
        this.selectionBarEl = bar;
        this.selectionCountEl = bar.createSpan({ cls: 'heic-grid-selection-count', text: msg.gridSelectionCount(0) });
        this.makeButton(bar, 'heic-grid-sel-btn', 'check-square', msg.gridSelectAll, () => this.selectAllVisible(), msg.gridSelectAll);
        this.makeButton(bar, 'heic-grid-sel-btn', 'square-dashed', msg.gridInvertSelection, () => this.invertSelection(), msg.gridInvertSelection);
        this.makeButton(bar, 'heic-grid-sel-btn', 'link', msg.gridCopyEmbeds, () => void this.batchCopyEmbeds(), msg.gridCopyEmbeds, msg.gridMenuCopyEmbed);
        this.makeButton(bar, 'heic-grid-sel-btn', 'file-text', msg.gridCopyPaths, () => void this.batchCopyPaths(), msg.gridCopyPaths, msg.gridMenuCopyPath);
        this.makeButton(bar, 'heic-grid-sel-btn', 'folder-input', msg.gridMoveToFolder, () => this.openMoveModal(this.orderedSelected()), msg.gridMoveToFolder);
        this.makeButton(bar, 'heic-grid-sel-btn is-danger', 'trash-2', msg.gridTrashSelected, () => this.openTrashModal(this.orderedSelected()), msg.gridTrashSelected);
        this.makeButton(bar, 'heic-grid-sel-btn is-primary', 'check', msg.gridSelectDone, () => this.setMultiMode(false), msg.gridSelectDone);
    }

    /* ---- Rendering & Lazy Loading ----------------------------------------- */

    private currentTileSize(): number {
        return this.isMobile ? this.prefs.gridMobileTileSize : this.prefs.gridTileSize;
    }

    private currentThumbEdge(box?: HTMLElement): number {
        const cssSize = Math.max(this.currentTileSize(), box?.clientWidth || 0);
        const dpr = typeof activeWindow !== 'undefined' ? (activeWindow.devicePixelRatio || 1) : 1;
        return computeGridThumbEdge(cssSize, dpr);
    }

    /** Drops mounted thumbs and in-flight results when fit mode or size bucket changes. */
    private reloadThumbsForVariantChange(): void {
        if (!this.overlayEl) return;
        this.thumbGeneration++;
        this.loadingIndices.clear();
        this.loadQueue = [];
        // Reassign (not just clear) so late finally blocks from old jobs only touch the old Set.
        this.activeThumbBoxes = new Set();
        this.resolvedUrls.clear();
        this.retriedBlobIds.clear();
        for (const record of this.tileRecords.values()) {
            if (!record.imgBox.isConnected || !this.isBoxNearViewport(record.imgBox)) continue;
            record.imgBox.empty();
            record.imgBox.createSpan({ cls: 'heic-grid-placeholder', text: this.formatPlaceholder(record.item.name) });
            this.enqueueThumb(record.item, record.imgBox, this.openToken);
        }
    }

    private queueSettings(patch: Partial<GalleryGridPreferences>): void {
        Object.assign(this.pendingSettings, patch);
        if (this.settingsTimer !== null) window.clearTimeout(this.settingsTimer);
        this.settingsTimer = window.setTimeout(() => {
            this.settingsTimer = null;
            this.flushSettings();
        }, 300);
    }

    private flushSettings(): void {
        if (this.settingsTimer !== null) {
            window.clearTimeout(this.settingsTimer);
            this.settingsTimer = null;
        }
        const keys = Object.keys(this.pendingSettings);
        if (keys.length === 0) return;
        const patch = this.pendingSettings;
        this.pendingSettings = {};
        try {
            this.options?.onSettingsChange?.(patch);
        } catch {
            // Settings persistence failures must not break the grid.
        }
    }

    private applyPrefsToDom(): void {
        const overlay = this.overlayEl;
        if (!overlay) return;
        const msg = this.messages;
        const size = this.currentTileSize();
        const compact = this.prefs.gridDensity === 'compact';
        overlay.setCssProps({
            '--heic-grid-tile-size': `${size}px`,
            '--heic-grid-gap': compact ? '4px' : '12px'
        });
        overlay.toggleClass('is-mobile', this.isMobile);
        overlay.toggleClass('is-hide-names', !this.prefs.gridShowFilenames);
        overlay.toggleClass('is-grouped', this.groupByDate);
        overlay.toggleClass('is-pure', this.pureMode);
        overlay.toggleClass('is-pure-reveal', this.pureRevealed);
        overlay.toggleClass('is-multi', this.multiSelect);
        overlay.toggleClass('is-fit-contain', this.prefs.gridFitMode === 'contain');
        overlay.toggleClass('is-fit-cover', this.prefs.gridFitMode === 'cover');
        overlay.setAttribute('data-fit', this.prefs.gridFitMode);
        overlay.setAttribute('data-density', this.prefs.gridDensity);
        overlay.setAttribute('data-hover-preview', String(this.prefs.gridHoverPreview));

        if (this.sizeSlider) {
            const sizes = this.isMobile ? MOBILE_TILE_SIZES : DESKTOP_TILE_SIZES;
            this.sizeSlider.min = String(sizes[0]);
            this.sizeSlider.max = String(sizes[sizes.length - 1]);
            this.sizeSlider.step = '4';
            this.sizeSlider.value = String(size);
            this.sizeSlider.setAttribute('aria-label', this.isMobile ? msg.settingGridMobileTileSizeName : msg.settingGridTileSizeName);
        }
        if (this.sizeResetBtn) {
            const label = msg.gridZoomReset(defaultTileSize(this.isMobile));
            this.sizeResetBtn.setText(`${size}px`);
            this.sizeResetBtn.setAttribute('title', label);
            this.sizeResetBtn.setAttribute('aria-label', label);
        }
        if (this.selectBtn) {
            const label = this.multiSelect ? msg.gridSelectDone : msg.gridSelectButton;
            this.selectBtn.setAttribute('aria-label', label);
            this.selectBtn.setAttribute('title', label);
            this.selectBtn.setAttribute('aria-pressed', String(this.multiSelect));
            this.selectBtn.toggleClass('is-active', this.multiSelect);
        }
        if (this.selectBtnLabel) {
            this.selectBtnLabel.setText(this.multiSelect ? msg.gridSelectDone : msg.gridSelectButton);
        }
        this.pureRestoreBtn?.toggleClass('is-hidden', !this.pureMode);
        if (!this.prefs.gridHoverPreview) this.cancelHoverPreview();
    }

    private updatePreference(patch: Partial<GalleryGridPreferences>, rerender = false): void {
        const prevFit = this.prefs.gridFitMode;
        const prevEdge = this.currentThumbEdge();
        Object.assign(this.prefs, patch);
        if ('gridTileSize' in patch) this.prefs.gridTileSize = clampTileSize(this.prefs.gridTileSize, false);
        if ('gridMobileTileSize' in patch) this.prefs.gridMobileTileSize = clampTileSize(this.prefs.gridMobileTileSize, true);
        this.queueSettings(patch);
        if ('gridGroupByDate' in patch) this.groupByDate = this.prefs.gridGroupByDate;
        this.applyPrefsToDom();
        if ('gridFitMode' in patch) {
            this.refreshAllTileRotations();
            if (this.prefs.gridFitMode !== prevFit) this.reloadThumbsForVariantChange();
        } else if (('gridTileSize' in patch || 'gridMobileTileSize' in patch) && this.currentThumbEdge() !== prevEdge) {
            this.reloadThumbsForVariantChange();
        }
        if (rerender) this.applyFilters({ scrollActive: false });
    }

    private currentSortLabel(): string {
        const msg = this.messages;
        switch (this.sortMode) {
            case 'name-asc': return msg.gridSortNameAsc;
            case 'name-desc': return msg.gridSortNameDesc;
            case 'mtime-desc': return msg.gridSortMtimeDesc;
            case 'mtime-asc': return msg.gridSortMtimeAsc;
            case 'size-desc': return msg.gridSortSizeDesc;
            case 'size-asc': return msg.gridSortSizeAsc;
            case 'random': return msg.gridSortRandom;
            default: return msg.gridSortDefault;
        }
    }

    private updateSortLabel(): void {
        const label = this.currentSortLabel();
        this.sortBtnLabel?.setText(label);
        if (this.sortBtn) {
            this.sortBtn.setAttribute('title', `${this.messages.gridSortButton}: ${label}`);
            this.sortBtn.setAttribute('aria-label', `${this.messages.gridSortButton}: ${label}`);
        }
    }

    private updateCountLabel(): void {
        this.countBtn?.setText(this.messages.gridCountLabel(this.visibleItems.length, this.items.length));
    }

    private updateClearSearchButton(): void {
        this.clearSearchBtn?.toggleClass('is-hidden', !(this.searchInputEl?.value.length));
    }

    private scheduleSearch(raw: string): void {
        if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
        this.searchTimer = window.setTimeout(() => {
            this.searchTimer = null;
            this.applySearchValue(raw);
        }, 130);
    }

    private flushSearch(): void {
        if (this.searchTimer !== null) {
            window.clearTimeout(this.searchTimer);
            this.searchTimer = null;
        }
        const value = this.searchInputEl?.value ?? '';
        this.applySearchValue(value);
    }

    private applySearchValue(raw: string): void {
        const next = raw;
        if (next === this.appliedQuery) return;
        this.appliedQuery = next;
        this.userMovedInQuery = false;
        this.applyFilters({ scrollActive: false });
    }

    private clearSearch(keepFocus: boolean): void {
        if (this.searchTimer !== null) {
            window.clearTimeout(this.searchTimer);
            this.searchTimer = null;
        }
        const had = (this.searchInputEl?.value ?? '') !== '' || this.appliedQuery !== '';
        if (this.searchInputEl) this.searchInputEl.value = '';
        this.updateClearSearchButton();
        this.appliedQuery = '';
        this.userMovedInQuery = false;
        if (had) this.applyFilters({ scrollActive: false });
        if (keepFocus) {
            try {
                this.searchInputEl?.focus({ preventScroll: true });
            } catch {
                // Ignore focus errors.
            }
        }
    }

    private clearAllFilters(): void {
        if (this.searchTimer !== null) {
            window.clearTimeout(this.searchTimer);
            this.searchTimer = null;
        }
        if (this.searchInputEl) this.searchInputEl.value = '';
        this.updateClearSearchButton();
        this.appliedQuery = '';
        this.extFilter = null;
        this.userMovedInQuery = false;
        this.applyFilters({ scrollActive: false });
    }

    private localizedGroupLabel(key: string): string {
        const msg = this.messages;
        if (key === 'today') return msg.gridGroupToday;
        if (key === 'yesterday') return msg.gridGroupYesterday;
        if (key === 'week') return msg.gridGroupWeek;
        if (key === 'month') return msg.gridGroupMonth;
        if (key === 'none') return msg.gridGroupNoDate;
        const match = /^(\d{4})-(\d{2})$/.exec(key);
        if (match) {
            const date = new Date(Number(match[1]), Number(match[2]) - 1, 1);
            if (!Number.isNaN(date.getTime())) {
                try {
                    return date.toLocaleDateString(undefined, { year: 'numeric', month: 'long' });
                } catch {
                    return key;
                }
            }
        }
        return key;
    }

    private buildRenderPlan(): void {
        const plan: RenderPlanEntry[] = [];
        if (this.groups && this.groups.length > 0) {
            for (const group of this.groups) {
                if (group.items.length === 0) continue;
                plan.push({ group: { key: group.key, count: group.items.length } });
                for (const src of group.items) {
                    const item = this.itemByOriginal.get(src.originalIndex);
                    if (item) plan.push({ item });
                }
            }
        } else {
            for (const src of this.visibleItems) {
                const item = this.itemByOriginal.get(src.originalIndex);
                if (item) plan.push({ item });
            }
        }
        this.renderPlan = plan;
    }

    private computeFilterProjection(): {
        sortMode: GridSortMode;
        extFilter: string | null;
        exts: GridExtCount[];
        groups: GridDateGroup[] | null;
        visibleItems: GridSourceItem[];
        activeOriginalIndex: number | null;
    } {
        const availableSort = getAvailableSortModes(this.items);
        const sortMode = availableSort.includes(this.sortMode) ? this.sortMode : 'default';
        const exts = collectAvailableExts(this.items);
        const extFilter = this.extFilter && exts.some(entry => entry.ext === this.extFilter)
            ? this.extFilter
            : null;
        const sorted = computeVisibleItems(this.items, {
            query: this.appliedQuery,
            extFilter,
            sortMode,
            shuffleSeed: this.shuffleSeed
        });
        const grouped = this.groupByDate ? groupVisibleItemsByDate(sorted, Date.now()) : null;
        const visibleItems = grouped ? grouped.flatItems : sorted;
        const activeOriginalIndex = resolveActiveAfterFilter(visibleItems, {
            query: this.appliedQuery,
            currentOriginalIndex: this.currentOriginalIndex,
            activeOriginalIndex: this.activeOriginalIndex,
            userMovedInQuery: this.userMovedInQuery
        });
        return {
            sortMode,
            extFilter,
            exts,
            groups: grouped ? grouped.groups : null,
            visibleItems,
            activeOriginalIndex
        };
    }

    private applyFilters(opts?: { scrollActive?: boolean }): void {
        if (!this.overlayEl) return;
        const proj = this.computeFilterProjection();
        this.sortMode = proj.sortMode;
        this.extFilter = proj.extFilter;
        this.groups = proj.groups;
        this.visibleItems = proj.visibleItems;
        // Destructive batch actions only ever act on items currently visible.
        const pruned = pruneHiddenSelection(this.selected, this.visibleItems, this.selectionAnchor);
        this.selected = pruned.selected;
        this.selectionAnchor = pruned.anchor;
        const nextActive = proj.activeOriginalIndex;
        this.activeOriginalIndex = nextActive;
        this.updateCountLabel();
        this.updateSortLabel();
        this.renderExtChips(proj.exts);
        this.buildRenderPlan();
        this.renderTiles();
        if (this.multiSelect) this.updateSelectionUi();
        if (opts?.scrollActive && nextActive !== null) {
            this.scrollActiveIntoView('nearest');
        }
        this.updateJumpButton();
    }

    private renderExtChips(exts?: GridExtCount[]): void {
        const bar = this.extBarEl;
        if (!bar) return;
        const counts = exts ?? collectAvailableExts(this.items);
        bar.empty();
        if (counts.length < 2) {
            bar.addClass('is-hidden');
            return;
        }
        bar.removeClass('is-hidden');
        const msg = this.messages;
        const makeChip = (ext: string | null, label: string, count: number | null, title: string) => {
            const chip = bar.createEl('button', {
                cls: `heic-grid-chip${this.extFilter === ext ? ' is-active' : ''}`,
                attr: { type: 'button', 'aria-pressed': String(this.extFilter === ext), title }
            });
            chip.setAttribute('data-ext', ext ?? 'all');
            chip.createSpan({ cls: 'heic-grid-chip-label', text: label });
            if (count !== null) chip.createSpan({ cls: 'heic-grid-chip-count', text: String(count) });
            chip.addEventListener('click', event => {
                event.stopPropagation();
                const nextExt = ext;
                if (this.extFilter === nextExt) return;
                this.extFilter = nextExt;
                this.userMovedInQuery = false;
                this.applyFilters({ scrollActive: true });
                const selector = nextExt === null ? '[data-ext="all"]' : `[data-ext="${nextExt.replace(/"/g, '\\"')}"]`;
                const target = this.extBarEl?.querySelector(selector) as HTMLElement | null;
                target?.focus({ preventScroll: true });
            });
            return chip;
        };
        makeChip(null, msg.gridFilterAll, this.items.length, msg.gridFilterAll);
        for (const entry of counts) {
            const ext = entry.ext;
            makeChip(ext, ext.toUpperCase(), entry.count, msg.gridFilterExt(ext));
        }
    }

    private renderTiles(): void {
        const scroller = this.scrollerEl;
        if (!scroller) return;
        this.observer?.disconnect();
        this.observer = null;
        this.unloadObserver?.disconnect();
        this.unloadObserver = null;
        this.sentinelObserver?.disconnect();
        this.sentinelObserver = null;
        if (this.initialFillRaf !== null) {
            activeWindow.cancelAnimationFrame(this.initialFillRaf);
            this.initialFillRaf = null;
        }
        this.appendMoreTiles = null;
        // Invalidate in-flight thumbnail loads from the previous layout so their
        // results cannot be cached/mounted onto reassigned originalIndex tiles.
        this.thumbGeneration++;
        this.loadingIndices.clear();
        this.loadQueue = [];
        this.activeThumbBoxes.clear();
        this.tileEls.clear();
        this.tileRecords.clear();
        scroller.empty();
        this.listEl = null;
        this.emptyEl = null;
        this.renderedEntries = 0;
        this.renderedTiles = 0;

        const list = scroller.createDiv({ cls: 'heic-grid-tiles', attr: { role: 'grid', 'aria-label': this.messages.gridTitle } });
        this.listEl = list;
        const msg = this.messages;
        const totalTiles = Math.max(0, this.visibleItems.length);

        if (totalTiles === 0 || this.renderPlan.length === 0) {
            const empty = scroller.createDiv({ cls: 'heic-grid-empty' });
            this.emptyEl = empty;
            empty.createDiv({ cls: 'heic-grid-empty-text', text: msg.gridEmptyResult });
            const hasFilters = this.appliedQuery.trim().length > 0 || this.extFilter !== null;
            if (hasFilters) {
                this.makeButton(empty, 'heic-grid-empty-clear', 'x', msg.gridClearFilters, () => this.clearAllFilters(), msg.gridClearFilters);
            }
            return;
        }

        const sentinel = scroller.createDiv({ cls: 'heic-grid-sentinel' });
        const token = this.openToken;
        const pendingTiles = new Map<Element, { item: GalleryGridItem; imgBox: HTMLElement }>();
        const tileDataByEl = new Map<Element, TileRecord>();
        const unloadedTiles = new WeakSet<Element>();

        if (typeof IntersectionObserver !== 'undefined') {
            this.observer = new IntersectionObserver(entries => {
                if (token !== this.openToken || this.listEl !== list) return;
                for (const ioEntry of entries) {
                    if (!ioEntry.isIntersecting) continue;
                    const data = pendingTiles.get(ioEntry.target);
                    if (!data) continue;
                    pendingTiles.delete(ioEntry.target);
                    this.observer?.unobserve(ioEntry.target);
                    if (!data.imgBox.querySelector('img')) {
                        this.enqueueThumb(data.item, data.imgBox, token);
                    }
                }
            }, { root: scroller, rootMargin: '220px 0px' });

            this.unloadObserver = new IntersectionObserver(entries => {
                if (token !== this.openToken || this.listEl !== list) return;
                const farBoxes = new Set<HTMLElement>();
                for (const entry of entries) {
                    const data = tileDataByEl.get(entry.target);
                    if (!data) continue;
                    if (entry.isIntersecting) {
                        if (unloadedTiles.has(entry.target) && !data.imgBox.querySelector('img')) {
                            const known = this.resolvedUrls.get(data.item.id);
                            if (known) {
                                this.mountImage(data.imgBox, known, data.item);
                                this.applyTileRotation(data.tile, data.item.originalIndex);
                            } else {
                                pendingTiles.delete(entry.target);
                                this.enqueueThumb(data.item, data.imgBox, token);
                            }
                        }
                    } else {
                        if (!pendingTiles.has(entry.target)) unloadedTiles.add(entry.target);
                        farBoxes.add(data.imgBox);
                        data.imgBox.querySelectorAll('img').forEach(img => {
                            img.removeAttribute('src');
                            img.remove();
                        });
                        if (!data.imgBox.firstElementChild) {
                            data.imgBox.createSpan({ cls: 'heic-grid-placeholder', text: this.formatPlaceholder(data.item.name) });
                        }
                    }
                }
                if (farBoxes.size > 0) {
                    this.loadQueue = this.loadQueue.filter(job => !farBoxes.has(job.imgBox));
                }
            }, { root: scroller, rootMargin: '1200px 0px' });
        }

        const appendUpTo = (targetCount: number) => {
            if (token !== this.openToken || this.listEl !== list) return;
            const target = Math.min(totalTiles, Math.max(0, targetCount));
            if (this.renderedTiles >= target) return;
            const fragment = activeDocument.createDocumentFragment();
            const appendedTiles: Array<{ record: TileRecord; isFirstBatch: boolean }> = [];
            while (this.renderedEntries < this.renderPlan.length && this.renderedTiles < target) {
                const entry = this.renderPlan[this.renderedEntries++];
                if (entry.group) {
                    const header = activeDocument.createElement('div');
                    header.addClass('heic-grid-group-header');
                    header.setAttribute('role', 'presentation');
                    const label = this.localizedGroupLabel(entry.group.key);
                    header.createSpan({ cls: 'heic-grid-group-title', text: this.messages.gridGroupLabel(label, entry.group.count) });
                    fragment.appendChild(header);
                    continue;
                }
                if (!entry.item) continue;
                const record = this.createTileElement(entry.item);
                const ordinal = this.renderedTiles;
                this.tileEls.set(entry.item.originalIndex, record.tile);
                this.tileRecords.set(entry.item.originalIndex, record);
                tileDataByEl.set(record.tile, record);
                fragment.appendChild(record.tile);
                appendedTiles.push({ record, isFirstBatch: ordinal < 24 });
                this.renderedTiles++;
            }
            list.appendChild(fragment);

            for (const entry of appendedTiles) {
                const record = entry.record;
                const tile = record.tile;
                const imgBox = record.imgBox;
                const item = record.item;
                if (!tile.isConnected) continue;
                const known = this.resolvedUrls.get(item.id);
                if (known) {
                    this.mountImage(imgBox, known, item);
                    this.applyTileRotation(tile, item.originalIndex);
                    this.unloadObserver?.observe(tile);
                    unloadedTiles.delete(tile);
                } else {
                    if (this.observer) {
                        pendingTiles.set(tile, { item, imgBox });
                        this.observer.observe(tile);
                    } else if (entry.isFirstBatch) {
                        this.enqueueThumb(item, imgBox, token);
                    }
                    this.unloadObserver?.observe(tile);
                }
            }
            this.updateRovingTabindex();
            if (this.renderedTiles >= totalTiles) {
                this.sentinelObserver?.disconnect();
                this.sentinelObserver = null;
                sentinel.remove();
                this.appendMoreTiles = null;
            } else {
                this.appendMoreTiles = () => appendUpTo(this.renderedTiles + GalleryGridOverlay.PAGE_SIZE);
            }
        };

        const activeOrig = this.activeOriginalIndex;
        const activePos = activeOrig === null
            ? -1
            : this.visibleItems.findIndex(item => item.originalIndex === activeOrig);
        const initialLimit = computeInitialRenderCount(totalTiles, GalleryGridOverlay.PAGE_SIZE);
        appendUpTo(initialLimit);

        if (this.renderedTiles < totalTiles) {
            if (typeof IntersectionObserver !== 'undefined') {
                this.sentinelObserver = new IntersectionObserver(entries => {
                    if (token !== this.openToken || this.listEl !== list) return;
                    if (entries.some(entry => entry.isIntersecting)) {
                        this.appendMoreTiles?.();
                    }
                }, { root: scroller, rootMargin: '400px 0px' });
                this.sentinelObserver.observe(sentinel);
            } else {
                appendUpTo(totalTiles);
            }
        }

        // If the initial active item sits far down, fill chunks across animation
        // frames instead of building the whole prefix synchronously on first paint.
        if (activePos >= this.renderedTiles) {
            const stepFill = () => {
                this.initialFillRaf = null;
                if (token !== this.openToken || this.listEl !== list || this.overlayEl === null) return;
                const next = nextInitialFillCount(this.renderedTiles, totalTiles, activePos, GalleryGridOverlay.PAGE_SIZE);
                if (next <= this.renderedTiles) {
                    this.scrollTileIntoView(activeOrig!, 'center');
                    this.updateJumpButton();
                    return;
                }
                appendUpTo(next);
                this.initialFillRaf = activeWindow.requestAnimationFrame(stepFill);
            };
            this.initialFillRaf = activeWindow.requestAnimationFrame(stepFill);
        }
    }

    private maybeAppendAfterResize(): void {
        const scroller = this.scrollerEl;
        const list = this.listEl;
        if (!scroller || !list || !this.appendMoreTiles) return;
        const scRect = scroller.getBoundingClientRect();
        const listRect = list.getBoundingClientRect();
        if (listRect.bottom <= scRect.bottom + scRect.height) {
            this.appendMoreTiles();
        }
    }

    private createTileElement(item: GalleryGridItem): TileRecord {
        const index = item.originalIndex;
        const msg = this.messages;
        const tile = activeDocument.createElement('div');
        tile.addClass('heic-grid-tile');
        tile.setAttribute('role', 'gridcell');
        tile.setAttribute('data-orig-index', String(index));
        tile.setAttribute('data-active', String(index === this.activeOriginalIndex));
        tile.setAttribute('data-current', String(index === this.currentOriginalIndex));
        tile.setAttribute('data-selected', String(this.selected.has(index)));
        tile.setAttribute('aria-selected', String(this.selected.has(index)));
        if (index === this.currentOriginalIndex) tile.addClass('is-current');
        if (index === this.activeOriginalIndex) tile.addClass('is-active');
        if (this.selected.has(index)) tile.addClass('is-selected');

        const main = activeDocument.createElement('button');
        main.type = 'button';
        main.addClass('heic-grid-tile-main');
        main.setAttribute('aria-label', msg.gridTileOpen(item.name));
        main.setAttribute('title', item.name);
        main.setAttribute('tabindex', index === this.activeOriginalIndex ? '0' : '-1');
        main.draggable = false;

        const thumbBox = activeDocument.createElement('span');
        thumbBox.addClass('heic-grid-thumb-box');
        const frame = activeDocument.createElement('span');
        frame.addClass('heic-grid-thumb-frame');
        frame.createSpan({ cls: 'heic-grid-placeholder', text: this.formatPlaceholder(item.name) });
        thumbBox.appendChild(frame);
        const badge = activeDocument.createElement('span');
        badge.addClass('heic-grid-badge-current');
        badge.setText(msg.gridBadgeCurrent);
        thumbBox.appendChild(badge);
        main.appendChild(thumbBox);

        const caption = activeDocument.createElement('span');
        caption.addClass('heic-grid-caption');
        caption.setText(item.name);
        caption.setAttribute('title', item.name);
        main.appendChild(caption);

        main.addEventListener('click', event => {
            event.stopPropagation();
            if (Date.now() < this.suppressClickUntil) return;
            this.setActive(index, { scroll: false, focus: false });
            if (this.multiSelect) {
                this.toggleSelection(index, { shiftKey: event.shiftKey, ctrlKey: event.ctrlKey || event.metaKey });
            } else {
                this.activateItem(index);
            }
        });
        main.addEventListener('dblclick', event => {
            event.preventDefault();
            event.stopPropagation();
            if (Date.now() < this.suppressClickUntil) return;
            if (this.multiSelect) this.activateItem(index);
        });
        main.addEventListener('pointerenter', event => {
            if (event.pointerType === 'mouse') this.scheduleHoverPreview(index, tile);
        });
        main.addEventListener('pointerleave', event => {
            if (event.pointerType === 'mouse') this.cancelHoverPreview();
        });

        const check = activeDocument.createElement('button');
        check.type = 'button';
        check.addClass('heic-grid-tile-check');
        check.setAttribute('role', 'checkbox');
        check.setAttribute('aria-checked', String(this.selected.has(index)));
        check.setAttribute('aria-label', this.selected.has(index) ? msg.gridTileDeselect(item.name) : msg.gridTileSelect(item.name));
        check.setAttribute('tabindex', index === this.activeOriginalIndex ? '0' : '-1');
        const checkIcon = activeDocument.createElement('span');
        checkIcon.addClass('heic-grid-check-icon');
        try {
            setIcon(checkIcon, 'check');
        } catch {
            // Ignore icon failures.
        }
        check.appendChild(checkIcon);
        check.addEventListener('pointerdown', event => event.stopPropagation());
        check.addEventListener('click', event => {
            event.stopPropagation();
            if (Date.now() < this.suppressClickUntil) return;
            this.setActive(index, { scroll: false, focus: false });
            if (!this.multiSelect) this.setMultiMode(true);
            this.toggleSelection(index, { shiftKey: event.shiftKey, ctrlKey: event.ctrlKey || event.metaKey });
        });

        tile.appendChild(main);
        tile.appendChild(check);

        const actions = this.actions;
        if (actions) {
            const bar = activeDocument.createElement('div');
            bar.addClass('heic-grid-tile-actions');
            bar.setAttribute('role', 'toolbar');
            bar.setAttribute('aria-label', msg.gridTileActions);
            const makeAct = (cls: string, icon: string, label: string, handler: () => void): HTMLButtonElement => {
                const btn = activeDocument.createElement('button');
                btn.type = 'button';
                btn.addClass('heic-grid-act');
                btn.addClass(cls);
                btn.setAttribute('aria-label', label);
                btn.setAttribute('title', label);
                btn.setAttribute('tabindex', index === this.activeOriginalIndex ? '0' : '-1');
                const iconEl = activeDocument.createElement('span');
                try {
                    setIcon(iconEl, icon);
                } catch {
                    // Ignore icon failures.
                }
                btn.appendChild(iconEl);
                btn.addEventListener('pointerdown', event => event.stopPropagation());
                btn.addEventListener('click', event => {
                    event.stopPropagation();
                    if (Date.now() < this.suppressClickUntil) return;
                    handler();
                });
                return btn;
            };
            bar.appendChild(makeAct('heic-grid-act-peek', 'eye', msg.gridActPeek, () => {
                this.openPeek(index, bar.querySelector<HTMLElement>('.heic-grid-act-peek'));
            }));
            if (item.canCopyEmbed) {
                bar.appendChild(makeAct('heic-grid-act-embed', 'link', msg.gridActCopyEmbed, () => {
                    void this.runActionResult(actions.onCopyEmbed(index), msg.copyFailed);
                }));
            }
            if (item.canReveal) {
                bar.appendChild(makeAct('heic-grid-act-reveal', 'folder-open', msg.gridActReveal, () => {
                    actions.onRevealInExplorer(index);
                }));
            }
            bar.appendChild(makeAct('heic-grid-act-more', 'ellipsis', msg.gridActMore, () => {
                const moreBtn = tile.querySelector<HTMLElement>('.heic-grid-act-more');
                this.setActive(index, { scroll: false, focus: false });
                this.openTileMenu(index, { anchor: moreBtn ?? tile });
            }));
            tile.appendChild(bar);
        }

        const clearLong = () => this.clearLongPress();
        tile.addEventListener('pointerdown', event => {
            if (event.pointerType === 'mouse') return;
            const target = event.target as HTMLElement | null;
            if (target?.closest('.heic-grid-tile-actions, .heic-grid-tile-check')) return;
            this.clearLongPress();
            this.longPressStart = { x: event.clientX, y: event.clientY };
            const x = event.clientX;
            const y = event.clientY;
            this.longPressTimer = window.setTimeout(() => {
                this.longPressTimer = null;
                this.longPressStart = null;
                this.suppressClickUntil = Date.now() + 350;
                this.setActive(index, { scroll: false, focus: false });
                this.openTileMenu(index, { x, y, anchor: tile });
            }, 500);
        });
        tile.addEventListener('pointermove', event => {
            if (!this.longPressStart) return;
            if (Math.hypot(event.clientX - this.longPressStart.x, event.clientY - this.longPressStart.y) > 10) {
                this.clearLongPress();
            }
        });
        tile.addEventListener('pointerup', clearLong);
        tile.addEventListener('pointercancel', clearLong);
        tile.addEventListener('pointerleave', clearLong);
        tile.addEventListener('contextmenu', event => {
            event.preventDefault();
            event.stopPropagation();
            if (Date.now() < this.suppressClickUntil) return;
            this.setActive(index, { scroll: false, focus: false });
            this.openTileMenu(index, { x: event.clientX, y: event.clientY, anchor: tile });
        });
        tile.addEventListener('dblclick', event => event.preventDefault());

        return { item, imgBox: frame, tile };
    }

    private enqueueThumb(item: GalleryGridItem, imgBox: HTMLElement, token: number): void {
        if (!imgBox.isConnected || imgBox.querySelector('img')) return;
        const cached = this.resolvedUrls.get(item.id);
        if (cached) {
            this.mountImage(imgBox, cached, item);
            return;
        }
        if (this.loadingIndices.has(item.originalIndex) || this.activeThumbBoxes.has(imgBox) || this.loadQueue.some(job => job.imgBox === imgBox)) return;
        this.loadQueue.push({ item, imgBox, token });
        this.pumpThumbs();
    }

    private pumpThumbs(): void {
        while (this.activeLoads < GalleryGridOverlay.THUMB_CONCURRENCY && this.loadQueue.length > 0) {
            const job = this.loadQueue.shift();
            if (!job) return;
            if (job.token !== this.openToken || !job.imgBox.isConnected || job.imgBox.querySelector('img')) continue;
            const cached = this.resolvedUrls.get(job.item.id);
            if (cached) {
                this.mountImage(job.imgBox, cached, job.item);
                continue;
            }
            if (this.loadingIndices.has(job.item.originalIndex)) continue;
            const origIndex = job.item.originalIndex;
            const loadId = ++this.thumbLoadSeq;
            const jobGen = this.thumbGeneration;
            this.loadingIndices.set(origIndex, loadId);
            this.activeThumbBoxes.add(job.imgBox);
            const activeBoxSet = this.activeThumbBoxes;
            this.activeLoads++;
            void job.item.resolveThumb(this.prefs.gridFitMode, this.currentThumbEdge(job.imgBox))
                .then(url => {
                    // Only release our own lock token; never a newer task's lock.
                    if (this.loadingIndices.get(origIndex) === loadId) {
                        this.loadingIndices.delete(origIndex);
                    }
                    if (!url) return;
                    // Drop results from a previous structural generation (items may have
                    // been removed and originalIndex reassigned to a different image).
                    if (job.token !== this.openToken || jobGen !== this.thumbGeneration) return;
                    // In-place rename keeps generation unchanged and originalIndex stable,
                    // so liveItem is the same physical file with its current id.
                    const liveItem = this.itemByOriginal.get(origIndex);
                    if (!liveItem) return;
                    this.resolvedUrls.set(liveItem.id, url);
                    this.mountCachedForItem(liveItem.id, url);
                })
                .catch(() => {
                    if (this.loadingIndices.get(origIndex) === loadId) {
                        this.loadingIndices.delete(origIndex);
                    }
                })
                .finally(() => {
                    activeBoxSet.delete(job.imgBox);
                    this.activeLoads--;
                    this.pumpThumbs();
                });
        }
    }

    private mountCachedForItem(itemId: string, url: string): void {
        for (const record of this.tileRecords.values()) {
            if (record.item.id !== itemId) continue;
            if (!record.imgBox.isConnected || record.imgBox.querySelector('img')) continue;
            if (this.unloadObserver && !this.isBoxNearViewport(record.imgBox)) continue;
            this.mountImage(record.imgBox, url, record.item);
            this.applyTileRotation(record.tile, record.item.originalIndex);
        }
    }

    private mountImage(imgBox: HTMLElement, src: string, item: GalleryGridItem): void {
        imgBox.empty();
        const img = imgBox.createEl('img', {
            cls: 'heic-grid-thumb-img',
            attr: { src, alt: item.name, loading: 'lazy', decoding: 'async' }
        });
        img.draggable = false;
        if (src.startsWith('blob:')) {
            img.addEventListener('error', () => {
                img.removeAttribute('src');
                img.remove();
                if (this.resolvedUrls.get(item.id) === src) {
                    this.resolvedUrls.delete(item.id);
                }
                if (imgBox.isConnected && !imgBox.firstElementChild) {
                    imgBox.createSpan({ cls: 'heic-grid-placeholder', text: this.formatPlaceholder(item.name) });
                }
                if (imgBox.isConnected && !this.retriedBlobIds.has(item.id)) {
                    this.retriedBlobIds.add(item.id);
                    this.enqueueThumb(item, imgBox, this.openToken);
                }
            }, { once: true });
        }
    }

    private formatPlaceholder(name: string): string {
        const ext = extractExt(name);
        return (ext || 'IMG').toUpperCase().slice(0, 4);
    }

    private isBoxNearViewport(box: HTMLElement): boolean {
        const root = this.scrollerEl;
        if (!root) return true;
        const r = box.getBoundingClientRect();
        const rr = root.getBoundingClientRect();
        return r.bottom >= rr.top - 1200 && r.top <= rr.bottom + 1200;
    }

    /* ---- Rotation, Active Item & Zoom ------------------------------------- */

    private applyTileRotation(tile: HTMLElement, origIndex: number): void {
        const img = tile.querySelector<HTMLImageElement>('img.heic-grid-thumb-img');
        if (!img) return;
        const deg = this.rotations.get(origIndex) ?? 0;
        if (!deg) {
            img.style.removeProperty('transform');
            return;
        }
        const norm = ((deg % 360) + 360) % 360;
        const odd = norm === 90 || norm === 270;
        const scale = this.prefs.gridFitMode === 'cover' && odd ? ' scale(1.4142)' : '';
        img.style.transform = `rotate(${deg}deg)${scale}`;
    }

    private refreshAllTileRotations(): void {
        for (const [orig, tile] of this.tileEls) {
            this.applyTileRotation(tile, orig);
        }
    }

    private performRotate(origIndex: number, delta: number): void {
        const actions = this.actions;
        if (!actions) return;
        const angle = actions.onRotate(origIndex, delta);
        this.rotations.set(origIndex, angle);
        const tile = this.tileEls.get(origIndex);
        if (tile) this.applyTileRotation(tile, origIndex);
    }

    private updateRovingTabindex(): void {
        for (const [orig, tile] of this.tileEls) {
            const active = orig === this.activeOriginalIndex;
            tile.querySelectorAll('button').forEach(btn => {
                btn.setAttribute('tabindex', active ? '0' : '-1');
            });
        }
    }

    private setActive(origIndex: number | null, opts?: { scroll?: 'nearest' | 'center' | false; focus?: boolean }): void {
        const prev = this.activeOriginalIndex;
        if (prev !== origIndex) {
            if (prev !== null) {
                const prevEl = this.tileEls.get(prev);
                if (prevEl) {
                    prevEl.removeClass('is-active');
                    prevEl.setAttribute('data-active', 'false');
                }
            }
            this.activeOriginalIndex = origIndex;
            if (origIndex !== null) {
                const el = this.tileEls.get(origIndex);
                if (el) {
                    el.addClass('is-active');
                    el.setAttribute('data-active', 'true');
                }
            }
            this.updateRovingTabindex();
        }
        if (opts?.scroll && origIndex !== null) {
            this.scrollTileIntoView(origIndex, opts.scroll);
        }
        if (opts?.focus) this.focusActiveTile();
    }

    private focusActiveTile(): void {
        if (this.activeOriginalIndex !== null) {
            const tile = this.tileEls.get(this.activeOriginalIndex);
            const main = tile?.querySelector('.heic-grid-tile-main') as HTMLElement | null;
            if (main) {
                try {
                    main.focus({ preventScroll: true });
                } catch {
                    // Ignore focus errors.
                }
                return;
            }
        }
        if (this.pureMode) {
            this.pureRestoreBtn?.focus({ preventScroll: true });
            return;
        }
        const fallback = this.closeBtnEl ?? this.overlayEl;
        try {
            fallback?.focus({ preventScroll: true });
        } catch {
            // Ignore focus errors.
        }
    }

    private scrollTileIntoView(origIndex: number, block: 'nearest' | 'center'): void {
        const tile = this.tileEls.get(origIndex);
        if (!tile || typeof tile.scrollIntoView !== 'function') return;
        try {
            tile.scrollIntoView({ block, inline: 'nearest' });
        } catch {
            try {
                tile.scrollIntoView();
            } catch {
                // Ignore unsupported scrollIntoView.
            }
        }
    }

    private scrollActiveIntoView(block: 'nearest' | 'center'): void {
        if (this.activeOriginalIndex === null) return;
        this.scrollTileIntoView(this.activeOriginalIndex, block);
    }

    private ensureRenderedFor(origIndex: number): void {
        if (this.tileEls.has(origIndex)) return;
        const pos = this.visibleItems.findIndex(item => item.originalIndex === origIndex);
        if (pos >= 0 && pos + 1 > this.renderedTiles) {
            this.appendTilesThrough(pos + 1);
        }
    }

    private appendTilesThrough(tileCount: number): void {
        // appendMoreTiles only adds one page per call; call repeatedly until the target is rendered.
        let guard = 0;
        while (this.renderedTiles < tileCount && this.appendMoreTiles && guard < 1000) {
            const before = this.renderedTiles;
            this.appendMoreTiles();
            if (this.renderedTiles === before) break;
            guard++;
        }
    }

    private appendAllVisible(): void {
        this.appendTilesThrough(this.visibleItems.length);
    }

    private navigateTo(origIndex: number, opts?: { scroll?: 'nearest' | 'center'; focus?: boolean }): void {
        this.ensureRenderedFor(origIndex);
        this.setActive(origIndex, { scroll: opts?.scroll ?? 'nearest', focus: opts?.focus ?? true });
        if (this.appliedQuery.trim().length > 0) this.userMovedInQuery = true;
        this.updateJumpButton();
    }

    private clientPointAnchor(x: number, y: number): HTMLElement | null {
        try {
            const el = activeDocument.elementFromPoint(x, y) as HTMLElement | null;
            return (el?.closest('.heic-grid-tile') as HTMLElement | null) ?? null;
        } catch {
            return null;
        }
    }

    private setTileSize(value: number, opts?: { anchorEl?: HTMLElement | null; anchorActive?: boolean; persist?: boolean }): void {
        const next = clampTileSize(Math.round(value), this.isMobile);
        const current = this.currentTileSize();
        if (next === current) {
            this.applyPrefsToDom();
            return;
        }
        const prevEdge = this.currentThumbEdge();
        const anchorByState = opts?.anchorActive && this.activeOriginalIndex !== null
            ? this.tileEls.get(this.activeOriginalIndex) ?? null
            : null;
        const anchorTile = opts?.anchorEl && opts.anchorEl.isConnected ? opts.anchorEl : anchorByState;
        const scroller = this.scrollerEl;
        const prevScroll = scroller?.scrollTop ?? 0;
        const prevTop = anchorTile ? anchorTile.getBoundingClientRect().top : null;

        if (this.isMobile) this.prefs.gridMobileTileSize = next;
        else this.prefs.gridTileSize = next;
        this.applyPrefsToDom();

        if (anchorTile && prevTop !== null && scroller && anchorTile.isConnected) {
            const nextTop = anchorTile.getBoundingClientRect().top;
            const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            scroller.scrollTop = computeZoomScrollTop(prevScroll, prevTop, nextTop, maxScroll);
        }
        if (opts?.persist !== false) {
            this.queueSettings(this.isMobile ? { gridMobileTileSize: next } : { gridTileSize: next });
        }
        this.maybeAppendAfterResize();
        this.updateJumpButton();
        if (this.currentThumbEdge() !== prevEdge) this.reloadThumbsForVariantChange();
    }

    private handleScrollerWheel(event: WheelEvent): void {
        if (this.peekState || this.modalState) return;
        this.cancelHoverPreview();
        if (!(event.ctrlKey || event.metaKey)) return;
        if (this.activeMenu) this.closeMenu(false);
        event.preventDefault();
        const current = this.currentTileSize();
        const next = computeWheelZoomSize(current, event.deltaY, this.isMobile);
        if (next === current) return;
        const anchor = this.clientPointAnchor(event.clientX, event.clientY);
        this.setTileSize(next, { anchorEl: anchor, persist: true });
    }

    private handleTouchStart(event: TouchEvent): void {
        if (this.peekState || this.modalState) return;
        if (event.touches.length === 2) {
            const [a, b] = [event.touches[0], event.touches[1]];
            const d0 = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
            if (d0 <= 0) return;
            const midX = (a.clientX + b.clientX) / 2;
            const midY = (a.clientY + b.clientY) / 2;
            this.cancelHoverPreview();
            this.pinch = {
                d0,
                size0: this.currentTileSize(),
                anchor: this.clientPointAnchor(midX, midY)
            };
        }
    }

    private handleTouchMove(event: TouchEvent): void {
        if (!this.pinch || event.touches.length !== 2) return;
        const [a, b] = [event.touches[0], event.touches[1]];
        const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        if (dist <= 0) return;
        event.preventDefault();
        const next = clampTileSize(Math.round(this.pinch.size0 * (dist / this.pinch.d0)), this.isMobile);
        if (next !== this.currentTileSize()) {
            this.setTileSize(next, { anchorEl: this.pinch.anchor, persist: true });
        }
    }

    private handleTouchEnd(event: TouchEvent): void {
        if (event.touches.length < 2) this.pinch = null;
    }

    /* ---- Ext Chips, Selection UI & Jump Current ---------------------------- */

    private orderedSelected(): number[] {
        return Array.from(this.selected).sort((a, b) => a - b);
    }

    private updateSelectionUi(): void {
        const count = this.selected.size;
        this.selectionCountEl?.setText(this.messages.gridSelectionCount(count));
        this.selectionBarEl?.setAttribute('aria-label', this.messages.gridSelectionCount(count));
        this.selectionBarEl?.toggleClass('is-hidden', !this.multiSelect);
        this.overlayEl?.toggleClass('is-multi', this.multiSelect);
        this.applyPrefsToDom();
    }

    private updateTileSelectionState(origIndex: number): void {
        const tile = this.tileEls.get(origIndex);
        const item = this.itemByOriginal.get(origIndex);
        if (!tile || !item) return;
        const selected = this.selected.has(origIndex);
        tile.toggleClass('is-selected', selected);
        tile.setAttribute('data-selected', String(selected));
        tile.setAttribute('aria-selected', String(selected));
        const check = tile.querySelector('.heic-grid-tile-check');
        check?.setAttribute('aria-checked', String(selected));
        check?.setAttribute('aria-label', selected ? this.messages.gridTileDeselect(item.name) : this.messages.gridTileSelect(item.name));
    }

    private updateAllTileSelectionStates(): void {
        for (const orig of this.tileEls.keys()) this.updateTileSelectionState(orig);
    }

    private setMultiMode(flag: boolean): void {
        if (this.multiSelect === flag) {
            this.updateSelectionUi();
            return;
        }
        this.multiSelect = flag;
        if (!flag) {
            this.selected.clear();
            this.selectionAnchor = null;
        }
        this.updateAllTileSelectionStates();
        this.updateSelectionUi();
        if (flag) this.focusActiveTile();
    }

    private toggleMultiMode(): void {
        const entering = !this.multiSelect;
        this.setMultiMode(entering);
        if (entering && this.activeOriginalIndex !== null) {
            this.selected.add(this.activeOriginalIndex);
            this.selectionAnchor = this.activeOriginalIndex;
            this.updateTileSelectionState(this.activeOriginalIndex);
            this.updateSelectionUi();
        }
    }

    private toggleSelection(origIndex: number, opts?: { shiftKey?: boolean; ctrlKey?: boolean }): void {
        if (!this.multiSelect) this.setMultiMode(true);
        const shift = Boolean(opts?.shiftKey);
        const ctrl = Boolean(opts?.ctrlKey);
        if (shift && this.selectionAnchor !== null) {
            const range = computeRangeSelection(this.visibleItems, this.selectionAnchor, origIndex);
            if (ctrl) {
                for (const idx of range) this.selected.add(idx);
            } else {
                this.selected = new Set(range);
            }
            this.updateAllTileSelectionStates();
        } else {
            if (this.selected.has(origIndex)) this.selected.delete(origIndex);
            else this.selected.add(origIndex);
            this.updateTileSelectionState(origIndex);
            this.selectionAnchor = origIndex;
        }
        this.updateSelectionUi();
    }

    private selectAllVisible(): void {
        if (!this.multiSelect) this.setMultiMode(true);
        for (const item of this.visibleItems) this.selected.add(item.originalIndex);
        this.updateAllTileSelectionStates();
        this.updateSelectionUi();
    }

    private invertSelection(): void {
        if (!this.multiSelect) this.setMultiMode(true);
        for (const item of this.visibleItems) {
            const idx = item.originalIndex;
            if (this.selected.has(idx)) this.selected.delete(idx);
            else this.selected.add(idx);
        }
        this.updateAllTileSelectionStates();
        this.updateSelectionUi();
    }

    private async batchCopyEmbeds(): Promise<void> {
        const actions = this.actions;
        if (!actions) return;
        const indices = this.orderedSelected();
        if (indices.length === 0) return;
        await this.runActionResult(actions.onCopyBatchEmbeds(indices), this.messages.copyTextFailed);
    }

    private async batchCopyPaths(): Promise<void> {
        const actions = this.actions;
        if (!actions) return;
        const indices = this.orderedSelected();
        if (indices.length === 0) return;
        await this.runActionResult(actions.onCopyBatchPaths(indices), this.messages.copyTextFailed);
    }

    private async runActionResult(promise: Promise<GridActionResult> | undefined, fallback: string): Promise<void> {
        if (!promise) return;
        try {
            const res = await promise;
            if (!this.overlayEl) return;
            if (res.message) this.showToast(res.message);
            else if (!res.ok) this.showToast(fallback);
        } catch {
            if (this.overlayEl) this.showToast(fallback);
        }
    }

    /* ---- Refresh Contract -------------------------------------------------- */

    refreshItems(newItems: GalleryGridItem[], newCurrentIndex: number, mutation: GridRefreshMutation): void {
        if (!this.overlayEl) return;
        const inPlace = mutation.type === 'rename' || (mutation.type === 'move' && !mutation.keptOriginalIndices);
        if (inPlace) {
            const oldItems = this.items;
            for (let i = 0; i < Math.min(oldItems.length, newItems.length); i++) {
                const oldItem = oldItems[i];
                const newItem = newItems[i];
                if (oldItem.id !== newItem.id) {
                    const cached = this.resolvedUrls.get(oldItem.id);
                    if (cached) {
                        this.resolvedUrls.delete(oldItem.id);
                        this.resolvedUrls.set(newItem.id, cached);
                    }
                    if (this.retriedBlobIds.has(oldItem.id)) {
                        this.retriedBlobIds.delete(oldItem.id);
                        this.retriedBlobIds.add(newItem.id);
                    }
                }
            }
            this.items = newItems;
            this.itemByOriginal = new Map(newItems.map(item => [item.originalIndex, item]));
            this.currentOriginalIndex = newCurrentIndex;

            // Rename/move can change filter matches, sort order, or date groups.
            const proj = this.computeFilterProjection();
            const structureUnchanged =
                sameOriginalOrder(this.visibleItems, proj.visibleItems)
                && sameGroupKeys(this.groups, proj.groups)
                && proj.activeOriginalIndex === this.activeOriginalIndex;

            if (!structureUnchanged) {
                const prevActive = this.activeOriginalIndex;
                const scroller = this.scrollerEl;
                const prevScrollTop = scroller?.scrollTop ?? 0;
                this.applyFilters({ scrollActive: false });
                if (prevActive !== null && proj.visibleItems.some(item => item.originalIndex === prevActive)) {
                    this.setActive(prevActive, { scroll: false });
                }
                if (scroller) {
                    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
                    scroller.scrollTop = Math.max(0, Math.min(prevScrollTop, maxScroll || prevScrollTop));
                }
                this.updateJumpButton();
                return;
            }

            this.sortMode = proj.sortMode;
            this.extFilter = proj.extFilter;
            this.visibleItems = proj.visibleItems;
            this.groups = proj.groups;
            this.buildRenderPlan();
            for (let i = 0; i < newItems.length; i++) {
                const newItem = newItems[i];
                const tile = this.tileEls.get(newItem.originalIndex);
                const record = this.tileRecords.get(newItem.originalIndex);
                if (!tile || !record) continue;
                record.item = newItem;
                const main = tile.querySelector('.heic-grid-tile-main');
                const caption = tile.querySelector('.heic-grid-caption');
                const img = tile.querySelector<HTMLImageElement>('img.heic-grid-thumb-img');
                const placeholder = tile.querySelector('.heic-grid-placeholder');
                main?.setAttribute('aria-label', this.messages.gridTileOpen(newItem.name));
                main?.setAttribute('title', newItem.name);
                caption?.setText(newItem.name);
                caption?.setAttribute('title', newItem.name);
                if (img) img.alt = newItem.name;
                if (placeholder) placeholder.setText(this.formatPlaceholder(newItem.name));
                this.updateTileSelectionState(newItem.originalIndex);
                this.applyTileRotation(tile, newItem.originalIndex);
            }
            // current marker may move if host changed current index; update classes on rendered tiles.
            for (const [orig, tile] of this.tileEls) {
                const isCurrent = orig === this.currentOriginalIndex;
                tile.toggleClass('is-current', isCurrent);
                tile.setAttribute('data-current', String(isCurrent));
            }
            this.updateCountLabel();
            this.updateSortLabel();
            this.renderExtChips(proj.exts);
            this.updateSelectionUi();
            this.updateJumpButton();
            return;
        }

        const prevState = {
            activeOriginalIndex: this.activeOriginalIndex,
            selectedOriginalIndices: Array.from(this.selected),
            multiSelect: this.multiSelect,
            displayOrder: this.visibleItems.map(item => item.originalIndex),
            oldCount: this.items.length
        };
        const reconciled = reconcileStateAfterRefresh(prevState, newItems, newCurrentIndex, mutation);
        // Migrate rotations from old original indices to new ones.
        const kept = mutation.type === 'trash'
            ? mutation.keptOriginalIndices
            : (mutation.keptOriginalIndices ?? []);
        if (kept.length > 0) {
            const nextRotations = new Map<number, number>();
            for (let newIdx = 0; newIdx < kept.length && newIdx < newItems.length; newIdx++) {
                const oldIdx = kept[newIdx];
                const rot = this.rotations.get(oldIdx);
                if (rot !== undefined) nextRotations.set(newIdx, rot);
            }
            this.rotations = nextRotations;
        } else {
            this.rotations.clear();
        }
        this.items = newItems;
        this.itemByOriginal = new Map(newItems.map(item => [item.originalIndex, item]));
        this.currentOriginalIndex = newCurrentIndex;
        this.activeOriginalIndex = reconciled.activeOriginalIndex;
        this.selected = new Set(reconciled.selectedOriginalIndices);
        this.multiSelect = reconciled.multiSelect;
        this.selectionAnchor = null;
        const liveIds = new Set(newItems.map(item => item.id));
        for (const id of Array.from(this.resolvedUrls.keys())) {
            if (!liveIds.has(id)) this.resolvedUrls.delete(id);
        }
        for (const id of Array.from(this.retriedBlobIds)) {
            if (!liveIds.has(id)) this.retriedBlobIds.delete(id);
        }
        this.applyPrefsToDom();
        this.applyFilters({ scrollActive: false });
        this.updateSelectionUi();
        if (this.activeOriginalIndex !== null) this.scrollActiveIntoView('nearest');
        this.updateJumpButton();
    }

    private scheduleJumpUpdate(): void {
        if (this.jumpRaf !== null) return;
        this.jumpRaf = activeWindow.requestAnimationFrame(() => {
            this.jumpRaf = null;
            this.updateJumpButton();
        });
    }

    private updateJumpButton(): void {
        const btn = this.jumpBtn;
        if (!btn) return;
        const scroller = this.scrollerEl;
        if (!scroller) {
            btn.addClass('is-hidden');
            return;
        }
        const currentVisible = this.visibleItems.some(item => item.originalIndex === this.currentOriginalIndex);
        if (!currentVisible) {
            btn.removeClass('is-hidden');
            return;
        }
        const tile = this.tileEls.get(this.currentOriginalIndex);
        if (!tile) {
            btn.removeClass('is-hidden');
            return;
        }
        const tileRect = tile.getBoundingClientRect();
        const scRect = scroller.getBoundingClientRect();
        const inView = tileRect.bottom > scRect.top + 4 && tileRect.top < scRect.bottom - 4;
        btn.toggleClass('is-hidden', inView);
    }

    private scrollToCurrent(): void {
        const idx = this.currentOriginalIndex;
        if (!this.itemByOriginal.has(idx)) return;
        const visible = this.visibleItems.some(item => item.originalIndex === idx);
        if (!visible) {
            if (this.searchInputEl) this.searchInputEl.value = '';
            this.updateClearSearchButton();
            this.appliedQuery = '';
            this.extFilter = null;
            this.userMovedInQuery = false;
            this.applyFilters({ scrollActive: false });
        }
        this.ensureRenderedFor(idx);
        this.setActive(idx, { scroll: 'center', focus: true });
        this.updateJumpButton();
    }

    /* ---- Pure (Immersive) Mode -------------------------------------------- */

    private setPureMode(flag: boolean): void {
        if (!this.overlayEl) return;
        if (this.pureHideTimer !== null) {
            window.clearTimeout(this.pureHideTimer);
            this.pureHideTimer = null;
        }
        if (flag) {
            this.cancelHoverPreview();
            this.closeMenu(false);
        }
        this.pureMode = flag;
        this.pureRevealed = false;
        this.applyPrefsToDom();
        if (!this.overlayEl) return;
        this.focusActiveTile();
        if (flag) this.showToast(this.messages.gridViewPure);
    }

    private revealPure(revealed: boolean): void {
        if (this.pureHideTimer !== null) {
            window.clearTimeout(this.pureHideTimer);
            this.pureHideTimer = null;
        }
        if (!this.pureMode) return;
        if (this.pureRevealed === revealed) return;
        this.pureRevealed = revealed;
        this.overlayEl?.toggleClass('is-pure-reveal', revealed);
    }

    private schedulePureHide(): void {
        if (!this.pureMode || this.isMobile) return;
        if (this.pureHideTimer !== null) return;
        this.pureHideTimer = window.setTimeout(() => {
            this.pureHideTimer = null;
            if (!this.pureMode) return;
            this.pureRevealed = false;
            this.overlayEl?.removeClass('is-pure-reveal');
        }, 400);
    }

    private handlePurePointerMove(event: PointerEvent): void {
        if (!this.pureMode || this.isMobile) return;
        if (event.pointerType === 'touch') return;
        if (event.clientY <= 12) {
            this.revealPure(true);
        } else if (this.pureRevealed) {
            this.schedulePureHide();
        }
    }

    /* ---- Activation & Escape Routing -------------------------------------- */

    private activateItem(index: number, opts?: GalleryGridSelectOptions): void {
        if (!this.overlayEl) return;
        if (this.modalState || this.activeMenu) return;
        this.close();
        this.onSelect(index, opts);
    }

    /** Handles Escape / Android back for the top-most grid layer. Returns true if the grid consumed it. */
    handleEscape(): boolean {
        if (!this.overlayEl) return false;
        this.cancelHoverPreview();
        if (this.activeMenu) {
            this.closeMenu(true);
            return true;
        }
        if (this.peekState) {
            this.closePeek(true);
            return true;
        }
        if (this.modalState) {
            if (!this.modalBusy) this.closeModal(true);
            return true;
        }
        if (this.pureMode) {
            this.setPureMode(false);
            return true;
        }
        if (this.multiSelect) {
            this.setMultiMode(false);
            this.focusActiveTile();
            return true;
        }
        if ((this.searchInputEl?.value ?? '') !== '' || this.appliedQuery !== '') {
            this.clearSearch(false);
            this.focusActiveTile();
            return true;
        }
        if (this.extFilter !== null) {
            this.extFilter = null;
            this.applyFilters({ scrollActive: false });
            this.focusActiveTile();
            return true;
        }
        this.close();
        return true;
    }

    /* ---- Keyboard Handling ------------------------------------------------ */

    private isSearchTarget(target: EventTarget | null): boolean {
        return Boolean(target && target === this.searchInputEl);
    }

    private isRangeTarget(target: EventTarget | null): boolean {
        return Boolean(target && target === this.sizeSlider);
    }

    private isTextEntryTarget(target: HTMLElement | null): boolean {
        if (!target || typeof target.tagName !== 'string') return false;
        if (target.isContentEditable) return true;
        const tag = target.tagName;
        if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
        if (tag === 'INPUT') {
            const type = (target as HTMLInputElement).type;
            return type !== 'range' && type !== 'button' && type !== 'checkbox' && type !== 'radio';
        }
        return false;
    }

    private isButtonTarget(target: EventTarget | null): boolean {
        const el = target as HTMLElement | null;
        return Boolean(el && typeof el.tagName === 'string' && el.tagName === 'BUTTON' && el.closest('.heic-grid-overlay'));
    }

    handleKeyDown(event: KeyboardEvent): void {
        if (!this.overlayEl) return;
        if (event.isComposing || event.keyCode === 229 || this.isComposing) return;

        const key = event.key;
        const lower = key.toLowerCase();
        const mod = event.ctrlKey || event.metaKey;
        const target = event.target as HTMLElement | null;

        if (this.modalState) {
            this.handleModalKeyDown(event);
            return;
        }
        if (this.activeMenu) {
            this.handleMenuKeyDown(event);
            return;
        }
        if (this.peekState) {
            this.handlePeekKeyDown(event);
            return;
        }

        const inText = this.isTextEntryTarget(target);
        if (!inText && !mod && !event.altKey && lower === 'g') {
            event.preventDefault();
            event.stopPropagation();
            this.close();
            return;
        }
        if (this.isSearchTarget(event.target)) {
            this.handleSearchKeyDown(event);
            return;
        }
        if (this.isRangeTarget(event.target)) {
            if (key === 'Escape' || key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                this.focusActiveTile();
            }
            return;
        }
        if (inText) return;

        this.cancelHoverPreview();

        // Ctrl/Cmd combinations.
        if (mod && !event.altKey) {
            if (key === '+' || key === '=' || event.code === 'NumpadAdd') {
                event.preventDefault();
                event.stopPropagation();
                this.setTileSize(stepTileSize(this.currentTileSize(), 1, this.isMobile), { anchorActive: true, persist: true });
                return;
            }
            if (key === '-' || key === '_' || event.code === 'NumpadSubtract') {
                event.preventDefault();
                event.stopPropagation();
                this.setTileSize(stepTileSize(this.currentTileSize(), -1, this.isMobile), { anchorActive: true, persist: true });
                return;
            }
            if (key === '0' || event.code === 'Numpad0') {
                event.preventDefault();
                event.stopPropagation();
                this.setTileSize(defaultTileSize(this.isMobile), { anchorActive: true, persist: true });
                return;
            }
            if (lower === 'a' && event.shiftKey) {
                event.preventDefault();
                event.stopPropagation();
                this.invertSelection();
                return;
            }
            if (lower === 'a') {
                event.preventDefault();
                event.stopPropagation();
                this.selectAllVisible();
                return;
            }
            if (lower === 'f') {
                event.preventDefault();
                event.stopPropagation();
                this.focusSearch(true);
                return;
            }
            if (lower === 'c' && !event.shiftKey) {
                event.preventDefault();
                event.stopPropagation();
                this.copyActiveImage();
                return;
            }
            if (key === 'Backspace' || key === 'Delete') {
                event.preventDefault();
                event.stopPropagation();
                this.requestTrashForActive();
                return;
            }
            return;
        }
        if (event.altKey) return;

        if (key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.handleEscape();
            return;
        }
        if (key === 'Delete') {
            event.preventDefault();
            event.stopPropagation();
            this.requestTrashForActive();
            return;
        }
        if (key === 'ContextMenu' || (event.shiftKey && key === 'F10')) {
            event.preventDefault();
            event.stopPropagation();
            this.openActiveTileMenu(true);
            return;
        }
        if (key === 'Tab') {
            // Let the browser move focus; trap at the ends.
            this.enforceTabTrap(event);
            return;
        }

        if (lower === '/' && !event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            this.focusSearch(true);
            return;
        }

        // Slider and toolbar buttons keep native activation keys.
        if (this.isButtonTarget(event.target) && (key === 'Enter' || key === ' ')) {
            return;
        }

        const navKey = this.toNavKey(event);
        if (navKey) {
            event.preventDefault();
            event.stopPropagation();
            if (this.visibleItems.length === 0) return;
            if (navKey === 'End') this.appendAllVisible();
            const cols = this.measureColumns();
            const pageRows = this.measurePageRows();
            const targetIdx = computeGridNavTarget(
                this.visibleItems,
                this.activeOriginalIndex,
                cols,
                navKey,
                pageRows,
                this.groups ?? undefined
            );
            if (targetIdx !== null && targetIdx !== this.activeOriginalIndex) {
                this.navigateTo(targetIdx);
            } else if (targetIdx === null) {
                this.scrollActiveIntoView('nearest');
            }
            return;
        }

        if (key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            if (this.activeOriginalIndex === null) return;
            if (this.multiSelect && this.selected.size > 0) {
                this.activateItem(this.activeOriginalIndex);
            } else {
                this.toggleSelection(this.activeOriginalIndex);
            }
            return;
        }
        if (key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            if (this.activeOriginalIndex === null) return;
            if (this.multiSelect) {
                this.toggleSelection(this.activeOriginalIndex);
            } else {
                this.activateItem(this.activeOriginalIndex);
            }
            return;
        }

        if (key === '+' || key === '=') {
            event.preventDefault();
            event.stopPropagation();
            this.setTileSize(stepTileSize(this.currentTileSize(), 1, this.isMobile), { anchorActive: true, persist: true });
            return;
        }
        if (key === '-' || key === '_') {
            event.preventDefault();
            event.stopPropagation();
            this.setTileSize(stepTileSize(this.currentTileSize(), -1, this.isMobile), { anchorActive: true, persist: true });
            return;
        }
        if (key === '0') {
            event.preventDefault();
            event.stopPropagation();
            this.setTileSize(defaultTileSize(this.isMobile), { anchorActive: true, persist: true });
            return;
        }

        if (lower === 'f') {
            event.preventDefault();
            event.stopPropagation();
            this.updatePreference({ gridFitMode: this.prefs.gridFitMode === 'cover' ? 'contain' : 'cover' });
            return;
        }
        if (lower === 'n') {
            event.preventDefault();
            event.stopPropagation();
            this.updatePreference({ gridShowFilenames: !this.prefs.gridShowFilenames }, true);
            return;
        }
        if (lower === 'h') {
            event.preventDefault();
            event.stopPropagation();
            this.setPureMode(!this.pureMode);
            return;
        }
        if (lower === 'b') {
            event.preventDefault();
            event.stopPropagation();
            this.actions?.onCycleBackground();
            return;
        }
        if (lower === 'r') {
            event.preventDefault();
            event.stopPropagation();
            if (this.activeOriginalIndex !== null) {
                this.performRotate(this.activeOriginalIndex, event.shiftKey ? -90 : 90);
            }
            return;
        }
        if (lower === 'v') {
            event.preventDefault();
            event.stopPropagation();
            if (this.activeOriginalIndex !== null) this.openPeek(this.activeOriginalIndex);
            return;
        }
        if (lower === 'p' && !event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            if (this.activeOriginalIndex !== null) {
                const idx = this.activeOriginalIndex;
                if (this.multiSelect) this.setMultiMode(false);
                this.activateItem(idx, { startSlideshow: true });
            }
            return;
        }
        if (lower === 'x' && !event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            if (this.activeOriginalIndex !== null) this.toggleSelection(this.activeOriginalIndex);
            return;
        }
        if (key === '?' || (key === '/' && event.shiftKey)) {
            event.preventDefault();
            event.stopPropagation();
            this.openHelpModal();
            return;
        }
    }

    private focusSearch(selectAll: boolean): void {
        const input = this.searchInputEl;
        if (!input) return;
        try {
            input.focus({ preventScroll: true });
            if (selectAll) input.select();
        } catch {
            // Ignore focus errors.
        }
    }

    private toNavKey(event: KeyboardEvent): GridNavKey | null {
        const key = event.key;
        if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown'
            || key === 'Home' || key === 'End' || key === 'PageUp' || key === 'PageDown') {
            return key;
        }
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
        const lower = key.toLowerCase();
        if (lower === 'a' || lower === 'd' || lower === 'j' || lower === 'k') return lower;
        return null;
    }

    private measureColumns(): number {
        const list = this.listEl;
        const gap = this.prefs.gridDensity === 'compact' ? 4 : 12;
        if (list) {
            try {
                const tpl = getComputedStyle(list).gridTemplateColumns;
                const tokens = tpl.split(/\s+/).filter(token => token.length > 0 && token !== 'none');
                if (tokens.length > 0) return tokens.length;
            } catch {
                // Fall back to width estimation below.
            }
            const width = list.clientWidth || this.scrollerEl?.clientWidth || 0;
            if (width > 0) {
                return Math.max(1, Math.floor((width + gap) / (this.currentTileSize() + gap)));
            }
        }
        return 1;
    }

    private measurePageRows(): number {
        const scroller = this.scrollerEl;
        const gap = this.prefs.gridDensity === 'compact' ? 4 : 12;
        const height = scroller?.clientHeight ?? 0;
        if (height <= 0) return 1;
        const firstTile = this.tileEls.values().next().value as HTMLElement | undefined;
        let rowHeight = this.currentTileSize() + gap;
        if (firstTile) {
            const rect = firstTile.getBoundingClientRect();
            if (rect.height > 0) rowHeight = rect.height + gap;
        }
        return Math.max(1, Math.floor(height / Math.max(1, rowHeight)));
    }

    private handleSearchKeyDown(event: KeyboardEvent): void {
        const key = event.key;
        const mod = event.ctrlKey || event.metaKey;
        if (key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.handleEscape();
            return;
        }
        if (mod && !event.altKey && (key === '+' || key === '=')) {
            event.preventDefault();
            event.stopPropagation();
            this.setTileSize(stepTileSize(this.currentTileSize(), 1, this.isMobile), { anchorActive: true, persist: true });
            return;
        }
        if (mod && !event.altKey && (key === '-' || key === '_')) {
            event.preventDefault();
            event.stopPropagation();
            this.setTileSize(stepTileSize(this.currentTileSize(), -1, this.isMobile), { anchorActive: true, persist: true });
            return;
        }
        if (mod && !event.altKey && key === '0') {
            event.preventDefault();
            event.stopPropagation();
            this.setTileSize(defaultTileSize(this.isMobile), { anchorActive: true, persist: true });
            return;
        }
        if (key === 'ArrowDown') {
            event.preventDefault();
            event.stopPropagation();
            this.flushSearch();
            if (this.activeOriginalIndex !== null) {
                this.ensureRenderedFor(this.activeOriginalIndex);
                this.focusActiveTile();
                this.scrollActiveIntoView('nearest');
            }
            return;
        }
        if (key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            this.flushSearch();
            if (this.multiSelect) return;
            if (this.activeOriginalIndex !== null) {
                this.activateItem(this.activeOriginalIndex);
            }
        }
    }

    private getFocusableElements(scope: HTMLElement | null): HTMLElement[] {
        if (!scope) return [];
        const selector = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
        const nodes = Array.from(scope.querySelectorAll<HTMLElement>(selector));
        const scopeInPortal = Boolean(this.portalEl && (scope === this.portalEl || this.portalEl.contains(scope)));
        return nodes.filter(el => {
            if (el.hasAttribute('disabled')) return false;
            if (el.getAttribute('aria-hidden') === 'true') return false;
            if (el.classList.contains('is-hidden')) return false;
            if (el.tabIndex < 0) return false;
            if (this.pureMode && this.overlayEl && !this.isMobile && !this.pureRevealed && el === this.pureRestoreBtn) return false;
            if (!scopeInPortal && (el === this.portalEl || this.portalEl?.contains(el) || el.closest('.heic-grid-portal'))) {
                // Portal overlays handle their own focus trap when trapping on the grid.
                return false;
            }
            if (el.closest('.is-hidden')) return false;
            const rects = el.getClientRects();
            if (rects.length === 0) {
                // Off-screen or unlaid-out nodes (e.g. hidden by CSS).
                if (typeof activeWindow.getComputedStyle === 'function') {
                    const style = activeWindow.getComputedStyle(el);
                    if (style.display === 'none' || style.visibility === 'hidden') return false;
                }
            }
            return true;
        });
    }

    private trapTab(event: KeyboardEvent, scope: HTMLElement | null): void {
        const items = this.getFocusableElements(scope);
        if (items.length === 0) {
            event.preventDefault();
            return;
        }
        const current = activeDocument.activeElement as HTMLElement | null;
        const idx = current ? items.indexOf(current) : -1;
        let nextIdx: number;
        if (event.shiftKey) {
            nextIdx = idx <= 0 ? items.length - 1 : idx - 1;
        } else {
            nextIdx = idx < 0 || idx >= items.length - 1 ? 0 : idx + 1;
        }
        event.preventDefault();
        try {
            items[nextIdx].focus({ preventScroll: true });
        } catch {
            // Ignore focus errors.
        }
    }

    private enforceTabTrap(event: KeyboardEvent): void {
        const scope = this.overlayEl;
        if (!scope) return;
        const items = this.getFocusableElements(scope);
        if (items.length === 0) return;
        const current = activeDocument.activeElement as HTMLElement | null;
        const atStart = current === items[0] || !current || !scope.contains(current);
        const atEnd = current === items[items.length - 1];
        if (event.shiftKey && atStart) {
            event.preventDefault();
            try { items[items.length - 1].focus({ preventScroll: true }); } catch { /* ignore */ }
        } else if (!event.shiftKey && atEnd) {
            event.preventDefault();
            try { items[0].focus({ preventScroll: true }); } catch { /* ignore */ }
        }
    }

    private handleMenuKeyDown(event: KeyboardEvent): void {
        const menu = this.activeMenu;
        if (!menu) return;
        const key = event.key;
        const items = menu.items;
        const currentIdx = items.indexOf(activeDocument.activeElement as HTMLButtonElement);
        const focusAt = (i: number) => {
            const n = items.length;
            if (n === 0) return;
            const idx = ((i % n) + n) % n;
            try { items[idx]?.focus({ preventScroll: true }); } catch { /* ignore */ }
        };
        if (key === 'Escape' || key === 'Tab') {
            event.preventDefault();
            event.stopPropagation();
            this.closeMenu(true);
            return;
        }
        if (key === 'ArrowDown') {
            event.preventDefault();
            event.stopPropagation();
            focusAt(currentIdx + 1);
            return;
        }
        if (key === 'ArrowUp') {
            event.preventDefault();
            event.stopPropagation();
            focusAt(currentIdx - 1);
            return;
        }
        if (key === 'Home') {
            event.preventDefault();
            event.stopPropagation();
            focusAt(0);
            return;
        }
        if (key === 'End') {
            event.preventDefault();
            event.stopPropagation();
            focusAt(items.length - 1);
        }
    }

    private handlePeekKeyDown(event: KeyboardEvent): void {
        const key = event.key;
        const lower = key.toLowerCase();
        const mod = event.ctrlKey || event.metaKey;
        if (key === 'Escape' || (!mod && !event.altKey && lower === 'v')) {
            event.preventDefault();
            event.stopPropagation();
            this.closePeek(true);
            return;
        }
        if (!mod && !event.altKey && lower === 'g') {
            event.preventDefault();
            event.stopPropagation();
            this.closePeek(false);
            this.close();
            return;
        }
        if (key === 'Tab') {
            event.preventDefault();
            event.stopPropagation();
            this.trapTab(event, this.peekState?.el ?? null);
            return;
        }
        if (key === 'ArrowLeft') {
            event.preventDefault();
            event.stopPropagation();
            this.peekStep(-1);
            return;
        }
        if (key === 'ArrowRight') {
            event.preventDefault();
            event.stopPropagation();
            this.peekStep(1);
            return;
        }
        if (key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            const st = this.peekState;
            if (st) {
                const idx = st.index;
                this.closePeek(false);
                this.activateItem(idx);
            }
        }
    }

    private handleModalKeyDown(event: KeyboardEvent): void {
        const state = this.modalState;
        if (!state) return;
        const key = event.key;
        if (key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (!this.modalBusy) this.closeModal(true);
            return;
        }
        if (key === 'Tab') {
            event.preventDefault();
            event.stopPropagation();
            this.trapTab(event, state.card);
            return;
        }
        if (state.kind === 'help' && key === '?') {
            event.preventDefault();
            event.stopPropagation();
            if (!this.modalBusy) this.closeModal(true);
        }
    }

    private requestTrashForActive(): void {
        if (this.multiSelect && this.selected.size > 0) {
            this.openTrashModal(this.orderedSelected());
            return;
        }
        if (this.activeOriginalIndex === null) return;
        this.openTrashModal([this.activeOriginalIndex]);
    }

    private copyActiveImage(): void {
        if (this.activeOriginalIndex === null) return;
        const actions = this.actions;
        if (!actions) return;
        void this.runActionResult(actions.onCopyImage(this.activeOriginalIndex), this.messages.copyFailed);
    }

    private openActiveTileMenu(focusFirst: boolean): void {
        if (this.activeOriginalIndex === null) return;
        const tile = this.tileEls.get(this.activeOriginalIndex) ?? null;
        this.openTileMenu(this.activeOriginalIndex, { anchor: tile, focusFirst });
    }

    /* ---- Menus ------------------------------------------------------------ */

    private openMenu(
        kind: MenuState['kind'],
        anchor: HTMLElement | null,
        x: number | null,
        y: number | null,
        entries: MenuEntry[],
        label: string
    ): void {
        if (!this.overlayEl || !this.portalEl) return;
        this.closeMenu(false);
        this.cancelHoverPreview();
        const portal = this.portalEl;
        const backdrop = portal.createDiv({ cls: 'heic-grid-menu-backdrop' });
        backdrop.addEventListener('pointerdown', event => {
            event.preventDefault();
            event.stopPropagation();
            this.closeMenu(true);
        });
        const menu = portal.createDiv({
            cls: `heic-grid-menu${this.isMobile ? ' is-sheet' : ''}`,
            attr: { role: 'menu', 'aria-label': label, tabindex: '-1' }
        });
        menu.addEventListener('pointerdown', event => event.stopPropagation());
        menu.addEventListener('click', event => event.stopPropagation());
        const buttons: HTMLButtonElement[] = [];
        for (const entry of entries) {
            const btn = menu.createEl('button', {
                cls: `heic-grid-menu-item${entry.danger ? ' is-danger' : ''}${entry.icon === 'check' ? ' is-checked' : ''}`,
                attr: { type: 'button', role: 'menuitem' }
            });
            const iconEl = btn.createSpan({ cls: 'heic-grid-menu-icon' });
            if (entry.icon) {
                try {
                    setIcon(iconEl, entry.icon);
                } catch {
                    // Ignore icon failures.
                }
            }
            btn.createSpan({ cls: 'heic-grid-menu-label', text: entry.label });
            btn.setAttribute('tabindex', '-1');
            btn.addEventListener('click', event => {
                event.stopPropagation();
                if (this.modalBusy) return;
                this.closeMenu(false);
                entry.onSelect();
            });
            buttons.push(btn);
        }
        this.activeMenu = { el: menu, backdrop, anchor, items: buttons, kind };
        if (anchor) anchor.setAttribute('aria-expanded', 'true');
        this.positionMenu(menu, anchor, x, y);
        if (buttons.length > 0) {
            try { buttons[0].focus({ preventScroll: true }); } catch { /* ignore */ }
        }
    }

    private positionMenu(menu: HTMLElement, anchor: HTMLElement | null, x: number | null, y: number | null): void {
        if (this.isMobile) return;
        const overlay = this.overlayEl;
        if (!overlay) return;
        const base = overlay.getBoundingClientRect();
        const vw = base.width || activeWindow.innerWidth;
        const vh = base.height || activeWindow.innerHeight;
        const mw = menu.offsetWidth || 220;
        const mh = menu.offsetHeight || 200;
        let left: number;
        let top: number;
        if (x !== null && y !== null) {
            left = x - base.left;
            top = y - base.top;
            if (top + mh > vh - 8) top = Math.max(8, y - base.top - mh);
        } else if (anchor) {
            const r = anchor.getBoundingClientRect();
            left = r.left - base.left;
            top = r.bottom - base.top + 4;
            if (top + mh > vh - 8) top = r.top - base.top - mh - 4;
        } else {
            left = (vw - mw) / 2;
            top = (vh - mh) / 2;
        }
        left = Math.max(8, Math.min(Math.max(8, vw - mw - 8), left));
        top = Math.max(8, Math.min(Math.max(8, vh - mh - 8), top));
        menu.style.left = `${Math.round(left)}px`;
        menu.style.top = `${Math.round(top)}px`;
    }

    private closeMenu(restoreFocus: boolean): void {
        const menu = this.activeMenu;
        if (!menu) return;
        this.activeMenu = null;
        if (menu.anchor) menu.anchor.setAttribute('aria-expanded', 'false');
        if (this.sortBtn && menu.kind === 'sort') this.sortBtn.setAttribute('aria-expanded', 'false');
        if (this.viewBtn && menu.kind === 'view') this.viewBtn.setAttribute('aria-expanded', 'false');
        menu.backdrop.remove();
        menu.el.remove();
        if (restoreFocus) {
            const anchor = menu.anchor;
            if (anchor && anchor.isConnected) {
                try { anchor.focus({ preventScroll: true }); } catch { /* ignore */ }
            } else {
                this.focusActiveTile();
            }
        }
    }

    private openSortMenu(anchor: HTMLElement): void {
        const msg = this.messages;
        const labels: Record<GridSortMode, string> = {
            'default': msg.gridSortDefault,
            'name-asc': msg.gridSortNameAsc,
            'name-desc': msg.gridSortNameDesc,
            'mtime-desc': msg.gridSortMtimeDesc,
            'mtime-asc': msg.gridSortMtimeAsc,
            'size-desc': msg.gridSortSizeDesc,
            'size-asc': msg.gridSortSizeAsc,
            'random': msg.gridSortRandom
        };
        const available = getAvailableSortModes(this.items);
        const entries: MenuEntry[] = available.map(mode => ({
            label: labels[mode],
            icon: this.sortMode === mode ? 'check' : null,
            onSelect: () => this.applySortMode(mode)
        }));
        this.openMenu('sort', anchor, null, null, entries, msg.gridSortMenuLabel);
        this.sortBtn?.setAttribute('aria-expanded', 'true');
    }

    private applySortMode(mode: GridSortMode): void {
        if (this.sortMode === mode) return;
        this.sortMode = mode;
        if (mode === 'random') {
            this.shuffleSeed = Math.floor(Math.random() * 0x7fffffff) + 1;
            this.showToast(this.messages.gridShuffled);
        }
        this.userMovedInQuery = false;
        this.applyFilters({ scrollActive: false });
        this.scrollActiveIntoView('nearest');
    }

    private openViewMenu(anchor: HTMLElement): void {
        const msg = this.messages;
        const p = this.prefs;
        const entries: MenuEntry[] = [
            {
                label: msg.gridViewFitCover,
                icon: p.gridFitMode === 'cover' ? 'check' : null,
                onSelect: () => this.updatePreference({ gridFitMode: 'cover' })
            },
            {
                label: msg.gridViewFitContain,
                icon: p.gridFitMode === 'contain' ? 'check' : null,
                onSelect: () => this.updatePreference({ gridFitMode: 'contain' })
            },
            {
                label: msg.gridViewFilenames,
                icon: p.gridShowFilenames ? 'check' : null,
                onSelect: () => this.updatePreference({ gridShowFilenames: !p.gridShowFilenames }, true)
            },
            {
                label: msg.gridViewCompact,
                icon: p.gridDensity === 'compact' ? 'check' : null,
                onSelect: () => this.updatePreference({ gridDensity: p.gridDensity === 'compact' ? 'comfortable' : 'compact' })
            },
            {
                label: msg.gridViewGroupDate,
                icon: p.gridGroupByDate ? 'check' : null,
                onSelect: () => this.updatePreference({ gridGroupByDate: !p.gridGroupByDate }, true)
            },
            {
                label: msg.gridViewHoverPreview,
                icon: p.gridHoverPreview ? 'check' : null,
                onSelect: () => this.updatePreference({ gridHoverPreview: !p.gridHoverPreview })
            },
            {
                label: msg.gridViewPure,
                onSelect: () => this.setPureMode(true)
            },
            {
                label: msg.gridViewBackground,
                onSelect: () => this.actions?.onCycleBackground()
            }
        ];
        this.openMenu('view', anchor, null, null, entries, msg.gridViewMenuLabel);
        this.viewBtn?.setAttribute('aria-expanded', 'true');
    }

    private openTileMenu(
        index: number,
        opts?: { anchor?: HTMLElement | null; x?: number; y?: number; focusFirst?: boolean }
    ): void {
        if (!this.overlayEl || !this.portalEl) return;
        const item = this.itemByOriginal.get(index);
        if (!item) return;
        this.closePeek(false);
        this.closeModal(false);
        const msg = this.messages;
        const actions = this.actions;
        const selectedIndices = this.selected.has(index) && this.selected.size > 1 ? this.orderedSelected() : null;
        const moveTargets = selectedIndices ?? [index];
        const moveEligible = moveTargets.filter(i => this.itemByOriginal.get(i)?.canMove);
        const trashEligible = moveTargets.filter(i => this.itemByOriginal.get(i)?.canTrash);
        const entries: MenuEntry[] = [];
        const add = (label: string, icon: string | null, onSelect: () => void, extra?: { danger?: boolean }) => {
            entries.push({ label, icon, onSelect, danger: extra?.danger });
        };
        add(msg.gridMenuOpen, 'file-image', () => this.activateItem(index));
        add(msg.gridMenuSlideshow, 'play', () => this.activateItem(index, { startSlideshow: true }));
        if (this.items.length > 1 && index !== this.currentOriginalIndex) {
            add(msg.gridMenuCompare, 'columns-2', () => this.activateItem(index, { compareWithCurrent: true }));
        }
        add(msg.gridMenuPeek, 'eye', () => this.openPeek(index));
        add(msg.gridMenuRotate, 'rotate-cw', () => this.performRotate(index, 90));
        if (!this.selected.has(index)) {
            add(msg.gridMenuSelect, 'check-square', () => {
                this.setActive(index, { scroll: false, focus: true });
                if (!this.multiSelect) this.setMultiMode(true);
                this.selected.add(index);
                this.selectionAnchor = index;
                this.updateTileSelectionState(index);
                this.updateSelectionUi();
            });
        }
        if (item.canCopyEmbed && actions) {
            add(msg.gridMenuCopyEmbed, 'link', () => {
                if (selectedIndices) void this.runActionResult(actions.onCopyBatchEmbeds(selectedIndices), msg.copyTextFailed);
                else void this.runActionResult(actions.onCopyEmbed(index), msg.copyTextFailed);
            });
        }
        if (item.canCopyPath && actions) {
            add(msg.gridMenuCopyPath, 'file-text', () => {
                if (selectedIndices) void this.runActionResult(actions.onCopyBatchPaths(selectedIndices), msg.copyTextFailed);
                else void this.runActionResult(actions.onCopyPath(index), msg.copyTextFailed);
            });
        }
        if (!selectedIndices && actions) {
            add(msg.gridMenuCopyImage, 'copy', () => void this.runActionResult(actions.onCopyImage(index), msg.copyFailed));
            if (item.canCopyBase64) {
                add(msg.gridMenuCopyBase64, 'code', () => void this.runActionResult(actions.onCopyBase64(index), msg.noticeCopyFailed));
            }
            add(msg.gridMenuExport, 'download', () => void this.runActionResult(actions.onExportCopy(index), msg.exportFailed));
        }
        add(msg.gridMenuInfo, 'info', () => this.activateItem(index, { openInfo: true }));
        if (item.canReveal && actions) {
            add(msg.gridMenuReveal, 'folder-open', () => actions.onRevealInExplorer(index));
        }
        if (item.canOpenExternal && actions) {
            add(msg.gridMenuOpenExternal, 'external-link', () => actions.onOpenExternal(index));
        }
        if (!selectedIndices && item.canRename && actions) {
            add(msg.gridMenuRename, 'pencil', () => this.openRenameModal(index));
        }
        if (actions && moveEligible.length > 0) {
            add(msg.gridMenuMove, 'folder-input', () => this.openMoveModal(moveEligible));
        }
        if (actions && trashEligible.length > 0) {
            add(msg.gridMenuTrash, 'trash-2', () => this.openTrashModal(trashEligible), { danger: true });
        }
        if (entries.length === 0) return;
        this.openMenu('context', opts?.anchor ?? null, opts?.x ?? null, opts?.y ?? null, entries, msg.gridTileActions);
    }

    /* ---- Modal Dialogs (Rename / Move / Trash / Help) --------------------- */

    private activeTileFocusTarget(): HTMLElement | null {
        if (this.activeOriginalIndex !== null) {
            const tile = this.tileEls.get(this.activeOriginalIndex);
            const main = tile?.querySelector('.heic-grid-tile-main') as HTMLElement | null;
            if (main) return main;
        }
        return this.overlayEl;
    }

    private createModalShell(
        kind: ModalKind,
        cardCls: string,
        title: string,
        previousFocus: HTMLElement | null
    ): { backdrop: HTMLElement; card: HTMLElement } {
        const portal = this.portalEl!;
        const backdrop = portal.createDiv({ cls: 'heic-grid-modal-backdrop' });
        backdrop.addEventListener('pointerdown', event => {
            event.preventDefault();
            event.stopPropagation();
            if (!this.modalBusy) this.closeModal(true);
        });
        const card = portal.createDiv({
            cls: cardCls,
            attr: { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabindex: '-1' }
        });
        card.addEventListener('pointerdown', event => event.stopPropagation());
        card.addEventListener('click', event => event.stopPropagation());
        card.createDiv({ cls: 'heic-grid-modal-title', text: title });
        this.modalState = { kind, backdrop, card, previousFocus };
        return { backdrop, card };
    }

    private closeModal(restoreFocus: boolean): void {
        const state = this.modalState;
        if (!state) return;
        this.modalState = null;
        this.modalBusy = false;
        state.backdrop.remove();
        state.card.remove();
        if (restoreFocus) {
            const prev = state.previousFocus;
            if (prev && prev.isConnected && prev !== activeDocument.body) {
                try { prev.focus({ preventScroll: true }); } catch { /* ignore */ }
            } else {
                this.focusActiveTile();
            }
        }
    }

    private focusModalFirst(card: HTMLElement): void {
        const first = this.getFocusableElements(card)[0];
        try {
            (first ?? card).focus({ preventScroll: true });
        } catch {
            // Ignore focus errors.
        }
    }

    private openRenameModal(index: number): void {
        if (!this.overlayEl || !this.portalEl || this.modalState) return;
        if (this.activeMenu) this.closeMenu(false);
        const item = this.itemByOriginal.get(index);
        const actions = this.actions;
        if (!item || !item.canRename || !actions) return;
        const msg = this.messages;
        this.cancelHoverPreview();
        const prev = this.activeTileFocusTarget();
        const { card } = this.createModalShell('rename', 'heic-grid-modal heic-grid-rename-modal', msg.gridRenameTitle, prev);

        const dot = item.name.lastIndexOf('.');
        const base = dot > 0 ? item.name.slice(0, dot) : item.name;
        const ext = dot > 0 ? item.name.slice(dot) : '';

        const form = card.createEl('form', { cls: 'heic-grid-modal-body', attr: { id: 'heic-grid-rename-form' } });
        const label = form.createEl('label', { cls: 'heic-grid-field-label', text: msg.gridRenameLabel });
        const input = form.createEl('input', {
            cls: 'heic-grid-text-input heic-grid-rename-input',
            attr: { type: 'text', id: 'heic-grid-rename-input', placeholder: msg.gridRenamePlaceholder, autocomplete: 'off', spellcheck: 'false' }
        });
        label.htmlFor = 'heic-grid-rename-input';
        input.value = base;
        if (ext) form.createSpan({ cls: 'heic-grid-rename-ext', text: ext });
        const errorEl = form.createDiv({ cls: 'heic-grid-form-error is-hidden', attr: { role: 'alert' } });
        const showError = (text: string) => {
            errorEl.setText(text);
            errorEl.removeClass('is-hidden');
            input.setAttribute('aria-invalid', 'true');
            try { input.focus({ preventScroll: true }); } catch { /* ignore */ }
        };
        input.addEventListener('input', () => {
            errorEl.addClass('is-hidden');
            input.removeAttribute('aria-invalid');
        });
        const actionsRow = card.createDiv({ cls: 'heic-grid-modal-actions' });
        const cancelBtn = actionsRow.createEl('button', {
            cls: 'heic-grid-modal-btn',
            attr: { type: 'button' },
            text: msg.renameCancel
        });
        const confirmBtn = actionsRow.createEl('button', {
            cls: 'heic-grid-modal-btn is-primary',
            attr: { type: 'submit', form: 'heic-grid-rename-form' },
            text: msg.renameConfirm
        });
        cancelBtn.addEventListener('click', event => {
            event.stopPropagation();
            if (!this.modalBusy) this.closeModal(true);
        });
        const submit = async () => {
            if (this.modalBusy) return;
            const nextBase = input.value.trim();
            if (!nextBase) {
                showError(msg.renameEmpty);
                return;
            }
            if (nextBase === base) {
                this.closeModal(true);
                return;
            }
            this.modalBusy = true;
            confirmBtn.disabled = true;
            cancelBtn.disabled = true;
            try {
                const res = await actions.onRename(index, nextBase);
                if (!this.overlayEl) return;
                if (!res.ok) {
                    const text = res.error === 'empty' ? msg.renameEmpty : res.error === 'exists' ? msg.renameExists : msg.renameFailed;
                    showError(text);
                    return;
                }
                if (res.error === 'unchanged') {
                    this.closeModal(true);
                    return;
                }
                const name = res.name ?? item.name;
                this.closeModal(true);
                this.showToast(msg.renameSuccess(name));
            } catch {
                if (this.overlayEl) showError(msg.renameFailed);
            } finally {
                if (this.modalState?.card === card) {
                    this.modalBusy = false;
                    confirmBtn.disabled = false;
                    cancelBtn.disabled = false;
                }
            }
        };
        form.addEventListener('submit', event => {
            event.preventDefault();
            event.stopPropagation();
            void submit();
        });
        this.focusModalFirst(card);
        try { input.select(); } catch { /* ignore */ }
    }

    private openMoveModal(indices: number[]): void {
        if (!this.overlayEl || !this.portalEl || this.modalState) return;
        if (this.activeMenu) this.closeMenu(false);
        const actions = this.actions;
        if (!actions) return;
        const msg = this.messages;
        const unique = Array.from(new Set(indices)).filter(i => this.itemByOriginal.has(i) && this.itemByOriginal.get(i)?.canMove);
        if (unique.length === 0) return;
        this.cancelHoverPreview();
        const prev = this.activeTileFocusTarget();
        const { card } = this.createModalShell('move', 'heic-grid-modal heic-grid-move-modal', msg.gridMoveTitle, prev);
        const form = card.createEl('form', { cls: 'heic-grid-modal-body', attr: { id: 'heic-grid-move-form' } });
        form.createDiv({ cls: 'heic-grid-modal-desc', text: msg.gridMoveDesc(unique.length) });
        const label = form.createEl('label', { cls: 'heic-grid-field-label', text: msg.gridMoveTitle });
        const input = form.createEl('input', {
            cls: 'heic-grid-text-input',
            attr: { type: 'text', id: 'heic-grid-move-input', placeholder: msg.gridMovePlaceholder, autocomplete: 'off', spellcheck: 'false' }
        });
        label.htmlFor = 'heic-grid-move-input';
        const errorEl = form.createDiv({ cls: 'heic-grid-form-error is-hidden', attr: { role: 'alert' } });
        const showError = (text: string) => {
            errorEl.setText(text);
            errorEl.removeClass('is-hidden');
            input.setAttribute('aria-invalid', 'true');
            try { input.focus({ preventScroll: true }); } catch { /* ignore */ }
        };
        input.addEventListener('input', () => {
            errorEl.addClass('is-hidden');
            input.removeAttribute('aria-invalid');
        });
        const actionsRow = card.createDiv({ cls: 'heic-grid-modal-actions' });
        const cancelBtn = actionsRow.createEl('button', {
            cls: 'heic-grid-modal-btn',
            attr: { type: 'button' },
            text: msg.renameCancel
        });
        const confirmBtn = actionsRow.createEl('button', {
            cls: 'heic-grid-modal-btn is-primary',
            attr: { type: 'submit', form: 'heic-grid-move-form' },
            text: msg.gridMoveConfirm
        });
        cancelBtn.addEventListener('click', event => {
            event.stopPropagation();
            if (!this.modalBusy) this.closeModal(true);
        });
        const submit = async () => {
            if (this.modalBusy) return;
            this.modalBusy = true;
            confirmBtn.disabled = true;
            cancelBtn.disabled = true;
            try {
                const res = await actions.onMove(unique, input.value);
                if (!this.overlayEl) return;
                if (res.error === 'invalid') {
                    showError(msg.gridMoveInvalid);
                    return;
                }
                if (res.error === 'same') {
                    showError(msg.gridMoveSame);
                    return;
                }
                if (!res.ok) {
                    if (res.moved > 0) {
                        this.closeModal(true);
                        this.showToast(msg.gridMoveFailed);
                    } else {
                        showError(msg.gridMoveFailed);
                    }
                    return;
                }
                this.closeModal(true);
                this.showToast(res.failed > 0 ? msg.gridMoveFailed : msg.gridMoveSuccess(res.moved));
            } catch {
                if (this.overlayEl) showError(msg.gridMoveFailed);
            } finally {
                if (this.modalState?.card === card) {
                    this.modalBusy = false;
                    confirmBtn.disabled = false;
                    cancelBtn.disabled = false;
                }
            }
        };
        form.addEventListener('submit', event => {
            event.preventDefault();
            event.stopPropagation();
            void submit();
        });
        this.focusModalFirst(card);
    }

    private openTrashModal(indices: number[]): void {
        if (!this.overlayEl || !this.portalEl || this.modalState) return;
        if (this.activeMenu) this.closeMenu(false);
        const actions = this.actions;
        if (!actions) return;
        const msg = this.messages;
        const unique = Array.from(new Set(indices)).filter(i => this.itemByOriginal.has(i));
        if (unique.length === 0) return;
        const eligible = unique.filter(i => this.itemByOriginal.get(i)?.canTrash);
        if (eligible.length === 0) {
            this.showToast(msg.gridTrashNoneEligible);
            return;
        }
        this.cancelHoverPreview();
        const prev = this.activeTileFocusTarget();
        const single = unique.length === 1;
        const title = single ? msg.gridTrashTitleSingle : msg.gridTrashTitleBatch(unique.length);
        const { card } = this.createModalShell('trash', 'heic-grid-modal heic-grid-trash-modal', title, prev);
        const body = card.createDiv({ cls: 'heic-grid-modal-body' });
        if (single) {
            const item = this.itemByOriginal.get(unique[0])!;
            body.createDiv({ cls: 'heic-grid-modal-desc', text: msg.trashConfirmBody(item.name) });
        } else {
            const names = unique.slice(0, 3).map(i => this.itemByOriginal.get(i)?.name ?? '').filter(Boolean);
            const sample = names.join(', ') + (unique.length > 3 ? ` +${unique.length - 3}` : '');
            body.createDiv({ cls: 'heic-grid-modal-desc', text: msg.gridTrashBodyBatch(unique.length, sample) });
        }
        const checkLabel = body.createEl('label', { cls: 'heic-grid-checkbox-row' });
        const checkbox = checkLabel.createEl('input', { cls: 'heic-grid-checkbox', attr: { type: 'checkbox' } });
        checkbox.checked = this.getCurrentScope() === 'note';
        checkLabel.createSpan({ text: msg.trashRemoveEmbeds });
        const errorEl = body.createDiv({ cls: 'heic-grid-form-error is-hidden', attr: { role: 'alert' } });
        const showError = (text: string) => {
            errorEl.setText(text);
            errorEl.removeClass('is-hidden');
        };
        const actionsRow = card.createDiv({ cls: 'heic-grid-modal-actions' });
        const cancelBtn = actionsRow.createEl('button', {
            cls: 'heic-grid-modal-btn',
            attr: { type: 'button' },
            text: msg.trashCancelBtn
        });
        const confirmBtn = actionsRow.createEl('button', {
            cls: 'heic-grid-modal-btn is-danger',
            attr: { type: 'button' },
            text: msg.trashConfirmBtn
        });
        cancelBtn.addEventListener('click', event => {
            event.stopPropagation();
            if (!this.modalBusy) this.closeModal(true);
        });
        const submit = async () => {
            if (this.modalBusy) return;
            this.modalBusy = true;
            confirmBtn.disabled = true;
            cancelBtn.disabled = true;
            try {
                const res = await actions.onTrash(unique, checkbox.checked);
                if (!this.overlayEl) return;
                if (res.trashed === 0) {
                    showError(res.failed > 0 ? msg.gridTrashFailedBatch(res.failed) : msg.gridTrashNoneEligible);
                    try { confirmBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
                    return;
                }
                const singleItem = single ? this.itemByOriginal.get(unique[0]) : null;
                const baseText = single && res.trashed === 1
                    ? (res.removedEmbeds > 0
                        ? msg.trashSuccessWithEmbeds(singleItem?.name ?? '', res.removedEmbeds)
                        : msg.trashSuccess(singleItem?.name ?? ''))
                    : msg.gridTrashSuccessBatch(res.trashed);
                const parts: string[] = [baseText];
                if (res.failed > 0) parts.push(msg.gridTrashFailedBatch(res.failed));
                if (res.skipped > 0) parts.push(msg.gridTrashSkipped(res.skipped));
                if (res.embedCleanupSkipped) parts.push(msg.trashEmbedsSkippedChangedNote);
                this.closeModal(true);
                this.showToast(parts.join(' · '));
            } catch {
                if (this.overlayEl) showError(msg.gridTrashFailedBatch(1));
            } finally {
                if (this.modalState?.card === card) {
                    this.modalBusy = false;
                    confirmBtn.disabled = false;
                    cancelBtn.disabled = false;
                }
            }
        };
        confirmBtn.addEventListener('click', event => {
            event.stopPropagation();
            void submit();
        });
        // Default focus to the safe (cancel) action for destructive confirmation.
        try { cancelBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
    }

    private openHelpModal(): void {
        if (!this.overlayEl || !this.portalEl || this.modalState) return;
        if (this.activeMenu) this.closeMenu(false);
        this.cancelHoverPreview();
        const msg = this.messages;
        const prev = this.activeTileFocusTarget();
        const { card } = this.createModalShell('help', 'heic-grid-modal heic-grid-help-modal', msg.gridHelpTitle, prev);
        const list = card.createDiv({ cls: 'heic-grid-help-list' });
        const rows: Array<[string, string]> = [
            ['↑ ↓ ← → / A D J K', msg.gridHelpNavMove],
            ['Home / End / PgUp / PgDn', msg.gridHelpNavPaging],
            ['Enter / Space', msg.gridHelpOpen],
            ['/ / Ctrl·⌘+F', msg.gridHelpSearch],
            ['+ / - / 0', msg.gridHelpZoom],
            ['F', msg.gridHelpFit],
            ['N', msg.gridHelpNames],
            ['H', msg.gridHelpPure],
            ['B', msg.gridHelpBackground],
            ['R / Shift+R', msg.gridHelpRotate],
            ['V', msg.gridHelpPeek],
            ['P', msg.gridHelpSlideshow],
            ['X / Ctrl·⌘+A / Ctrl·⌘+Shift+A', msg.gridHelpSelect],
            ['Ctrl·⌘+C', msg.gridHelpCopy],
            ['Delete / Ctrl·⌘+Backspace', msg.gridHelpTrash],
            ['Shift+F10 / ContextMenu', msg.gridHelpMenu],
            ['Esc', msg.gridHelpClose],
            ['G', msg.gridHelpGridClose]
        ];
        for (const [keys, desc] of rows) {
            const row = list.createDiv({ cls: 'heic-grid-help-row' });
            row.createEl('kbd', { cls: 'heic-grid-help-keys', text: keys });
            row.createSpan({ cls: 'heic-grid-help-desc', text: desc });
        }
        const actionsRow = card.createDiv({ cls: 'heic-grid-modal-actions' });
        const closeBtn = actionsRow.createEl('button', {
            cls: 'heic-grid-modal-btn is-primary',
            attr: { type: 'button' },
            text: msg.gridSelectDone
        });
        closeBtn.addEventListener('click', event => {
            event.stopPropagation();
            this.closeModal(true);
        });
        this.focusModalFirst(card);
    }

    /* ---- Quick Peek ------------------------------------------------------- */

    private enqueuePreview<T>(job: () => Promise<T>): Promise<T> {
        const run = this.previewChain.then(job, job);
        this.previewChain = run.then(() => undefined, () => undefined);
        return run;
    }

    private getPeekList(): GridSourceItem[] {
        return this.visibleItems.length > 0 ? this.visibleItems : this.items;
    }

    private abortPeek(): void {
        if (this.peekAbort) {
            try { this.peekAbort.abort(); } catch { /* ignore */ }
            this.peekAbort = null;
        }
    }

    private releasePeekOwned(): void {
        const owned = this.peekOwnedUrl;
        this.peekOwnedUrl = null;
        if (owned && owned.startsWith('blob:')) {
            try { URL.revokeObjectURL(owned); } catch { /* ignore */ }
        }
    }

    private openPeek(index: number, trigger?: HTMLElement | null): void {
        if (!this.overlayEl || !this.portalEl) return;
        if (this.peekState) this.closePeek(false);
        if (this.activeMenu) this.closeMenu(false);
        const item = this.itemByOriginal.get(index);
        if (!item) return;
        this.cancelHoverPreview();
        const msg = this.messages;
        const previousFocus = trigger && trigger.isConnected ? trigger : this.activeTileFocusTarget();
        const el = this.portalEl.createDiv({
            cls: 'heic-grid-peek',
            attr: { role: 'dialog', 'aria-modal': 'true', 'aria-label': msg.gridPeekLabel }
        });
        el.addEventListener('pointerdown', event => event.stopPropagation());
        el.addEventListener('click', event => event.stopPropagation());
        const backdrop = el.createDiv({ cls: 'heic-grid-peek-backdrop' });
        backdrop.addEventListener('pointerdown', event => {
            event.preventDefault();
            event.stopPropagation();
            this.closePeek(true);
        });
        const card = el.createDiv({ cls: 'heic-grid-peek-card' });

        const header = card.createDiv({ cls: 'heic-grid-peek-header' });
        const title = header.createSpan({ cls: 'heic-grid-peek-title' });
        title.setAttribute('title', item.name);
        const closeBtn = header.createEl('button', {
            cls: 'heic-grid-peek-close',
            attr: { type: 'button', 'aria-label': msg.gridPeekClose, title: msg.gridPeekClose }
        });
        try { setIcon(closeBtn.createSpan({ cls: 'heic-grid-peek-close-icon' }), 'x'); } catch { /* ignore */ }
        closeBtn.addEventListener('pointerdown', event => event.stopPropagation());
        closeBtn.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            this.closePeek(true);
        });

        const stage = card.createDiv({ cls: 'heic-grid-peek-stage' });
        const loader = stage.createDiv({ cls: 'heic-grid-peek-loader', text: msg.gridPeekLoading });
        const img = stage.createEl('img', { cls: 'heic-grid-peek-img is-hidden', attr: { alt: '', decoding: 'async' } });

        const footer = card.createDiv({ cls: 'heic-grid-peek-footer' });
        footer.createSpan({ cls: 'heic-grid-peek-hint', text: msg.gridPeekHint });
        const controls = footer.createDiv({ cls: 'heic-grid-peek-controls' });
        const makePeekBtn = (cls: string, icon: string | null, label: string, handler: () => void) => {
            const btn = controls.createEl('button', {
                cls: `heic-grid-peek-btn ${cls}`,
                attr: { type: 'button', 'aria-label': label, title: label }
            });
            if (icon) {
                try { setIcon(btn.createSpan({ cls: 'heic-grid-peek-btn-icon' }), icon); } catch { /* ignore */ }
            }
            btn.addEventListener('pointerdown', event => event.stopPropagation());
            btn.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                handler();
            });
            return btn;
        };
        makePeekBtn('heic-grid-peek-prev', 'chevron-left', msg.gridPeekPrev, () => this.peekStep(-1));
        makePeekBtn('heic-grid-peek-open', null, msg.gridPeekOpen, () => {
            const st = this.peekState;
            if (!st) return;
            const idx = st.index;
            this.closePeek(false);
            this.activateItem(idx);
        });
        makePeekBtn('heic-grid-peek-next', 'chevron-right', msg.gridPeekNext, () => this.peekStep(1));

        this.peekState = { el, card, img, loader, title, index, previousFocus };
        el.addClass('is-loading');
        this.showPeekIndex(index);
        // Move focus into the dialog for keyboard users (close button is first).
        try { closeBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
    }

    private peekStep(delta: number): void {
        const st = this.peekState;
        if (!st) return;
        const list = this.getPeekList();
        const n = list.length;
        if (n === 0) return;
        const pos = list.findIndex(it => it.originalIndex === st.index);
        const nextPos = pos < 0 ? 0 : ((pos + delta) % n + n) % n;
        this.showPeekIndex(list[nextPos].originalIndex);
    }

    private showPeekIndex(origIndex: number): void {
        const st = this.peekState;
        if (!st) return;
        const item = this.itemByOriginal.get(origIndex);
        if (!item) return;
        st.index = origIndex;
        const msg = this.messages;
        this.abortPeek();
        const controller = new AbortController();
        this.peekAbort = controller;
        const token = ++this.peekToken;

        // Clear the previous image before releasing any grid-owned URL.
        st.img.onload = null;
        st.img.onerror = null;
        st.img.removeAttribute('src');
        st.img.addClass('is-hidden');
        this.releasePeekOwned();

        st.title.setText(item.name);
        st.title.setAttribute('title', item.name);
        st.el.addClass('is-loading');
        st.el.removeClass('is-error');
        st.loader.setText(msg.gridPeekLoading);
        st.loader.removeClass('is-hidden');

        const stillCurrent = () => Boolean(this.peekState === st && token === this.peekToken && st.index === origIndex);
        let thumbLoaded = false;
        const showLoaded = () => {
            if (!stillCurrent()) return;
            st.img.removeClass('is-hidden');
            st.el.removeClass('is-loading');
            st.el.removeClass('is-error');
            st.loader.addClass('is-hidden');
        };
        const showError = (text: string) => {
            if (!stillCurrent()) return;
            st.img.onload = null;
            st.img.onerror = null;
            st.img.removeAttribute('src');
            st.img.addClass('is-hidden');
            st.el.removeClass('is-loading');
            st.el.addClass('is-error');
            st.loader.setText(text);
            st.loader.removeClass('is-hidden');
        };

        const actions = this.actions;
        const known = this.resolvedUrls.get(item.id) ?? item.initialThumbUrl;
        if (known) {
            const markThumbLoaded = () => {
                if (!stillCurrent()) return;
                thumbLoaded = true;
                showLoaded();
            };
            st.img.onload = markThumbLoaded;
            st.img.onerror = () => {
                if (!stillCurrent()) return;
                thumbLoaded = false;
                st.img.onload = null;
                st.img.onerror = null;
                st.img.removeAttribute('src');
                st.img.addClass('is-hidden');
                // If a real preview is still coming, keep its loading state; otherwise error.
                if (!actions) showError(msg.gridPeekPreviewError);
            };
            st.img.src = known;
            st.img.alt = item.name;
            if (st.img.complete && st.img.naturalWidth > 0) markThumbLoaded();
        }

        if (!actions) {
            if (!known) {
                st.loader.setText(msg.gridPeekEmpty);
            }
            return;
        }
        void this.enqueuePreview(() => {
            if (token !== this.peekToken) return Promise.resolve(null);
            return actions.resolvePreview(origIndex, controller.signal, !this.isMobile);
        }).then(res => {
            if (!stillCurrent()) {
                if (res && res.ownedByGrid && res.url.startsWith('blob:')) {
                    try { URL.revokeObjectURL(res.url); } catch { /* ignore */ }
                }
                return;
            }
            if (!res || !res.url) {
                if (thumbLoaded && st.img.getAttribute('src')) showLoaded();
                else showError(msg.gridPeekEmpty);
                return;
            }
            if (res.ownedByGrid) this.peekOwnedUrl = res.url;
            const fallbackSrc = thumbLoaded ? st.img.getAttribute('src') : null;

            // Mounts a URL and only reveals/hides loader on real load. On error of the
            // preview URL, tries the known thumbnail (also verified via load/error)
            // and surfaces an explicit error state if that also fails.
            const mountVerified = (url: string, allowFallback: boolean) => {
                const markLoaded = () => {
                    if (!stillCurrent()) return;
                    thumbLoaded = true;
                    showLoaded();
                };
                st.img.onload = markLoaded;
                st.img.onerror = () => {
                    if (!stillCurrent()) return;
                    if (allowFallback && fallbackSrc && url !== fallbackSrc) {
                        mountVerified(fallbackSrc, false);
                        return;
                    }
                    showError(msg.gridPeekPreviewError);
                };
                st.img.src = url;
                st.img.alt = item.name;
                if (st.img.complete && st.img.naturalWidth > 0) markLoaded();
            };

            if (!fallbackSrc || fallbackSrc !== res.url) {
                if (!thumbLoaded) {
                    st.el.addClass('is-loading');
                    st.loader.setText(msg.gridPeekLoading);
                    st.loader.removeClass('is-hidden');
                }
                st.el.removeClass('is-error');
            }
            mountVerified(res.url, true);
        }).catch(() => {
            if (!stillCurrent()) return;
            if (thumbLoaded && st.img.getAttribute('src')) {
                showLoaded();
                return;
            }
            showError(msg.gridPeekPreviewError);
        });
    }

    private closePeek(restoreFocus: boolean): void {
        const st = this.peekState;
        if (!st) return;
        this.peekState = null;
        this.peekToken++;
        this.abortPeek();
        st.img.onload = null;
        st.img.onerror = null;
        st.img.removeAttribute('src');
        st.el.remove();
        this.releasePeekOwned();
        if (restoreFocus) {
            const prev = st.previousFocus;
            if (prev && prev.isConnected && prev !== activeDocument.body) {
                try { prev.focus({ preventScroll: true }); } catch { /* ignore */ }
            } else {
                this.focusActiveTile();
            }
        }
    }

    /* ---- Hover Preview ---------------------------------------------------- */

    private scheduleHoverPreview(origIndex: number, tile: HTMLElement): void {
        this.cancelHoverPreview();
        if (!this.prefs.gridHoverPreview || this.isMobile) return;
        if (this.modalState || this.activeMenu || this.peekState || this.pureMode) return;
        if (typeof activeWindow.matchMedia !== 'function') return;
        try {
            if (!activeWindow.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
        } catch {
            return;
        }
        this.hoverTimer = window.setTimeout(() => {
            this.hoverTimer = null;
            if (!this.overlayEl || !tile.isConnected) return;
            this.showHoverPreview(origIndex, tile);
        }, 400);
    }

    private clearLongPress(): void {
        if (this.longPressTimer !== null) {
            window.clearTimeout(this.longPressTimer);
            this.longPressTimer = null;
        }
        this.longPressStart = null;
    }

    private cancelHoverPreview(): void {
        if (this.hoverTimer !== null) {
            window.clearTimeout(this.hoverTimer);
            this.hoverTimer = null;
        }
        this.hoverToken++;
        if (this.hoverAbort) {
            try { this.hoverAbort.abort(); } catch { /* ignore */ }
            this.hoverAbort = null;
        }
        this.hoverOrigIndex = null;
        if (this.hoverEl) {
            this.hoverEl.remove();
            this.hoverEl = null;
        }
        this.hoverImg = null;
        this.hoverNameEl = null;
        if (this.hoverOwnedUrl) {
            const owned = this.hoverOwnedUrl;
            this.hoverOwnedUrl = null;
            if (owned.startsWith('blob:')) {
                try { URL.revokeObjectURL(owned); } catch { /* ignore */ }
            }
        }
    }

    private showHoverPreview(origIndex: number, tile: HTMLElement): void {
        if (!this.overlayEl || !this.portalEl || !tile.isConnected) return;
        if (!this.prefs.gridHoverPreview || this.isMobile || this.modalState || this.activeMenu || this.peekState || this.pureMode) return;
        const item = this.itemByOriginal.get(origIndex);
        if (!item) return;
        this.cancelHoverPreview();
        const token = ++this.hoverToken;
        const el = this.portalEl.createDiv({ cls: 'heic-grid-hover-preview', attr: { 'aria-hidden': 'true' } });
        const img = el.createEl('img', { cls: 'heic-grid-hover-img', attr: { alt: '', decoding: 'async' } });
        const nameEl = el.createDiv({ cls: 'heic-grid-hover-name', text: item.name });
        this.hoverEl = el;
        this.hoverImg = img;
        this.hoverNameEl = nameEl;
        this.hoverOrigIndex = origIndex;
        const thumb = this.resolvedUrls.get(item.id) ?? item.initialThumbUrl;
        if (thumb) {
            img.src = thumb;
            el.removeClass('is-loading');
        } else {
            el.addClass('is-loading');
        }
        this.positionHoverPreview(tile);

        const actions = this.actions;
        if (!actions) return;
        const controller = new AbortController();
        this.hoverAbort = controller;
        void this.enqueuePreview(() => {
            if (token !== this.hoverToken) return Promise.resolve(null);
            return actions.resolvePreview(origIndex, controller.signal, false);
        }).then(res => {
            if (token !== this.hoverToken || !this.hoverEl) {
                if (res && res.ownedByGrid && res.url.startsWith('blob:')) {
                    try { URL.revokeObjectURL(res.url); } catch { /* ignore */ }
                }
                return;
            }
            if (!res || !res.url) return;
            if (res.ownedByGrid && this.hoverOwnedUrl !== res.url) {
                const old = this.hoverOwnedUrl;
                if (old && old.startsWith('blob:')) {
                    try { URL.revokeObjectURL(old); } catch { /* ignore */ }
                }
                this.hoverOwnedUrl = res.url;
            }
            if (this.hoverImg) this.hoverImg.src = res.url;
            this.hoverEl?.removeClass('is-loading');
        }).catch(() => {
            // Keep showing the thumbnail if the larger preview fails.
        });
    }

    private positionHoverPreview(tile: HTMLElement): void {
        const el = this.hoverEl;
        const overlay = this.overlayEl;
        if (!el || !overlay) return;
        const base = overlay.getBoundingClientRect();
        const vw = base.width || activeWindow.innerWidth;
        const vh = base.height || activeWindow.innerHeight;
        const r = tile.getBoundingClientRect();
        const w = el.offsetWidth || 280;
        const h = el.offsetHeight || 280;
        let left = r.right - base.left + 12;
        let top = r.top - base.top;
        if (left + w > vw - 8) left = r.left - base.left - w - 12;
        if (left < 8) left = Math.max(8, Math.min(vw - w - 8, r.left - base.left));
        if (top + h > vh - 8) top = vh - h - 8;
        if (top < 8) top = 8;
        el.style.left = `${Math.round(left)}px`;
        el.style.top = `${Math.round(top)}px`;
    }

    /* ---- Toast ------------------------------------------------------------ */

    private showToast(text: string): void {
        if (!text) return;
        const overlay = this.overlayEl;
        if (!overlay) return;
        if (!this.toastEl || !this.toastEl.isConnected) {
            this.toastEl = overlay.createDiv({ cls: 'heic-grid-toast', attr: { role: 'status', 'aria-live': 'polite' } });
        }
        this.toastEl.setText(text);
        this.toastEl.addClass('is-visible');
        if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
        this.toastTimer = window.setTimeout(() => {
            this.toastTimer = null;
            this.toastEl?.removeClass('is-visible');
        }, 2200);
    }


}
