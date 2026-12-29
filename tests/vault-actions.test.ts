import type { App } from 'obsidian';
import { TFile } from 'obsidian';
import { describe, expect, it } from 'vitest';
import {
    buildMapLinks,
    findImageBacklinks,
    formatGpsCoordinates,
    formatPhotoCaption,
    removeImageEmbedsFromContent,
    sanitizeImageBaseName
} from '../src/features/vault-actions';

function makeMockFile(path: string): TFile {
    const file = new TFile();
    const name = path.split('/').pop() ?? path;
    const dotIdx = name.lastIndexOf('.');
    file.path = path;
    file.name = name;
    file.basename = dotIdx > 0 ? name.slice(0, dotIdx) : name;
    file.extension = dotIdx > 0 ? name.slice(dotIdx + 1) : '';
    return file;
}

describe('vault-actions helpers', () => {
    it('sanitizes filenames and strips duplicate extension', () => {
        expect(sanitizeImageBaseName('  sunset/photo?.heic  ', 'heic')).toBe('sunsetphoto');
        expect(sanitizeImageBaseName('trip-01.HEIC', 'heic')).toBe('trip-01');
        expect(sanitizeImageBaseName('  ...  ', 'heic')).toBe('');
        expect(sanitizeImageBaseName('normal name.. ', 'jpg')).toBe('normal name');
    });

    it('removes matching wikilink and markdown image embeds from note content', () => {
        const img = makeMockFile('attachments/IMG_001.heic');
        const note = [
            '# Vacation',
            '![[attachments/IMG_001.heic|600]]',
            'Keep this line',
            'Inline ![alt](attachments/IMG_001.heic "cap") text',
            '![[other.heic]]'
        ].join('\n');

        const res = removeImageEmbedsFromContent(note, img);
        expect(res.removedCount).toBe(2);
        expect(res.content).toBe([
            '# Vacation',
            'Keep this line',
            'Inline  text',
            '![[other.heic]]'
        ].join('\n'));
    });

    it('formats GPS coordinates and builds map links', () => {
        expect(formatGpsCoordinates(35.6895, 139.6917, 42.4)).toBe('35.6895° N, 139.6917° E · 42 m');
        expect(formatGpsCoordinates(-33.8688, -151.2093)).toBe('33.8688° S, 151.2093° W');

        const links = buildMapLinks(35.6895, 139.6917);
        expect(links.osm).toContain('35.689500');
        expect(links.google).toContain('35.689500,139.691700');
        expect(links.apple).toContain('ll=35.689500,139.691700');
        expect(links.amap).toContain('position=139.691700,35.689500');
    });

    it('finds backlink notes from metadataCache.resolvedLinks purely in memory', () => {
        const photo = makeMockFile('photos/beach.heic');
        const noteA = makeMockFile('notes/Trip 2.md');
        const noteB = makeMockFile('notes/Trip 10.md');
        const noteC = makeMockFile('notes/Unrelated.md');
        const byPath = new Map<string, TFile>([
            [noteA.path, noteA],
            [noteB.path, noteB],
            [noteC.path, noteC],
        ]);

        const mockApp = {
            metadataCache: {
                resolvedLinks: {
                    'notes/Trip 10.md': { 'photos/beach.heic': 1 },
                    'notes/Trip 2.md': { 'photos/beach.heic': 2 },
                    'notes/Unrelated.md': { 'photos/other.heic': 1 },
                }
            },
            vault: {
                getAbstractFileByPath: (p: string) => byPath.get(p) ?? null,
            }
        } as unknown as App;

        const links = findImageBacklinks(mockApp, photo);
        expect(links.map(f => f.basename)).toEqual(['Trip 2', 'Trip 10']);
    });

    it('formats photo caption from EXIF metadata or falls back to filename + dimensions', () => {
        const exifCaption = formatPhotoCaption('IMG_001.heic', {
            width: 4032,
            height: 3024,
            exif: {
                dateTimeOriginal: '2026:05:01 18:22:10',
                make: 'Apple',
                model: 'iPhone 16 Pro',
                focalLength: 24,
                fNumber: 1.78,
                exposureTime: 1 / 120,
                iso: 64,
            }
        });
        expect(exifCaption).toBe('2026-05-01 · Apple iPhone 16 Pro · 24 mm · f/1.78 · 1/120 s · ISO 64');

        const fallback = formatPhotoCaption('diagram.png', { width: 1600, height: 900 });
        expect(fallback).toBe('diagram.png · 1600×900');
    });
});
