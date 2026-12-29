import { describe, expect, it } from 'vitest';
import { extractHeicExifInfo } from '../src/decode/webcodecs-heic';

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
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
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

class LeWriter {
    private arr: number[] = [];
    get length() { return this.arr.length; }
    u8(v: number) { this.arr.push(v & 0xff); }
    u16(v: number) { this.arr.push(v & 0xff, (v >>> 8) & 0xff); }
    u32(v: number) { this.arr.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff); }
    ascii(s: string) {
        for (let i = 0; i < s.length; i++) this.u8(s.charCodeAt(i));
        this.u8(0);
    }
    bytes(): Uint8Array { return new Uint8Array(this.arr); }
}

function makeTiffPayload(): Uint8Array {
    const w = new LeWriter();
    // TIFF header (little-endian)
    w.u8(0x49); w.u8(0x49); w.u16(42); w.u32(8);

    // IFD0 at offset 8: Make, Model, ExifIFDPointer
    w.u16(3);
    // Make: ASCII, 6 bytes at offset 50
    w.u16(0x010f); w.u16(2); w.u32(6); w.u32(50);
    // Model: ASCII, 14 bytes at offset 56
    w.u16(0x0110); w.u16(2); w.u32(14); w.u32(56);
    // ExifIFDPointer -> 70
    w.u16(0x8769); w.u16(4); w.u32(1); w.u32(70);
    w.u32(0);
    w.ascii('Apple');           // 6 bytes -> ends at 56
    w.ascii('iPhone 16 Pro');   // 14 bytes -> ends at 70

    // Exif IFD at 70: 7 entries, values start at 70 + 2 + 84 + 4 = 160
    w.u16(7);
    // FNumber 178/100 @160
    w.u16(0x829d); w.u16(5); w.u32(1); w.u32(160);
    // ExposureTime 1/120 @168
    w.u16(0x829a); w.u16(5); w.u32(1); w.u32(168);
    // ISO 100 inline
    w.u16(0x8827); w.u16(3); w.u32(1); w.u16(100); w.u16(0);
    // FocalLength 677/100 @176
    w.u16(0x920a); w.u16(5); w.u32(1); w.u32(176);
    // FocalLengthIn35mmFilm 26 inline
    w.u16(0xa405); w.u16(3); w.u32(1); w.u16(26); w.u16(0);
    // DateTimeOriginal 20 bytes @184
    w.u16(0x9003); w.u16(2); w.u32(20); w.u32(184);
    // LensModel 14 bytes @204
    w.u16(0xa434); w.u16(2); w.u32(14); w.u32(204);
    w.u32(0);

    // Values area @160
    expect(w.length).toBe(160);
    w.u32(178); w.u32(100);
    w.u32(1); w.u32(120);
    w.u32(677); w.u32(100);
    w.ascii('2025:03:14 09:26:53');
    w.ascii('iPhone 16 Pro');
    return w.bytes();
}

function makeHeicWithExif(tiff: Uint8Array): ArrayBuffer {
    // HEIF Exif item payload: 4-byte offset to TIFF header (0) followed by TIFF data.
    const exifPayload = concatBytes(new Uint8Array(4), tiff);
    const ftyp = makeBox('ftyp', new Uint8Array([
        0x68, 0x65, 0x69, 0x63,
        0x00, 0x00, 0x00, 0x00,
        0x6d, 0x69, 0x66, 0x31,
        0x68, 0x65, 0x69, 0x63
    ]));

    const infe = makeFullBox('infe', 2, 0, new Uint8Array([
        0x00, 0x01,
        0x00, 0x00,
        0x45, 0x78, 0x69, 0x66,
        0x00
    ]));
    const iinf = makeFullBox('iinf', 0, 0, concatBytes(new Uint8Array([0x00, 0x01]), infe));

    const len = exifPayload.byteLength;
    const ilocPayload = new Uint8Array([
        0x44, 0x00,
        0x00, 0x01,
        0x00, 0x01,
        0x00, 0x01,
        0x00, 0x00,
        0x00, 0x01,
        0x00, 0x00, 0x00, 0x00,
        (len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff
    ]);
    const iloc = makeFullBox('iloc', 1, 0, ilocPayload);
    const idat = makeBox('idat', exifPayload);

    const meta = makeFullBox('meta', 0, 0, concatBytes(iinf, iloc, idat));
    const full = concatBytes(ftyp, meta);
    return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength);
}

describe('HEIC Exif metadata reader', () => {
    it('extracts camera, lens, exposure and capture time from a HEIF Exif item', () => {
        const buf = makeHeicWithExif(makeTiffPayload());
        const info = extractHeicExifInfo(buf);
        expect(info).not.toBeNull();
        expect(info!.make).toBe('Apple');
        expect(info!.model).toBe('iPhone 16 Pro');
        expect(info!.lensModel).toBe('iPhone 16 Pro');
        expect(info!.iso).toBe(100);
        expect(info!.focalLength35).toBe(26);
        expect(info!.focalLength).toBeCloseTo(6.77, 3);
        expect(info!.fNumber).toBeCloseTo(1.78, 3);
        expect(info!.exposureTime).toBeCloseTo(1 / 120, 5);
        expect(info!.dateTimeOriginal).toBe('2025:03:14 09:26:53');
    });

    it('returns null safely for empty or unrelated buffers', () => {
        expect(extractHeicExifInfo(new ArrayBuffer(0))).toBeNull();
        expect(extractHeicExifInfo(new Uint8Array(64).buffer)).toBeNull();
        expect(extractHeicExifInfo(makeHeicWithExif(new Uint8Array([1, 2, 3, 4])))).toBeNull();
    });
});
