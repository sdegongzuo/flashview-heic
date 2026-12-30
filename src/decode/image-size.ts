/**
 * Minimal pure-JS image header dimension reader (PNG / JPEG / WebP / GIF / BMP).
 * Used so thumbnails can go straight to createImageBitmap({ resizeWidth, resizeHeight })
 * instead of decoding a full-resolution HTMLImageElement first.
 */
export interface ImageDimensions {
    width: number;
    height: number;
}

function valid(w: number, h: number): ImageDimensions | null {
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0 || w > 65535 || h > 65535) return null;
    return { width: w, height: h };
}

export function parseImageDimensions(b: Uint8Array): ImageDimensions | null {
    const len = b.length;
    if (len < 24) return null;
    const u16be = (o: number) => ((b[o] << 8) | b[o + 1]) >>> 0;
    const u16le = (o: number) => (b[o] | (b[o + 1] << 8)) >>> 0;
    const u32be = (o: number) => (((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
    const u32le = (o: number) => ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0);
    const i32le = (o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24));

    // PNG
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
        return valid(u32be(16), u32be(20));
    }
    // GIF
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
        return valid(u16le(6), u16le(8));
    }
    // JPEG
    if (b[0] === 0xff && b[1] === 0xd8) {
        let pos = 2;
        while (pos + 9 < len) {
            if (b[pos] !== 0xff) { pos++; continue; }
            while (pos < len && b[pos] === 0xff) pos++;
            if (pos >= len) break;
            const marker = b[pos++];
            if (marker === 0xda || marker === 0xd9) break;
            if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
            if (pos + 2 > len) break;
            const segLen = u16be(pos);
            if (segLen < 2) break;
            const isSof = (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc);
            if (isSof && pos + 7 < len) {
                return valid(u16be(pos + 5), u16be(pos + 3));
            }
            pos += segLen;
        }
        return null;
    }
    // BMP
    if (b[0] === 0x42 && b[1] === 0x4d && len >= 26) {
        return valid(i32le(18), Math.abs(i32le(22)));
    }
    // WebP
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
        const fourcc = String.fromCharCode(b[12], b[13], b[14], b[15]);
        if (fourcc === 'VP8X' && len >= 30) {
            const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
            const h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
            return valid(w, h);
        }
        if (fourcc === 'VP8 ' && len >= 30) {
            return valid(u16le(26) & 0x3fff, u16le(28) & 0x3fff);
        }
        if (fourcc === 'VP8L' && len >= 25 && b[20] === 0x2f) {
            const bits = u32le(21);
            return valid((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
        }
    }
    return null;
}
