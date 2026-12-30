import { sanitizeImageBaseName } from './vault-actions';
import {
    computeMarkdownExcludedRanges,
    isOffsetInRanges,
    scanLineEmbedsBalanced
} from './note-image-utils';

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

function scanLineEmbeds(
    line: string,
    file: EmbedFileRef,
    lineOffset = 0,
    excluded?: ReadonlyArray<[number, number]>
): LineEmbed[] {
    const out: LineEmbed[] = [];
    for (const m of scanLineEmbedsBalanced(line)) {
        if (excluded && isOffsetInRanges(excluded, lineOffset + m.start)) continue;
        let matched = false;
        let width: number | null = null;
        if (m.kind === 'wiki') {
            const pipe = m.innerOrAlt.indexOf('|');
            const targetPart = (pipe >= 0 ? m.innerOrAlt.slice(0, pipe) : m.innerOrAlt).trim();
            if (targetMatches(targetPart, file)) {
                matched = true;
                if (pipe >= 0) {
                    const alias = m.innerOrAlt.slice(pipe + 1).trim();
                    if (SIZE_ALIAS_RE.test(alias)) {
                        const w = /^(\d+)/.exec(alias);
                        if (w) width = Number(w[1]);
                    }
                }
            }
        } else if (targetMatches(extractMarkdownDest(m.destRaw), file)) {
            matched = true;
            const alt = m.innerOrAlt;
            if (ALT_SIZE_SUFFIX_RE.test(alt)) {
                const w = /(\d+)(?:\s*[x×]\s*\d+)?\s*$/.exec(alt);
                if (w) width = Number(w[1]);
            }
        }
        if (matched) out.push({ startCh: m.start, endCh: m.end - 1, width });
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
    const titleMatch = /\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/.exec(trimmed);
    return titleMatch ? trimmed.slice(0, titleMatch.index).trim() : trimmed;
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
export function applyWidthToLineOccurrence(
    line: string,
    file: EmbedFileRef,
    occurrenceIndex: number,
    width: number | null,
    lineOffset = 0,
    excluded?: ReadonlyArray<[number, number]>
): WidthChangeResult {
    let matched = false;
    let changed = false;
    let seen = 0;

    const matches = scanLineEmbedsBalanced(line);
    if (matches.length === 0) return { line, matched: false, changed: false };

    let next = '';
    let cursor = 0;
    for (const m of matches) {
        if (excluded && isOffsetInRanges(excluded, lineOffset + m.start)) continue;
        if (m.kind === 'wiki') {
            const res = rewriteWikilink(m.innerOrAlt, file, width);
            if (!res.matched) continue;
            matched = true;
            if (seen++ !== occurrenceIndex) continue;
            if (res.changed) {
                changed = true;
                next += line.slice(cursor, m.start) + `![[${res.inner}]]`;
                cursor = m.end;
            }
            continue;
        }
        const res = rewriteMarkdownEmbed(m.innerOrAlt, m.destRaw, file, width);
        if (!res.matched) continue;
        matched = true;
        if (seen++ !== occurrenceIndex) continue;
        if (res.changed) {
            changed = true;
            next += line.slice(cursor, m.start) + `![${res.alt}](${m.destRaw})`;
            cursor = m.end;
        }
    }
    if (!changed) return { line, matched, changed: false };
    next += line.slice(cursor);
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

/** Lists every embed targeting `file` in document order, skipping excluded Markdown ranges. */
export function findEmbedOccurrences(content: string, file: EmbedFileRef): EmbedOccurrence[] {
    const excluded = computeMarkdownExcludedRanges(content);
    const out: EmbedOccurrence[] = [];
    let pos = 0;
    let lineIdx = 0;
    while (pos <= content.length) {
        let nl = content.indexOf('\n', pos);
        if (nl < 0) nl = content.length;
        let textEnd = nl;
        if (textEnd > pos && content[textEnd - 1] === '\r') textEnd--;
        const line = content.slice(pos, textEnd);
        const embeds = scanLineEmbeds(line, file, pos, excluded);
        for (let i = 0; i < embeds.length; i++) {
            out.push({ line: lineIdx, indexOnLine: i, startCh: embeds[i].startCh, endCh: embeds[i].endCh });
        }
        if (nl === content.length) break;
        pos = nl + 1;
        lineIdx++;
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
    for (const m of scanLineEmbedsBalanced(line)) {
        const target = m.kind === 'wiki'
            ? m.innerOrAlt.split('|')[0].trim().split('#')[0]
            : extractMarkdownDest(m.destRaw);
        matches.push({ target, startCh: m.start, endCh: m.end - 1 });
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
        const occurrences = findEmbedOccurrences(content, file);
        if (occurrences.length === 0) return 'not-found';
        let best = occurrences[0];
        let bestDist = Math.abs(best.line - cursorLine);
        for (let i = 1; i < occurrences.length; i++) {
            const d = Math.abs(occurrences[i].line - cursorLine);
            if (d < bestDist) {
                bestDist = d;
                best = occurrences[i];
            }
        }
        idx = best.line;
        occurrence = best.indexOnLine;
    }
    let lineOffset = 0;
    for (let i = 0; i < idx; i++) {
        const nl = content.indexOf('\n', lineOffset);
        if (nl < 0) return 'not-found';
        lineOffset = nl + 1;
    }
    const excluded = computeMarkdownExcludedRanges(content);
    const res = applyWidthToLineOccurrence(lines[idx], file, occurrence, width, lineOffset, excluded);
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
