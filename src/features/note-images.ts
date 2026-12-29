import type { App, TFile } from 'obsidian';
import { requestUrl } from 'obsidian';
import { getMessages } from '../i18n';
import {
    collectExternalImageTargets,
    dataImageToBytes,
    parseDataImageUri,
    planRemoteImageName,
    replaceExternalImageTargets
} from './note-image-utils';

const MAX_REMOTE_IMAGE_BYTES = 25 * 1024 * 1024;

export interface ImportNoteImagesResult {
    saved: number;
    failed: number;
    total: number;
}

/**
 * Downloads external (http/https) and decodes Base64 inline images referenced
 * in a note into the vault's attachment folder, then rewrites the note to use
 * local embeds. Runs only on explicit user action.
 */
export async function importNoteImages(
    app: App,
    note: TFile,
    notify: (message: string) => void
): Promise<ImportNoteImagesResult> {
    const msg = getMessages();
    if (note.extension.toLowerCase() !== 'md') {
        return { saved: 0, failed: 0, total: 0 };
    }
    const content = await app.vault.read(note);
    const { targets } = collectExternalImageTargets(content);
    if (targets.length === 0) {
        notify(msg.importImagesNone);
        return { saved: 0, failed: 0, total: 0 };
    }

    notify(msg.importImagesRunning);
    const links = new Map<string, string>();
    const now = new Date();
    let saved = 0;
    let failed = 0;

    for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        try {
            let bytes: ArrayBuffer | null = null;
            let contentType = '';
            if (target.toLowerCase().startsWith('data:')) {
                const parsed = parseDataImageUri(target);
                if (!parsed) {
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

            const plan = planRemoteImageName(target, contentType, i + 1, now);
            const path = await app.fileManager.getAvailablePathForAttachment(`${plan.base}.${plan.ext}`, note.path);
            const created = await app.vault.createBinary(path, bytes);
            const link = app.fileManager.generateMarkdownLink(created, note.path);
            links.set(target, link);
            saved++;
        } catch {
            failed++;
        }
    }

    if (links.size > 0) {
        await app.vault.process(note, data => replaceExternalImageTargets(data, links).content);
    }
    notify(msg.importImagesDone(saved, failed));
    return { saved, failed, total: targets.length };
}
