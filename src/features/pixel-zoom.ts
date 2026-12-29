/**
 * Pure math & DOM helpers for 1:1 true device-pixel zoom in ImageLightbox.
 */

export interface OneToOneScaleParams {
    naturalWidth: number;
    naturalHeight: number;
    boxWidth: number;
    boxHeight: number;
    rotationDeg: number;
    devicePixelRatio: number;
    minScale?: number;
    maxScale?: number;
}

const DEFAULT_MIN_SCALE = 0.2;
const DEFAULT_MAX_SCALE = 8;

function normalizeRotation(rotationDeg: number): number {
    if (!Number.isFinite(rotationDeg)) return 0;
    return ((Math.round(rotationDeg) % 360) + 360) % 360;
}

function clamp(value: number, min: number, max: number): number {
    if (min > max) return min;
    return Math.min(max, Math.max(min, value));
}

/**
 * Computes the ImageLightbox `scale` multiplier such that 1 source image pixel
 * maps to 1 physical device pixel (`drawnCssPx = naturalPx / devicePixelRatio`),
 * accounting for `object-fit: contain` inside `(boxWidth, boxHeight)` and
 * 90°/270° rotation fit scaling.
 */
export function calculateOneToOneScale(params: OneToOneScaleParams): number {
    const {
        naturalWidth,
        naturalHeight,
        boxWidth,
        boxHeight,
        rotationDeg,
        devicePixelRatio,
        minScale = DEFAULT_MIN_SCALE,
        maxScale = DEFAULT_MAX_SCALE,
    } = params;

    if (
        !Number.isFinite(naturalWidth) ||
        !Number.isFinite(naturalHeight) ||
        !Number.isFinite(boxWidth) ||
        !Number.isFinite(boxHeight) ||
        naturalWidth <= 0 ||
        naturalHeight <= 0 ||
        boxWidth <= 0 ||
        boxHeight <= 0
    ) {
        return clamp(1, minScale, maxScale);
    }

    const safeDpr =
        Number.isFinite(devicePixelRatio) && devicePixelRatio > 0
            ? devicePixelRatio
            : 1;

    const containScale = Math.min(boxWidth / naturalWidth, boxHeight / naturalHeight);
    const rw = naturalWidth * containScale;
    const rh = naturalHeight * containScale;

    const normRot = normalizeRotation(rotationDeg);
    const swap = normRot === 90 || normRot === 270;
    const rotFit = swap ? Math.min(boxWidth / rh, boxHeight / rw) : 1;

    const baseEffectiveScale = containScale * rotFit;
    if (!Number.isFinite(baseEffectiveScale) || baseEffectiveScale <= 0) {
        return clamp(1, minScale, maxScale);
    }

    const rawScale = 1 / (safeDpr * baseEffectiveScale);
    return clamp(rawScale, minScale, maxScale);
}

/**
 * Checks whether `currentScale` is effectively at `oneToOneScale` within `tolerance`.
 */
export function isAtOneToOneScale(
    currentScale: number,
    oneToOneScale: number,
    tolerance = 0.04,
): boolean {
    if (!Number.isFinite(currentScale) || !Number.isFinite(oneToOneScale)) {
        return false;
    }
    const safeTol = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 0.04;
    return Math.abs(currentScale - oneToOneScale) <= safeTol + 1e-9;
}

/**
 * Convenience wrapper computing the 1:1 true pixel scale for live DOM elements.
 * Returns `null` if the image has not loaded or container dimensions are unavailable.
 */
export function computeOneToOneForElement(
    imgEl: HTMLImageElement,
    stageEl: HTMLElement,
    rotationDeg: number,
    minScale = DEFAULT_MIN_SCALE,
    maxScale = DEFAULT_MAX_SCALE,
): number | null {
    const nw = imgEl.naturalWidth;
    const nh = imgEl.naturalHeight;
    if (!Number.isFinite(nw) || !Number.isFinite(nh) || nw <= 0 || nh <= 0) {
        return null;
    }

    const win = typeof activeWindow !== 'undefined' ? activeWindow : window;
    const boxW = imgEl.clientWidth || stageEl.clientWidth || win.innerWidth || 0;
    const boxH = imgEl.clientHeight || stageEl.clientHeight || win.innerHeight || 0;
    if (boxW <= 0 || boxH <= 0) {
        return null;
    }

    const dpr = win.devicePixelRatio || 1;
    return calculateOneToOneScale({
        naturalWidth: nw,
        naturalHeight: nh,
        boxWidth: boxW,
        boxHeight: boxH,
        rotationDeg,
        devicePixelRatio: dpr,
        minScale,
        maxScale,
    });
}
