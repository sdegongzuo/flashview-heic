import { sanitizeImageBaseName } from './vault-actions';

export interface EmbedFileRef {
    path: string;
    name: string;
}

export interface EmbedWidthInfo {
    matched: boolean;
    width: number | null;
}

interface LineEmbed {
    /** Inclusive UTF-16 range of the whole embed syntax on the line. */
    startCh: number;
    endCh: number;
    width: number | null;
}

function scanLineEmbeds(line: string, file: EmbedFileRef): LineEmbed[] {
    const out: LineEmbed[] = [];
    const re = /!\[\[([^\]\n]+)\]\]|!\[([^\]\n]*)\]\(([^)\n]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
        let matched = false;
        let width: number | null = null;
        if (m[1] !== undefined) {
            const pipe = m[1].indexOf('|');
            const targetPart = (pipe >= 0 ? m[1].slice(0, pipe) : m[1]).trim();
            if (targetMatches(targetPart, file)) {
                matched = true;
                if (pipe >= 0) {
                    const alias = m[1].slice(pipe + 1).trim();
                    if (SIZE_ALIAS_RE.test(alias)) {
                        const w = /^(\d+)/.exec(alias);
                        if (w) width = Number(w[1]);
                    }
                }
            }
        } else if (targetMatches(extractMarkdownDest(m[3] ?? ''), file)) {
            matched = true;
            const alt = m[2] ?? '';
            if (ALT_SIZE_SUFFIX_RE.test(alt)) {
                const w = /(\d+)(?:\s*[x×]\s*\d+)?\s*$/.exec(alt);
                if (w) width = Number(w[1]);
            }
        }
        if (matched) out.push({ startCh: m.index, endCh: m.index + m[0].length - 1, width });
        if (m[0].length === 0) re.lastIndex++;
    }
    return out;
}

/** Reads the explicit display width of the embed at `occurrenceIndex` on the line. */
export function readEmbedWidthAt(line: string, file: EmbedFileRef, occurrenceIndex = 0): EmbedWidthInfo {
    const embeds = scanLineEmbeds(line, file);
    const hit = embeds[occurrenceIndex];
    return hit ? { matched: true, width: hit.width } : { matched: false, width: null };
}

/** Reads the explicit display width (px) of the first embed for `file` on a line. */
export function readEmbedWidth(line: string, file: EmbedFileRef): EmbedWidthInfo {
    let matched = false;
    let width: number | null = null;

    line.replace(/!\[\[([^\]\n]+)\]\]/g, (full, inner: string) => {
        const pipe = inner.indexOf('|');
        const targetPart = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
        if (!targetMatches(targetPart, file)) return full;
        matched = true;
        if (pipe >= 0) {
            const alias = inner.slice(pipe + 1).trim();
            if (SIZE_ALIAS_RE.test(alias)) {
                const m = /^(\d+)/.exec(alias);
                if (m) width = Number(m[1]);
            }
        }
        return full;
    });

    line.replace(/!\[([^\]\n]*)\]\(([^)\n]+)\)/g, (full, alt: string, dest: string) => {
        if (!targetMatches(extractMarkdownDest(dest), file)) return full;
        matched = true;
        const suffix = ALT_SIZE_SUFFIX_RE.exec(alt);
        if (suffix) {
            const m = /(\d+)(?:\s*[x×]\s*\d+)?\s*$/.exec(alt);
            if (m) width = Number(m[1]);
        }
        return full;
    });

    return { matched, width };
}

export interface WidthChangeResult {
    line: string;
    /** An embed pointing at the target file exists on this line. */
    matched: boolean;
    /** The line text actually changed. */
    changed: boolean;
}

export interface WidthEditor {
    getValue(): string;
    getCursor(side?: 'from' | 'to' | 'head' | 'anchor'): { line: number; ch: number };
    replaceRange(replacement: string, from: { line: number; ch: number }, to: { line: number; ch: number }): void;
}

const SIZE_ALIAS_RE = /^\d+(?:\s*[x×]\s*\d+)?$/;
const ALT_SIZE_SUFFIX_RE = /^(.*?)\|\s*\d+(?:\s*[x×]\s*\d+)?\s*$/;

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function normalizeTarget(raw: string): string {
    const withoutAnchor = raw.split('#')[0] ?? raw;
    let cleaned = safeDecode(withoutAnchor).trim().replace(/\\/g, '/');
    cleaned = cleaned.replace(/^(\.\.?\/)+/, '');
    if (cleaned.startsWith('/')) cleaned = cleaned.slice(1);
    return cleaned.toLowerCase();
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

function targetMatches(rawTarget: string, file: EmbedFileRef): boolean {
    const target = normalizeTarget(rawTarget);
    if (!target) return false;
    const path = file.path.toLowerCase();
    const name = file.name.toLowerCase();
    return target === path || target === name || path.endsWith('/' + target);
}

function rewriteWikilink(inner: string, file: EmbedFileRef, width: number | null): { inner: string; matched: boolean; changed: boolean } {
    const pipe = inner.indexOf('|');
    const targetPart = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
    if (!targetMatches(targetPart, file)) return { inner, matched: false, changed: false };

    const hasAlias = pipe >= 0;
    const alias = hasAlias ? inner.slice(pipe + 1) : '';
    const aliasIsSize = hasAlias && SIZE_ALIAS_RE.test(alias.trim());

    if (hasAlias && !aliasIsSize) {
        // Non-numeric aliases are captions; never overwrite them.
        return { inner, matched: true, changed: false };
    }

    let next: string;
    if (width === null) {
        next = hasAlias ? targetPart : inner;
    } else {
        next = `${targetPart}|${width}`;
    }
    return { inner: next, matched: true, changed: next !== inner };
}

function rewriteMarkdownEmbed(alt: string, destRaw: string, file: EmbedFileRef, width: number | null): { alt: string; matched: boolean; changed: boolean } {
    const dest = extractMarkdownDest(destRaw);
    if (!targetMatches(dest, file)) return { alt, matched: false, changed: false };

    const suffix = ALT_SIZE_SUFFIX_RE.exec(alt);
    let next: string;
    if (width === null) {
        next = suffix ? suffix[1] : alt;
    } else {
        const base = suffix ? suffix[1] : alt;
        next = `${base}|${width}`;
    }
    return { alt: next, matched: true, changed: next !== alt };
}

/**
 * Rewrites the display width of one embed targeting `file` on a single
 * Markdown line. Both Obsidian wikilink embeds (![[img|300]]) and Markdown
 * embeds (![alt|300](path)) are supported. `occurrenceIndex` selects which
 * matching embed on the line is changed (0 = first). A `null` width removes
 * the size.
 */
const EMBED_RE = /!\[\[([^\]\n]+)\]\]|!\[([^\]\n]*)\]\(([^)\n]+)\)/g;

export function applyWidthToLineOccurrence(
    line: string,
    file: EmbedFileRef,
    occurrenceIndex: number,
    width: number | null
): WidthChangeResult {
    let matched = false;
    let changed = false;
    let seen = 0;

    const next = line.replace(EMBED_RE, (full, wikiInner: string | undefined, alt: string | undefined, dest: string | undefined) => {
        if (wikiInner !== undefined) {
            const res = rewriteWikilink(wikiInner, file, width);
            if (!res.matched) return full;
            matched = true;
            if (seen++ !== occurrenceIndex) return full;
            if (res.changed) {
                changed = true;
                return `![[${res.inner}]]`;
            }
            return full;
        }
        const res = rewriteMarkdownEmbed(alt ?? '', dest ?? '', file, width);
        if (!res.matched) return full;
        matched = true;
        if (seen++ !== occurrenceIndex) return full;
        if (res.changed) {
            changed = true;
            return `![${res.alt}](${dest})`;
        }
        return full;
    });

    return { line: next, matched, changed };
}

/** Rewrites the display width of the first embed targeting `file` on a line. */
export function applyWidthToLine(line: string, file: EmbedFileRef, width: number | null): WidthChangeResult {
    return applyWidthToLineOccurrence(line, file, 0, width);
}

export interface EmbedOccurrence {
    line: number;
    /** 0-based index of this embed among embeds targeting the same file on that line. */
    indexOnLine: number;
    /** Inclusive UTF-16 range of the whole embed syntax on its line. */
    startCh: number;
    endCh: number;
}

/** Counts embeds targeting `file` on a single line. */
export function countEmbedsOnLine(line: string, file: EmbedFileRef): number {
    return scanLineEmbeds(line, file).length;
}

/** Lists every embed targeting `file` in document order. */
export function findEmbedOccurrences(content: string, file: EmbedFileRef): EmbedOccurrence[] {
    const lines = content.split(/\r?\n/);
    const out: EmbedOccurrence[] = [];
    for (let line = 0; line < lines.length; line++) {
        const embeds = scanLineEmbeds(lines[line], file);
        for (let i = 0; i < embeds.length; i++) {
            out.push({ line, indexOnLine: i, startCh: embeds[i].startCh, endCh: embeds[i].endCh });
        }
    }
    return out;
}

/**
 * Resolves which embed the editor cursor is on without rendered DOM (Live
 * Preview / Source mode). A single occurrence in the note is unambiguous; with
 * several occurrences the cursor must be on an embed line, and either the only
 * occurrence on that line or the one whose character range contains the cursor.
 * Otherwise the result is 'ambiguous' and callers must not write anything.
 */
export function findEmbedOccurrenceAtCursor(
    content: string,
    file: EmbedFileRef,
    cursorLine: number,
    cursorCh: number
): EmbedOccurrence | 'ambiguous' | null {
    const occurrences = findEmbedOccurrences(content, file);
    if (occurrences.length === 0) return null;
    if (occurrences.length === 1) return occurrences[0];
    const onLine = occurrences.filter(o => o.line === cursorLine);
    if (onLine.length === 1) return onLine[0];
    const atCursor = onLine.filter(o => cursorCh >= o.startCh && cursorCh <= o.endCh);
    return atCursor.length === 1 ? atCursor[0] : 'ambiguous';
}

export interface ImageSyntaxAtCursor {
    /** Wiki target (alias/anchor stripped) or Markdown destination. */
    target: string;
    startCh: number;
    endCh: number;
}

/**
 * Finds the image syntax under the source-mode cursor on one line. A single
 * image syntax on the line is returned even when the cursor is elsewhere on
 * that line; with several on the line only the one containing `cursorCh`
 * matches, otherwise null is returned instead of guessing.
 */
export function findImageSyntaxAtCursor(line: string, cursorCh: number): ImageSyntaxAtCursor | null {
    const matches: ImageSyntaxAtCursor[] = [];
    const re = /!\[\[([^\]\n]+)\]\]|!\[([^\]\n]*)\]\(([^)\n]+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
        const startCh = m.index;
        const endCh = m.index + m[0].length - 1;
        const target = m[1] !== undefined
            ? m[1].split('|')[0].trim().split('#')[0]
            : extractMarkdownDest(m[3] ?? '');
        matches.push({ target, startCh, endCh });
        if (m[0].length === 0) re.lastIndex++;
    }
    const hit = matches.find(x => cursorCh >= x.startCh && cursorCh <= x.endCh);
    if (hit) return hit;
    return matches.length === 1 ? matches[0] : null;
}

/** True when the line contains an embed pointing at `file` (any alias). */
export function lineTargetsFile(line: string, file: EmbedFileRef): boolean {
    return applyWidthToLine(line, file, null).matched;
}

/** Finds the line with an embed for `file` nearest to `cursorLine` (cursor line first). */
export function findNearestEmbedLine(lines: string[], file: EmbedFileRef, cursorLine: number): number {
    const start = Math.max(0, Math.min(lines.length - 1, cursorLine));
    for (let d = 0; d < lines.length; d++) {
        const after = start + d;
        if (after < lines.length && lineTargetsFile(lines[after], file)) return after;
        const before = start - d;
        if (d > 0 && before >= 0 && lineTargetsFile(lines[before], file)) return before;
    }
    return -1;
}

export type WidthUpdateOutcome = 'updated' | 'unchanged' | 'not-found';

/**
 * Updates the display width of the embed for `file` in the active note without
 * touching the image file itself. When `lineHint` is given the update targets
 * that exact line and `occurrenceIndex` (0 = first matching embed on the line);
 * without a hint the nearest embed line to the cursor is used.
 */
export function updateEmbedWidthInEditor(
    editor: WidthEditor,
    file: EmbedFileRef,
    width: number | null,
    lineHint?: number,
    occurrenceIndex = 0
): WidthUpdateOutcome {
    const content = editor.getValue();
    const lines = content.split(/\r?\n/);
    if (lines.length === 0) return 'not-found';
    let idx: number;
    let occurrence: number;
    if (lineHint !== undefined) {
        if (lineHint < 0 || lineHint >= lines.length) return 'not-found';
        if (countEmbedsOnLine(lines[lineHint], file) <= occurrenceIndex) return 'not-found';
        idx = lineHint;
        occurrence = occurrenceIndex;
    } else {
        const cursorLine = editor.getCursor()?.line ?? 0;
        idx = findNearestEmbedLine(lines, file, cursorLine);
        if (idx < 0) return 'not-found';
        occurrence = 0;
    }
    const res = applyWidthToLineOccurrence(lines[idx], file, occurrence, width);
    if (!res.matched) return 'not-found';
    if (!res.changed) return 'unchanged';
    editor.replaceRange(res.line, { line: idx, ch: 0 }, { line: idx, ch: lines[idx].length });
    return 'updated';
}

/** Clamps a user requested display width to a sane pixel range. */
export function clampEmbedWidth(width: number): number {
    if (!Number.isFinite(width)) return 300;
    return Math.max(40, Math.min(4000, Math.round(width)));
}

export { sanitizeImageBaseName };
