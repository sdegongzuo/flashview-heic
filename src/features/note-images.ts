import type { App, TFile } from 'obsidian';
import { requestUrl } from 'obsidian';
import { getMessages } from '../i18n';
import {
    ImageLinkReplacement,
    collectExternalImageTargets,
    dataImageToBytes,
    detectImageExtFromBytes,
    estimateBase64Bytes,
    parseDataImageUri,
    planRemoteImageName,
    replaceExternalImageTargets
} from './note-image-utils';

const MAX_REMOTE_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_REMOTE_IMAGE_COUNT = 100;
const MAX_TOTAL_IMPORT_BYTES = 200 * 1024 * 1024;

// Track the TFile object identity so renaming the note mid-download cannot leak a lock.
const inFlightNotes = new Set<TFile>();

export interface ImportNoteImagesResult {
    saved: number;
    failed: number;
    total: number;
}

function describeHosts(targets: string[]): string {
    const hosts = new Set<string>();
    for (const target of targets) {
        if (target.toLowerCase().startsWith('data:')) continue;
        try {
            hosts.add(new URL(target).host);
        } catch {
            // Ignore malformed URLs; they will fail validation later.
        }
    }
    const list = [...hosts];
    if (list.length === 0) return '';
    return list.length <= 3 ? list.join(', ') : `${list.slice(0, 3).join(', ')} +${list.length - 3}`;
}

/**
 * Downloads external (http/https) and decodes Base64 inline images referenced
 * in a note into the vault's attachment folder, then rewrites the note to use
 * local embeds. Runs only on explicit user action. Bounded by image count and
 * total byte budget; actual image bytes are validated before saving.
 */
export interface ImportNotifyOptions {
    /** Long-running progress notice that should be updated in place rather than re-posted. */
    progress?: boolean;
}

export async function importNoteImages(
    app: App,
    note: TFile,
    notify: (message: string, options?: ImportNotifyOptions) => void
): Promise<ImportNoteImagesResult> {
    if (note.extension.toLowerCase() !== 'md') {
        return { saved: 0, failed: 0, total: 0 };
    }
    if (inFlightNotes.has(note)) {
        notify(getMessages().importImagesBusy);
        return { saved: 0, failed: 0, total: 0 };
    }
    inFlightNotes.add(note);
    try {
        return await importNoteImagesInner(app, note, notify);
    } finally {
        inFlightNotes.delete(note);
    }
}

async function importNoteImagesInner(
    app: App,
    note: TFile,
    notify: (message: string, options?: ImportNotifyOptions) => void
): Promise<ImportNoteImagesResult> {
    const msg = getMessages();
    const content = await app.vault.read(note);
    const { targets } = collectExternalImageTargets(content);
    if (targets.length === 0) {
        notify(msg.importImagesNone);
        return { saved: 0, failed: 0, total: 0 };
    }

    const work = targets.slice(0, MAX_REMOTE_IMAGE_COUNT);
    notify(msg.importImagesRunning(work.length, describeHosts(work)), { progress: true });
    const replacements = new Map<string, ImageLinkReplacement>();
    const now = new Date();
    let saved = 0;
    let failed = targets.length - work.length;
    let totalBytes = 0;

    for (let i = 0; i < work.length; i++) {
        const target = work[i];
        try {
            let bytes: ArrayBuffer | null = null;
            let contentType = '';
            if (target.toLowerCase().startsWith('data:')) {
                const parsed = parseDataImageUri(target);
                if (!parsed) {
                    failed++;
                    continue;
                }
                if (estimateBase64Bytes(parsed.base64) > MAX_REMOTE_IMAGE_BYTES) {
                    failed++;
                    continue;
                }
                const decoded = dataImageToBytes(parsed.base64);
                if (!decoded || decoded.byteLength === 0 || decoded.byteLength > MAX_REMOTE_IMAGE_BYTES) {
                    failed++;
                    continue;
                }
                bytes = decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength);
                contentType = parsed.mime;
            } else {
                const res = await requestUrl({ url: target, method: 'GET', throw: false });
                if (res.status < 200 || res.status >= 300) {
                    failed++;
                    continue;
                }
                const headerValue = res.headers['content-type'] ?? res.headers['Content-Type'] ?? '';
                contentType = headerValue.split(';')[0].trim().toLowerCase();
                if (contentType && !contentType.startsWith('image/')) {
                    failed++;
                    continue;
                }
                if (res.arrayBuffer.byteLength === 0 || res.arrayBuffer.byteLength > MAX_REMOTE_IMAGE_BYTES) {
                    failed++;
                    continue;
                }
                bytes = res.arrayBuffer;
            }

            const actualExt = detectImageExtFromBytes(bytes);
            if (!actualExt) {
                failed++;
                continue;
            }
            if (totalBytes + bytes.byteLength > MAX_TOTAL_IMPORT_BYTES) {
                failed++;
                continue;
            }
            totalBytes += bytes.byteLength;

            const plan = planRemoteImageName(target, contentType, i + 1, now, actualExt);
            const path = await app.fileManager.getAvailablePathForAttachment(`${plan.base}.${plan.ext}`, note.path);
            const created = await app.vault.createBinary(path, bytes);
            const markdownDest = app.metadataCache.fileToLinktext(created, note.path) || created.path;
            // Only Markdown image destinations are rewritten; raw HTML <img>
            // tags are left untouched (a device-specific resource URI would not
            // be portable across devices).
            replacements.set(target, { markdown: markdownDest });
            saved++;
        } catch {
            failed++;
        } finally {
            notify(msg.importImagesProgress(i + 1, work.length), { progress: true });
        }
    }

    let missing = 0;
    if (replacements.size > 0) {
        try {
            await app.vault.process(note, data => {
                const res = replaceExternalImageTargets(data, replacements);
                missing = res.missing;
                return res.content;
            });
        } catch {
            notify(msg.importImagesNoteChanged);
            return { saved, failed, total: targets.length };
        }
    }
    notify(msg.importImagesDone(saved, failed, missing));
    return { saved, failed, total: targets.length };
}
