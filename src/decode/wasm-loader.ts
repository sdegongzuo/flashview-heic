import { App, Platform, PluginManifest } from 'obsidian';

function base64ToUint8Array(base64: string): Uint8Array {
    if (typeof Buffer !== 'undefined') {
        const buf = Buffer.from(base64, 'base64');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

async function gunzipBytes(compressed: Uint8Array): Promise<Uint8Array> {
    if (typeof DecompressionStream !== 'undefined') {
        const copy = new Uint8Array(compressed.byteLength);
        copy.set(compressed);
        const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'));
        const ab = await new Response(stream).arrayBuffer();
        return new Uint8Array(ab);
    }

    if (Platform.isDesktopApp) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports -- Node built-in zlib is only available on desktop Electron.
        const zlib = require('zlib') as typeof import('zlib');
        const out = zlib.gunzipSync(compressed);
        return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    }

    throw new Error('Gzip decompression is not supported in this runtime');
}

/**
 * Loads the libheif WASM binary lazily when the software fallback pipeline is needed.
 *
 * Loading priority:
 * 1. Optional external `libheif.wasm` next to `main.js` (useful for local development or custom builds).
 * 2. Embedded gzip-compressed SIMD128 `libheif.wasm` inside `main.js` — decoded & decompressed
 *    strictly on demand so Obsidian's 3-file official Community Plugins installer works 100% offline
 *    with zero startup cost when WebCodecs hardware decoding handles everything.
 */
export async function loadLibheifWasmBytes(app: App, manifest: PluginManifest): Promise<Uint8Array> {
    const pluginDir = manifest.dir || `${app.vault.configDir}/plugins/${manifest.id}`;
    const wasmRelPath = `${pluginDir}/libheif.wasm`;

    const adapter = app.vault.adapter as unknown as {
        exists?: (p: string) => Promise<boolean>;
        getFullPath?: (p: string) => string;
        getResourcePath?: (p: string) => string;
        readBinary: (p: string) => Promise<ArrayBuffer>;
    };

    // 1. Optional external libheif.wasm override (only read if present on disk).
    try {
        const hasExternal = typeof adapter.exists === 'function' ? await adapter.exists(wasmRelPath) : false;
        if (hasExternal) {
            if (Platform.isDesktopApp && typeof adapter.getFullPath === 'function') {
                const fullPath = adapter.getFullPath(wasmRelPath);
                if (fullPath) {
                    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Node built-in fs is only available on desktop Electron.
                    const fsPromises = (require('fs') as typeof import('fs')).promises;
                    const nodeBuf = await fsPromises.readFile(fullPath);
                    if (nodeBuf.byteLength > 0) {
                        return new Uint8Array(nodeBuf.buffer, nodeBuf.byteOffset, nodeBuf.byteLength);
                    }
                }
            }
            const ab = await adapter.readBinary(wasmRelPath);
            if (ab.byteLength > 0) {
                return new Uint8Array(ab);
            }
        }
    } catch {
        // External file absent or unreadable; fall through to embedded gzipped binary.
    }

    // 2. Embedded lazy gzipped WASM (standard 3-file Obsidian Community Plugins bundle).
    if (typeof __FLASHVIEW_WASM_GZIP_B64__ === 'string' && __FLASHVIEW_WASM_GZIP_B64__.length > 0) {
        const compressed = base64ToUint8Array(__FLASHVIEW_WASM_GZIP_B64__);
        return gunzipBytes(compressed);
    }

    throw new Error('libheif.wasm binary is unavailable');
}
