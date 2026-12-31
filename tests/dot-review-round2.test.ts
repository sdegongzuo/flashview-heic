import { TFile } from 'obsidian';
import { describe, expect, it } from 'vitest';
import {
    computeInitialRenderCount,
    extractExt,
    nextInitialFillCount,
    pruneHiddenSelection,
    sameGroupKeys,
    sameOriginalOrder,
    type GridSourceItem
} from '../src/features/gallery-grid-logic';
import {
    freezeTrashNote,
    freezeTrashTarget,
    removeImageEmbedsFromContent,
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

function gridItem(originalIndex: number, name = `img-${originalIndex}.png`): GridSourceItem {
    return { id: `id-${originalIndex}`, name, ext: extractExt(name), originalIndex };
}

describe('dot review round 2: grid pure helpers', () => {
    it('prunes hidden selected items and stale selection anchor after filtering', () => {
        const all = Array.from({ length: 50 }, (_, i) => gridItem(i));
        const selected = new Set(all.map(i => i.originalIndex));
        const visible = [gridItem(7), gridItem(23)];
        const res = pruneHiddenSelection(selected, visible, 40);
        expect(Array.from(res.selected).sort((a, b) => a - b)).toEqual([7, 23]);
        expect(res.anchor).toBeNull();

        const keptAnchor = pruneHiddenSelection(selected, visible, 23);
        expect(keptAnchor.anchor).toBe(23);
    });

    it('caps first render at one page and advances progressive fill until active item is rendered', () => {
        expect(computeInitialRenderCount(10000, 60)).toBe(60);
        expect(computeInitialRenderCount(20, 60)).toBe(20);

        // Active at pos 500: first chunk advances, stops once activePos < rendered.
        let rendered = computeInitialRenderCount(1000, 60);
        let steps = 0;
        while (true) {
            const next = nextInitialFillCount(rendered, 1000, 500, 60);
            if (next <= rendered) break;
            rendered = next;
            steps++;
            expect(steps).toBeLessThan(20);
        }
        expect(rendered).toBeGreaterThan(500);
        expect(rendered).toBeLessThan(1000);
    });

    it('detects visible order and group membership changes', () => {
        const a = [gridItem(0), gridItem(1), gridItem(2)];
        expect(sameOriginalOrder(a, [gridItem(0), gridItem(1), gridItem(2)])).toBe(true);
        expect(sameOriginalOrder(a, [gridItem(0), gridItem(2), gridItem(1)])).toBe(false);
        expect(sameOriginalOrder(a, a.slice(0, 2))).toBe(false);

        const ga = [{ key: 'today', label: 'Today', items: a }];
        const gb = [{ key: 'today', label: 'Today', items: a }];
        expect(sameGroupKeys(ga, gb)).toBe(true);
        expect(sameGroupKeys(ga, [{ key: 'week', label: 'Week', items: a }])).toBe(false);
        expect(sameGroupKeys(ga, null)).toBe(false);
    });
});

describe('dot review round 2: frozen trash safety', () => {
    function makeApp(opts: {
        files: TFile[];
        notes: Record<string, string>;
        active: TFile | null;
        links: Record<string, string>;
        onTrash?: () => void;
    }) {
        const fileMap = new Map<string, TFile>();
        for (const f of opts.files) fileMap.set(f.path, f);
        const trashed: TFile[] = [];
        const app = {
            vault: {
                getAbstractFileByPath: (p: string) => fileMap.get(p) ?? null,
                read: async (f: TFile) => opts.notes[f.path] ?? '',
                process: async (f: TFile, fn: (s: string) => string) => {
                    opts.notes[f.path] = fn(opts.notes[f.path] ?? '');
                    return opts.notes[f.path];
                },
            },
            metadataCache: {
                getFirstLinkpathDest: (linkpath: string, sourcePath: string) => {
                    const key = `${sourcePath}::${linkpath}`;
                    const mapped = opts.links[key] ?? opts.links[`*::${linkpath}`];
                    return mapped ? fileMap.get(mapped) ?? null : null;
                },
            },
            workspace: { getActiveFile: () => opts.active },
            fileManager: {
                trashFile: async (f: TFile) => {
                    trashed.push(f);
                    opts.onTrash?.();
                    fileMap.delete(f.path);
                },
            },
        };
        return { app: app as never, trashed };
    }

    it('never matches bare basenames when resolution options are provided', () => {
        const targetA = makeFile('A/photo.png');
        const resolve = (link: string) =>
            link === 'photo.png' ? makeFile('B/photo.png') : link === 'A/photo.png' ? targetA : null;
        const strict = removeImageEmbedsFromContent('![[photo.png]]\n![[A/photo.png]]', targetA, {
            sourcePath: 'note.md',
            resolveLinkpathDest: resolve,
        });
        expect(strict.removedCount).toBe(1);
        expect(strict.content).toContain('![[photo.png]]');
        expect(strict.content).not.toContain('![[A/photo.png]]');

        // Options without a resolver fall back to exact path only, not basename.
        const noResolver = removeImageEmbedsFromContent('![[photo.png]]\n![[A/photo.png]]', targetA, {
            sourcePath: 'note.md',
        });
        expect(noResolver.removedCount).toBe(1);
        expect(noResolver.content).toContain('![[photo.png]]');
    });

    it('removes embeds only from the note frozen at confirmation even if active note changes', async () => {
        const img = makeFile('A/photo.png');
        const noteA = makeFile('notes/a.md');
        const noteB = makeFile('notes/b.md');
        const holder: { active: TFile | null } = { active: noteA };
        const notes: Record<string, string> = {
            'notes/a.md': 'A embed: ![[photo.png]]',
            'notes/b.md': 'B embed: ![[photo.png]]',
        };
        const { app } = makeApp({
            files: [img, noteA, noteB],
            notes,
            active: noteA,
            links: { '*::photo.png': 'A/photo.png' },
        });
        // Route workspace.getActiveFile through mutable holder.
        (app as { workspace: { getActiveFile: () => TFile | null } }).workspace.getActiveFile = () => holder.active;

        const frozenNote = freezeTrashNote(app, true);
        expect(frozenNote?.path).toBe('notes/a.md');
        const frozenTarget = freezeTrashTarget(app, img, frozenNote);
        expect(frozenTarget).not.toBeNull();
        // Simulate user switching active note before trash executes.
        holder.active = noteB;

        const res = await trashFrozenVaultImage(app, frozenTarget!);
        expect(res.trashed).toBe(true);
        expect(res.removedEmbeds).toBe(1);
        expect(notes['notes/a.md']).not.toContain('![[photo.png]]');
        expect(notes['notes/b.md']).toContain('![[photo.png]]');
    });

    it('skips deletion when vault entry at frozen path was replaced', async () => {
        const original = makeFile('A/photo.png');
        const replacement = makeFile('A/photo.png');
        const { app, trashed } = makeApp({
            files: [original],
            notes: {},
            active: null,
            links: {},
        });
        const frozen = freezeTrashTarget(app, original, null)!;
        (app as { vault: { getAbstractFileByPath: (p: string) => TFile | null } }).vault.getAbstractFileByPath = p =>
            p === 'A/photo.png' ? replacement : null;
        const res = await trashFrozenVaultImage(app, frozen);
        expect(res).toEqual({ trashed: false, removedEmbeds: 0 });
        expect(trashed.length).toBe(0);
    });
});