import { describe, expect, it } from 'vitest';
import {
    type CachedUrlEntry,
    DecodedEntryCache,
    estimateCachedEntryBytes
} from '../src/decode/decoded-cache';

describe('estimateCachedEntryBytes', () => {
    it('accounts for RGBA8 bitmap footprint at 4 bytes/px plus blob size', () => {
        expect(estimateCachedEntryBytes(1000, 100, 200)).toBe(1000 + 100 * 200 * 4);
        expect(estimateCachedEntryBytes(0, 0, 0)).toBe(1);
    });
});

describe('DecodedEntryCache', () => {
    it('maintains LRU order with O(1) Map promotion', () => {
        const revoked: string[] = [];
        const cache = new DecodedEntryCache<CachedUrlEntry>({
            maxBytes: 250,
            minEntries: 1,
            maxFullEntries: 2,
            getProtectedUrls: () => new Set(),
            revokeUrl: url => revoked.push(url)
        });

        cache.remember('a', { url: 'blob:a', inlineBytes: 100 });
        cache.remember('b', { url: 'blob:b', inlineBytes: 100 });
        // Promote 'a' so 'b' becomes oldest
        cache.remember('a', cache.get('a')!);
        cache.remember('c', { url: 'blob:c', inlineBytes: 100 });

        expect(cache.get('b')).toBeUndefined();
        expect(cache.get('a')).toBeDefined();
        expect(cache.get('c')).toBeDefined();
        expect(revoked).toEqual(['blob:b']);
    });

    it('caps full-resolution URLs separately from inline entries', () => {
        const revoked: string[] = [];
        const cache = new DecodedEntryCache<CachedUrlEntry>({
            maxBytes: 10000,
            minEntries: 1,
            maxFullEntries: 2,
            getProtectedUrls: () => new Set(),
            revokeUrl: url => revoked.push(url)
        });

        const a: CachedUrlEntry = { url: 'blob:a', inlineBytes: 10 };
        const b: CachedUrlEntry = { url: 'blob:b', inlineBytes: 10 };
        const c: CachedUrlEntry = { url: 'blob:c', inlineBytes: 10 };
        cache.remember('a', a);
        cache.attachFullUrl(a, 'blob:a-full', 100);
        cache.remember('b', b);
        cache.attachFullUrl(b, 'blob:b-full', 100);
        cache.remember('c', c);
        cache.attachFullUrl(c, 'blob:c-full', 100);

        expect(a.fullUrl).toBeUndefined();
        expect(b.fullUrl).toBe('blob:b-full');
        expect(c.fullUrl).toBe('blob:c-full');
        expect(revoked).toEqual(['blob:a-full']);
    });

    it('defers revoking URLs that are currently protected and revokes them once released', () => {
        const revoked: string[] = [];
        const protectedUrls = new Set<string>(['blob:a']);
        const cache = new DecodedEntryCache<CachedUrlEntry>({
            maxBytes: 150,
            minEntries: 1,
            maxFullEntries: 2,
            getProtectedUrls: () => protectedUrls,
            revokeUrl: url => revoked.push(url)
        });

        cache.remember('a', { url: 'blob:a', inlineBytes: 100 });
        cache.remember('b', { url: 'blob:b', inlineBytes: 100 });

        // 'a' is protected, so 'b' stays or 'a' is deferred instead of broken
        expect(revoked).not.toContain('blob:a');

        // Force 'a' to be evicted even while protected by adding another entry
        cache.remember('c', { url: 'blob:c', inlineBytes: 100 });
        expect(revoked).not.toContain('blob:a');

        // Now unmount 'a' and flush deferred revokes
        protectedUrls.delete('blob:a');
        cache.flushPendingRevokes();
        expect(revoked).toContain('blob:a');
    });

    it('never immediately drops fullUrl of pinnedKey even when protected inline entries fill budget', () => {
        const revoked: string[] = [];
        const protectedUrls = new Set<string>(['blob:inline1', 'blob:inline2']);
        const cache = new DecodedEntryCache<CachedUrlEntry>({
            maxBytes: 120,
            minEntries: 1,
            maxFullEntries: 2,
            getProtectedUrls: () => protectedUrls,
            revokeUrl: url => revoked.push(url)
        });

        const e1: CachedUrlEntry = { url: 'blob:inline1', inlineBytes: 50 };
        const e2: CachedUrlEntry = { url: 'blob:inline2', inlineBytes: 50 };
        cache.remember('1', e1);
        cache.remember('2', e2);
        // Attach a large fullUrl to e2 before it is mounted in DOM
        cache.attachFullUrl(e2, 'blob:full2', 100);
        expect(e2.fullUrl).toBe('blob:full2');
        expect(revoked).not.toContain('blob:full2');
    });

    it('revokes orphaned fullUrl without inflating bytes when entry was evicted mid-flight', () => {
        const revoked: string[] = [];
        const cache = new DecodedEntryCache<CachedUrlEntry>({
            maxBytes: 100,
            minEntries: 1,
            maxFullEntries: 1,
            getProtectedUrls: () => new Set(),
            revokeUrl: url => revoked.push(url)
        });

        const e1: CachedUrlEntry = { url: 'blob:1', inlineBytes: 80 };
        cache.remember('1', e1);
        cache.remember('2', { url: 'blob:2', inlineBytes: 80 });
        expect(cache.get('1')).toBeUndefined();
        const bytesBefore = cache.bytes;
        cache.attachFullUrl(e1, 'blob:1-full', 120);
        expect(cache.bytes).toBe(bytesBefore);
        expect(revoked).toContain('blob:1-full');
    });

    it('keeps deferred revoke bytes counted toward the budget until flush', () => {
        const revoked: string[] = [];
        const protectedUrls = new Set<string>(['blob:a']);
        const cache = new DecodedEntryCache<CachedUrlEntry>({
            maxBytes: 150,
            minEntries: 1,
            maxFullEntries: 2,
            getProtectedUrls: () => protectedUrls,
            revokeUrl: url => revoked.push(url)
        });

        cache.remember('a', { url: 'blob:a', inlineBytes: 100 });
        cache.remember('b', { url: 'blob:b', inlineBytes: 100 });

        expect(cache.get('a')).toBeUndefined();
        expect(cache.get('b')).toBeDefined();
        expect(cache.pendingRevokeCount).toBe(1);
        // The still-alive deferred URL keeps occupying memory until it is actually revoked.
        expect(cache.bytes).toBe(200);

        protectedUrls.delete('blob:a');
        cache.flushPendingRevokes();
        expect(cache.bytes).toBe(100);
        expect(revoked).toEqual(['blob:a']);
    });

    it('does not call revokeUrl for non-blob URLs but still frees their budget bytes', () => {
        const revoked: string[] = [];
        const cache = new DecodedEntryCache<CachedUrlEntry>({
            maxBytes: 100,
            minEntries: 1,
            maxFullEntries: 2,
            getProtectedUrls: () => new Set(),
            revokeUrl: url => revoked.push(url)
        });

        cache.remember('std', { url: 'app://local/photo.jpg', inlineBytes: 80 });
        cache.remember('next', { url: 'blob:next', inlineBytes: 80 });
        expect(cache.get('std')).toBeUndefined();
        expect(revoked).toEqual([]);
        expect(cache.bytes).toBe(80);

        cache.remember('third', { url: 'blob:third', inlineBytes: 80 });
        expect(revoked).toEqual(['blob:next']);
    });

    it('revokes protected URLs cleanly on clear()', () => {
        const revoked: string[] = [];
        const cache = new DecodedEntryCache<CachedUrlEntry>({
            maxBytes: 100,
            minEntries: 1,
            maxFullEntries: 1,
            getProtectedUrls: () => new Set(['blob:a']),
            revokeUrl: url => revoked.push(url)
        });
        cache.remember('a', { url: 'blob:a', inlineBytes: 50, fullUrl: 'blob:a-full', fullBytes: 50 });
        cache.clear();
        expect(revoked).toContain('blob:a');
        expect(revoked).toContain('blob:a-full');
        expect(cache.size).toBe(0);
        expect(cache.bytes).toBe(0);
    });
});
