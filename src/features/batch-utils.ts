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
 * a PNG, which has no quality knob in canvas.toBlob, or pixel operations on
 * BMP/AVIF which are only supported for format conversion).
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

function ascii(view: Uint8Array, offset: number, text: string): boolean {
    if (offset < 0 || offset + text.length > view.length) return false;
    for (let i = 0; i < text.length; i++) {
        if (view[offset + i] !== text.charCodeAt(i)) return false;
    }
    return true;
}

function u32be(view: Uint8Array, offset: number): number {
    return ((view[offset] << 24) | (view[offset + 1] << 16) | (view[offset + 2] << 8) | view[offset + 3]) >>> 0;
}

function u32le(view: Uint8Array, offset: number): number {
    return (view[offset] | (view[offset + 1] << 8) | (view[offset + 2] << 16) | (view[offset + 3] << 24)) >>> 0;
}

function isAnimatedPng(view: Uint8Array): boolean {
    let offset = 8;
    while (offset + 8 <= view.length) {
        const len = u32be(view, offset);
        const type = String.fromCharCode(view[offset + 4], view[offset + 5], view[offset + 6], view[offset + 7]);
        if (type === 'acTL') return true;
        if (type === 'IDAT' || type === 'IEND') return false;
        if (len > view.length || offset + 12 + len <= offset) return false;
        offset += 12 + len;
    }
    return false;
}

function isAnimatedWebp(view: Uint8Array): boolean {
    let offset = 12;
    while (offset + 8 <= view.length) {
        const type = String.fromCharCode(view[offset], view[offset + 1], view[offset + 2], view[offset + 3]);
        const len = u32le(view, offset + 4);
        if (type === 'ANIM' || type === 'ANMF') return true;
        if (type === 'VP8X' && offset + 8 < view.length && (view[offset + 8] & 0x02) !== 0) return true;
        const next = offset + 8 + len + (len & 1);
        if (next <= offset || next > view.length) return false;
        offset = next;
    }
    return false;
}

function isAnimatedAvif(view: Uint8Array): boolean {
    if (!ascii(view, 4, 'ftyp') || view.length < 12) return false;
    const ftypSize = Math.min(u32be(view, 0), view.length);
    if (ascii(view, 8, 'avis') || ascii(view, 8, 'avio')) return true;
    for (let off = 16; off + 4 <= ftypSize; off += 4) {
        if (ascii(view, off, 'avis') || ascii(view, off, 'avio')) return true;
    }
    // Image sequences may expose a top-level moov box instead of an animated brand.
    let offset = 0;
    let guard = 0;
    while (offset + 8 <= view.length && guard++ < 64) {
        let size = u32be(view, offset);
        const type = String.fromCharCode(view[offset + 4], view[offset + 5], view[offset + 6], view[offset + 7]);
        if (type === 'moov') return true;
        if (size === 0) break;
        if (size === 1) {
            if (offset + 16 > view.length) break;
            size = u32be(view, offset + 12);
            if (size < 16) break;
        }
        if (size < 8) break;
        offset += size;
    }
    return false;
}

function ftypBrands(view: Uint8Array): string[] {
    if (!ascii(view, 4, 'ftyp') || view.length < 12) return [];
    const size = Math.min(u32be(view, 0), view.length);
    const brands: string[] = [String.fromCharCode(view[8], view[9], view[10], view[11])];
    for (let off = 16; off + 4 <= size; off += 4) {
        brands.push(String.fromCharCode(view[off], view[off + 1], view[off + 2], view[off + 3]));
    }
    return brands;
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);
const AVIF_BRANDS = new Set(['avif', 'avis', 'avio']);

/**
 * Detects the real container format from magic bytes, independent of the file
 * extension. Returns an empty string when the format is unknown.
 */
export function detectImageFormatFromBytes(bytes: ArrayBuffer): string {
    const view = new Uint8Array(bytes);
    if (view.length >= 8 && view[0] === 0x89 && view[1] === 0x50 && view[2] === 0x4e && view[3] === 0x47) return 'png';
    if (view.length >= 3 && view[0] === 0xff && view[1] === 0xd8 && view[2] === 0xff) return 'jpg';
    if (ascii(view, 0, 'GIF87a') || ascii(view, 0, 'GIF89a')) return 'gif';
    if (ascii(view, 0, 'RIFF') && ascii(view, 8, 'WEBP')) return 'webp';
    if (view.length >= 2 && view[0] === 0x42 && view[1] === 0x4d) return 'bmp';
    const brands = ftypBrands(view);
    if (brands.some(b => AVIF_BRANDS.has(b))) return 'avif';
    if (brands.some(b => HEIC_BRANDS.has(b))) return 'heic';
    return '';
}

/**
 * Detects animated PNG (APNG), animated WebP, animated AVIF/HEIF sequences and
 * GIFs from the actual bytes; the declared extension is never trusted.
 */
export function isAnimatedImageBytes(bytes: ArrayBuffer): boolean {
    const view = new Uint8Array(bytes);
    if (view.length >= 8 && view[0] === 0x89 && view[1] === 0x50 && view[2] === 0x4e && view[3] === 0x47) {
        return isAnimatedPng(view);
    }
    if (ascii(view, 0, 'RIFF') && ascii(view, 8, 'WEBP')) return isAnimatedWebp(view);
    if (ascii(view, 0, 'GIF87a') || ascii(view, 0, 'GIF89a')) return true;
    const brands = ftypBrands(view);
    if (brands.some(b => AVIF_BRANDS.has(b) || HEIC_BRANDS.has(b))) return isAnimatedAvif(view);
    return false;
}

/**
 * True for images the paste pipeline must keep byte-for-byte: HEIC/HEIF
 * originals and animated / multi-frame images, judged by content not name.
 */
export function mustPreserveImageBytes(bytes: ArrayBuffer): boolean {
    return detectImageFormatFromBytes(bytes) === 'heic' || isAnimatedImageBytes(bytes);
}

/** Verifies the actual encoded container matches the expected extension. */
export function imageBytesMatchExt(bytes: ArrayBuffer, ext: string): boolean {
    const view = new Uint8Array(bytes);
    const lower = ext.replace(/^\.+/, '').toLowerCase();
    if (lower === 'png') {
        return view.length >= 8 && view[0] === 0x89 && view[1] === 0x50 && view[2] === 0x4e && view[3] === 0x47
            && view[4] === 0x0d && view[5] === 0x0a && view[6] === 0x1a && view[7] === 0x0a;
    }
    if (lower === 'jpg' || lower === 'jpeg') {
        return view.length >= 3 && view[0] === 0xff && view[1] === 0xd8 && view[2] === 0xff;
    }
    if (lower === 'webp') {
        return ascii(view, 0, 'RIFF') && ascii(view, 8, 'WEBP');
    }
    if (lower === 'avif') {
        return ftypBrands(view).some(b => b === 'avif' || b === 'avis');
    }
    if (lower === 'bmp') {
        return view.length >= 2 && view[0] === 0x42 && view[1] === 0x4d;
    }
    return false;
}

export function bytesEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
    if (a.byteLength !== b.byteLength) return false;
    const va = new Uint8Array(a);
    const vb = new Uint8Array(b);
    for (let i = 0; i < va.length; i++) {
        if (va[i] !== vb[i]) return false;
    }
    return true;
}

/** Upper bound for a canvas we are willing to allocate (64 MP desktop / 24 MP mobile). */
export const MAX_CANVAS_PIXELS = 64 * 1024 * 1024;
export const MAX_CANVAS_PIXELS_MOBILE = 24 * 1024 * 1024;
/** Upper bound for a single canvas edge in pixels. */
export const MAX_CANVAS_EDGE = 16384;
export const MAX_CANVAS_EDGE_MOBILE = 8192;

/** True when an image of this size is too large to decode into a canvas safely. */
export function exceedsCanvasLimit(width: number, height: number, isMobile = false): boolean {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return true;
    const maxEdge = isMobile ? MAX_CANVAS_EDGE_MOBILE : MAX_CANVAS_EDGE;
    const maxPixels = isMobile ? MAX_CANVAS_PIXELS_MOBILE : MAX_CANVAS_PIXELS;
    return width > maxEdge || height > maxEdge || width * height > maxPixels;
}
