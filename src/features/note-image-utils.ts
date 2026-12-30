import { extensionFromMime, normalizeImageExt, padSequence, formatTemplateDate } from './paste-utils';

export interface ImageTargetOccurrence {
    target: string;
    /** UTF-16 range of the destination value in the original content. */
    start: number;
    end: number;
}

export interface ExternalImageTargets {
    /** Unique http(s) / data:image targets in document order. */
    targets: string[];
    /** Every occurrence (including duplicates) with its source range. */
    occurrences: ImageTargetOccurrence[];
}

export function isExternalImageTarget(target: string): boolean {
    const lower = target.trim().toLowerCase();
    return lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('data:image/');
}

function computeFencedRanges(content: string): Array<[number, number]> {
    const ranges: Array<[number, number]> = [];
    let pos = 0;
    let open: { char: string; len: number; start: number } | null = null;
    while (pos <= content.length) {
        let nl = content.indexOf('\n', pos);
        if (nl < 0) nl = content.length;
        let textEnd = nl;
        if (textEnd > pos && content[textEnd - 1] === '\r') textEnd--;
        const text = content.slice(pos, textEnd);
        if (!open) {
            const m = /^ {0,3}(`{3,}|~{3,})/.exec(text);
            if (m) open = { char: m[1][0], len: m[1].length, start: pos };
        } else {
            const closeRe = new RegExp('^ {0,3}' + (open.char === '`' ? '`' : '~') + '{' + open.len + ',}\\s*$');
            if (closeRe.test(text)) {
                ranges.push([open.start, nl]);
                open = null;
            }
        }
        if (nl === content.length) break;
        pos = nl + 1;
    }
    if (open) ranges.push([open.start, content.length]);
    return ranges;
}

function computeInlineCodeRanges(content: string, fenced: Array<[number, number]>): Array<[number, number]> {
    const ranges: Array<[number, number]> = [];
    let i = 0;
    while (i < content.length) {
        let skipTo = -1;
        for (const [s, e] of fenced) {
            if (i >= s && i <= e) { skipTo = e + 1; break; }
            if (s > i) break;
        }
        if (skipTo >= 0) { i = skipTo; continue; }
        if (content[i] !== '`') { i++; continue; }
        let run = 1;
        while (content[i + run] === '`') run++;
        let j = i + run;
        let found = -1;
        while (j < content.length) {
            let fenceSkip = -1;
            for (const [s, e] of fenced) {
                if (j >= s && j <= e) { fenceSkip = e + 1; break; }
                if (s > j) break;
            }
            if (fenceSkip >= 0) { j = fenceSkip; continue; }
            if (content[j] === '`') {
                let r = 1;
                while (content[j + r] === '`') r++;
                if (r === run) { found = j; break; }
                j += r;
                continue;
            }
            j++;
        }
        if (found >= 0) {
            ranges.push([i, found + run]);
            i = found + run;
        } else {
            i += run;
        }
    }
    return ranges;
}

function parseMarkdownImage(content: string, start: number): { occurrence: ImageTargetOccurrence | null; end: number } | null {
    const len = content.length;
    let j = start + 2;
    while (j < len) {
        const c = content[j];
        if (c === '\n' || c === '\r') return null;
        if (c === '\\') { j += 2; continue; }
        if (c === ']') break;
        j++;
    }
    if (j >= len || content[j] !== ']' || content[j + 1] !== '(') return null;
    let k = j + 2;
    while (k < len && (content[k] === ' ' || content[k] === '\t')) k++;

    let destStart: number;
    let rawEnd: number;
    let after: number;
    const angleWrapped = content[k] === '<';
    if (angleWrapped) {
        destStart = k;
        let m = k + 1;
        while (m < len && content[m] !== '>' && content[m] !== '\n' && content[m] !== '\r') {
            if (content[m] === '\\') m++;
            m++;
        }
        if (m >= len || content[m] !== '>') return null;
        // Include the angle brackets in the replaced range so the replacement
        // is formatted exactly once and can drop unnecessary brackets.
        rawEnd = m + 1;
        after = m + 1;
    } else {
        destStart = k;
        let m = k;
        let depth = 0;
        while (m < len) {
            const c = content[m];
            if (c === '\n' || c === '\r') return null;
            if (c === '\\' && m + 1 < len) { m += 2; continue; }
            if (c === '(') { depth++; m++; continue; }
            if (c === ')') {
                if (depth === 0) break;
                depth--;
                m++;
                continue;
            }
            if ((c === ' ' || c === '\t') && depth === 0) break;
            m++;
        }
        rawEnd = m;
        after = m;
    }

    let t = after;
    while (t < len && (content[t] === ' ' || content[t] === '\t')) t++;
    if (t < len && t > after && (content[t] === '"' || content[t] === "'" || content[t] === '(')) {
        const open = content[t];
        const close = open === '(' ? ')' : open;
        let u = t + 1;
        while (u < len && content[u] !== close && content[u] !== '\n' && content[u] !== '\r') {
            if (content[u] === '\\') u++;
            u++;
        }
        if (u >= len || content[u] !== close) return null;
        t = u + 1;
        while (t < len && (content[t] === ' ' || content[t] === '\t')) t++;
    }
    if (content[t] !== ')') return null;

    let s = destStart;
    let e = rawEnd;
    while (s < e && /\s/.test(content[s])) s++;
    while (e > s && /\s/.test(content[e - 1])) e--;
    let target = content.slice(s, e);
    if (angleWrapped && target.startsWith('<') && target.endsWith('>')) {
        target = target.slice(1, -1);
    }
    const occurrence: ImageTargetOccurrence | null = isExternalImageTarget(target)
        ? { target, start: s, end: e }
        : null;
    return { occurrence, end: t + 1 };
}

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
    const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
    const out: Array<[number, number]> = [];
    for (const r of sorted) {
        const last = out[out.length - 1];
        if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
        else out.push([r[0], r[1]]);
    }
    return out;
}

function computeFrontmatterRanges(content: string): Array<[number, number]> {
    const m = /^---[ \t]*\r?\n/.exec(content);
    if (!m) return [];
    let pos = m[0].length;
    while (pos <= content.length) {
        let nl = content.indexOf('\n', pos);
        if (nl < 0) nl = content.length;
        let textEnd = nl;
        if (textEnd > pos && content[textEnd - 1] === '\r') textEnd--;
        const line = content.slice(pos, textEnd);
        if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
            return [[0, nl]];
        }
        if (nl === content.length) break;
        pos = nl + 1;
    }
    return [];
}

/** Four-space / tab indented code blocks are not rendered as markdown.
 *  Nested list continuations after a list marker are NOT treated as code blocks. */
function computeIndentedCodeRanges(content: string): Array<[number, number]> {
    const ranges: Array<[number, number]> = [];
    let pos = 0;
    let openStart = -1;
    let prevWasBlank = true;
    let inList = false;
    while (pos <= content.length) {
        let nl = content.indexOf('\n', pos);
        if (nl < 0) nl = content.length;
        let textEnd = nl;
        if (textEnd > pos && content[textEnd - 1] === '\r') textEnd--;
        const text = content.slice(pos, textEnd);
        const isBlank = text.trim().length === 0;
        const isListMarker = /^(?: {0,3})(?:[-*+]|\d+[.)])\s+/.test(text);
        const indented = !isBlank && /^(?: {4}|\t)/.test(text);

        if (isBlank) {
            if (openStart >= 0) {
                ranges.push([openStart, Math.max(openStart, pos - 1)]);
                openStart = -1;
            }
            prevWasBlank = true;
        } else if (indented && openStart >= 0) {
            // Continuing an open indented code block.
            prevWasBlank = false;
        } else if (indented && prevWasBlank && !inList) {
            openStart = pos;
            prevWasBlank = false;
        } else {
            if (openStart >= 0) {
                ranges.push([openStart, Math.max(openStart, pos - 1)]);
                openStart = -1;
            }
            if (isListMarker) {
                inList = true;
            } else if (!indented) {
                // Non-indented non-list line exits list context.
                inList = false;
            }
            prevWasBlank = false;
        }
        if (nl === content.length) break;
        pos = nl + 1;
    }
    if (openStart >= 0) ranges.push([openStart, content.length]);
    return ranges;
}

/** HTML comments and Obsidian %% comments are not rendered as images. */
function computeCommentRanges(content: string): Array<[number, number]> {
    const ranges: Array<[number, number]> = [];
    let i = 0;
    while (i < content.length) {
        if (content.startsWith('<!--', i)) {
            const end = content.indexOf('-->', i + 4);
            const stop = end < 0 ? content.length : end + 3;
            ranges.push([i, stop]);
            i = stop;
            continue;
        }
        if (content.startsWith('%%', i)) {
            const end = content.indexOf('%%', i + 2);
            const stop = end < 0 ? content.length : end + 2;
            ranges.push([i, stop]);
            i = stop;
            continue;
        }
        i++;
    }
    return ranges;
}

/**
 * Returns merged UTF-16 ranges in `content` that must NOT be scanned/rewritten
 * as rendered Markdown embeds: YAML frontmatter, fenced code blocks, inline
 * code spans, indented code blocks, and HTML / Obsidian %% comments.
 */
export function computeMarkdownExcludedRanges(content: string): Array<[number, number]> {
    const frontmatter = computeFrontmatterRanges(content);
    const fenced = computeFencedRanges(content);
    const inline = computeInlineCodeRanges(content, [...frontmatter, ...fenced]);
    return mergeRanges([
        ...frontmatter,
        ...fenced,
        ...inline,
        ...computeIndentedCodeRanges(content),
        ...computeCommentRanges(content)
    ]);
}

/** True when `offset` lies inside any sorted non-overlapping `[start, end]` range. */
export function isOffsetInRanges(ranges: ReadonlyArray<[number, number]>, offset: number): boolean {
    for (const [s, e] of ranges) {
        if (offset < s) return false;
        if (offset <= e) return true;
    }
    return false;
}

export interface BalancedEmbedMatch {
    kind: 'wiki' | 'md';
    /** Inclusive start UTF-16 offset in `line`. */
    start: number;
    /** Exclusive end UTF-16 offset in `line`. */
    end: number;
    /** Raw inner text of `![[...]]` (for `wiki`) or alt text (for `md`). */
    innerOrAlt: string;
    /** Raw destination text inside `(...)` (only for `md`). */
    destRaw: string;
}

/**
 * Scans a single line for `![[...]]` and `![alt](dest)` embeds using balanced
 * parentheses so filenames like `photo (1).heic` are not truncated.
 */
export function scanLineEmbedsBalanced(line: string): BalancedEmbedMatch[] {
    const out: BalancedEmbedMatch[] = [];
    const len = line.length;
    let i = 0;
    while (i < len) {
        if (line[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
        }
        if (line[i] === '!' && line[i + 1] === '[' && line[i + 2] === '[') {
            const close = line.indexOf(']]', i + 3);
            if (close > i + 3) {
                out.push({
                    kind: 'wiki',
                    start: i,
                    end: close + 2,
                    innerOrAlt: line.slice(i + 3, close),
                    destRaw: ''
                });
                i = close + 2;
                continue;
            }
        }
        if (line[i] === '!' && line[i + 1] === '[') {
            let j = i + 2;
            while (j < len) {
                if (line[j] === '\\' && j + 1 < len) { j += 2; continue; }
                if (line[j] === ']') break;
                j++;
            }
            if (j < len && line[j] === ']' && line[j + 1] === '(') {
                const alt = line.slice(i + 2, j);
                const destStart = j + 2;
                let k = destStart;
                while (k < len && (line[k] === ' ' || line[k] === '\t')) k++;
                let closeParen = -1;
                if (line[k] === '<') {
                    let m = k + 1;
                    while (m < len && line[m] !== '>') {
                        if (line[m] === '\\' && m + 1 < len) { m += 2; continue; }
                        m++;
                    }
                    if (m < len && line[m] === '>') {
                        let t = m + 1;
                        while (t < len && (line[t] === ' ' || line[t] === '\t')) t++;
                        if (t < len && (line[t] === '"' || line[t] === "'" || line[t] === '(')) {
                            const openQ = line[t];
                            const closeQ = openQ === '(' ? ')' : openQ;
                            t++;
                            while (t < len && line[t] !== closeQ) {
                                if (line[t] === '\\' && t + 1 < len) { t += 2; continue; }
                                t++;
                            }
                            if (t < len && line[t] === closeQ) {
                                t++;
                                while (t < len && (line[t] === ' ' || line[t] === '\t')) t++;
                            }
                        }
                        if (line[t] === ')') closeParen = t;
                    }
                } else {
                    let m = k;
                    let depth = 0;
                    while (m < len) {
                        const c = line[m];
                        if (c === '\\' && m + 1 < len) { m += 2; continue; }
                        if (c === '(') { depth++; m++; continue; }
                        if (c === ')') {
                            if (depth === 0) { closeParen = m; break; }
                            depth--;
                            m++;
                            continue;
                        }
                        if ((c === ' ' || c === '\t') && depth === 0) {
                            let t = m;
                            while (t < len && (line[t] === ' ' || line[t] === '\t')) t++;
                            if (t < len && (line[t] === '"' || line[t] === "'" || line[t] === '(')) {
                                const openQ = line[t];
                                const closeQ = openQ === '(' ? ')' : openQ;
                                let u = t + 1;
                                while (u < len && line[u] !== closeQ) {
                                    if (line[u] === '\\' && u + 1 < len) { u += 2; continue; }
                                    u++;
                                }
                                if (u < len && line[u] === closeQ) {
                                    let v = u + 1;
                                    while (v < len && (line[v] === ' ' || line[v] === '\t')) v++;
                                    if (line[v] === ')') {
                                        closeParen = v;
                                        break;
                                    }
                                }
                            }
                            if (line[t] === ')') {
                                closeParen = t;
                                break;
                            }
                            // Otherwise keep scanning to support Obsidian local paths with unencoded spaces (e.g. `photo (1).heic`).
                            m++;
                            continue;
                        }
                        m++;
                    }
                }
                if (closeParen > destStart) {
                    out.push({
                        kind: 'md',
                        start: i,
                        end: closeParen + 1,
                        innerOrAlt: alt,
                        destRaw: line.slice(destStart, closeParen)
                    });
                    i = closeParen + 1;
                    continue;
                }
            }
        }
        i++;
    }
    return out;
}

/**
 * Scans real Markdown image syntax, skipping frontmatter, fenced code blocks,
 * inline code spans, indented code blocks, HTML / %% comments and escaped `\!` sequences.
 * HTML <img> tags are deliberately ignored: replacing their src would require
 * a device-specific URI or an unverified relative path, so they are left as-is.
 * Only destination ranges are reported so alt text, sizes and titles survive.
 */
function scanImageTargets(content: string): ImageTargetOccurrence[] {
    const codeRanges = computeMarkdownExcludedRanges(content);
    let rangeIdx = 0;
    const codeRangeEnd = (pos: number): number => {
        while (rangeIdx < codeRanges.length && codeRanges[rangeIdx][1] < pos) rangeIdx++;
        const r = codeRanges[rangeIdx];
        return r && pos >= r[0] && pos <= r[1] ? r[1] : -1;
    };

    const occurrences: ImageTargetOccurrence[] = [];
    const len = content.length;
    let i = 0;
    while (i < len) {
        const end = codeRangeEnd(i);
        if (end >= 0) { i = end + 1; continue; }
        const ch = content[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '!' && content[i + 1] === '[') {
            const parsed = parseMarkdownImage(content, i);
            if (parsed) {
                if (parsed.occurrence) occurrences.push(parsed.occurrence);
                i = parsed.end;
                continue;
            }
            i++;
            continue;
        }
        i++;
    }
    return occurrences;
}

/**
 * Lists external (http/https) and Base64 (data:image/...) targets referenced by
 * real Markdown image syntax outside code, comment and indented-code regions.
 */
export function collectExternalImageTargets(content: string): ExternalImageTargets {
    const occurrences = scanImageTargets(content);
    const seen = new Set<string>();
    const targets: string[] = [];
    for (const occ of occurrences) {
        if (seen.has(occ.target)) continue;
        seen.add(occ.target);
        targets.push(occ.target);
    }
    return { targets, occurrences };
}

export interface ImageLinkReplacement {
    /** Destination to place inside ![alt](...). */
    markdown: string;
}

/** Formats a Markdown destination with exactly one layer of angle brackets. */
function formatMarkdownDest(dest: string): string {
    let clean = dest.trim();
    if (clean.startsWith('<') && clean.endsWith('>')) clean = clean.slice(1, -1).trim();
    if (/[\s()<>]/.test(clean)) return `<${clean.replace(/[<>\r\n]/g, '')}>`;
    return clean;
}

/**
 * Replaces only the destination range of Markdown image references so alt
 * text, width markers and titles are preserved. Content inside code blocks,
 * inline code, indented code, comments and escaped syntax is left untouched.
 * Reports links that no longer had any matching occurrence (references removed
 * while downloading).
 */
export function replaceExternalImageTargets(
    content: string,
    links: Map<string, ImageLinkReplacement>
): { content: string; replaced: number; missing: number } {
    if (links.size === 0) return { content, replaced: 0, missing: 0 };
    const occurrences = scanImageTargets(content);
    let out = '';
    let cursor = 0;
    let replaced = 0;
    const replacedTargets = new Set<string>();
    for (const occ of occurrences) {
        const link = links.get(occ.target);
        if (!link) continue;
        out += content.slice(cursor, occ.start);
        out += formatMarkdownDest(link.markdown);
        cursor = occ.end;
        replaced++;
        replacedTargets.add(occ.target);
    }
    out += content.slice(cursor);
    let missing = 0;
    for (const key of links.keys()) {
        if (!replacedTargets.has(key)) missing++;
    }
    return { content: out, replaced, missing };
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

/** Estimated decoded size of a Base64 payload without allocating it. */
export function estimateBase64Bytes(base64: string): number {
    const clean = base64.replace(/\s+/g, '');
    if (clean.length === 0) return 0;
    let padding = 0;
    if (clean.endsWith('==')) padding = 2;
    else if (clean.endsWith('=')) padding = 1;
    return Math.floor((clean.length * 3) / 4) - padding;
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

const REMOTE_EXTS = new Set(['png', 'jpg', 'webp', 'gif', 'avif', 'bmp', 'svg', 'tif', 'ico', 'heic', 'heif']);

export interface RemoteNamePlan {
    base: string;
    ext: string;
}

/** Detects the real image format from magic bytes (or SVG text) of a buffer. */
export function detectImageExtFromBytes(bytes: ArrayBuffer): string {
    const v = new Uint8Array(bytes);
    const at = (off: number, text: string): boolean => {
        if (off + text.length > v.length) return false;
        for (let i = 0; i < text.length; i++) {
            if (v[off + i] !== text.charCodeAt(i)) return false;
        }
        return true;
    };
    if (v.length >= 8 && v[0] === 0x89 && v[1] === 0x50 && v[2] === 0x4e && v[3] === 0x47
        && v[4] === 0x0d && v[5] === 0x0a && v[6] === 0x1a && v[7] === 0x0a) return 'png';
    if (v.length >= 3 && v[0] === 0xff && v[1] === 0xd8 && v[2] === 0xff) return 'jpg';
    if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'gif';
    if (at(0, 'RIFF') && at(8, 'WEBP')) return 'webp';
    if (v.length >= 2 && v[0] === 0x42 && v[1] === 0x4d) return 'bmp';
    if (at(4, 'ftyp') && v.length >= 12) {
        const brand = String.fromCharCode(v[8], v[9], v[10], v[11]);
        if (brand === 'avif' || brand === 'avis') return 'avif';
        if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx' || brand === 'mif1' || brand === 'msf1') return 'heic';
    }
    if ((v.length >= 4 && v[0] === 0x49 && v[1] === 0x49 && v[2] === 0x2a && v[3] === 0x00)
        || (v.length >= 4 && v[0] === 0x4d && v[1] === 0x4d && v[2] === 0x00 && v[3] === 0x2a)) return 'tif';
    if (v.length >= 4 && v[0] === 0x00 && v[1] === 0x00 && v[2] === 0x01 && v[3] === 0x00) return 'ico';
    try {
        const head = new TextDecoder('utf-8', { fatal: false })
            .decode(v.subarray(0, Math.min(v.length, 1024)))
            .trimStart()
            .toLowerCase();
        if (head.startsWith('<svg') || ((head.startsWith('<?xml') || head.startsWith('<!--')) && head.includes('<svg'))) {
            return 'svg';
        }
    } catch {
        // Ignore decoder failures.
    }
    return '';
}

/**
 * Derives a safe filename (base + extension) from a remote URL or content-type.
 * When the real bytes were detected, that extension wins over the URL suffix.
 * Falls back to `web-image-<date>-<seq>` when the URL has no usable name.
 */
export function planRemoteImageName(
    url: string,
    contentType: string,
    index: number,
    date: Date,
    actualExt?: string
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
    let cleanedBase = '';
    for (const ch of rawBase.replace(/[\\/:*?"<>|]/g, '')) {
        const code = ch.charCodeAt(0);
        if (code >= 0x20 && code !== 0x7f) cleanedBase += ch;
    }
    const base = cleanedBase.replace(/[.\s]+$/, '').trim();
    const detected = actualExt ? normalizeImageExt(actualExt) : '';
    let ext = REMOTE_EXTS.has(detected) ? detected : '';
    if (!ext) ext = REMOTE_EXTS.has(rawExt) ? rawExt : '';
    if (!ext) {
        const fromMime = extensionFromMime(contentType);
        ext = REMOTE_EXTS.has(fromMime) ? fromMime : 'png';
    }
    const safeBase = base.slice(0, 80).replace(/[.\s]+$/, '').trim();
    if (!safeBase) {
        return { base: `web-image-${formatTemplateDate(date)}-${padSequence(index)}`, ext };
    }
    return { base: safeBase, ext };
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
