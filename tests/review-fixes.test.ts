import type { App, Editor, MarkdownFileInfo } from 'obsidian';
import { Notice, TFile } from 'obsidian';
import { beforeEach, describe, expect, it } from 'vitest';
import { commitProcessedImage } from '../src/features/batch-process';
import { canTrashImage } from '../src/features/image-library';
import { ImagePasteHandler } from '../src/features/image-paste';
import type { FlashViewSettings } from '../src/settings';

function bytes(...arr: number[]): ArrayBuffer {
    return new Uint8Array(arr).buffer;
}

function makeFile(path: string): TFile {
    const file = new TFile();
    const name = path.split('/').pop() ?? path;
    const dot = name.lastIndexOf('.');
    file.path = path;
    file.name = name;
    file.basename = dot > 0 ? name.slice(0, dot) : name;
    file.extension = dot > 0 ? name.slice(dot + 1) : '';
    return file;
}

const noticeMessages = () => (Notice as unknown as { messages: string[] }).messages;
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 20));

describe('batch commit safety (external modify / format rollback)', () => {
    interface CommitOptions {
        /** Fail writes to the new .webp path; optionally leave corrupt bytes behind. */
        failWrite?: boolean;
        corruptOnFail?: boolean;
        failRenameBack?: boolean;
    }

    function makeCommitApp(options: CommitOptions = {}) {
        const files = new Map<string, TFile>();
        const content = new Map<string, ArrayBuffer>();
        const writes: string[] = [];
        const renames: Array<{ from: string; to: string }> = [];
        const app = {
            vault: {
                readBinary: async (file: TFile) => {
                    const data = content.get(file.path);
                    if (!data) throw new Error('missing');
                    return data.slice(0);
                },
                modifyBinary: async (file: TFile, data: ArrayBuffer) => {
                    writes.push(file.path);
                    if (options.failWrite && file.path.endsWith('.webp')) {
                        if (options.corruptOnFail) content.set(file.path, bytes(9, 9, 9, 9));
                        throw new Error('write failed');
                    }
                    content.set(file.path, data.slice(0));
                },
                getAbstractFileByPath: (path: string) => files.get(path) ?? null
            },
            fileManager: {
                renameFile: async (file: TFile, newPath: string) => {
                    if (options.failRenameBack && newPath.endsWith('.png')) throw new Error('rename failed');
                    renames.push({ from: file.path, to: newPath });
                    const carried = content.get(file.path);
                    files.delete(file.path);
                    content.delete(file.path);
                    const renamed = makeFile(newPath);
                    Object.assign(file, renamed);
                    files.set(newPath, file);
                    if (carried) content.set(newPath, carried);
                }
            }
        };
        return { app: app as unknown as App, files, content, writes, renames };
    }

    it('overwrites in place only when the file is unchanged since it was read', async () => {
        const { app, files, content, writes } = makeCommitApp();
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        const ok = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' });
        expect(ok).toBe('ok');
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([5, 6, 7]);
        expect(writes).toEqual(['pic.png']);

        // Simulate an external edit between reading and writing.
        content.set('pic.png', bytes(8, 8, 8, 8));
        const skipped = await commitProcessedImage(app, file, bytes(5, 6, 7), { bytes: bytes(1, 1, 1), newExt: 'png' });
        expect(skipped).toBe('skipped');
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([8, 8, 8, 8]);
        expect(writes).toEqual(['pic.png']);
    });

    it('renames for a format change and refuses to overwrite a different existing file', async () => {
        const { app, files, content, renames } = makeCommitApp();
        const file = makeFile('pic.png');
        const other = makeFile('pic.webp');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));
        files.set(other.path, other);

        const blocked = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(0x52, 0x49, 0x46, 0x46), newExt: 'webp' });
        expect(blocked).toBe('skipped');
        expect(file.path).toBe('pic.png');
        expect(renames).toEqual([]);

        files.delete(other.path);
        const ok = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(0x52, 0x49, 0x46, 0x46), newExt: 'webp' });
        expect(ok).toBe('ok');
        expect(file.path).toBe('pic.webp');
        expect(renames).toEqual([{ from: 'pic.png', to: 'pic.webp' }]);
        expect(Array.from(new Uint8Array(content.get('pic.webp')!))).toEqual([0x52, 0x49, 0x46, 0x46]);
        expect(content.has('pic.png')).toBe(false);
    });

    it('rolls back rename and original bytes when a format-change write fails', async () => {
        const { app, files, content, writes, renames } = makeCommitApp({ failWrite: true, corruptOnFail: true });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        await expect(
            commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(0x52, 0x49, 0x46, 0x46), newExt: 'webp' })
        ).rejects.toThrow('write failed');

        expect(file.path).toBe('pic.png');
        expect(renames).toEqual([{ from: 'pic.png', to: 'pic.webp' }, { from: 'pic.webp', to: 'pic.png' }]);
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([1, 2, 3, 4]);
        expect(content.has('pic.webp')).toBe(false);
        expect(writes).toEqual(['pic.webp', 'pic.png']);
    });

    it('reports rollback-failed when the original path and bytes cannot be restored', async () => {
        const { app, files, content } = makeCommitApp({ failWrite: true, corruptOnFail: true, failRenameBack: true });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        const res = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(0x52, 0x49, 0x46, 0x46), newExt: 'webp' });
        expect(res).toBe('rollback-failed');
        expect(file.path).toBe('pic.webp');
    });

    it('skips trashing images that became referenced or are not indexed yet', () => {
        expect(canTrashImage(true, true, 0)).toBe('trash');
        expect(canTrashImage(true, true, 2)).toBe('skip-referenced');
        expect(canTrashImage(false, true, 0)).toBe('skip-referenced');
        expect(canTrashImage(true, false, 0)).toBe('missing');
    });
});

describe('image paste interception', () => {
    const baseSettings = {
        pasteImageRename: true,
        pasteNameTemplate: '{note}-{n}',
        pasteConvertFormat: 'none',
        pasteConvertQuality: 80,
        pasteMaxLongEdge: 0
    } as unknown as FlashViewSettings;

    beforeEach(() => {
        noticeMessages().length = 0;
    });

    function makePasteApp(options: { failSecond?: boolean } = {}) {
        const active = { path: 'notes/trip.md' };
        let created = 0;
        const app = {
            vault: {
                createBinary: async (path: string) => {
                    created++;
                    if (options.failSecond && created === 2) throw new Error('disk full');
                    return makeFile(path);
                }
            },
            fileManager: {
                getAvailablePathForAttachment: async (name: string) => `attachments/${name}`,
                generateMarkdownLink: (file: TFile) => `[[${file.path}]]`
            },
            workspace: {
                getActiveFile: () => ({ path: active.path })
            }
        };
        return { app: app as unknown as App, active };
    }

    function makeEditor() {
        const state = { from: { line: 2, ch: 4 }, to: { line: 2, ch: 4 }, selection: '' };
        const inserted: string[] = [];
        const editor = {
            getCursor: (side?: string) => (side === 'to' ? state.to : state.from),
            getSelection: () => state.selection,
            replaceSelection: (text: string) => { inserted.push(text); }
        } as unknown as Editor;
        return { editor, state, inserted };
    }

    function makePasteEvent(names: string[]): ClipboardEvent {
        const files = names.map(name => new File([new Uint8Array([1, 2, 3, 4])], name, { type: 'image/png' }));
        return {
            clipboardData: { files },
            defaultPrevented: false,
            preventDefault: () => {}
        } as unknown as ClipboardEvent;
    }

    const info = { file: makeFile('notes/trip.md') } as unknown as MarkdownFileInfo;

    it('does not insert when the active note changed while images were saving', async () => {
        const { app, active } = makePasteApp();
        const { editor, inserted } = makeEditor();
        const handler = new ImagePasteHandler({ app, getSettings: () => baseSettings });
        const pending = handler.handlePaste(makePasteEvent(['a.png']), editor, info);
        active.path = 'notes/other.md';
        await pending;
        await flush();
        expect(inserted).toEqual([]);
        expect(noticeMessages().some((m: string) => m.includes('not inserted'))).toBe(true);
    });

    it('does not insert when the cursor or selection moved while images were saving', async () => {
        const { app } = makePasteApp();
        const { editor, state, inserted } = makeEditor();
        const handler = new ImagePasteHandler({ app, getSettings: () => baseSettings });
        const pending = handler.handlePaste(makePasteEvent(['a.png']), editor, info);
        state.from = { line: 5, ch: 0 };
        await pending;
        await flush();
        expect(inserted).toEqual([]);
        expect(noticeMessages().some((m: string) => m.includes('not inserted'))).toBe(true);

        noticeMessages().length = 0;
        const pending2 = handler.handlePaste(makePasteEvent(['b.png']), editor, info);
        state.from = { line: 5, ch: 0 };
        state.selection = 'selected text';
        await pending2;
        await flush();
        expect(inserted).toEqual([]);
        expect(noticeMessages().some((m: string) => m.includes('not inserted'))).toBe(true);
    });

    it('keeps the first image, reports the failed one and inserts only the saved embed', async () => {
        const { app } = makePasteApp({ failSecond: true });
        const { editor, inserted } = makeEditor();
        const handler = new ImagePasteHandler({ app, getSettings: () => baseSettings });
        await handler.handlePaste(makePasteEvent(['a.png', 'b.png']), editor, info);
        await flush();
        expect(inserted).toHaveLength(1);
        expect(inserted[0]).toBe('![[attachments/trip-01.png]]');
        expect(noticeMessages().some((m: string) => m.includes('1 failed'))).toBe(true);
    });

    it('inserts every saved embed at the original selection when nothing changed', async () => {
        const { app } = makePasteApp();
        const { editor, inserted } = makeEditor();
        const handler = new ImagePasteHandler({ app, getSettings: () => baseSettings });
        await handler.handlePaste(makePasteEvent(['a.png', 'b.png']), editor, info);
        await flush();
        expect(inserted).toHaveLength(1);
        const lines = inserted[0].split('\n');
        expect(lines).toHaveLength(2);
        expect(lines[0]).toBe('![[attachments/trip-01.png]]');
        expect(lines[1]).toBe('![[attachments/trip-02.png]]');
    });
});
