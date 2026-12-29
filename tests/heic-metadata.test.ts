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

class EndianWriter {
    private arr: number[] = [];
    constructor(private little: boolean) {}
    get length() { return this.arr.length; }
    u8(v: number) { this.arr.push(v & 0xff); }
    u16(v: number) {
        if (this.little) {
            this.arr.push(v & 0xff, (v >>> 8) & 0xff);
        } else {
            this.arr.push((v >>> 8) & 0xff, v & 0xff);
        }
    }
    u32(v: number) {
        if (this.little) {
            this.arr.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
        } else {
            this.arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
        }
    }
    bytes(): Uint8Array { return new Uint8Array(this.arr); }
}

function makeGpsTiffPayload(opts: {
    little: boolean;
    latRef: 'N' | 'S';
    lat: [[number, number], [number, number], [number, number]];
    lonRef: 'E' | 'W';
    lon: [[number, number], [number, number], [number, number]];
    altRef: 0 | 1;
    alt: [number, number];
}): Uint8Array {
    const w = new EndianWriter(opts.little);
    // TIFF header
    if (opts.little) {
        w.u8(0x49); w.u8(0x49);
    } else {
        w.u8(0x4d); w.u8(0x4d);
    }
    w.u16(42);
    w.u32(8);

    // IFD0 at offset 8: 1 entry (GPSInfoIFDPointer -> 26)
    const gpsIfdOffset = 8 + 2 + 12 + 4;
    w.u16(1);
    w.u16(0x8825); w.u16(4); w.u32(1); w.u32(gpsIfdOffset);
    w.u32(0);

    // GPS IFD at 26: 6 entries -> values area starts at 26 + 2 + 72 + 4 = 104
    const valuesOffset = gpsIfdOffset + 2 + 6 * 12 + 4;
    const latOffset = valuesOffset;
    const lonOffset = latOffset + 24;
    const altOffset = lonOffset + 24;

    w.u16(6);
    // 0x0001 GPSLatitudeRef (ASCII, 2 bytes inline)
    w.u16(0x0001); w.u16(2); w.u32(2); w.u8(opts.latRef.charCodeAt(0)); w.u8(0); w.u8(0); w.u8(0);
    // 0x0002 GPSLatitude (3 RATIONALs)
    w.u16(0x0002); w.u16(5); w.u32(3); w.u32(latOffset);
    // 0x0003 GPSLongitudeRef (ASCII, 2 bytes inline)
    w.u16(0x0003); w.u16(2); w.u32(2); w.u8(opts.lonRef.charCodeAt(0)); w.u8(0); w.u8(0); w.u8(0);
    // 0x0004 GPSLongitude (3 RATIONALs)
    w.u16(0x0004); w.u16(5); w.u32(3); w.u32(lonOffset);
    // 0x0005 GPSAltitudeRef (1 BYTE inline)
    w.u16(0x0005); w.u16(1); w.u32(1); w.u8(opts.altRef); w.u8(0); w.u8(0); w.u8(0);
    // 0x0006 GPSAltitude (1 RATIONAL)
    w.u16(0x0006); w.u16(5); w.u32(1); w.u32(altOffset);
    w.u32(0);

    for (const [n, d] of opts.lat) { w.u32(n); w.u32(d); }
    for (const [n, d] of opts.lon) { w.u32(n); w.u32(d); }
    w.u32(opts.alt[0]); w.u32(opts.alt[1]);

    return w.bytes();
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

    it('extracts GPS coordinates and altitude from little-endian N/E Exif GPS IFD', () => {
        const buf = makeHeicWithExif(makeGpsTiffPayload({
            little: true,
            latRef: 'N',
            lat: [[31, 1], [13, 1], [4944, 100]], // 31.2304° N
            lonRef: 'E',
            lon: [[121, 1], [28, 1], [2532, 100]], // 121.4737° E
            altRef: 0,
            alt: [125, 10], // 12.5 m
        }));
        const info = extractHeicExifInfo(buf);
        expect(info).not.toBeNull();
        expect(info!.gpsLatitude).toBeCloseTo(31.2304, 4);
        expect(info!.gpsLongitude).toBeCloseTo(121.4737, 4);
        expect(info!.gpsAltitude).toBeCloseTo(12.5, 3);
    });

    it('extracts negative GPS coordinates and below-sea-level altitude from big-endian S/W Exif GPS IFD', () => {
        const buf = makeHeicWithExif(makeGpsTiffPayload({
            little: false,
            latRef: 'S',
            lat: [[33, 1], [52, 1], [768, 100]], // -33.8688° S
            lonRef: 'W',
            lon: [[70, 1], [40, 1], [100, 10]], // -70.66944° W
            altRef: 1,
            alt: [86, 1], // -86 m
        }));
        const info = extractHeicExifInfo(buf);
        expect(info).not.toBeNull();
        expect(info!.gpsLatitude).toBeCloseTo(-33.8688, 4);
        expect(info!.gpsLongitude).toBeCloseTo(-70.6694, 4);
        expect(info!.gpsAltitude).toBeCloseTo(-86, 3);
    });

    it('ignores out-of-bounds and zero-denominator GPS values', () => {
        const badBuf = makeHeicWithExif(makeGpsTiffPayload({
            little: true,
            latRef: 'N',
            lat: [[95, 1], [0, 1], [0, 1]], // > 90 invalid
            lonRef: 'E',
            lon: [[121, 1], [0, 0], [0, 1]], // zero denominator
            altRef: 0,
            alt: [10, 0], // zero denominator
        }));
        expect(extractHeicExifInfo(badBuf)).toBeNull();
    });

    it('returns null safely for empty or unrelated buffers', () => {
        expect(extractHeicExifInfo(new ArrayBuffer(0))).toBeNull();
        expect(extractHeicExifInfo(new Uint8Array(64).buffer)).toBeNull();
        expect(extractHeicExifInfo(makeHeicWithExif(new Uint8Array([1, 2, 3, 4])))).toBeNull();
    });
});
