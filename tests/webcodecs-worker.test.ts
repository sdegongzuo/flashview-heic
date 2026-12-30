import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebCodecsHeicDecoder } from '../src/decode/webcodecs-heic';

describe('WebCodecsHeicDecoder in Worker-like environment (no window)', () => {
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origVideoDecoder = (globalThis as Record<string, unknown>).VideoDecoder;
    const origEncodedVideoChunk = (globalThis as Record<string, unknown>).EncodedVideoChunk;

    afterEach(() => {
        if (origWindow === undefined) {
            delete (globalThis as Record<string, unknown>).window;
        } else {
            (globalThis as Record<string, unknown>).window = origWindow;
        }
        if (origVideoDecoder === undefined) {
            delete (globalThis as Record<string, unknown>).VideoDecoder;
        } else {
            (globalThis as Record<string, unknown>).VideoDecoder = origVideoDecoder;
        }
        if (origEncodedVideoChunk === undefined) {
            delete (globalThis as Record<string, unknown>).EncodedVideoChunk;
        } else {
            (globalThis as Record<string, unknown>).EncodedVideoChunk = origEncodedVideoChunk;
        }
        vi.useRealTimers();
    });

    it('detects WebCodecs constructors from globalThis when window is undefined', () => {
        delete (globalThis as Record<string, unknown>).window;
        (globalThis as Record<string, unknown>).VideoDecoder = class {};
        (globalThis as Record<string, unknown>).EncodedVideoChunk = class {};

        const decoder = new WebCodecsHeicDecoder(2);
        expect(decoder.isAvailable()).toBe(true);
    });

    it('returns false without throwing when WebCodecs constructors are missing and window is undefined', () => {
        delete (globalThis as Record<string, unknown>).window;
        delete (globalThis as Record<string, unknown>).VideoDecoder;
        delete (globalThis as Record<string, unknown>).EncodedVideoChunk;

        const decoder = new WebCodecsHeicDecoder(2);
        expect(decoder.isAvailable()).toBe(false);
    });
});
