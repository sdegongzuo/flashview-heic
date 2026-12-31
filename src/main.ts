import { Editor, FileView, MarkdownFileInfo, MarkdownView, Menu, Notice, Platform, Plugin, TAbstractFile, TFile, WorkspaceLeaf } from 'obsidian';
import {
    ExifJpegPreview,
    HeicColorSpace,
    HeicHdrTransfer,
    WebCodecsHeicDecoder,
    extractExifJpegThumbnail,
    extractHeicExifInfo,
    parseHeicForWebCodecs
} from './decode/webcodecs-heic';
import { CachedUrlEntry, DecodedEntryCache, estimateCachedEntryBytes } from './decode/decoded-cache';
import { loadLibheifWasmBytes } from './decode/wasm-loader';
import { parseImageDimensions } from './decode/image-size';
import { getMessages } from './i18n';
import {
    ImageLightbox,
    LightboxDecodeEngine,
    LightboxHost,
    LightboxImageInfo,
    LightboxItem,
    backgroundColorFor,
    setInvert
} from './lightbox';
import {
    collectFolderGallery,
    collectVaultGallery,
    GalleryScope,
    renameVaultImage,
    trashVaultImage
} from './features/vault-actions';
import { autoInvertCacheKey, isDarkTheme, isMostlyLightSource } from './features/auto-invert';
import { BatchProcessModal, BatchScope } from './features/batch-process';
import { EmbedOccurrence, clampEmbedWidth, findEmbedOccurrenceAtCursor, findEmbedOccurrences, findImageSyntaxAtCursor, readEmbedWidthAt, updateEmbedWidthInEditor } from './features/embed-width';
import {
    EmbedScanScheduler,
    collectMutationScanTargets,
    isHeicEmbedSrc
} from './features/embed-observer';
import {
    ImageLibraryHost,
    ImageLibraryPreset,
    ImageLibraryView,
    VIEW_TYPE_IMAGE_LIBRARY
} from './features/image-library';
import { ImagePasteHandler } from './features/image-paste';
import { computeThumbDrawPlan, type GridFitMode } from './features/gallery-grid-logic';
import { confirmDialog, promptText } from './features/modals';
import { arrayBufferToBase64 } from './features/note-image-utils';
import { importNoteImages } from './features/note-images';
import {
    BackgroundMode,
    DEFAULT_SETTINGS,
    FlashViewSettingTab,
    FlashViewSettings
} from './settings';

/* ========================================================================== *
 *  Constants                                                                 *
 * ========================================================================== */

// Max longest-edge pixels for inline note/card embeds. Higher resolution is
// loaded on demand only when the user actually zooms in inside the lightbox.
const INLINE_MAX_DIMENSION = 1600;
const LIGHTBOX_ZOOM_MAX_DIMENSION = 4096;

const STANDARD_IMAGE_EXTENSIONS = new Set([
    'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'avif', 'ico', 'jfif', 'tif', 'tiff'
]);

const LIGHTBOX_IGNORED_CONTAINER_SELECTOR = [
    '.heic-lightbox',
    '.modal-container',
    '.menu',
    '.suggestion-container',
    '.status-bar',
    '.titlebar',
    '.workspace-ribbon',
    '.view-header',
    '.workspace-tab-header-container',
    '.nav-files-container',
    '.setting-item',
    '.metadata-container'
].join(', ');

const LIGHTBOX_CONTENT_CONTAINER_SELECTOR = [
    '.markdown-preview-view',
    '.markdown-source-view',
    '.cm-content',
    '.canvas-wrapper',
    '.view-content',
    '.internal-embed'
].join(', ');

function setBackground(el: HTMLElement, mode: BackgroundMode, custom: string) {
    const color = backgroundColorFor(mode, custom);
    el.addClass('heic-bg');
    el.setCssProps({ '--heic-bg': color });
}

function stylePlaceholder(el: HTMLElement, isError = false, embedSize?: { width?: number; height?: number }) {
    el.addClass('heic-placeholder-box');
    el.toggleClass('heic-placeholder-error', isError);
    el.setCssProps({
        '--heic-min-h': embedSize?.height ? `${embedSize.height}px` : '200px',
        '--heic-w': embedSize?.width ? `${embedSize.width}px` : '100%'
    });
}

function readEmbedSize(embed: HTMLElement): { width?: number; height?: number } {
    const widthAttr = Number(embed.getAttribute('width'));
    const heightAttr = Number(embed.getAttribute('height'));
    if (widthAttr > 0 || heightAttr > 0) {
        return {
            width: widthAttr > 0 ? widthAttr : undefined,
            height: heightAttr > 0 ? heightAttr : undefined
        };
    }

    for (const attr of ['alt', 'src']) {
        const value = embed.getAttribute(attr);
        if (!value) continue;
        const match = /(?:\||>\s*)(\d+)(?:\s*[x×]\s*(\d+))?\s*$/.exec(value);
        if (match) {
            return {
                width: Number(match[1]),
                height: match[2] ? Number(match[2]) : undefined
            };
        }
    }

    return {};
}

function get2DContext(
    canvas: HTMLCanvasElement,
    colorSpace?: HeicColorSpace
): CanvasRenderingContext2D | null {
    if (colorSpace === 'display-p3') {
        try {
            const p3 = (canvas as unknown as {
                getContext(id: '2d', opts?: { colorSpace?: string }): CanvasRenderingContext2D | null;
            }).getContext('2d', { colorSpace: 'display-p3' });
            if (p3) return p3;
        } catch {
            // Fall back to default sRGB 2D context.
        }
    }
    return canvas.getContext('2d');
}

function computeTargetSize(srcW: number, srcH: number, maxDimension: number): { targetW: number; targetH: number; downscaled: boolean } {
    if (maxDimension > 0 && Math.max(srcW, srcH) > maxDimension) {
        const ratio = maxDimension / Math.max(srcW, srcH);
        const targetW = Math.max(1, Math.round(srcW * ratio));
        const targetH = Math.max(1, Math.round(srcH * ratio));
        return { targetW, targetH, downscaled: targetW !== srcW || targetH !== srcH };
    }
    return { targetW: srcW, targetH: srcH, downscaled: false };
}

function resetCanvasSize(canvas: HTMLCanvasElement | null): void {
    if (!canvas) return;
    try {
        canvas.width = 0;
        canvas.height = 0;
    } catch {
        // Ignore reset errors on detached canvases.
    }
}

function scheduleIdle(fn: () => void, timeout = 300) {
    const ric = (window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }).requestIdleCallback;
    if (typeof ric === 'function') {
        ric(fn, { timeout });
    } else {
        window.setTimeout(fn, 50);
    }
}

async function canvasToBlob(canvas: HTMLCanvasElement, hasAlpha: boolean): Promise<Blob> {
    const primaryMime = hasAlpha ? 'image/webp' : 'image/jpeg';
    const primaryQuality = hasAlpha ? 0.88 : 0.89;
    const primary = await new Promise<Blob | null>(resolve => {
        canvas.toBlob(blob => resolve(blob), primaryMime, primaryQuality);
    });
    if (primary && primary.size > 0) return primary;

    const png = await new Promise<Blob | null>(resolve => {
        canvas.toBlob(blob => resolve(blob), 'image/png');
    });
    if (!png) throw new Error('canvas encoding failed');
    return png;
}

function viewportPriorityFor(el: HTMLElement | null): number {
    if (!el || !el.isConnected) return Number.POSITIVE_INFINITY;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return 20000;
    const vh = activeWindow?.innerHeight || window.innerHeight || 900;
    // Currently visible inside viewport: highest priority (0..vh), ordered top-to-bottom.
    if (rect.bottom >= 0 && rect.top <= vh) {
        return Math.max(0, rect.top);
    }
    // Near viewport (within prefetch margin): medium priority.
    const dist = rect.top < 0 ? -rect.bottom : rect.top - vh;
    return 10000 + dist;
}

/* ========================================================================== *
 *  WebAssembly Worker Pool (shared compiled WASM, priority queue, tile split)*
 * ========================================================================== */

interface TilingInfo {
    numCols: number;
    numRows: number;
    tileW: number;
    tileH: number;
    imgW: number;
    imgH: number;
}

interface InspectResult {
    width: number;
    height: number;
    hasAlpha: boolean;
    lumaBits: number;
    hasThumbnail: boolean;
    thumbW: number;
    thumbH: number;
    tiling: TilingInfo | null;
}

interface DecodedOutput {
    kind: 'bitmap' | 'blob' | 'rgba';
    bitmap?: ImageBitmap;
    blob?: Blob;
    rgba?: ArrayBuffer;
    width: number;
    height: number;
    downscaled: boolean;
    hasAlpha: boolean;
}

interface TileSliceResult {
    bitmap: ImageBitmap;
    dstY: number;
    sliceH: number;
}

interface WorkerReadyMsg {
    type: 'ready';
    ok: boolean;
    error?: string;
}

interface WorkerCacheEvictedMsg {
    type: 'cacheEvicted';
    fileKey: string;
}

type WorkerResponse =
    | WorkerReadyMsg
    | WorkerCacheEvictedMsg
    | ({ id: number; ok: true; kind: 'inspect' } & InspectResult)
    | { id: number; ok: true; kind: 'bitmap'; bitmap: ImageBitmap; width: number; height: number; downscaled: boolean; hasAlpha: boolean }
    | { id: number; ok: true; kind: 'blob'; blob: Blob; width: number; height: number; downscaled: boolean; hasAlpha: boolean }
    | { id: number; ok: true; kind: 'rgba'; rgba: ArrayBuffer; width: number; height: number; downscaled: boolean; hasAlpha: boolean }
    | { id: number; ok: true; kind: 'tileSlice'; bitmap: ImageBitmap; dstY: number; sliceH: number }
    | { id: number; ok: true; kind: 'encodedBlob'; blob: Blob }
    | { id: number; ok: false; cancelled?: boolean; error?: string };

class JobCancelledError extends Error {
    constructor() {
        super('HEIC decode cancelled');
        this.name = 'JobCancelledError';
    }
}

interface QueuedWorkerJob {
    payload: Record<string, unknown>;
    transfer?: Transferable[];
    fileKey?: string;
    sourceBuffer?: ArrayBuffer;
    getPriority: () => number;
    isCancelled?: () => boolean;
    resolve: (res: WorkerResponse) => void;
    reject: (err: Error) => void;
}

interface WorkerSlot {
    worker: Worker;
    ready: boolean;
    busy: boolean;
    cachedFileKey: string | null;
    cachedAt: number;
    currentJob: QueuedWorkerJob | null;
    currentJobId: number | null;
    idleTimer: number | null;
}

interface DecodedEntry {
    url: string;
    width: number;
    height: number;
    downscaled: boolean;
    hasAlpha: boolean;
    inlineBytes: number;
    fullUrl?: string;
    fullBytes?: number;
    engine?: LightboxDecodeEngine;
}

class HeicWorkerPool {
    private workerUrl: string | null = null;
    private wasmBytes: Uint8Array | null = null;
    private wasmModulePromise: Promise<WebAssembly.Module | null> | null = null;
    private wasmModule: WebAssembly.Module | null = null;
    private wasmReady = false;
    private slots: WorkerSlot[] = [];
    private queue: QueuedWorkerJob[] = [];
    private nextId = 1;
    private readonly loadWasmBytes: () => Promise<Uint8Array>;
    readonly maxWorkers: number;

    constructor(loadWasmBytes: () => Promise<Uint8Array>) {
        this.loadWasmBytes = loadWasmBytes;
        const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency
            ? navigator.hardwareConcurrency
            : 4;
        if (Platform.isMobileApp) {
            this.maxWorkers = Math.max(1, Math.min(cores, 2));
        } else {
            this.maxWorkers = Math.max(2, Math.min(cores - 1, 4));
        }
    }

    hasActiveWorkers(): boolean {
        return this.slots.length > 0;
    }

    private disposed = false;

    warmup() {
        // Start off-main-thread WASM decode & compile immediately on plugin load,
        // but only pre-warm 2 workers initially on desktop so we never contend with Obsidian startup.
        const initialWorkers = Platform.isMobileApp ? 1 : Math.min(2, this.maxWorkers);
        void this.ensureWasmModule().then(() => {
            if (this.disposed) return;
            while (this.slots.length < initialWorkers) {
                try {
                    this.createSlot();
                } catch {
                    break;
                }
            }
        }).catch(() => {
            // Ignore warmup failure.
        });
    }

    inspect(fileKey: string, buffer: ArrayBuffer, getPriority: () => number): Promise<InspectResult> {
        return this.enqueue(
            { type: 'inspect', fileKey },
            { fileKey, sourceBuffer: buffer },
            getPriority
        ).then(res => {
            if ('kind' in res && res.kind === 'inspect') {
                return {
                    width: res.width,
                    height: res.height,
                    hasAlpha: res.hasAlpha,
                    lumaBits: res.lumaBits ?? 8,
                    hasThumbnail: res.hasThumbnail,
                    thumbW: res.thumbW,
                    thumbH: res.thumbH,
                    tiling: res.tiling
                };
            }
            throw new Error('unexpected inspect response');
        });
    }

    decodeThumbnail(
        fileKey: string,
        buffer: ArrayBuffer,
        maxDimension: number,
        getPriority: () => number,
        isCancelled?: () => boolean
    ): Promise<DecodedOutput> {
        return this.enqueue(
            { type: 'decodeThumbnail', fileKey, maxDimension },
            { fileKey, sourceBuffer: buffer },
            getPriority,
            isCancelled
        ).then(res => this.toDecodedOutput(res));
    }

    decodeFull(
        fileKey: string,
        buffer: ArrayBuffer,
        maxDimension: number,
        hasAlphaHint: boolean | undefined,
        getPriority: () => number,
        isCancelled?: () => boolean,
        hdrTransfer: HeicHdrTransfer = 'none',
        colorSpace: HeicColorSpace = 'srgb'
    ): Promise<DecodedOutput> {
        return this.enqueue(
            { type: 'decodeFull', fileKey, maxDimension, hasAlphaHint, hdrTransfer, colorSpace },
            { fileKey, sourceBuffer: buffer },
            getPriority,
            isCancelled
        ).then(res => this.toDecodedOutput(res));
    }

    encodeBitmap(bitmap: ImageBitmap, hasAlpha: boolean): Promise<Blob> {
        // Low priority (50000) so idle cache encoding never delays visible or prefetched decodes.
        return this.enqueue(
            { type: 'encodeBitmap', bitmap, hasAlpha },
            { transfer: [bitmap] },
            () => 50000
        ).then(res => {
            if ('kind' in res && res.kind === 'encodedBlob') {
                return res.blob;
            }
            throw new Error('unexpected encodeBitmap response');
        });
    }

    async decodeTiledParallel(
        fileKey: string,
        buffer: ArrayBuffer,
        tiling: TilingInfo,
        hasAlpha: boolean,
        lumaBits: number,
        targetW: number,
        targetH: number,
        getPriority: () => number,
        isCancelled: () => boolean,
        onSlice: (slice: TileSliceResult) => void,
        hdrTransfer: HeicHdrTransfer = 'none',
        colorSpace: HeicColorSpace = 'srgb'
    ): Promise<void> {
        const { numCols, numRows, tileW, tileH, imgW, imgH } = tiling;
        const scaleY = targetH / imgH;

        // 1-row work-stealing dispatch: workers dynamically pull the next row as soon as they finish,
        // eliminating straggler tails and painting top-to-bottom in ~100-250ms first-row latency.
        // Because each worker caches the parsed heif_context for fileKey, buffer is cloned at most
        // once per worker slot (not once per row).
        const promises: Promise<void>[] = [];

        for (let row = 0; row < numRows; row++) {
            const rowStart = row;
            const rowEnd = row + 1;
            const dstY = Math.floor(rowStart * tileH * scaleY);
            const dstEnd = rowEnd === numRows
                ? targetH
                : Math.min(targetH, Math.ceil(rowEnd * tileH * scaleY));
            const sliceH = Math.max(1, dstEnd - dstY);

            // Slightly prefer top rows so progressive rendering paints top-to-bottom smoothly.
            const rowBias = row * 0.25;
            const p = this.enqueue(
                {
                    type: 'decodeTileSlice',
                    fileKey,
                    hasAlpha,
                    lumaBits,
                    hdrTransfer,
                    colorSpace,
                    rowStart,
                    rowEnd,
                    numCols,
                    tileW,
                    tileH,
                    imgW,
                    imgH,
                    targetW,
                    targetH,
                    dstY,
                    sliceH
                },
                { fileKey, sourceBuffer: buffer },
                () => getPriority() + rowBias,
                isCancelled
            ).then(res => {
                if ('kind' in res && res.kind === 'tileSlice') {
                    onSlice({ bitmap: res.bitmap, dstY: res.dstY, sliceH: res.sliceH });
                    return;
                }
                throw new Error('unexpected tile slice response');
            });
            promises.push(p);
        }

        const results = await Promise.allSettled(promises);
        this.releaseFile(fileKey);
        for (const result of results) {
            if (result.status === 'rejected') throw result.reason;
        }
    }

    releaseFile(fileKey: string) {
        for (const slot of this.slots) {
            if (slot.cachedFileKey !== fileKey) continue;
            slot.cachedFileKey = null;
            slot.cachedAt = 0;
            try {
                slot.worker.postMessage({ type: 'releaseFile', fileKey });
            } catch {
                // Ignore post errors on terminated workers.
            }
        }
    }

    dispose() {
        this.disposed = true;
        for (const slot of this.slots) {
            this.clearIdleTimer(slot);
            slot.worker.terminate();
            if (slot.currentJob) {
                slot.currentJob.reject(new Error('plugin unloaded'));
                slot.currentJob = null;
            }
        }
        this.slots = [];
        for (const job of this.queue) {
            job.reject(new Error('plugin unloaded'));
        }
        this.queue = [];
        if (this.workerUrl) {
            URL.revokeObjectURL(this.workerUrl);
            this.workerUrl = null;
        }
        this.wasmBytes = null;
        this.wasmModule = null;
        this.wasmModulePromise = null;
        this.wasmReady = false;
    }

    private toDecodedOutput(res: WorkerResponse): DecodedOutput {
        if ('kind' in res) {
            if (res.kind === 'bitmap') {
                return {
                    kind: 'bitmap',
                    bitmap: res.bitmap,
                    width: res.width,
                    height: res.height,
                    downscaled: res.downscaled,
                    hasAlpha: res.hasAlpha
                };
            }
            if (res.kind === 'blob') {
                return {
                    kind: 'blob',
                    blob: res.blob,
                    width: res.width,
                    height: res.height,
                    downscaled: res.downscaled,
                    hasAlpha: res.hasAlpha
                };
            }
            if (res.kind === 'rgba') {
                return {
                    kind: 'rgba',
                    rgba: res.rgba,
                    width: res.width,
                    height: res.height,
                    downscaled: res.downscaled,
                    hasAlpha: res.hasAlpha
                };
            }
        }
        throw new Error('unexpected decode response');
    }

    private ensureWorkerUrl(): string {
        if (!this.workerUrl) {
            const blob = new Blob([__FLASHVIEW_WORKER_CODE__], { type: 'application/javascript' });
            this.workerUrl = URL.createObjectURL(blob);
        }
        return this.workerUrl;
    }

    private ensureWasmModule(): Promise<WebAssembly.Module | null> {
        if (this.wasmReady) return Promise.resolve(this.wasmModule);
        if (!this.wasmModulePromise) {
            this.wasmModulePromise = (async () => {
                // Load external libheif.wasm binary asynchronously (keeps main.js tiny for instant startup).
                const bytes = await this.loadWasmBytes();
                this.wasmBytes = bytes;
                try {
                    const mod = await WebAssembly.compile(bytes);
                    this.wasmModule = mod;
                } catch {
                    this.wasmModule = null;
                }
                this.wasmReady = true;
                return this.wasmModule;
            })();
        }
        return this.wasmModulePromise;
    }

    private postInitToWorker(worker: Worker, mod: WebAssembly.Module | null) {
        if (mod) {
            try {
                worker.postMessage({ type: 'init', wasmModule: mod });
                // Raw bytes are only needed when module cloning is unsupported; free once a module send succeeded.
                this.wasmBytes = null;
                return;
            } catch {
                // Some Electron/WebView contexts disallow cloning WebAssembly.Module to blob: workers.
                // Fall back to transferring a copy of the raw WASM bytes.
                this.wasmModule = null;
            }
        }
        if (!this.wasmBytes) {
            throw new Error('libheif.wasm bytes not loaded');
        }
        const bytes = this.wasmBytes;
        const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        worker.postMessage({ type: 'init', wasmBytes: copy }, [copy]);
    }

    private enqueue(
        payload: Record<string, unknown>,
        opts: { transfer?: Transferable[]; fileKey?: string; sourceBuffer?: ArrayBuffer },
        getPriority: () => number,
        isCancelled?: () => boolean
    ): Promise<WorkerResponse> {
        return new Promise((resolve, reject) => {
            this.queue.push({
                payload,
                transfer: opts.transfer,
                fileKey: opts.fileKey,
                sourceBuffer: opts.sourceBuffer,
                getPriority,
                isCancelled,
                resolve,
                reject
            });
            void this.ensureWasmModule()
                .then(() => this.pump())
                .catch(err => {
                    reject(err instanceof Error ? err : new Error(String(err)));
                });
        });
    }

    private createSlot(): WorkerSlot {
        const worker = new Worker(this.ensureWorkerUrl());
        const slot: WorkerSlot = { worker, ready: false, busy: false, cachedFileKey: null, cachedAt: 0, currentJob: null, currentJobId: null, idleTimer: null };

        worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
            const res = event.data;

            if ('type' in res && res.type === 'cacheEvicted') {
                if (slot.cachedFileKey === res.fileKey) {
                    slot.cachedFileKey = null;
                    slot.cachedAt = 0;
                }
                return;
            }

            if ('type' in res && res.type === 'ready') {
                if (res.ok) {
                    slot.ready = true;
                    this.pump();
                } else {
                    this.clearIdleTimer(slot);
                    this.slots = this.slots.filter(s => s !== slot);
                    worker.terminate();
                    const err = new Error(res.error || 'HEIC worker init failed');
                    if (slot.currentJob) {
                        slot.currentJob.reject(err);
                        slot.currentJob = null;
                    }
                    this.pump();
                }
                return;
            }

            const job = slot.currentJob;
            slot.currentJob = null;
            slot.currentJobId = null;
            slot.busy = false;
            this.pump();

            if (!job) return;
            if (!res.ok) {
                if (res.cancelled) {
                    job.reject(new JobCancelledError());
                } else {
                    job.reject(new Error(res.error || 'HEIC worker error'));
                }
                return;
            }
            job.resolve(res);
        });

        worker.addEventListener('error', event => {
            this.clearIdleTimer(slot);
            const job = slot.currentJob;
            slot.currentJob = null;
            slot.currentJobId = null;
            slot.busy = false;
            this.slots = this.slots.filter(s => s !== slot);
            worker.terminate();
            if (job) {
                job.reject(new Error(event.message || 'HEIC worker error'));
            }
            this.pump();
        });

        this.slots.push(slot);

        // Send pre-compiled WebAssembly.Module once (with automatic raw-bytes fallback).
        if (this.wasmReady) {
            this.postInitToWorker(worker, this.wasmModule);
        } else {
            void this.ensureWasmModule().then(mod => {
                if (this.slots.includes(slot)) {
                    this.postInitToWorker(worker, mod);
                }
            }).catch(err => {
                console.error('[HEIC Viewer] WASM init failed:', err);
            });
        }

        return slot;
    }

    private popBestJob(prioCache?: Map<QueuedWorkerJob, number>): QueuedWorkerJob | null {
        // Drop any cancelled queued jobs first.
        for (let i = this.queue.length - 1; i >= 0; i--) {
            const job = this.queue[i];
            if (job.isCancelled && job.isCancelled()) {
                this.queue.splice(i, 1);
                job.reject(new JobCancelledError());
            }
        }
        if (this.queue.length === 0) return null;

        const priorityOf = (job: QueuedWorkerJob): number => {
            if (!prioCache) return job.getPriority();
            let cached = prioCache.get(job);
            if (cached === undefined) {
                cached = job.getPriority();
                prioCache.set(job, cached);
            }
            return cached;
        };

        let bestIdx = 0;
        let bestPrio = priorityOf(this.queue[0]);
        for (let i = 1; i < this.queue.length; i++) {
            const prio = priorityOf(this.queue[i]);
            if (prio < bestPrio) {
                bestPrio = prio;
                bestIdx = i;
            }
        }
        return this.queue.splice(bestIdx, 1)[0];
    }

    sweepCancelled(): void {
        for (const slot of this.slots) {
            if (slot.busy && slot.currentJob && slot.currentJobId !== null) {
                if (slot.currentJob.isCancelled?.()) {
                    try {
                        slot.worker.postMessage({ type: 'cancel', id: slot.currentJobId });
                    } catch {
                        // Ignore post errors on terminated workers.
                    }
                }
            }
        }
    }

    private clearIdleTimer(slot: WorkerSlot): void {
        if (slot.idleTimer !== null) {
            window.clearTimeout(slot.idleTimer);
            slot.idleTimer = null;
        }
    }

    private scheduleIdleTerminate(slot: WorkerSlot): void {
        this.clearIdleTimer(slot);
        if (this.disposed || slot.busy || slot.currentJob || this.queue.length > 0) return;
        slot.idleTimer = window.setTimeout(() => {
            slot.idleTimer = null;
            if (this.disposed || slot.busy || slot.currentJob || this.queue.length > 0) return;
            this.slots = this.slots.filter(s => s !== slot);
            slot.cachedFileKey = null;
            slot.cachedAt = 0;
            try {
                slot.worker.terminate();
            } catch {
                // Ignore terminate errors.
            }
        }, 30000);
    }

    private scheduleIdleTerminations(): void {
        for (const slot of this.slots) {
            if (slot.ready && !slot.busy && !slot.currentJob) {
                this.scheduleIdleTerminate(slot);
            }
        }
    }

    private pump() {
        if (!this.wasmReady) return;
        const prioCache = new Map<QueuedWorkerJob, number>();

        while (this.queue.length > 0) {
            const idleSlots = this.slots.filter(s => s.ready && !s.busy);
            if (idleSlots.length === 0) {
                if (this.slots.length < this.maxWorkers) {
                    try {
                        this.createSlot();
                    } catch (err) {
                        const job = this.queue.shift();
                        if (job) job.reject(err instanceof Error ? err : new Error(String(err)));
                    }
                }
                return;
            }

            const job = this.popBestJob(prioCache);
            if (!job) break;

            // Prefer an idle worker that already holds this file's parsed heif_context (0-copy cache affinity).
            const now = Date.now();
            const isFreshCache = (s: WorkerSlot, key: string) =>
                s.cachedFileKey === key && (now - s.cachedAt) < 6000;
            const slot = (job.fileKey ? idleSlots.find(s => isFreshCache(s, job.fileKey!)) : undefined) || idleSlots[0];

            slot.busy = true;
            slot.currentJob = job;
            this.clearIdleTimer(slot);
            const id = this.nextId++;
            slot.currentJobId = id;

            const msg: Record<string, unknown> = { ...job.payload, id };
            const transfer: Transferable[] = job.transfer ? [...job.transfer] : [];

            if (job.fileKey && job.sourceBuffer) {
                if (!isFreshCache(slot, job.fileKey)) {
                    const copy = job.sourceBuffer.slice(0);
                    msg.buffer = copy;
                    transfer.push(copy);
                    slot.cachedFileKey = job.fileKey;
                }
                slot.cachedAt = now;
            }

            slot.worker.postMessage(msg, transfer);
        }
        this.scheduleIdleTerminations();
    }
}

/* ========================================================================== *
 *  WebCodecs Worker Client (off-main-thread hardware decode + OffscreenCanvas)*
 * ========================================================================== */

interface WebCodecsWorkerSuccess {
    bitmap: ImageBitmap;
    width: number;
    height: number;
    downscaled: boolean;
    colorSpace: HeicColorSpace;
}

type WebCodecsWorkerMsg =
    | { id: number; ok: true; bitmap: ImageBitmap; width: number; height: number; downscaled: boolean; colorSpace?: HeicColorSpace }
    | { id: number; ok: false; workerUnsupported?: boolean; unsupported?: boolean; cancelled?: boolean; error?: string };

class WebCodecsWorkerClient {
    private worker: Worker | null = null;
    private workerUrl: string | null = null;
    private workerSupported = typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
    private nextId = 1;
    private idleTimer: number | null = null;
    private inflight = new Map<number, {
        resolve: (val: WebCodecsWorkerSuccess | null) => void;
        reject: (err: Error) => void;
    }>();

    isSupported(): boolean {
        return this.workerSupported;
    }

    private clearIdleTimer(): void {
        if (this.idleTimer !== null) {
            window.clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
    }

    private scheduleIdleTerminate(): void {
        this.clearIdleTimer();
        if (!this.worker || this.inflight.size > 0) return;
        this.idleTimer = window.setTimeout(() => {
            this.idleTimer = null;
            if (this.inflight.size > 0) return;
            try {
                this.worker?.postMessage({ type: 'dispose' });
            } catch {
                // Ignore dispose errors.
            }
            this.terminateWorker();
        }, 30000);
    }

    private ensureWorker(): Worker | null {
        if (!this.workerSupported) return null;
        if (this.worker) return this.worker;
        try {
            if (!this.workerUrl) {
                const blob = new Blob([__FLASHVIEW_WEBCODECS_WORKER_CODE__], { type: 'application/javascript' });
                this.workerUrl = URL.createObjectURL(blob);
            }
            const w = new Worker(this.workerUrl);
            w.addEventListener('message', (event: MessageEvent<WebCodecsWorkerMsg>) => {
                const msg = event.data;
                if (!msg || typeof msg.id !== 'number') return;
                const entry = this.inflight.get(msg.id);
                if (!entry) {
                    if (msg.ok && msg.bitmap) msg.bitmap.close();
                    return;
                }
                this.inflight.delete(msg.id);
                if (msg.ok) {
                    entry.resolve({
                        bitmap: msg.bitmap,
                        width: msg.width,
                        height: msg.height,
                        downscaled: msg.downscaled,
                        colorSpace: msg.colorSpace ?? 'srgb'
                    });
                    this.scheduleIdleTerminate();
                    return;
                }
                if (msg.workerUnsupported) {
                    this.workerSupported = false;
                    this.terminateWorker();
                }
                if (msg.cancelled) {
                    entry.reject(new JobCancelledError());
                } else {
                    entry.resolve(null);
                }
                this.scheduleIdleTerminate();
            });
            w.addEventListener('error', () => {
                this.workerSupported = false;
                this.terminateWorker();
            });
            this.worker = w;
            return w;
        } catch {
            this.workerSupported = false;
            return null;
        }
    }

    private terminateWorker() {
        this.clearIdleTimer();
        if (this.worker) {
            try {
                this.worker.terminate();
            } catch {
                // Ignore terminate error.
            }
            this.worker = null;
        }
        for (const entry of this.inflight.values()) {
            entry.resolve(null);
        }
        this.inflight.clear();
    }

    decode(
        buffer: ArrayBuffer,
        maxDimension: number,
        isCancelled: () => boolean
    ): Promise<WebCodecsWorkerSuccess | null> {
        if (!this.workerSupported || isCancelled()) return Promise.resolve(null);
        const worker = this.ensureWorker();
        if (!worker) return Promise.resolve(null);

        const id = this.nextId++;
        this.clearIdleTimer();
        return new Promise((resolve, reject) => {
            this.inflight.set(id, { resolve, reject });
            try {
                // Transfer a copy so the caller's buffer stays intact for readPrefetch & fallback paths.
                const copy = buffer.slice(0);
                worker.postMessage({ type: 'decode', id, buffer: copy, maxDimension }, [copy]);
            } catch {
                this.inflight.delete(id);
                this.scheduleIdleTerminate();
                resolve(null);
            }
        });
    }

    dispose() {
        this.clearIdleTimer();
        if (this.worker) {
            try {
                this.worker.postMessage({ type: 'dispose' });
            } catch {
                // Ignore.
            }
        }
        this.terminateWorker();
        if (this.workerUrl) {
            URL.revokeObjectURL(this.workerUrl);
            this.workerUrl = null;
        }
    }
}

/* ========================================================================== *
 *  Native FileView for .heic / .heif (file explorer, links, hover, Canvas)   *
 * ========================================================================== */

const VIEW_TYPE_HEIC = 'flashview-heic-view';

class HeicFileView extends FileView {
    private renderToken = 0;

    constructor(leaf: WorkspaceLeaf, private readonly plugin: FlashViewHeicPlugin) {
        super(leaf);
        this.navigation = true;
    }

    getViewType(): string {
        return VIEW_TYPE_HEIC;
    }

    getDisplayText(): string {
        return this.file?.name ?? 'HEIC';
    }

    getIcon(): string {
        return 'image';
    }

    canAcceptExtension(extension: string): boolean {
        const lower = extension.toLowerCase().replace(/^\./, '');
        return lower === 'heic' || lower === 'heif';
    }

    async onLoadFile(file: TFile): Promise<void> {
        await this.renderFile(file);
    }

    async onUnloadFile(_file: TFile): Promise<void> {
        this.renderToken++;
        this.contentEl.empty();
        this.plugin.flushPendingCacheRevokes();
    }

    private async renderFile(file: TFile): Promise<void> {
        const token = ++this.renderToken;
        const msg = getMessages();
        const content = this.contentEl;
        content.empty();
        content.addClass('heic-file-view');

        const loading = content.createDiv({ cls: 'heic-file-view-status is-loading', text: msg.decodingFile(file.name) });

        try {
            const entry = await this.plugin.decodeHeicForFileView(file);
            if (this.renderToken !== token || !this.file || this.file.path !== file.path) return;
            loading.remove();
            const img = content.createEl('img', {
                cls: 'heic-file-view-image',
                attr: {
                    alt: file.basename,
                    decoding: 'async',
                    tabindex: '0',
                    role: 'button',
                    'aria-label': `${msg.menuOpenInLightbox}: ${file.name}`
                }
            });
            img.draggable = false;
            img.src = entry.fullUrl || entry.url;
            const openLightbox = () => this.plugin.openLightboxForFileView(file, entry);
            img.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                openLightbox();
            });
            img.addEventListener('keydown', event => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    event.stopPropagation();
                    openLightbox();
                }
            });
        } catch (err) {
            if (this.renderToken !== token) return;
            content.empty();
            const errorEl = content.createDiv({
                cls: 'heic-file-view-status heic-error',
                text: msg.fileViewError(file.name)
            });
            const retry = errorEl.createEl('button', {
                cls: 'heic-file-view-retry',
                text: msg.fileViewRetry,
                attr: { type: 'button' }
            });
            retry.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                void this.renderFile(file);
            });
            console.error('[FlashView HEIC] File view render failed:', err);
        }
    }
}

/* ========================================================================== *
 *  Plugin: instant DOM observation, viewport-prioritized decoding & render   *
 * ========================================================================== */

interface ObservedEmbed {
    embed: HTMLElement;
    file: TFile;
    src: string;
    placeholder: HTMLElement;
    started: boolean;
}

interface LiveTarget {
    embed: HTMLElement;
    placeholder: HTMLElement;
    src: string;
    mountedCanvas: HTMLCanvasElement | null;
    paintedFull: boolean;
}

interface ActiveDecodeJob {
    key: string;
    file: TFile;
    targets: Map<HTMLElement, LiveTarget>;
    previewCanvas: HTMLCanvasElement | null;
    previewW: number;
    previewH: number;
    fullCanvas: HTMLCanvasElement | null;
    fullW: number;
    fullH: number;
    downscaled: boolean;
    hasAlpha: boolean;
    engine?: LightboxDecodeEngine;
    promise: Promise<DecodedEntry>;
}

interface ResizeDragState {
    embed: HTMLElement;
    editor: Editor;
    file: TFile;
    startX: number;
    startWidth: number;
    naturalWidth: number;
    width: number;
    lineHint: number;
    occurrenceIndex: number;
    moved: boolean;
}

type EmbedWidthTarget = { line: number; occurrenceIndex: number };

const IMAGE_MIME_BY_EXT: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    jfif: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
    avif: 'image/avif',
    ico: 'image/x-icon',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    heic: 'image/heic',
    heif: 'image/heif',
    hif: 'image/heif'
};

function mimeForImageExtension(ext: string): string {
    return IMAGE_MIME_BY_EXT[ext.replace(/^\.+/, '').toLowerCase()] ?? 'application/octet-stream';
}

export default class FlashViewHeicPlugin extends Plugin {
    settings!: FlashViewSettings;

    private pool!: HeicWorkerPool;
    private webCodecs!: WebCodecsHeicDecoder;
    private webCodecsWorker!: WebCodecsWorkerClient;
    private readonly MAX_CACHE_BYTES = Platform.isMobileApp ? 40 * 1024 * 1024 : 96 * 1024 * 1024;
    private readonly MAX_FULL_ENTRIES = Platform.isMobileApp ? 1 : 2;
    private readonly MIN_CACHE_ENTRIES = Platform.isMobileApp ? 1 : 2;
    private cache = new DecodedEntryCache<DecodedEntry>({
        maxBytes: this.MAX_CACHE_BYTES,
        minEntries: this.MIN_CACHE_ENTRIES,
        maxFullEntries: this.MAX_FULL_ENTRIES,
        getProtectedUrls: () => this.collectProtectedUrls(),
        revokeUrl: url => URL.revokeObjectURL(url)
    });
    private activeJobs = new Map<string, ActiveDecodeJob>();
    private pendingLightboxDecode = new Map<string, Promise<DecodedEntry>>();
    private pendingFull = new Map<string, Promise<string>>();
    private readonly MAX_THUMB_CACHE_BYTES = Platform.isMobileApp ? 8 * 1024 * 1024 : 24 * 1024 * 1024;
    private thumbCache = new DecodedEntryCache<CachedUrlEntry>({
        maxBytes: this.MAX_THUMB_CACHE_BYTES,
        minEntries: Platform.isMobileApp ? 4 : 8,
        maxFullEntries: 0,
        getProtectedUrls: () => this.collectProtectedThumbUrls(),
        revokeUrl: url => URL.revokeObjectURL(url)
    });
    private readPrefetch = new Map<string, Promise<ArrayBuffer>>();
    private readPrefetchTimers = new Set<number>();
    private activeLightbox: ImageLightbox | null = null;
    private stdPointerDown: { img: HTMLImageElement; x: number; y: number; time: number } | null = null;
    private suppressStdClickUntil = 0;

    private pasteHandler: ImagePasteHandler | null = null;
    private libraryHost: ImageLibraryHost | null = null;
    private lastContextTarget: EventTarget | null = null;
    private resizeDrag: ResizeDragState | null = null;
    private resizeCleanup: (() => void) | null = null;
    private hoveredResizeEmbed: HTMLElement | null = null;

    private intersectionObserver: IntersectionObserver | null = null;
    private observedMap = new WeakMap<Element, ObservedEmbed>();
    private processedEmbeds = new WeakSet<HTMLElement>();
    private mutationObserver: MutationObserver | null = null;
    private observedDocs = new Set<Document>();
    private windowCleanups = new Map<Window, () => void>();
    private scanScheduler: EmbedScanScheduler<ParentNode> | null = null;
    private resizeHoverRafId: number | null = null;
    private pendingResizeHoverEvent: { target: EventTarget | null; clientX: number; clientY: number } | null = null;
    private autoInvertMayHaveApplied = false;
    private autoInvertCache = new Map<string, boolean>();
    private unloaded = false;
    private heicIndexBuilt = false;
    private heicByPath = new Map<string, TFile>();
    private heicByName = new Map<string, TFile[]>();

    private debugLog(event: string, detail: string) {
        try {
            const g = window as unknown as { __heicDebugLog?: string[] };
            if (!g.__heicDebugLog) g.__heicDebugLog = [];
            g.__heicDebugLog.push(`${Math.round(performance.now())}ms ${event} ${detail}`);
            if (g.__heicDebugLog.length > 60) g.__heicDebugLog.shift();
        } catch {
            // Ignore.
        }
    }

    private async loadWasmBytes(): Promise<Uint8Array> {
        return loadLibheifWasmBytes(this.app, this.manifest);
    }

    async onload() {
        this.unloaded = false;
        await this.loadSettings();
        this.pool = new HeicWorkerPool(() => this.loadWasmBytes());
        this.webCodecs = new WebCodecsHeicDecoder(Platform.isMobileApp ? 2 : 4);
        this.webCodecsWorker = new WebCodecsWorkerClient();
        // Skip eager WASM warmup when WebCodecs hardware decoding is available to keep startup instant;
        // WASM still initializes automatically on-demand if any image falls back (e.g. alpha channel).
        if (!this.webCodecs.isAvailable()) {
            this.pool.warmup();
        }
        this.addSettingTab(new FlashViewSettingTab(this.app, this));
        this.syncBodyClasses();
        this.registerStandardImageLightboxEvents();

        // Register a native FileView so .heic/.heif open everywhere Obsidian handles files:
        // file explorer clicks, [[links]], hover Page Preview, and Canvas file nodes.
        this.registerView(VIEW_TYPE_HEIC, leaf => new HeicFileView(leaf, this));
        this.registerExtensions(['heic', 'heif'], VIEW_TYPE_HEIC);
        this.registerImageTools();

        // 1. Single shared IntersectionObserver with 1-screen-ahead prefetch margin.
        this.intersectionObserver = new IntersectionObserver(
            entries => this.handleIntersections(entries),
            { rootMargin: '1000px 0px' }
        );

        this.scanScheduler = new EmbedScanScheduler<ParentNode>({
            requestAnimationFrame: cb => window.requestAnimationFrame(cb),
            cancelAnimationFrame: id => window.cancelAnimationFrame(id),
            setTimeout: (cb, ms) => window.setTimeout(cb, ms),
            clearTimeout: id => window.clearTimeout(id),
            scanRoot: root => this.scanRoot(root),
            getFallbackRoots: () => {
                const docs = new Set<ParentNode>(this.observedDocs);
                docs.add(activeDocument);
                return [...docs];
            },
            resolveDisconnectedFallback: root => {
                const ownerDoc = (root as Node).ownerDocument;
                if (ownerDoc && ownerDoc.defaultView) return ownerDoc;
                return activeDocument;
            }
        });

        // 2. Reading View: instant trigger when already mounted (unmounted nodes are caught by MutationObserver).
        this.registerMarkdownPostProcessor(el => {
            if (el.isConnected) {
                this.scanRoot(el);
            }
        });

        // 3. Live Preview / Canvas / Knomo / Thino / dynamic DOM: MutationObserver batched to animation frame
        // with background timer fallback when rAF is paused/throttled during background sync.
        // Attached inside onLayoutReady so we don't scan hundreds of unrelated workspace DOM nodes during startup.
        this.mutationObserver = new MutationObserver(mutations => {
            for (const target of collectMutationScanTargets(mutations)) {
                this.scheduleScan(target as unknown as ParentNode);
            }
        });

        // 4. Event-driven vault/workspace/visibility/focus triggers (no idle polling interval).
        this.registerEvent(this.app.workspace.on('layout-change', () => this.scheduleAllDocsScan()));
        this.registerEvent(this.app.workspace.on('active-leaf-change', () => {
            this.pool?.sweepCancelled();
            this.flushPendingCacheRevokes();
            this.scheduleScan(activeDocument);
        }));
        this.registerEvent(this.app.workspace.on('window-open', (_win, openedWin) => {
            this.observeWindow(openedWin);
            this.scheduleScan(openedWin.document);
        }));
        this.registerEvent(this.app.workspace.on('window-close', (_win, closedWin) => {
            this.unobserveWindow(closedWin);
        }));
        this.registerEvent(this.app.metadataCache.on('resolved', () => this.scheduleAllDocsScan()));
        this.registerEvent(this.app.vault.on('create', f => {
            if (f instanceof TFile && this.isHeicPath(f.path)) {
                if (this.heicIndexBuilt) this.indexHeicFile(f);
                this.scheduleAllDocsScan();
            }
        }));
        this.registerEvent(this.app.vault.on('delete', f => {
            if (f instanceof TFile && this.heicIndexBuilt && this.isHeicPath(f.path)) {
                this.unindexHeicPath(f.path);
            }
        }));
        this.registerEvent(this.app.vault.on('rename', (f, oldPath) => {
            if (this.heicIndexBuilt && this.isHeicPath(oldPath)) {
                this.unindexHeicPath(oldPath);
            }
            if (f instanceof TFile && this.isHeicPath(f.path)) {
                if (this.heicIndexBuilt) this.indexHeicFile(f);
                this.scheduleAllDocsScan();
            }
        }));
        this.registerEvent(this.app.vault.on('modify', f => {
            if (!(f instanceof TFile)) return;
            if (!this.isHeicPath(f.path)) {
                // External sync updates to .md notes can trigger async re-renders in dynamic views
                // (e.g. Knomo/Thino/Dataview) after metadataCache.resolved; schedule one debounced rescan.
                if (f.extension.toLowerCase() === 'md') {
                    this.scanScheduler?.scheduleDeferred(180);
                }
                return;
            }
            const newKey = this.cacheKey(f);
            // Only re-render embeds whose rendered file version actually changed.
            const docs = new Set<Document>(this.observedDocs);
            docs.add(activeDocument);
            for (const doc of docs) {
                doc.querySelectorAll('.internal-embed').forEach(el => {
                    if (!(el.instanceOf(HTMLElement))) return;
                    const rawSrc = el.getAttribute('src');
                    if (!rawSrc) return;
                    const src = rawSrc.split('|')[0].trim();
                    const resolved = this.resolveHeicFile(src);
                    if (resolved && resolved.path === f.path && el.getAttribute('data-heic-key') !== newKey) {
                        this.processedEmbeds.delete(el);
                        this.scheduleScan(el);
                    }
                });
            }
        }));
        this.app.workspace.onLayoutReady(() => {
            if (this.unloaded) return;
            this.observeWindow(window);
            if (activeWindow && activeWindow !== window) {
                this.observeWindow(activeWindow);
            }
            this.scheduleAllDocsScan();
        });
    }

    onunload() {
        this.unloaded = true;
        this.scanScheduler?.dispose();
        this.scanScheduler = null;
        if (this.resizeHoverRafId !== null) {
            activeWindow.cancelAnimationFrame(this.resizeHoverRafId);
            this.resizeHoverRafId = null;
        }
        this.pendingResizeHoverEvent = null;
        this.autoInvertCache.clear();
        for (const cleanup of this.windowCleanups.values()) {
            cleanup();
        }
        this.windowCleanups.clear();
        this.observedDocs.clear();
        this.mutationObserver?.disconnect();
        this.mutationObserver = null;
        this.intersectionObserver?.disconnect();
        this.intersectionObserver = null;

        this.pool?.dispose();
        this.webCodecsWorker?.dispose();
        this.webCodecs?.dispose();
        this.activeLightbox?.close(true);
        this.activeLightbox = null;
        activeDocument.body.removeClass('heic-lightbox-open');
        activeDocument.body.removeClass('heic-all-images-enabled');
        activeDocument.querySelectorAll('.heic-lightbox').forEach(el => el.remove());
        activeDocument.getElementById('heic-lightbox-runtime-style')?.remove();
        this.cache.clear();
        this.thumbCache.clear();
        for (const timer of this.readPrefetchTimers) {
            window.clearTimeout(timer);
        }
        this.readPrefetchTimers.clear();
        this.activeJobs.clear();
        this.pendingLightboxDecode.clear();
        this.pendingFull.clear();
        this.readPrefetch.clear();
        this.heicByPath.clear();
        this.heicByName.clear();
        this.heicIndexBuilt = false;

        this.resizeCleanup?.();
        this.resizeCleanup = null;
        this.resizeDrag = null;
        this.hoveredResizeEmbed?.removeClass('heic-resize-hover');
        this.hoveredResizeEmbed = null;
        activeDocument.body.removeClass('heic-resize-active');
        this.pasteHandler = null;
        this.libraryHost = null;
        this.lastContextTarget = null;
    }

    async loadSettings() {
        const data = (await this.loadData()) as Partial<FlashViewSettings> | null;
        this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    }

    async saveSettings() {
        await this.saveData(this.settings);
        this.syncBodyClasses();
        this.refreshRenderedImages();
    }

    private syncBodyClasses() {
        activeDocument.body.toggleClass('heic-all-images-enabled', this.settings.enableForAllImages);
    }

    /* ---- Instant DOM scanning (no 300ms polling) --------------------------- */

    private observeWindow(win: Window) {
        if (this.unloaded) return;
        const doc = win.document;
        if (doc?.body && this.mutationObserver && !this.observedDocs.has(doc)) {
            this.observedDocs.add(doc);
            this.mutationObserver.observe(doc.body, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['src', 'class']
            });
        }
        if (this.windowCleanups.has(win)) return;
        const onVisible = () => {
            if (doc.visibilityState === 'visible') {
                this.scheduleScan(doc);
            }
        };
        const onFocus = () => {
            this.scheduleScan(doc);
        };
        doc.addEventListener('visibilitychange', onVisible);
        win.addEventListener('focus', onFocus);
        this.windowCleanups.set(win, () => {
            doc.removeEventListener('visibilitychange', onVisible);
            win.removeEventListener('focus', onFocus);
            this.observedDocs.delete(doc);
        });
    }

    private unobserveWindow(win: Window) {
        const cleanup = this.windowCleanups.get(win);
        if (cleanup) {
            this.windowCleanups.delete(win);
            cleanup();
        }
    }

    private scheduleAllDocsScan() {
        const docs = new Set<ParentNode>(this.observedDocs);
        docs.add(activeDocument);
        for (const doc of docs) {
            this.scheduleScan(doc);
        }
    }

    private scheduleScan(root: ParentNode) {
        if (this.unloaded) return;
        this.scanScheduler?.schedule(root);
    }

    private hideNativeEmbedChildren(el: HTMLElement) {
        el.childNodes.forEach(child => {
            if (child.nodeType === Node.TEXT_NODE) {
                if (child.textContent && child.textContent.trim().length > 0) {
                    child.textContent = '';
                }
                return;
            }
            if (!(child.instanceOf(HTMLElement))) return;
            if (child.hasClass('heic-own')) return;
            if (child.hasClass('heic-hidden')) return;
            child.addClass('heic-hidden');
        });
    }

    private scanRoot(root: ParentNode) {
        const embeds: HTMLElement[] = [];
        if (root.instanceOf(HTMLElement) && root.classList.contains('internal-embed')) {
            embeds.push(root);
        }
        root.querySelectorAll('.internal-embed').forEach(el => {
            if (el.instanceOf(HTMLElement)) embeds.push(el);
        });

        for (const el of embeds) {
            if (!el.isConnected) continue;
            const rawSrc = el.getAttribute('src');
            if (!isHeicEmbedSrc(rawSrc)) continue;

            const src = (rawSrc as string).split('|')[0].trim();
            if (!this.ensureRendered(el, src)) continue;

            const visual = el.querySelector('.heic-image');
            if (visual && visual.instanceOf(HTMLElement)) this.applySize(el, visual);

            this.hideNativeEmbedChildren(el);
        }

        // Skip scanning all standard <img> elements when auto-invert is off and nothing remains to clear.
        if (this.settings.autoInvertWhiteInDark || this.autoInvertMayHaveApplied) {
            root.querySelectorAll('.internal-embed img, .markdown-preview-view img').forEach(el => {
                if (el.instanceOf(HTMLImageElement)) this.applyStandardAutoInvert(el);
            });
            if (!this.settings.autoInvertWhiteInDark && root === activeDocument) {
                this.autoInvertMayHaveApplied = false;
            }
        }
    }

    private applySize(embed: HTMLElement, visual: HTMLElement) {
        const { width, height } = readEmbedSize(embed);
        const signature = `${width ?? ''}x${height ?? ''}`;
        if (visual.getAttribute('data-heic-size') === signature) return;
        visual.setAttribute('data-heic-size', signature);

        visual.setCssProps({
            '--heic-img-w': width ? `${width}px` : 'auto',
            '--heic-img-h': height ? `${height}px` : 'auto'
        });
    }

    private cacheKey(file: TFile): string {
        return `${file.path}:${file.stat.mtime}:${file.stat.size}`;
    }

    private isHeicPath(p: string): boolean {
        const lower = p.toLowerCase();
        return lower.endsWith('.heic') || lower.endsWith('.heif');
    }

    private ensureHeicIndex() {
        if (this.heicIndexBuilt) return;
        this.heicIndexBuilt = true;
        this.heicByPath.clear();
        this.heicByName.clear();
        for (const f of this.app.vault.getFiles()) {
            if (this.isHeicPath(f.path)) {
                this.indexHeicFile(f);
            }
        }
    }

    private indexHeicFile(f: TFile) {
        const lowerPath = f.path.toLowerCase();
        this.heicByPath.set(lowerPath, f);
        const slash = lowerPath.lastIndexOf('/');
        const name = slash >= 0 ? lowerPath.slice(slash + 1) : lowerPath;
        let list = this.heicByName.get(name);
        if (!list) {
            list = [];
            this.heicByName.set(name, list);
        }
        if (!list.includes(f)) list.push(f);
    }

    private unindexHeicPath(path: string) {
        const lowerPath = path.toLowerCase();
        const existing = this.heicByPath.get(lowerPath);
        this.heicByPath.delete(lowerPath);
        const slash = lowerPath.lastIndexOf('/');
        const name = slash >= 0 ? lowerPath.slice(slash + 1) : lowerPath;
        const list = this.heicByName.get(name);
        if (list) {
            const next = list.filter(item => item !== existing && item.path.toLowerCase() !== lowerPath);
            if (next.length > 0) this.heicByName.set(name, next);
            else this.heicByName.delete(name);
        }
    }

    private resolveHeicFile(src: string): TFile | null {
        const activeFile = this.app.workspace.getActiveFile();
        const sourcePath = activeFile ? activeFile.path : '';
        const direct = this.app.metadataCache.getFirstLinkpathDest(src, sourcePath);
        if (direct instanceof TFile) return direct;

        // Strip leading ../ or ./ for relative paths rendered in custom views (e.g. Thino/Memos) without an active file.
        const cleaned = decodeURIComponent(src).replace(/^(?:\.\.\/|\.\/)+/, '');
        const byCleaned = this.app.metadataCache.getFirstLinkpathDest(cleaned, sourcePath);
        if (byCleaned instanceof TFile) return byCleaned;

        // O(1) lookup via HEIC-only index (avoids scanning the entire vault on every embed during startup).
        this.ensureHeicIndex();
        const lowerCleaned = cleaned.toLowerCase();
        const exact = this.heicByPath.get(lowerCleaned);
        if (exact) return exact;

        const slash = lowerCleaned.lastIndexOf('/');
        const baseName = slash >= 0 ? lowerCleaned.slice(slash + 1) : lowerCleaned;
        const candidates = this.heicByName.get(baseName);
        if (candidates) {
            for (const f of candidates) {
                const p = f.path.toLowerCase();
                if (p === lowerCleaned || p.endsWith('/' + lowerCleaned)) {
                    return f;
                }
            }
        }
        return null;
    }

    private ensureRendered(embed: HTMLElement, src: string): boolean {
        if (this.processedEmbeds.has(embed) && embed.querySelector('.heic-own')) return true;

        const file = this.resolveHeicFile(src);
        if (!file) return false;

        const key = this.cacheKey(file);
        if (this.pendingImageSwaps.has(embed) && embed.getAttribute('data-heic-key') === key) {
            return true;
        }
        this.processedEmbeds.add(embed);
        embed.setAttribute('data-heic-key', key);
        // Remove any stale cloned .heic-own placeholders left over from framework innerHTML copies.
        embed.querySelectorAll('.heic-own').forEach(node => node.remove());

        // 1. Hot memory cache hit -> instant <img>.
        const cached = this.cache.get(key);
        if (cached) {
            this.debugLog('ensure:cache', file.name);
            this.remember(key, cached);
            this.showCachedImage(embed, file, cached, src);
            return true;
        }

        // 2. Active decode job for this exact file version -> instant zero-flash handoff / join!
        const activeJob = this.activeJobs.get(key);
        if (activeJob) {
            if (activeJob.fullCanvas) {
                this.debugLog('ensure:job-full', file.name);
                const clone = this.createDisplayCanvas(
                    embed,
                    file,
                    src,
                    activeJob.fullW,
                    activeJob.fullH,
                    activeJob.downscaled,
                    activeJob.hasAlpha,
                    key,
                    true,
                    false
                );
                const cloneCtx = clone.getContext('2d');
                if (cloneCtx) {
                    cloneCtx.drawImage(activeJob.fullCanvas, 0, 0);
                    clone.setAttribute('data-heic-painted', 'full');
                    this.applyHeicInvert(clone);
                    return true;
                }
                clone.remove();
            }

            if (activeJob.previewCanvas) {
                this.debugLog('ensure:job-prev', file.name);
                const previewClone = this.createDisplayCanvas(
                    embed,
                    file,
                    src,
                    activeJob.previewW,
                    activeJob.previewH,
                    true,
                    false,
                    key,
                    true,
                    true,
                    activeJob.previewCanvas.width,
                    activeJob.previewCanvas.height
                );
                const previewCtx = previewClone.getContext('2d');
                if (previewCtx) {
                    previewCtx.drawImage(activeJob.previewCanvas, 0, 0);
                    this.applyHeicInvert(previewClone);
                    activeJob.targets.set(embed, {
                        embed,
                        placeholder: previewClone,
                        src,
                        mountedCanvas: previewClone,
                        paintedFull: false
                    });
                    return true;
                }
                previewClone.remove();
            }

            // Job is still reading initial bytes; join its target list so this embed immediately
            // receives both the Exif preview AND the final canvas the millisecond they arrive.
            this.debugLog('ensure:job-join', file.name);
            const embedSize = readEmbedSize(embed);
            const placeholder = embed.createEl('div', {
                text: '',
                cls: 'heic-own heic-placeholder'
            });
            stylePlaceholder(placeholder, false, embedSize);
            window.setTimeout(() => {
                if (placeholder.isConnected && !placeholder.textContent) {
                    placeholder.setText(getMessages().decodingHeic);
                }
            }, 250);
            activeJob.targets.set(embed, {
                embed,
                placeholder,
                src,
                mountedCanvas: null,
                paintedFull: false
            });
            return true;
        }

        // 3. No active job yet: mount clean empty box (only show "Decoding HEIC…" if still waiting
        // after 250ms so fast Exif previews appear directly with zero text flashes).
        const embedSize = readEmbedSize(embed);
        const placeholder = embed.createEl('div', {
            text: '',
            cls: 'heic-own heic-placeholder'
        });
        stylePlaceholder(placeholder, false, embedSize);

        const obsEntry: ObservedEmbed = {
            embed,
            file,
            src,
            placeholder,
            started: false
        };

        const armDelayedLabel = () => {
            window.setTimeout(() => {
                if (placeholder.isConnected && !placeholder.textContent) {
                    placeholder.setText(getMessages().decodingHeic);
                }
            }, 250);
        };

        // Synchronous first-screen fast path only when layout has actually resolved inside/near
        // the viewport. 0x0 elements (collapsed callouts, hidden tabs, offscreen deferred layouts)
        // go through IntersectionObserver so they cannot starve visible images.
        const rect = placeholder.getBoundingClientRect();
        const vh = activeWindow?.innerHeight || window.innerHeight || 900;
        const hasBox = rect.width > 0 || rect.height > 0;
        if (hasBox && rect.bottom >= -1000 && rect.top <= vh + 1000 && this.isElementVisible(placeholder)) {
            obsEntry.started = true;
            this.debugLog('ensure:start-sync', file.name);
            armDelayedLabel();
            void this.startOrJoinDecode(obsEntry);
            return true;
        }

        this.observedMap.set(placeholder, obsEntry);
        this.intersectionObserver?.observe(placeholder);
        return true;
    }

    private handleIntersections(entries: IntersectionObserverEntry[]) {
        // Sort newly visible items top-to-bottom so the top image gets first crack at I/O & workers.
        const visible = entries
            .filter(e => e.isIntersecting)
            .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);

        for (const ioEntry of visible) {
            const item = this.observedMap.get(ioEntry.target);
            if (!item || item.started) continue;
            item.started = true;
            this.intersectionObserver?.unobserve(ioEntry.target);
            const ph = item.placeholder;
            window.setTimeout(() => {
                if (ph.isConnected && !ph.textContent) {
                    ph.setText(getMessages().decodingHeic);
                }
            }, 250);
            this.debugLog('ensure:start-io', item.file.name);
            void this.startOrJoinDecode(item);
        }
    }

    private async readFileBinaryOnce(
        file: TFile,
        onHead?: (headBuf: ArrayBuffer) => void
    ): Promise<ArrayBuffer> {
        const HEAD_BYTES = 131072; // 128KB covers meta + Exif JPEG thumbnail at start of HEIC

        // Single streaming read via the Vault resource URL (works on desktop & mobile).
        // When streaming with onHead, fire the 128KB Exif preview callback as soon as the first 128KB
        // arrives — zero extra HTTP requests and instant preview even before an 8-12MB HEIC finishes reading.
        try {
            const resourceUrl = this.app.vault.getResourcePath(file);
            if (resourceUrl) {
                const res = await fetch(resourceUrl);
                if (res.ok) {
                    if (onHead && file.stat.size > 256 * 1024 && res.body && typeof res.body.getReader === 'function') {
                        const reader = res.body.getReader();
                        const chunks: Uint8Array[] = [];
                        let total = 0;
                        let headFired = false;
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            if (value && value.byteLength > 0) {
                                chunks.push(value);
                                total += value.byteLength;
                                if (!headFired && total >= HEAD_BYTES) {
                                    headFired = true;
                                    const head = new Uint8Array(HEAD_BYTES);
                                    let pos = 0;
                                    for (const c of chunks) {
                                        const take = Math.min(c.byteLength, HEAD_BYTES - pos);
                                        head.set(c.subarray(0, take), pos);
                                        pos += take;
                                        if (pos >= HEAD_BYTES) break;
                                    }
                                    try {
                                        onHead(head.buffer);
                                    } catch {
                                        // Ignore preview callback errors.
                                    }
                                }
                            }
                        }
                        if (total > 0) {
                            if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
                                return chunks[0].buffer;
                            }
                            const out = new Uint8Array(total);
                            let offset = 0;
                            for (const c of chunks) {
                                out.set(c, offset);
                                offset += c.byteLength;
                            }
                            return out.buffer;
                        }
                    } else {
                        const buf = await res.arrayBuffer();
                        if (buf.byteLength > 0) {
                            return buf;
                        }
                    }
                }
            }
        } catch {
            // Fall back to Obsidian's vault.readBinary.
        }
        return await this.app.vault.readBinary(file);
    }

    private async readFileBinaryFast(
        file: TFile,
        onHead?: (headBuf: ArrayBuffer) => void
    ): Promise<ArrayBuffer> {
        // Guard against reading a freshly pasted/uploaded/synced HEIC mid-write (which truncates
        // bottom-row tiles at the end of mdat and produces green stripes at the bottom of the image).
        let buf = await this.readFileBinaryOnce(file, onHead);
        const isFresh = Date.now() - file.stat.mtime < 5000;
        if (isFresh && (buf.byteLength < file.stat.size || !parseHeicForWebCodecs(buf))) {
            for (let attempt = 0; attempt < 3; attempt++) {
                await new Promise<void>(resolve => window.setTimeout(resolve, 150));
                const next = await this.readFileBinaryOnce(file);
                if (next.byteLength >= buf.byteLength) {
                    buf = next;
                }
                if (buf.byteLength >= file.stat.size && parseHeicForWebCodecs(buf)) {
                    break;
                }
            }
        }
        return buf;
    }

    private async readFileHeadOnce(file: TFile, maxBytes = 131072): Promise<ArrayBuffer> {
        try {
            const resourceUrl = this.app.vault.getResourcePath(file);
            if (resourceUrl) {
                const res = await fetch(resourceUrl);
                if (res.ok && res.body && typeof res.body.getReader === 'function') {
                    const reader = res.body.getReader();
                    const chunks: Uint8Array[] = [];
                    let total = 0;
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            if (value && value.byteLength > 0) {
                                chunks.push(value);
                                total += value.byteLength;
                                if (total >= maxBytes) {
                                    void reader.cancel().catch(() => {});
                                    break;
                                }
                            }
                        }
                    } finally {
                        try { reader.releaseLock(); } catch { /* ignore */ }
                    }
                    if (total > 0) {
                        const outLen = Math.min(total, maxBytes);
                        const out = new Uint8Array(outLen);
                        let pos = 0;
                        for (const c of chunks) {
                            const take = Math.min(c.byteLength, outLen - pos);
                            out.set(c.subarray(0, take), pos);
                            pos += take;
                            if (pos >= outLen) break;
                        }
                        return out.buffer;
                    }
                } else if (res.ok) {
                    const buf = await res.arrayBuffer();
                    return buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf;
                }
            }
        } catch {
            // Fall back to Obsidian's vault.readBinary.
        }
        const buf = await this.app.vault.readBinary(file);
        return buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf;
    }

    private readBinaryPrefetched(
        file: TFile,
        onHead?: (headBuf: ArrayBuffer) => void
    ): Promise<ArrayBuffer> {
        const key = this.cacheKey(file);
        const existing = this.readPrefetch.get(key);
        if (existing) return existing;

        const task = this.readFileBinaryFast(file, onHead);
        this.readPrefetch.set(key, task);
        void task.finally(() => {
            if (this.unloaded) {
                if (this.readPrefetch.get(key) === task) {
                    this.readPrefetch.delete(key);
                }
                return;
            }
            // Keep briefly for same-frame concurrent callers, then release raw buffer promptly.
            const timer = window.setTimeout(() => {
                this.readPrefetchTimers.delete(timer);
                if (this.readPrefetch.get(key) === task) {
                    this.readPrefetch.delete(key);
                }
            }, 250);
            this.readPrefetchTimers.add(timer);
        });
        return task;
    }

    private broadcastPreview(
        job: ActiveDecodeJob,
        sourceCanvas: HTMLCanvasElement,
        width: number,
        height: number
    ) {
        if (job.fullCanvas || this.unloaded) return;
        job.previewCanvas = sourceCanvas;
        job.previewW = width;
        job.previewH = height;
        this.debugLog('preview-ready', `${job.file.name} targets=${job.targets.size}`);

        let primaryUsed = false;
        for (const target of job.targets.values()) {
            if (!target.embed.isConnected || target.paintedFull || target.mountedCanvas) continue;
            let mountEl: HTMLCanvasElement;
            if (!primaryUsed && !sourceCanvas.isConnected) {
                primaryUsed = true;
                this.configureDisplayCanvas(sourceCanvas, target.embed, job.file, target.src, width, height, true, false, job.key, true);
                mountEl = sourceCanvas;
            } else {
                const clone = this.createDisplayCanvas(target.embed, job.file, target.src, width, height, true, false, job.key, false, true, sourceCanvas.width, sourceCanvas.height);
                const cloneCtx = clone.getContext('2d');
                if (!cloneCtx) continue;
                cloneCtx.drawImage(sourceCanvas, 0, 0);
                this.applyHeicInvert(clone);
                mountEl = clone;
            }
            target.mountedCanvas = mountEl;
            this.mountDisplayCanvas(target.embed, target.placeholder, mountEl);
        }
    }

    private broadcastFull(
        job: ActiveDecodeJob,
        sourceCanvas: HTMLCanvasElement,
        width: number,
        height: number,
        downscaled: boolean,
        hasAlpha: boolean
    ) {
        if (this.unloaded) return;
        job.fullCanvas = sourceCanvas;
        job.fullW = width;
        job.fullH = height;
        job.downscaled = downscaled;
        job.hasAlpha = hasAlpha;
        this.debugLog('full-ready', `${job.file.name} targets=${job.targets.size}`);

        let primaryUsed = false;
        for (const target of job.targets.values()) {
            if (!target.embed.isConnected || target.paintedFull) continue;
            let mountEl: HTMLCanvasElement;
            if (!primaryUsed && !sourceCanvas.isConnected) {
                primaryUsed = true;
                this.configureDisplayCanvas(sourceCanvas, target.embed, job.file, target.src, width, height, downscaled, hasAlpha, job.key, false);
                mountEl = sourceCanvas;
            } else {
                const clone = this.createDisplayCanvas(target.embed, job.file, target.src, width, height, downscaled, hasAlpha, job.key, false, false);
                const cloneCtx = clone.getContext('2d');
                if (!cloneCtx) continue;
                cloneCtx.drawImage(sourceCanvas, 0, 0);
                this.applyHeicInvert(clone);
                mountEl = clone;
            }
            mountEl.setAttribute('data-heic-painted', 'full');
            const oldMounted = target.mountedCanvas && target.mountedCanvas.isConnected ? target.mountedCanvas : null;
            const toReplace = oldMounted ?? target.placeholder;
            this.mountDisplayCanvas(target.embed, toReplace, mountEl);
            if (oldMounted && oldMounted !== mountEl) {
                oldMounted.remove();
                resetCanvasSize(oldMounted);
            }
            if (target.placeholder.isConnected && target.placeholder !== mountEl) {
                target.placeholder.remove();
            }
            target.mountedCanvas = mountEl;
            target.paintedFull = true;
        }
        if (job.previewCanvas && job.previewCanvas !== sourceCanvas) {
            resetCanvasSize(job.previewCanvas);
            job.previewCanvas = null;
        }
    }

    private async buildExifPreviewForJob(job: ActiveDecodeJob, exif: ExifJpegPreview): Promise<void> {
        if (job.fullCanvas || job.previewCanvas || this.unloaded) return;
        const srcW = exif.displayWidth > 0 ? exif.displayWidth : exif.thumbWidth;
        const srcH = exif.displayHeight > 0 ? exif.displayHeight : exif.thumbHeight;
        const { targetW, targetH } = computeTargetSize(srcW, srcH, INLINE_MAX_DIMENSION);
        const previewSize = computeTargetSize(targetW, targetH, 480);
        const previewW = previewSize.targetW;
        const previewH = previewSize.targetH;

        const blob = new Blob([exif.jpeg], { type: 'image/jpeg' });
        let bmp: ImageBitmap | null = null;
        try {
            if (typeof createImageBitmap === 'function') {
                bmp = await createImageBitmap(blob);
            }
        } catch {
            bmp = null;
        }
        if (!bmp) return;
        if (job.fullCanvas || job.previewCanvas || this.unloaded) {
            bmp.close();
            return;
        }

        const preview = activeDocument.createElement('canvas');
        preview.width = previewW;
        preview.height = previewH;
        const ctx = preview.getContext('2d');
        if (!ctx) {
            bmp.close();
            resetCanvasSize(preview);
            return;
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'medium';

        // If the Exif thumbnail orientation differs from the primary image's irot display aspect, rotate it to match.
        const primaryPortrait = srcH > srcW;
        const thumbPortrait = bmp.height > bmp.width;
        const needsPrimaryRot = exif.rotationCCW !== 0 && primaryPortrait !== thumbPortrait;
        if (needsPrimaryRot || exif.mirrorAxis !== null) {
            ctx.save();
            ctx.translate(previewW / 2, previewH / 2);
            if (exif.mirrorAxis === 0) ctx.scale(1, -1);
            else if (exif.mirrorAxis === 1) ctx.scale(-1, 1);
            if (needsPrimaryRot) ctx.rotate((-exif.rotationCCW * Math.PI) / 180);
            const swap = needsPrimaryRot && (exif.rotationCCW === 90 || exif.rotationCCW === 270);
            const dw = swap ? previewH : previewW;
            const dh = swap ? previewW : previewH;
            ctx.drawImage(bmp, -dw / 2, -dh / 2, dw, dh);
            ctx.restore();
        } else {
            ctx.drawImage(bmp, 0, 0, previewW, previewH);
        }
        bmp.close();

        this.broadcastPreview(job, preview, targetW, targetH);
    }

    /* ---- Live zero-encode-first-paint rendering pipeline ------------------- */

    private async startOrJoinDecode(item: ObservedEmbed) {
        const { embed, file, src, placeholder } = item;
        const key = this.cacheKey(file);

        // Re-check cache in case another embed finished while this item was queued in IO.
        const cached = this.cache.get(key);
        if (cached) {
            placeholder.remove();
            this.remember(key, cached);
            this.showCachedImage(embed, file, cached, src);
            return;
        }

        // If a job is already running for this file version, join it (instant handoff if already painted).
        const existingJob = this.activeJobs.get(key);
        if (existingJob) {
            const target: LiveTarget = {
                embed,
                placeholder,
                src,
                mountedCanvas: null,
                paintedFull: false
            };
            existingJob.targets.set(embed, target);
            if (existingJob.fullCanvas) {
                this.broadcastFull(
                    existingJob,
                    existingJob.fullCanvas,
                    existingJob.fullW,
                    existingJob.fullH,
                    existingJob.downscaled,
                    existingJob.hasAlpha
                );
            } else if (existingJob.previewCanvas) {
                this.broadcastPreview(existingJob, existingJob.previewCanvas, existingJob.previewW, existingJob.previewH);
            }
            return;
        }

        const targets = new Map<HTMLElement, LiveTarget>([
            [embed, { embed, placeholder, src, mountedCanvas: null, paintedFull: false }]
        ]);

        const getPriority = () => {
            let best = Number.POSITIVE_INFINITY;
            for (const t of targets.values()) {
                const p = viewportPriorityFor(t.embed);
                if (p < best) best = p;
            }
            return Number.isFinite(best) ? best : 0;
        };
        // Never cancel an already-started decode due to transient DOM detaches or tab animations:
        // cancelling mid-decode throws away finished work, flashes a second "Decoding HEIC…" box,
        // and triggers a duplicate decode. Only abort on plugin unload.
        const isCancelled = () => this.unloaded;
        const maxDimension = INLINE_MAX_DIMENSION;
        const fileKey = key;

        const job: ActiveDecodeJob = {
            key,
            file,
            targets,
            previewCanvas: null,
            previewW: 0,
            previewH: 0,
            fullCanvas: null,
            fullW: 0,
            fullH: 0,
            downscaled: false,
            hasAlpha: false,
            promise: Promise.resolve(null as unknown as DecodedEntry)
        };
        let exifStarted = false;
        const triggerExifFrom = (buf: ArrayBuffer) => {
            if (exifStarted || job.fullCanvas || job.previewCanvas || this.unloaded) return;
            const exif = extractExifJpegThumbnail(buf);
            if (exif) {
                exifStarted = true;
                void this.buildExifPreviewForJob(job, exif);
            }
        };

        const task = (async (): Promise<DecodedEntry> => {
            // Single streaming read fires triggerExifFrom as soon as the first 128KB arrives.
            const fullReadPromise = this.readBinaryPrefetched(file, triggerExifFrom);

            const buffer = await fullReadPromise;
            if (isCancelled()) throw new JobCancelledError();

            // Fallback Exif preview if file was <=256KB or stream callback didn't run.
            triggerExifFrom(buffer);

            // Parse container once in pure JS (<1ms): serves both WebCodecs capability pre-check
            // AND fast-path tiling metadata (skipping the serial WASM inspect round-trip!).
            const parsed = parseHeicForWebCodecs(buffer);
            const webCodecsSupported = parsed !== null
                && this.webCodecs.isAvailable()
                && await this.webCodecs.isConfigSupported(parsed);
            if (isCancelled()) throw new JobCancelledError();

            const colorSpace: HeicColorSpace = parsed?.colorSpace ?? 'srgb';
            const hdrTransfer: HeicHdrTransfer = parsed?.hdrTransfer ?? 'none';

            // On mobile Android WebView, GPU-direct WebGL2 + main-thread <canvas> avoids the 11MB buffer
            // copy and Worker OffscreenCanvas readback. On desktop, keep WebCodecs in the worker.
            const useWebCodecsWorker = !Platform.isMobileApp && this.webCodecsWorker.isSupported();

            // Fast path 0a: Desktop WebCodecs hardware HEVC decoder inside dedicated Worker + OffscreenCanvas.
            if (webCodecsSupported && useWebCodecsWorker) {
                const hwRes = await this.webCodecsWorker.decode(buffer, maxDimension, isCancelled);
                if (isCancelled()) {
                    hwRes?.bitmap.close();
                    throw new JobCancelledError();
                }
                if (hwRes) {
                    const hwCanvas = activeDocument.createElement('canvas');
                    try {
                        hwCanvas.width = hwRes.width;
                        hwCanvas.height = hwRes.height;
                        const hwCtx = get2DContext(hwCanvas, hwRes.colorSpace);
                        if (hwCtx) {
                            hwCtx.drawImage(hwRes.bitmap, 0, 0);
                            hwRes.bitmap.close();
                            job.engine = 'webcodecs';
                            this.broadcastFull(job, hwCanvas, hwRes.width, hwRes.height, hwRes.downscaled, false);
                            return await this.finalizeCanvasToCache(hwCanvas, key, hwRes.width, hwRes.height, hwRes.downscaled, false, 'webcodecs');
                        }
                        hwRes.bitmap.close();
                    } finally {
                        if (!hwCanvas.isConnected) resetCanvasSize(hwCanvas);
                    }
                }
            }

            // Fast path 0b: GPU-direct WebCodecs hardware decoder with WebGL2 tile compositor (default on mobile).
            if (webCodecsSupported && parsed && !useWebCodecsWorker) {
                const { targetW, targetH, downscaled } = computeTargetSize(parsed.displayWidth, parsed.displayHeight, maxDimension);
                const hwCanvas = activeDocument.createElement('canvas');
                try {
                    hwCanvas.width = targetW;
                    hwCanvas.height = targetH;
                    const hwCtx = get2DContext(hwCanvas, colorSpace);
                    if (hwCtx) {
                        // Instant ~20ms progressive preview from embedded HEVC thmb (only if Exif JPEG preview didn't run).
                        if (parsed.isGrid && parsed.thumbnail && !job.previewCanvas && !exifStarted) {
                            const previewSize = computeTargetSize(targetW, targetH, 480);
                            const preview = activeDocument.createElement('canvas');
                            preview.width = previewSize.targetW;
                            preview.height = previewSize.targetH;
                            const previewCtx = get2DContext(preview, colorSpace);
                            if (previewCtx) {
                                void this.webCodecs.decodeThumbnailToCanvas(
                                    buffer,
                                    parsed,
                                    previewCtx,
                                    previewSize.targetW,
                                    previewSize.targetH,
                                    () => Boolean(job.fullCanvas || job.previewCanvas || isCancelled())
                                ).then(ok => {
                                    if (ok && !job.fullCanvas && !job.previewCanvas && !isCancelled()) {
                                        this.broadcastPreview(job, preview, targetW, targetH);
                                    } else {
                                        resetCanvasSize(preview);
                                    }
                                }).catch(() => resetCanvasSize(preview));
                            } else {
                                resetCanvasSize(preview);
                            }
                        }

                        try {
                            const hwOk = await this.webCodecs.decodeToCanvas(
                                buffer,
                                parsed,
                                hwCtx,
                                targetW,
                                targetH,
                                isCancelled
                            );
                            if (isCancelled()) throw new JobCancelledError();
                            if (hwOk) {
                                job.engine = 'webcodecs';
                                this.broadcastFull(job, hwCanvas, targetW, targetH, downscaled, false);
                                return await this.finalizeCanvasToCache(hwCanvas, key, targetW, targetH, downscaled, false, 'webcodecs');
                            }
                        } catch (err) {
                            if (err instanceof JobCancelledError) throw err;
                            // Fall through seamlessly to SIMD128 WASM + WebGL2.
                        }
                    }
                } finally {
                    if (!hwCanvas.isConnected) resetCanvasSize(hwCanvas);
                }
            }

            // Fast metadata path: for unrotated opaque HEVC grid photos, reuse the <1ms pure-JS container
            // parse directly to skip the serial WASM inspect round-trip.
            let info: InspectResult;
            if (
                parsed &&
                parsed.isGrid &&
                parsed.rotationCCW === 0 &&
                parsed.mirrorAxis === null
            ) {
                info = {
                    width: parsed.rawWidth,
                    height: parsed.rawHeight,
                    hasAlpha: false,
                    lumaBits: parsed.lumaBits,
                    hasThumbnail: parsed.thumbnail !== null,
                    thumbW: parsed.thumbnail?.displayWidth ?? 0,
                    thumbH: parsed.thumbnail?.displayHeight ?? 0,
                    tiling: {
                        numCols: parsed.cols,
                        numRows: parsed.rows,
                        tileW: parsed.tileWidth,
                        tileH: parsed.tileHeight,
                        imgW: parsed.rawWidth,
                        imgH: parsed.rawHeight
                    }
                };
            } else {
                info = await this.pool.inspect(fileKey, buffer, getPriority);
                if (isCancelled()) throw new JobCancelledError();
            }

            const { targetW, targetH, downscaled } = computeTargetSize(info.width, info.height, maxDimension);

            // Prepare detached <canvas> so all rows/tiles finish before mounting (whole image appears at once).
            const canvas = activeDocument.createElement('canvas');
            canvas.width = targetW;
            canvas.height = targetH;
            try {
                const ctx = get2DContext(canvas, colorSpace);
                if (!ctx) throw new Error('no 2d canvas context');

                // Fast path B: Parallel 1-row work-stealing Grid-Tile decoding (with WebGL2 YUV420 GPU shader on 8-bit opaque photos).
                let tiledSuccess = false;
                if (info.tiling && typeof OffscreenCanvas !== 'undefined') {
                    if (info.hasThumbnail && !job.previewCanvas && !exifStarted) {
                        const previewSize = computeTargetSize(targetW, targetH, 480);
                        const preview = activeDocument.createElement('canvas');
                        preview.width = previewSize.targetW;
                        preview.height = previewSize.targetH;
                        const previewCtx = get2DContext(preview, colorSpace);
                        if (previewCtx) {
                            void this.pool.decodeThumbnail(
                                fileKey,
                                buffer,
                                Math.min(512, maxDimension),
                                () => getPriority() - 500,
                                () => Boolean(job.fullCanvas || job.previewCanvas || isCancelled())
                            ).then(thumbOut => {
                                if (job.fullCanvas || job.previewCanvas || isCancelled()) {
                                    thumbOut.bitmap?.close();
                                    resetCanvasSize(preview);
                                    return;
                                }
                                this.drawOutputToCanvas(previewCtx, thumbOut, previewSize.targetW, previewSize.targetH);
                                this.broadcastPreview(job, preview, targetW, targetH);
                            }).catch(() => resetCanvasSize(preview));
                        } else {
                            resetCanvasSize(preview);
                        }
                    }

                    try {
                        await this.pool.decodeTiledParallel(
                            fileKey,
                            buffer,
                            info.tiling,
                            info.hasAlpha,
                            info.lumaBits,
                            targetW,
                            targetH,
                            getPriority,
                            isCancelled,
                            slice => {
                                ctx.drawImage(slice.bitmap, 0, slice.dstY, targetW, slice.sliceH);
                                slice.bitmap.close();
                            },
                            hdrTransfer,
                            colorSpace
                        );
                        job.engine = 'wasm';
                        this.broadcastFull(job, canvas, targetW, targetH, downscaled, info.hasAlpha);
                        tiledSuccess = true;
                    } catch (err) {
                        if (err instanceof JobCancelledError) throw err;
                        // Fall back to whole-image decode if tile decoding fails on an unusual HEIC.
                    }
                }

                // Fast path C: Whole-image decode -> createImageBitmap resize -> atomic canvas mount.
                if (!tiledSuccess) {
                    const out = await this.pool.decodeFull(
                        fileKey,
                        buffer,
                        maxDimension,
                        info.hasAlpha,
                        getPriority,
                        isCancelled,
                        hdrTransfer,
                        colorSpace
                    );
                    if (out.kind === 'blob' && out.blob) {
                        const entry: DecodedEntry = {
                            url: URL.createObjectURL(out.blob),
                            width: out.width,
                            height: out.height,
                            downscaled,
                            hasAlpha: info.hasAlpha,
                            inlineBytes: estimateCachedEntryBytes(out.blob.size, out.width, out.height),
                            engine: 'wasm'
                        };
                        this.remember(key, entry);
                        this.replaceMountedCanvasesWithCached(key, entry);
                        return entry;
                    }
                    this.drawOutputToCanvas(ctx, out, targetW, targetH);
                    job.engine = 'wasm';
                    this.broadcastFull(job, canvas, targetW, targetH, downscaled, info.hasAlpha);
                }

                // Encode to compact JPEG (opaque) or WebP (alpha) off-main-thread in idle time for in-memory LRU cache.
                job.engine = 'wasm';
                return await this.finalizeCanvasToCache(canvas, key, targetW, targetH, downscaled, info.hasAlpha, 'wasm');
            } finally {
                if (!canvas.isConnected) resetCanvasSize(canvas);
            }
        })();

        job.promise = task;
        this.activeJobs.set(key, job);
        void task.finally(() => {
            if (this.activeJobs.get(key) === job) {
                this.activeJobs.delete(key);
            }
            // Never leave large detached backing stores alive on failure or fallback paths.
            if (job.previewCanvas && !job.previewCanvas.isConnected) {
                resetCanvasSize(job.previewCanvas);
                job.previewCanvas = null;
            }
            if (job.fullCanvas && !job.fullCanvas.isConnected) {
                resetCanvasSize(job.fullCanvas);
                job.fullCanvas = null;
            }
            for (const t of job.targets.values()) {
                if (t.mountedCanvas && (!t.mountedCanvas.isConnected || !t.embed.isConnected)) {
                    t.mountedCanvas.remove();
                    resetCanvasSize(t.mountedCanvas);
                    t.mountedCanvas = null;
                }
            }
        });

        try {
            await task;
        } catch (err: unknown) {
            if (err instanceof JobCancelledError) return;
            for (const t of job.targets.values()) {
                if (t.embed.isConnected && !t.paintedFull) {
                    const el = t.mountedCanvas && t.mountedCanvas.isConnected ? t.mountedCanvas : t.placeholder;
                    if (el.tagName === 'DIV') {
                        this.showPlaceholderError(el, t.src, err);
                    }
                }
            }
        }
    }

    private drawOutputToCanvas(
        ctx: CanvasRenderingContext2D,
        out: DecodedOutput,
        targetW: number,
        targetH: number
    ) {
        if (out.kind === 'bitmap' && out.bitmap) {
            ctx.drawImage(out.bitmap, 0, 0, targetW, targetH);
            out.bitmap.close();
            return;
        }
        if (out.kind === 'rgba' && out.rgba) {
            const tmp = activeDocument.createElement('canvas');
            try {
                tmp.width = out.width;
                tmp.height = out.height;
                const tmpCtx = tmp.getContext('2d');
                if (tmpCtx) {
                    tmpCtx.putImageData(new ImageData(new Uint8ClampedArray(out.rgba), out.width, out.height), 0, 0);
                    ctx.imageSmoothingEnabled = true;
                    ctx.imageSmoothingQuality = 'medium';
                    ctx.drawImage(tmp, 0, 0, targetW, targetH);
                }
            } finally {
                resetCanvasSize(tmp);
            }
        }
    }

    private async encodeCanvasOffMainThread(canvas: HTMLCanvasElement, hasAlpha: boolean): Promise<Blob> {
        if (this.pool.hasActiveWorkers() && typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
            try {
                const bmp = await createImageBitmap(canvas);
                return await this.pool.encodeBitmap(bmp, hasAlpha);
            } catch {
                // Fall back to main-thread canvas.toBlob.
            }
        }
        return await canvasToBlob(canvas, hasAlpha);
    }

    private finalizeCanvasToCache(
        canvas: HTMLCanvasElement,
        cacheKey: string,
        width: number,
        height: number,
        downscaled: boolean,
        hasAlpha: boolean,
        engine?: LightboxDecodeEngine
    ): Promise<DecodedEntry> {
        return new Promise((resolve, reject) => {
            scheduleIdle(() => {
                if (this.unloaded) {
                    reject(new JobCancelledError());
                    return;
                }
                this.encodeCanvasOffMainThread(canvas, hasAlpha)
                    .then(blob => {
                        if (this.unloaded) {
                            reject(new JobCancelledError());
                            return;
                        }
                        const entry: DecodedEntry = {
                            url: URL.createObjectURL(blob),
                            width,
                            height,
                            downscaled,
                            hasAlpha,
                            inlineBytes: estimateCachedEntryBytes(blob.size, width, height),
                            engine
                        };
                        this.remember(cacheKey, entry);
                        this.replaceMountedCanvasesWithCached(cacheKey, entry);
                        resolve(entry);
                    })
                    .catch(err => {
                        reject(err instanceof Error ? err : new Error(String(err)));
                    });
            }, 250);
        });
    }

    private replaceMountedCanvasesWithCached(cacheKey: string, entry: DecodedEntry) {
        const job = this.activeJobs.get(cacheKey);
        if (!job) return;
        for (const target of job.targets.values()) {
            if (!target.embed.isConnected) {
                if (target.mountedCanvas) {
                    target.mountedCanvas.remove();
                    resetCanvasSize(target.mountedCanvas);
                    target.mountedCanvas = null;
                }
                continue;
            }
            const oldCanvas = target.mountedCanvas && target.mountedCanvas.isConnected ? target.mountedCanvas : null;
            if (target.mountedCanvas && !oldCanvas) resetCanvasSize(target.mountedCanvas);
            const replaceEl = oldCanvas ?? target.placeholder;
            this.showCachedImage(target.embed, job.file, entry, target.src, replaceEl);
            // oldCanvas is reset inside showCachedImage right after the decoded <img> replaces it.
            if (target.mountedCanvas && target.mountedCanvas !== oldCanvas) {
                target.mountedCanvas.remove();
                resetCanvasSize(target.mountedCanvas);
            }
            if (target.placeholder.isConnected && target.placeholder !== replaceEl) {
                target.placeholder.remove();
            }
            target.mountedCanvas = null;
            target.paintedFull = true;
        }
        for (const c of [job.previewCanvas, job.fullCanvas]) {
            if (c && !c.isConnected) resetCanvasSize(c);
        }
        job.previewCanvas = null;
        job.fullCanvas = null;
    }

    private async openLightboxForHeicCanvas(
        embed: HTMLElement,
        canvas: HTMLCanvasElement,
        file: TFile,
        width: number,
        height: number,
        downscaled: boolean,
        hasAlpha: boolean,
        cacheKey: string
    ) {
        const cached = this.cache.get(cacheKey);
        if (cached) {
            this.openLightboxForHeic(embed, file, cached);
            return;
        }

        if (canvas.getAttribute('data-heic-painted') !== 'full') {
            // If full decode already finished onto job.fullCanvas, use the sharp canvas directly.
            const job = this.activeJobs.get(cacheKey);
            if (job?.fullCanvas) {
                const blob = await canvasToBlob(job.fullCanvas, job.hasAlpha);
                const entry: DecodedEntry = {
                    url: URL.createObjectURL(blob),
                    width: job.fullW,
                    height: job.fullH,
                    downscaled: job.downscaled,
                    hasAlpha: job.hasAlpha,
                    inlineBytes: estimateCachedEntryBytes(blob.size, job.fullW, job.fullH),
                    engine: job.engine
                };
                this.remember(cacheKey, entry);
                this.openLightboxForHeic(embed, file, entry);
                return;
            }

            // Still showing blurry EXIF/thmb preview: NEVER cache it; pass as temporary previewUrl
            // so the lightbox opens immediately and upgrades seamlessly as soon as full decode finishes.
            let previewUrl: string | undefined;
            try {
                const previewBlob = await canvasToBlob(canvas, false);
                previewUrl = URL.createObjectURL(previewBlob);
            } catch {
                previewUrl = undefined;
            }
            this.openLightboxForHeicPreview(embed, file, previewUrl);
            return;
        }

        // Full sharp canvas (1600px) waiting for idle blob encode: encode immediately and cache.
        const blob = await canvasToBlob(canvas, hasAlpha);
        const entry: DecodedEntry = {
            url: URL.createObjectURL(blob),
            width,
            height,
            downscaled,
            hasAlpha,
            inlineBytes: estimateCachedEntryBytes(blob.size, width, height),
            engine: this.activeJobs.get(cacheKey)?.engine
        };
        this.remember(cacheKey, entry);
        this.openLightboxForHeic(embed, file, entry);
    }

    private configureDisplayCanvas(
        canvas: HTMLCanvasElement,
        embed: HTMLElement,
        file: TFile,
        src: string,
        width: number,
        height: number,
        downscaled: boolean,
        hasAlpha: boolean,
        cacheKey: string,
        isPreview = false
    ) {
        canvas.addClass('heic-own');
        canvas.addClass('heic-image');
        canvas.addClass('heic-canvas');
        canvas.setAttribute('aria-label', src);
        canvas.setAttribute('data-heic-painted', isPreview ? 'preview' : 'full');
        canvas.setAttribute('data-heic-cache-key', cacheKey);
        canvas.setCssProps({ '--heic-aspect': `${width} / ${height}` });

        this.applySize(embed, canvas);
        this.applyHeicInvert(canvas);

        if (!canvas.getAttribute('data-heic-lightbox-bound')) {
            canvas.setAttribute('data-heic-lightbox-bound', '1');
            this.bindLightboxTrigger(canvas, () =>
                this.openLightboxForHeicCanvas(embed, canvas, file, width, height, downscaled, hasAlpha, cacheKey)
            );
        }
    }

    private mountDisplayCanvas(embed: HTMLElement, placeholder: HTMLElement, canvas: HTMLCanvasElement) {
        if (!embed.isConnected) return;
        if (placeholder.isConnected) {
            placeholder.replaceWith(canvas);
        } else if (!canvas.isConnected) {
            embed.appendChild(canvas);
        }
        setBackground(embed, this.settings.backgroundMode, this.settings.customBackgroundColor);
    }

    private createDisplayCanvas(
        embed: HTMLElement,
        file: TFile,
        src: string,
        width: number,
        height: number,
        downscaled: boolean,
        hasAlpha: boolean,
        cacheKey: string,
        attachImmediately = true,
        isPreview = false,
        backingWidth = width,
        backingHeight = height
    ): HTMLCanvasElement {
        const canvas = attachImmediately
            ? embed.createEl('canvas', { cls: 'heic-own heic-image', attr: { 'aria-label': src } })
            : activeDocument.createElement('canvas');
        if (!attachImmediately) {
            canvas.addClass('heic-own');
            canvas.addClass('heic-image');
            canvas.setAttribute('aria-label', src);
        }
        canvas.setAttribute('data-heic-painted', isPreview ? 'preview' : 'full');
        canvas.setAttribute('data-heic-cache-key', cacheKey);
        canvas.addClass('heic-canvas');
        canvas.width = backingWidth;
        canvas.height = backingHeight;
        canvas.setCssProps({ '--heic-aspect': `${width} / ${height}` });

        this.applySize(embed, canvas);
        // The caller paints the canvas immediately after this returns; invert is applied then.
        if (attachImmediately) {
            setBackground(embed, this.settings.backgroundMode, this.settings.customBackgroundColor);
        }

        this.bindLightboxTrigger(canvas, () =>
            this.openLightboxForHeicCanvas(embed, canvas, file, width, height, downscaled, hasAlpha, cacheKey)
        );

        return canvas;
    }

    private showPlaceholderError(placeholder: HTMLElement, src: string, error: unknown) {
        if (error instanceof JobCancelledError) return;
        placeholder.setText(getMessages().embedConvertFailed(src, error instanceof Error ? error.message : String(error)));
        placeholder.addClass('heic-error');
        stylePlaceholder(placeholder, true);
    }

    private decodeFullResolution(
        file: TFile,
        entry: DecodedEntry,
        isCancelled: () => boolean = () => false
    ): Promise<string> {
        if (!entry.downscaled) return Promise.resolve(entry.url);
        if (entry.fullUrl) return Promise.resolve(entry.fullUrl);

        const fullKey = `${file.path}:${file.stat.mtime}:${file.stat.size}:full`;
        const existing = this.pendingFull.get(fullKey);
        if (existing) return existing;

        const cancelled = () => this.unloaded || isCancelled();
        const fileKey = `${file.path}:${file.stat.mtime}:${file.stat.size}`;
        const task = (async () => {
            const buffer = await this.readBinaryPrefetched(file);
            if (cancelled()) throw new JobCancelledError();

            // Parse container once in pure JS (<1ms) to gate WebCodecs and skip serial WASM inspect.
            const parsed = parseHeicForWebCodecs(buffer);
            const colorSpace: HeicColorSpace = parsed?.colorSpace ?? 'srgb';
            const hdrTransfer: HeicHdrTransfer = parsed?.hdrTransfer ?? 'none';
            const webCodecsSupported = parsed !== null
                && this.webCodecs.isAvailable()
                && await this.webCodecs.isConfigSupported(parsed);
            if (cancelled()) throw new JobCancelledError();

            const useWebCodecsWorker = !Platform.isMobileApp && this.webCodecsWorker.isSupported();

            // Try WebCodecs hardware decoder (GPU-direct on mobile, worker on desktop) for 4K lightbox zoom-in.
            if (webCodecsSupported && useWebCodecsWorker) {
                const hwRes = await this.webCodecsWorker.decode(buffer, LIGHTBOX_ZOOM_MAX_DIMENSION, cancelled);
                if (cancelled()) {
                    hwRes?.bitmap.close();
                    throw new JobCancelledError();
                }
                if (hwRes) {
                    const canvas = activeDocument.createElement('canvas');
                    try {
                        canvas.width = hwRes.width;
                        canvas.height = hwRes.height;
                        const ctx = get2DContext(canvas, hwRes.colorSpace);
                        if (ctx) {
                            ctx.drawImage(hwRes.bitmap, 0, 0);
                            hwRes.bitmap.close();
                            const blob = await this.encodeCanvasOffMainThread(canvas, false);
                            if (cancelled()) throw new JobCancelledError();
                            const fullUrl = URL.createObjectURL(blob);
                            this.attachFullUrl(entry, fullUrl, estimateCachedEntryBytes(blob.size, hwRes.width, hwRes.height));
                            return fullUrl;
                        }
                        hwRes.bitmap.close();
                    } finally {
                        resetCanvasSize(canvas);
                    }
                }
            }
            if (webCodecsSupported && parsed && !useWebCodecsWorker) {
                const { targetW, targetH } = computeTargetSize(parsed.displayWidth, parsed.displayHeight, LIGHTBOX_ZOOM_MAX_DIMENSION);
                const canvas = activeDocument.createElement('canvas');
                try {
                    canvas.width = targetW;
                    canvas.height = targetH;
                    const ctx = get2DContext(canvas, colorSpace);
                    if (ctx) {
                        try {
                            const hwOk = await this.webCodecs.decodeToCanvas(
                                buffer,
                                parsed,
                                ctx,
                                targetW,
                                targetH,
                                cancelled
                            );
                            if (cancelled()) throw new JobCancelledError();
                            if (hwOk) {
                                const blob = await this.encodeCanvasOffMainThread(canvas, false);
                                if (cancelled()) throw new JobCancelledError();
                                const fullUrl = URL.createObjectURL(blob);
                                this.attachFullUrl(entry, fullUrl, estimateCachedEntryBytes(blob.size, targetW, targetH));
                                return fullUrl;
                            }
                        } catch (err) {
                            if (err instanceof JobCancelledError) throw err;
                            // Fall through to WASM.
                        }
                    }
                } finally {
                    resetCanvasSize(canvas);
                }
            }

            let info: InspectResult;
            if (parsed && parsed.isGrid && parsed.rotationCCW === 0 && parsed.mirrorAxis === null) {
                info = {
                    width: parsed.rawWidth,
                    height: parsed.rawHeight,
                    hasAlpha: false,
                    lumaBits: parsed.lumaBits,
                    hasThumbnail: false,
                    thumbW: 0,
                    thumbH: 0,
                    tiling: {
                        numCols: parsed.cols,
                        numRows: parsed.rows,
                        tileW: parsed.tileWidth,
                        tileH: parsed.tileHeight,
                        imgW: parsed.rawWidth,
                        imgH: parsed.rawHeight
                    }
                };
            } else {
                info = await this.pool.inspect(fileKey, buffer, () => -1000);
            }
            if (cancelled()) throw new JobCancelledError();
            const { targetW, targetH } = computeTargetSize(info.width, info.height, LIGHTBOX_ZOOM_MAX_DIMENSION);

            let blob: Blob;
            if (info.tiling && typeof OffscreenCanvas !== 'undefined') {
                const canvas = activeDocument.createElement('canvas');
                try {
                    canvas.width = targetW;
                    canvas.height = targetH;
                    const ctx = get2DContext(canvas, colorSpace);
                    if (!ctx) throw new Error('no 2d canvas context');

                    await this.pool.decodeTiledParallel(
                        fileKey,
                        buffer,
                        info.tiling,
                        info.hasAlpha,
                        info.lumaBits,
                        targetW,
                        targetH,
                        () => -1000,
                        cancelled,
                        slice => {
                            ctx.drawImage(slice.bitmap, 0, slice.dstY, targetW, slice.sliceH);
                            slice.bitmap.close();
                        },
                        hdrTransfer,
                        colorSpace
                    );
                    if (cancelled()) throw new JobCancelledError();
                    blob = await this.encodeCanvasOffMainThread(canvas, info.hasAlpha);
                } finally {
                    resetCanvasSize(canvas);
                }
            } else {
                const out = await this.pool.decodeFull(
                    fileKey,
                    buffer,
                    LIGHTBOX_ZOOM_MAX_DIMENSION,
                    info.hasAlpha,
                    () => -1000,
                    cancelled,
                    hdrTransfer,
                    colorSpace
                );
                if (cancelled()) throw new JobCancelledError();
                if (out.kind === 'blob' && out.blob) {
                    blob = out.blob;
                } else {
                    const canvas = activeDocument.createElement('canvas');
                    try {
                        canvas.width = out.width;
                        canvas.height = out.height;
                        const ctx = get2DContext(canvas, colorSpace);
                        if (!ctx) throw new Error('no 2d canvas context');
                        this.drawOutputToCanvas(ctx, out, out.width, out.height);
                        blob = await this.encodeCanvasOffMainThread(canvas, info.hasAlpha);
                    } finally {
                        resetCanvasSize(canvas);
                    }
                }
            }

            if (cancelled()) throw new JobCancelledError();
            const fullUrl = URL.createObjectURL(blob);
            this.attachFullUrl(entry, fullUrl, estimateCachedEntryBytes(blob.size, targetW, targetH));
            return fullUrl;
        })();

        this.pendingFull.set(fullKey, task);
        void task.finally(() => this.pendingFull.delete(fullKey));
        return task;
    }

    private collectProtectedThumbUrls(): Set<string> {
        const urls = new Set<string>();
        try {
            activeDocument
                .querySelectorAll('.flashview-library img, .heic-lightbox img, .heic-grid-overlay img')
                .forEach(node => {
                    if (node instanceof HTMLImageElement) {
                        const cur = node.currentSrc || node.getAttribute('src') || '';
                        if (cur.startsWith('blob:')) urls.add(cur);
                        const attr = node.src || '';
                        if (attr.startsWith('blob:')) urls.add(attr);
                    }
                });
        } catch {
            // Ignore DOM query errors in detached windows.
        }
        return urls;
    }

    private collectProtectedUrls(): Set<string> {
        const urls = new Set<string>();
        try {
            activeDocument
                .querySelectorAll('img.heic-image, img.heic-file-view-image, .heic-lightbox img')
                .forEach(node => {
                    if (node instanceof HTMLImageElement) {
                        const cur = node.currentSrc || node.getAttribute('src') || '';
                        if (cur.startsWith('blob:')) urls.add(cur);
                        const attr = node.src || '';
                        if (attr.startsWith('blob:')) urls.add(attr);
                    }
                });
        } catch {
            // Ignore DOM query errors in detached windows.
        }
        return urls;
    }

    private attachFullUrl(entry: DecodedEntry, fullUrl: string, fullBytes: number) {
        this.cache.attachFullUrl(entry, fullUrl, fullBytes);
    }

    private remember(key: string, entry: DecodedEntry) {
        this.cache.remember(key, entry);
    }

    flushPendingCacheRevokes() {
        this.cache.flushPendingRevokes();
        this.thumbCache.flushPendingRevokes();
    }

    /* ---- Rendering cached images & Universal Lightbox gallery -------------- */

    private isStandardImagePath(p: string): boolean {
        const clean = p.split(/[?#]/)[0];
        const dot = clean.lastIndexOf('.');
        if (dot < 0) return false;
        return STANDARD_IMAGE_EXTENSIONS.has(clean.slice(dot + 1).toLowerCase());
    }

    private isAnyImagePath(p: string): boolean {
        return this.isHeicPath(p) || this.isStandardImagePath(p);
    }

    private extractNameFromUrl(url: string): string {
        try {
            const clean = decodeURIComponent(url.split(/[?#]/)[0]);
            const slash = clean.lastIndexOf('/');
            const base = slash >= 0 ? clean.slice(slash + 1) : clean;
            if (base && base.length <= 120) return base;
        } catch {
            // Ignore malformed URI.
        }
        return 'Image';
    }

    private isElementVisible(el: HTMLElement): boolean {
        if (!el.isConnected) return false;
        const style = activeWindow.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        let cur: HTMLElement | null = el.parentElement;
        while (cur && cur !== activeDocument.body) {
            if (cur.style.display === 'none' || activeWindow.getComputedStyle(cur).display === 'none') {
                return false;
            }
            cur = cur.parentElement;
        }
        return true;
    }

    private isEligibleStandardImage(img: HTMLImageElement): boolean {
        if (!img.isConnected) return false;
        if (img.classList.contains('heic-image') || img.classList.contains('emoji') || img.classList.contains('cm-widgetBuffer')) {
            return false;
        }
        if (img.hasAttribute('data-heic-ignore')) return false;
        if (img.closest(LIGHTBOX_IGNORED_CONTAINER_SELECTOR)) return false;
        if (img.closest('a[href]')) return false;
        if (!img.closest(LIGHTBOX_CONTENT_CONTAINER_SELECTOR)) return false;
        if (img.complete && img.naturalWidth === 0) return false;

        const src = img.currentSrc || img.src;
        if (!src) return false;

        if (!img.closest('.internal-embed.image-embed')) {
            const rect = img.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && Math.max(rect.width, rect.height) < 32) {
                return false;
            }
        }
        return true;
    }

    private resolveImageFile(src: string, sourcePath?: string): TFile | null {
        const sp = sourcePath ?? this.app.workspace.getActiveFile()?.path ?? '';
        const direct = this.app.metadataCache.getFirstLinkpathDest(src, sp);
        if (direct instanceof TFile) return direct;

        let cleaned = src;
        try {
            cleaned = decodeURIComponent(src);
        } catch {
            // Keep raw src.
        }
        cleaned = cleaned.replace(/^(?:\.\.\/|\.\/)+/, '');
        const byCleaned = this.app.metadataCache.getFirstLinkpathDest(cleaned, sp);
        if (byCleaned instanceof TFile) return byCleaned;

        if (this.isHeicPath(cleaned)) {
            return this.resolveHeicFile(src);
        }
        const byPath = this.app.vault.getAbstractFileByPath(cleaned);
        if (byPath instanceof TFile) return byPath;
        return null;
    }

    private resolveFileFromImg(img: HTMLImageElement, sourcePath?: string): TFile | null {
        const embed = img.closest('.internal-embed');
        if (embed && embed.instanceOf(HTMLElement)) {
            const rawSrc = embed.getAttribute('src');
            if (rawSrc) {
                const resolved = this.resolveImageFile(rawSrc.split('|')[0].trim(), sourcePath);
                if (resolved) return resolved;
            }
        }

        const attrSrc = img.getAttribute('src') || '';
        if (attrSrc && !/^(?:https?:|data:|blob:)/i.test(attrSrc)) {
            const stripped = attrSrc.split(/[?#]/)[0];
            const direct = this.resolveImageFile(stripped, sourcePath);
            if (direct) return direct;

            const normalized = stripped.replace(/^app:\/\/[^/]+\//i, '').replace(/^capacitor:\/\/[^/]+\//i, '');
            const adapter = this.app.vault.adapter as unknown as { getFullPath?: (p: string) => string };
            const vaultRoot = typeof adapter.getFullPath === 'function'
                ? adapter.getFullPath('').replace(/\\/g, '/').replace(/\/+$/, '')
                : '';
            if (vaultRoot) {
                try {
                    const decoded = decodeURIComponent(normalized).replace(/\\/g, '/').replace(/^\/(?=[A-Za-z]:\/)/, '');
                    const lowerRoot = vaultRoot.toLowerCase();
                    if (decoded.toLowerCase().startsWith(lowerRoot + '/')) {
                        const rel = decoded.slice(vaultRoot.length + 1);
                        const f = this.app.vault.getAbstractFileByPath(rel);
                        if (f instanceof TFile) return f;
                    }
                } catch {
                    // Ignore malformed URI.
                }
            }
        }
        return null;
    }

    private isImageElement(node: EventTarget | null): node is HTMLImageElement {
        if (!node) return false;
        if (node instanceof HTMLImageElement) return true;
        return (node as Node).nodeType === Node.ELEMENT_NODE && (node as Element).tagName === 'IMG';
    }

    private registerStandardImageLightboxEvents() {
        this.registerDomEvent(activeDocument, 'pointerdown', (event: PointerEvent) => {
            this.stdPointerDown = null;
            if (!this.settings.enableForAllImages || this.unloaded) return;
            if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            const target = event.target;
            if (!this.isImageElement(target)) return;
            if (!this.isEligibleStandardImage(target)) return;
            this.stdPointerDown = {
                img: target,
                x: event.clientX,
                y: event.clientY,
                time: Date.now()
            };
        }, { capture: true });

        this.registerDomEvent(activeDocument, 'pointerup', (event: PointerEvent) => {
            const down = this.stdPointerDown;
            this.stdPointerDown = null;
            if (!down || !this.settings.enableForAllImages || this.unloaded) return;
            if (event.target !== down.img) return;
            const moved = Math.hypot(event.clientX - down.x, event.clientY - down.y) > 10;
            const quick = Date.now() - down.time < 500;
            if (moved || !quick) return;

            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            this.suppressStdClickUntil = Date.now() + 400;
            this.openLightboxForStandardImg(down.img);
        }, { capture: true });

        this.registerDomEvent(activeDocument, 'click', (event: MouseEvent) => {
            if (Date.now() > this.suppressStdClickUntil) return;
            if (this.isImageElement(event.target) && this.isEligibleStandardImage(event.target)) {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation();
            }
        }, { capture: true });
    }

    private buildHeicLightboxItem(
        file: TFile,
        id: string,
        overrideEntry?: DecodedEntry,
        previewUrl?: string
    ): LightboxItem {
        const entry = overrideEntry || this.cache.get(this.cacheKey(file));
        return {
            id,
            kind: 'heic',
            name: file.name,
            file,
            url: entry?.url,
            previewUrl: entry ? undefined : previewUrl,
            fullUrl: entry?.fullUrl,
            thumbUrl: entry?.url,
            downscaled: entry?.downscaled ?? true
        };
    }

    private buildStandardLightboxItem(
        id: string,
        url: string,
        name: string,
        file?: TFile
    ): LightboxItem {
        return {
            id,
            kind: 'standard',
            name,
            file,
            url,
            thumbUrl: file ? undefined : url,
            externalUrl: !file && /^https?:\/\//i.test(url) ? url : undefined
        };
    }

    private collectGalleryForTrigger(
        triggerEl: HTMLElement,
        clickedHeic?: { file: TFile; entry?: DecodedEntry; previewUrl?: string }
    ): { items: LightboxItem[]; initialIndex: number } {
        const scopeEl =
            triggerEl.closest<HTMLElement>('.markdown-preview-view') ||
            triggerEl.closest<HTMLElement>('.markdown-source-view') ||
            triggerEl.closest<HTMLElement>('.canvas-wrapper') ||
            triggerEl.closest<HTMLElement>('.workspace-leaf-content') ||
            triggerEl.closest<HTMLElement>('.view-content') ||
            activeDocument.body;

        const mdFileRef: { current: TFile | null } = { current: null };
        this.app.workspace.iterateAllLeaves(leaf => {
            if (mdFileRef.current) return;
            const view = leaf.view;
            if (view.getViewType() === 'markdown' && view.containerEl.contains(triggerEl)) {
                const f = (view as unknown as { file?: TFile | null }).file;
                if (f instanceof TFile) mdFileRef.current = f;
            }
        });
        const mdFile: TFile | null = mdFileRef.current;
        const sourcePath = mdFile ? mdFile.path : undefined;

        interface DomCollected {
            item: LightboxItem;
            isTrigger: boolean;
            filePath?: string;
        }

        const domCollected: DomCollected[] = [];
        const visitedEmbeds = new WeakSet<HTMLElement>();
        const triggerEmbed = triggerEl.classList.contains('internal-embed')
            ? triggerEl
            : triggerEl.closest('.internal-embed');

        const nodes = scopeEl.querySelectorAll('.internal-embed, img');
        let seq = 0;

        nodes.forEach(rawNode => {
            if (!(rawNode.instanceOf(HTMLElement))) return;
            if (rawNode.closest('.heic-lightbox')) return;
            if (!this.isElementVisible(rawNode)) return;

            if (rawNode.classList.contains('internal-embed')) {
                const rawSrc = rawNode.getAttribute('src');
                if (!rawSrc) return;
                const src = rawSrc.split('|')[0].trim();

                if (this.isHeicPath(src)) {
                    const isTrigger = rawNode === triggerEl || rawNode === triggerEmbed;
                    const file = (isTrigger && clickedHeic?.file) || this.resolveImageFile(src, sourcePath);
                    if (!file) return;
                    visitedEmbeds.add(rawNode);
                    const item = this.buildHeicLightboxItem(
                        file,
                        `dom-${seq++}-${file.path}`,
                        isTrigger ? clickedHeic?.entry : undefined,
                        isTrigger ? clickedHeic?.previewUrl : undefined
                    );
                    domCollected.push({ item, isTrigger, filePath: file.path });
                    return;
                }

                if (rawNode.classList.contains('image-embed') || this.isStandardImagePath(src)) {
                    const innerImg = rawNode.querySelector('img');
                    const file = this.resolveImageFile(src, sourcePath);
                    const url = (innerImg && (innerImg.currentSrc || innerImg.src))
                        || (file ? this.app.vault.getResourcePath(file) : '');
                    if (!url) return;
                    visitedEmbeds.add(rawNode);
                    const isTrigger = rawNode === triggerEl || rawNode === triggerEmbed || innerImg === triggerEl;
                    const name = file?.name || innerImg?.alt?.trim() || this.extractNameFromUrl(src || url);
                    const item = this.buildStandardLightboxItem(`dom-${seq++}-${file?.path || url}`, url, name, file ?? undefined);
                    domCollected.push({ item, isTrigger, filePath: file?.path });
                }
                return;
            }

            if (this.isImageElement(rawNode)) {
                if (rawNode.classList.contains('heic-image')) return;
                const parentEmbed = rawNode.closest('.internal-embed');
                if (parentEmbed && parentEmbed.instanceOf(HTMLElement) && visitedEmbeds.has(parentEmbed)) return;
                if (!this.isEligibleStandardImage(rawNode)) return;

                const file = this.resolveFileFromImg(rawNode, sourcePath);
                const url = rawNode.currentSrc || rawNode.src;
                if (!url) return;
                const isTrigger = rawNode === triggerEl;
                const name = file?.name || rawNode.alt?.trim() || this.extractNameFromUrl(url);
                const item = this.buildStandardLightboxItem(`dom-${seq++}-${file?.path || url}`, url, name, file ?? undefined);
                domCollected.push({ item, isTrigger, filePath: file?.path });
            }
        });

        // In long Markdown notes (virtualized Live Preview / Reading View), metadataCache.embeds
        // knows all vault images even when CM6 hasn't mounted off-screen embeds in the DOM yet.
        if (mdFile) {
            const fileCache = this.app.metadataCache.getFileCache(mdFile);
            const embeds = fileCache?.embeds ? [...fileCache.embeds] : [];
            embeds.sort((a, b) => a.position.start.offset - b.position.start.offset);

            const noteItems: LightboxItem[] = [];
            const seenNotePaths = new Set<string>();
            let noteSeq = 0;
            for (const emb of embeds) {
                const resolved = this.app.metadataCache.getFirstLinkpathDest(emb.link, mdFile.path);
                if (!(resolved instanceof TFile) || !this.isAnyImagePath(resolved.path)) continue;
                // Multiple embeds of the same physical file share one logical tile; all
                // rename/move/trash operations act on the file and update every reference.
                if (seenNotePaths.has(resolved.path)) continue;
                seenNotePaths.add(resolved.path);
                if (this.isHeicPath(resolved.path)) {
                    noteItems.push(this.buildHeicLightboxItem(resolved, `note-${noteSeq++}-${resolved.path}`));
                } else {
                    const url = this.app.vault.getResourcePath(resolved);
                    noteItems.push(this.buildStandardLightboxItem(`note-${noteSeq++}-${resolved.path}`, url, resolved.name, resolved));
                }
            }

            const domVaultCount = domCollected.filter(d => Boolean(d.filePath)).length;
            if (noteItems.length > domVaultCount) {
                // Append any external DOM images not represented in metadataCache.embeds.
                const extraExternal = domCollected.filter(d => !d.filePath).map(d => d.item);
                const combined = [...noteItems, ...extraExternal];

                const domTriggerIdx = domCollected.findIndex(d => d.isTrigger);
                const triggerEntry = domTriggerIdx >= 0 ? domCollected[domTriggerIdx] : null;
                const targetPath = clickedHeic?.file.path || triggerEntry?.filePath;

                let initialIndex = 0;
                if (targetPath) {
                    // If the same file appears multiple times, match occurrence index among visible DOM items.
                    let occurrence = 0;
                    if (domTriggerIdx > 0) {
                        for (let i = 0; i < domTriggerIdx; i++) {
                            if (domCollected[i].filePath === targetPath) occurrence++;
                        }
                    }
                    let seen = 0;
                    let matched = -1;
                    for (let i = 0; i < combined.length; i++) {
                        if (combined[i].file?.path === targetPath) {
                            matched = i;
                            if (seen === occurrence) break;
                            seen++;
                        }
                    }
                    if (matched >= 0) {
                        initialIndex = matched;
                        if (clickedHeic?.entry) {
                            combined[matched].url = clickedHeic.entry.url;
                            combined[matched].fullUrl = clickedHeic.entry.fullUrl;
                            combined[matched].thumbUrl = clickedHeic.entry.url;
                            combined[matched].downscaled = clickedHeic.entry.downscaled;
                        } else if (clickedHeic?.previewUrl && !combined[matched].url) {
                            combined[matched].previewUrl = clickedHeic.previewUrl;
                        }
                    }
                } else if (triggerEntry) {
                    const extIdx = combined.indexOf(triggerEntry.item);
                    if (extIdx >= 0) initialIndex = extIdx;
                }

                return { items: combined, initialIndex };
            }
        }

        if (domCollected.length > 0) {
            let initialIndex = domCollected.findIndex(d => d.isTrigger);
            if (initialIndex < 0 && clickedHeic) {
                initialIndex = domCollected.findIndex(d => d.filePath === clickedHeic.file.path);
            }
            return {
                items: domCollected.map(d => d.item),
                initialIndex: Math.max(0, initialIndex)
            };
        }

        // Fallback: single-item gallery for the clicked image.
        if (clickedHeic) {
            return {
                items: [this.buildHeicLightboxItem(clickedHeic.file, `single-${clickedHeic.file.path}`, clickedHeic.entry, clickedHeic.previewUrl)],
                initialIndex: 0
            };
        }
        if (this.isImageElement(triggerEl)) {
            const url = triggerEl.currentSrc || triggerEl.src;
            const file = this.resolveFileFromImg(triggerEl, sourcePath);
            const name = file?.name || triggerEl.alt?.trim() || this.extractNameFromUrl(url);
            return {
                items: [this.buildStandardLightboxItem(`single-${url}`, url, name, file ?? undefined)],
                initialIndex: 0
            };
        }
        return { items: [], initialIndex: 0 };
    }

    private decodeHeicForLightbox(file: TFile, highPriority: boolean): Promise<DecodedEntry> {
        const key = this.cacheKey(file);
        const cached = this.cache.get(key);
        if (cached) {
            this.remember(key, cached);
            return Promise.resolve(cached);
        }

        const active = this.activeJobs.get(key);
        if (active) return active.promise;

        const existing = this.pendingLightboxDecode.get(key);
        if (existing) return existing;

        const priority = highPriority ? -500 : 500;
        const isCancelled = () => this.unloaded;

        const task = (async (): Promise<DecodedEntry> => {
            const buffer = await this.readBinaryPrefetched(file);
            if (isCancelled()) throw new JobCancelledError();

            const parsed = parseHeicForWebCodecs(buffer);
            const colorSpace: HeicColorSpace = parsed?.colorSpace ?? 'srgb';
            const hdrTransfer: HeicHdrTransfer = parsed?.hdrTransfer ?? 'none';
            const webCodecsSupported = parsed !== null
                && this.webCodecs.isAvailable()
                && await this.webCodecs.isConfigSupported(parsed);
            if (isCancelled()) throw new JobCancelledError();

            const useWebCodecsWorker = !Platform.isMobileApp && this.webCodecsWorker.isSupported();

            if (webCodecsSupported && useWebCodecsWorker) {
                const hwRes = await this.webCodecsWorker.decode(buffer, INLINE_MAX_DIMENSION, isCancelled);
                if (isCancelled()) {
                    hwRes?.bitmap.close();
                    throw new JobCancelledError();
                }
                if (hwRes) {
                    const canvas = activeDocument.createElement('canvas');
                    try {
                        canvas.width = hwRes.width;
                        canvas.height = hwRes.height;
                        const ctx = get2DContext(canvas, hwRes.colorSpace);
                        if (ctx) {
                            ctx.drawImage(hwRes.bitmap, 0, 0);
                            hwRes.bitmap.close();
                            const blob = await this.encodeCanvasOffMainThread(canvas, false);
                            const entry: DecodedEntry = {
                                url: URL.createObjectURL(blob),
                                width: hwRes.width,
                                height: hwRes.height,
                                downscaled: hwRes.downscaled,
                                hasAlpha: false,
                                inlineBytes: estimateCachedEntryBytes(blob.size, hwRes.width, hwRes.height),
                                engine: 'webcodecs'
                            };
                            this.remember(key, entry);
                            return entry;
                        }
                        hwRes.bitmap.close();
                    } finally {
                        resetCanvasSize(canvas);
                    }
                }
            }

            if (webCodecsSupported && parsed && !useWebCodecsWorker) {
                const { targetW, targetH, downscaled } = computeTargetSize(parsed.displayWidth, parsed.displayHeight, INLINE_MAX_DIMENSION);
                const canvas = activeDocument.createElement('canvas');
                try {
                    canvas.width = targetW;
                    canvas.height = targetH;
                    const ctx = get2DContext(canvas, colorSpace);
                    if (ctx) {
                        try {
                            const hwOk = await this.webCodecs.decodeToCanvas(buffer, parsed, ctx, targetW, targetH, isCancelled);
                            if (isCancelled()) throw new JobCancelledError();
                            if (hwOk) {
                                const blob = await this.encodeCanvasOffMainThread(canvas, false);
                                const entry: DecodedEntry = {
                                    url: URL.createObjectURL(blob),
                                    width: targetW,
                                    height: targetH,
                                    downscaled,
                                    hasAlpha: false,
                                    inlineBytes: estimateCachedEntryBytes(blob.size, targetW, targetH),
                                    engine: 'webcodecs'
                                };
                                this.remember(key, entry);
                                return entry;
                            }
                        } catch (err) {
                            if (err instanceof JobCancelledError) throw err;
                        }
                    }
                } finally {
                    resetCanvasSize(canvas);
                }
            }

            let info: InspectResult;
            if (parsed && parsed.isGrid && parsed.rotationCCW === 0 && parsed.mirrorAxis === null) {
                info = {
                    width: parsed.rawWidth,
                    height: parsed.rawHeight,
                    hasAlpha: false,
                    lumaBits: parsed.lumaBits,
                    hasThumbnail: false,
                    thumbW: 0,
                    thumbH: 0,
                    tiling: {
                        numCols: parsed.cols,
                        numRows: parsed.rows,
                        tileW: parsed.tileWidth,
                        tileH: parsed.tileHeight,
                        imgW: parsed.rawWidth,
                        imgH: parsed.rawHeight
                    }
                };
            } else {
                info = await this.pool.inspect(key, buffer, () => priority);
                if (isCancelled()) throw new JobCancelledError();
            }

            const { targetW, targetH, downscaled } = computeTargetSize(info.width, info.height, INLINE_MAX_DIMENSION);
            let blob: Blob;

            if (info.tiling && typeof OffscreenCanvas !== 'undefined') {
                const canvas = activeDocument.createElement('canvas');
                try {
                    canvas.width = targetW;
                    canvas.height = targetH;
                    const ctx = get2DContext(canvas, colorSpace);
                    if (!ctx) throw new Error('no 2d canvas context');

                    await this.pool.decodeTiledParallel(
                        key,
                        buffer,
                        info.tiling,
                        info.hasAlpha,
                        info.lumaBits,
                        targetW,
                        targetH,
                        () => priority,
                        isCancelled,
                        slice => {
                            ctx.drawImage(slice.bitmap, 0, slice.dstY, targetW, slice.sliceH);
                            slice.bitmap.close();
                        },
                        hdrTransfer,
                        colorSpace
                    );
                    blob = await this.encodeCanvasOffMainThread(canvas, info.hasAlpha);
                } finally {
                    resetCanvasSize(canvas);
                }
            } else {
                const out = await this.pool.decodeFull(
                    key,
                    buffer,
                    INLINE_MAX_DIMENSION,
                    info.hasAlpha,
                    () => priority,
                    isCancelled,
                    hdrTransfer,
                    colorSpace
                );
                if (out.kind === 'blob' && out.blob) {
                    blob = out.blob;
                } else {
                    const canvas = activeDocument.createElement('canvas');
                    try {
                        canvas.width = targetW;
                        canvas.height = targetH;
                        const ctx = get2DContext(canvas, colorSpace);
                        if (!ctx) throw new Error('no 2d canvas context');
                        this.drawOutputToCanvas(ctx, out, targetW, targetH);
                        blob = await this.encodeCanvasOffMainThread(canvas, info.hasAlpha);
                    } finally {
                        resetCanvasSize(canvas);
                    }
                }
            }

            const entry: DecodedEntry = {
                url: URL.createObjectURL(blob),
                width: targetW,
                height: targetH,
                downscaled,
                hasAlpha: info.hasAlpha,
                inlineBytes: estimateCachedEntryBytes(blob.size, targetW, targetH),
                engine: 'wasm'
            };
            this.remember(key, entry);
            return entry;
        })();

        this.pendingLightboxDecode.set(key, task);
        void task.finally(() => {
            if (this.pendingLightboxDecode.get(key) === task) {
                this.pendingLightboxDecode.delete(key);
            }
        });
        return task;
    }

    private async extractQuickHeicThumbUrl(file: TFile): Promise<string | null> {
        const key = this.cacheKey(file);
        const thumbHit = this.thumbCache.get(key);
        if (thumbHit) {
            this.thumbCache.remember(key, thumbHit);
            return thumbHit.url;
        }
        const cached = this.cache.get(key);
        if (cached) return cached.url;

        let head: ArrayBuffer;
        try {
            head = await this.readFileHeadOnce(file, 131072);
        } catch {
            return null;
        }
        if (this.unloaded) return null;
        const exif = extractExifJpegThumbnail(head);
        if (!exif || typeof createImageBitmap !== 'function') return null;

        let bmp: ImageBitmap | null = null;
        let canvas: HTMLCanvasElement | null = null;
        try {
            bmp = await createImageBitmap(new Blob([exif.jpeg], { type: 'image/jpeg' }));
            const size = Math.min(384, Math.max(96, Math.round((this.settings.filmstripSize || 48) * 2)));
            canvas = activeDocument.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;

            const srcW = exif.displayWidth > 0 ? exif.displayWidth : bmp.width;
            const srcH = exif.displayHeight > 0 ? exif.displayHeight : bmp.height;
            const primaryPortrait = srcH > srcW;
            const thumbPortrait = bmp.height > bmp.width;
            const needsPrimaryRot = exif.rotationCCW !== 0 && primaryPortrait !== thumbPortrait;

            const effW = needsPrimaryRot && (exif.rotationCCW === 90 || exif.rotationCCW === 270) ? bmp.height : bmp.width;
            const effH = needsPrimaryRot && (exif.rotationCCW === 90 || exif.rotationCCW === 270) ? bmp.width : bmp.height;
            const cover = Math.max(size / effW, size / effH);

            ctx.save();
            ctx.translate(size / 2, size / 2);
            if (exif.mirrorAxis === 0) ctx.scale(1, -1);
            else if (exif.mirrorAxis === 1) ctx.scale(-1, 1);
            if (needsPrimaryRot) ctx.rotate((-exif.rotationCCW * Math.PI) / 180);
            ctx.drawImage(bmp, (-bmp.width * cover) / 2, (-bmp.height * cover) / 2, bmp.width * cover, bmp.height * cover);
            ctx.restore();

            const blob = await new Promise<Blob | null>(resolve => {
                canvas!.toBlob(b => resolve(b), 'image/jpeg', 0.72);
            });
            if (!blob || blob.size === 0 || this.unloaded) return null;
            const url = URL.createObjectURL(blob);
            this.thumbCache.remember(key, {
                url,
                inlineBytes: estimateCachedEntryBytes(blob.size, size, size)
            });
            return url;
        } catch {
            return null;
        } finally {
            bmp?.close();
            if (canvas) {
                canvas.width = 0;
                canvas.height = 0;
            }
        }
    }

    private openExternalFile(file: TFile) {
        const appAny = this.app as unknown as { openWithDefaultApp?: (path: string) => void };
        if (typeof appAny.openWithDefaultApp === 'function') {
            appAny.openWithDefaultApp(file.path);
            return;
        }
        const adapter = this.app.vault.adapter as unknown as { getFullPath?: (p: string) => string };
        const fullPath = typeof adapter.getFullPath === 'function' ? adapter.getFullPath(file.path) : null;
        if (fullPath && Platform.isDesktopApp) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-require-imports -- Electron shell fallback is desktop-only.
                const electron = require('electron') as { shell?: { openPath: (p: string) => Promise<string> } };
                void electron.shell?.openPath(fullPath);
            } catch {
                // Ignore.
            }
        }
    }

    private revealInFolder(file: TFile) {
        const appAny = this.app as unknown as { showInFolder?: (path: string) => void };
        if (typeof appAny.showInFolder === 'function') {
            appAny.showInFolder(file.path);
            return;
        }
        const adapter = this.app.vault.adapter as unknown as { getFullPath?: (p: string) => string };
        const fullPath = typeof adapter.getFullPath === 'function' ? adapter.getFullPath(file.path) : null;
        if (fullPath && Platform.isDesktopApp) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-require-imports -- Electron shell fallback is desktop-only.
                const electron = require('electron') as { shell?: { showItemInFolder: (p: string) => void } };
                electron.shell?.showItemInFolder(fullPath);
            } catch {
                // Ignore.
            }
        }
    }

    private createLightboxHost(): LightboxHost {
        return {
            app: this.app,
            settings: this.settings,
            resolveHeicInline: async (file, highPriority) => {
                const entry = await this.decodeHeicForLightbox(file, highPriority);
                return {
                    url: entry.url,
                    fullUrl: entry.fullUrl,
                    downscaled: entry.downscaled
                };
            },
            resolveHeicFull: async file => {
                const entry = await this.decodeHeicForLightbox(file, true);
                if (!entry.downscaled) return entry.url;
                return await this.decodeFullResolution(file, entry);
            },
            resolveHeicQuickThumb: file => this.extractQuickHeicThumbUrl(file),
            resolveStandardThumb: file => this.resolveLibraryThumb(file),
            resolveGridThumb: (file, fit, edge) => this.resolveGridThumb(file, fit, edge),
            resolveFilmstripThumb: (file, edge) => this.resolveGridThumb(file, 'cover', edge),
            resolveImageInfo: file => this.resolveImageInfo(file),
            collectGalleryForScope: (file, scope) => this.buildGalleryForScope(file, scope),
            openExternalFile: file => this.openExternalFile(file),
            revealInFolder: file => this.revealInFolder(file),
            saveSettings: () => this.saveSettings(),
            onClosed: () => this.flushPendingCacheRevokes()
        };
    }

    private isSupportedGalleryExt(ext: string): boolean {
        const lower = ext.toLowerCase();
        return lower === 'heic' || lower === 'heif' || lower === 'hif' || STANDARD_IMAGE_EXTENSIONS.has(lower);
    }

    private buildGalleryForScope(
        currentFile: TFile,
        scope: GalleryScope,
        currentEntry?: DecodedEntry
    ): { items: LightboxItem[]; initialIndex: number } {
        const collected = scope === 'vault'
            ? collectVaultGallery(this.app, currentFile, ext => this.isSupportedGalleryExt(ext))
            : collectFolderGallery(this.app, currentFile, ext => this.isSupportedGalleryExt(ext));
        const items: LightboxItem[] = collected.files.map(file => {
            if (this.isHeicPath(file.path)) {
                const entry = file.path === currentFile.path
                    ? (currentEntry ?? this.cache.get(this.cacheKey(file)))
                    : this.cache.get(this.cacheKey(file));
                return this.buildHeicLightboxItem(file, `${scope}-${file.path}`, entry);
            }
            return this.buildStandardLightboxItem(
                `${scope}-${file.path}`,
                this.app.vault.getResourcePath(file),
                file.name,
                file
            );
        });
        return { items, initialIndex: collected.initialIndex };
    }

    private launchLightbox(items: LightboxItem[], initialIndex: number, initialScope: GalleryScope = 'note') {
        if (items.length === 0) return;
        this.activeLightbox?.close(true);
        const lightbox = new ImageLightbox(items, initialIndex, this.createLightboxHost(), initialScope);
        this.activeLightbox = lightbox;
        lightbox.open();
    }

    private openLightboxForHeic(embed: HTMLElement, file: TFile, entry: DecodedEntry) {
        const { items, initialIndex } = this.collectGalleryForTrigger(embed, { file, entry });
        this.launchLightbox(items, initialIndex, 'note');
    }

    private openLightboxForHeicPreview(embed: HTMLElement, file: TFile, previewUrl?: string) {
        const { items, initialIndex } = this.collectGalleryForTrigger(embed, { file, previewUrl });
        this.launchLightbox(items, initialIndex, 'note');
    }

    private openLightboxForStandardImg(img: HTMLImageElement) {
        const { items, initialIndex } = this.collectGalleryForTrigger(img);
        this.launchLightbox(items, initialIndex, 'note');
    }

    async decodeHeicForFileView(file: TFile): Promise<DecodedEntry> {
        return await this.decodeHeicForLightbox(file, true);
    }

    openLightboxForFileView(file: TFile, entry: DecodedEntry) {
        const { items, initialIndex } = this.buildGalleryForScope(file, 'folder', entry);
        if (items.length > 0) {
            this.launchLightbox(items, initialIndex, 'folder');
        } else {
            const item = this.buildHeicLightboxItem(file, `view-${file.path}`, entry);
            this.launchLightbox([item], 0, 'folder');
        }
    }

    private async resolveImageInfo(file: TFile): Promise<LightboxImageInfo | null> {
        const entry = this.cache.get(this.cacheKey(file));
        if (!this.isHeicPath(file.path)) {
            return {
                width: 0,
                height: 0,
                fileSize: file.stat.size,
                engine: 'native',
                path: file.path
            };
        }
        try {
            const buffer = await this.readBinaryPrefetched(file);
            const parsed = parseHeicForWebCodecs(buffer);
            const exif = extractHeicExifInfo(buffer);
            return {
                width: parsed?.displayWidth ?? entry?.width ?? 0,
                height: parsed?.displayHeight ?? entry?.height ?? 0,
                fileSize: file.stat.size,
                bitDepth: parsed?.lumaBits,
                colorSpace: parsed?.colorSpace,
                hdrTransfer: parsed?.hdrTransfer,
                hasAlpha: entry?.hasAlpha,
                engine: entry?.engine,
                exif: exif ?? undefined,
                path: file.path
            };
        } catch {
            if (!entry) {
                return { width: 0, height: 0, fileSize: file.stat.size, path: file.path };
            }
            return {
                width: entry.width,
                height: entry.height,
                fileSize: file.stat.size,
                hasAlpha: entry.hasAlpha,
                engine: entry.engine,
                path: file.path
            };
        }
    }

    private bindLightboxTrigger(el: HTMLElement, onOpen: () => void | Promise<void>) {
        let downX = 0, downY = 0, downTime = 0;
        el.addEventListener('pointerdown', event => {
            if (event.button !== 0 && event.pointerType === 'mouse') return;
            downX = event.clientX;
            downY = event.clientY;
            downTime = Date.now();
        }, { capture: true });
        el.addEventListener('pointerup', event => {
            if (event.button !== 0 && event.pointerType === 'mouse') return;
            const moved = Math.hypot(event.clientX - downX, event.clientY - downY) > 10;
            const quick = Date.now() - downTime < 500;
            if (moved || !quick) return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            void onOpen();
        }, { capture: true });
        el.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
        }, { capture: true });
    }

    private readonly pendingImageSwaps = new WeakMap<HTMLElement, object>();

    private showCachedImage(embed: HTMLElement, file: TFile, entry: DecodedEntry, src: string, replaceEl?: HTMLElement) {
        const img = activeDocument.createElement('img');
        img.className = 'heic-own heic-image';
        img.alt = src;
        img.decoding = 'async';

        const token = {};
        this.pendingImageSwaps.set(embed, token);
        let settled = false;

        const commit = (ok: boolean) => {
            if (settled) return;
            settled = true;
            const isCurrent = this.pendingImageSwaps.get(embed) === token;
            if (isCurrent) {
                this.pendingImageSwaps.delete(embed);
            }
            if (!isCurrent || !embed.isConnected) {
                if (isCurrent) {
                    this.processedEmbeds.delete(embed);
                }
                if (replaceEl && replaceEl.tagName === 'CANVAS' && !replaceEl.isConnected) {
                    resetCanvasSize(replaceEl as HTMLCanvasElement);
                }
                return;
            }

            if (!ok) {
                const msg = activeDocument.createElement('div');
                msg.className = 'heic-own heic-placeholder heic-error';
                msg.textContent = getMessages().fileViewError(src);
                stylePlaceholder(msg, true);
                if (replaceEl && replaceEl.isConnected) {
                    replaceEl.replaceWith(msg);
                    if (replaceEl.tagName === 'CANVAS') resetCanvasSize(replaceEl as HTMLCanvasElement);
                } else {
                    embed.appendChild(msg);
                }
                return;
            }

            this.applySize(embed, img);
            this.applyHeicInvert(img);
            setBackground(embed, this.settings.backgroundMode, this.settings.customBackgroundColor);
            this.bindLightboxTrigger(img, () => this.openLightboxForHeic(embed, file, entry));

            if (replaceEl && replaceEl !== img && replaceEl.isConnected) {
                replaceEl.replaceWith(img);
                if (replaceEl.tagName === 'CANVAS') resetCanvasSize(replaceEl as HTMLCanvasElement);
            } else if (!img.isConnected) {
                embed.appendChild(img);
            }
            this.hideNativeEmbedChildren(embed);
        };

        img.addEventListener('load', () => {
            this.applyHeicInvert(img);
            let timer: number | undefined;
            const timeout = new Promise<void>(resolve => {
                timer = window.setTimeout(resolve, 1200);
            });
            const decoded = typeof img.decode === 'function' ? img.decode().then(() => undefined, () => undefined) : Promise.resolve();
            void Promise.race([decoded, timeout]).then(() => {
                if (timer !== undefined) window.clearTimeout(timer);
                commit(true);
            });
        }, { once: true });
        img.addEventListener('error', () => commit(false), { once: true });
        img.src = entry.url;
    }

    private applyHeicInvert(el: HTMLElement): void {
        let invert = this.settings.invertColors;
        let autoInverted = false;
        if (!invert && this.settings.autoInvertWhiteInDark && isDarkTheme(activeDocument)) {
            const img = el.instanceOf(HTMLImageElement) ? el : null;
            const canvas = el.instanceOf(HTMLCanvasElement) ? el : null;
            const width = img ? img.naturalWidth : (canvas?.width ?? 0);
            const height = img ? img.naturalHeight : (canvas?.height ?? 0);
            if (width > 0 && height > 0) {
                const rawKey = img
                    ? (img.currentSrc || img.src || '')
                    : (canvas?.getAttribute('data-heic-cache-key') || canvas?.getAttribute('aria-label') || '');
                const mode = img
                    ? 'image'
                    : (canvas?.getAttribute('data-heic-painted') === 'preview' ? 'preview' : 'full');
                const cacheKey = autoInvertCacheKey(rawKey, mode);
                const cached = cacheKey ? this.autoInvertCache.get(cacheKey) : undefined;
                let light = cached;
                if (light === undefined) {
                    const sampled = isMostlyLightSource(el as CanvasImageSource, width, height, activeDocument);
                    light = sampled === true;
                    if (cacheKey && sampled !== null) {
                        if (this.autoInvertCache.size >= 256) {
                            const oldest = this.autoInvertCache.keys().next();
                            if (!oldest.done) this.autoInvertCache.delete(oldest.value);
                        }
                        this.autoInvertCache.set(cacheKey, light);
                    }
                }
                if (light) {
                    invert = true;
                    autoInverted = true;
                }
            }
        }
        if (autoInverted) this.autoInvertMayHaveApplied = true;
        setInvert(el, invert);
    }

    private applyStandardAutoInvert(img: HTMLImageElement): void {
        if (img.closest('.heic-lightbox') || img.classList.contains('heic-image')) return;
        if (!this.settings.autoInvertWhiteInDark) {
            img.removeClass('heic-auto-invert');
            return;
        }
        if (!img.complete) {
            if (!img.hasAttribute('data-heic-auto-invert-pending')) {
                img.setAttribute('data-heic-auto-invert-pending', '1');
                img.addEventListener('load', () => {
                    img.removeAttribute('data-heic-auto-invert-pending');
                    this.applyStandardAutoInvert(img);
                }, { once: true });
            }
            return;
        }
        let invert = false;
        if (isDarkTheme(activeDocument) && img.naturalWidth > 0 && img.naturalHeight > 0) {
            const cacheKey = autoInvertCacheKey(img.currentSrc || img.src || '', 'image');
            const cachedInvert = cacheKey ? this.autoInvertCache.get(cacheKey) : undefined;
            if (cachedInvert !== undefined) {
                invert = cachedInvert;
            } else {
                const sampled = isMostlyLightSource(img, img.naturalWidth, img.naturalHeight, activeDocument);
                invert = sampled === true;
                if (cacheKey && sampled !== null) {
                    if (this.autoInvertCache.size >= 256) {
                        const oldest = this.autoInvertCache.keys().next();
                        if (!oldest.done) this.autoInvertCache.delete(oldest.value);
                    }
                    this.autoInvertCache.set(cacheKey, invert);
                }
            }
            if (invert) this.autoInvertMayHaveApplied = true;
        }
        img.toggleClass('heic-auto-invert', invert);
    }

    private refreshRenderedImages() {
        activeDocument.querySelectorAll('.heic-image').forEach(el => {
            if (el.instanceOf(HTMLElement)) this.applyHeicInvert(el);
            const embed = el.closest('.internal-embed');
            if (embed && embed.instanceOf(HTMLElement)) {
                setBackground(embed, this.settings.backgroundMode, this.settings.customBackgroundColor);
            }
        });
        // Always run: applyStandardAutoInvert removes the class when the setting is off
        // or the theme switched to light, so stale inversions are cleared on toggle/css-change.
        activeDocument.querySelectorAll('.internal-embed img, .markdown-preview-view img').forEach(el => {
            if (el.instanceOf(HTMLImageElement)) this.applyStandardAutoInvert(el);
        });
    }

    /* ---- Image tools: menus, width resize, library, batch, import -------- */

    private registerImageTools(): void {
        const msg = getMessages();

        // 1. Paste / drop naming and optional conversion
        this.pasteHandler = new ImagePasteHandler({ app: this.app, getSettings: () => this.settings });
        this.registerEvent(this.app.workspace.on('editor-paste', (evt, editor, info) => {
            void this.pasteHandler?.handlePaste(evt, editor, info);
        }));
        this.registerEvent(this.app.workspace.on('editor-drop', (evt, editor, info) => {
            void this.pasteHandler?.handleDrop(evt, editor, info);
        }));

        // 2. Image library view + commands
        const libraryHost: ImageLibraryHost = {
            app: this.app,
            resolveThumb: file => this.resolveLibraryThumb(file),
            openInLightbox: file => this.openLibraryLightbox(file),
            openBatch: files => { new BatchProcessModal(this.app, { files }).open(); },
            onClosed: () => this.flushPendingCacheRevokes()
        };
        this.libraryHost = libraryHost;
        this.registerView(VIEW_TYPE_IMAGE_LIBRARY, leaf => new ImageLibraryView(leaf, libraryHost));
        this.addRibbonIcon('images', msg.libraryTitle, () => { void this.openImageLibrary(); });
        this.addCommand({
            id: 'open-image-library',
            name: msg.cmdOpenLibrary,
            callback: () => { void this.openImageLibrary(); }
        });
        this.addCommand({
            id: 'clean-unused-images',
            name: msg.cmdCleanUnused,
            callback: () => { void this.openImageLibrary({ filter: 'unused' }); }
        });
        this.addCommand({
            id: 'batch-process-images',
            name: msg.cmdBatchImages,
            callback: () => { this.openBatchModal({ defaultScope: 'note' }); }
        });
        this.addCommand({
            id: 'import-note-images',
            name: msg.cmdImportNoteImages,
            callback: () => { void this.importCurrentNoteImages(); }
        });

        // 3. Context menus
        this.registerDomEvent(activeDocument, 'contextmenu', event => {
            this.lastContextTarget = event.target;
        }, true);
        this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, info) => {
            this.populateEditorImageMenu(menu, editor, info);
        }));
        this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
            this.populateFileImageMenu(menu, file);
        }));

        // 4. Non-destructive display width: Alt+wheel and right-edge drag
        this.registerDomEvent(activeDocument, 'wheel', event => this.handleEmbedWheel(event), { passive: false, capture: true });
        this.registerDomEvent(activeDocument, 'pointermove', event => this.handleEmbedResizeHover(event), true);
        this.registerDomEvent(activeDocument, 'pointerdown', event => this.handleEmbedResizePointerDown(event), true);

        // 5. Dark-mode auto invert re-evaluation on theme switch
        this.registerEvent(this.app.workspace.on('css-change', () => {
            this.refreshRenderedImages();
            this.activeLightbox?.refreshSurface();
        }));
    }

    private findMarkdownViewForElement(el: HTMLElement): MarkdownView | null {
        let found: MarkdownView | null = null;
        this.app.workspace.iterateAllLeaves(leaf => {
            if (found) return;
            const view = leaf.view;
            if (view instanceof MarkdownView && view.containerEl.contains(el)) {
                found = view;
            }
        });
        return found;
    }

    private resolveFileForEmbedElement(embed: HTMLElement, sourcePath?: string): TFile | null {
        const rawSrc = embed.getAttribute('src');
        if (rawSrc) {
            const resolved = this.resolveImageFile(rawSrc.split('|')[0].trim(), sourcePath);
            if (resolved) return resolved;
        }
        const img = embed.querySelector('img');
        if (img instanceof HTMLImageElement && !img.classList.contains('heic-image')) {
            return this.resolveFileFromImg(img, sourcePath);
        }
        return null;
    }

    private getEmbedNaturalWidth(embed: HTMLElement): number {
        const img = embed.querySelector('.heic-image');
        if (img instanceof HTMLImageElement && img.naturalWidth > 0) return img.naturalWidth;
        if (img instanceof HTMLCanvasElement && img.width > 0) return img.width;
        const standard = embed.querySelector('img');
        if (standard instanceof HTMLImageElement && standard.naturalWidth > 0) return standard.naturalWidth;
        const w = Number(embed.getAttribute('width'));
        return Number.isFinite(w) && w > 0 ? w : 0;
    }

    private getEmbedCurrentWidth(embed: HTMLElement): number {
        const size = readEmbedSize(embed);
        if (size.width && size.width > 0) return size.width;
        const rect = embed.getBoundingClientRect();
        if (rect.width > 0) return Math.round(rect.width);
        return 300;
    }

    /**
     * Maps a rendered embed element back to its source occurrence so width edits
     * never touch a different embed of the same image. A single occurrence in
     * the note is unambiguous; with several occurrences only Reading view has a
     * reliable 1:1 DOM-to-source order, otherwise the result is "ambiguous".
     */
    private resolveEmbedWidthTarget(embed: HTMLElement, view: MarkdownView, file: TFile): EmbedWidthTarget | 'ambiguous' | null {
        const ref = { path: file.path, name: file.name };
        const occurrences: EmbedOccurrence[] = findEmbedOccurrences(view.editor.getValue(), ref);
        if (occurrences.length === 0) return null;
        if (occurrences.length === 1) {
            return { line: occurrences[0].line, occurrenceIndex: occurrences[0].indexOnLine };
        }
        let mode = '';
        try {
            mode = view.getMode();
        } catch {
            mode = '';
        }
        if (mode === 'preview') {
            const preview = view.containerEl.querySelector('.markdown-preview-view');
            if (preview) {
                const sourcePath = view.file?.path;
                const domEmbeds = Array.from(preview.querySelectorAll('.internal-embed')).filter(el => {
                    if (!(el.instanceOf(HTMLElement))) return false;
                    if (el.closest('.markdown-embed')) return false;
                    const resolved = this.resolveFileForEmbedElement(el, sourcePath);
                    return !!resolved && resolved.path === file.path;
                });
                const ordinal = domEmbeds.indexOf(embed);
                if (ordinal >= 0 && domEmbeds.length === occurrences.length) {
                    return { line: occurrences[ordinal].line, occurrenceIndex: occurrences[ordinal].indexOnLine };
                }
            }
        }
        return 'ambiguous';
    }

    private notifyAmbiguousWidth(): void {
        new Notice(getMessages().noticeWidthAmbiguous);
    }

    private applyEmbedWidthToEditor(
        editor: Editor,
        file: TFile,
        width: number | null,
        target: EmbedWidthTarget | null,
        notify: boolean
    ): void {
        const outcome = target
            ? updateEmbedWidthInEditor(editor, { path: file.path, name: file.name }, width, target.line, target.occurrenceIndex)
            : updateEmbedWidthInEditor(editor, { path: file.path, name: file.name }, width);
        if (!notify) return;
        const msg = getMessages();
        if (outcome === 'not-found') {
            new Notice(msg.noticeWidthFailed);
        } else if (outcome === 'updated') {
            new Notice(width === null ? msg.noticeWidthReset : msg.noticeWidthUpdated(width));
        }
    }

    private handleEmbedWheel(event: WheelEvent): void {
        if (!event.altKey || event.deltaY === 0) return;
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (target.closest('.heic-lightbox, .modal-container, .flashview-library')) return;
        const embed = target.closest('.internal-embed');
        if (!(embed instanceof HTMLElement)) return;
        if (!embed.querySelector('img, canvas')) return;
        const view = this.findMarkdownViewForElement(embed);
        if (!view || !view.file) return;
        const file = this.resolveFileForEmbedElement(embed, view.file.path);
        if (!file || !this.isAnyImagePath(file.path)) return;

        event.preventDefault();
        event.stopPropagation();

        const widthTarget = this.resolveEmbedWidthTarget(embed, view, file);
        if (widthTarget === 'ambiguous') {
            this.notifyAmbiguousWidth();
            return;
        }
        if (!widthTarget) return;

        const natural = this.getEmbedNaturalWidth(embed);
        const current = this.getEmbedCurrentWidth(embed);
        const baseWidth = current > 0 ? current : (natural > 0 ? natural : 300);
        const step = event.deltaY < 0 ? 1 : -1;
        const delta = Math.max(10, Math.round(baseWidth * 0.1));
        const next = clampEmbedWidth(baseWidth + step * delta);
        if (next === baseWidth) return;
        const width = natural > 0 && next === natural ? null : next;
        this.applyEmbedWidthToEditor(view.editor, file, width, widthTarget, false);
    }

    private handleEmbedResizeHover(event: PointerEvent): void {
        if (this.unloaded || this.resizeDrag || event.pointerType === 'touch') return;
        this.pendingResizeHoverEvent = {
            target: event.target,
            clientX: event.clientX,
            clientY: event.clientY
        };
        if (this.resizeHoverRafId !== null) return;
        this.resizeHoverRafId = activeWindow.requestAnimationFrame(() => {
            this.resizeHoverRafId = null;
            if (this.unloaded || this.resizeDrag) return;
            const pending = this.pendingResizeHoverEvent;
            this.pendingResizeHoverEvent = null;
            if (!pending) return;

            let next: HTMLElement | null = null;
            const target = pending.target;
            if (target instanceof Element && !target.closest('.heic-lightbox, .modal-container, .flashview-library')) {
                const embed = target.closest('.internal-embed');
                if (embed instanceof HTMLElement && embed.querySelector('img, canvas')) {
                    const rect = embed.getBoundingClientRect();
                    if (
                        rect.width > 0 &&
                        Math.abs(pending.clientX - rect.right) <= 14 &&
                        pending.clientY >= rect.top &&
                        pending.clientY <= rect.bottom
                    ) {
                        next = embed;
                    }
                }
            }
            if (next !== this.hoveredResizeEmbed) {
                this.hoveredResizeEmbed?.removeClass('heic-resize-hover');
                next?.addClass('heic-resize-hover');
                this.hoveredResizeEmbed = next;
            }
        });
    }

    private handleEmbedResizePointerDown(event: PointerEvent): void {
        if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.pointerType === 'touch' || Platform.isMobileApp) return;
        const target = event.target;
        if (!(target instanceof Element) || target.closest('.heic-lightbox, .modal-container, .flashview-library')) return;
        const embed = target.closest('.internal-embed');
        if (!(embed instanceof HTMLElement)) return;
        if (!embed.querySelector('img, canvas')) return;
        const rect = embed.getBoundingClientRect();
        if (rect.width <= 0 || Math.abs(event.clientX - rect.right) > 14) return;

        const view = this.findMarkdownViewForElement(embed);
        if (!view || !view.file) return;
        const file = this.resolveFileForEmbedElement(embed, view.file.path);
        if (!file || !this.isAnyImagePath(file.path)) return;

        const widthTarget = this.resolveEmbedWidthTarget(embed, view, file);
        if (widthTarget === 'ambiguous') {
            this.notifyAmbiguousWidth();
            return;
        }
        if (!widthTarget) return;

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        this.stdPointerDown = null;

        const startWidth = Math.round(rect.width);
        this.resizeDrag = {
            embed,
            editor: view.editor,
            file,
            startX: event.clientX,
            startWidth,
            naturalWidth: this.getEmbedNaturalWidth(embed),
            width: startWidth,
            lineHint: widthTarget.line,
            occurrenceIndex: widthTarget.occurrenceIndex,
            moved: false
        };
        embed.addClass('heic-resizing');
        activeDocument.body.addClass('heic-resize-active');

        const onMove = (ev: PointerEvent) => this.handleEmbedResizePointerMove(ev);
        const onEnd = (ev: PointerEvent) => this.finishEmbedResize(ev);
        activeDocument.addEventListener('pointermove', onMove, true);
        activeDocument.addEventListener('pointerup', onEnd, true);
        activeDocument.addEventListener('pointercancel', onEnd, true);
        this.resizeCleanup = () => {
            activeDocument.removeEventListener('pointermove', onMove, true);
            activeDocument.removeEventListener('pointerup', onEnd, true);
            activeDocument.removeEventListener('pointercancel', onEnd, true);
            this.cancelEmbedResize();
        };
    }

    private handleEmbedResizePointerMove(event: PointerEvent): void {
        const drag = this.resizeDrag;
        if (!drag) return;
        const dx = event.clientX - drag.startX;
        if (!drag.moved && Math.abs(dx) < 3) return;
        drag.moved = true;
        event.preventDefault();
        const next = clampEmbedWidth(drag.startWidth + dx);
        if (next === drag.width) return;
        drag.width = next;

        const heicVisual = drag.embed.querySelector('.heic-image');
        const standardVisual = drag.embed.querySelector('img:not(.heic-image), canvas:not(.heic-image)');
        if (heicVisual instanceof HTMLElement) {
            heicVisual.setCssProps({ '--heic-img-w': `${next}px` });
        }
        if (standardVisual instanceof HTMLElement) {
            standardVisual.setCssProps({ '--heic-drag-w': `${next}px` });
            standardVisual.addClass('heic-resize-target');
        }
        drag.embed.setAttribute('width', String(next));
    }

    private finishEmbedResize(event: PointerEvent): void {
        const drag = this.resizeDrag;
        const cleanup = this.resizeCleanup;
        this.resizeCleanup = null;
        this.resizeDrag = null;
        cleanup?.();
        if (!drag) return;
        drag.embed.removeClass('heic-resizing');
        activeDocument.body.removeClass('heic-resize-active');
        if (!drag.moved) return;
        event.preventDefault();
        event.stopPropagation();
        this.suppressStdClickUntil = Date.now() + 400;
        let width: number | null = clampEmbedWidth(drag.width);
        if (drag.naturalWidth > 0 && Math.abs(width - drag.naturalWidth) <= Math.max(2, Math.round(drag.naturalWidth * 0.01))) {
            width = null;
        }
        this.applyEmbedWidthToEditor(drag.editor, drag.file, width, { line: drag.lineHint, occurrenceIndex: drag.occurrenceIndex }, true);
    }

    private cancelEmbedResize(): void {
        const drag = this.resizeDrag;
        this.resizeDrag = null;
        if (!drag) return;
        drag.embed.removeClass('heic-resizing');
        activeDocument.body.removeClass('heic-resize-active');
    }

    private resolveImageFileAtCursor(editor: Editor, sourcePath?: string): TFile | null {
        const cursor = editor.getCursor();
        const line = editor.getLine(cursor.line) ?? '';
        // Pick the image syntax under the cursor first; never assume the first
        // image on the line when the cursor is on another one (or ambiguous).
        const syntax = findImageSyntaxAtCursor(line, cursor.ch);
        if (!syntax) return null;
        const resolved = this.resolveImageFile(syntax.target, sourcePath);
        return resolved && this.isAnyImagePath(resolved.path) ? resolved : null;
    }

    private populateEditorImageMenu(menu: Menu, editor: Editor, info: MarkdownView | MarkdownFileInfo): void {
        const msg = getMessages();
        const sourcePath = info?.file?.path;
        const target = this.lastContextTarget;
        // Consume the recorded target so a stale element never drives a later menu.
        this.lastContextTarget = null;
        let embed: HTMLElement | null = null;
        let img: HTMLImageElement | null = null;
        if (target instanceof Element) {
            const embedEl = target.closest('.internal-embed');
            if (embedEl instanceof HTMLElement) embed = embedEl;
            const imgEl = target.closest('img');
            if (imgEl instanceof HTMLImageElement && !imgEl.classList.contains('heic-image')) img = imgEl;
        }

        let file: TFile | null = null;
        if (embed) file = this.resolveFileForEmbedElement(embed, sourcePath);
        if (!file && img) file = this.resolveFileFromImg(img, sourcePath);
        if (!file) file = this.resolveImageFileAtCursor(editor, sourcePath);

        const noteFile: TFile | null = info?.file ?? this.app.workspace.getActiveFile();

        if (file && this.isAnyImagePath(file.path)) {
            const imageFile = file;
            const cursor = editor.getCursor();
            const cursorLine = cursor.line;
            let widthTarget: EmbedWidthTarget | 'ambiguous' | null = null;
            if (embed) {
                const embedView = this.findMarkdownViewForElement(embed);
                if (embedView) widthTarget = this.resolveEmbedWidthTarget(embed, embedView, imageFile);
            } else {
                // No rendered DOM (Source mode / Live Preview fallback): use the
                // cursor's character range; refuse when it cannot pick one embed.
                const occ = findEmbedOccurrenceAtCursor(
                    editor.getValue(),
                    { path: imageFile.path, name: imageFile.name },
                    cursorLine,
                    cursor.ch
                );
                widthTarget = occ === 'ambiguous'
                    ? 'ambiguous'
                    : occ
                        ? { line: occ.line, occurrenceIndex: occ.indexOnLine }
                        : null;
            }
            const targetLine = typeof widthTarget === 'object' && widthTarget !== null ? widthTarget.line : cursorLine;
            const lineText = editor.getLine(targetLine) ?? '';
            const current = widthTarget === 'ambiguous'
                ? { matched: false, width: null as number | null }
                : typeof widthTarget === 'object' && widthTarget !== null
                    ? readEmbedWidthAt(lineText, { path: imageFile.path, name: imageFile.name }, widthTarget.occurrenceIndex)
                    : { matched: false, width: null as number | null };
            const naturalWidth = embed ? this.getEmbedNaturalWidth(embed) : 0;
            const applyWidth = (value: number | null) => {
                if (widthTarget === 'ambiguous') {
                    this.notifyAmbiguousWidth();
                    return;
                }
                this.applyEmbedWidthToEditor(editor, imageFile, value, widthTarget, true);
            };

            menu.addItem(item => item
                .setTitle(msg.menuOpenInLightbox)
                .setIcon('image')
                .onClick(() => this.openLightboxForMenuFile(imageFile)));
            menu.addSeparator();

            if (naturalWidth > 0) {
                for (const pct of [25, 50, 100, 200]) {
                    const px = clampEmbedWidth(Math.round(naturalWidth * pct / 100));
                    menu.addItem(item => item
                        .setTitle(msg.menuWidthPercent(pct))
                        .setChecked(current.matched && current.width === px)
                        .onClick(() => applyWidth(px)));
                }
            }
            menu.addItem(item => item
                .setTitle(msg.menuWidthReset)
                .setChecked(current.matched && current.width === null)
                .onClick(() => applyWidth(null)));
            menu.addItem(item => item
                .setTitle(msg.menuWidthCustom)
                .onClick(() => {
                    void this.promptCustomWidth(editor, imageFile, current.width ?? (naturalWidth > 0 ? naturalWidth : undefined), widthTarget);
                }));
            menu.addSeparator();
            menu.addItem(item => item
                .setTitle(msg.menuCopyPath)
                .setIcon('copy')
                .onClick(() => { void this.copyImagePath(imageFile); }));
            menu.addItem(item => item
                .setTitle(msg.menuCopyBase64)
                .setIcon('clipboard-copy')
                .onClick(() => { void this.copyImageAsBase64(imageFile); }));
            menu.addItem(item => item
                .setTitle(msg.menuRenameImage)
                .setIcon('pencil')
                .onClick(() => { void this.promptRenameImage(imageFile); }));
            menu.addItem(item => item
                .setTitle(msg.menuTrashImage)
                .setIcon('trash-2')
                .setWarning(true)
                .onClick(() => { void this.confirmTrashImage(imageFile); }));
            return;
        }

        menu.addSeparator();
        menu.addItem(item => item
            .setTitle(msg.menuDownloadExternal)
            .setIcon('download')
            .onClick(() => { void this.importCurrentNoteImages(noteFile); }));
        menu.addItem(item => item
            .setTitle(msg.menuBatchNote)
            .setIcon('images')
            .onClick(() => { this.openBatchModal({ defaultScope: 'note', noteFile }); }));
    }

    private populateFileImageMenu(menu: Menu, file: TAbstractFile): void {
        if (!(file instanceof TFile)) return;
        const msg = getMessages();
        if (this.isAnyImagePath(file.path)) {
            menu.addSeparator();
            menu.addItem(item => item
                .setTitle(msg.menuOpenInLightbox)
                .setIcon('image')
                .onClick(() => this.openLightboxForMenuFile(file)));
            menu.addItem(item => item
                .setTitle(msg.menuCopyPath)
                .setIcon('copy')
                .onClick(() => { void this.copyImagePath(file); }));
            menu.addItem(item => item
                .setTitle(msg.menuCopyBase64)
                .setIcon('clipboard-copy')
                .onClick(() => { void this.copyImageAsBase64(file); }));
            menu.addItem(item => item
                .setTitle(msg.menuRenameImage)
                .setIcon('pencil')
                .onClick(() => { void this.promptRenameImage(file); }));
            menu.addItem(item => item
                .setTitle(msg.menuTrashImage)
                .setIcon('trash-2')
                .setWarning(true)
                .onClick(() => { void this.confirmTrashImage(file); }));
            return;
        }
        if (file.extension.toLowerCase() === 'md') {
            menu.addSeparator();
            menu.addItem(item => item
                .setTitle(msg.menuDownloadExternal)
                .setIcon('download')
                .onClick(() => { void this.importCurrentNoteImages(file); }));
            menu.addItem(item => item
                .setTitle(msg.menuBatchNote)
                .setIcon('images')
                .onClick(() => { this.openBatchModal({ defaultScope: 'note', noteFile: file }); }));
        }
    }

    private openLightboxForMenuFile(file: TFile): void {
        const { items, initialIndex } = this.buildGalleryForScope(file, 'folder');
        if (items.length > 0) {
            this.launchLightbox(items, initialIndex, 'folder');
            return;
        }
        const item = this.isHeicPath(file.path)
            ? this.buildHeicLightboxItem(file, `menu-${file.path}`)
            : this.buildStandardLightboxItem(`menu-${file.path}`, this.app.vault.getResourcePath(file), file.name, file);
        this.launchLightbox([item], 0, 'folder');
    }

    private async promptCustomWidth(
        editor: Editor,
        file: TFile,
        initial: number | undefined,
        target: EmbedWidthTarget | 'ambiguous' | null
    ): Promise<void> {
        const msg = getMessages();
        const value = await promptText(this.app, {
            title: msg.menuWidthCustomTitle,
            description: msg.menuWidthCustomDesc,
            initialValue: initial ? String(Math.round(initial)) : '',
            placeholder: '800',
            confirmText: msg.dialogOk
        });
        if (value === null) return;
        if (target === 'ambiguous') {
            this.notifyAmbiguousWidth();
            return;
        }
        const trimmed = value.trim();
        if (!trimmed) {
            this.applyEmbedWidthToEditor(editor, file, null, target, true);
            return;
        }
        const parsed = Math.round(Number(trimmed));
        if (!Number.isFinite(parsed) || parsed <= 0) {
            new Notice(msg.noticeWidthInvalid);
            return;
        }
        this.applyEmbedWidthToEditor(editor, file, clampEmbedWidth(parsed), target, true);
    }

    private async promptRenameImage(file: TFile): Promise<void> {
        const msg = getMessages();
        const value = await promptText(this.app, {
            title: msg.menuRenameImage,
            description: file.path,
            initialValue: file.basename,
            confirmText: msg.renameConfirm
        });
        if (value === null) return;
        const result = await renameVaultImage(this.app, file, value);
        if (result.ok) {
            new Notice(msg.noticeRenamed(result.file.name));
            return;
        }
        if (result.reason === 'empty') new Notice(msg.renameEmpty);
        else if (result.reason === 'exists') new Notice(msg.renameExists);
        else if (result.reason === 'failed') new Notice(msg.renameFailed);
    }

    private async confirmTrashImage(file: TFile): Promise<void> {
        const msg = getMessages();
        const confirmed = await confirmDialog(this.app, {
            title: msg.trashConfirmTitle,
            body: msg.trashConfirmBody(file.path),
            confirmText: msg.trashConfirmBtn,
            danger: true
        });
        if (!confirmed) return;
        const result = await trashVaultImage(this.app, file, false);
        if (result.trashed) new Notice(msg.trashSuccess(file.name));
        else new Notice(msg.trashFailed);
    }

    private async copyImagePath(file: TFile): Promise<void> {
        const msg = getMessages();
        try {
            await navigator.clipboard.writeText(file.path);
            new Notice(msg.noticeCopied);
        } catch {
            new Notice(msg.noticeCopyFailed);
        }
    }

    private async copyImageAsBase64(file: TFile): Promise<void> {
        const msg = getMessages();
        if (file.stat.size > 20 * 1024 * 1024) {
            new Notice(msg.noticeBase64TooLarge);
            return;
        }
        try {
            const buffer = await this.app.vault.readBinary(file);
            const base64 = arrayBufferToBase64(buffer);
            const mime = mimeForImageExtension(file.extension);
            await navigator.clipboard.writeText(`data:${mime};base64,${base64}`);
            new Notice(msg.noticeBase64Copied);
        } catch {
            new Notice(msg.noticeCopyFailed);
        }
    }

    /** Downscales a decoded image URL into a compact JPEG thumbnail stored in the bounded thumb LRU. */
    private async createBoundedThumbFromUrl(key: string, sourceUrl: string): Promise<string | null> {
        const targetEdge = Math.min(320, Math.max(256, Math.round((this.settings.filmstripSize || 48) * 3)));

        // Preferred path: parse dimensions from a tiny header slice, then let createImageBitmap decode
        // straight to the target size (JPEG uses reduced-resolution decoding, avoiding a full-size <img>).
        try {
            const resp = await fetch(sourceUrl);
            if (resp.ok && typeof createImageBitmap === 'function') {
                const blob = await resp.blob();
                const head = new Uint8Array(await blob.slice(0, 262144).arrayBuffer());
                const dims = parseImageDimensions(head);
                if (dims) {
                    let bmp: ImageBitmap | null = null;
                    let canvas: HTMLCanvasElement | null = null;
                    try {
                        // Constrain a single edge so createImageBitmap preserves aspect ratio after EXIF rotation.
                        bmp = await createImageBitmap(blob, {
                            resizeWidth: targetEdge,
                            resizeQuality: 'medium'
                        });
                        if (this.unloaded) return null;
                        const ratio = Math.min(1, targetEdge / Math.max(bmp.width, bmp.height));
                        const tw = Math.max(1, Math.round(bmp.width * ratio));
                        const th = Math.max(1, Math.round(bmp.height * ratio));
                        canvas = activeDocument.createElement('canvas');
                        canvas.width = tw;
                        canvas.height = th;
                        const ctx = canvas.getContext('2d');
                        if (!ctx) return null;
                        ctx.imageSmoothingEnabled = true;
                        ctx.imageSmoothingQuality = 'medium';
                        ctx.drawImage(bmp, 0, 0, tw, th);
                        const outBlob = await new Promise<Blob | null>(resolve => {
                            canvas!.toBlob(b => resolve(b), 'image/jpeg', 0.75);
                        });
                        if (!outBlob || outBlob.size === 0 || this.unloaded) return null;
                        const url = URL.createObjectURL(outBlob);
                        this.thumbCache.remember(key, {
                            url,
                            inlineBytes: estimateCachedEntryBytes(outBlob.size, tw, th)
                        });
                        return url;
                    } finally {
                        bmp?.close();
                        if (canvas) {
                            canvas.width = 0;
                            canvas.height = 0;
                        }
                    }
                }
            }
        } catch {
            // Fall back to HTMLImageElement below (e.g. SVG/AVIF or fetch-restricted schemes).
        }

        let img: HTMLImageElement | null = null;
        let canvas: HTMLCanvasElement | null = null;
        try {
            img = activeDocument.createElement('img');
            await new Promise<void>((resolve, reject) => {
                img!.onload = () => resolve();
                img!.onerror = () => reject(new Error('thumb load failed'));
                img!.src = sourceUrl;
            });
            if (this.unloaded) return null;
            const nw = img.naturalWidth || 1;
            const nh = img.naturalHeight || 1;
            const ratio = Math.min(1, targetEdge / Math.max(nw, nh));
            const tw = Math.max(1, Math.round(nw * ratio));
            const th = Math.max(1, Math.round(nh * ratio));
            canvas = activeDocument.createElement('canvas');
            canvas.width = tw;
            canvas.height = th;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'medium';
            ctx.drawImage(img, 0, 0, tw, th);
            const blob = await new Promise<Blob | null>(resolve => {
                canvas!.toBlob(b => resolve(b), 'image/jpeg', 0.75);
            });
            if (!blob || blob.size === 0 || this.unloaded) return null;
            const url = URL.createObjectURL(blob);
            this.thumbCache.remember(key, {
                url,
                inlineBytes: estimateCachedEntryBytes(blob.size, tw, th)
            });
            return url;
        } catch {
            return null;
        } finally {
            if (img) img.src = '';
            if (canvas) {
                canvas.width = 0;
                canvas.height = 0;
            }
        }
    }

    private async loadGridThumbSource(sourceUrl: string): Promise<{
        source: CanvasImageSource;
        width: number;
        height: number;
        cleanup: () => void;
    } | null> {
        try {
            const resp = await fetch(sourceUrl);
            if (resp.ok && typeof createImageBitmap === 'function') {
                const blob = await resp.blob();
                // Decode without resizeWidth-only hints so EXIF orientation and aspect stay intact.
                const bmp = await createImageBitmap(blob);
                return { source: bmp, width: bmp.width, height: bmp.height, cleanup: () => bmp.close() };
            }
        } catch {
            // Fall through to HTMLImageElement below.
        }
        const img = activeDocument.createElement('img');
        try {
            await new Promise<void>((resolve, reject) => {
                img.onload = () => resolve();
                img.onerror = () => reject(new Error('grid thumb load failed'));
                img.src = sourceUrl;
            });
            return {
                source: img,
                width: img.naturalWidth || 1,
                height: img.naturalHeight || 1,
                cleanup: () => { img.src = ''; }
            };
        } catch {
            img.src = '';
            return null;
        }
    }

    private async createGridThumbFromUrl(thumbKey: string, sourceUrl: string, fit: GridFitMode, edge: number): Promise<string | null> {
        const hit = this.thumbCache.get(thumbKey);
        if (hit) {
            this.thumbCache.remember(thumbKey, hit);
            return hit.url;
        }
        const loaded = await this.loadGridThumbSource(sourceUrl);
        if (!loaded) return null;
        const canvas = activeDocument.createElement('canvas');
        try {
            if (this.unloaded) return null;
            const plan = computeThumbDrawPlan(loaded.width, loaded.height, fit, edge);
            canvas.width = plan.tw;
            canvas.height = plan.th;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(loaded.source, plan.sx, plan.sy, plan.sw, plan.sh, 0, 0, plan.tw, plan.th);
            const blob = await new Promise<Blob | null>(resolve => {
                canvas.toBlob(b => resolve(b), 'image/jpeg', 0.88);
            });
            if (!blob || blob.size === 0 || this.unloaded) return null;
            const url = URL.createObjectURL(blob);
            this.thumbCache.remember(thumbKey, {
                url,
                inlineBytes: estimateCachedEntryBytes(blob.size, plan.tw, plan.th)
            });
            return url;
        } catch {
            return null;
        } finally {
            loaded.cleanup();
            resetCanvasSize(canvas);
        }
    }

    /** Renders the embedded EXIF JPEG directly to the requested grid size, preserving orientation. */
    private async createExifGridThumb(thumbKey: string, exif: ExifJpegPreview, fit: GridFitMode, edge: number): Promise<string | null> {
        const hit = this.thumbCache.get(thumbKey);
        if (hit) {
            this.thumbCache.remember(thumbKey, hit);
            return hit.url;
        }
        const tempUrl = URL.createObjectURL(new Blob([exif.jpeg], { type: 'image/jpeg' }));
        const loaded = await this.loadGridThumbSource(tempUrl);
        if (!loaded) {
            URL.revokeObjectURL(tempUrl);
            return null;
        }
        const canvas = activeDocument.createElement('canvas');
        try {
            if (this.unloaded) return null;
            const srcW = exif.displayWidth > 0 ? exif.displayWidth : loaded.width;
            const srcH = exif.displayHeight > 0 ? exif.displayHeight : loaded.height;
            const primaryPortrait = srcH > srcW;
            const thumbPortrait = loaded.height > loaded.width;
            const needsPrimaryRot = exif.rotationCCW !== 0 && primaryPortrait !== thumbPortrait;
            const effW = needsPrimaryRot && (exif.rotationCCW === 90 || exif.rotationCCW === 270) ? loaded.height : loaded.width;
            const effH = needsPrimaryRot && (exif.rotationCCW === 90 || exif.rotationCCW === 270) ? loaded.width : loaded.height;
            const plan = computeThumbDrawPlan(effW, effH, fit, edge);
            canvas.width = plan.tw;
            canvas.height = plan.th;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            const scale = fit === 'cover'
                ? Math.max(plan.tw / effW, plan.th / effH)
                : Math.min(plan.tw / effW, plan.th / effH);
            ctx.save();
            ctx.translate(plan.tw / 2, plan.th / 2);
            if (exif.mirrorAxis === 0) ctx.scale(1, -1);
            else if (exif.mirrorAxis === 1) ctx.scale(-1, 1);
            if (needsPrimaryRot) ctx.rotate((-exif.rotationCCW * Math.PI) / 180);
            ctx.drawImage(loaded.source, (-loaded.width * scale) / 2, (-loaded.height * scale) / 2, loaded.width * scale, loaded.height * scale);
            ctx.restore();
            const blob = await new Promise<Blob | null>(resolve => {
                canvas.toBlob(b => resolve(b), 'image/jpeg', 0.88);
            });
            if (!blob || blob.size === 0 || this.unloaded) return null;
            const url = URL.createObjectURL(blob);
            this.thumbCache.remember(thumbKey, {
                url,
                inlineBytes: estimateCachedEntryBytes(blob.size, plan.tw, plan.th)
            });
            return url;
        } catch {
            return null;
        } finally {
            loaded.cleanup();
            resetCanvasSize(canvas);
            try { URL.revokeObjectURL(tempUrl); } catch { /* ignore */ }
        }
    }

    /**
     * Grid-specific thumbnail: cover emits a square crop cut from the source's full-res
     * center window (never a stretched narrow strip), and contain keeps aspect ratio at
     * the grid pixel target. Cached separately from filmstrip/library thumbs.
     */
    private async resolveGridThumb(file: TFile, fit: GridFitMode, edge: number): Promise<string | null> {
        const normFit: GridFitMode = fit === 'contain' ? 'contain' : 'cover';
        const normEdge = Math.min(1024, Math.max(96, Math.round(edge) || 256));
        const key = this.cacheKey(file);
        const thumbKey = `${key}|grid:${normFit}:${normEdge}`;
        const hit = this.thumbCache.get(thumbKey);
        if (hit) {
            this.thumbCache.remember(thumbKey, hit);
            return hit.url;
        }

        if (!this.isHeicPath(file.path)) {
            let resourceUrl: string;
            try {
                resourceUrl = this.app.vault.getResourcePath(file);
            } catch {
                return null;
            }
            return this.createGridThumbFromUrl(thumbKey, resourceUrl, normFit, normEdge);
        }

        const cachedInline = this.cache.get(key);
        if (cachedInline?.url) {
            this.remember(key, cachedInline);
            const thumb = await this.createGridThumbFromUrl(thumbKey, cachedInline.url, normFit, normEdge);
            if (thumb) return thumb;
        }

        try {
            const head = await this.readFileHeadOnce(file, 131072);
            const exif = this.unloaded ? null : extractExifJpegThumbnail(head);
            if (exif) {
                const thumb = await this.createExifGridThumb(thumbKey, exif, normFit, normEdge);
                if (thumb) return thumb;
            }
        } catch {
            // Fall back to inline decode below.
        }

        try {
            const entry = await this.decodeHeicForLightbox(file, false);
            const thumb = await this.createGridThumbFromUrl(thumbKey, entry.url, normFit, normEdge);
            return thumb ?? entry.url;
        } catch {
            return null;
        }
    }

    private async openImageLibrary(preset?: ImageLibraryPreset): Promise<void> {
        const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_IMAGE_LIBRARY);
        let leaf: WorkspaceLeaf | null = existing[0] ?? null;
        if (!leaf) {
            leaf = this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf('tab');
            if (!leaf) return;
            await leaf.setViewState({ type: VIEW_TYPE_IMAGE_LIBRARY, active: true });
        }
        if (preset && leaf.view instanceof ImageLibraryView) {
            leaf.view.applyPreset(preset);
        }
        await this.app.workspace.revealLeaf(leaf);
    }

    private async resolveLibraryThumb(file: TFile): Promise<string | null> {
        if (!this.isHeicPath(file.path)) {
            const key = this.cacheKey(file);
            const hit = this.thumbCache.get(key);
            if (hit) {
                this.thumbCache.remember(key, hit);
                return hit.url;
            }
            let resourceUrl: string;
            try {
                resourceUrl = this.app.vault.getResourcePath(file);
            } catch {
                return null;
            }
            const thumb = await this.createBoundedThumbFromUrl(key, resourceUrl);
            return thumb ?? resourceUrl;
        }
        const key = this.cacheKey(file);
        const hit = this.thumbCache.get(key);
        if (hit) {
            this.thumbCache.remember(key, hit);
            return hit.url;
        }
        const quick = await this.extractQuickHeicThumbUrl(file);
        if (quick) return quick;
        try {
            const entry = await this.decodeHeicForLightbox(file, false);
            const thumb = await this.createBoundedThumbFromUrl(key, entry.url);
            return thumb ?? entry.url;
        } catch {
            return null;
        }
    }

    private openLibraryLightbox(file: TFile): void {
        const { items, initialIndex } = this.buildGalleryForScope(file, 'vault');
        if (items.length > 0) {
            this.launchLightbox(items, initialIndex, 'vault');
        }
    }

    private openBatchModal(options: { files?: TFile[]; defaultScope?: BatchScope; noteFile?: TFile | null } = {}): void {
        new BatchProcessModal(this.app, options).open();
    }

    private async importCurrentNoteImages(noteFile?: TFile | null): Promise<void> {
        const note = noteFile ?? this.app.workspace.getActiveFile();
        const msg = getMessages();
        if (!note || note.extension.toLowerCase() !== 'md') {
            new Notice(msg.importImagesNone);
            return;
        }
        const progress: { notice: Notice | null } = { notice: null };
        try {
            await importNoteImages(this.app, note, (message, options) => {
                if (options?.progress) {
                    if (progress.notice) {
                        progress.notice.setMessage(message);
                    } else {
                        progress.notice = new Notice(message, 0);
                    }
                    return;
                }
                progress.notice?.hide();
                progress.notice = null;
                new Notice(message, 4000);
            });
        } finally {
            progress.notice?.hide();
            progress.notice = null;
        }
    }
}
