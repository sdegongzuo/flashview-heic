import type { App, Editor, MarkdownFileInfo } from 'obsidian';
import { Notice, TFile } from 'obsidian';
import { beforeEach, describe, expect, it } from 'vitest';
import { autoInvertCacheKey } from '../src/features/auto-invert';
import { commitProcessedImage, isBatchQualityApplicable, isValidBatchMaxEdge, normalizeBatchQuality, parseBatchMaxEdgeInput } from '../src/features/batch-process';
import { LinkIndexState, canTrashImage, thumbPathFromKey, trashUnreferencedImages } from '../src/features/image-library';
import { ImagePasteHandler } from '../src/features/image-paste';
import { DEFAULT_SETTINGS, type FlashViewSettings } from '../src/settings';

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
        /** Fail the first same-format (.png) write, optionally leaving corrupt bytes. */
        failSameFirst?: boolean;
        /** Fail the restore write after a failed same-format write. */
        failRestore?: boolean;
        /** Simulate an external write to the new path while renameFile is awaited. */
        externalDuringRename?: ArrayBuffer;
        /** Every recovery backup write fails. */
        failBackup?: boolean;
        /** The first recovery backup succeeds, later ones fail. */
        failBackupAfterFirst?: boolean;
        /** adapter.remove always fails, so cleanup cannot delete backups. */
        failRemove?: boolean;
        /** Simulate an external write to pic.png while the original backup is created. */
        externalDuringBackup?: ArrayBuffer;
        /** Simulate an external write to pic.png while the current-bytes backup is created. */
        externalDuringCurrentBackup?: ArrayBuffer;
    }

    function makeCommitApp(options: CommitOptions = {}) {
        const files = new Map<string, TFile>();
        const content = new Map<string, ArrayBuffer>();
        const writes: string[] = [];
        const renames: Array<{ from: string; to: string }> = [];
        const backups: string[] = [];
        const removals: string[] = [];
        const dirs = new Set<string>();
        const mkdirs: string[] = [];
        const rmdirs: string[] = [];
        let sameFailed = false;
        const app = {
            vault: {
                adapter: {
                    exists: async (path: string) => dirs.has(path) || files.has(path),
                    mkdir: async (path: string) => {
                        mkdirs.push(path);
                        dirs.add(path);
                    },
                    remove: async (path: string) => {
                        if (options.failRemove) throw new Error('remove failed');
                        removals.push(path);
                        files.delete(path);
                        content.delete(path);
                    },
                    rmdir: async (path: string) => {
                        for (const filePath of files.keys()) {
                            if (filePath.startsWith(path + '/')) throw new Error('directory not empty');
                        }
                        if (!dirs.delete(path)) throw new Error('directory missing');
                        rmdirs.push(path);
                    },
                    writeBinary: async (path: string, data: ArrayBuffer) => {
                        const parent = path.slice(0, path.lastIndexOf('/'));
                        if (parent && !dirs.has(parent)) throw new Error('parent folder missing');
                        if (options.failBackup || (options.failBackupAfterFirst && backups.length >= 1)) {
                            throw new Error('backup failed');
                        }
                        files.set(path, makeFile(path));
                        content.set(path, data.slice(0));
                        backups.push(path);
                        // An external editor / sync plugin writes to the file while
                        // the awaited backup write is in flight.
                        if (options.externalDuringBackup && path.endsWith('.original.bak')) {
                            content.set('pic.png', options.externalDuringBackup.slice(0));
                        }
                        if (options.externalDuringCurrentBackup && path.endsWith('.current.bak')) {
                            content.set('pic.png', options.externalDuringCurrentBackup.slice(0));
                        }
                    }
                },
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
                    if (options.failSameFirst && !sameFailed && file.path.endsWith('.png')) {
                        sameFailed = true;
                        if (options.corruptOnFail) content.set(file.path, bytes(9, 9, 9, 9));
                        throw new Error('write failed');
                    }
                    if (options.failRestore && sameFailed && file.path.endsWith('.png')) {
                        throw new Error('restore failed');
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
                    // An external editor / sync plugin writes to the new path
                    // before the awaited rename resolves.
                    if (options.externalDuringRename && newPath.endsWith('.webp')) {
                        content.set(newPath, options.externalDuringRename.slice(0));
                    }
                }
            }
        };
        return { app: app as unknown as App, files, content, writes, renames, backups, removals, mkdirs, rmdirs, dirs };
    }

    it('normalizes percentage and ratio encoding quality values', () => {
        expect(normalizeBatchQuality(85)).toBeCloseTo(0.85);
        expect(normalizeBatchQuality(40)).toBeCloseTo(0.4);
        expect(normalizeBatchQuality(0.9)).toBeCloseTo(0.9);
        expect(normalizeBatchQuality(1)).toBe(1);
        expect(normalizeBatchQuality(150)).toBe(1);
        expect(normalizeBatchQuality(0)).toBe(0.05);
        expect(normalizeBatchQuality(Number.NaN)).toBe(1);
    });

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

    it('restores original bytes when a same-format write fails after truncating', async () => {
        const { app, files, content, writes } = makeCommitApp({ failSameFirst: true, corruptOnFail: true });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        await expect(
            commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' })
        ).rejects.toThrow('write failed');
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([1, 2, 3, 4]);
        expect(writes).toEqual(['pic.png', 'pic.png']);
    });

    it('reports rollback-failed when same-format bytes cannot be restored', async () => {
        const { app, files, content } = makeCommitApp({ failSameFirst: true, corruptOnFail: true, failRestore: true });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        const res = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' });
        expect(res).toBe('rollback-failed');
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([9, 9, 9, 9]);
    });

    it('aborts a format change when the file is modified while the rename is awaited', async () => {
        const external = bytes(7, 7, 7, 7);
        const { app, files, content, writes, renames } = makeCommitApp({ externalDuringRename: external });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        const res = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(0x52, 0x49, 0x46, 0x46), newExt: 'webp' });
        expect(res).toBe('skipped');
        expect(writes).toEqual([]);
        expect(file.path).toBe('pic.png');
        expect(renames).toEqual([{ from: 'pic.png', to: 'pic.webp' }, { from: 'pic.webp', to: 'pic.png' }]);
        expect(content.has('pic.webp')).toBe(false);
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([7, 7, 7, 7]);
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

    it('skips a file untouched when the recovery backup cannot be created', async () => {
        const { app, files, content, writes, backups, rmdirs, dirs } = makeCommitApp({ failBackup: true });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        const reported: string[] = [];
        const res = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' }, path => reported.push(path));
        expect(res).toBe('backup-failed');
        expect(writes).toEqual([]);
        expect(backups).toEqual([]);
        expect(reported).toEqual([]);
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([1, 2, 3, 4]);
        expect(rmdirs).toEqual(['.flashview-backups']);
        expect(dirs.has('.flashview-backups')).toBe(false);
    });

    it('keeps the recovery backup on success cleanup and reports copies kept after failure', async () => {
        const okApp = makeCommitApp();
        const okFile = makeFile('pic.png');
        okApp.files.set(okFile.path, okFile);
        okApp.content.set(okFile.path, bytes(1, 2, 3, 4));
        expect(await commitProcessedImage(okApp.app, okFile, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' })).toBe('ok');
        expect(okApp.backups).toHaveLength(1);
        expect(okApp.mkdirs).toEqual(['.flashview-backups']);
        expect(okApp.removals).toEqual(okApp.backups);
        expect(okApp.files.has(okApp.backups[0])).toBe(false);
        expect(okApp.rmdirs).toEqual(['.flashview-backups']);
        expect(okApp.dirs.has('.flashview-backups')).toBe(false);

        // Failed write that corrupted the file: original restored, the corrupted
        // on-disk bytes are preserved as a second backup and reported.
        const failApp = makeCommitApp({ failSameFirst: true, corruptOnFail: true });
        const failFile = makeFile('pic.png');
        failApp.files.set(failFile.path, failFile);
        failApp.content.set(failFile.path, bytes(1, 2, 3, 4));
        const reported: string[] = [];
        await expect(
            commitProcessedImage(failApp.app, failFile, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' }, path => reported.push(path))
        ).rejects.toThrow('write failed');
        expect(Array.from(new Uint8Array(failApp.content.get('pic.png')!))).toEqual([1, 2, 3, 4]);
        expect(failApp.backups).toHaveLength(2);
        expect(reported).toEqual([failApp.backups[1]]);
        expect(Array.from(new Uint8Array(failApp.content.get(failApp.backups[1])!))).toEqual([9, 9, 9, 9]);
        expect(failApp.files.has(failApp.backups[0])).toBe(false);
        expect(failApp.dirs.has('.flashview-backups')).toBe(true);

        // When preserving the current bytes fails, do not overwrite them; keep the original backup.
        const stuckApp = makeCommitApp({ failSameFirst: true, corruptOnFail: true, failBackupAfterFirst: true });
        const stuckFile = makeFile('pic.png');
        stuckApp.files.set(stuckFile.path, stuckFile);
        stuckApp.content.set(stuckFile.path, bytes(1, 2, 3, 4));
        const stuckReported: string[] = [];
        const stuck = await commitProcessedImage(stuckApp.app, stuckFile, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' }, path => stuckReported.push(path));
        expect(stuck).toBe('rollback-failed');
        expect(Array.from(new Uint8Array(stuckApp.content.get('pic.png')!))).toEqual([9, 9, 9, 9]);
        expect(stuckReported).toEqual([stuckApp.backups[0]]);
        expect(Array.from(new Uint8Array(stuckApp.content.get(stuckApp.backups[0])!))).toEqual([1, 2, 3, 4]);
    });

    it('keeps the original backup and reports it when restore itself fails', async () => {
        const { app, files, content, backups } = makeCommitApp({ failSameFirst: true, corruptOnFail: true, failRestore: true });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));
        const reported: string[] = [];
        const res = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' }, path => reported.push(path));
        expect(res).toBe('rollback-failed');
        expect(reported).toContain(backups[0]);
        expect(Array.from(new Uint8Array(content.get(backups[0])!))).toEqual([1, 2, 3, 4]);
    });

    it('stops when the file changes while the original backup is being created', async () => {
        const { app, files, content, writes, backups, removals } = makeCommitApp({ externalDuringBackup: bytes(7, 7, 7, 7) });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        const res = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' });
        expect(res).toBe('skipped');
        expect(writes).toEqual([]);
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([7, 7, 7, 7]);
        expect(backups).toEqual([expect.stringContaining('.original.bak')]);
        expect(removals).toEqual(backups);
    });

    it('stops a format change when the file changes while the backup is being created', async () => {
        const { app, files, content, writes, renames, backups, removals } = makeCommitApp({ externalDuringBackup: bytes(7, 7, 7, 7) });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        const res = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(0x52, 0x49, 0x46, 0x46), newExt: 'webp' });
        expect(res).toBe('skipped');
        expect(writes).toEqual([]);
        expect(renames).toEqual([]);
        expect(file.path).toBe('pic.png');
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([7, 7, 7, 7]);
        expect(removals).toEqual(backups);
    });

    it('reports a backup that cannot be cleaned up after a successful write', async () => {
        const { app, files, content, backups } = makeCommitApp({ failRemove: true });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        const reported: string[] = [];
        const res = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' }, path => reported.push(path));
        expect(res).toBe('ok');
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([5, 6, 7]);
        expect(reported).toEqual(backups);
        expect(files.has(backups[0])).toBe(true);
    });

    it('keeps both backups and does not restore when the file changes while current bytes are preserved', async () => {
        const { app, files, content, writes, backups } = makeCommitApp({
            failSameFirst: true,
            corruptOnFail: true,
            externalDuringCurrentBackup: bytes(8, 8, 8, 8)
        });
        const file = makeFile('pic.png');
        files.set(file.path, file);
        content.set(file.path, bytes(1, 2, 3, 4));

        const reported: string[] = [];
        const res = await commitProcessedImage(app, file, bytes(1, 2, 3, 4), { bytes: bytes(5, 6, 7), newExt: 'png' }, path => reported.push(path));
        expect(res).toBe('rollback-failed');
        expect(writes).toEqual(['pic.png']);
        expect(Array.from(new Uint8Array(content.get('pic.png')!))).toEqual([8, 8, 8, 8]);
        expect(backups).toHaveLength(2);
        expect(backups[0]).toContain('.original.bak');
        expect(backups[1]).toContain('.current.bak');
        expect(reported.sort()).toEqual([...backups].sort());
        for (const path of backups) expect(files.has(path)).toBe(true);
        expect(Array.from(new Uint8Array(content.get(backups[0])!))).toEqual([1, 2, 3, 4]);
        expect(Array.from(new Uint8Array(content.get(backups[1])!))).toEqual([9, 9, 9, 9]);
    });

    it('invalidates the link index when a markdown note changes and restores it only after resolving', async () => {
        const appNoMd = {
            vault: { getMarkdownFiles: () => [] },
            metadataCache: { resolvedLinks: {} }
        } as unknown as App;
        const state = new LinkIndexState();
        expect(state.isReady(appNoMd)).toBe(true);

        const resolvedLinks: Record<string, Record<string, number>> = {};
        const markdown = [makeFile('notes/a.md'), makeFile('notes/b.md')];
        const app = {
            vault: { getMarkdownFiles: () => markdown },
            metadataCache: { resolvedLinks }
        } as unknown as App;
        const gate = new LinkIndexState();
        expect(gate.isReady(app)).toBe(false);
        resolvedLinks['notes/a.md'] = {};
        resolvedLinks['notes/b.md'] = { 'img/a.png': 1 };
        expect(gate.isReady(app)).toBe(true);

        // A note edit invalidates readiness even though resolvedLinks still looks complete.
        gate.invalidate();
        expect(gate.isReady(app)).toBe(false);
        expect(gate.isReady(app)).toBe(false);
        gate.markResolved();
        expect(gate.isReady(app)).toBe(true);

        // The same gate stops a multi-file cleanup when a note changes mid-run.
        const a = makeFile('a.png');
        const b = makeFile('b.png');
        const present = new Map<string, TFile>([['a.png', a], ['b.png', b]]);
        const trashed: string[] = [];
        const result = await trashUnreferencedImages([a, b], {
            refreshIndex: () => gate.isReady(app),
            countReferences: () => 0,
            getExisting: path => present.get(path) ?? null,
            trash: async file => {
                trashed.push(file.path);
                gate.invalidate();
            }
        });
        expect(trashed).toEqual(['a.png']);
        expect(result.skippedPaths).toEqual(['b.png']);
    });

    it('skips trashing images that became referenced or are not indexed yet', () => {
        expect(canTrashImage(true, true, 0)).toBe('trash');
        expect(canTrashImage(true, true, 2)).toBe('skip-referenced');
        expect(canTrashImage(false, true, 0)).toBe('skip-referenced');
        expect(canTrashImage(true, false, 0)).toBe('missing');
    });

    it('re-checks references before each trash while earlier deletes are awaited', async () => {
        const a = makeFile('a.png');
        const b = makeFile('b.png');
        const c = makeFile('c.png');
        const present = new Map<string, TFile>([['a.png', a], ['b.png', b], ['c.png', c]]);
        const referenceCounts = new Map<string, number>([['a.png', 0], ['b.png', 0], ['c.png', 0]]);
        const freshness: string[] = [];
        const trashed: string[] = [];
        let indexReady = true;

        const result = await trashUnreferencedImages([a, b, c], {
            refreshIndex: () => {
                freshness.push('refresh');
                return indexReady;
            },
            countReferences: path => referenceCounts.get(path) ?? 0,
            getExisting: path => present.get(path) ?? null,
            trash: async file => {
                trashed.push(file.path);
                // While A's trash is awaiting, a note starts referencing B and
                // a sync event makes the index temporarily unresolved for C.
                if (file.path === 'a.png') {
                    referenceCounts.set('b.png', 1);
                    indexReady = false;
                }
            }
        });

        expect(freshness).toHaveLength(3);
        expect(trashed).toEqual(['a.png']);
        expect(result.trashed.map(f => f.path)).toEqual(['a.png']);
        expect(result.skippedPaths).toEqual(['b.png', 'c.png']);

        // A missing or replaced file is a failure, not a silent skip.
        present.delete('b.png');
        const missing = await trashUnreferencedImages([b], {
            refreshIndex: () => true,
            countReferences: () => 0,
            getExisting: path => present.get(path) ?? null,
            trash: async () => {}
        });
        expect(missing.failedPaths).toEqual(['b.png']);
        expect(missing.trashed).toEqual([]);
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

    it('keeps paste renaming opt-in by default', () => {
        expect(DEFAULT_SETTINGS.pasteImageRename).toBe(false);
    });
});

describe('thumbnail cache keys', () => {
    it('extracts paths containing pipe characters', () => {
        expect(thumbPathFromKey('folder|name/img.png|1700000000000|1234')).toBe('folder|name/img.png');
        expect(thumbPathFromKey('a|b|c.png|0|0')).toBe('a|b|c.png');
        expect(thumbPathFromKey('plain.png')).toBe('plain.png');
    });
});

describe('batch modal helpers', () => {
    it('validates resize longest edge bounds', () => {
        expect(isValidBatchMaxEdge(16)).toBe(true);
        expect(isValidBatchMaxEdge(12000)).toBe(true);
        expect(isValidBatchMaxEdge(15)).toBe(false);
        expect(isValidBatchMaxEdge(12001)).toBe(false);
        expect(isValidBatchMaxEdge(1920.5)).toBe(false);
        expect(isValidBatchMaxEdge(0)).toBe(false);
        expect(isValidBatchMaxEdge(Number.NaN)).toBe(false);
    });

    it('shows quality for every operation that can re-encode JPG/WebP', () => {
        expect(isBatchQualityApplicable('compress')).toBe(true);
        expect(isBatchQualityApplicable('to-webp')).toBe(true);
        expect(isBatchQualityApplicable('to-jpeg')).toBe(true);
        expect(isBatchQualityApplicable('resize')).toBe(true);
        expect(isBatchQualityApplicable('grayscale')).toBe(true);
        expect(isBatchQualityApplicable('invert')).toBe(true);
        expect(isBatchQualityApplicable('to-png')).toBe(false);
    });

    it('keeps fractional resize inputs intact so validation rejects them', () => {
        expect(parseBatchMaxEdgeInput('15.6')).toBe(15.6);
        expect(isValidBatchMaxEdge(parseBatchMaxEdgeInput('15.6'))).toBe(false);
        expect(parseBatchMaxEdgeInput('16')).toBe(16);
        expect(isValidBatchMaxEdge(parseBatchMaxEdgeInput('16'))).toBe(true);
        expect(parseBatchMaxEdgeInput('')).toBe(0);
        expect(parseBatchMaxEdgeInput('abc')).toBe(0);
    });
});

describe('auto-invert cache keys', () => {
    it('separates preview, full, and plain image samples', () => {
        expect(autoInvertCacheKey('a|b.png|1|2', 'preview')).not.toBe(autoInvertCacheKey('a|b.png|1|2', 'full'));
        expect(autoInvertCacheKey('a|b.png|1|2', 'full')).not.toBe(autoInvertCacheKey('a|b.png|1|2', 'image'));
        expect(autoInvertCacheKey('  ', 'full')).toBe('');
    });
});
