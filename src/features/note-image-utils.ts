import { extensionFromMime, normalizeImageExt, padSequence, formatTemplateDate } from './paste-utils';

export interface ExternalImageTargets {
    /** Unique http(s) / data:image targets in document order. */
    targets: string[];
}

export function isExternalImageTarget(target: string): boolean {
    const lower = target.trim().toLowerCase();
    return lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('data:image/');
}

function extractMarkdownDest(inner: string): string {
    const trimmed = inner.trim();
    if (trimmed.startsWith('<')) {
        const close = trimmed.indexOf('>');
        if (close > 1) return trimmed.slice(1, close);
    }
    const ws = trimmed.search(/\s/);
    return ws > 0 ? trimmed.slice(0, ws) : trimmed;
}

/**
 * Lists external (http/https) and Base64 (data:image/...) targets referenced by
 * Markdown image syntax or raw HTML <img> tags.
 */
export function collectExternalImageTargets(content: string): ExternalImageTargets {
    const seen = new Set<string>();
    const found: Array<{ index: number; target: string }> = [];
    const push = (index: number, raw: string) => {
        const target = raw.trim();
        if (!target || seen.has(target) || !isExternalImageTarget(target)) return;
        seen.add(target);
        found.push({ index, target });
    };

    for (const match of content.matchAll(/!\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
        push(match.index ?? 0, extractMarkdownDest(match[1]));
    }
    for (const match of content.matchAll(/<img\b[^>]*\bsrc\s*=\s*(["'])([\s\S]*?)\1[^>]*>/gi)) {
        push(match.index ?? 0, match[2]);
    }
    found.sort((a, b) => a.index - b.index);
    return { targets: found.map(item => item.target) };
}

/**
 * Replaces external / Base64 image references with embed links. `links` maps
 * the original target to the generated Obsidian link (e.g. "[[saved.png]]").
 */
export function replaceExternalImageTargets(
    content: string,
    links: Map<string, string>
): { content: string; replaced: number } {
    if (links.size === 0) return { content, replaced: 0 };
    let replaced = 0;

    let next = content.replace(/!\[[^\]\n]*\]\(([^)\n]+)\)/g, (full, inner: string) => {
        const dest = extractMarkdownDest(inner);
        const link = links.get(dest.trim());
        if (!link) return full;
        replaced++;
        return `!${link}`;
    });

    next = next.replace(/<img\b[^>]*\bsrc\s*=\s*(["'])([\s\S]*?)\1[^>]*>/gi, (full, _quote: string, src: string) => {
        const link = links.get(src.trim());
        if (!link) return full;
        replaced++;
        return `!${link}`;
    });

    return { content: next, replaced };
}

export interface ParsedDataImage {
    mime: string;
    base64: string;
}

export function parseDataImageUri(uri: string): ParsedDataImage | null {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(uri.trim());
    if (!match) return null;
    return { mime: match[1].toLowerCase(), base64: match[2].replace(/\s+/g, '') };
}

export function dataImageToBytes(base64: string): Uint8Array | null {
    try {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    } catch {
        return null;
    }
}

const REMOTE_EXTS = new Set(['png', 'jpg', 'webp', 'gif', 'avif', 'bmp', 'svg', 'tif', 'ico']);

export interface RemoteNamePlan {
    base: string;
    ext: string;
}

/**
 * Derives a safe filename (base + extension) from a remote URL or content-type.
 * Falls back to `web-image-<date>-<seq>` when the URL has no usable name.
 */
export function planRemoteImageName(
    url: string,
    contentType: string,
    index: number,
    date: Date
): RemoteNamePlan {
    let pathname = '';
    try {
        pathname = new URL(url).pathname;
    } catch {
        pathname = '';
    }
    const rawSeg = pathname.split('/').filter(Boolean).pop() ?? '';
    let decoded = rawSeg;
    try {
        decoded = decodeURIComponent(rawSeg);
    } catch {
        // Keep raw segment.
    }
    const dot = decoded.lastIndexOf('.');
    const rawBase = dot > 0 ? decoded.slice(0, dot) : decoded;
    const rawExt = dot > 0 ? normalizeImageExt(decoded.slice(dot + 1)) : '';
    const base = rawBase.replace(/[\\/:*?"<>|]/g, '').replace(/[.\s]+$/, '').trim();
    let ext = REMOTE_EXTS.has(rawExt) ? rawExt : '';
    if (!ext) {
        const fromMime = extensionFromMime(contentType);
        ext = REMOTE_EXTS.has(fromMime) ? fromMime : 'png';
    }
    if (!base) {
        return { base: `web-image-${formatTemplateDate(date)}-${padSequence(index)}`, ext };
    }
    return { base: base.slice(0, 80), ext };
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    const chunk = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunk) {
        const slice = bytes.subarray(i, Math.min(bytes.length, i + chunk));
        let part = '';
        for (let j = 0; j < slice.length; j++) {
            part += String.fromCharCode(slice[j]);
        }
        binary += part;
    }
    return btoa(binary);
}
