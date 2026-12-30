# FlashView HEIC

[中文说明](./README.zh-CN.md)

**The fastest HEIC/HEIF & image viewer for Obsidian — hardware-accelerated decoding on desktop & mobile, 100% in-memory instant opens, HDR/Display P3 color accuracy, and a unified fullscreen lightbox for all image formats.**

---

## Positioning

Obsidian does not natively render `.heic` / `.heif` photos due to Chromium licensing restrictions. Existing HEIC plugins in the Obsidian ecosystem all feel like **incomplete half-measures**:

- **Painfully slow & laggy**: Single-threaded main-thread WASM decoders take seconds per phone photo, freezing the UI, heating up devices, and ruining scrolling in image-heavy notes.
- **No mobile support**: Plugins relying on desktop OS tools, external CLIs, or Node-only APIs break completely on iOS and Android — the very devices where HEIC photos are captured most.
- **Forced conversion or vault pollution**: Either you batch-convert HEIC photos into bulky JPGs/PNGs (wasting storage, sync traffic, and HDR data), or plugins leave behind disk caches that pollute cloud sync and Git.
- **Fragmented & unfinished**: Washed-out HDR colors, flickering Live Preview embeds, missing FileView/Canvas support, and no built-in lightbox — forcing you to stack multiple plugins.

**FlashView HEIC** ends those compromises with a **complete, cross-platform, native-grade HEIC viewing solution**:

1. **Keep your original phone HEIC photos untouched** — drop or sync `.heic` / `.heif` photos straight from your iPhone or camera into Obsidian with zero format conversion, saving storage space and preserving original files, wide-gamut P3, and 10-bit HDR data.
2. **True native viewing experience** — standard `![[photo.heic]]` embeds open in milliseconds with hardware acceleration on both desktop and mobile, feeling indistinguishable from built-in JPG/PNG images in Reading View and Live Preview.
3. **One unified fullscreen lightbox for all images** — seamlessly handles HEIC alongside JPG, PNG, WebP, GIF, SVG, AVIF, and more, so you don't need to stack separate HEIC and lightbox plugins.
4. **In-memory viewing, zero disk cache** — HEIC decoding, thumbnails and viewing write no converted copies or hidden cache folders, keeping cloud sync and Git clean. Batch processing briefly creates a hidden `.flashview-backups/` recovery copy that is removed automatically on success; pasted/dropped images and explicitly downloaded external images are saved to your vault.

---

## Why FlashView HEIC?

| Capability | Typical HEIC Plugins | **FlashView HEIC** |
| :--- | :--- | :--- |
| **Decode Engine** | Single-threaded main-thread WASM | **WebCodecs HEVC hardware decode + WebGL2 GPU tile compositor** |
| **Mobile Experience** | Unsupported (desktop-only), or slow, high memory, and prone to stalls | **Mobile hardware decoding** (with dedicated Android MediaCodec stability pipeline) |
| **Time to First Visual** | Multi-second blank placeholder | **Instant (~tens of ms)** via 128 KB head-peek Exif / `thmb` progressive preview |
| **Fallback Pipeline** | Main-thread blocking decode | **SIMD128 multi-worker `libheif` WASM** + WebGL2 YUV420 shader |
| **Color & HDR** | 8-bit sRGB only (HDR looks washed out) | **Display P3 wide gamut + 10-bit HDR (PQ / HLG) tone mapping** |
| **Other Image Formats** | HEIC only | **Full-featured gallery lightbox for all standard image formats** |
| **Disk Cache & Sync** | Temp files or duplicate JPG/PNG exports | **In-memory viewing — zero disk cache, zero vault/sync bloat** (batch backups are temporary and auto-cleaned) |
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
- **Precision Zoom, 1:1 Pixels & Minimap**: Mouse wheel, pinch-to-zoom, double-click / double-tap (configurable `2×` or `1:1` actual pixels), `1` shortcut for true 1:1 pixel inspection, automatic **on-demand high-resolution HEIC decode**, and a floating **Zoom Minimap** when zoomed in deep.
- **Gallery Scopes, Grid Overview & Filmstrip**: Switch gallery scope live between **Current Note**, **Current Folder**, and **All Vault Images**; open the lazy-loaded **Gallery Grid (`G`)** with live filename search; customize the frosted **Thumbnail Filmstrip (`T`)** on the Bottom, Left, or Right (`36–192 px`) directly inside the lightbox; and run an auto-advancing **Slideshow (`P`)** (`3s / 5s / 10s`).
- **Live Photo & Android Motion Photo**: Automatically detects companion `.mov` / `.mp4` Live Photos and Android Motion Photo embedded MP4 trailers purely in memory with a floating **LIVE** playback badge and sound toggle.
- **Side-by-Side & Split Curtain Compare (`C`)**: Compare any two gallery images side-by-side or with a draggable split curtain, with synchronized cursor-centered zoom and drag pan.
- **In-Memory Crop & Annotate (`M`)**: Crop with rule-of-thirds overlay and draw rectangles, arrows, freehand pen, or real pixel-block mosaic blur — copy or export PNG/JPG straight from memory without modifying original vault files.
- **Photo Info, GPS Maps & Backlinks (`E`)**: Shows resolution, file size, bit depth / HDR / P3, decoder engine, EXIF camera & exposure details, parsed **GPS coordinates with one-click OpenStreetMap / Google / Apple / Amap links**, smart copy buttons (`![[path]]`, `![[path|600]]`, and formatted photo caption), and clickable **Note Backlinks** listing every note that embeds the image.
- **Vault File Actions**: **Inline rename** (automatically updates all vault links via `FileManager`), **Move to trash (`Delete`)** with optional cleanup of active-note embeds, one-click clipboard copy, on-demand **JPG / PNG Export & System Share**, plus desktop "Reveal in folder" and "Open in default app".
- **Uncluttered UI & Keyboard Cheatsheet (`?`)**: Collision-aware top bar (fades smoothly when overlapping large images and wakes on hover), compact `⋯` overflow menu (or expanded mode in settings), pure immersive mode (`H`), and an instant `?` keyboard shortcuts reference.
- **Mobile-Safe Top Layer**: On mobile the lightbox is hosted in an Obsidian `Modal` so Obsidian dismisses its own chrome and routes back-button/close handling through the modal lifecycle; on desktop it uses native `<dialog>` top-layer rendering. Controls never collide with Obsidian's mobile navigation bars or safe areas.

### 🗂️ Native FileView Everywhere
- Registers a dedicated file view via `registerExtensions(['heic', 'heif'])`: clicking a `.heic` / `.heif` in the file explorer, following `[[photo.heic]]` links, hover Page Preview, and Canvas file nodes all render natively just like JPG/PNG, and clicking the image opens the lightbox.

### 🪶 In-Memory Viewing, Zero Disk Cache & Sync-Friendly
- **Zero Disk Footprint for Viewing**: All HEIC decoding, compositing, and thumbnail generation happen strictly in memory — never writing temporary images, thumbnail caches, or hidden cache directories to your disk or vault. Batch processing briefly writes a hidden `.flashview-backups/` recovery copy before overwriting a file and removes it (and the empty folder) after a successful write; a copy stays on disk only when a write fails, and its path is reported in a notice.
- **Zero Sync & Git Pollution**: Viewing leaves your vault completely clean, avoiding unnecessary sync traffic or conflicts in Obsidian Sync, iCloud, OneDrive, Syncthing, or Git.
- **Smart Byte-Budget LRU Memory Management**: Keeps recently viewed images fast in RAM under a strict byte budget with automatic eviction, preventing memory bloat on long sessions and mobile devices.
- **Local Processing, On-Demand Network**: Viewing, decoding and metadata parsing stay on your device — zero uploads and zero external APIs. Network requests are made only when you explicitly run the command to download external (http/https) images into the vault, or when copying/exporting an external cross-origin image that cannot be read directly; pasted or dropped images are saved to your vault like normal attachments.

---

### 🛠️ Note Image Tools: Library, Batch, Paste Naming & Menus
- **Image Library View**: Open the **Image Library** from the ribbon, command palette, or context menus to browse every vault image with lazy in-memory thumbnails (HEIC uses embedded EXIF thumbs), filename search, sorting (newest / oldest / largest / name), an **Unused only** filter, and multi-select for batch processing or moving to trash. A file only counts as unused once Obsidian's link index has resolved and no note references it; the filter is labelled **No references detected** because references from Canvas, HTML/iframes or other plugins may not be visible — the delete confirmation lists sample paths and re-checks the live link count before each file is moved to trash (files that became referenced are skipped; any Markdown note change invalidates readiness until Obsidian finishes resolving links again, and the cleanup stops skipping the remaining files meanwhile).
- **Batch Processing**: Compress (JPEG / WebP), convert to WebP / JPEG / PNG, resize by longest edge, grayscale, or invert — scoped to the current note, current folder, whole vault, or a library selection. Only PNG / JPG / WebP / BMP / AVIF are considered (files whose actual bytes do not match their extension are skipped, as are GIF / SVG / HEIC and animated images), and each operation applies only to the formats it supports (shown before running). Before overwriting, the hidden `.flashview-backups/` folder is created if needed and a recovery copy is saved there (the file is skipped if either cannot be done); same-format results overwrite in place only when the file is unchanged since it was read, restoring the original bytes if the write fails (keeping and reporting any on-disk copy that could not be cleaned up); format changes rename through `FileManager` and switch the extension, aborting if the file changes during the rename and rolling back the rename and original bytes if writing fails. Any recovery backup kept on disk is reported in a notice. A run cannot start while another batch is in progress.
- **Readable Paste & Drop Names**: Pasted or dropped screenshots and photos are renamed with the `{note}-{date}-{n}` template (customizable), optionally re-encoded to WebP / JPEG for PNG / BMP / TIFF sources, and downscaled to a maximum longest edge. HEIC originals are never auto-converted. If the re-encoded result would be larger (e.g. resize-only), the original is kept; embeds are inserted only if the note, cursor and selection are still the same, otherwise images are saved and you're told they were not inserted.
- **Non-Destructive Display Width**: Change how an embedded image is displayed without touching the image file — **Alt + mouse wheel** over an embed, drag its **right edge**, or pick right-click presets **25% / 50% / 100% / 200%**, custom width, or reset. Widths are written back to the note as `|300` / `![alt|300](…)`.
- **Right-Click Menus & Commands**: Open in lightbox, width presets, copy path, copy as Base64 (original bytes, EXIF/metadata preserved), rename, move to trash; note-level items download external (http/https) and Base64 images into the vault (bounded per run) and batch-process the note's images. When downloading external images, only Markdown image destinations are rewritten — alt text, size and title are kept, links that can't be downloaded stay untouched, and raw HTML `<img>` tags, comments and indented code blocks are left as-is. Width edits target the right embed when a note embeds the same image several times; without rendered embeds (Source mode) the cursor position picks the embed (or the image at the cursor on a line with several different images), and when it is ambiguous a notice asks you to edit the note text. Commands and ribbon entries cover the library, unused-image cleanup, batch processing, and note image download.
- **Metadata-Free Export with Optional Watermark**: Exports and shares are re-encoded through canvas (no EXIF / GPS) and can optionally draw a bottom-right text watermark; clipboard copies are never watermarked. Copying as Base64 is not an export — it copies the original file bytes, metadata included, as the menu and notice say.
- **Dark-Mode Auto Invert**: Optionally auto-invert mostly white, neutral images (screenshots) in dark themes for both standard images and HEIC; photos are left untouched. Toggling the setting off or switching back to a light theme removes the invert from already-rendered images. Manual invert (`I`) always wins in the lightbox.

---

## Lightbox Shortcuts

| Key | Action |
| :--- | :--- |
| `←` / `→`, `A` / `D`, `K` / `J`, `PageUp` / `PageDown`, `Space` | Previous / Next image (or pause/resume slideshow) |
| `Home` / `End` | Jump to first / last image |
| `G` | Open gallery grid overview (with filename search) |
| `P` | Start / pause slideshow |
| `+` / `-`, `↑` / `↓`, Scroll wheel | Zoom in / out |
| `0` | Reset zoom & rotation |
| `1` | Toggle 1:1 actual pixels |
| `R` / `Shift+R` | Rotate 90° clockwise / counter-clockwise |
| `T` | Toggle thumbnail filmstrip |
| `H` | Toggle pure immersive mode (hide/show toolbar) |
| `B` | Cycle lightbox background (default / black / white) |
| `I` | Toggle color invert |
| `E` | Toggle photo info card (EXIF, GPS, backlinks & smart copy) |
| `C` | Compare two images (side-by-side / split curtain) |
| `M` | Open in-memory crop & annotate editor |
| `Ctrl+C` / `Cmd+C` | Copy current image |
| `Delete` | Move current image to trash (with confirmation) |
| `?` | Open keyboard shortcuts cheatsheet |
| `Esc` | Close active popover / overlay / lightbox |

---

## Status

> [!NOTE]
> **FlashView HEIC** is available in the **Obsidian Community Plugins** directory. Install it from **Settings → Community plugins → Browse**, or grab `main.js`, `manifest.json`, and `styles.css` from [GitHub Releases](https://github.com/sdegongzuo/flashview-heic/releases).

---

## Credits & License

Released under the [MIT License](./LICENSE).

Early versions of the project were originally inspired by and forked from [kiaraorq/heic-viewer](https://github.com/kiaraorq/heic-viewer), before being completely re-architected around WebCodecs hardware decoding, WebGL2 compositing, SIMD128 multi-worker WASM, HDR/P3 color pipelines, and a unified all-format lightbox.
