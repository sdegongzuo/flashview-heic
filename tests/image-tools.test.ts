import { describe, expect, it } from 'vitest';
import { applyWidthToLine, findNearestEmbedLine, clampEmbedWidth, readEmbedWidth, updateEmbedWidthInEditor } from '../src/features/embed-width';
import { buildPastedBaseNames, extensionFromMime, resolvePasteTarget } from '../src/features/paste-utils';
import { collectExternalImageTargets, replaceExternalImageTargets, parseDataImageUri, dataImageToBytes, planRemoteImageName, arrayBufferToBase64 } from '../src/features/note-image-utils';
import { isMostlyLightPixels } from '../src/features/auto-invert';
import { planBatchOutput, isBatchEligibleExt } from '../src/features/batch-utils';

const photo = { path: 'attachments/IMG_001.heic', name: 'IMG_001.heic' };
const shot = { path: 'attachments/shot.png', name: 'shot.png' };

function makePixels(fill: [number, number, number, number], count: number, extra?: Array<[number, number, number, number]>): Uint8ClampedArray {
    const data = new Uint8ClampedArray((count + (extra?.length ?? 0)) * 4);
    for (let i = 0; i < count; i++) data.set(fill, i * 4);
    extra?.forEach((px, j) => data.set(px, (count + j) * 4));
    return data;
}

describe('embed-width helpers', () => {
    it('sets, replaces and resets wikilink widths', () => {
        expect(applyWidthToLine('![[IMG_001.heic]]', photo, 300).line).toBe('![[IMG_001.heic|300]]');
        expect(applyWidthToLine('text ![[attachments/IMG_001.heic|640]] tail', photo, 480).line).toBe('text ![[attachments/IMG_001.heic|480]] tail');
        expect(applyWidthToLine('![[IMG_001.heic|640]]', photo, null).line).toBe('![[IMG_001.heic]]');
        expect(applyWidthToLine('![[IMG_001.heic|300x200]]', photo, 250).line).toBe('![[IMG_001.heic|250]]');
    });

    it('does not touch caption aliases or other files', () => {
        const caption = applyWidthToLine('![[IMG_001.heic|sunset over sea]]', photo, 300);
        expect(caption.line).toBe('![[IMG_001.heic|sunset over sea]]');
        expect(caption.matched).toBe(true);
        expect(caption.changed).toBe(false);
        const other = applyWidthToLine('![[other.heic|300]]', photo, 500);
        expect(other.matched).toBe(false);
        expect(other.line).toBe('![[other.heic|300]]');
    });

    it('handles markdown image embeds', () => {
        expect(applyWidthToLine('![alt](attachments/shot.png)', shot, 420).line).toBe('![alt|420](attachments/shot.png)');
        expect(applyWidthToLine('![alt|300](attachments/shot.png "title")', shot, 500).line).toBe('![alt|500](attachments/shot.png "title")');
        expect(applyWidthToLine('![alt|300](attachments/shot.png)', shot, null).line).toBe('![alt](attachments/shot.png)');
        expect(applyWidthToLine('![x](<attachments/shot.png>)', shot, 200).line).toBe('![x|200](<attachments/shot.png>)');
    });

    it('reads the explicit width from embed lines', () => {
        const file = { path: 'img/a.png', name: 'a.png' };
        expect(readEmbedWidth('![[a.png|300]]', file)).toEqual({ matched: true, width: 300 });
        expect(readEmbedWidth('![[a.png|Caption]]', file)).toEqual({ matched: true, width: null });
        expect(readEmbedWidth('![alt|480](img/a.png)', file)).toEqual({ matched: true, width: 480 });
        expect(readEmbedWidth('![alt](img/a.png)', file)).toEqual({ matched: true, width: null });
        expect(readEmbedWidth('![[b.png|300]]', file)).toEqual({ matched: false, width: null });
    });

    it('finds the nearest embed line to the cursor', () => {
        const lines = ['# head', '', '![[IMG_001.heic|300]]', 'middle', 'text ![[IMG_001.heic]] more', 'tail'];
        expect(findNearestEmbedLine(lines, photo, 0)).toBe(2);
        expect(findNearestEmbedLine(lines, photo, 5)).toBe(4);
        expect(findNearestEmbedLine(['no embeds'], photo, 0)).toBe(-1);
    });

    it('updates editor content through replaceRange', () => {
        const state = { lines: ['intro', '![[IMG_001.heic]]', 'outro'] };
        const editor = {
            getValue: () => state.lines.join('\n'),
            getCursor: () => ({ line: 1, ch: 4 }),
            replaceRange: (replacement: string, from: { line: number }, to: { line: number }) => {
                state.lines[from.line] = replacement;
                expect(from.line).toBe(to.line);
            }
        };
        expect(updateEmbedWidthInEditor(editor, photo, 500)).toBe('updated');
        expect(state.lines[1]).toBe('![[IMG_001.heic|500]]');
        expect(updateEmbedWidthInEditor(editor, photo, 500)).toBe('unchanged');
        expect(updateEmbedWidthInEditor(editor, { path: 'x/none.png', name: 'none.png' }, 100)).toBe('not-found');
        expect(clampEmbedWidth(5)).toBe(40);
        expect(clampEmbedWidth(99999)).toBe(4000);
    });
});

describe('paste naming and format helpers', () => {
    const date = new Date(2026, 11, 29, 9, 5, 7);

    it('expands template variables and sequence numbers', () => {
        expect(buildPastedBaseNames('{note}-{date}-{n}', { noteName: 'Trip', date }, 2)).toEqual(['Trip-2026-12-29-01', 'Trip-2026-12-29-02']);
        expect(buildPastedBaseNames('shot-{time}', { noteName: 'Trip', date }, 1)).toEqual(['shot-090507']);
        expect(buildPastedBaseNames('clip', { noteName: '', date }, 3)).toEqual(['clip-1', 'clip-2', 'clip-3']);
        expect(buildPastedBaseNames('  ', { noteName: 'A', date }, 1)).toEqual(['image-01']);
        expect(buildPastedBaseNames('bad/name:{n}', { noteName: 'A', date }, 1)).toEqual(['badname01']);
    });

    it('only re-encodes screenshot-like formats', () => {
        expect(resolvePasteTarget('png', 'webp')).toEqual({ ext: 'webp', mime: 'image/webp' });
        expect(resolvePasteTarget('PNG', 'jpeg')).toEqual({ ext: 'jpg', mime: 'image/jpeg' });
        expect(resolvePasteTarget('bmp', 'webp').mime).toBe('image/webp');
        expect(resolvePasteTarget('heic', 'webp')).toEqual({ ext: 'heic', mime: null });
        expect(resolvePasteTarget('heif', 'jpeg')).toEqual({ ext: 'heif', mime: null });
        expect(resolvePasteTarget('jpg', 'jpeg')).toEqual({ ext: 'jpg', mime: null });
        expect(resolvePasteTarget('gif', 'webp')).toEqual({ ext: 'gif', mime: null });
        expect(resolvePasteTarget('png', 'none')).toEqual({ ext: 'png', mime: null });
        expect(extensionFromMime('image/webp')).toBe('webp');
        expect(extensionFromMime('text/plain')).toBe('');
    });
});

describe('note image import helpers', () => {
    it('collects external and data image targets', () => {
        const content = [
            '![[local.png]]',
            '![a](https://example.com/a.png "title")',
            '<img src="https://example.com/b.webp" width="300">',
            "![c](data:image/png;base64,AAAA)",
            '![dup](https://example.com/a.png)',
            '![not](ftp://example.com/x.png)'
        ].join('\n');
        expect(collectExternalImageTargets(content).targets).toEqual([
            'https://example.com/a.png',
            'https://example.com/b.webp',
            'data:image/png;base64,AAAA'
        ]);
    });

    it('replaces matched references with embed links and keeps others', () => {
        const content = [
            'Before',
            '![a](https://example.com/a.png "title")',
            '<img alt="x" src="https://example.com/b.webp" />',
            '![c](https://example.com/keep.png)',
            '![d](data:image/png;base64,AAAA)'
        ].join('\n');
        const links = new Map<string, string>([
            ['https://example.com/a.png', '[[a.png]]'],
            ['https://example.com/b.webp', '[[b.webp|300]]'],
            ['data:image/png;base64,AAAA', '[[c.png]]']
        ]);
        const res = replaceExternalImageTargets(content, links);
        expect(res.replaced).toBe(3);
        expect(res.content).toBe([
            'Before',
            '![[a.png]]',
            '![[b.webp|300]]',
            '![c](https://example.com/keep.png)',
            '![[c.png]]'
        ].join('\n'));
    });

    it('parses data URIs, base64 and remote names', () => {
        expect(parseDataImageUri('data:image/png;base64,QUJD')).toEqual({ mime: 'image/png', base64: 'QUJD' });
        expect(parseDataImageUri('data:image/png,raw')).toBeNull();
        expect(Array.from(dataImageToBytes('QUJD') ?? [])).toEqual([65, 66, 67]);
        expect(dataImageToBytes('***')).toBeNull();
        const date = new Date(2026, 11, 29);
        expect(planRemoteImageName('https://cdn.example.com/pics/Sunset%20Photo.JPG?x=1', 'image/jpeg', 1, date)).toEqual({ base: 'Sunset Photo', ext: 'jpg' });
        expect(planRemoteImageName('https://example.com/', 'image/webp', 3, date)).toEqual({ base: 'web-image-2026-12-29-03', ext: 'webp' });
        expect(planRemoteImageName('https://example.com/blob', 'text/plain', 1, date)).toEqual({ base: 'blob', ext: 'png' });
        expect(arrayBufferToBase64(new Uint8Array([65, 66, 67]).buffer)).toBe('QUJD');
    });
});

describe('auto-invert classifier', () => {
    it('detects white and near-white screenshots', () => {
        expect(isMostlyLightPixels(makePixels([255, 255, 255, 255], 100))).toBe(true);
        expect(isMostlyLightPixels(makePixels([245, 245, 245, 255], 100, Array.from({ length: 10 }, () => [30, 30, 30, 255] as [number, number, number, number])))).toBe(true);
    });

    it('rejects photos, dark images and transparent images', () => {
        const dark = makePixels([20, 30, 40, 255], 100);
        expect(isMostlyLightPixels(dark)).toBe(false);
        const colorful = makePixels([250, 120, 40, 255], 100);
        expect(isMostlyLightPixels(colorful)).toBe(false);
        const transparent = makePixels([255, 255, 255, 0], 100);
        expect(isMostlyLightPixels(transparent)).toBe(false);
        expect(isMostlyLightPixels(new Uint8ClampedArray(8))).toBe(false);
    });
});

describe('batch helpers', () => {
    it('plans outputs per operation and source format', () => {
        expect(isBatchEligibleExt('JPG')).toBe(true);
        expect(isBatchEligibleExt('gif')).toBe(false);
        expect(isBatchEligibleExt('heic')).toBe(false);
        expect(planBatchOutput('jpg', 'compress')).toEqual({ ext: 'jpg', mime: 'image/jpeg' });
        expect(planBatchOutput('webp', 'compress')).toEqual({ ext: 'webp', mime: 'image/webp' });
        expect(planBatchOutput('png', 'compress')).toBeNull();
        expect(planBatchOutput('png', 'to-webp')).toEqual({ ext: 'webp', mime: 'image/webp' });
        expect(planBatchOutput('webp', 'to-webp')).toBeNull();
        expect(planBatchOutput('png', 'to-jpeg')).toEqual({ ext: 'jpg', mime: 'image/jpeg' });
        expect(planBatchOutput('jpg', 'to-png')).toEqual({ ext: 'png', mime: 'image/png' });
        expect(planBatchOutput('bmp', 'resize')).toBeNull();
        expect(planBatchOutput('png', 'grayscale')).toEqual({ ext: 'png', mime: 'image/png' });
        expect(planBatchOutput('heic', 'to-webp')).toBeNull();
    });
});
