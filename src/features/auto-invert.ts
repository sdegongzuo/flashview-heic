/**
 * Heuristic for "white screenshot" detection used by the dark-mode auto-invert
 * feature. Sampling a tiny 24x24 copy of the image keeps this effectively free.
 */

export const AUTO_INVERT_SAMPLE_SIZE = 24;
const OPAQUE_MIN_ALPHA = 128;
const NEUTRAL_LIGHT_MIN = 220;
const NEUTRAL_MAX_CHROMA = 24;
const MIN_LIGHT_RATIO = 0.6;
const MIN_AVG_LUMINANCE = 210;

export function isMostlyLightPixels(data: ArrayLike<number>): boolean {
    let opaque = 0;
    let light = 0;
    let sumLum = 0;
    for (let i = 0; i + 3 < data.length; i += 4) {
        const a = data[i + 3];
        if (a < OPAQUE_MIN_ALPHA) continue;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        opaque++;
        sumLum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        if (min >= NEUTRAL_LIGHT_MIN && max - min <= NEUTRAL_MAX_CHROMA) {
            light++;
        }
    }
    if (opaque < 16) return false;
    return light / opaque >= MIN_LIGHT_RATIO && sumLum / opaque >= MIN_AVG_LUMINANCE;
}

/**
 * Samples an already-loaded image/canvas onto a tiny canvas and classifies it.
 * Cross-origin images that taint the canvas are reported as "not light".
 */
export type AutoInvertCacheMode = 'preview' | 'full' | 'image';

/** Cache key separating preview samples from full-resolution samples of the same source. */
export function autoInvertCacheKey(rawKey: string, mode: AutoInvertCacheMode): string {
    const trimmed = rawKey.trim();
    return trimmed ? `heic:${mode}:${trimmed}` : '';
}

/** Returns null when the source could not be sampled (tainted canvas, decode failure, ...). */
export function isMostlyLightSource(
    source: CanvasImageSource,
    width: number,
    height: number,
    doc: Document
): boolean | null {
    try {
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
        const canvas = doc.createElement('canvas');
        canvas.width = AUTO_INVERT_SAMPLE_SIZE;
        canvas.height = AUTO_INVERT_SAMPLE_SIZE;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        ctx.drawImage(source, 0, 0, AUTO_INVERT_SAMPLE_SIZE, AUTO_INVERT_SAMPLE_SIZE);
        return isMostlyLightPixels(ctx.getImageData(0, 0, AUTO_INVERT_SAMPLE_SIZE, AUTO_INVERT_SAMPLE_SIZE).data);
    } catch {
        return null;
    }
}

export function isDarkTheme(doc: Document): boolean {
    const body = doc.body;
    if (!body) return false;
    return body.classList.contains('theme-dark') || body.classList.contains('theme-dark-glass');
}

/** Returns the natural / decoded dimensions for an image-like element. */
export function elementDimensions(el: HTMLImageElement | HTMLCanvasElement): { width: number; height: number } {
    if (el instanceof HTMLCanvasElement) {
        return { width: el.width, height: el.height };
    }
    return { width: el.naturalWidth, height: el.naturalHeight };
}
