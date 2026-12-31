import { App, Modal, Notice, Platform, Setting, TFile } from 'obsidian';
import { getMessages } from '../i18n';
import {
    BatchOperation,
    bytesEqual,
    exceedsCanvasLimit,
    formatBytesCompact,
    imageBytesMatchExt,
    isAnimatedImageBytes,
    isBatchEligibleExt,
    planBatchOutput
} from './batch-utils';

const BATCH_IMAGE_EXTS = new Set([
    'png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif', 'gif', 'svg', 'heic', 'heif', 'hif', 'tif', 'tiff', 'ico'
]);

export type BatchScope = 'note' | 'folder' | 'vault';

export interface BatchOptions {
    op: BatchOperation;
    /** Encoding quality: 0..1 ratio, or a 40..100 slider value (normalized before use). */
    quality: number;
    maxEdge: number;
}

export const BATCH_MAX_EDGE_MIN = 16;
export const BATCH_MAX_EDGE_MAX = 12000;

/** Whether the encoding-quality control affects the selected operation. */
export function isBatchQualityApplicable(op: BatchOperation): boolean {
    // Grayscale/invert still re-encode JPG/WebP sources with the quality value.
    return op !== 'to-png';
}

export function isValidBatchMaxEdge(value: number): boolean {
    return Number.isInteger(value) && value >= BATCH_MAX_EDGE_MIN && value <= BATCH_MAX_EDGE_MAX;
}

export function parseBatchMaxEdgeInput(value: string): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

export interface BatchResult {
    ok: number;
    skipped: number;
    failed: number;
    savedBytes: number;
    /** Another batch is already running; nothing was processed. */
    busy?: boolean;
    /** Number of files whose original bytes/path could not be fully restored after a failed write. */
    rollbackFailed?: number;
    /** Number of files skipped because no recovery backup could be created. */
    backupFailed?: number;
    /** Hidden recovery backups that remain on disk after a failed write. */
    backupsKept?: string[];
}

let batchRunning = false;

export function isBatchRunning(): boolean {
    return batchRunning;
}

function isLibraryImage(file: TFile): boolean {
    return BATCH_IMAGE_EXTS.has(file.extension.toLowerCase());
}

/**
 * Collects image files for a batch scope. Note scope follows embeds and links in
 * the note (via metadataCache), folder scope looks at direct siblings, and vault
 * scope lists all images. Ineligible formats remain in the list so they can be
 * reported as skipped.
 */
export function collectBatchFiles(app: App, scope: BatchScope, noteFile: TFile | null): TFile[] {
    const files: TFile[] = [];
    const seen = new Set<string>();
    const add = (file: TFile | null) => {
        if (!file || !isLibraryImage(file) || seen.has(file.path)) return;
        seen.add(file.path);
        files.push(file);
    };

    if (scope === 'note') {
        const note = noteFile ?? app.workspace.getActiveFile();
        if (note) {
            const cache = app.metadataCache.getFileCache(note);
            const refs = [...(cache?.embeds ?? []), ...(cache?.links ?? [])];
            for (const ref of refs) {
                const resolved = app.metadataCache.getFirstLinkpathDest(ref.link, note.path);
                if (resolved instanceof TFile) add(resolved);
            }
        }
        return files;
    }

    if (scope === 'folder') {
        const note = noteFile ?? app.workspace.getActiveFile();
        const folder = note?.parent ?? app.vault.getRoot();
        for (const child of folder.children) {
            if (child instanceof TFile) add(child);
        }
        return files;
    }

    for (const file of app.vault.getFiles()) {
        add(file);
    }
    return files;
}

interface DrawableSource {
    source: CanvasImageSource;
    width: number;
    height: number;
    release: () => void;
}

async function loadDrawable(blob: Blob): Promise<DrawableSource | null> {
    try {
        if (typeof createImageBitmap === 'function') {
            const bitmap = await createImageBitmap(blob);
            return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
        }
    } catch {
        // Fall through to <img> decoding.
    }
    try {
        const url = URL.createObjectURL(blob);
        const img = activeDocument.createElement('img');
        const loaded = new Promise<boolean>(resolve => {
            img.onload = () => resolve(true);
            img.onerror = () => resolve(false);
        });
        img.src = url;
        const ok = await loaded;
        if (!ok) {
            URL.revokeObjectURL(url);
            return null;
        }
        return { source: img, width: img.naturalWidth, height: img.naturalHeight, release: () => URL.revokeObjectURL(url) };
    } catch {
        return null;
    }
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality: number | undefined): Promise<Blob | null> {
    return new Promise(resolve => {
        try {
            canvas.toBlob(blob => resolve(blob), mime, quality);
        } catch {
            resolve(null);
        }
    });
}

/** Accepts either a 0..1 ratio or a 40..100 slider percentage and clamps it to a safe encoder range. */
export function normalizeBatchQuality(value: number): number {
    const normalized = value > 1 ? value / 100 : value;
    return Math.max(0.05, Math.min(1, Number.isFinite(normalized) ? normalized : 1));
}

function mimeForPlan(mime: 'image/jpeg' | 'image/png' | 'image/webp' | 'same', ext: string): string {
    if (mime !== 'same') return mime;
    const lower = ext.toLowerCase();
    if (lower === 'jpg' || lower === 'jpeg') return 'image/jpeg';
    if (lower === 'webp') return 'image/webp';
    return 'image/png';
}

/**
 * Decodes one image, applies the requested operation on a canvas and encodes
 * the result. Returns null when the image is skipped (ineligible format,
 * animated image, encoder fallback to a different format, no visible change,
 * or compression would not make the file smaller).
 */
async function processImageBytes(
    bytes: ArrayBuffer,
    ext: string,
    options: BatchOptions
): Promise<{ bytes: ArrayBuffer; newExt: string } | null> {
    const plan = planBatchOutput(ext, options.op);
    if (!plan) return null;
    // Trust the bytes, not the extension: a mislabeled file (for example an
    // animated WebP saved as .png) must never be re-encoded as a single frame.
    if (!imageBytesMatchExt(bytes, ext)) return null;
    if (isAnimatedImageBytes(bytes)) return null;

    const drawable = await loadDrawable(new Blob([bytes]));
    if (!drawable) return null;

    try {
        const sw = drawable.width;
        const sh = drawable.height;
        if (!Number.isFinite(sw) || !Number.isFinite(sh) || sw <= 0 || sh <= 0) return null;

        let tw = sw;
        let th = sh;
        if (options.op === 'resize') {
            const limit = Math.round(options.maxEdge);
            if (!Number.isFinite(limit) || limit <= 0) return null;
            const longest = Math.max(sw, sh);
            if (longest <= limit) return null;
            const ratio = limit / longest;
            tw = Math.max(1, Math.round(sw * ratio));
            th = Math.max(1, Math.round(sh * ratio));
        }
        if (exceedsCanvasLimit(tw, th, Platform.isMobileApp)) return null;

        const canvas = activeDocument.createElement('canvas');
        canvas.width = tw;
        canvas.height = th;
        try {
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;

            const mime = mimeForPlan(plan.mime, ext);
            if (mime === 'image/jpeg') {
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, tw, th);
            }
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(drawable.source, 0, 0, tw, th);

            if (options.op === 'grayscale' || options.op === 'invert') {
                try {
                    const imageData = ctx.getImageData(0, 0, tw, th);
                    const data = imageData.data;
                    if (options.op === 'grayscale') {
                        for (let i = 0; i < data.length; i += 4) {
                            const y = Math.round(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
                            data[i] = y;
                            data[i + 1] = y;
                            data[i + 2] = y;
                        }
                    } else {
                        for (let i = 0; i < data.length; i += 4) {
                            data[i] = 255 - data[i];
                            data[i + 1] = 255 - data[i + 1];
                            data[i + 2] = 255 - data[i + 2];
                        }
                    }
                    ctx.putImageData(imageData, 0, 0);
                } catch {
                    // A tainted canvas (cross-origin source that slipped through) cannot be read.
                    return null;
                }
            }

            const quality = normalizeBatchQuality(options.quality);
            const outBlob = await canvasToBlob(canvas, mime, mime === 'image/png' ? undefined : quality);
            if (!outBlob || outBlob.size === 0) return null;
            // Canvas silently falls back to PNG when the requested encoder is unavailable.
            const declaredMime = (outBlob.type || '').toLowerCase();
            if (declaredMime && declaredMime !== mime) return null;
            const outBytes = await outBlob.arrayBuffer();
            if (!imageBytesMatchExt(outBytes, plan.ext)) return null;
            if (options.op === 'compress' && outBytes.byteLength >= bytes.byteLength) return null;

            return { bytes: outBytes, newExt: plan.ext };
        } finally {
            canvas.width = 0;
            canvas.height = 0;
        }
    } finally {
        drawable.release();
    }
}

function normalizeExt(ext: string): string {
    const lower = ext.toLowerCase();
    return lower === 'jpeg' ? 'jpg' : lower;
}

async function sameFileContent(app: App, file: TFile, expected: ArrayBuffer): Promise<boolean> {
    try {
        const latest = await app.vault.readBinary(file);
        return bytesEqual(latest, expected);
    } catch {
        return false;
    }
}

export type BatchCommitResult = 'ok' | 'skipped' | 'backup-failed' | 'rollback-failed';

/** Receives the vault path of every recovery backup that was kept on disk. */
export type BackupReporter = (path: string) => void;

function backupPrefix(file: TFile): string {
    return file.parent && !file.parent.isRoot()
        ? `${file.parent.path}/.flashview-backups/`
        : '.flashview-backups/';
}

function backupStamp(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Creates the hidden backup folder when needed; returns null if it cannot be ensured. */
async function ensureBackupDir(app: App, file: TFile): Promise<string | null> {
    const prefix = backupPrefix(file);
    const dir = prefix.slice(0, -1);
    try {
        const adapter = app.vault.adapter;
        if (!(await adapter.exists(dir))) {
            await adapter.mkdir(dir);
        }
        return prefix;
    } catch {
        return null;
    }
}

/** Writes a recovery copy into a hidden backup folder before touching the file. */
async function createBackupBytes(app: App, file: TFile, data: ArrayBuffer, label: string): Promise<string | null> {
    const prefix = await ensureBackupDir(app, file);
    if (!prefix) return null;
    const path = `${prefix}${file.basename}.${backupStamp()}.${label}.bak`;
    try {
        // Hidden folders are not indexed by the Vault, so write through the adapter.
        await app.vault.adapter.writeBinary(path, data.slice(0));
        return path;
    } catch {
        try {
            await app.vault.adapter.rmdir(prefix.slice(0, -1), false);
        } catch {
            // Best-effort cleanup of a folder created for a failed backup.
        }
        return null;
    }
}

/** Removes a backup after a successful operation; false means it is still on disk. */
async function cleanupBackup(app: App, path: string): Promise<boolean> {
    try {
        await app.vault.adapter.remove(path);
    } catch {
        // A leftover hidden backup is harmless compared with losing data; the
        // caller reports its path so the user can remove it later.
        return false;
    }
    const slash = path.lastIndexOf('/');
    if (slash > 0) {
        try {
            await app.vault.adapter.rmdir(path.slice(0, slash), false);
        } catch {
            // The folder still holds other recovery copies (or cannot be removed);
            // the backup file itself was cleaned up.
        }
    }
    return true;
}

interface RecoveryResult {
    restored: boolean;
    /** Recovery copies that remain on disk and must be reported to the user. */
    kept: string[];
}

/**
 * Best-effort recovery after a failed in-place write. The current bytes on disk
 * (truncated output or an external write) are copied aside before the original
 * bytes are written back; if they cannot be preserved the file is not
 * overwritten and the original backup stays on disk. Creating the current copy
 * is awaited, so the bytes are re-read and compared again before restoring;
 * an external change in that window aborts the restore and keeps both copies.
 */
async function recoverFailedWrite(
    app: App,
    file: TFile,
    input: ArrayBuffer,
    originalBackup: string
): Promise<RecoveryResult> {
    let current: ArrayBuffer | null;
    try {
        current = await app.vault.readBinary(file);
    } catch {
        current = null;
    }
    if (current === null) {
        return { restored: false, kept: [originalBackup] };
    }
    if (bytesEqual(current, input)) {
        const removed = await cleanupBackup(app, originalBackup);
        return { restored: true, kept: removed ? [] : [originalBackup] };
    }
    const preserved = await createBackupBytes(app, file, current, 'current');
    if (!preserved) {
        return { restored: false, kept: [originalBackup] };
    }
    let latest: ArrayBuffer | null;
    try {
        latest = await app.vault.readBinary(file);
    } catch {
        latest = null;
    }
    if (latest === null || !bytesEqual(latest, current)) {
        // The file changed while the current copy was being saved; do not
        // overwrite the external content, keep both recovery copies.
        return { restored: false, kept: [originalBackup, preserved] };
    }
    try {
        await app.vault.modifyBinary(file, input);
    } catch {
        return { restored: false, kept: [originalBackup, preserved] };
    }
    const kept = [preserved];
    if (!(await cleanupBackup(app, originalBackup))) kept.push(originalBackup);
    return { restored: true, kept };
}

/**
 * Writes one processed result back to the vault. The original bytes are
 * re-read and compared right before writing, so concurrent edits are skipped
 * instead of overwritten. A recovery copy is created first; when it cannot be
 * created the file is skipped untouched. Because creating the copy is awaited,
 * identity and bytes are checked again afterwards before overwriting. Format
 * changes rename first, re-check identity and bytes after the rename await
 * (external changes abort the write and rename back), and roll back path plus
 * bytes when the write fails. Any on-disk copy that had to be kept is reported.
 */
export async function commitProcessedImage(
    app: App,
    file: TFile,
    input: ArrayBuffer,
    out: { bytes: ArrayBuffer; newExt: string },
    reportBackup?: BackupReporter
): Promise<BatchCommitResult> {
    const sameExt = normalizeExt(file.extension) === out.newExt;
    if (sameExt) {
        const path = file.path;
        if (!(await sameFileContent(app, file, input))) return 'skipped';
        const backup = await createBackupBytes(app, file, input, 'original');
        if (!backup) return 'backup-failed';
        // The backup write is asynchronous: a sync plugin or the user may have
        // written or renamed the file meanwhile. Only overwrite when it is still
        // the same file with the bytes that were just backed up.
        const stillOurs = file.path === path
            && app.vault.getAbstractFileByPath(path) === file
            && await sameFileContent(app, file, input);
        if (!stillOurs) {
            if (!(await cleanupBackup(app, backup))) reportBackup?.(backup);
            return 'skipped';
        }
        try {
            await app.vault.modifyBinary(file, out.bytes);
            if (!(await cleanupBackup(app, backup))) reportBackup?.(backup);
            return 'ok';
        } catch (err) {
            const recovery = await recoverFailedWrite(app, file, input, backup);
            for (const keptPath of recovery.kept) reportBackup?.(keptPath);
            if (!recovery.restored) return 'rollback-failed';
            throw err;
        }
    }
    const dir = file.parent && !file.parent.isRoot() ? `${file.parent.path}/` : '';
    const newPath = `${dir}${file.basename}.${out.newExt}`;
    const existing = app.vault.getAbstractFileByPath(newPath);
    if ((existing && existing !== file) || !(await sameFileContent(app, file, input))) return 'skipped';
    const oldPath = file.path;
    const backup = await createBackupBytes(app, file, input, 'original');
    if (!backup) return 'backup-failed';
    // Re-check after the awaited backup write before renaming.
    const stillAtOld = file.path === oldPath
        && app.vault.getAbstractFileByPath(oldPath) === file
        && await sameFileContent(app, file, input);
    if (!stillAtOld) {
        if (!(await cleanupBackup(app, backup))) reportBackup?.(backup);
        return 'skipped';
    }
    try {
        await app.fileManager.renameFile(file, newPath);
    } catch (err) {
        if (!(await cleanupBackup(app, backup))) reportBackup?.(backup);
        throw err;
    }
    // The rename itself is asynchronous; a sync plugin or the user may have
    // written new bytes meanwhile. Abort without touching the external content.
    const stillOurs = file.path === newPath
        && app.vault.getAbstractFileByPath(newPath) === file
        && await sameFileContent(app, file, input);
    if (!stillOurs) {
        try {
            if (file.path !== oldPath) await app.fileManager.renameFile(file, oldPath);
        } catch {
            reportBackup?.(backup);
            return 'rollback-failed';
        }
        if (file.path !== oldPath) {
            reportBackup?.(backup);
            return 'rollback-failed';
        }
        if (!(await cleanupBackup(app, backup))) reportBackup?.(backup);
        return 'skipped';
    }
    try {
        await app.vault.modifyBinary(file, out.bytes);
        if (!(await cleanupBackup(app, backup))) reportBackup?.(backup);
        return 'ok';
    } catch (err) {
        try {
            if (file.path !== oldPath) {
                await app.fileManager.renameFile(file, oldPath);
            }
        } catch {
            reportBackup?.(backup);
            return 'rollback-failed';
        }
        if (file.path !== oldPath) {
            reportBackup?.(backup);
            return 'rollback-failed';
        }
        const recovery = await recoverFailedWrite(app, file, input, backup);
        for (const keptPath of recovery.kept) reportBackup?.(keptPath);
        if (!recovery.restored) return 'rollback-failed';
        throw err;
    }
}

/**
 * Processes files one by one. Same-format results overwrite the original via
 * vault.modifyBinary; format changes use fileManager.renameFile (link update
 * depends on the user's Obsidian setting) then write the new bytes. Before
 * every write the file content is re-read and compared with the bytes that were
 * processed, so concurrent edits are skipped instead of overwritten. A failed
 * format-change write renames back and restores the original bytes when needed.
 */
export async function runBatch(
    app: App,
    files: TFile[],
    options: BatchOptions,
    onProgress?: (done: number, total: number) => void
): Promise<BatchResult> {
    const msg = getMessages();
    const result: BatchResult = { ok: 0, skipped: 0, failed: 0, savedBytes: 0 };
    if (batchRunning) {
        return { ok: 0, skipped: files.length, failed: 0, savedBytes: 0, busy: true };
    }
    batchRunning = true;
    const total = files.length;
    const notice = total > 0 ? new Notice(msg.batchProgress(0, total), 0) : null;

    try {
        for (let i = 0; i < total; i++) {
            const file = files[i];
            notice?.setMessage(msg.batchProgress(i, total));
            try {
                if (!isBatchEligibleExt(file.extension) || !planBatchOutput(file.extension, options.op)) {
                    result.skipped++;
                } else {
                    const input = await app.vault.readBinary(file);
                    const out = await processImageBytes(input, file.extension, options);
                    if (!out) {
                        result.skipped++;
                    } else {
                        const commit = await commitProcessedImage(app, file, input, out, path => {
                            (result.backupsKept ??= []).push(path);
                        });
                        if (commit === 'ok') {
                            result.ok++;
                            if (out.bytes.byteLength < input.byteLength) {
                                result.savedBytes += input.byteLength - out.bytes.byteLength;
                            }
                        } else if (commit === 'skipped') {
                            result.skipped++;
                        } else if (commit === 'backup-failed') {
                            result.skipped++;
                            result.backupFailed = (result.backupFailed ?? 0) + 1;
                        } else {
                            result.rollbackFailed = (result.rollbackFailed ?? 0) + 1;
                            result.failed++;
                        }
                    }
                }
            } catch {
                result.failed++;
            }
            onProgress?.(i + 1, total);
        }
    } finally {
        batchRunning = false;
        notice?.hide();
    }
    return result;
}

export function showBatchResult(result: BatchResult): void {
    const msg = getMessages();
    if (result.busy) {
        new Notice(msg.batchBusy, 4000);
        return;
    }
    const saved = result.savedBytes > 0 ? formatBytesCompact(result.savedBytes) : '';
    new Notice(msg.batchDone(result.ok, result.skipped, result.failed, saved), 6000);
    if ((result.backupFailed ?? 0) > 0) {
        new Notice(msg.batchBackupFailed(result.backupFailed ?? 0), 8000);
    }
    if ((result.rollbackFailed ?? 0) > 0) {
        new Notice(msg.batchRollbackFailed(result.rollbackFailed ?? 0), 8000);
    }
    if (result.backupsKept && result.backupsKept.length > 0) {
        const kept = result.backupsKept;
        // Keep the notice readable when many backups are left behind; full list goes to console.
        const shown = kept.length > 6 ? [...kept.slice(0, 6), `(+${kept.length - 6})`] : kept;
        if (kept.length > 6) console.warn('[flashview-heic] Backups kept:', kept.join(', '));
        new Notice(msg.batchBackupsKept(shown), 12000);
    }
}

export interface BatchModalOptions {
    files?: TFile[];
    defaultScope?: BatchScope;
    noteFile?: TFile | null;
}

export class BatchProcessModal extends Modal {
    private op: BatchOperation = 'compress';
    private quality = 85;
    private maxEdge = 1920;
    private batchScope: BatchScope;

    constructor(app: App, private options: BatchModalOptions = {}) {
        super(app);
        this.batchScope = options.defaultScope ?? 'note';
    }

    onOpen(): void {
        const msg = getMessages();
        this.titleEl.setText(msg.batchTitle);
        const { contentEl } = this;

        contentEl.createEl('p', { cls: 'flashview-modal-note', text: msg.batchEligibleNote });

        let maxEdgeInput: HTMLInputElement | null = null;
        const qualitySetting = new Setting(contentEl)
            .setName(msg.batchQualityLabel)
            .setDesc(msg.batchQualityDesc(this.quality));
        const maxEdgeSetting = new Setting(contentEl)
            .setName(msg.batchMaxEdgeLabel);
        const syncParamVisibility = () => {
            qualitySetting.settingEl.style.display = isBatchQualityApplicable(this.op) ? '' : 'none';
            maxEdgeSetting.settingEl.style.display = this.op === 'resize' ? '' : 'none';
        };

        new Setting(contentEl)
            .setName(msg.batchOpLabel)
            .addDropdown(dropdown => dropdown
                .addOption('compress', msg.batchOpCompress)
                .addOption('to-webp', msg.batchOpWebp)
                .addOption('to-jpeg', msg.batchOpJpeg)
                .addOption('to-png', msg.batchOpPng)
                .addOption('resize', msg.batchOpResize)
                .addOption('grayscale', msg.batchOpGrayscale)
                .addOption('invert', msg.batchOpInvert)
                .setValue(this.op)
                .onChange(value => {
                    this.op = value as BatchOperation;
                    syncParamVisibility();
                }));

        qualitySetting.addSlider(slider => slider
            .setLimits(40, 100, 1)
            .setValue(this.quality)
            .onChange(value => {
                this.quality = value;
                qualitySetting.setDesc(msg.batchQualityDesc(value));
            }));

        maxEdgeSetting.addText(text => {
            text.inputEl.type = 'number';
            text.inputEl.min = String(BATCH_MAX_EDGE_MIN);
            text.inputEl.max = String(BATCH_MAX_EDGE_MAX);
            text.setValue(String(this.maxEdge))
                .onChange(value => {
                    this.maxEdge = parseBatchMaxEdgeInput(value);
                });
            text.inputEl.addClass('flashview-text-input');
            maxEdgeInput = text.inputEl;
        });
        syncParamVisibility();

        if (this.options.files) {
            contentEl.createEl('p', { cls: 'flashview-modal-note', text: msg.librarySelected(this.options.files.length) });
        } else {
            new Setting(contentEl)
                .setName(msg.batchScopeLabel)
                .addDropdown(dropdown => dropdown
                    .addOption('note', msg.batchScopeNote)
                    .addOption('folder', msg.batchScopeFolder)
                    .addOption('vault', msg.batchScopeVault)
                    .setValue(this.batchScope)
                    .onChange(value => {
                        this.batchScope = value as BatchScope;
                    }));
        }

        const row = contentEl.createDiv({ cls: 'flashview-modal-buttons' });
        const cancel = row.createEl('button', { text: msg.renameCancel, attr: { type: 'button' } });
        cancel.addEventListener('click', () => this.close());
        const start = row.createEl('button', { text: msg.batchStart, cls: 'mod-cta', attr: { type: 'button' } });
        start.disabled = isBatchRunning();
        start.addEventListener('click', () => {
            if (isBatchRunning()) {
                new Notice(msg.batchBusy, 4000);
                return;
            }
            if (this.op === 'resize' && !isValidBatchMaxEdge(this.maxEdge)) {
                new Notice(msg.batchMaxEdgeInvalid, 4000);
                syncParamVisibility();
                maxEdgeInput?.focus();
                return;
            }
            const files = this.options.files ?? collectBatchFiles(this.app, this.batchScope, this.options.noteFile ?? null);
            const options: BatchOptions = { op: this.op, quality: this.quality / 100, maxEdge: this.maxEdge };
            this.close();
            if (files.length === 0) {
                new Notice(msg.batchNoFiles);
                return;
            }
            void runBatch(this.app, files, options).then(showBatchResult);
        });
    }

    onClose(): void {
        this.contentEl.empty();
    }
}
