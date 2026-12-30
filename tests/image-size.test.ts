import { describe, expect, it } from 'vitest';
import { parseImageDimensions } from '../src/decode/image-size';

describe('parseImageDimensions', () => {
    it('parses PNG IHDR dimensions', () => {
        const b = new Uint8Array(24);
        b.set([0x89, 0x50, 0x4e, 0x47], 0);
        b.set([0, 0, 0x12, 0x34], 16);
        b.set([0, 0, 0x08, 0x00], 20);
        expect(parseImageDimensions(b)).toEqual({ width: 0x1234, height: 0x800 });
    });

    it('parses JPEG SOF0 dimensions past APP0 segments', () => {
        const b = new Uint8Array(64);
        b.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00], 0);
        b.set([0xff, 0xc0, 0x00, 0x11, 0x08, 0x0c, 0x00, 0x10, 0x80], 8);
        expect(parseImageDimensions(b)).toEqual({ width: 0x1080, height: 0x0c00 });
    });

    it('parses WebP VP8X and VP8L dimensions', () => {
        const vp8x = new Uint8Array(30);
        vp8x.set([0x52, 0x49, 0x46, 0x46], 0);
        vp8x.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 8);
        vp8x.set([0x3f, 0x04, 0x00], 24);
        vp8x.set([0xff, 0x02, 0x00], 27);
        expect(parseImageDimensions(vp8x)).toEqual({ width: 1088, height: 768 });

        const vp8l = new Uint8Array(30);
        vp8l.set([0x52, 0x49, 0x46, 0x46], 0);
        vp8l.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c], 8);
        vp8l[20] = 0x2f;
        const bits = (111) | (222 << 14);
        vp8l[21] = bits & 0xff;
        vp8l[22] = (bits >> 8) & 0xff;
        vp8l[23] = (bits >> 16) & 0xff;
        vp8l[24] = (bits >> 24) & 0xff;
        expect(parseImageDimensions(vp8l)).toEqual({ width: 112, height: 223 });
    });

    it('returns null for unknown or short headers', () => {
        expect(parseImageDimensions(new Uint8Array(10))).toBeNull();
        expect(parseImageDimensions(new Uint8Array(64))).toBeNull();
    });
});
