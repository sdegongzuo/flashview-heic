export interface MinimapState {
    src: string;
    naturalWidth: number;
    naturalHeight: number;
    stageWidth: number;
    stageHeight: number;
    boxWidth: number;
    boxHeight: number;
    scale: number;
    rotation: number;
    tx: number;
    ty: number;
    chromeHidden: boolean;
}

const MINIMAP_MAX_W = 136;
const MINIMAP_MAX_H = 104;
const MINIMAP_ZOOM_THRESHOLD = 1.75;

/**
 * Interactive zoom minimap thumbnail pinned to bottom-right of the lightbox stage.
 * Displays the current visible viewport inside the zoomed/rotated image and supports
 * click-or-drag navigation directly calling `onPanTo(tx, ty)`.
 */
export class ZoomMinimap {
    private el: HTMLElement;
    private imgEl: HTMLImageElement;
    private viewportEl: HTMLElement;
    private currentSrc = '';
    private dragging = false;
    private activePointerId: number | null = null;
    private lastState: MinimapState | null = null;

    private onPointerDown = (event: PointerEvent) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        this.dragging = true;
        this.activePointerId = event.pointerId;
        this.el.addClass('is-dragging');
        try {
            this.el.setPointerCapture(event.pointerId);
        } catch {
            // Ignore unsupported capture targets.
        }
        this.panToClientPoint(event.clientX, event.clientY);
    };

    private onPointerMove = (event: PointerEvent) => {
        if (!this.dragging || event.pointerId !== this.activePointerId) return;
        event.preventDefault();
        event.stopPropagation();
        this.panToClientPoint(event.clientX, event.clientY);
    };

    private onPointerUp = (event: PointerEvent) => {
        if (!this.dragging || event.pointerId !== this.activePointerId) return;
        event.stopPropagation();
        this.dragging = false;
        this.activePointerId = null;
        this.el.removeClass('is-dragging');
        try {
            if (this.el.hasPointerCapture(event.pointerId)) {
                this.el.releasePointerCapture(event.pointerId);
            }
        } catch {
            // Ignore capture release errors.
        }
    };

    private stopEvent = (event: Event) => {
        event.stopPropagation();
    };

    constructor(
        stageEl: HTMLElement,
        private onPanTo: (tx: number, ty: number) => void,
    ) {
        this.el = stageEl.createDiv({ cls: 'heic-minimap' });
        this.imgEl = this.el.createEl('img', {
            cls: 'heic-minimap-img',
            attr: { alt: '', draggable: 'false' },
        });
        this.viewportEl = this.el.createDiv({ cls: 'heic-minimap-viewport' });

        this.el.addEventListener('pointerdown', this.onPointerDown);
        this.el.addEventListener('pointermove', this.onPointerMove);
        this.el.addEventListener('pointerup', this.onPointerUp);
        this.el.addEventListener('pointercancel', this.onPointerUp);
        this.el.addEventListener('click', this.stopEvent);
        this.el.addEventListener('dblclick', this.stopEvent);
        this.el.addEventListener('wheel', this.stopEvent, { passive: false });
    }

    public update(state: MinimapState): void {
        this.lastState = state;
        const visible =
            !state.chromeHidden &&
            state.scale >= MINIMAP_ZOOM_THRESHOLD &&
            state.naturalWidth > 0 &&
            state.naturalHeight > 0 &&
            state.boxWidth > 0 &&
            state.boxHeight > 0 &&
            Boolean(state.src);

        this.el.toggleClass('is-visible', visible);
        if (!visible) return;

        if (state.src !== this.currentSrc) {
            this.currentSrc = state.src;
            this.imgEl.src = state.src;
        }

        const normRot = ((Math.round(state.rotation) % 360) + 360) % 360;
        const swap = normRot === 90 || normRot === 270;
        const dispW = swap ? state.naturalHeight : state.naturalWidth;
        const dispH = swap ? state.naturalWidth : state.naturalHeight;
        const mmFit = Math.min(MINIMAP_MAX_W / dispW, MINIMAP_MAX_H / dispH);
        const mmW = Math.max(24, Math.round(dispW * mmFit));
        const mmH = Math.max(24, Math.round(dispH * mmFit));

        const containScale = Math.min(state.boxWidth / state.naturalWidth, state.boxHeight / state.naturalHeight);
        const rw = state.naturalWidth * containScale;
        const rh = state.naturalHeight * containScale;
        const rotFit = swap ? Math.min(state.boxWidth / rh, state.boxHeight / rw) : 1;
        const effScale = state.scale * rotFit;
        const drawnW = (swap ? rh : rw) * effScale;
        const drawnH = (swap ? rw : rh) * effScale;

        if (drawnW <= 0 || drawnH <= 0) return;

        const viewW = state.stageWidth > 0 ? state.stageWidth : state.boxWidth;
        const viewH = state.stageHeight > 0 ? state.stageHeight : state.boxHeight;

        const u0 = clamp01(0.5 - (viewW / 2 + state.tx) / drawnW);
        const u1 = clamp01(0.5 + (viewW / 2 - state.tx) / drawnW);
        const v0 = clamp01(0.5 - (viewH / 2 + state.ty) / drawnH);
        const v1 = clamp01(0.5 + (viewH / 2 - state.ty) / drawnH);

        this.el.setCssProps({
            '--heic-mm-w': `${mmW}px`,
            '--heic-mm-h': `${mmH}px`,
            '--heic-mm-img-w': `${swap ? mmH : mmW}px`,
            '--heic-mm-img-h': `${swap ? mmW : mmH}px`,
            '--heic-mm-rot': `${normRot}deg`,
            '--heic-mm-vx': `${(u0 * 100).toFixed(2)}%`,
            '--heic-mm-vy': `${(v0 * 100).toFixed(2)}%`,
            '--heic-mm-vw': `${(Math.max(0, u1 - u0) * 100).toFixed(2)}%`,
            '--heic-mm-vh': `${(Math.max(0, v1 - v0) * 100).toFixed(2)}%`,
        });
    }

    public dispose(): void {
        this.el.removeEventListener('pointerdown', this.onPointerDown);
        this.el.removeEventListener('pointermove', this.onPointerMove);
        this.el.removeEventListener('pointerup', this.onPointerUp);
        this.el.removeEventListener('pointercancel', this.onPointerUp);
        this.el.removeEventListener('click', this.stopEvent);
        this.el.removeEventListener('dblclick', this.stopEvent);
        this.el.removeEventListener('wheel', this.stopEvent);
        this.el.remove();
        this.lastState = null;
    }

    private panToClientPoint(clientX: number, clientY: number): void {
        const state = this.lastState;
        if (!state || state.naturalWidth <= 0 || state.naturalHeight <= 0) return;

        const rect = this.el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;

        const nx = clamp01((clientX - rect.left) / rect.width);
        const ny = clamp01((clientY - rect.top) / rect.height);

        const normRot = ((Math.round(state.rotation) % 360) + 360) % 360;
        const swap = normRot === 90 || normRot === 270;
        const containScale = Math.min(state.boxWidth / state.naturalWidth, state.boxHeight / state.naturalHeight);
        const rw = state.naturalWidth * containScale;
        const rh = state.naturalHeight * containScale;
        const rotFit = swap ? Math.min(state.boxWidth / rh, state.boxHeight / rw) : 1;
        const effScale = state.scale * rotFit;
        const drawnW = (swap ? rh : rw) * effScale;
        const drawnH = (swap ? rw : rh) * effScale;

        const maxTx = Math.max(0, (drawnW - state.boxWidth) / 2);
        const maxTy = Math.max(0, (drawnH - state.boxHeight) / 2);
        const rawTx = (0.5 - nx) * drawnW;
        const rawTy = (0.5 - ny) * drawnH;
        const tx = Math.max(-maxTx, Math.min(maxTx, rawTx));
        const ty = Math.max(-maxTy, Math.min(maxTy, rawTy));
        this.onPanTo(tx, ty);
    }
}

function clamp01(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(1, value));
}
