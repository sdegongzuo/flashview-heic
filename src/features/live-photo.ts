import type { App, TFile } from 'obsidian';

function isVaultFile(node: unknown): node is TFile {
    return (
        typeof node === 'object' &&
        node !== null &&
        'extension' in node &&
        'basename' in node &&
        'stat' in node
    );
}

export interface LivePhotoSource {
    videoUrl: string;
    ownedBlobUrl: boolean;
    kind: 'apple-companion' | 'android-motion';
}

export interface LivePhotoLabels {
    liveBadge: string;
    livePlaying: string;
    liveHint: string;
    muteToggle: string;
}

const MOTION_PHOTO_MAX_BYTES = 30 * 1024 * 1024;
const MIN_MP4_BYTES = 4096;
const MP4_BRANDS = new Set(['mp42', 'isom', 'mp41', 'avc1', 'M4V ']);
const MOTION_PHOTO_EXTS = new Set(['jpg', 'jpeg', 'heic', 'heif']);
const LIVE_COMPANION_EXTS = ['mov', 'mp4'] as const;
const HOLD_PLAY_DELAY_MS = 180;

function readFourCC(bytes: Uint8Array, offset: number): string {
    return String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3]
    );
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
    return (
        ((bytes[offset] << 24) >>> 0) +
        (bytes[offset + 1] << 16) +
        (bytes[offset + 2] << 8) +
        bytes[offset + 3]
    ) >>> 0;
}

function isPrintableAscii4(bytes: Uint8Array, offset: number): boolean {
    for (let i = 0; i < 4; i++) {
        const c = bytes[offset + i];
        if (c < 0x20 || c > 0x7e) return false;
    }
    return true;
}

function isValidMp4FtypAt(bytes: Uint8Array, offset: number): boolean {
    if (offset < 0 || offset + 16 > bytes.length) return false;
    if (bytes.length - offset < MIN_MP4_BYTES) return false;
    if (
        bytes[offset + 4] !== 0x66 || // 'f'
        bytes[offset + 5] !== 0x74 || // 't'
        bytes[offset + 6] !== 0x79 || // 'y'
        bytes[offset + 7] !== 0x70    // 'p'
    ) {
        return false;
    }
    const boxSize = readUint32BE(bytes, offset);
    if (boxSize < 16 || boxSize > 256 || boxSize % 4 !== 0 || offset + boxSize > bytes.length) {
        return false;
    }
    const majorBrand = readFourCC(bytes, offset + 8);
    if (!MP4_BRANDS.has(majorBrand)) return false;

    for (let p = offset + 16; p + 4 <= offset + boxSize; p += 4) {
        if (!isPrintableAscii4(bytes, p)) return false;
    }
    return true;
}

function findAsciiMarker(bytes: Uint8Array, marker: string, start: number, end: number): number {
    const mLen = marker.length;
    if (mLen === 0 || end - start < mLen) return -1;
    const first = marker.charCodeAt(0);
    const limit = end - mLen;
    for (let i = start; i <= limit; i++) {
        if (bytes[i] !== first) continue;
        let matched = true;
        for (let j = 1; j < mLen; j++) {
            if (bytes[i + j] !== marker.charCodeAt(j)) {
                matched = false;
                break;
            }
        }
        if (matched) return i;
    }
    return -1;
}

function extractXmpText(bytes: Uint8Array): string | null {
    const scanEnd = Math.min(bytes.length, 256 * 1024);
    const start = findAsciiMarker(bytes, '<x:xmpmeta', 0, scanEnd);
    if (start < 0) return null;
    const endMarker = '</x:xmpmeta>';
    const endSearchLimit = Math.min(bytes.length, start + 128 * 1024);
    const end = findAsciiMarker(bytes, endMarker, start, endSearchLimit);
    if (end < 0) return null;
    const slice = bytes.subarray(start, end + endMarker.length);
    try {
        return new TextDecoder('utf-8', { fatal: false }).decode(slice);
    } catch {
        let out = '';
        for (let i = 0; i < slice.length; i++) out += String.fromCharCode(slice[i]);
        return out;
    }
}

function resolveOffsetFromXmp(bytes: Uint8Array, xmp: string): number {
    // Legacy Google Pixel MicroVideoOffset (bytes from end of file)
    const microMatch = /GCamera:MicroVideoOffset\s*=\s*["'](\d+)["']/.exec(xmp)
        ?? /<GCamera:MicroVideoOffset>\s*(\d+)\s*<\/GCamera:MicroVideoOffset>/.exec(xmp);
    if (microMatch) {
        const offsetFromEnd = Number(microMatch[1]);
        const pos = bytes.length - offsetFromEnd;
        if (Number.isFinite(pos) && isValidMp4FtypAt(bytes, pos)) {
            return pos;
        }
    }

    // Android Motion Photo v2 Container:Directory Item with video/mp4 or MotionPhoto semantic
    const itemRegex = /<Container:Item\b([^>]*?)\/?>/g;
    let match: RegExpExecArray | null;
    while ((match = itemRegex.exec(xmp)) !== null) {
        const attrs = match[1];
        const isVideo = /Item:Mime\s*=\s*["']video\/mp4["']/i.test(attrs)
            || /Item:Semantic\s*=\s*["']MotionPhoto["']/i.test(attrs);
        if (!isVideo) continue;
        const lenMatch = /Item:Length\s*=\s*["'](\d+)["']/.exec(attrs);
        if (!lenMatch) continue;
        const length = Number(lenMatch[1]);
        const padMatch = /Item:Padding\s*=\s*["'](\d+)["']/.exec(attrs);
        const padding = padMatch ? Number(padMatch[1]) : 0;
        if (!Number.isFinite(length) || length < MIN_MP4_BYTES) continue;

        for (const candidate of [bytes.length - length, bytes.length - length - padding]) {
            if (isValidMp4FtypAt(bytes, candidate)) {
                return candidate;
            }
        }
    }

    // Generic fallback when Item:Length appears as an attribute near video/mp4
    const videoLenFallback = /video\/mp4[\s\S]{0,160}?Item:Length\s*=\s*["'](\d+)["']/i.exec(xmp)
        ?? /Item:Length\s*=\s*["'](\d+)["'][\s\S]{0,160}?video\/mp4/i.exec(xmp);
    if (videoLenFallback) {
        const pos = bytes.length - Number(videoLenFallback[1]);
        if (Number.isFinite(pos) && isValidMp4FtypAt(bytes, pos)) {
            return pos;
        }
    }

    return -1;
}

function getHeicPrimaryEndOffset(bytes: Uint8Array): number {
    if (bytes.length < 16) return -1;
    if (
        bytes[4] !== 0x66 || bytes[5] !== 0x74 ||
        bytes[6] !== 0x79 || bytes[7] !== 0x70
    ) {
        return -1;
    }
    const major = readFourCC(bytes, 8);
    if (major !== 'heic' && major !== 'heix' && major !== 'mif1' && major !== 'msf1' && major !== 'hevc' && major !== 'heis') {
        return -1;
    }
    // Walk top-level ISOBMFF boxes; stop if an MP4 ftyp box begins a trailer.
    let pos = 0;
    while (pos + 8 <= bytes.length) {
        const size = readUint32BE(bytes, pos);
        const type = readFourCC(bytes, pos + 4);
        if (pos > 0 && type === 'ftyp' && isValidMp4FtypAt(bytes, pos)) {
            return pos;
        }
        if (size === 0) break;
        let boxSize = size;
        if (size === 1) {
            if (pos + 16 > bytes.length) break;
            const hi = readUint32BE(bytes, pos + 8);
            const lo = readUint32BE(bytes, pos + 12);
            boxSize = hi * 4294967296 + lo;
            if (boxSize < 16) break;
        } else if (size < 8) {
            break;
        }
        if (pos + boxSize > bytes.length) break;
        pos += boxSize;
    }
    return pos;
}

/**
 * Extracts an embedded MP4 video trailer from an Android Motion Photo
 * (Samsung MotionPhoto_Data, Google Pixel MicroVideo / MotionPhoto XMP, or
 * trailing ISO BMFF ftyp box with MP4 brands). Returns null if none is found.
 */
export function extractEmbeddedMotionPhotoMp4(bytes: Uint8Array): Uint8Array | null {
    if (bytes.length < MIN_MP4_BYTES + 16) return null;

    // 1. For HEIC containers, check right after top-level boxes first; if absent,
    //    still fall through to XMP/Samsung marker checks (e.g. Samsung SEFD/MotionPhoto_Data),
    //    and only skip the raw full-file ftyp fallback scan below.
    const heicEnd = getHeicPrimaryEndOffset(bytes);
    if (heicEnd >= 0 && isValidMp4FtypAt(bytes, heicEnd)) {
        return bytes.subarray(heicEnd);
    }

    // 2. Check XMP metadata (Google Pixel MicroVideo / MotionPhoto v2)
    const xmp = extractXmpText(bytes);
    if (xmp) {
        const xmpPos = resolveOffsetFromXmp(bytes, xmp);
        if (xmpPos >= 0) {
            return bytes.subarray(xmpPos);
        }
    }

    // 3. Check Samsung MotionPhoto_Data marker
    const samsungMarker = 'MotionPhoto_Data';
    const markerPos = findAsciiMarker(bytes, samsungMarker, 16, bytes.length - MIN_MP4_BYTES);
    if (markerPos >= 0) {
        const mp4Start = markerPos + samsungMarker.length;
        if (isValidMp4FtypAt(bytes, mp4Start)) {
            return bytes.subarray(mp4Start);
        }
    }

    // Do not run the raw ftyp fallback scan inside HEIC containers.
    if (heicEnd >= 0) return null;

    // 4. Fallback scan for an ISO BMFF ftyp box with a valid MP4 brand after primary image start.
    const limit = bytes.length - MIN_MP4_BYTES;
    for (let pos = 16; pos <= limit; pos++) {
        if (
            bytes[pos + 4] === 0x66 && // 'f'
            bytes[pos + 5] === 0x74 && // 't'
            bytes[pos + 6] === 0x79 && // 'y'
            bytes[pos + 7] === 0x70 && // 'p'
            isValidMp4FtypAt(bytes, pos)
        ) {
            return bytes.subarray(pos);
        }
    }

    return null;
}

function findAppleCompanionVideo(app: App, file: TFile): TFile | null {
    const parent = file.parent;
    if (!parent) return null;
    const baseLower = file.basename.toLowerCase();
    let mp4Fallback: TFile | null = null;
    for (const child of parent.children) {
        if (!isVaultFile(child) || child === file) continue;
        if (child.basename.toLowerCase() !== baseLower) continue;
        const ext = child.extension.toLowerCase();
        if (ext === LIVE_COMPANION_EXTS[0]) {
            return child;
        }
        if (ext === LIVE_COMPANION_EXTS[1] && !mp4Fallback) {
            mp4Fallback = child;
        }
    }
    return mp4Fallback;
}

export async function detectLivePhotoSource(app: App, file: TFile): Promise<LivePhotoSource | null> {
    // Strategy 1: Apple Live Photo companion .mov / .mp4 in the same folder
    const companion = findAppleCompanionVideo(app, file);
    if (companion) {
        return {
            videoUrl: app.vault.getResourcePath(companion),
            ownedBlobUrl: false,
            kind: 'apple-companion',
        };
    }

    // Strategy 2: Android Motion Photo embedded MP4 trailer
    const ext = file.extension.toLowerCase();
    if (!MOTION_PHOTO_EXTS.has(ext)) return null;
    if (file.stat.size <= MIN_MP4_BYTES || file.stat.size >= MOTION_PHOTO_MAX_BYTES) return null;

    try {
        const buf = await app.vault.readBinary(file);
        const mp4 = extractEmbeddedMotionPhotoMp4(new Uint8Array(buf));
        if (!mp4) return null;
        const blob = new Blob([mp4], { type: 'video/mp4' });
        return {
            videoUrl: URL.createObjectURL(blob),
            ownedBlobUrl: true,
            kind: 'android-motion',
        };
    } catch {
        return null;
    }
}

export class LivePhotoController {
    private videoEl: HTMLVideoElement;
    private badgeEl: HTMLButtonElement;
    private badgeTextEl: HTMLElement;
    private muteBtnEl: HTMLButtonElement;

    private source: LivePhotoSource | null = null;
    private loadToken = 0;
    private playing = false;
    private muted = true;
    private disposed = false;

    private holdTimer: number | null = null;
    private holdTriggered = false;
    private suppressNextClick = false;

    constructor(
        stageEl: HTMLElement,
        private labels: LivePhotoLabels
    ) {
        this.videoEl = stageEl.createEl('video', { cls: 'heic-live-video is-hidden' });
        this.videoEl.playsInline = true;
        this.videoEl.muted = true;
        this.videoEl.preload = 'metadata';
        this.videoEl.controls = false;
        this.videoEl.addEventListener('ended', this.onVideoEnded);
        this.videoEl.addEventListener('error', this.onVideoError);

        this.badgeEl = stageEl.createEl('button', {
            cls: 'heic-live-badge is-hidden',
            attr: {
                type: 'button',
                'aria-label': labels.liveHint,
                title: labels.liveHint,
            },
        });
        this.badgeEl.createSpan({ cls: 'heic-live-dot' });
        this.badgeTextEl = this.badgeEl.createSpan({
            cls: 'heic-live-label',
            text: labels.liveBadge,
        });

        this.muteBtnEl = stageEl.createEl('button', {
            cls: 'heic-live-mute is-hidden',
            attr: {
                type: 'button',
                'aria-label': labels.muteToggle,
                title: labels.muteToggle,
            },
        });
        this.updateMuteLabel();

        this.badgeEl.addEventListener('pointerdown', this.onBadgePointerDown);
        this.badgeEl.addEventListener('pointerup', this.onBadgePointerUp);
        this.badgeEl.addEventListener('pointercancel', this.onBadgePointerCancel);
        this.badgeEl.addEventListener('pointerleave', this.onBadgePointerCancel);
        this.badgeEl.addEventListener('click', this.onBadgeClick);

        this.muteBtnEl.addEventListener('pointerdown', this.stopEventPropagation);
        this.muteBtnEl.addEventListener('click', this.onMuteClick);
    }

    private stopEventPropagation = (event: Event) => {
        event.stopPropagation();
    };

    private onVideoEnded = () => {
        this.stop();
    };

    private onVideoError = () => {
        this.stop();
    };

    private onBadgePointerDown = (event: PointerEvent) => {
        event.stopPropagation();
        if (!this.source || this.playing) return;
        this.clearHoldTimer();
        this.holdTriggered = false;
        this.holdTimer = window.setTimeout(() => {
            this.holdTimer = null;
            if (!this.disposed && this.source && !this.playing) {
                this.holdTriggered = true;
                void this.play();
            }
        }, HOLD_PLAY_DELAY_MS);
    };

    private onBadgePointerUp = (event: PointerEvent) => {
        event.stopPropagation();
        this.clearHoldTimer();
        if (this.holdTriggered) {
            this.holdTriggered = false;
            this.suppressNextClick = true;
            this.stop();
        }
    };

    private onBadgePointerCancel = (event: PointerEvent) => {
        event.stopPropagation();
        this.clearHoldTimer();
        if (this.holdTriggered) {
            this.holdTriggered = false;
            this.suppressNextClick = true;
            this.stop();
        }
    };

    private onBadgeClick = (event: MouseEvent) => {
        event.stopPropagation();
        if (this.suppressNextClick) {
            this.suppressNextClick = false;
            return;
        }
        this.toggle();
    };

    private onMuteClick = (event: MouseEvent) => {
        event.stopPropagation();
        this.muted = !this.muted;
        this.videoEl.muted = this.muted;
        this.updateMuteLabel();
    };

    private updateMuteLabel() {
        this.muteBtnEl.toggleClass('is-unmuted', !this.muted);
        this.muteBtnEl.setText(this.muted ? '🔇' : '🔊');
        this.muteBtnEl.setAttribute('aria-pressed', String(!this.muted));
    }

    private clearHoldTimer() {
        if (this.holdTimer !== null) {
            window.clearTimeout(this.holdTimer);
            this.holdTimer = null;
        }
    }

    private revokeSource() {
        if (this.source?.ownedBlobUrl) {
            URL.revokeObjectURL(this.source.videoUrl);
        }
        this.source = null;
    }

    async load(app: App, file?: TFile): Promise<void> {
        const token = ++this.loadToken;
        this.clearHoldTimer();
        this.holdTriggered = false;
        this.suppressNextClick = false;
        this.stop();
        this.revokeSource();
        this.badgeEl.addClass('is-hidden');
        this.videoEl.removeAttribute('src');
        this.videoEl.load();

        if (!file || this.disposed) return;

        const detected = await detectLivePhotoSource(app, file);
        if (this.disposed || this.loadToken !== token) {
            if (detected?.ownedBlobUrl) {
                URL.revokeObjectURL(detected.videoUrl);
            }
            return;
        }

        if (!detected) return;
        this.source = detected;
        this.videoEl.src = detected.videoUrl;
        this.badgeEl.removeClass('is-hidden');
    }

    async play(): Promise<void> {
        if (this.disposed || !this.source) return;
        try {
            this.videoEl.currentTime = 0;
        } catch {
            // Ignore seek failure before metadata loads.
        }
        this.videoEl.muted = this.muted;
        this.playing = true;
        this.videoEl.removeClass('is-hidden');
        this.videoEl.addClass('is-playing');
        this.badgeEl.addClass('is-playing');
        this.badgeTextEl.setText(this.labels.livePlaying);
        this.muteBtnEl.removeClass('is-hidden');

        const token = this.loadToken;
        try {
            await this.videoEl.play();
        } catch {
            if (!this.disposed && this.loadToken === token) {
                this.stop();
            }
        }
    }

    stop(): void {
        this.clearHoldTimer();
        this.playing = false;
        try {
            this.videoEl.pause();
        } catch {
            // Ignore pause error.
        }
        this.videoEl.removeClass('is-playing');
        this.videoEl.addClass('is-hidden');
        this.badgeEl.removeClass('is-playing');
        this.badgeTextEl.setText(this.labels.liveBadge);
        this.muteBtnEl.addClass('is-hidden');
    }

    toggle(): void {
        if (!this.source) return;
        if (this.playing) {
            this.stop();
        } else {
            void this.play();
        }
    }

    isAvailable(): boolean {
        return this.source !== null;
    }

    isPlaying(): boolean {
        return this.playing;
    }

    setRotation(deg: number): void {
        this.videoEl.setCssProps({ '--heic-live-rot': `${deg}deg` });
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.loadToken++;
        this.stop();
        this.revokeSource();
        this.videoEl.removeEventListener('ended', this.onVideoEnded);
        this.videoEl.removeEventListener('error', this.onVideoError);
        this.badgeEl.removeEventListener('pointerdown', this.onBadgePointerDown);
        this.badgeEl.removeEventListener('pointerup', this.onBadgePointerUp);
        this.badgeEl.removeEventListener('pointercancel', this.onBadgePointerCancel);
        this.badgeEl.removeEventListener('pointerleave', this.onBadgePointerCancel);
        this.badgeEl.removeEventListener('click', this.onBadgeClick);
        this.muteBtnEl.removeEventListener('pointerdown', this.stopEventPropagation);
        this.muteBtnEl.removeEventListener('click', this.onMuteClick);
        this.videoEl.remove();
        this.badgeEl.remove();
        this.muteBtnEl.remove();
    }
}
