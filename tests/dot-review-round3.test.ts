import { TFile } from 'obsidian';
import { describe, expect, it } from 'vitest';
import {
    freezeTrashNote,
    freezeTrashTarget,
    trashFrozenVaultImage,
} from '../src/features/vault-actions';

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

function makeApp(opts: {
    files: TFile[];
    notes: Record<string, string>;
    active: TFile | null;
    resolve: (link: string, sourcePath: string) => TFile | null;
    onRead?: (f: TFile) => void;
    onTrash?: (f: TFile) => void;
}) {
    const fileMap = new Map<string, TFile>();
    for (const f of opts.files) fileMap.set(f.path, f);
    const trashed: TFile[] = [];
    const app = {
        vault: {
            getAbstractFileByPath: (p: string) => fileMap.get(p) ?? null,
            read: async (f: TFile) => {
                opts.onRead?.(f);
                return opts.notes[f.path] ?? '';
            },
            process: async (f: TFile, fn: (s: string) => string) => {
                opts.notes[f.path] = fn(opts.notes[f.path] ?? '');
                return opts.notes[f.path];
            },
        },
        metadataCache: {
            getFirstLinkpathDest: (linkpath: string, sourcePath: string) => opts.resolve(linkpath, sourcePath),
        },
        workspace: { getActiveFile: () => opts.active },
        fileManager: {
            trashFile: async (f: TFile) => {
                trashed.push(f);
                fileMap.delete(f.path);
                opts.onTrash?.(f);
            },
        },
    };
    return { app: app as never, trashed, fileMap };
}

describe('dot review round 3: P0 edge cases', () => {
    it('does not strip ![[photo.png]] in notes/ resolving to notes/photo.png when trashing root photo.png', async () => {
        const rootImg = makeFile('photo.png');
        const notesImg = makeFile('notes/photo.png');
        const note = makeFile('notes/note.md');
        const notes = { 'notes/note.md': 'Embed: ![[photo.png]]\n' };
        const { app, trashed } = makeApp({
            files: [rootImg, notesImg, note],
            notes,
            active: note,
            // Obsidian resolves bare filename relative to note / shortest unique path -> notes/photo.png.
            resolve: (link) => (link === 'photo.png' ? notesImg : null),
        });
        const target = freezeTrashTarget(app, rootImg, freezeTrashNote(app, true))!;
        const res = await trashFrozenVaultImage(app, target);
        expect(res.trashed).toBe(true);
        expect(res.removedEmbeds).toBe(0);
        expect(trashed).toEqual([rootImg]);
        expect(notes['notes/note.md']).toContain('![[photo.png]]');
    });

    it('aborts trash without touching the note if target is replaced during vault.read', async () => {
        const img = makeFile('A/photo.png');
        const replacement = makeFile('A/photo.png');
        const note = makeFile('note.md');
        const notes = { 'note.md': '![[A/photo.png]]' };
        const { app, trashed, fileMap } = makeApp({
            files: [img, note],
            notes,
            active: note,
            resolve: () => replacement,
            onRead: () => {
                fileMap.set('A/photo.png', replacement);
            },
        });
        expect(fileMap.get('A/photo.png')).toBe(img);
        const target = freezeTrashTarget(app, img, freezeTrashNote(app, true))!;
        const res = await trashFrozenVaultImage(app, target);
        expect(res).toEqual({ trashed: false, removedEmbeds: 0 });
        expect(trashed.length).toBe(0);
        expect(notes['note.md']).toBe('![[A/photo.png]]');
    });

    it('skips embed cleanup and reports it when note/path is reused during trashFile', async () => {
        const img = makeFile('A/photo.png');
        const newImg = makeFile('A/photo.png');
        const note = makeFile('note.md');
        const notes = { 'note.md': '![[A/photo.png]]' };
        const { app } = makeApp({
            files: [img, note],
            notes,
            active: note,
            resolve: () => newImg, // after path reuse, resolver points at the NEW file
            onTrash: () => {
                // Concurrent sync/edit: note now references a replacement at the reused path.
                notes['note.md'] = '![[A/photo.png]]\nnewly added';
            },
        });
        const target = freezeTrashTarget(app, img, freezeTrashNote(app, true))!;
        const res = await trashFrozenVaultImage(app, target);
        expect(res.trashed).toBe(true);
        expect(res.removedEmbeds).toBe(0);
        expect(res.embedCleanupSkipped).toBe(true);
        expect(notes['note.md']).toContain('![[A/photo.png]]');
    });
    it('skips cleanup when original path is recreated by a new file while note content stays identical', async () => {
        const img = makeFile('A/photo.png');
        const newImg = makeFile('A/photo.png');
        const note = makeFile('note.md');
        const notes = { 'note.md': '![[A/photo.png]]' };
        let mapRef: Map<string, TFile> | null = null;
        const { app, fileMap } = makeApp({
            files: [img, note],
            notes,
            active: note,
            resolve: () => newImg,
            onTrash: () => {
                mapRef?.set('A/photo.png', newImg);
            },
        });
        mapRef = fileMap;
        const target = freezeTrashTarget(app, img, freezeTrashNote(app, true))!;
        const res = await trashFrozenVaultImage(app, target);
        expect(res).toEqual({ trashed: true, removedEmbeds: 0, embedCleanupSkipped: true });
        expect(notes['note.md']).toBe('![[A/photo.png]]');
    });
});