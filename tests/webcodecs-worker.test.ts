import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    type Canvas2DContextLike,
    type ParsedHeicWebCodecs,
    WebCodecsHeicDecoder
} from '../src/decode/webcodecs-heic';

function makeMockCtx(): Canvas2DContextLike {
    return {
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'medium',
        save() {},
        restore() {},
        translate() {},
        rotate() {},
        scale() {},
        drawImage() {},
        getImageData() { return null; }
    };
}

function makeParsed(overrides: Partial<ParsedHeicWebCodecs> = {}): ParsedHeicWebCodecs {
    return {
        codec: 'hvc1.1.6.L120.90',
        hvcc: new Uint8Array([1, 1, 0x60]),
        lumaBits: 8,
        rawWidth: 512,
        rawHeight: 512,
        displayWidth: 512,
        displayHeight: 512,
        tileWidth: 512,
        tileHeight: 512,
        cols: 1,
        rows: 1,
        isGrid: false,
        idatOffset: 0,
        idatLength: 0,
        tiles: [{ itemId: 1, constructionMethod: 0, extents: [{ offset: 0, length: 4 }] }],
        thumbnail: null,
        rotationCCW: 0,
        mirrorAxis: null,
        colorSpace: 'srgb',
        hdrTransfer: 'none',
        ...overrides
    };
}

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

    it('skips WebGL2 copyTo path for 10-bit SDR HEIC images', async () => {
        let onOutput: ((frame: unknown) => void) | null = null;
        class FakeVideoDecoder {
            state = 'configured';
            decodeQueueSize = 0;
            ondequeue = null;
            static isConfigSupported = async () => ({ supported: true });
            constructor(init: { output: (frame: unknown) => void }) { onOutput = init.output; }
            configure() {}
            decode() {
                onOutput?.({
                    timestamp: 0,
                    codedWidth: 512,
                    codedHeight: 512,
                    format: 'P010',
                    close() {}
                });
            }
            flush() { return Promise.resolve(); }
            close() { this.state = 'closed'; }
        }
        class FakeEncodedVideoChunk {
            constructor(_init: unknown) {}
        }
        (globalThis as Record<string, unknown>).VideoDecoder = FakeVideoDecoder;
        (globalThis as Record<string, unknown>).EncodedVideoChunk = FakeEncodedVideoChunk;

        const decoder = new WebCodecsHeicDecoder(1);
        const createTargetSpy = vi.spyOn(
            (decoder as unknown as { glCompositor: { createTarget: () => unknown } }).glCompositor,
            'createTarget'
        );

        const ok = await decoder.decodeToCanvas(
            new ArrayBuffer(16),
            makeParsed({ lumaBits: 10, hdrTransfer: 'none' }),
            makeMockCtx(),
            512,
            512,
            () => false
        );
        expect(ok).toBe(true);
        expect(createTargetSpy).not.toHaveBeenCalled();
    });

    it('does not globally poison copyTo after a single transient failure', async () => {
        let attempts = 0;
        let onOutput: ((frame: unknown) => void) | null = null;
        class FakeVideoDecoder {
            state = 'configured';
            decodeQueueSize = 0;
            ondequeue = null;
            static isConfigSupported = async () => ({ supported: true });
            constructor(init: { output: (frame: unknown) => void }) { onOutput = init.output; }
            configure() {}
            decode() {
                attempts++;
                onOutput?.({
                    timestamp: 0,
                    codedWidth: 512,
                    codedHeight: 512,
                    format: 'NV12',
                    allocationSize() { return 512 * 512 * 4; },
                    copyTo() {
                        if (attempts === 1) return Promise.reject(new Error('transient'));
                        return Promise.resolve([{ offset: 0, stride: 512 * 4 }]);
                    },
                    close() {}
                });
            }
            flush() { return Promise.resolve(); }
            close() { this.state = 'closed'; }
        }
        class FakeEncodedVideoChunk {
            constructor(_init: unknown) {}
        }
        (globalThis as Record<string, unknown>).VideoDecoder = FakeVideoDecoder;
        (globalThis as Record<string, unknown>).EncodedVideoChunk = FakeEncodedVideoChunk;

        const decoder = new WebCodecsHeicDecoder(1);
        const comp = (decoder as unknown as {
            glCompositor: {
                createTarget: () => object;
                destroyTarget: () => void;
                drawRgbaTile: () => boolean;
                hasError: () => boolean;
                presentToCanvas2D: () => boolean;
            };
        }).glCompositor;
        const createTargetSpy = vi.spyOn(comp, 'createTarget').mockReturnValue({});
        vi.spyOn(comp, 'destroyTarget').mockImplementation(() => {});
        vi.spyOn(comp, 'drawRgbaTile').mockReturnValue(true);
        vi.spyOn(comp, 'hasError').mockReturnValue(false);
        vi.spyOn(comp, 'presentToCanvas2D').mockReturnValue(true);

        const parsed = makeParsed();
        const firstOk = await decoder.decodeToCanvas(new ArrayBuffer(16), parsed, makeMockCtx(), 512, 512, () => false);
        expect(firstOk).toBe(true);
        expect(createTargetSpy).toHaveBeenCalledTimes(1);

        // Second call must still attempt WebGL2 rather than being globally poisoned.
        const secondOk = await decoder.decodeToCanvas(new ArrayBuffer(16), parsed, makeMockCtx(), 512, 512, () => false);
        expect(secondOk).toBe(true);
        expect(createTargetSpy).toHaveBeenCalledTimes(2);
    });

    it('closes pendingThumbFrame in finally when thumbnail flush rejects', async () => {
        let onOutput: ((frame: unknown) => void) | null = null;
        const closeSpy = vi.fn();
        class FakeVideoDecoder {
            state = 'configured';
            decodeQueueSize = 0;
            ondequeue = null;
            static isConfigSupported = async () => ({ supported: true });
            constructor(init: { output: (frame: unknown) => void }) { onOutput = init.output; }
            configure() {}
            decode() {
                onOutput?.({
                    timestamp: 0,
                    codedWidth: 160,
                    codedHeight: 120,
                    close: closeSpy
                });
            }
            flush() { return Promise.reject(new Error('thmb flush timeout')); }
            close() { this.state = 'closed'; }
        }
        class FakeEncodedVideoChunk {
            constructor(_init: unknown) {}
        }
        (globalThis as Record<string, unknown>).VideoDecoder = FakeVideoDecoder;
        (globalThis as Record<string, unknown>).EncodedVideoChunk = FakeEncodedVideoChunk;

        const decoder = new WebCodecsHeicDecoder(1);
        const parsed = makeParsed({
            thumbnail: {
                codec: 'hvc1.1.6.L120.90',
                hvcc: new Uint8Array([1, 1, 0x60]),
                rawWidth: 160,
                rawHeight: 120,
                displayWidth: 160,
                displayHeight: 120,
                loc: { itemId: 2, constructionMethod: 0, extents: [{ offset: 0, length: 4 }] },
                rotationCCW: 0,
                mirrorAxis: null
            }
        });

        const ok = await decoder.decodeThumbnailToCanvas(new ArrayBuffer(16), parsed, makeMockCtx(), 160, 120, () => false);
        expect(ok).toBe(false);
        expect(closeSpy).toHaveBeenCalledTimes(1);
    });
});
