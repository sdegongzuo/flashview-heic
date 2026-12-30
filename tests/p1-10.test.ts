import { describe, expect, it } from 'vitest';
import type { TFile } from 'obsidian';
import { parseHeicForWebCodecs } from '../src/decode/webcodecs-heic';
import { applyWidthToLineOccurrence, findEmbedOccurrences } from '../src/features/embed-width';
import { collectExternalImageTargets, computeMarkdownExcludedRanges } from '../src/features/note-image-utils';
import { removeImageEmbedsFromContent } from '../src/features/vault-actions';

function makeFile(path: string): TFile {
    const name = path.split('/').pop() ?? path;
    return { path, name } as unknown as TFile;
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
    const total = chunks.reduce((s, c) => s + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(8 + payload.byteLength);
    new DataView(out.buffer).setUint32(0, out.byteLength, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
}

function makeFullBox(type: string, version: number, flags: number, payload: Uint8Array): Uint8Array {
    const hdr = new Uint8Array([version & 0xff, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
    return makeBox(type, concatBytes(hdr, payload));
}

function makeFakeIcc(descAscii: string, extraNoise?: Uint8Array): Uint8Array {
    const strBytes = new TextEncoder().encode(descAscii + '\0');
    const descTag = new Uint8Array(12 + strBytes.length);
    descTag.set([0x64, 0x65, 0x73, 0x63], 0); // 'desc'
    new DataView(descTag.buffer).setUint32(8, strBytes.length, false);
    descTag.set(strBytes, 12);

    const extra = extraNoise ?? new Uint8Array(0);
    const tagCount = extra.length > 0 ? 2 : 1;
    const headerLen = 132 + tagCount * 12;
    const total = headerLen + descTag.length + extra.length;
    const icc = new Uint8Array(total);
    const view = new DataView(icc.buffer);
    view.setUint32(0, total, false);
    view.setUint32(128, tagCount, false);
    // Tag 0: 'desc'
    icc.set([0x64, 0x65, 0x73, 0x63], 132);
    view.setUint32(136, headerLen, false);
    view.setUint32(140, descTag.length, false);
    icc.set(descTag, headerLen);
    if (extra.length > 0) {
        // Tag 1: 'cprt' carrying arbitrary bytes (e.g. accidental "P3")
        icc.set([0x63, 0x70, 0x72, 0x74], 144);
        view.setUint32(148, headerLen + descTag.length, false);
        view.setUint32(152, extra.length, false);
        icc.set(extra, headerLen + descTag.length);
    }
    return icc;
}

function makeSingleHeicWithIcc(icc: Uint8Array, corruptIloc = false): ArrayBuffer {
    const ftyp = makeBox('ftyp', new Uint8Array([
        0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0,
        0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63,
    ]));
    const pitm = makeFullBox('pitm', 0, 0, new Uint8Array([0, 1]));
    const infe = makeFullBox('infe', 2, 0, new Uint8Array([0, 1, 0, 0, 0x68, 0x76, 0x63, 0x31, 0]));
    const iinf = makeFullBox('iinf', 0, 0, concatBytes(new Uint8Array([0, 1]), infe));

    const ispePayload = new Uint8Array(8);
    new DataView(ispePayload.buffer).setUint32(0, 640, false);
    new DataView(ispePayload.buffer).setUint32(4, 480, false);
    const ispe = makeFullBox('ispe', 0, 0, ispePayload);

    const hvccPayload = new Uint8Array(23);
    hvccPayload[0] = 1;
    hvccPayload[1] = 1;
    hvccPayload[12] = 120;
    hvccPayload[16] = 0xfd;
    hvccPayload[17] = 0xf8;
    hvccPayload[18] = 0xf8;
    hvccPayload[21] = 0xff;
    const hvcc = makeBox('hvcC', hvccPayload);

    const colr = makeBox('colr', concatBytes(new Uint8Array([0x70, 0x72, 0x6f, 0x66]), icc)); // 'prof'
    const ipco = makeBox('ipco', concatBytes(ispe, hvcc, colr));
    const ipma = makeFullBox('ipma', 0, 0, new Uint8Array([0, 0, 0, 1, 0, 1, 3, 1, 2, 3]));
    const iprp = makeBox('iprp', concatBytes(ipco, ipma));

    const idat = makeBox('idat', new Uint8Array(16).fill(0xaa));
    const ilocPayload = corruptIloc
        ? new Uint8Array([0x44, 0x00, 0x00, 0x05, 0x00, 0x01]) // truncated iloc claiming 5 items
        : new Uint8Array([
            0x44, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
            0, 0, 0, 0, 0, 0, 0, 16,
        ]);
    const iloc = makeFullBox('iloc', 1, 0, ilocPayload);
    const meta = makeFullBox('meta', 0, 0, concatBytes(pitm, iinf, iprp, iloc, idat));
    const full = concatBytes(ftyp, meta);
    return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
}

describe('P1-10 hardening', () => {
    it('skips frontmatter, fenced code, inline code, and comments in removeImageEmbedsFromContent', () => {
        const file = makeFile('attachments/photo (1).heic');
        const content = [
            '---',
            'cover: "![[photo (1).heic]]"',
            '---',
            '```md',
            '![[photo (1).heic]]',
            '```',
            'Inline `![[photo (1).heic]]` and <!-- ![[photo (1).heic]] --> and %%![[photo (1).heic]]%%',
            'Real wiki: ![[photo (1).heic|400]]',
            'Real md: ![cap](attachments/photo (1).heic)',
        ].join('\n');

        const res = removeImageEmbedsFromContent(content, file);
        expect(res.removedCount).toBe(2);
        expect(res.content).toContain('cover: "![[photo (1).heic]]"');
        expect(res.content).toContain('```md\n![[photo (1).heic]]\n```');
        expect(res.content).toContain('Inline `![[photo (1).heic]]`');
        expect(res.content).not.toContain('![[photo (1).heic|400]]');
        expect(res.content).not.toContain('![cap](attachments/photo (1).heic)');
    });

    it('handles balanced parentheses filenames and skips excluded ranges in embed-width', () => {
        const file = makeFile('attachments/photo (1).heic');
        const content = [
            '---',
            'img: ![[photo (1).heic]]',
            '---',
            '`![[photo (1).heic]]`',
            '![cap](attachments/photo (1).heic)',
        ].join('\n');

        const occs = findEmbedOccurrences(content, file);
        expect(occs).toHaveLength(1);
        expect(occs[0].line).toBe(4);

        const updated = applyWidthToLineOccurrence('![cap](attachments/photo (1).heic)', file, 0, 320);
        expect(updated.changed).toBe(true);
        expect(updated.line).toBe('![cap|320](attachments/photo (1).heic)');
    });

    it('does not treat nested list item images as indented code blocks', () => {
        const md = [
            '- parent',
            '    - child ![pic](https://example.com/nested.png)',
            '',
            'Paragraph outside list.',
            '',
            '    ![code](https://example.com/indented-code.png)',
        ].join('\n');

        const targets = collectExternalImageTargets(md).targets;
        expect(targets).toContain('https://example.com/nested.png');
        expect(targets).not.toContain('https://example.com/indented-code.png');
        expect(computeMarkdownExcludedRanges(md).length).toBeGreaterThan(0);
    });

    it('identifies P3 ICC strictly from desc tag and ignores stray P3 bytes', () => {
        const srgbWithStrayP3 = makeFakeIcc('sRGB IEC61966-2.1', new Uint8Array([0x74, 0x65, 0x78, 0x74, 0, 0, 0, 0, 0x50, 0x33]));
        const parsedSrgb = parseHeicForWebCodecs(makeSingleHeicWithIcc(srgbWithStrayP3));
        expect(parsedSrgb?.colorSpace).toBe('srgb');

        const realP3 = makeFakeIcc('Display P3');
        const parsedP3 = parseHeicForWebCodecs(makeSingleHeicWithIcc(realP3));
        expect(parsedP3?.colorSpace).toBe('display-p3');
    });

    it('handles parenthesized markdown titles and skips inline code during width rewrite', () => {
        const file = makeFile('attachments/photo.heic');
        const line = 'Example `![[photo.heic]]` and real ![[photo.heic]] and ![alt](photo.heic (my title))';
        const occs = findEmbedOccurrences(line, file);
        expect(occs).toHaveLength(2);

        const removed = removeImageEmbedsFromContent('![alt](photo.heic (my title))', file);
        expect(removed.removedCount).toBe(1);
    });

    it('returns null safely on truncated iloc instead of throwing RangeError', () => {
        const srgb = makeFakeIcc('sRGB IEC61966-2.1');
        expect(() => parseHeicForWebCodecs(makeSingleHeicWithIcc(srgb, true))).not.toThrow();
        expect(parseHeicForWebCodecs(makeSingleHeicWithIcc(srgb, true))).toBeNull();
    });
});
