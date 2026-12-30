/**
 * Estimated memory footprint for a decoded image entry:
 * compressed Blob bytes plus RGBA8 backing-store weight (4 bytes/px).
 */
export function estimateCachedEntryBytes(blobSize: number, width: number, height: number): number {
    const safeBlob = Math.max(0, blobSize);
    const safeW = Math.max(0, width);
    const safeH = Math.max(0, height);
    return Math.max(1, safeBlob + Math.round(safeW * safeH * 4));
}

export interface CachedUrlEntry {
    url: string;
    fullUrl?: string;
    inlineBytes: number;
    fullBytes?: number;
}

export interface DecodedCacheOptions {
    maxBytes: number;
    minEntries: number;
    maxFullEntries: number;
    getProtectedUrls: () => Set<string>;
    revokeUrl: (url: string) => void;
}

/**
 * Native Map-backed LRU cache for decoded blob: URLs with:
 * - O(1) touch / promotion via Map delete+set
 * - Separate cap on heavy full-resolution URLs
 * - Deferred URL revocation when an evicted URL is still mounted in the DOM/lightbox
 */
export class DecodedEntryCache<T extends CachedUrlEntry> {
    private map = new Map<string, T>();
    private pendingRevoke = new Set<string>();
    private totalBytes = 0;

    constructor(private readonly opts: DecodedCacheOptions) {}

    get size(): number {
        return this.map.size;
    }

    get bytes(): number {
        return this.totalBytes;
    }

    get pendingRevokeCount(): number {
        return this.pendingRevoke.size;
    }

    get(key: string): T | undefined {
        return this.map.get(key);
    }

    /** Moves an existing key to most-recently-used position in O(1). */
    remember(key: string, entry: T): void {
        const existing = this.map.get(key);
        if (existing && existing !== entry) {
            const protectedUrls = this.opts.getProtectedUrls();
            this.deferOrRevoke(existing.url, protectedUrls);
            this.deferOrRevoke(existing.fullUrl, protectedUrls);
            this.totalBytes = Math.max(0, this.totalBytes - existing.inlineBytes - (existing.fullBytes ?? 0));
        }
        if (existing !== entry) {
            this.totalBytes += entry.inlineBytes + (entry.fullBytes ?? 0);
        }
        this.map.delete(key);
        this.map.set(key, entry);
        this.evictIfNeeded(undefined, key);
    }

    attachFullUrl(entry: T, fullUrl: string, fullBytes: number): void {
        let pinnedKey: string | undefined;
        for (const [k, v] of this.map.entries()) {
            if (v === entry) {
                pinnedKey = k;
                break;
            }
        }
        // Entry was evicted while full-res decode was in flight; do not leak totalBytes.
        if (pinnedKey === undefined) {
            const protectedUrls = this.opts.getProtectedUrls();
            if (entry.fullUrl && entry.fullUrl !== fullUrl) {
                this.deferOrRevoke(entry.fullUrl, protectedUrls);
            }
            entry.fullUrl = fullUrl;
            entry.fullBytes = 0;
            this.deferOrRevoke(fullUrl, protectedUrls);
            return;
        }
        const protectedUrls = this.opts.getProtectedUrls();
        if (entry.fullUrl && entry.fullUrl !== fullUrl) {
            this.deferOrRevoke(entry.fullUrl, protectedUrls);
            this.totalBytes = Math.max(0, this.totalBytes - (entry.fullBytes ?? 0));
        }
        if (entry.fullUrl !== fullUrl) {
            this.totalBytes += Math.max(0, fullBytes);
        }
        entry.fullUrl = fullUrl;
        entry.fullBytes = Math.max(0, fullBytes);
        this.evictIfNeeded(protectedUrls, pinnedKey);
    }

    /** Re-checks deferred revocations and revokes any URL no longer referenced in DOM. */
    flushPendingRevokes(protectedUrls?: Set<string>): void {
        if (this.pendingRevoke.size === 0) return;
        const guard = protectedUrls ?? this.opts.getProtectedUrls();
        for (const url of [...this.pendingRevoke]) {
            if (!guard.has(url)) {
                this.pendingRevoke.delete(url);
                this.opts.revokeUrl(url);
            }
        }
    }

    clear(): void {
        for (const entry of this.map.values()) {
            this.opts.revokeUrl(entry.url);
            if (entry.fullUrl) this.opts.revokeUrl(entry.fullUrl);
        }
        for (const url of this.pendingRevoke) {
            this.opts.revokeUrl(url);
        }
        this.map.clear();
        this.pendingRevoke.clear();
        this.totalBytes = 0;
    }

    private deferOrRevoke(url: string | undefined, protectedUrls: Set<string>): void {
        if (!url || !url.startsWith('blob:')) return;
        if (protectedUrls.has(url)) {
            this.pendingRevoke.add(url);
            return;
        }
        this.pendingRevoke.delete(url);
        this.opts.revokeUrl(url);
    }

    private evictIfNeeded(existingProtected?: Set<string>, pinnedKey?: string): void {
        const protectedUrls = existingProtected ?? this.opts.getProtectedUrls();
        this.flushPendingRevokes(protectedUrls);

        let fullCount = 0;
        for (const entry of this.map.values()) {
            if (entry.fullUrl) fullCount++;
        }

        // Pass 1: drop heavy full-res blobs from oldest entries first (never drop pinnedKey).
        if (fullCount > this.opts.maxFullEntries || this.totalBytes > this.opts.maxBytes) {
            for (const preferUnprotected of [true, false]) {
                for (const [key, entry] of this.map.entries()) {
                    if (fullCount <= this.opts.maxFullEntries && this.totalBytes <= this.opts.maxBytes) break;
                    if (!entry.fullUrl || key === pinnedKey) continue;
                    const isProtected = protectedUrls.has(entry.fullUrl);
                    if (preferUnprotected && isProtected) continue;
                    this.deferOrRevoke(entry.fullUrl, protectedUrls);
                    entry.fullUrl = undefined;
                    this.totalBytes = Math.max(0, this.totalBytes - (entry.fullBytes ?? 0));
                    entry.fullBytes = 0;
                    fullCount--;
                }
            }
        }

        // Pass 2: evict oldest entries until under budget (never evict pinnedKey).
        if (this.totalBytes > this.opts.maxBytes && this.map.size > this.opts.minEntries) {
            for (const preferUnprotected of [true, false]) {
                for (const [key, entry] of [...this.map.entries()]) {
                    if (this.totalBytes <= this.opts.maxBytes || this.map.size <= this.opts.minEntries) break;
                    if (key === pinnedKey) continue;
                    const isProtected = protectedUrls.has(entry.url) || Boolean(entry.fullUrl && protectedUrls.has(entry.fullUrl));
                    if (preferUnprotected && isProtected) continue;
                    this.deferOrRevoke(entry.url, protectedUrls);
                    this.deferOrRevoke(entry.fullUrl, protectedUrls);
                    this.totalBytes = Math.max(0, this.totalBytes - entry.inlineBytes - (entry.fullBytes ?? 0));
                    this.map.delete(key);
                }
            }
        }
    }
}
