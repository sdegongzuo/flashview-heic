import type { App } from 'obsidian';
import { TFile } from 'obsidian';
import {
    computeMarkdownExcludedRanges,
    isOffsetInRanges,
    scanLineEmbedsBalanced
} from './note-image-utils';

export type GalleryScope = 'note' | 'folder' | 'vault';

export type RenameImageResult =
    | { ok: true; file: TFile }
    | { ok: false; reason: 'empty' | 'unchanged' | 'exists' | 'failed' };

const FORBIDDEN_PATH_CHARS = /[\\/:*?"<>|]/g;

function stripControlChars(input: string): string {
    let out = '';
    for (let i = 0; i < input.length; i++) {
        const code = input.charCodeAt(i);
        if (code >= 0x20 && code !== 0x7f) {
            out += input[i];
        }
    }
    return out;
}

/**
 * Normalizes a user-supplied image base name: trims whitespace, removes forbidden
 * path characters and control chars, strips a duplicate matching extension, and
 * returns empty string if the result is invalid.
 */
export function sanitizeImageBaseName(raw: string, currentExt?: string): string {
    let name = stripControlChars(raw).replace(FORBIDDEN_PATH_CHARS, '').trim();
    if (!name) return '';

    if (currentExt) {
        const extClean = currentExt.replace(/^\.+/, '').trim().toLowerCase();
        if (extClean) {
            const suffix = `.${extClean}`;
            if (name.toLowerCase().endsWith(suffix)) {
                name = name.slice(0, -suffix.length);
            }
        }
    }

    // Windows filenames cannot end with dots or spaces
    name = name.replace(/[.\s]+$/, '').trim();
    if (!name || name === '.' || name === '..') return '';
    return name;
}

/**
 * Renames a vault image using Obsidian's FileManager so all internal links
 * across the vault are rewritten automatically.
 */
export async function renameVaultImage(
    app: App,
    file: TFile,
    newBaseName: string
): Promise<RenameImageResult> {
    const sanitized = sanitizeImageBaseName(newBaseName, file.extension);
    if (!sanitized) return { ok: false, reason: 'empty' };
    if (sanitized === file.basename) return { ok: false, reason: 'unchanged' };

    const parentPath = file.parent && !file.parent.isRoot() ? file.parent.path : '';
    const newName = file.extension ? `${sanitized}.${file.extension}` : sanitized;
    const newPath = parentPath ? `${parentPath}/${newName}` : newName;

    const existing = app.vault.getAbstractFileByPath(newPath);
    if (existing && existing !== file) {
        return { ok: false, reason: 'exists' };
    }

    try {
        await app.fileManager.renameFile(file, newPath);
        return { ok: true, file };
    } catch {
        return { ok: false, reason: 'failed' };
    }
}

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function normalizeVaultRelPath(raw: string): string {
    let cleaned = raw.trim().replace(/\\/g, '/');
    if (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
    if (cleaned.startsWith('/')) cleaned = cleaned.slice(1);
    return cleaned.toLowerCase();
}

export interface EmbedRemovalOptions {
    /** Path of the note whose content is being edited. Required for link resolution. */
    sourcePath?: string;
    /** Obsidian's metadataCache.getFirstLinkpathDest (bound). Without it only exact vault paths match. */
    resolveLinkpathDest?: (linkpath: string, sourcePath: string) => TFile | null | undefined;
}

function cleanLinkpath(decoded: string): string {
    let cleaned = decoded.trim().replace(/\\/g, '/');
    if (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
    if (cleaned.startsWith('/')) cleaned = cleaned.slice(1);
    return cleaned;
}

/**
 * Determines whether an embed target refers to `file`. Without `opts` this is the
 * pure legacy text helper (path or basename match). With `opts` (trash flow), link
 * resolution in the source note always takes precedence over raw string equality
 * (e.g. ![[photo.png]] inside notes/ resolves to notes/photo.png, not root photo.png),
 * and bare basenames are never guessed. If resolution is unavailable, only exact
 * case-sensitive vault path matches are accepted.
 */
function targetMatchesFile(rawTarget: string, file: TFile, opts?: EmbedRemovalOptions): boolean {
    const withoutAnchor = rawTarget.split('#')[0] ?? rawTarget;
    const decoded = cleanLinkpath(safeDecode(withoutAnchor));
    if (!decoded) return false;
    if (!opts) {
        return normalizeVaultRelPath(decoded) === file.path.toLowerCase()
            || decoded.toLowerCase() === file.name.toLowerCase();
    }
    const resolve = opts.resolveLinkpathDest;
    const sourcePath = opts.sourcePath;
    if (resolve && sourcePath) {
        try {
            const resolved = resolve(decoded, sourcePath);
            return Boolean(resolved && typeof resolved.path === 'string' && resolved.path === file.path);
        } catch {
            return false;
        }
    }
    return decoded === file.path;
}

function extractMarkdownImagePath(dest: string): string {
    const trimmed = dest.trim();
    if (trimmed.startsWith('<')) {
        const closeIdx = trimmed.indexOf('>');
        if (closeIdx > 1) return trimmed.slice(1, closeIdx);
    }
    const titleMatch = /\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/.exec(trimmed);
    return titleMatch ? trimmed.slice(0, titleMatch.index).trim() : trimmed;
}

function stripEmbedsFromLine(
    line: string,
    lineOffset: number,
    excluded: ReadonlyArray<[number, number]>,
    file: TFile,
    opts?: EmbedRemovalOptions
): { text: string; count: number } {
    const matches = scanLineEmbedsBalanced(line);
    if (matches.length === 0) return { text: line, count: 0 };

    let count = 0;
    let out = '';
    let cursor = 0;
    for (const m of matches) {
        if (isOffsetInRanges(excluded, lineOffset + m.start)) continue;
        let hit = false;
        if (m.kind === 'wiki') {
            const pipe = m.innerOrAlt.indexOf('|');
            const target = pipe >= 0 ? m.innerOrAlt.slice(0, pipe) : m.innerOrAlt;
            hit = targetMatchesFile(target, file, opts);
        } else {
            const imgPath = extractMarkdownImagePath(m.destRaw);
            hit = targetMatchesFile(imgPath, file, opts);
        }
        if (!hit) continue;
        out += line.slice(cursor, m.start);
        cursor = m.end;
        count++;
    }
    if (count === 0) return { text: line, count: 0 };
    out += line.slice(cursor);
    return { text: out, count };
}

/**
 * Removes wikilink (`![[...]]`) and Markdown (`![...](...)`) embeds that resolve
 * to `file` from note content, skipping frontmatter, code blocks, inline code
 * spans, and comments. Pass `opts.sourcePath` and `opts.resolveLinkpathDest`
 * (Obsidian's metadataCache.getFirstLinkpathDest) so wiki links are matched by
 * their actual resolution in the source note, not by bare basename.
 */
export function removeImageEmbedsFromContent(
    content: string,
    file: TFile,
    opts?: EmbedRemovalOptions
): { content: string; removedCount: number } {
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const excluded = computeMarkdownExcludedRanges(content);
    const kept: string[] = [];
    let removedCount = 0;
    let pos = 0;

    while (pos <= content.length) {
        let nl = content.indexOf('\n', pos);
        if (nl < 0) nl = content.length;
        let textEnd = nl;
        if (textEnd > pos && content[textEnd - 1] === '\r') textEnd--;
        const line = content.slice(pos, textEnd);
        const res = stripEmbedsFromLine(line, pos, excluded, file, opts);
        if (res.count === 0) {
            kept.push(line);
        } else {
            removedCount += res.count;
            if (res.text.trim().length > 0) {
                kept.push(res.text);
            }
        }
        if (nl === content.length) break;
        pos = nl + 1;
    }

    return {
        content: kept.join(eol),
        removedCount,
    };
}

export interface FrozenTrashNote {
    note: TFile;
    path: string;
}

export interface FrozenTrashTarget {
    file: TFile;
    path: string;
    note: FrozenTrashNote | null;
}

/**
 * Captures the active Markdown note whose embeds should be removed at the
 * moment the user confirms a trash action. Returns null when embed cleanup was
 * not requested or no active Markdown note exists. Subsequent active-note
 * changes never redirect the cleanup to another note.
 */
export function freezeTrashNote(app: App, removeEmbeds: boolean): FrozenTrashNote | null {
    if (!removeEmbeds) return null;
    let active: TFile | null = null;
    try {
        active = app.workspace.getActiveFile();
    } catch {
        return null;
    }
    if (!active || active.extension.toLowerCase() !== 'md' || !active.path) return null;
    if (app.vault.getAbstractFileByPath(active.path) !== active) return null;
    return { note: active, path: active.path };
}

/**
 * Freezes a target image's identity (TFile reference + vault path) at
 * confirmation time. Returns null if the vault entry at that path is already a
 * different file or missing, so callers skip it instead of trashing a replacement.
 */
export function freezeTrashTarget(app: App, file: TFile | undefined, note: FrozenTrashNote | null): FrozenTrashTarget | null {
    if (!file || !file.path) return null;
    if (app.vault.getAbstractFileByPath(file.path) !== file) return null;
    return { file, path: file.path, note };
}

export interface FrozenTrashResult {
    trashed: boolean;
    removedEmbeds: number;
    /** True when embed cleanup was skipped because the note changed/replaced during trash. */
    embedCleanupSkipped?: boolean;
}

/**
 * Safely moves a frozen vault image to trash. The target is re-verified right
 * before trashFile; if it was deleted or replaced during the note read, nothing
 * happens. Embed references are resolved (via Obsidian's linkpath resolution in
 * the frozen source note) before the image is trashed, then removed only after
 * trashing succeeded. If the note content or identity changed concurrently, embed
 * cleanup is skipped entirely and reported via embedCleanupSkipped (never re-guessed
 * against post-deletion resolution results).
 */
export async function trashFrozenVaultImage(
    app: App,
    target: FrozenTrashTarget
): Promise<FrozenTrashResult> {
    const { file, path, note } = target;
    const current = app.vault.getAbstractFileByPath(path);
    if (!current || current !== file || file.path !== path) {
        return { trashed: false, removedEmbeds: 0 };
    }

    const cache = app.metadataCache as { getFirstLinkpathDest?: (linkpath: string, sourcePath: string) => TFile | null } | undefined;
    const resolve = typeof cache?.getFirstLinkpathDest === 'function'
        ? (linkpath: string, sourcePath: string) => cache.getFirstLinkpathDest!(linkpath, sourcePath)
        : undefined;
    let planned: { note: TFile; notePath: string; original: string; content: string; count: number } | null = null;
    let noteInvalidatedBeforeTrash = false;
    if (note) {
        const noteCurrent = app.vault.getAbstractFileByPath(note.path);
        if (noteCurrent === note.note && note.note.path === note.path) {
            try {
                const original = await app.vault.read(note.note);
                const res = removeImageEmbedsFromContent(original, file, {
                    sourcePath: note.path,
                    resolveLinkpathDest: resolve
                });
                if (res.removedCount > 0) {
                    const stillSameNote = app.vault.getAbstractFileByPath(note.path) === note.note && note.note.path === note.path;
                    if (stillSameNote) {
                        planned = { note: note.note, notePath: note.path, original, content: res.content, count: res.removedCount };
                    } else {
                        noteInvalidatedBeforeTrash = true;
                    }
                }
            } catch {
                // Unable to read/resolve the note: keep its references untouched.
            }
        }
    }

    // Final identity check right before trashFile (after all async note reads).
    if (app.vault.getAbstractFileByPath(path) !== file || file.path !== path) {
        return { trashed: false, removedEmbeds: 0 };
    }

    try {
        await app.fileManager.trashFile(file);
    } catch {
        return { trashed: false, removedEmbeds: 0 };
    }

    let removedEmbeds = 0;
    let embedCleanupSkipped = noteInvalidatedBeforeTrash;
    if (planned) {
        const plan = planned;
        const noteCurrent = app.vault.getAbstractFileByPath(plan.notePath);
        if (noteCurrent === plan.note && plan.note.path === plan.notePath) {
            try {
                await app.vault.process(plan.note, (content: string) => {
                    // Re-verify inside the callback itself: the note object/path must still
                    // match, the content must be byte-identical, and the trashed image's
                    // original path must NOT have been taken by a different (recreated) file.
                    const noteStillValid =
                        app.vault.getAbstractFileByPath(plan.notePath) === plan.note
                        && plan.note.path === plan.notePath;
                    const occupant = app.vault.getAbstractFileByPath(path);
                    const pathNotReused = !occupant || occupant === file;
                    if (!noteStillValid || !pathNotReused || content !== plan.original) {
                        embedCleanupSkipped = true;
                        return content;
                    }
                    removedEmbeds = plan.count;
                    return plan.content;
                });
            } catch {
                // Keep trashed: true even if note cleanup fails.
            }
        } else {
            embedCleanupSkipped = true;
        }
    }

    return embedCleanupSkipped
        ? { trashed: true, removedEmbeds, embedCleanupSkipped: true }
        : { trashed: true, removedEmbeds };
}

/**
 * Convenience wrapper: freezes the active note and the target file, then
 * performs the frozen trash. Prefer freezeTrashNote + freezeTrashTarget +
 * trashFrozenVaultImage for batch operations so one source note and all target
 * identities are captured together at confirmation time.
 */
export async function trashVaultImage(
    app: App,
    file: TFile,
    removeActiveNoteEmbeds: boolean
): Promise<FrozenTrashResult> {
    const note = freezeTrashNote(app, removeActiveNoteEmbeds);
    const target = freezeTrashTarget(app, file, note);
    if (!target) return { trashed: false, removedEmbeds: 0 };
    return trashFrozenVaultImage(app, target);
}

/**
 * Collects supported image siblings inside `currentFile`'s folder, sorted naturally.
 */
export function collectFolderGallery(
    app: App,
    currentFile: TFile,
    isSupportedExt: (ext: string) => boolean
): { files: TFile[]; initialIndex: number } {
    const parent = currentFile.parent ?? app.vault.getRoot();
    const files: TFile[] = [];
    for (const child of parent.children) {
        if (child instanceof TFile && isSupportedExt(child.extension.toLowerCase())) {
            files.push(child);
        }
    }
    files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    const idx = files.findIndex(f => f.path === currentFile.path);
    return { files, initialIndex: idx >= 0 ? idx : 0 };
}

/**
 * Collects all supported images across the vault, sorted newest-first by mtime.
 */
export function collectVaultGallery(
    app: App,
    currentFile: TFile,
    isSupportedExt: (ext: string) => boolean
): { files: TFile[]; initialIndex: number } {
    const files = app.vault.getFiles().filter(f => isSupportedExt(f.extension.toLowerCase()));
    files.sort((a, b) => {
        const diff = b.stat.mtime - a.stat.mtime;
        if (diff !== 0) return diff;
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
    const idx = files.findIndex(f => f.path === currentFile.path);
    return { files, initialIndex: idx >= 0 ? idx : 0 };
}

export function formatGpsCoordinates(lat: number, lon: number, alt?: number): string {
    const latHem = lat < 0 ? 'S' : 'N';
    const lonHem = lon < 0 ? 'W' : 'E';
    const base = `${Math.abs(lat).toFixed(4)}° ${latHem}, ${Math.abs(lon).toFixed(4)}° ${lonHem}`;
    if (alt !== undefined && Number.isFinite(alt)) {
        return `${base} · ${Math.round(alt)} m`;
    }
    return base;
}

export function buildMapLinks(
    lat: number,
    lon: number
): { osm: string; google: string; apple: string; amap: string } {
    const latStr = lat.toFixed(6);
    const lonStr = lon.toFixed(6);
    return {
        osm: `https://www.openstreetmap.org/?mlat=${latStr}&mlon=${lonStr}#map=16/${latStr}/${lonStr}`,
        google: `https://www.google.com/maps?q=${latStr},${lonStr}`,
        apple: `https://maps.apple.com/?ll=${latStr},${lonStr}&q=${latStr},${lonStr}`,
        amap: `https://uri.amap.com/marker?position=${lonStr},${latStr}`,
    };
}

/**
 * Pure in-memory lookup of all vault notes that link or embed `file` using
 * Obsidian's resolvedLinks metadata cache (zero disk I/O).
 */
export function findImageBacklinks(app: App, file: TFile): TFile[] {
    const resolved = app.metadataCache?.resolvedLinks;
    if (!resolved) return [];

    const results: TFile[] = [];
    const seen = new Set<string>();
    const targetPath = file.path;

    for (const [sourcePath, targets] of Object.entries(resolved)) {
        if (!targets || !Object.prototype.hasOwnProperty.call(targets, targetPath)) continue;
        if ((targets[targetPath] ?? 0) <= 0) continue;
        if (seen.has(sourcePath)) continue;
        const abstract = app.vault.getAbstractFileByPath(sourcePath);
        if (abstract instanceof TFile) {
            seen.add(sourcePath);
            results.push(abstract);
        }
    }

    results.sort((a, b) => a.basename.localeCompare(b.basename, undefined, { numeric: true, sensitivity: 'base' }));
    return results;
}

export interface PhotoCaptionInput {
    width?: number;
    height?: number;
    exif?: {
        make?: string;
        model?: string;
        focalLength?: number;
        fNumber?: number;
        exposureTime?: number;
        iso?: number;
        dateTimeOriginal?: string;
    };
}

function formatCaptionDate(raw: string): string {
    const match = /^(\d{4})[:-](\d{2})[:-](\d{2})/.exec(raw.trim());
    return match ? `${match[1]}-${match[2]}-${match[3]}` : raw.trim();
}

function formatCaptionExposure(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds >= 1) return `${Number(seconds.toFixed(2))} s`;
    return `1/${Math.max(1, Math.round(1 / seconds))} s`;
}

/**
 * Formats a concise, publication-ready caption string from photo EXIF or dimensions.
 */
export function formatPhotoCaption(fileName: string, info?: PhotoCaptionInput | null): string {
    const exif = info?.exif;
    const parts: string[] = [];

    if (exif?.dateTimeOriginal) {
        parts.push(formatCaptionDate(exif.dateTimeOriginal));
    }

    if (exif?.make || exif?.model) {
        const make = exif.make?.trim() ?? '';
        const model = exif.model?.trim() ?? '';
        const camera = make && model
            ? (model.toLowerCase().includes(make.toLowerCase()) ? model : `${make} ${model}`)
            : (model || make);
        if (camera) parts.push(camera);
    }

    if (exif?.focalLength !== undefined && Number.isFinite(exif.focalLength) && exif.focalLength > 0) {
        parts.push(`${Number(exif.focalLength.toFixed(1))} mm`);
    }
    if (exif?.fNumber !== undefined && Number.isFinite(exif.fNumber) && exif.fNumber > 0) {
        parts.push(`f/${Number(exif.fNumber.toFixed(2))}`);
    }
    if (exif?.exposureTime !== undefined && Number.isFinite(exif.exposureTime) && exif.exposureTime > 0) {
        parts.push(formatCaptionExposure(exif.exposureTime));
    }
    if (exif?.iso !== undefined && Number.isFinite(exif.iso) && exif.iso > 0) {
        parts.push(`ISO ${Math.round(exif.iso)}`);
    }

    if (parts.length > 0) {
        return parts.join(' · ');
    }

    const fallback: string[] = [];
    if (fileName.trim()) fallback.push(fileName.trim());
    if (info?.width && info?.height && info.width > 0 && info.height > 0) {
        fallback.push(`${info.width}×${info.height}`);
    }
    return fallback.join(' · ');
}
