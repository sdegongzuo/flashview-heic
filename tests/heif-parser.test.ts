import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { describe, expect, it } from 'vitest';
import {
    extractExifJpegThumbnail,
    parseHeicForWebCodecs,
} from '../src/decode/webcodecs-heic';

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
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
    const view = new DataView(out.buffer);
    view.setUint32(0, out.byteLength, false);
    for (let i = 0; i < 4; i++) {
        out[4 + i] = type.charCodeAt(i);
    }
    out.set(payload, 8);
    return out;
}

function makeFullBox(type: string, version: number, flags: number, payload: Uint8Array): Uint8Array {
    const header = new Uint8Array(4);
    header[0] = version & 0xff;
    header[1] = (flags >> 16) & 0xff;
    header[2] = (flags >> 8) & 0xff;
    header[3] = flags & 0xff;
    return makeBox(type, concatBytes(header, payload));
}

function makeSyntheticSingleHeic(opts: {
    width: number;
    height: number;
    irotAngleIndex?: number; // 0=0, 1=90 CCW, 2=180, 3=270 CCW
    imirAxis?: number;       // 0=top-bottom, 1=left-right
}): ArrayBuffer {
    // Minimal ftyp with 'heic' brand
    const ftyp = makeBox('ftyp', new Uint8Array([
        0x68, 0x65, 0x69, 0x63, // major_brand = 'heic'
        0x00, 0x00, 0x00, 0x00, // minor_version
        0x6d, 0x69, 0x66, 0x31, // compatible: 'mif1'
        0x68, 0x65, 0x69, 0x63, // compatible: 'heic'
    ]));

    // pitm v0: primary item_ID = 1
    const pitm = makeFullBox('pitm', 0, 0, new Uint8Array([0x00, 0x01]));

    // iinf v0: 1 infe v2 (item_ID=1, type='hvc1')
    const infe = makeFullBox('infe', 2, 0, new Uint8Array([
        0x00, 0x01,             // item_ID = 1
        0x00, 0x00,             // protection_index = 0
        0x68, 0x76, 0x63, 0x31, // item_type = 'hvc1'
        0x00,                   // empty name
    ]));
    const iinf = makeFullBox('iinf', 0, 0, concatBytes(new Uint8Array([0x00, 0x01]), infe));

    // ipco properties:
    // #1: ispe (width, height)
    const ispePayload = new Uint8Array(8);
    const ispeView = new DataView(ispePayload.buffer);
    ispeView.setUint32(0, opts.width, false);
    ispeView.setUint32(4, opts.height, false);
    const ispe = makeFullBox('ispe', 0, 0, ispePayload);

    // #2: hvcC (minimal 23-byte Main profile 8-bit level 4.0 record)
    const hvccPayload = new Uint8Array(23);
    hvccPayload[0] = 1;    // configurationVersion
    hvccPayload[1] = 1;    // general_profile_idc = 1 (Main)
    hvccPayload[2] = 0x60; // profile_compatibility_flags
    hvccPayload[12] = 120; // general_level_idc = 120 (Level 4.0)
    hvccPayload[16] = 0xfc | 1; // chromaFormat = 1 (4:2:0)
    hvccPayload[17] = 0xf8 | 0; // bitDepthLumaMinus8 = 0 (8-bit)
    hvccPayload[18] = 0xf8 | 0; // bitDepthChromaMinus8 = 0 (8-bit)
    hvccPayload[21] = 0xff;     // lengthSizeMinusOne = 3
    hvccPayload[22] = 0;        // numOfArrays = 0
    const hvcc = makeBox('hvcC', hvccPayload);

    const props: Uint8Array[] = [ispe, hvcc];
    const propIndices: number[] = [1, 2];

    if (opts.irotAngleIndex !== undefined) {
        props.push(makeBox('irot', new Uint8Array([opts.irotAngleIndex & 0x03])));
        propIndices.push(props.length);
    }
    if (opts.imirAxis !== undefined) {
        props.push(makeBox('imir', new Uint8Array([opts.imirAxis & 0x01])));
        propIndices.push(props.length);
    }

    const ipco = makeBox('ipco', concatBytes(...props));

    // ipma v0: 1 item (ID=1) associated with all props
    const ipmaEntries = new Uint8Array(4 + 2 + 1 + propIndices.length);
    const ipmaView = new DataView(ipmaEntries.buffer);
    ipmaView.setUint32(0, 1, false); // entry_count = 1
    ipmaView.setUint16(4, 1, false); // item_ID = 1
    ipmaEntries[6] = propIndices.length;
    propIndices.forEach((idx, i) => {
        ipmaEntries[7 + i] = idx & 0x7f;
    });
    const ipma = makeFullBox('ipma', 0, 0, ipmaEntries);
    const iprp = makeBox('iprp', concatBytes(ipco, ipma));

    // idat payload: 16 bytes of dummy HEVC payload
    const dummyHevc = new Uint8Array(16).fill(0xaa);
    const idat = makeBox('idat', dummyHevc);

    // iloc v1: construction_method = 1 (idat), offset_size=4, length_size=4, base_offset_size=0, index_size=0
    const ilocPayload = new Uint8Array([
        0x44, 0x00,             // offset_size=4, length_size=4, base_offset_size=0, index_size=0
        0x00, 0x01,             // item_count = 1
        0x00, 0x01,             // item_ID = 1
        0x00, 0x01,             // construction_method = 1 (idat)
        0x00, 0x00,             // data_reference_index = 0
        0x00, 0x01,             // extent_count = 1
        0x00, 0x00, 0x00, 0x00, // extent_offset = 0
        0x00, 0x00, 0x00, 0x10, // extent_length = 16
    ]);
    const iloc = makeFullBox('iloc', 1, 0, ilocPayload);

    const meta = makeFullBox('meta', 0, 0, concatBytes(pitm, iinf, iprp, iloc, idat));
    const full = concatBytes(ftyp, meta);
    return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
}

describe('HEIF / ISOBMFF container parser', () => {
    it('returns null safely on empty or non-HEIF buffers', () => {
        expect(parseHeicForWebCodecs(new ArrayBuffer(0))).toBeNull();
        expect(parseHeicForWebCodecs(new Uint8Array([1, 2, 3, 4, 5, 6]).buffer)).toBeNull();
        expect(extractExifJpegThumbnail(new ArrayBuffer(0))).toBeNull();
        expect(extractExifJpegThumbnail(new Uint8Array(64).buffer)).toBeNull();
    });

    it('parses a single-image HEIF container with irot/imir transforms', () => {
        const buf = makeSyntheticSingleHeic({
            width: 4032,
            height: 3024,
            irotAngleIndex: 1, // 90 deg CCW swaps display dimensions
            imirAxis: 1,
        });
        const parsed = parseHeicForWebCodecs(buf);
        expect(parsed).not.toBeNull();
        expect(parsed!.isGrid).toBe(false);
        expect(parsed!.rawWidth).toBe(4032);
        expect(parsed!.rawHeight).toBe(3024);
        expect(parsed!.displayWidth).toBe(3024);
        expect(parsed!.displayHeight).toBe(4032);
        expect(parsed!.rotationCCW).toBe(90);
        expect(parsed!.mirrorAxis).toBe(1);
        expect(parsed!.lumaBits).toBe(8);
        expect(parsed!.tiles).toHaveLength(1);
        expect(parsed!.tiles[0].constructionMethod).toBe(1);
        expect(parsed!.tiles[0].extents[0]).toEqual({ offset: 0, length: 16 });
        expect(parsed!.codec).toMatch(/^hvc1\./);
    });
});

describe('SIMD128 libheif.wasm asset integrity', () => {
    it('compresses with gzip and compiles into a valid WebAssembly.Module', async () => {
        const wasmPath = path.resolve(__dirname, '../vendor/libheif-simd/libheif.wasm');
        expect(fs.existsSync(wasmPath)).toBe(true);

        const raw = fs.readFileSync(wasmPath);
        const gz = zlib.gzipSync(raw, { level: 9 });
        expect(gz.byteLength).toBeLessThan(raw.byteLength * 0.45);

        const restored = zlib.gunzipSync(gz);
        expect(restored.byteLength).toBe(raw.byteLength);

        const mod = await WebAssembly.compile(restored);
        expect(mod).toBeInstanceOf(WebAssembly.Module);
    });
});
