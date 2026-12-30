export type PasteConvertFormat = 'none' | 'webp' | 'jpeg';

export function padSequence(n: number): string {
    return n < 10 ? `0${n}` : String(n);
}

export function formatTemplateDate(date: Date): string {
    return `${date.getFullYear()}-${padSequence(date.getMonth() + 1)}-${padSequence(date.getDate())}`;
}

export function formatTemplateTime(date: Date): string {
    return `${padSequence(date.getHours())}${padSequence(date.getMinutes())}${padSequence(date.getSeconds())}`;
}

export interface PasteNameContext {
    noteName: string;
    date: Date;
    startIndex?: number;
}

/**
 * Expands the filename template for pasted/dropped images.
 * Variables: {note}, {date} (YYYY-MM-DD), {time} (HHmmss), {n} (01, 02, ...).
 * When the template has no {n} and several files are saved at once, a -1/-2
 * suffix is appended so names stay unique.
 */
export function buildPastedBaseNames(template: string, ctx: PasteNameContext, count: number): string[] {
    const tpl = template && template.trim() ? template.trim() : 'image-{n}';
    const start = Number.isFinite(ctx.startIndex) ? Math.max(1, Math.round(ctx.startIndex ?? 1)) : 1;
    const hasSeq = /\{n\}/i.test(tpl);
    const date = formatTemplateDate(ctx.date);
    const time = formatTemplateTime(ctx.date);
    const names: string[] = [];
    for (let i = 0; i < count; i++) {
        const seq = padSequence(start + i);
        let name = tpl
            .replace(/\{note\}/gi, () => ctx.noteName || 'Untitled')
            .replace(/\{date\}/gi, () => date)
            .replace(/\{time\}/gi, () => time)
            .replace(/\{n\}/gi, () => seq);
        if (!hasSeq && count > 1) name = `${name}-${i + 1}`;
        names.push(sanitizeLooseBaseName(name) || `image-${seq}`);
    }
    return names;
}

/** Local copy of filename sanitization to keep this module free of runtime imports. */
function sanitizeLooseBaseName(raw: string): string {
    let out = '';
    for (let i = 0; i < raw.length; i++) {
        const code = raw.charCodeAt(i);
        if (code >= 0x20 && code !== 0x7f) out += raw[i];
    }
    out = out.replace(/[\\/:*?"<>|]/g, '').trim().replace(/[.\s]+$/, '');
    return out;
}

export function normalizeImageExt(raw: string): string {
    const ext = raw.replace(/^\.+/, '').trim().toLowerCase();
    if (ext === 'jpeg') return 'jpg';
    if (ext === 'tiff' || ext === 'tif') return 'tif';
    if (ext === 'heif') return 'heif';
    return ext;
}

export function extensionFromMime(mime: string): string {
    const lower = (mime || '').toLowerCase();
    switch (lower) {
        case 'image/png': return 'png';
        case 'image/jpeg':
        case 'image/jpg': return 'jpg';
        case 'image/webp': return 'webp';
        case 'image/gif': return 'gif';
        case 'image/bmp':
        case 'image/x-ms-bmp': return 'bmp';
        case 'image/avif': return 'avif';
        case 'image/svg+xml': return 'svg';
        case 'image/heic': return 'heic';
        case 'image/heif': return 'heif';
        case 'image/tiff': return 'tif';
        case 'image/x-icon':
        case 'image/vnd.microsoft.icon': return 'ico';
        default: return '';
    }
}

export const PASTE_CONVERTIBLE_EXTS = new Set(['png', 'bmp', 'tif']);

export interface PasteTargetPlan {
    ext: string;
    mime: 'image/webp' | 'image/jpeg' | null;
}

/**
 * Decides whether a pasted image should be re-encoded. Only screenshot-like
 * formats (PNG/BMP/TIFF) are re-encoded; HEIC/HEIF, GIF, SVG and JPG originals
 * are always kept as-is.
 */
export function resolvePasteTarget(sourceExt: string, format: PasteConvertFormat): PasteTargetPlan {
    const ext = normalizeImageExt(sourceExt);
    if (format === 'none') return { ext, mime: null };
    const targetExt = format === 'webp' ? 'webp' : 'jpg';
    if (ext === targetExt) return { ext, mime: null };
    if (!PASTE_CONVERTIBLE_EXTS.has(ext)) return { ext, mime: null };
    return { ext: targetExt, mime: format === 'webp' ? 'image/webp' : 'image/jpeg' };
}
