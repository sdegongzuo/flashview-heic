import { Platform, setIcon } from 'obsidian';

export interface AnnotateLabels {
    title: string;
    toolCrop: string;
    toolRect: string;
    toolArrow: string;
    toolPen: string;
    toolMosaic: string;
    applyCrop: string;
    resetCrop: string;
    undo: string;
    clear: string;
    copyImage: string;
    exportPng: string;
    exportJpg: string;
    close: string;
    copiedToast: string;
    cropAppliedToast: string;
    nothingToUndo: string;
    discardConfirm: string;
}

export interface AnnotateCallbacks {
    onCopyBlob: (blob: Blob) => Promise<void>;
    onExportBlob: (blob: Blob, mime: 'image/png' | 'image/jpeg') => Promise<void>;
    onToast: (msg: string) => void;
    onClose?: () => void;
}

type ToolKind = 'crop' | 'rect' | 'arrow' | 'pen' | 'mosaic';
type StrokeSize = 'S' | 'M' | 'L';

interface Point {
    x: number;
    y: number;
}

interface CropRect {
    x: number;
    y: number;
    w: number;
    h: number;
}

type AnnotationOp =
    | { type: 'rect'; x: number; y: number; w: number; h: number; color: string; lineWidth: number }
    | { type: 'arrow'; x1: number; y1: number; x2: number; y2: number; color: string; lineWidth: number }
    | { type: 'pen'; points: Point[]; color: string; lineWidth: number }
    | { type: 'mosaic'; points: Point[]; radius: number; blockSize: number };

type HistoryEntry =
    | { kind: 'op'; op: AnnotationOp }
    | { kind: 'crop'; prevCrop: CropRect | null; nextCrop: CropRect | null }
    | { kind: 'clear'; prevOps: AnnotationOp[]; prevActiveCrop: CropRect | null; prevPendingCrop: CropRect | null };

const MAX_CANVAS_EDGE_DESKTOP = 4096;
const MAX_CANVAS_EDGE_MOBILE = 2048;
const COLOR_PALETTE = ['#ff3b30', '#ffcc00', '#34c759', '#007aff', '#ffffff'] as const;
const STROKE_MULTIPLIER: Record<StrokeSize, number> = { S: 1.5, M: 3, L: 6 };
const MOSAIC_RADIUS_MULT: Record<StrokeSize, number> = { S: 8, M: 15, L: 26 };
const MIN_CROP_SIZE = 12;

function normalizeRotation(deg: number): number {
    if (!Number.isFinite(deg)) return 0;
    return ((Math.round(deg) % 360) + 360) % 360;
}

function normalizeRect(x1: number, y1: number, x2: number, y2: number): CropRect {
    const x = Math.min(x1, x2);
    const y = Math.min(y1, y2);
    return { x, y, w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

/**
 * Pure in-memory non-destructive crop & annotation overlay.
 * Bakes the current rotation into an offscreen base canvas (capped at 4096px max edge),
 * maintains a full undo history stack for both strokes and crops, and exports crisp
 * flattened PNG/JPEG blobs without ever mutating original vault files.
 */
export class AnnotateOverlay {
    private overlayEl: HTMLElement | null = null;
    private displayCanvas: HTMLCanvasElement | null = null;
    private displayCtx: CanvasRenderingContext2D | null = null;
    private applyCropBtn: HTMLButtonElement | null = null;
    private resetCropBtn: HTMLButtonElement | null = null;
    private undoBtn: HTMLButtonElement | null = null;
    private toolBtns = new Map<ToolKind, HTMLButtonElement>();
    private swatchBtns = new Map<string, HTMLButtonElement>();
    private sizeBtns = new Map<StrokeSize, HTMLButtonElement>();

    private baseCanvas: HTMLCanvasElement | null = null;
    private workingBaseCanvas: HTMLCanvasElement | null = null;
    private workingBaseCtx: CanvasRenderingContext2D | null = null;
    private baseW = 0;
    private baseH = 0;
    private baseUnit = 1;

    private activeTool: ToolKind = 'arrow';
    private activeColor: string = COLOR_PALETTE[0];
    private activeSize: StrokeSize = 'M';

    private activeCrop: CropRect | null = null;
    private pendingCrop: CropRect | null = null;
    private history: HistoryEntry[] = [];
    private ops: AnnotationOp[] = [];
    private draftOp: AnnotationOp | null = null;
    private mosaicStrokeCells: Set<string> | null = null;

    private dragging = false;
    private activePointerId: number | null = null;
    private dragStart: Point | null = null;
    private rafId: number | null = null;
    private busyExport = false;
    /** Timestamp until which a second Esc/× is required to discard edits. */
    private closeConfirmUntil = 0;
    private previousFocus: HTMLElement | null = null;

    constructor(
        private root: HTMLElement,
        private labels: AnnotateLabels,
        private callbacks: AnnotateCallbacks,
    ) {}

    public open(sourceImg: HTMLImageElement, rotationDeg: number): void {
        if (!sourceImg.naturalWidth || !sourceImg.naturalHeight) return;

        this.closeInternal(false);
        const active = activeDocument.activeElement as HTMLElement | null;
        this.previousFocus = active && active !== activeDocument.body && typeof active.focus === 'function' ? active : null;
        this.activeTool = 'arrow';
        this.activeColor = COLOR_PALETTE[0];
        this.activeSize = 'M';
        this.activeCrop = null;
        this.pendingCrop = null;
        this.history = [];
        this.ops = [];
        this.draftOp = null;
        this.mosaicStrokeCells = null;
        this.closeConfirmUntil = 0;

        this.initBaseCanvases(sourceImg, rotationDeg);
        this.buildDom();
        this.syncToolbarState();
        this.renderDisplay();
        try {
            this.overlayEl?.focus({ preventScroll: true });
        } catch {
            // Ignore focus errors.
        }
    }

    public close(): void {
        this.closeInternal(true);
    }

    public isOpen(): boolean {
        return this.overlayEl !== null;
    }

    public handleKeyDown(event: KeyboardEvent): boolean {
        if (!this.isOpen()) return false;
        const legacyKeyCode = (event as unknown as { keyCode?: number }).keyCode;
        if (event.isComposing || legacyKeyCode === 229) return false;

        if (event.key === 'Tab') {
            this.trapTabFocus(event);
            return true;
        }

        const mod = event.ctrlKey || event.metaKey;
        const lower = event.key.toLowerCase();

        if (mod && lower === 'z' && !event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            this.undo();
            return true;
        }

        if (event.key === 'Enter' && this.pendingCrop) {
            event.preventDefault();
            event.stopPropagation();
            this.applyPendingCrop();
            return true;
        }

        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            // Holding Esc must not count as the second press that discards edits.
            if (event.repeat) return true;
            if (this.pendingCrop) {
                this.pendingCrop = null;
                this.syncToolbarState();
                this.scheduleRender();
            } else {
                this.requestClose();
            }
            return true;
        }

        return false;
    }

    private closeInternal(notify: boolean): void {
        if (this.rafId !== null) {
            activeWindow.cancelAnimationFrame(this.rafId);
            this.rafId = null;
        }
        this.dragging = false;
        this.activePointerId = null;
        this.dragStart = null;
        this.draftOp = null;
        this.mosaicStrokeCells = null;
        this.pendingCrop = null;
        this.activeCrop = null;
        this.history = [];
        this.ops = [];
        this.closeConfirmUntil = 0;
        if (this.baseCanvas) {
            this.baseCanvas.width = 0;
            this.baseCanvas.height = 0;
            this.baseCanvas = null;
        }
        this.releaseWorkingBaseCanvas();
        if (this.displayCanvas) {
            this.displayCanvas.width = 0;
            this.displayCanvas.height = 0;
            this.displayCanvas = null;
        }
        this.displayCtx = null;
        this.applyCropBtn = null;
        this.resetCropBtn = null;
        this.undoBtn = null;
        this.toolBtns.clear();
        this.swatchBtns.clear();
        this.sizeBtns.clear();

        if (this.overlayEl) {
            this.overlayEl.remove();
            this.overlayEl = null;
        }
        const previous = this.previousFocus;
        this.previousFocus = null;
        if (previous?.isConnected) {
            try {
                previous.focus({ preventScroll: true });
            } catch {
                // Ignore focus errors if the trigger is gone.
            }
        }
        if (notify && this.callbacks.onClose) {
            this.callbacks.onClose();
        }
    }

    private initBaseCanvases(sourceImg: HTMLImageElement, rotationDeg: number): void {
        const nw = sourceImg.naturalWidth;
        const nh = sourceImg.naturalHeight;
        const normRot = normalizeRotation(rotationDeg);
        const swap = normRot === 90 || normRot === 270;

        const rotW = swap ? nh : nw;
        const rotH = swap ? nw : nh;
        const maxEdge = Platform.isMobileApp ? MAX_CANVAS_EDGE_MOBILE : MAX_CANVAS_EDGE_DESKTOP;
        const edgeScale = Math.min(1, maxEdge / Math.max(rotW, rotH));

        this.baseW = Math.max(1, Math.round(rotW * edgeScale));
        this.baseH = Math.max(1, Math.round(rotH * edgeScale));
        this.baseUnit = Math.max(1, Math.min(this.baseW, this.baseH) / 400);

        const base = activeDocument.createElement('canvas');
        base.width = this.baseW;
        base.height = this.baseH;
        const bctx = base.getContext('2d');
        if (bctx) {
            bctx.save();
            bctx.translate(this.baseW / 2, this.baseH / 2);
            bctx.rotate((normRot * Math.PI) / 180);
            const drawW = Math.round(nw * edgeScale);
            const drawH = Math.round(nh * edgeScale);
            bctx.drawImage(sourceImg, -drawW / 2, -drawH / 2, drawW, drawH);
            bctx.restore();
        }
        this.baseCanvas = base;
        this.releaseWorkingBaseCanvas();
    }

    private buildDom(): void {
        const overlay = this.root.createDiv({
            cls: 'heic-annotate-overlay',
            attr: { role: 'dialog', 'aria-modal': 'true', 'aria-label': this.labels.title, tabindex: '-1' }
        });
        this.overlayEl = overlay;

        const stopProp = (e: Event) => e.stopPropagation();
        overlay.addEventListener('pointerdown', stopProp);
        overlay.addEventListener('pointermove', stopProp);
        overlay.addEventListener('pointerup', stopProp);
        overlay.addEventListener('pointercancel', stopProp);
        overlay.addEventListener('click', stopProp);
        overlay.addEventListener('dblclick', stopProp);
        overlay.addEventListener('wheel', stopProp, { passive: false });

        // Top toolbar
        const bar = overlay.createDiv({ cls: 'heic-annotate-bar' });

        // Tool buttons
        const toolsGroup = bar.createDiv({ cls: 'heic-annotate-group' });
        this.addToolButton(toolsGroup, 'crop', 'crop', this.labels.toolCrop);
        this.addToolButton(toolsGroup, 'rect', 'square', this.labels.toolRect);
        this.addToolButton(toolsGroup, 'arrow', 'arrow-up-right', this.labels.toolArrow);
        this.addToolButton(toolsGroup, 'pen', 'pencil', this.labels.toolPen);
        this.addToolButton(toolsGroup, 'mosaic', 'grid-2x2', this.labels.toolMosaic);

        // Crop actions
        const cropGroup = bar.createDiv({ cls: 'heic-annotate-group heic-annotate-crop-actions' });
        this.applyCropBtn = cropGroup.createEl('button', {
            cls: 'heic-annotate-btn heic-annotate-btn-accent',
            text: this.labels.applyCrop,
            attr: { type: 'button', title: this.labels.applyCrop, 'aria-label': this.labels.applyCrop },
        });
        this.applyCropBtn.addEventListener('click', () => this.applyPendingCrop());

        this.resetCropBtn = cropGroup.createEl('button', {
            cls: 'heic-annotate-btn',
            text: this.labels.resetCrop,
            attr: { type: 'button', title: this.labels.resetCrop, 'aria-label': this.labels.resetCrop },
        });
        this.resetCropBtn.addEventListener('click', () => this.resetCrop());

        // Palette
        const paletteGroup = bar.createDiv({ cls: 'heic-annotate-group heic-annotate-palette' });
        for (const color of COLOR_PALETTE) {
            const swatch = paletteGroup.createEl('button', {
                cls: 'heic-annotate-swatch',
                attr: { type: 'button', 'aria-label': color, title: color },
            });
            swatch.setCssProps({ '--heic-swatch-color': color });
            swatch.addEventListener('click', () => {
                this.activeColor = color;
                this.syncToolbarState();
            });
            this.swatchBtns.set(color, swatch);
        }

        // Stroke sizes
        const sizeGroup = bar.createDiv({ cls: 'heic-annotate-group heic-annotate-sizes' });
        for (const size of ['S', 'M', 'L'] as StrokeSize[]) {
            const btn = sizeGroup.createEl('button', {
                cls: 'heic-annotate-btn heic-annotate-size-btn',
                text: size,
                attr: { type: 'button', 'aria-label': size, title: size },
            });
            btn.addEventListener('click', () => {
                this.activeSize = size;
                this.syncToolbarState();
            });
            this.sizeBtns.set(size, btn);
        }

        // History actions
        const historyGroup = bar.createDiv({ cls: 'heic-annotate-group' });
        this.undoBtn = historyGroup.createEl('button', {
            cls: 'heic-annotate-btn heic-annotate-icon-btn',
            attr: { type: 'button', title: this.labels.undo, 'aria-label': this.labels.undo },
        });
        setIcon(this.undoBtn, 'undo-2');
        this.undoBtn.addEventListener('click', () => this.undo());

        const clearBtn = historyGroup.createEl('button', {
            cls: 'heic-annotate-btn heic-annotate-icon-btn',
            attr: { type: 'button', title: this.labels.clear, 'aria-label': this.labels.clear },
        });
        setIcon(clearBtn, 'trash-2');
        clearBtn.addEventListener('click', () => this.clearAll());

        // Export & Close actions
        const exportGroup = bar.createDiv({ cls: 'heic-annotate-group' });
        const copyBtn = exportGroup.createEl('button', {
            cls: 'heic-annotate-btn heic-annotate-icon-btn',
            attr: { type: 'button', title: this.labels.copyImage, 'aria-label': this.labels.copyImage },
        });
        setIcon(copyBtn, 'copy');
        copyBtn.addEventListener('click', () => void this.handleCopy());

        const pngBtn = exportGroup.createEl('button', {
            cls: 'heic-annotate-btn',
            text: this.labels.exportPng,
            attr: { type: 'button', title: this.labels.exportPng, 'aria-label': this.labels.exportPng },
        });
        pngBtn.addEventListener('click', () => void this.handleExport('image/png'));

        const jpgBtn = exportGroup.createEl('button', {
            cls: 'heic-annotate-btn',
            text: this.labels.exportJpg,
            attr: { type: 'button', title: this.labels.exportJpg, 'aria-label': this.labels.exportJpg },
        });
        jpgBtn.addEventListener('click', () => void this.handleExport('image/jpeg'));

        const closeBtn = exportGroup.createEl('button', {
            cls: 'heic-annotate-btn heic-annotate-icon-btn heic-annotate-close',
            attr: { type: 'button', title: this.labels.close, 'aria-label': this.labels.close },
        });
        setIcon(closeBtn, 'x');
        closeBtn.addEventListener('click', () => this.requestClose());

        // Canvas workspace
        const wrap = overlay.createDiv({ cls: 'heic-annotate-canvas-wrap' });
        const canvas = wrap.createEl('canvas', { cls: 'heic-annotate-canvas' });
        this.displayCanvas = canvas;
        this.displayCtx = canvas.getContext('2d');
        this.attachCanvasInteractions(canvas);
    }

    private addToolButton(parent: HTMLElement, tool: ToolKind, iconName: string, label: string): void {
        const btn = parent.createEl('button', {
            cls: 'heic-annotate-btn heic-annotate-icon-btn',
            attr: { type: 'button', title: label, 'aria-label': label },
        });
        setIcon(btn, iconName);
        btn.addEventListener('click', () => {
            this.activeTool = tool;
            if (tool !== 'crop') {
                this.pendingCrop = null;
            }
            this.syncToolbarState();
            this.scheduleRender();
        });
        this.toolBtns.set(tool, btn);
    }

    private attachCanvasInteractions(canvas: HTMLCanvasElement): void {
        canvas.addEventListener('pointerdown', (event: PointerEvent) => {
            if (event.button !== 0 || !this.baseW || !this.baseH) return;
            event.preventDefault();
            event.stopPropagation();
            this.markEdited();

            const pt = this.clientToBasePoint(event.clientX, event.clientY);
            this.dragging = true;
            this.activePointerId = event.pointerId;
            this.dragStart = pt;

            try {
                canvas.setPointerCapture(event.pointerId);
            } catch {
                // Ignore unsupported capture targets.
            }

            if (this.activeTool === 'crop') {
                this.pendingCrop = { x: pt.x, y: pt.y, w: 0, h: 0 };
            } else if (this.activeTool === 'rect') {
                this.draftOp = {
                    type: 'rect',
                    x: pt.x,
                    y: pt.y,
                    w: 0,
                    h: 0,
                    color: this.activeColor,
                    lineWidth: STROKE_MULTIPLIER[this.activeSize] * this.baseUnit,
                };
            } else if (this.activeTool === 'arrow') {
                this.draftOp = {
                    type: 'arrow',
                    x1: pt.x,
                    y1: pt.y,
                    x2: pt.x,
                    y2: pt.y,
                    color: this.activeColor,
                    lineWidth: STROKE_MULTIPLIER[this.activeSize] * this.baseUnit,
                };
            } else if (this.activeTool === 'pen') {
                this.draftOp = {
                    type: 'pen',
                    points: [pt],
                    color: this.activeColor,
                    lineWidth: STROKE_MULTIPLIER[this.activeSize] * this.baseUnit,
                };
            } else if (this.activeTool === 'mosaic') {
                const radius = MOSAIC_RADIUS_MULT[this.activeSize] * this.baseUnit;
                const blockSize = Math.max(6, Math.round(radius * 0.65));
                const mosaicOp: AnnotationOp = {
                    type: 'mosaic',
                    points: [pt],
                    radius,
                    blockSize,
                };
                this.draftOp = mosaicOp;
                this.mosaicStrokeCells = new Set<string>();
                this.applyMosaicAtPoint(pt, radius, blockSize, this.mosaicStrokeCells);
            }

            this.scheduleRender();
        });

        canvas.addEventListener('pointermove', (event: PointerEvent) => {
            if (!this.dragging || event.pointerId !== this.activePointerId || !this.dragStart) return;
            event.preventDefault();
            event.stopPropagation();

            const pt = this.clientToBasePoint(event.clientX, event.clientY);

            if (this.activeTool === 'crop') {
                this.pendingCrop = normalizeRect(this.dragStart.x, this.dragStart.y, pt.x, pt.y);
            } else if (this.draftOp) {
                switch (this.draftOp.type) {
                    case 'rect': {
                        const r = normalizeRect(this.dragStart.x, this.dragStart.y, pt.x, pt.y);
                        this.draftOp.x = r.x;
                        this.draftOp.y = r.y;
                        this.draftOp.w = r.w;
                        this.draftOp.h = r.h;
                        break;
                    }
                    case 'arrow': {
                        this.draftOp.x2 = pt.x;
                        this.draftOp.y2 = pt.y;
                        break;
                    }
                    case 'pen': {
                        const last = this.draftOp.points[this.draftOp.points.length - 1];
                        if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 1.5) {
                            this.draftOp.points.push(pt);
                        }
                        break;
                    }
                    case 'mosaic': {
                        const last = this.draftOp.points[this.draftOp.points.length - 1];
                        const minStep = Math.max(4, this.draftOp.blockSize * 0.45);
                        if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= minStep) {
                            this.draftOp.points.push(pt);
                            if (this.mosaicStrokeCells) {
                                this.applyMosaicAtPoint(pt, this.draftOp.radius, this.draftOp.blockSize, this.mosaicStrokeCells);
                            }
                        }
                        break;
                    }
                }
            }

            this.scheduleRender();
        });

        const finishDrag = (event: PointerEvent) => {
            if (!this.dragging || event.pointerId !== this.activePointerId) return;
            event.stopPropagation();
            this.dragging = false;
            this.activePointerId = null;
            this.dragStart = null;
            this.mosaicStrokeCells = null;

            try {
                if (canvas.hasPointerCapture(event.pointerId)) {
                    canvas.releasePointerCapture(event.pointerId);
                }
            } catch {
                // Ignore capture release errors.
            }

            if (this.activeTool === 'crop') {
                if (this.pendingCrop && (this.pendingCrop.w < MIN_CROP_SIZE || this.pendingCrop.h < MIN_CROP_SIZE)) {
                    this.pendingCrop = null;
                }
            } else if (this.draftOp) {
                if (this.isMeaningfulOp(this.draftOp)) {
                    this.ops.push(this.draftOp);
                    this.history.push({ kind: 'op', op: this.draftOp });
                } else if (this.draftOp.type === 'mosaic') {
                    this.rebuildWorkingBaseCanvas();
                }
                this.draftOp = null;
            }

            this.syncToolbarState();
            this.scheduleRender();
        };

        canvas.addEventListener('pointerup', finishDrag);
        canvas.addEventListener('pointercancel', finishDrag);
    }

    private isMeaningfulOp(op: AnnotationOp): boolean {
        switch (op.type) {
            case 'rect':
                return op.w >= 3 || op.h >= 3;
            case 'arrow':
                return Math.hypot(op.x2 - op.x1, op.y2 - op.y1) >= 4;
            case 'pen':
                return op.points.length >= 2;
            case 'mosaic':
                return op.points.length >= 1;
        }
    }

    private getCurrentCropBounds(): CropRect {
        if (this.activeCrop) return this.activeCrop;
        return { x: 0, y: 0, w: this.baseW, h: this.baseH };
    }

    private clientToBasePoint(clientX: number, clientY: number): Point {
        if (!this.displayCanvas) return { x: 0, y: 0 };
        const rect = this.displayCanvas.getBoundingClientRect();
        const bounds = this.getCurrentCropBounds();
        if (rect.width <= 0 || rect.height <= 0) {
            return { x: bounds.x, y: bounds.y };
        }
        const relX = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        const relY = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
        return {
            x: bounds.x + relX * bounds.w,
            y: bounds.y + relY * bounds.h,
        };
    }

    private ensureWorkingBaseCanvas(): boolean {
        if (this.workingBaseCanvas && this.workingBaseCtx) return true;
        if (!this.baseCanvas) return false;
        const working = activeDocument.createElement('canvas');
        working.width = this.baseW;
        working.height = this.baseH;
        const wctx = working.getContext('2d');
        if (!wctx) {
            working.width = 0;
            working.height = 0;
            return false;
        }
        wctx.drawImage(this.baseCanvas, 0, 0);
        this.workingBaseCanvas = working;
        this.workingBaseCtx = wctx;
        return true;
    }

    private releaseWorkingBaseCanvas(): void {
        if (this.workingBaseCanvas) {
            this.workingBaseCanvas.width = 0;
            this.workingBaseCanvas.height = 0;
        }
        this.workingBaseCanvas = null;
        this.workingBaseCtx = null;
    }

    private applyMosaicAtPoint(pt: Point, radius: number, blockSize: number, painted: Set<string>): void {
        if (!this.ensureWorkingBaseCanvas()) return;
        const wctx = this.workingBaseCtx;
        const bctx = this.baseCanvas?.getContext('2d');
        if (!wctx || !bctx) return;

        const w = this.baseW;
        const h = this.baseH;
        const minBx = Math.max(0, Math.floor((pt.x - radius) / blockSize));
        const maxBx = Math.min(Math.floor((w - 1) / blockSize), Math.floor((pt.x + radius) / blockSize));
        const minBy = Math.max(0, Math.floor((pt.y - radius) / blockSize));
        const maxBy = Math.min(Math.floor((h - 1) / blockSize), Math.floor((pt.y + radius) / blockSize));
        const rSq = (radius + blockSize * 0.5) * (radius + blockSize * 0.5);

        for (let by = minBy; by <= maxBy; by++) {
            for (let bx = minBx; bx <= maxBx; bx++) {
                const key = `${bx},${by}`;
                if (painted.has(key)) continue;

                const px = bx * blockSize;
                const py = by * blockSize;
                const bw = Math.min(blockSize, w - px);
                const bh = Math.min(blockSize, h - py);
                const cx = px + bw / 2;
                const cy = py + bh / 2;
                const dx = cx - pt.x;
                const dy = cy - pt.y;
                if (dx * dx + dy * dy > rSq) continue;

                painted.add(key);

                let blockData: Uint8ClampedArray;
                try {
                    blockData = bctx.getImageData(px, py, bw, bh).data;
                } catch {
                    continue;
                }
                let sumR = 0;
                let sumG = 0;
                let sumB = 0;
                let sumA = 0;
                const count = bw * bh;
                for (let idx = 0; idx < blockData.length; idx += 4) {
                    sumR += blockData[idx];
                    sumG += blockData[idx + 1];
                    sumB += blockData[idx + 2];
                    sumA += blockData[idx + 3];
                }
                if (count > 0) {
                    const avgR = Math.round(sumR / count);
                    const avgG = Math.round(sumG / count);
                    const avgB = Math.round(sumB / count);
                    const avgA = (sumA / count / 255).toFixed(3);
                    wctx.fillStyle = `rgba(${avgR},${avgG},${avgB},${avgA})`;
                    wctx.fillRect(px, py, bw, bh);
                }
            }
        }
    }

    private rebuildWorkingBaseCanvas(): void {
        if (!this.ops.some(op => op.type === 'mosaic')) {
            this.releaseWorkingBaseCanvas();
            return;
        }
        if (!this.baseCanvas || !this.ensureWorkingBaseCanvas() || !this.workingBaseCtx) return;
        this.workingBaseCtx.clearRect(0, 0, this.baseW, this.baseH);
        this.workingBaseCtx.drawImage(this.baseCanvas, 0, 0);

        for (const op of this.ops) {
            if (op.type !== 'mosaic') continue;
            const cells = new Set<string>();
            for (const pt of op.points) {
                this.applyMosaicAtPoint(pt, op.radius, op.blockSize, cells);
            }
        }
    }

    private scheduleRender(): void {
        if (this.rafId !== null) return;
        this.rafId = activeWindow.requestAnimationFrame(() => {
            this.rafId = null;
            this.renderDisplay();
        });
    }

    private renderDisplay(): void {
        const canvas = this.displayCanvas;
        const ctx = this.displayCtx;
        const working = this.workingBaseCanvas ?? this.baseCanvas;
        if (!canvas || !ctx || !working) return;

        const bounds = this.getCurrentCropBounds();
        const rect = canvas.getBoundingClientRect();
        const dpr = Math.min(2, activeWindow.devicePixelRatio || 1);
        const maxDisplayW = rect.width > 16 ? Math.ceil(rect.width * dpr) : bounds.w;
        const maxDisplayH = rect.height > 16 ? Math.ceil(rect.height * dpr) : bounds.h;
        const dispScale = Math.min(1, maxDisplayW / Math.max(1, bounds.w), maxDisplayH / Math.max(1, bounds.h));
        const cw = Math.max(1, Math.round(bounds.w * dispScale));
        const ch = Math.max(1, Math.round(bounds.h * dispScale));
        if (canvas.width !== cw || canvas.height !== ch) {
            canvas.width = cw;
            canvas.height = ch;
        }

        ctx.save();
        ctx.clearRect(0, 0, cw, ch);
        ctx.scale(cw / Math.max(1, bounds.w), ch / Math.max(1, bounds.h));
        ctx.drawImage(working, bounds.x, bounds.y, bounds.w, bounds.h, 0, 0, bounds.w, bounds.h);

        ctx.save();
        ctx.translate(-bounds.x, -bounds.y);
        for (const op of this.ops) {
            this.drawVectorOp(ctx, op);
        }
        if (this.draftOp && this.draftOp.type !== 'mosaic') {
            this.drawVectorOp(ctx, this.draftOp);
        }
        ctx.restore();

        if (this.pendingCrop) {
            this.drawCropOverlay(ctx, bounds, this.pendingCrop);
        }
        ctx.restore();
    }

    private drawVectorOp(ctx: CanvasRenderingContext2D, op: AnnotationOp): void {
        if (op.type === 'mosaic') return;

        ctx.save();
        ctx.strokeStyle = op.color;
        ctx.fillStyle = op.color;
        ctx.lineWidth = op.lineWidth;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        if (op.type === 'rect') {
            const radius = Math.min(op.lineWidth * 2, Math.abs(op.w) / 4, Math.abs(op.h) / 4);
            this.strokeRoundedRect(ctx, op.x, op.y, op.w, op.h, radius);
        } else if (op.type === 'arrow') {
            const angle = Math.atan2(op.y2 - op.y1, op.x2 - op.x1);
            const len = Math.hypot(op.x2 - op.x1, op.y2 - op.y1);
            const headLen = Math.min(len * 0.6, Math.max(op.lineWidth * 3.8, 12));
            const lineEndX = op.x2 - Math.cos(angle) * headLen * 0.55;
            const lineEndY = op.y2 - Math.sin(angle) * headLen * 0.55;

            ctx.beginPath();
            ctx.moveTo(op.x1, op.y1);
            ctx.lineTo(lineEndX, lineEndY);
            ctx.stroke();

            ctx.beginPath();
            ctx.moveTo(op.x2, op.y2);
            ctx.lineTo(
                op.x2 - headLen * Math.cos(angle - Math.PI / 6),
                op.y2 - headLen * Math.sin(angle - Math.PI / 6),
            );
            ctx.lineTo(
                op.x2 - headLen * Math.cos(angle + Math.PI / 6),
                op.y2 - headLen * Math.sin(angle + Math.PI / 6),
            );
            ctx.closePath();
            ctx.fill();
        } else if (op.type === 'pen' && op.points.length > 0) {
            ctx.beginPath();
            ctx.moveTo(op.points[0].x, op.points[0].y);
            for (let i = 1; i < op.points.length; i++) {
                ctx.lineTo(op.points[i].x, op.points[i].y);
            }
            ctx.stroke();
        }

        ctx.restore();
    }

    private strokeRoundedRect(
        ctx: CanvasRenderingContext2D,
        x: number,
        y: number,
        w: number,
        h: number,
        radius: number,
    ): void {
        const r = Math.max(0, Math.min(radius, w / 2, h / 2));
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + w - r, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + r);
        ctx.lineTo(x + w, y + h - r);
        ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
        ctx.lineTo(x + r, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - r);
        ctx.lineTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.closePath();
        ctx.stroke();
    }

    private drawCropOverlay(ctx: CanvasRenderingContext2D, bounds: CropRect, crop: CropRect): void {
        const cx = crop.x - bounds.x;
        const cy = crop.y - bounds.y;
        const cw = crop.w;
        const ch = crop.h;

        ctx.save();
        // Dim outside region using evenodd path
        ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
        ctx.beginPath();
        ctx.rect(0, 0, bounds.w, bounds.h);
        ctx.rect(cx, cy, cw, ch);
        ctx.fill('evenodd');

        if (cw > 2 && ch > 2) {
            const borderW = Math.max(1.5, this.baseUnit * 0.9);
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = borderW;
            ctx.strokeRect(cx, cy, cw, ch);

            // Subtle rule-of-thirds guides
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
            ctx.lineWidth = Math.max(1, borderW * 0.5);
            ctx.beginPath();
            ctx.moveTo(cx + cw / 3, cy);
            ctx.lineTo(cx + cw / 3, cy + ch);
            ctx.moveTo(cx + (2 * cw) / 3, cy);
            ctx.lineTo(cx + (2 * cw) / 3, cy + ch);
            ctx.moveTo(cx, cy + ch / 3);
            ctx.lineTo(cx + cw, cy + ch / 3);
            ctx.moveTo(cx, cy + (2 * ch) / 3);
            ctx.lineTo(cx + cw, cy + (2 * ch) / 3);
            ctx.stroke();

            // Corner L handles
            const arm = Math.min(20 * this.baseUnit * 0.6, cw / 3, ch / 3);
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = Math.max(3, borderW * 2);
            ctx.beginPath();
            // Top-left
            ctx.moveTo(cx, cy + arm);
            ctx.lineTo(cx, cy);
            ctx.lineTo(cx + arm, cy);
            // Top-right
            ctx.moveTo(cx + cw - arm, cy);
            ctx.lineTo(cx + cw, cy);
            ctx.lineTo(cx + cw, cy + arm);
            // Bottom-left
            ctx.moveTo(cx, cy + ch - arm);
            ctx.lineTo(cx, cy + ch);
            ctx.lineTo(cx + arm, cy + ch);
            // Bottom-right
            ctx.moveTo(cx + cw - arm, cy + ch);
            ctx.lineTo(cx + cw, cy + ch);
            ctx.lineTo(cx + cw, cy + ch - arm);
            ctx.stroke();
        }
        ctx.restore();
    }

    private applyPendingCrop(): void {
        if (!this.pendingCrop || this.pendingCrop.w < MIN_CROP_SIZE || this.pendingCrop.h < MIN_CROP_SIZE) {
            return;
        }
        const prevCrop = this.activeCrop ? { ...this.activeCrop } : null;
        const nextCrop: CropRect = {
            x: Math.round(this.pendingCrop.x),
            y: Math.round(this.pendingCrop.y),
            w: Math.round(this.pendingCrop.w),
            h: Math.round(this.pendingCrop.h),
        };
        this.markEdited();
        this.activeCrop = nextCrop;
        this.pendingCrop = null;
        this.history.push({ kind: 'crop', prevCrop, nextCrop });
        this.syncToolbarState();
        this.scheduleRender();
        this.callbacks.onToast(this.labels.cropAppliedToast);
    }

    private resetCrop(): void {
        if (!this.activeCrop && !this.pendingCrop) return;
        if (this.pendingCrop) {
            this.pendingCrop = null;
        }
        if (this.activeCrop) {
            this.markEdited();
            const prevCrop = { ...this.activeCrop };
            this.activeCrop = null;
            this.history.push({ kind: 'crop', prevCrop, nextCrop: null });
        }
        this.syncToolbarState();
        this.scheduleRender();
    }

    private undo(): void {
        if (this.pendingCrop) {
            this.markEdited();
            this.pendingCrop = null;
            this.syncToolbarState();
            this.scheduleRender();
            return;
        }
        const last = this.history.pop();
        if (!last) {
            this.callbacks.onToast(this.labels.nothingToUndo);
            return;
        }

        this.markEdited();
        if (last.kind === 'crop') {
            this.activeCrop = last.prevCrop ? { ...last.prevCrop } : null;
        } else if (last.kind === 'clear') {
            this.ops = last.prevOps.slice();
            this.activeCrop = last.prevActiveCrop ? { ...last.prevActiveCrop } : null;
            this.pendingCrop = last.prevPendingCrop ? { ...last.prevPendingCrop } : null;
            this.rebuildWorkingBaseCanvas();
        } else {
            const idx = this.ops.lastIndexOf(last.op);
            if (idx >= 0) {
                this.ops.splice(idx, 1);
            }
            if (last.op.type === 'mosaic') {
                this.rebuildWorkingBaseCanvas();
            }
        }
        this.syncToolbarState();
        this.scheduleRender();
    }

    private clearAll(): void {
        if (this.ops.length === 0 && !this.activeCrop && !this.pendingCrop) return;
        this.markEdited();
        // Keep a snapshot so Clear can be undone with Ctrl/Cmd+Z like any other edit.
        this.history.push({
            kind: 'clear',
            prevOps: this.ops.slice(),
            prevActiveCrop: this.activeCrop ? { ...this.activeCrop } : null,
            prevPendingCrop: this.pendingCrop ? { ...this.pendingCrop } : null,
        });
        this.pendingCrop = null;
        this.activeCrop = null;
        this.ops = [];
        this.rebuildWorkingBaseCanvas();
        this.syncToolbarState();
        this.scheduleRender();
    }

    /** Esc / × ask for a second press when there are edits to discard; public close() stays immediate. */
    public requestClose(): boolean {
        if (this.history.length === 0 || Date.now() <= this.closeConfirmUntil) {
            this.close();
            return true;
        }
        this.closeConfirmUntil = Date.now() + 2500;
        this.callbacks.onToast(this.labels.discardConfirm);
        return false;
    }

    /** Any new edit cancels a pending discard confirmation. */
    private markEdited(): void {
        this.closeConfirmUntil = 0;
    }

    private trapTabFocus(event: KeyboardEvent): void {
        event.preventDefault();
        event.stopPropagation();
        const overlay = this.overlayEl;
        if (!overlay) return;
        const focusables = Array.from(overlay.querySelectorAll<HTMLElement>(
            'button:not([disabled]):not(.is-hidden), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )).filter(el => el !== overlay && !el.hasAttribute('disabled'));
        if (focusables.length === 0) {
            try {
                overlay.focus({ preventScroll: true });
            } catch {
                // Ignore focus errors.
            }
            return;
        }
        const active = activeDocument.activeElement as HTMLElement | null;
        const index = active ? focusables.indexOf(active) : -1;
        const nextIndex = event.shiftKey
            ? (index <= 0 ? focusables.length - 1 : index - 1)
            : (index === -1 || index === focusables.length - 1 ? 0 : index + 1);
        try {
            focusables[nextIndex].focus({ preventScroll: true });
        } catch {
            // Ignore focus errors.
        }
    }

    private syncToolbarState(): void {
        for (const [tool, btn] of this.toolBtns.entries()) {
            const active = tool === this.activeTool;
            btn.toggleClass('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        }
        for (const [color, btn] of this.swatchBtns.entries()) {
            const active = color === this.activeColor;
            btn.toggleClass('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        }
        for (const [size, btn] of this.sizeBtns.entries()) {
            const active = size === this.activeSize;
            btn.toggleClass('is-active', active);
            btn.setAttribute('aria-pressed', String(active));
        }
        if (this.applyCropBtn) {
            const canApply = Boolean(this.pendingCrop && this.pendingCrop.w >= MIN_CROP_SIZE && this.pendingCrop.h >= MIN_CROP_SIZE);
            this.applyCropBtn.toggleClass('is-hidden', !canApply);
        }
        if (this.resetCropBtn) {
            this.resetCropBtn.toggleClass('is-hidden', !this.activeCrop);
        }
        if (this.undoBtn) {
            this.undoBtn.disabled = this.history.length === 0 && !this.pendingCrop;
        }
    }

    private async renderFlattenedBlob(mime: 'image/png' | 'image/jpeg'): Promise<Blob | null> {
        const base = this.workingBaseCanvas ?? this.baseCanvas;
        if (!base) return null;
        const bounds = this.getCurrentCropBounds();
        const outW = Math.max(1, Math.round(bounds.w));
        const outH = Math.max(1, Math.round(bounds.h));

        const out = activeDocument.createElement('canvas');
        out.width = outW;
        out.height = outH;
        try {
            const ctx = out.getContext('2d');
            if (!ctx) return null;

            if (mime === 'image/jpeg') {
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, outW, outH);
            }
            ctx.drawImage(base, bounds.x, bounds.y, bounds.w, bounds.h, 0, 0, outW, outH);
            ctx.save();
            ctx.translate(-bounds.x, -bounds.y);
            for (const op of this.ops) {
                this.drawVectorOp(ctx, op);
            }
            ctx.restore();

            const quality = mime === 'image/jpeg' ? 0.92 : undefined;
            return await new Promise<Blob | null>((resolve) => {
                out.toBlob((blob) => resolve(blob), mime, quality);
            });
        } finally {
            out.width = 0;
            out.height = 0;
        }
    }

    private async handleCopy(): Promise<void> {
        if (this.busyExport) return;
        this.busyExport = true;
        try {
            const blob = await this.renderFlattenedBlob('image/png');
            if (!blob) return;
            await this.callbacks.onCopyBlob(blob);
            this.callbacks.onToast(this.labels.copiedToast);
        } finally {
            this.busyExport = false;
        }
    }

    private async handleExport(mime: 'image/png' | 'image/jpeg'): Promise<void> {
        if (this.busyExport) return;
        this.busyExport = true;
        try {
            const blob = await this.renderFlattenedBlob(mime);
            if (!blob) return;
            await this.callbacks.onExportBlob(blob, mime);
        } finally {
            this.busyExport = false;
        }
    }
}
