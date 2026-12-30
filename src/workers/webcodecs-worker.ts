// Lightweight WebCodecs HEIC hardware-decoding worker (zero WASM).
// Runs ISOBMFF parsing, pooled multi-VideoDecoder tile sharding, and OffscreenCanvas compositing
// completely off the main UI thread, transferring a single final ImageBitmap back for atomic display.

import {
    Canvas2DContextLike,
    WebCodecsHeicDecoder,
    parseHeicForWebCodecs
} from '../decode/webcodecs-heic';

interface DecodeRequest {
    type: 'decode';
    id: number;
    buffer: ArrayBuffer;
    maxDimension: number;
}

interface CancelRequest {
    type: 'cancel';
    id: number;
}

interface DisposeRequest {
    type: 'dispose';
}

type WorkerRequest = DecodeRequest | CancelRequest | DisposeRequest;

interface WorkerScopeLike {
    onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
    postMessage(message: unknown, transfer?: Transferable[]): void;
}

const ctxSelf: WorkerScopeLike = self;
const decoder = new WebCodecsHeicDecoder(4);
const cancelledIds = new Set<number>();

function computeTargetSize(
    srcW: number,
    srcH: number,
    maxDimension: number
): { targetW: number; targetH: number; downscaled: boolean } {
    if (maxDimension > 0 && Math.max(srcW, srcH) > maxDimension) {
        const ratio = maxDimension / Math.max(srcW, srcH);
        const targetW = Math.max(1, Math.round(srcW * ratio));
        const targetH = Math.max(1, Math.round(srcH * ratio));
        return { targetW, targetH, downscaled: targetW !== srcW || targetH !== srcH };
    }
    return { targetW: srcW, targetH: srcH, downscaled: false };
}

ctxSelf.onmessage = (event: MessageEvent<WorkerRequest>) => {
    void handleWorkerMessage(event);
};

async function handleWorkerMessage(event: MessageEvent<WorkerRequest>) {
    const req = event.data;
    if (!req) return;

    if (req.type === 'cancel') {
        if (cancelledIds.size >= 256) {
            const oldest = cancelledIds.values().next();
            if (!oldest.done) cancelledIds.delete(oldest.value);
        }
        cancelledIds.add(req.id);
        return;
    }

    if (req.type === 'dispose') {
        decoder.dispose();
        cancelledIds.clear();
        return;
    }

    if (req.type !== 'decode') return;

    const { id, buffer, maxDimension } = req;

    try {
        if (!decoder.isAvailable() || typeof OffscreenCanvas === 'undefined') {
            ctxSelf.postMessage({ id, ok: false, workerUnsupported: true });
            return;
        }

        if (cancelledIds.has(id)) {
            cancelledIds.delete(id);
            ctxSelf.postMessage({ id, ok: false, cancelled: true });
            return;
        }

        const parsed = parseHeicForWebCodecs(buffer);
        if (!parsed) {
            ctxSelf.postMessage({ id, ok: false, unsupported: true });
            return;
        }

        if (!(await decoder.isConfigSupported(parsed))) {
            ctxSelf.postMessage({ id, ok: false, unsupported: true });
            return;
        }

        if (cancelledIds.has(id)) {
            cancelledIds.delete(id);
            ctxSelf.postMessage({ id, ok: false, cancelled: true });
            return;
        }

        const { targetW, targetH, downscaled } = computeTargetSize(
            parsed.displayWidth,
            parsed.displayHeight,
            maxDimension
        );

        let fallbackCanvas: OffscreenCanvas | null = null;
        const getFallbackCtx = (): Canvas2DContextLike | null => {
            if (!fallbackCanvas) fallbackCanvas = new OffscreenCanvas(targetW, targetH);
            let ctx: Canvas2DContextLike | null = null;
            if (parsed.colorSpace === 'display-p3') {
                try {
                    ctx = (fallbackCanvas as unknown as {
                        getContext(id: '2d', opts?: { colorSpace?: string }): Canvas2DContextLike | null;
                    }).getContext('2d', { colorSpace: 'display-p3' });
                } catch {
                    ctx = null;
                }
            }
            if (!ctx) {
                ctx = fallbackCanvas.getContext('2d');
            }
            return ctx;
        };

        const result = await decoder.decodeToImageBitmap(
            buffer,
            parsed,
            targetW,
            targetH,
            getFallbackCtx,
            () => cancelledIds.has(id)
        );

        if (cancelledIds.has(id)) {
            if (result && result !== 'fallback') {
                try { result.close(); } catch { /* ignore */ }
            }
            cancelledIds.delete(id);
            ctxSelf.postMessage({ id, ok: false, cancelled: true });
            return;
        }

        if (!result) {
            ctxSelf.postMessage({ id, ok: false, unsupported: true });
            return;
        }

        const bitmap = result === 'fallback'
            ? fallbackCanvas!.transferToImageBitmap()
            : result;
        ctxSelf.postMessage(
            { id, ok: true, bitmap, width: targetW, height: targetH, downscaled, colorSpace: parsed.colorSpace },
            [bitmap]
        );
    } catch (err) {
        cancelledIds.delete(id);
        ctxSelf.postMessage({
            id,
            ok: false,
            error: err instanceof Error ? err.message : String(err)
        });
    }
};
