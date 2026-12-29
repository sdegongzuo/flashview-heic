import type { App, Editor, MarkdownFileInfo, MarkdownView } from 'obsidian';
import { Notice } from 'obsidian';
import { getMessages } from '../i18n';
import type { FlashViewSettings } from '../settings';
import { buildPastedBaseNames, extensionFromMime, normalizeImageExt, resolvePasteTarget } from './paste-utils';

export type PasteTargetInfo = MarkdownView | MarkdownFileInfo;

export interface ImagePasteDeps {
    app: App;
    getSettings: () => FlashViewSettings;
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'svg', 'heic', 'heif', 'tif', 'tiff', 'ico']);
const SKIP_RESIZE_EXTS = new Set(['gif', 'svg', 'heic', 'heif', 'ico']);

function isImageLike(file: File): boolean {
    if ((file.type || '').toLowerCase().startsWith('image/')) return true;
    const ext = normalizeImageExt(file.name.split('.').pop() ?? '');
    return IMAGE_EXTS.has(ext) || ext === 'tif';
}

function fileExt(file: File): string {
    const dot = file.name.lastIndexOf('.');
    const fromName = dot > 0 ? normalizeImageExt(file.name.slice(dot + 1)) : '';
    if (fromName && IMAGE_EXTS.has(fromName)) return fromName;
    return normalizeImageExt(extensionFromMime(file.type));
}

function timestampName(date: Date): string {
    const p = (n: number) => (n < 10 ? '0' + n : String(n));
    return `Pasted image ${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

interface DrawableSource {
    source: CanvasImageSource;
    width: number;
    height: number;
    close: () => void;
}

async function loadDrawable(blob: Blob): Promise<DrawableSource | null> {
    try {
        if (typeof createImageBitmap === 'function') {
            const bitmap = await createImageBitmap(blob);
            return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
        }
    } catch {
        // Fall through to <img> decoding.
    }
    try {
        const url = URL.createObjectURL(blob);
        const img = activeDocument.createElement('img');
        img.decoding = 'async';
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
        return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
    } catch {
        return null;
    }
}

function encodeCanvas(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
    return new Promise(resolve => {
        try {
            canvas.toBlob(blob => resolve(blob), mime, Math.max(0.05, Math.min(1, quality)));
        } catch {
            resolve(null);
        }
    });
}

export interface ReencodeOptions {
    mime: 'image/webp' | 'image/jpeg' | 'image/png';
    quality: number;
    maxLongEdge: number;
}

/** Decodes an image blob, optionally downscales it and re-encodes it with canvas. */
export async function reencodeImage(blob: Blob, options: ReencodeOptions): Promise<Blob | null> {
    const drawable = await loadDrawable(blob);
    if (!drawable) return null;
    try {
        let width = drawable.width;
        let height = drawable.height;
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
        if (options.maxLongEdge > 0 && Math.max(width, height) > options.maxLongEdge) {
            const ratio = options.maxLongEdge / Math.max(width, height);
            width = Math.max(1, Math.round(width * ratio));
            height = Math.max(1, Math.round(height * ratio));
        }
        const canvas = activeDocument.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        if (options.mime === 'image/jpeg') {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, width, height);
        }
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(drawable.source, 0, 0, width, height);
        const out = await encodeCanvas(canvas, options.mime, options.quality);
        if (!out || out.size === 0) return null;
        return out;
    } finally {
        drawable.close();
    }
}

/**
 * Intercepts image paste / drop events in the Markdown editor, names the files
 * from a template, optionally re-encodes screenshot formats, saves them through
 * Obsidian's attachment settings and inserts embeds at the cursor.
 */
export class ImagePasteHandler {
    constructor(private deps: ImagePasteDeps) {}

    async handlePaste(evt: ClipboardEvent, editor: Editor, info: PasteTargetInfo): Promise<boolean> {
        const cd = evt.clipboardData;
        if (!cd) return false;
        return this.intercept(evt, this.collectFiles(cd), editor, info);
    }

    async handleDrop(evt: DragEvent, editor: Editor, info: PasteTargetInfo): Promise<boolean> {
        const dt = evt.dataTransfer;
        if (!dt) return false;
        return this.intercept(evt, Array.from(dt.files ?? []), editor, info);
    }

    private collectFiles(dt: DataTransfer): File[] {
        const direct = Array.from(dt.files ?? []);
        if (direct.length > 0) return direct;
        const files: File[] = [];
        for (const item of Array.from(dt.items ?? [])) {
            if (item.kind !== 'file') continue;
            const file = item.getAsFile();
            if (file) files.push(file);
        }
        return files;
    }

    private intercept(evt: Event, files: File[], editor: Editor, info: PasteTargetInfo): boolean {
        const settings = this.deps.getSettings();
        const featureOn = settings.pasteImageRename || settings.pasteConvertFormat !== 'none' || settings.pasteMaxLongEdge > 0;
        if (!featureOn) return false;
        if (files.length === 0 || files.length > 50) return false;
        if (!files.every(isImageLike) || files.some(f => !fileExt(f))) return false;

        evt.preventDefault();
        const sourcePath = info?.file?.path ?? this.deps.app.workspace.getActiveFile()?.path ?? '';
        const noteName = info?.file?.basename ?? 'Untitled';
        void this.saveFiles(files, editor, sourcePath, noteName, settings);
        return true;
    }

    private async saveFiles(
        files: File[],
        editor: Editor,
        sourcePath: string,
        noteName: string,
        settings: FlashViewSettings
    ): Promise<void> {
        const msg = getMessages();
        const app = this.deps.app;
        const now = new Date();
        const names = settings.pasteImageRename
            ? buildPastedBaseNames(settings.pasteNameTemplate, { noteName, date: now }, files.length)
            : files.map((_, i) => files.length > 1 ? `${timestampName(now)}-${i + 1}` : timestampName(now));

        const embeds: string[] = [];
        const createdNames: string[] = [];

        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            const sourceExt = fileExt(file);
            const plan = resolvePasteTarget(sourceExt, settings.pasteConvertFormat);
            let outBlob: Blob = file;
            let outExt = sourceExt;

            try {
                if (plan.mime) {
                    const converted = await reencodeImage(file, {
                        mime: plan.mime,
                        quality: settings.pasteConvertQuality / 100,
                        maxLongEdge: settings.pasteMaxLongEdge
                    });
                    // Keep the original when re-encoding would not make the file smaller.
                    if (converted && converted.size < file.size) {
                        outBlob = converted;
                        outExt = plan.ext;
                    }
                } else if (settings.pasteMaxLongEdge > 0 && !SKIP_RESIZE_EXTS.has(sourceExt)) {
                    const mime: ReencodeOptions['mime'] =
                        sourceExt === 'jpg' ? 'image/jpeg' :
                        sourceExt === 'webp' ? 'image/webp' : 'image/png';
                    const resized = await reencodeImage(file, {
                        mime,
                        quality: settings.pasteConvertQuality / 100,
                        maxLongEdge: settings.pasteMaxLongEdge
                    });
                    if (resized) {
                        outBlob = resized;
                        outExt = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
                    }
                }
            } catch {
                // Fall back to the original bytes whenever re-encoding fails.
                outBlob = file;
                outExt = sourceExt;
            }

            const baseName = names[i] || `image-${i + 1}`;
            const targetPath = await app.fileManager.getAvailablePathForAttachment(
                `${baseName}.${outExt}`,
                sourcePath || undefined
            );
            const buffer = await outBlob.arrayBuffer();
            const created = await app.vault.createBinary(targetPath, buffer);
            const link = app.fileManager.generateMarkdownLink(created, sourcePath || '');
            embeds.push(`!${link}`);
            createdNames.push(created.name);
        }

        if (embeds.length === 0) return;
        editor.replaceSelection(embeds.join('\n'));
        if (createdNames.length === 1) {
            new Notice(msg.pasteSaved(1, createdNames[0]));
        } else {
            new Notice(msg.pasteSaved(createdNames.length, createdNames[0]));
        }
    }
}
