export type BatchOperation = 'compress' | 'to-webp' | 'to-jpeg' | 'to-png' | 'resize' | 'grayscale' | 'invert';

export const BATCH_ELIGIBLE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif']);

export function isBatchEligibleExt(ext: string): boolean {
    return BATCH_ELIGIBLE_EXTS.has(ext.replace(/^\.+/, '').toLowerCase());
}

export interface BatchOutputPlan {
    ext: string;
    mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'same';
}

/**
 * Resolves the output format for a batch operation. Returns null when the
 * operation is not meaningful for the source format (e.g. lossy compression of
 * a PNG, which has no quality knob in canvas.toBlob).
 */
export function planBatchOutput(sourceExt: string, op: BatchOperation): BatchOutputPlan | null {
    const raw = sourceExt.replace(/^\.+/, '').toLowerCase();
    const normalized = raw === 'jpeg' ? 'jpg' : raw;
    if (!isBatchEligibleExt(normalized)) return null;
    switch (op) {
        case 'compress':
            if (normalized === 'jpg') return { ext: 'jpg', mime: 'image/jpeg' };
            if (normalized === 'webp') return { ext: 'webp', mime: 'image/webp' };
            return null;
        case 'to-webp':
            return normalized === 'webp' ? null : { ext: 'webp', mime: 'image/webp' };
        case 'to-jpeg':
            return normalized === 'jpg' ? null : { ext: 'jpg', mime: 'image/jpeg' };
        case 'to-png':
            return normalized === 'png' ? null : { ext: 'png', mime: 'image/png' };
        case 'resize':
        case 'grayscale':
        case 'invert':
            if (normalized === 'jpg') return { ext: 'jpg', mime: 'image/jpeg' };
            if (normalized === 'webp') return { ext: 'webp', mime: 'image/webp' };
            if (normalized === 'png') return { ext: 'png', mime: 'image/png' };
            return null;
        default:
            return null;
    }
}

export function formatBytesCompact(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const kb = bytes / 1024;
    if (kb < 1024) return `${kb >= 100 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
    const mb = kb / 1024;
    return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}
