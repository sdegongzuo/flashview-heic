import { describe, expect, it } from 'vitest';
import { applyWidthToLine, applyWidthToLineOccurrence, countEmbedsOnLine, findEmbedOccurrenceAtCursor, findEmbedOccurrences, findImageSyntaxAtCursor, findNearestEmbedLine, clampEmbedWidth, readEmbedWidth, readEmbedWidthAt, updateEmbedWidthInEditor } from '../src/features/embed-width';
import { buildPastedBaseNames, extensionFromMime, resolvePasteTarget } from '../src/features/paste-utils';
import { collectExternalImageTargets, replaceExternalImageTargets, parseDataImageUri, dataImageToBytes, planRemoteImageName, arrayBufferToBase64, detectImageExtFromBytes, estimateBase64Bytes, ImageLinkReplacement } from '../src/features/note-image-utils';
import { isMostlyLightPixels } from '../src/features/auto-invert';
import { planBatchOutput, isBatchEligibleExt, isAnimatedImageBytes, detectImageFormatFromBytes, mustPreserveImageBytes, imageBytesMatchExt, bytesEqual, exceedsCanvasLimit, MAX_CANVAS_PIXELS } from '../src/features/batch-utils';

const photo = { path: 'attachments/IMG_001.heic', name: 'IMG_001.heic' };
const shot = { path: 'attachments/shot.png', name: 'shot.png' };
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function bytes(...arr: number[]): ArrayBuffer {
    return new Uint8Array(arr).buffer;
}

function asciiBytes(text: string): number[] {
    return text.split('').map(c => c.charCodeAt(0));
}

function concat(a: ArrayBuffer, b: ArrayBuffer): ArrayBuffer {
    const out = new Uint8Array(a.byteLength + b.byteLength);
    out.set(new Uint8Array(a), 0);
    out.set(new Uint8Array(b), a.byteLength);
    return out.buffer;
}

function chunkBytes(type: string, data: number[] = []): number[] {
    const len = data.length;
    return [(len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff, ...asciiBytes(type), ...data, 0, 0, 0, 0];
}

function webpChunk(type: string, data: number[]): number[] {
    const len = data.length;
    return [...asciiBytes(type), len & 0xff, (len >>> 8) & 0xff, (len >>> 16) & 0xff, (len >>> 24) & 0xff, ...data];
}

function riffWebp(...chunks: number[][]): ArrayBuffer {
    const body = [...asciiBytes('WEBP'), ...chunks.flat()];
    const len = body.length;
    return bytes(...asciiBytes('RIFF'), len & 0xff, (len >>> 8) & 0xff, (len >>> 16) & 0xff, (len >>> 24) & 0xff, ...body);
}

function ftyp(brand: string, compat: string[] = []): ArrayBuffer {
    const size = 16 + compat.length * 4;
    const out = [size >>> 24, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff, ...asciiBytes('ftyp'), ...asciiBytes(brand), 0, 0, 0, 0];
    for (const c of compat) out.push(...asciiBytes(c));
    return bytes(...out);
}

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
        const paren = { path: 'img/photo (1).heic', name: 'photo (1).heic' };
        expect(readEmbedWidth('![alt|320](img/photo (1).heic)', paren)).toEqual({ matched: true, width: 320 });
        expect(readEmbedWidth('![alt](<img/photo (1).heic>)', paren)).toEqual({ matched: true, width: null });
        expect(readEmbedWidth('![[photo (1).heic|280]]', paren)).toEqual({ matched: true, width: 280 });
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

    it('targets a specific occurrence and lists embeds in document order', () => {
        const line = '![[IMG_001.heic|300]] and ![shot|200](attachments/shot.png) and ![[IMG_001.heic]]';
        expect(countEmbedsOnLine(line, photo)).toBe(2);
        expect(countEmbedsOnLine(line, shot)).toBe(1);
        expect(applyWidthToLineOccurrence(line, photo, 1, 640).line)
            .toBe('![[IMG_001.heic|300]] and ![shot|200](attachments/shot.png) and ![[IMG_001.heic|640]]');
        expect(applyWidthToLineOccurrence(line, photo, 0, null).line)
            .toBe('![[IMG_001.heic]] and ![shot|200](attachments/shot.png) and ![[IMG_001.heic]]');
        const doc = ['![[IMG_001.heic]]', 'text', '![[IMG_001.heic|300]] ![[IMG_001.heic|400]]'].join('\n');
        expect(findEmbedOccurrences(doc, photo)).toEqual([
            { line: 0, indexOnLine: 0, startCh: 0, endCh: 16 },
            { line: 2, indexOnLine: 0, startCh: 0, endCh: 20 },
            { line: 2, indexOnLine: 1, startCh: 22, endCh: 42 }
        ]);
    });

    it('resolves the embed at the source-mode cursor and refuses ambiguity', () => {
        const doc = ['intro', '![[IMG_001.heic]] and ![[IMG_001.heic]]', 'tail'].join('\n');
        // Single occurrence anywhere in the note is unambiguous.
        expect(findEmbedOccurrenceAtCursor('a\n![[IMG_001.heic]]\nb', photo, 0, 0)).toEqual({ line: 1, indexOnLine: 0, startCh: 0, endCh: 16 });
        // Two on the cursor line: cursor inside the second edits the second.
        expect(findEmbedOccurrenceAtCursor(doc, photo, 1, 23)).toEqual({ line: 1, indexOnLine: 1, startCh: 22, endCh: 38 });
        expect(findEmbedOccurrenceAtCursor(doc, photo, 1, 0)).toEqual({ line: 1, indexOnLine: 0, startCh: 0, endCh: 16 });
        // Cursor outside both embeds on a multi-embed line is ambiguous.
        expect(findEmbedOccurrenceAtCursor(doc, photo, 1, 20)).toBe('ambiguous');
        expect(findEmbedOccurrenceAtCursor(doc, photo, 0, 0)).toBe('ambiguous');
        expect(findEmbedOccurrenceAtCursor('![x](img/other.heic)', photo, 0, 0)).toBeNull();
        // One embed on the cursor line picks that occurrence even if others exist elsewhere.
        const spread = ['![[IMG_001.heic]]', '![[IMG_001.heic]]'].join('\n');
        expect(findEmbedOccurrenceAtCursor(spread, photo, 1, 0)).toEqual({ line: 1, indexOnLine: 0, startCh: 0, endCh: 16 });
        expect(readEmbedWidthAt('![[IMG_001.heic|300]] ![[IMG_001.heic|400]]', photo, 0)).toEqual({ matched: true, width: 300 });
        expect(readEmbedWidthAt('![[IMG_001.heic|300]] ![[IMG_001.heic|400]]', photo, 1)).toEqual({ matched: true, width: 400 });
        expect(readEmbedWidthAt('![[IMG_001.heic|300]]', photo, 1)).toEqual({ matched: false, width: null });
    });

    it('picks the image syntax under the source cursor when images differ', () => {
        const line = '![[IMG_001.heic|300]] text ![alt](attachments/shot.png) ![[IMG_001.heic]]';
        const second = line.indexOf('![alt]');
        expect(findImageSyntaxAtCursor(line, 2)).toEqual({ target: 'IMG_001.heic', startCh: 0, endCh: 20 });
        expect(findImageSyntaxAtCursor(line, second + 3)).toEqual({
            target: 'attachments/shot.png',
            startCh: second,
            endCh: line.indexOf(')', second)
        });
        expect(findImageSyntaxAtCursor(line, line.length - 2)?.target).toBe('IMG_001.heic');
        // Between two different image syntaxes on the same line: ambiguous.
        expect(findImageSyntaxAtCursor('![[a.png]] ![[b.png]]', 10)).toBeNull();
        expect(findImageSyntaxAtCursor('![[a.png]] ![[b.png]]', 12)?.target).toBe('b.png');
        // A single syntax on the line still resolves when the cursor is elsewhere on it.
        expect(findImageSyntaxAtCursor('see ![[a.png]] here', 0)?.target).toBe('a.png');
        expect(findImageSyntaxAtCursor('![x](<a b.png>)', 5)?.target).toBe('a b.png');
        expect(findImageSyntaxAtCursor('no images here', 3)).toBeNull();
    });

    it('updates the exact hinted line and occurrence', () => {
        const state = { lines: ['![[IMG_001.heic|300]]', 'middle', '![[IMG_001.heic|300]] ![[IMG_001.heic|400]]'] };
        const editor = {
            getValue: () => state.lines.join('\n'),
            getCursor: () => ({ line: 0, ch: 0 }),
            replaceRange: (replacement: string, from: { line: number }, to: { line: number }) => {
                state.lines[from.line] = replacement;
                expect(from.line).toBe(to.line);
            }
        };
        expect(updateEmbedWidthInEditor(editor, photo, 500, 2, 1)).toBe('updated');
        expect(state.lines[0]).toBe('![[IMG_001.heic|300]]');
        expect(state.lines[2]).toBe('![[IMG_001.heic|300]] ![[IMG_001.heic|500]]');
        expect(updateEmbedWidthInEditor(editor, photo, 600, 1, 0)).toBe('not-found');
        expect(updateEmbedWidthInEditor(editor, photo, 600, 2, 5)).toBe('not-found');
        expect(updateEmbedWidthInEditor(editor, photo, 600, 9)).toBe('not-found');
    });

    it('updates embeds in CRLF notes with fenced code blocks before them', () => {
        const fence = String.fromCharCode(96).repeat(3);
        const state = { content: [fence, '![[IMG_001.heic]]', fence, '![[IMG_001.heic]]'].join('\r\n') };
        const editor = {
            getValue: () => state.content,
            getCursor: () => ({ line: 3, ch: 4 }),
            replaceRange: (replacement: string, from: { line: number }, to: { line: number }) => {
                expect(from.line).toBe(3);
                expect(to.line).toBe(3);
                const lines = state.content.split(/\r?\n/);
                lines[3] = replacement;
                state.content = lines.join('\r\n');
            }
        };
        expect(updateEmbedWidthInEditor(editor, photo, 500)).toBe('updated');
        expect(state.content).toBe([fence, '![[IMG_001.heic]]', fence, '![[IMG_001.heic|500]]'].join('\r\n'));
        expect(updateEmbedWidthInEditor(editor, photo, 600, 1, 0)).toBe('not-found');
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
        // $ patterns in the note name must be inserted literally, not expanded by String.replace.
        expect(buildPastedBaseNames('{note}-{n}', { noteName: 'A$&B$$C$`D', date }, 1)).toEqual(['A$&B$$C$`D-01']);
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
    it('collects external and data image targets from markdown only', () => {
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
            'data:image/png;base64,AAAA'
        ]);
    });

    it('ignores images in code, comments, indented code and escaped markers', () => {
        const content = [
            '![real](https://example.com/a.png)',
            '`![inline](https://example.com/inline.png)`',
            '\\![escaped](https://example.com/escaped.png)',
            '```md',
            '![fenced](https://example.com/fenced.png)',
            '```',
            '~~~',
            '<img src="https://example.com/tilde.png">',
            '~~~',
            '<!-- ![commented](https://example.com/comment.png) -->',
            '%%',
            '![obsidian-comment](https://example.com/obsidian.png)',
            '%%',
            '',
            '    ![indented](https://example.com/indented.png)',
            '',
            '![after](https://example.com/after.png)',
            '<!-- unclosed comment start ![x](https://example.com/unclosed.png)'
        ].join('\n');
        expect(collectExternalImageTargets(content).targets).toEqual([
            'https://example.com/a.png',
            'https://example.com/after.png'
        ]);
    });

    it('replaces only markdown destinations, preserving alt text, size markers and titles', () => {
        const content = [
            '![alt|300](https://example.com/a(1).png "my title")',
            '<img alt="x" src="https://example.com/b.webp?x=1&amp;y=2" width="300" />',
            '![c](https://example.com/keep.png)',
            '![d](data:image/png;base64,AAAA)',
            '<!-- ![commented](https://example.com/a(1).png) -->'
        ].join('\n');
        const links = new Map<string, ImageLinkReplacement>([
            ['https://example.com/a(1).png', { markdown: 'a 1.png' }],
            ['data:image/png;base64,AAAA', { markdown: 'c.png' }]
        ]);
        const res = replaceExternalImageTargets(content, links);
        expect(res.replaced).toBe(2);
        expect(res.missing).toBe(0);
        expect(res.content).toBe([
            '![alt|300](<a 1.png> "my title")',
            '<img alt="x" src="https://example.com/b.webp?x=1&amp;y=2" width="300" />',
            '![c](https://example.com/keep.png)',
            '![d](c.png)',
            '<!-- ![commented](https://example.com/a(1).png) -->'
        ].join('\n'));
    });

    it('writes a single layer of angle brackets for complex destinations', () => {
        const links = new Map<string, ImageLinkReplacement>([
            ['https://example.com/a%20b.png', { markdown: 'a b.png' }],
            ['https://example.com/plain.png', { markdown: 'attachments/plain.png' }]
        ]);
        const content = [
            '![x](<https://example.com/a%20b.png>)',
            '![y](<https://example.com/plain.png>)',
            '![z](https://example.com/a%20b.png)'
        ].join('\n');
        const res = replaceExternalImageTargets(content, links);
        expect(res.replaced).toBe(3);
        expect(res.content).toBe([
            '![x](<a b.png>)',
            '![y](attachments/plain.png)',
            '![z](<a b.png>)'
        ].join('\n'));
    });

    it('reports references that disappeared while downloading', () => {
        const links = new Map<string, ImageLinkReplacement>([
            ['https://example.com/a.png', { markdown: 'a.png' }],
            ['https://example.com/gone.png', { markdown: 'gone.png' }]
        ]);
        const res = replaceExternalImageTargets('![a](https://example.com/a.png)', links);
        expect(res.replaced).toBe(1);
        expect(res.missing).toBe(1);
        expect(res.content).toBe('![a](a.png)');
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

    it('estimates Base64 sizes, detects real formats and prefers the detected extension', () => {
        expect(estimateBase64Bytes('QUJD')).toBe(3);
        expect(estimateBase64Bytes('QUJDRA==')).toBe(4);
        expect(estimateBase64Bytes('')).toBe(0);
        expect(detectImageExtFromBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer)).toBe('png');
        expect(detectImageExtFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer)).toBe('jpg');
        expect(detectImageExtFromBytes(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>').buffer)).toBe('svg');
        expect(detectImageExtFromBytes(new TextEncoder().encode('<html>not an image</html>').buffer)).toBe('');
        const date = new Date(2026, 11, 29);
        expect(planRemoteImageName('https://cdn.example.com/photo.jpg', 'image/jpeg', 1, date, 'png')).toEqual({ base: 'photo', ext: 'png' });
        expect(planRemoteImageName('https://example.com/pic', 'image/jpeg', 1, date, 'webp')).toEqual({ base: 'pic', ext: 'webp' });
        expect(planRemoteImageName('https://cdn.example.com/bad%01name...', 'image/jpeg', 1, date)).toEqual({ base: 'badname', ext: 'jpg' });
        expect(planRemoteImageName('https://cdn.example.com/' + 'x'.repeat(78) + '...yy.png', 'image/png', 1, date).base).toBe('x'.repeat(78));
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

    it('detects animated PNG, WebP and AVIF bytes', () => {
        const apng = bytes(...PNG_SIG, ...chunkBytes('acTL', [0, 0, 0, 1, 0, 0, 0, 0]));
        const staticPng = bytes(...PNG_SIG, ...chunkBytes('IDAT', [1, 2, 3]));
        expect(isAnimatedImageBytes(apng)).toBe(true);
        expect(isAnimatedImageBytes(staticPng)).toBe(false);

        expect(isAnimatedImageBytes(riffWebp(webpChunk('VP8X', [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0])))).toBe(true);
        expect(isAnimatedImageBytes(riffWebp(webpChunk('ANIM', [0, 0, 0, 0, 0, 0])))).toBe(true);
        expect(isAnimatedImageBytes(riffWebp(webpChunk('VP8 ', [1, 2, 3, 4])))).toBe(false);

        expect(isAnimatedImageBytes(ftyp('avis'))).toBe(true);
        expect(isAnimatedImageBytes(ftyp('mif1', ['avif']))).toBe(false);
        expect(isAnimatedImageBytes(concat(ftyp('mif1'), bytes(0, 0, 0, 16, ...asciiBytes('moov'), 0, 0, 0, 0, 0, 0, 0, 0)))).toBe(true);
        expect(isAnimatedImageBytes(bytes(...asciiBytes('GIF89a'), 0, 0))).toBe(true);

        // Format is judged from bytes, never from the file extension.
        expect(detectImageFormatFromBytes(apng)).toBe('png');
        expect(detectImageFormatFromBytes(bytes(...asciiBytes('GIF89a'), 0, 0))).toBe('gif');
        expect(detectImageFormatFromBytes(ftyp('heic'))).toBe('heic');
        expect(detectImageFormatFromBytes(ftyp('mif1', ['avif']))).toBe('avif');
        expect(detectImageFormatFromBytes(bytes(1, 2, 3, 4))).toBe('');
        expect(mustPreserveImageBytes(ftyp('heic'))).toBe(true);
        expect(mustPreserveImageBytes(ftyp('mif1', ['avif']))).toBe(false);
        expect(mustPreserveImageBytes(ftyp('avis'))).toBe(true);
        expect(mustPreserveImageBytes(apng)).toBe(true);
        expect(mustPreserveImageBytes(riffWebp(webpChunk('ANIM', [0, 0, 0, 0, 0, 0])))).toBe(true);
        expect(mustPreserveImageBytes(riffWebp(webpChunk('VP8 ', [1, 2, 3, 4])))).toBe(false);
    });

    it('verifies encoded container signatures and canvas limits', () => {
        expect(imageBytesMatchExt(bytes(...PNG_SIG), 'png')).toBe(true);
        expect(imageBytesMatchExt(bytes(...PNG_SIG), 'jpg')).toBe(false);
        expect(imageBytesMatchExt(bytes(0xff, 0xd8, 0xff, 0xe0), 'jpg')).toBe(true);
        expect(imageBytesMatchExt(riffWebp(webpChunk('VP8 ', [1, 2, 3, 4])), 'webp')).toBe(true);
        expect(imageBytesMatchExt(ftyp('avif'), 'avif')).toBe(true);
        expect(imageBytesMatchExt(ftyp('mif1', ['avif']), 'avif')).toBe(true);
        expect(imageBytesMatchExt(ftyp('heic'), 'avif')).toBe(false);
        expect(imageBytesMatchExt(bytes(0x42, 0x4d, 0, 0), 'bmp')).toBe(true);
        expect(imageBytesMatchExt(bytes(1, 2, 3, 4), 'png')).toBe(false);

        expect(bytesEqual(bytes(1, 2, 3), bytes(1, 2, 3))).toBe(true);
        expect(bytesEqual(bytes(1, 2, 3), bytes(1, 2, 4))).toBe(false);
        expect(bytesEqual(bytes(1, 2), bytes(1, 2, 3))).toBe(false);

        expect(MAX_CANVAS_PIXELS).toBe(64 * 1024 * 1024);
        expect(exceedsCanvasLimit(1920, 1080)).toBe(false);
        expect(exceedsCanvasLimit(20000, 100)).toBe(true);
        expect(exceedsCanvasLimit(10000, 10000)).toBe(true);
        expect(exceedsCanvasLimit(0, 100)).toBe(true);
    });
});
