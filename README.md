# FlashView HEIC

[中文说明](./README.zh-CN.md)

**The fastest HEIC/HEIF & image viewer for Obsidian — with hardware-accelerated decoding on desktop & mobile, instant progressive previews, HDR/Display P3 color accuracy, and a unified fullscreen lightbox for all image formats.**

---

## Positioning

Obsidian does not natively render `.heic` / `.heif` photos due to Chromium licensing restrictions. That usually leaves you with two bad choices: **batch-converting every iPhone / phone photo into bulky JPGs/PNGs** (wasting storage and losing original HEIC/HDR files), or **using slow single-threaded WASM plugins** that take seconds per photo, freeze the UI, and stall on mobile.

**FlashView HEIC** eliminates that compromise:

1. **Keep your original phone HEIC photos untouched** — drop or sync `.heic` / `.heif` photos straight from your iPhone or camera into Obsidian with zero format conversion, saving storage space and preserving original files, wide-gamut P3, and 10-bit HDR data.
2. **True native viewing experience** — standard `![[photo.heic]]` embeds open in milliseconds with hardware acceleration on both desktop and mobile, feeling indistinguishable from built-in JPG/PNG images in Reading View and Live Preview.
3. **One unified fullscreen lightbox for all images** — seamlessly handles HEIC alongside JPG, PNG, WebP, GIF, SVG, AVIF, and more, so you don't need to stack separate HEIC and lightbox plugins.
4. **100% in-memory, zero disk cache** — no converted copies, no hidden cache folders, zero cloud-sync or Git pollution, and 100% local privacy.

---

## Why FlashView HEIC?

| Capability | Typical HEIC Plugins | **FlashView HEIC** |
| :--- | :--- | :--- |
| **Decode Engine** | Single-threaded main-thread WASM | **WebCodecs HEVC hardware decode + WebGL2 GPU tile compositor** |
| **Mobile Experience** | Slow, high memory, frequent stalls | **Mobile hardware decoding** (with dedicated Android MediaCodec stability pipeline) |
| **Time to First Visual** | Multi-second blank placeholder | **Instant (~tens of ms)** via 128 KB head-peek Exif / `thmb` progressive preview |
| **Fallback Pipeline** | Main-thread blocking decode | **SIMD128 multi-worker `libheif` WASM** + WebGL2 YUV420 shader |
| **Color & HDR** | 8-bit sRGB only (HDR looks washed out) | **Display P3 wide gamut + 10-bit HDR (PQ / HLG) tone mapping** |
| **Other Image Formats** | HEIC only | **Full-featured gallery lightbox for all standard image formats** |
| **Disk Cache & Sync** | Temp files or duplicate JPG/PNG exports | **100% in-memory — zero disk cache, zero vault/sync bloat** |
| **Startup Impact** | Multi-MB bundled JS parsed at launch | **Lightweight core bundle** with deferred, non-blocking startup |

---

## Core Advantages

### ⚡ Instant Progressive Display
- **128 KB Head-Peek Preview**: Reads only the header of an HEIC file first to extract its embedded Exif JPEG or HEIF `thmb` thumbnail, rendering a crisp preview almost immediately while full-resolution decoding completes in the background.
- **Viewport-Aware & Prefetching**: Prioritizes visible embeds and smoothly prefetches nearby images as you scroll.
- **Zero Flicker in Live Preview**: Preserves decoded canvases across Obsidian Live Preview DOM rebuilds to eliminate redundant re-decoding and visual flashing.

### 🚀 Hardware-Accelerated Decoding (Desktop & Mobile)
- **Custom ISOBMFF / HEIF Parser + WebCodecs**: Parses HEIF grids, single frames, rotation (`irot`), and mirroring (`imir`) directly in TypeScript and feeds HEVC payloads straight into hardware `VideoDecoder`.
- **WebGL2 GPU Tile Compositor**: Assembles multi-tile camera photos on the GPU without grid seams or main-thread stalls.
- **Battle-Tested on Android**: Engineered specifically around Android MediaCodec / `HardwareBuffer` / `AImageReader` constraints to prevent green-block corruption, frozen tiles, and decoder pool exhaustion.

### 🧩 SIMD128 Multi-Worker WASM Fallback
- Whenever hardware decoding is unavailable or a file uses features like an alpha transparency channel or non-HEVC profile, FlashView HEIC transparently falls back to a **SIMD128-compiled `libheif` WebAssembly worker pool**.
- Shares a single compiled `WebAssembly.Module` across workers, uses row-level work-stealing, and offloads YUV420→RGB conversion and scaling to WebGL2 shaders.

### 🎨 Accurate Wide-Gamut & HDR Color
- **Display P3 Canvas Output**: Keeps vibrant iPhone and modern camera colors intact on P3-capable screens.
- **10-bit HDR Tone Mapping**: Automatically detects PQ and HLG transfer curves and tone-maps HDR photos cleanly so highlights never clip or look dull.
- **Transparency & Dark-Mode Controls**: Configurable transparent / black / white / custom backgrounds and one-click color inversion for scanned documents.

### 🖼️ Unified Fullscreen Lightbox for All Images
Click or tap any image in your notes (HEIC or standard JPG / PNG / WebP / GIF / SVG / AVIF) to open a fast, responsive gallery viewer:
- **Zoom & Pan**: Mouse wheel, pinch-to-zoom, double-click / double-tap, drag to pan, and automatic **on-demand high-resolution decode** when zooming deep into an HEIC photo.
- **Gallery Navigation**: Previous/next switching across all images in the current note, optional loop navigation, and a toggleable **bottom thumbnail filmstrip**.
- **Practical Actions**: 90° rotation, one-click copy image to clipboard, background cycling, color invert, pure immersive mode (hide toolbar), plus desktop "Reveal in folder" and "Open in default app".
- **Photo Info Card (`E` or ⓘ in the toolbar)**: Shows resolution, file size, bit depth / HDR / P3, decoder engine (hardware / WASM), plus camera, lens, focal length, aperture, shutter, ISO, capture time, and a one-click copy of the `![[...]]` embed link.
- **On-Demand JPG / PNG Export & System Share**: Save the current image as JPG or PNG straight from memory (mobile opens the native OS share sheet) — still zero cache or extra copies written to your vault.
- **Mobile-Safe Top Layer**: Uses native `<dialog>` top-layer rendering so controls never collide with Obsidian's mobile navigation bars or safe areas.

### 🗂️ Native FileView Everywhere
- Registers a dedicated file view via `registerExtensions(['heic', 'heif'])`: clicking a `.heic` / `.heif` in the file explorer, following `[[photo.heic]]` links, hover Page Preview, and Canvas file nodes all render natively just like JPG/PNG, and clicking the image opens the lightbox.

### 🪶 100% In-Memory, Zero Disk Cache & Sync-Friendly
- **Zero Disk Footprint**: All decoding, compositing, and thumbnail generation happen strictly in memory — never writing temporary images, thumbnail caches, or hidden cache directories to your disk or vault.
- **Zero Sync & Git Pollution**: Keeps your vault completely clean, avoiding unnecessary sync traffic or conflicts in Obsidian Sync, iCloud, OneDrive, Syncthing, or Git.
- **Smart Byte-Budget LRU Memory Management**: Keeps recently viewed images fast in RAM under a strict byte budget with automatic eviction, preventing memory bloat on long sessions and mobile devices.
- **100% Local & Offline**: Every photo stays on your device — zero uploads, zero external APIs.

---

## Lightbox Shortcuts

| Key | Action |
| :--- | :--- |
| `←` / `→`, `A` / `D`, `K` / `J`, `PageUp` / `PageDown`, `Space` | Previous / Next image |
| `Home` / `End` | Jump to first / last image |
| `+` / `-`, `↑` / `↓`, Scroll wheel | Zoom in / out |
| `0` | Reset zoom & rotation |
| `R` / `Shift+R` | Rotate 90° clockwise / counter-clockwise |
| `T` | Toggle thumbnail filmstrip |
| `H` | Toggle pure immersive mode (hide/show toolbar) |
| `B` | Cycle lightbox background (default / black / white) |
| `I` | Toggle color invert |
| `E` | Toggle photo info card |
| `Ctrl+C` / `Cmd+C` | Copy current image |
| `Esc` | Close lightbox |

---

## Status

> [!NOTE]
> **FlashView HEIC** is currently being packaged for its standalone `v1.0.0` release and upcoming **Obsidian Community Plugins** submission.

---

## Credits & License

Released under the [MIT License](./LICENSE).

Early versions of the project were originally inspired by and forked from [kiaraorq/heic-viewer](https://github.com/kiaraorq/heic-viewer), before being completely re-architected around WebCodecs hardware decoding, WebGL2 compositing, SIMD128 multi-worker WASM, HDR/P3 color pipelines, and a unified all-format lightbox.
