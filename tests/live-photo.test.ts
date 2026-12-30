import { describe, expect, it } from 'vitest';
import { extractEmbeddedMotionPhotoMp4 } from '../src/features/live-photo';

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

function makeFakeMp4(brand = 'mp42', bodySize = 4096): Uint8Array {
    const ftyp = new Uint8Array(24);
    const view = new DataView(ftyp.buffer);
    view.setUint32(0, 24, false);
    // 'ftyp'
    ftyp[4] = 0x66; ftyp[5] = 0x74; ftyp[6] = 0x79; ftyp[7] = 0x70;
    // major brand
    for (let i = 0; i < 4; i++) ftyp[8 + i] = brand.charCodeAt(i);
    // minor version = 0
    view.setUint32(12, 0, false);
    // compatible brands: 'mp42', 'isom'
    const compat = 'mp42isom';
    for (let i = 0; i < 8; i++) ftyp[16 + i] = compat.charCodeAt(i);

    const body = new Uint8Array(bodySize);
    body.fill(0xab);
    return concatBytes(ftyp, body);
}

function makeFakeJpeg(extra?: Uint8Array): Uint8Array {
    const soi = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const headerPad = new Uint8Array(64);
    const eoi = new Uint8Array([0xff, 0xd9]);
    return extra ? concatBytes(soi, extra, headerPad, eoi) : concatBytes(soi, headerPad, eoi);
}

describe('extractEmbeddedMotionPhotoMp4', () => {
    it('extracts embedded MP4 trailer from synthetic JPEG + ftypmp42 trailer', () => {
        const mp4 = makeFakeMp4('mp42', 4200);
        const jpeg = makeFakeJpeg();
        const combined = concatBytes(jpeg, mp4);

        const extracted = extractEmbeddedMotionPhotoMp4(combined);
        expect(extracted).not.toBeNull();
        expect(extracted!.byteLength).toBe(mp4.byteLength);
        expect(extracted!).toEqual(mp4);
    });

    it('extracts embedded MP4 using Google Pixel MicroVideoOffset XMP metadata', () => {
        const mp4 = makeFakeMp4('isom', 4096);
        const xmp = new TextEncoder().encode(
            `<x:xmpmeta><rdf:RDF><rdf:Description GCamera:MicroVideoOffset="${mp4.byteLength}"/></rdf:RDF></x:xmpmeta>`
        );
        const combined = concatBytes(makeFakeJpeg(xmp), mp4);

        const extracted = extractEmbeddedMotionPhotoMp4(combined);
        expect(extracted).not.toBeNull();
        expect(extracted!.byteLength).toBe(mp4.byteLength);
        expect(extracted!).toEqual(mp4);
    });

    it('extracts embedded MP4 using Android MotionPhoto Container Item:Length XMP metadata', () => {
        const mp4 = makeFakeMp4('avc1', 4096);
        const xmp = new TextEncoder().encode(
            `<x:xmpmeta><Container:Directory><Container:Item Item:Semantic="MotionPhoto" Item:Mime="video/mp4" Item:Length="${mp4.byteLength}"/></Container:Directory></x:xmpmeta>`
        );
        const combined = concatBytes(makeFakeJpeg(xmp), mp4);

        const extracted = extractEmbeddedMotionPhotoMp4(combined);
        expect(extracted).not.toBeNull();
        expect(extracted!).toEqual(mp4);
    });

    it('extracts embedded MP4 following Samsung MotionPhoto_Data marker', () => {
        const mp4 = makeFakeMp4('mp41', 4096);
        const marker = new TextEncoder().encode('MotionPhoto_Data');
        const combined = concatBytes(makeFakeJpeg(), marker, mp4);

        const extracted = extractEmbeddedMotionPhotoMp4(combined);
        expect(extracted).not.toBeNull();
        expect(extracted!).toEqual(mp4);
    });

    it('returns null for normal JPEG without MP4 trailer', () => {
        const normalJpeg = concatBytes(makeFakeJpeg(), new Uint8Array(8192));
        expect(extractEmbeddedMotionPhotoMp4(normalJpeg)).toBeNull();
    });

    it('returns null when trailing MP4 is smaller than 4096 bytes', () => {
        const tinyMp4 = makeFakeMp4('mp42', 1024);
        const combined = concatBytes(makeFakeJpeg(), tinyMp4);
        expect(extractEmbeddedMotionPhotoMp4(combined)).toBeNull();
    });

    it('returns null for standard HEIC file without appended MP4', () => {
        const ftyp = new Uint8Array(24);
        new DataView(ftyp.buffer).setUint32(0, 24, false);
        const tag = 'ftypheic\0\0\0\0mif1heic';
        for (let i = 0; i < tag.length; i++) ftyp[4 + i] = tag.charCodeAt(i);

        const mdatSize = 8192;
        const mdat = new Uint8Array(mdatSize);
        new DataView(mdat.buffer).setUint32(0, mdatSize, false);
        mdat[4] = 0x6d; mdat[5] = 0x64; mdat[6] = 0x61; mdat[7] = 0x74; // 'mdat'

        const heic = concatBytes(ftyp, mdat);
        expect(extractEmbeddedMotionPhotoMp4(heic)).toBeNull();
    });

    it('extracts Samsung MotionPhoto_Data MP4 embedded inside/after a HEIC container', () => {
        const ftyp = new Uint8Array(24);
        new DataView(ftyp.buffer).setUint32(0, 24, false);
        const tag = 'ftypheic\0\0\0\0mif1heic';
        for (let i = 0; i < tag.length; i++) ftyp[4 + i] = tag.charCodeAt(i);

        const mp4 = makeFakeMp4('mp42', 4096);
        const marker = new TextEncoder().encode('MotionPhoto_Data');
        const payload = concatBytes(marker, mp4);
        const mdatSize = 8 + payload.byteLength;
        const mdat = new Uint8Array(mdatSize);
        new DataView(mdat.buffer).setUint32(0, mdatSize, false);
        mdat[4] = 0x6d; mdat[5] = 0x64; mdat[6] = 0x61; mdat[7] = 0x74;
        mdat.set(payload, 8);

        const heic = concatBytes(ftyp, mdat);
        const extracted = extractEmbeddedMotionPhotoMp4(heic);
        expect(extracted).not.toBeNull();
        expect(extracted!).toEqual(mp4);
    });
});
