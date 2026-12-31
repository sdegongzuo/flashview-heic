import { describe, expect, it } from 'vitest';
import {
    clampTileSize,
    collectAvailableExts,
    computeGridNavTarget,
    computeGridThumbEdge,
    computeRangeSelection,
    computeThumbDrawPlan,
    computeVisibleItems,
    computeWheelZoomSize,
    computeZoomScrollTop,
    defaultTileSize,
    extractExt,
    getAvailableSortModes,
    groupVisibleItemsByDate,
    reconcileStateAfterRefresh,
    resolveActiveAfterFilter,
    stepTileSize,
    type GridSourceItem
} from '../src/features/gallery-grid-logic';

function makeItem(overrides: Partial<GridSourceItem> & { originalIndex: number }): GridSourceItem {
    const name = overrides.name ?? `img-${overrides.originalIndex}.jpg`;
    return {
        id: `id-${overrides.originalIndex}`,
        name,
        ext: extractExt(name),
        ...overrides
    };
}

describe('extractExt', () => {
    it('extracts the last lowercase extension and ignores dotfiles', () => {
        expect(extractExt('IMG_2048.HEIC')).toBe('heic');
        expect(extractExt('archive.tar.GZ')).toBe('gz');
        expect(extractExt('photo.jpeg')).toBe('jpeg');
        expect(extractExt('.gitignore')).toBe('');
        expect(extractExt('README')).toBe('');
        expect(extractExt('trailing.')).toBe('');
    });
});

describe('collectAvailableExts / getAvailableSortModes', () => {
    it('counts extensions and sorts by frequency then name', () => {
        const items = [
            makeItem({ originalIndex: 0, name: 'a.heic' }),
            makeItem({ originalIndex: 1, name: 'b.jpg' }),
            makeItem({ originalIndex: 2, name: 'c.HEIC' }),
            makeItem({ originalIndex: 3, name: 'd.png' }),
            makeItem({ originalIndex: 4, name: 'noext' })
        ];
        expect(collectAvailableExts(items)).toEqual([
            { ext: 'heic', count: 2 },
            { ext: 'jpg', count: 1 },
            { ext: 'png', count: 1 }
        ]);
    });

    it('hides mtime/size sort modes when the collection has no metadata', () => {
        const items = [makeItem({ originalIndex: 0 }), makeItem({ originalIndex: 1 })];
        expect(getAvailableSortModes(items)).toEqual(['default', 'name-asc', 'name-desc', 'random']);
    });

    it('includes mtime and size modes only when available', () => {
        const mtimeOnly = [makeItem({ originalIndex: 0, mtime: 100 })];
        expect(getAvailableSortModes(mtimeOnly)).toEqual([
            'default', 'name-asc', 'name-desc', 'mtime-desc', 'mtime-asc', 'random'
        ]);
        const both = [makeItem({ originalIndex: 0, mtime: 100, size: 50 })];
        expect(getAvailableSortModes(both)).toEqual([
            'default', 'name-asc', 'name-desc', 'mtime-desc', 'mtime-asc', 'size-desc', 'size-asc', 'random'
        ]);
    });
});

describe('computeVisibleItems', () => {
    const items = [
        makeItem({ originalIndex: 0, name: 'IMG_2.HEIC', mtime: undefined, size: undefined }),
        makeItem({ originalIndex: 1, name: 'img_10.jpg', mtime: 100, size: 300 }),
        makeItem({ originalIndex: 2, name: 'cover.PNG', mtime: 300, size: 100 }),
        makeItem({ originalIndex: 3, name: 'external.heic', mtime: undefined, size: undefined }),
        makeItem({ originalIndex: 4, name: 'imgsmall.jpg', mtime: 200, size: 200 })
    ];
    const indices = (list: GridSourceItem[]) => list.map(item => item.originalIndex);

    it('filters case-insensitively and ANDs with extension filter', () => {
        const visible = computeVisibleItems(items, { query: '  IMG ', extFilter: 'jpg', sortMode: 'default' });
        expect(indices(visible)).toEqual([1, 4]);
        const heic = computeVisibleItems(items, { query: '', extFilter: 'HEIC', sortMode: 'default' });
        expect(indices(heic)).toEqual([0, 3]);
        const heicImg = computeVisibleItems(items, { query: 'img', extFilter: 'HEIC', sortMode: 'default' });
        expect(indices(heicImg)).toEqual([0]);
    });

    it('sorts by name naturally in both directions', () => {
        expect(indices(computeVisibleItems(items, { query: '', sortMode: 'name-asc' })))
            .toEqual([2, 3, 0, 1, 4]);
        expect(indices(computeVisibleItems(items, { query: '', sortMode: 'name-desc' })))
            .toEqual([4, 1, 0, 3, 2]);
    });

    it('keeps items missing mtime/size stably last', () => {
        expect(indices(computeVisibleItems(items, { query: '', sortMode: 'mtime-desc' })))
            .toEqual([2, 4, 1, 0, 3]);
        expect(indices(computeVisibleItems(items, { query: '', sortMode: 'mtime-asc' })))
            .toEqual([1, 4, 2, 0, 3]);
        expect(indices(computeVisibleItems(items, { query: '', sortMode: 'size-desc' })))
            .toEqual([1, 4, 2, 0, 3]);
        expect(indices(computeVisibleItems(items, { query: '', sortMode: 'size-asc' })))
            .toEqual([2, 4, 1, 0, 3]);
    });

    it('shuffles deterministically from the seed and reshuffles with another seed', () => {
        const a = indices(computeVisibleItems(items, { query: '', sortMode: 'random', shuffleSeed: 7 }));
        const b = indices(computeVisibleItems(items, { query: '', sortMode: 'random', shuffleSeed: 7 }));
        const c = indices(computeVisibleItems(items, { query: '', sortMode: 'random', shuffleSeed: 8 }));
        expect(a).toEqual(b);
        expect(a.slice().sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4]);
        expect(c).not.toEqual(a);
    });
});

describe('groupVisibleItemsByDate', () => {
    it('buckets into today/yesterday/week/month/YYYY-MM and puts undated last', () => {
        const now = new Date(2026, 11, 31, 12, 0, 0).getTime();
        const items = [
            makeItem({ originalIndex: 0, mtime: new Date(2026, 10, 5, 8).getTime() }),
            makeItem({ originalIndex: 1, mtime: new Date(2026, 11, 31, 9).getTime() }),
            makeItem({ originalIndex: 2, mtime: new Date(2026, 11, 30, 9).getTime() }),
            makeItem({ originalIndex: 3, mtime: new Date(2026, 11, 29, 9).getTime() }),
            makeItem({ originalIndex: 4, mtime: new Date(2026, 11, 10, 9).getTime() }),
            makeItem({ originalIndex: 5 }),
            makeItem({ originalIndex: 6, mtime: new Date(2026, 9, 1, 9).getTime() })
        ];
        const result = groupVisibleItemsByDate(items, now);
        expect(result.groups.map(g => g.key)).toEqual([
            'today', 'yesterday', 'week', 'month', '2026-11', '2026-10', 'none'
        ]);
        expect(result.groups.map(g => g.label)).toEqual([
            '今天', '昨天', '本周', '本月', '2026-11', '2026-10', '无日期'
        ]);
        expect(result.groups[0].items.map(i => i.originalIndex)).toEqual([1]);
        expect(result.groups[result.groups.length - 1].items.map(i => i.originalIndex)).toEqual([5]);
        expect(result.flatItems.map(i => i.originalIndex)).toEqual([1, 2, 3, 4, 0, 6, 5]);
    });
});

describe('resolveActiveAfterFilter', () => {
    const flat = [0, 1, 2, 3, 4].map(originalIndex => makeItem({ originalIndex }));

    it('resets to the first match on a new query', () => {
        expect(resolveActiveAfterFilter(flat, {
            query: 'img', currentOriginalIndex: 3, activeOriginalIndex: 4, userMovedInQuery: false
        })).toBe(0);
    });

    it('keeps the moved active item while it still matches', () => {
        expect(resolveActiveAfterFilter(flat, {
            query: 'img', currentOriginalIndex: 3, activeOriginalIndex: 2, userMovedInQuery: true
        })).toBe(2);
        expect(resolveActiveAfterFilter(flat, {
            query: 'img', currentOriginalIndex: 3, activeOriginalIndex: 99, userMovedInQuery: true
        })).toBe(0);
    });

    it('falls back to the current image when the query is empty unless the user moved', () => {
        expect(resolveActiveAfterFilter(flat, {
            query: '  ', currentOriginalIndex: 4, activeOriginalIndex: 1, userMovedInQuery: false
        })).toBe(4);
        expect(resolveActiveAfterFilter(flat, {
            query: '', currentOriginalIndex: 4, activeOriginalIndex: 1, userMovedInQuery: true
        })).toBe(1);
        expect(resolveActiveAfterFilter([], {
            query: '', currentOriginalIndex: 0, activeOriginalIndex: null, userMovedInQuery: false
        })).toBeNull();
    });
});

describe('computeGridNavTarget', () => {
    const flat = [0, 1, 2, 3, 4, 5, 6].map(originalIndex => makeItem({ originalIndex }));

    it('handles flat grid movement by actual columns and clamps boundaries', () => {
        expect(computeGridNavTarget(flat, 2, 3, 'ArrowRight', 1)).toBe(3);
        expect(computeGridNavTarget(flat, 2, 3, 'd', 1)).toBe(3);
        expect(computeGridNavTarget(flat, 6, 3, 'ArrowRight', 1)).toBeNull();
        expect(computeGridNavTarget(flat, 0, 3, 'ArrowLeft', 1)).toBeNull();
        expect(computeGridNavTarget(flat, 1, 3, 'ArrowDown', 1)).toBe(4);
        expect(computeGridNavTarget(flat, 6, 3, 'ArrowUp', 1)).toBe(3);
        expect(computeGridNavTarget(flat, 0, 3, 'ArrowUp', 1)).toBeNull();
        expect(computeGridNavTarget(flat, 0, 3, 'j', 1)).toBe(3);
        expect(computeGridNavTarget(flat, 4, 3, 'k', 1)).toBe(1);
    });

    it('clamps to the last item when the target row is shorter', () => {
        expect(computeGridNavTarget(flat, 1, 3, 'ArrowDown', 1)).toBe(4);
        const four = flat.slice(0, 4);
        expect(computeGridNavTarget(four, 1, 3, 'ArrowDown', 1)).toBe(3);
    });

    it('handles Home, End and paging', () => {
        expect(computeGridNavTarget(flat, 4, 3, 'Home', 1)).toBe(0);
        expect(computeGridNavTarget(flat, 1, 3, 'End', 1)).toBe(6);
        expect(computeGridNavTarget(flat, 1, 3, 'PageDown', 1)).toBe(4);
        expect(computeGridNavTarget(flat, 4, 3, 'PageUp', 1)).toBe(1);
        expect(computeGridNavTarget(flat, 1, 3, 'PageDown', 5)).toBeNull();
    });

    it('crosses date groups aligned to the same column or last item', () => {
        const groups = [
            { items: flat.slice(0, 3) },
            { items: flat.slice(3, 5) }
        ];
        // Group A rows: [0,1], [2]; group B rows: [3,4].
        expect(computeGridNavTarget(flat, 2, 2, 'ArrowDown', 1, groups)).toBe(3);
        expect(computeGridNavTarget(flat, 1, 2, 'ArrowDown', 1, groups)).toBe(2);
        expect(computeGridNavTarget(flat, 4, 2, 'ArrowUp', 1, groups)).toBe(2);
        expect(computeGridNavTarget(flat, 0, 2, 'ArrowRight', 1, groups)).toBe(1);
        expect(computeGridNavTarget(flat, 2, 2, 'ArrowRight', 1, groups)).toBe(3);
    });
});

describe('computeRangeSelection', () => {
    const flat = [0, 1, 2, 3, 4].map(originalIndex => makeItem({ originalIndex }));

    it('selects inclusively in display order regardless of anchor direction', () => {
        expect(computeRangeSelection(flat, 1, 3)).toEqual([1, 2, 3]);
        expect(computeRangeSelection(flat, 4, 2)).toEqual([2, 3, 4]);
        expect(computeRangeSelection(flat, 2, 2)).toEqual([2]);
    });

    it('returns empty for missing anchors', () => {
        expect(computeRangeSelection(flat, null, 2)).toEqual([]);
        expect(computeRangeSelection(flat, 1, 99)).toEqual([]);
    });
});

describe('tile size stepping and wheel zoom', () => {
    it('steps through desktop and mobile presets', () => {
        expect(stepTileSize(148, 1, false)).toBe(180);
        expect(stepTileSize(148, -1, false)).toBe(124);
        expect(stepTileSize(360, 1, false)).toBe(360);
        expect(stepTileSize(80, -1, false)).toBe(80);
        expect(stepTileSize(150, 1, false)).toBe(180);
        expect(stepTileSize(150, -1, false)).toBe(148);
        expect(stepTileSize(104, 1, true)).toBe(128);
        expect(stepTileSize(104, -1, true)).toBe(88);
        expect(stepTileSize(240, 1, true)).toBe(240);
        expect(stepTileSize(72, -1, true)).toBe(72);
    });

    it('clamps to platform limits and resets to platform defaults', () => {
        expect(clampTileSize(10, false)).toBe(80);
        expect(clampTileSize(999, false)).toBe(360);
        expect(clampTileSize(10, true)).toBe(72);
        expect(clampTileSize(999, true)).toBe(240);
        expect(clampTileSize(Number.NaN, false)).toBe(148);
        expect(clampTileSize(Number.NaN, true)).toBe(104);
        expect(defaultTileSize(false)).toBe(148);
        expect(defaultTileSize(true)).toBe(104);
    });

    it('computes proportional wheel zoom with clamped delta', () => {
        expect(computeWheelZoomSize(148, -100, false)).toBe(207);
        expect(computeWheelZoomSize(148, 100, false)).toBe(89);
        expect(computeWheelZoomSize(148, -1000, false)).toBe(207);
        expect(computeWheelZoomSize(148, 0, false)).toBe(148);
        expect(computeWheelZoomSize(240, -100, true)).toBe(240);
        expect(computeWheelZoomSize(72, 100, true)).toBe(72);
    });
});

describe('computeZoomScrollTop', () => {
    it('keeps the anchor in place and clamps to scroll bounds', () => {
        expect(computeZoomScrollTop(200, 40, 90, 1000)).toBe(250);
        expect(computeZoomScrollTop(200, 90, 40, 1000)).toBe(150);
        expect(computeZoomScrollTop(0, 100, 20, 1000)).toBe(0);
        expect(computeZoomScrollTop(980, 20, 100, 1000)).toBe(1000);
    });
});

describe('reconcileStateAfterRefresh', () => {
    const newItems = [0, 1, 2, 3].map(originalIndex => makeItem({ originalIndex }));

    it('keeps active and selection for rename / in-place move', () => {
        const prev = { activeOriginalIndex: 2, selectedOriginalIndices: [0, 2, 3], multiSelect: true };
        const renamed = reconcileStateAfterRefresh(prev, newItems, 2, { type: 'rename' });
        expect(renamed.activeOriginalIndex).toBe(2);
        expect(renamed.selectedOriginalIndices).toEqual([0, 2, 3]);
        expect(renamed.multiSelect).toBe(true);
        const moved = reconcileStateAfterRefresh(prev, newItems, 2, { type: 'move' });
        expect(moved.activeOriginalIndex).toBe(2);
        expect(moved.selectedOriginalIndices).toEqual([0, 2, 3]);
    });

    it('maps active and clears selection on trash using previous display order for advancement', () => {
        const prev = {
            activeOriginalIndex: 2,
            selectedOriginalIndices: [1, 2],
            multiSelect: true,
            displayOrder: [3, 2, 0, 1],
            oldCount: 4
        };
        const kept = [0, 1, 3];
        // Next in display order after 2 is 0, which maps old 0 -> new 0.
        const next = reconcileStateAfterRefresh(prev, newItems.slice(0, 3), 1, { type: 'trash', keptOriginalIndices: kept });
        expect(next.activeOriginalIndex).toBe(0);
        expect(next.selectedOriginalIndices).toEqual([]);
        expect(next.multiSelect).toBe(false);

        // If active survives, it maps to its new position.
        const activeKept = reconcileStateAfterRefresh(
            { ...prev, activeOriginalIndex: 3 },
            newItems.slice(0, 3), 0, { type: 'trash', keptOriginalIndices: kept }
        );
        expect(activeKept.activeOriginalIndex).toBe(2);
    });

    it('falls back to the previous kept item when the active item was the last in display order', () => {
        const prev = {
            activeOriginalIndex: 3,
            selectedOriginalIndices: [],
            multiSelect: false,
            displayOrder: [0, 1, 2, 3],
            oldCount: 4
        };
        const next = reconcileStateAfterRefresh(prev, newItems.slice(0, 3), 2, {
            type: 'trash', keptOriginalIndices: [0, 1, 2]
        });
        expect(next.activeOriginalIndex).toBe(2);
        expect(next.multiSelect).toBe(false);
    });

    it('treats move with kept list as removal and empty result as null', () => {
        const prev = {
            activeOriginalIndex: 0,
            selectedOriginalIndices: [0, 1],
            multiSelect: true,
            displayOrder: [0, 1, 2],
            oldCount: 3
        };
        const moved = reconcileStateAfterRefresh(prev, [newItems[2]], 0, {
            type: 'move', keptOriginalIndices: [2]
        });
        expect(moved.activeOriginalIndex).toBe(0);
        expect(moved.selectedOriginalIndices).toEqual([]);
        expect(moved.multiSelect).toBe(false);

        const empty = reconcileStateAfterRefresh(prev, [], 0, {
            type: 'trash', keptOriginalIndices: []
        });
        expect(empty.activeOriginalIndex).toBeNull();
        expect(empty.multiSelect).toBe(false);
    });
});

describe('computeGridThumbEdge', () => {
    it('rounds CSS size times DPR up to a bounded bucket', () => {
        expect(computeGridThumbEdge(148, 1)).toBe(192);
        expect(computeGridThumbEdge(148, 2)).toBe(384);
        expect(computeGridThumbEdge(220, 2)).toBe(512);
        expect(computeGridThumbEdge(360, 3)).toBe(768);
        // Filmstrip default 48px and small slider steps stay in the 192px bucket at DPR 2.
        expect(computeGridThumbEdge(48, 2)).toBe(192);
        expect(computeGridThumbEdge(96, 2)).toBe(192);
        expect(computeGridThumbEdge(128, 2)).toBe(256);
        expect(computeGridThumbEdge(192, 2)).toBe(384);
    });

    it('keeps small zoom steps inside the same bucket and clamps max edge', () => {
        expect(computeGridThumbEdge(124, 1)).toBe(192);
        expect(computeGridThumbEdge(1000, 3)).toBe(768);
        expect(computeGridThumbEdge(Number.NaN, 2)).toBe(384);
        expect(computeGridThumbEdge(148, 0)).toBe(192);
    });
});

describe('computeThumbDrawPlan', () => {
    it('crops a full-width square from a long portrait screenshot for cover', () => {
        const plan = computeThumbDrawPlan(1080, 6000, 'cover', 384);
        expect(plan).toEqual({ sx: 0, sy: 2460, sw: 1080, sh: 1080, tw: 384, th: 384 });
        // Regression guard: cover source width stays 1080px, not the 46px of a 256px-bounded strip.
        expect(plan.sw).toBe(1080);
        expect(plan.sw).toBe(plan.sh);
    });

    it('keeps source pixels full-width even for extreme scrolling screenshots', () => {
        const plan = computeThumbDrawPlan(1080, 20000, 'cover', 384);
        expect(plan.sw).toBe(1080);
        expect(plan.sh).toBe(1080);
        expect(plan.sy).toBe(Math.round((20000 - 1080) / 2));
        expect(plan.tw).toBe(384);
        expect(plan.th).toBe(384);
    });

    it('crops center square for landscape images in cover mode', () => {
        expect(computeThumbDrawPlan(4000, 1000, 'cover', 256)).toEqual({
            sx: 1500, sy: 0, sw: 1000, sh: 1000, tw: 256, th: 256
        });
    });

    it('preserves full aspect ratio bounded by edge for contain mode', () => {
        const plan = computeThumbDrawPlan(1080, 6000, 'contain', 384);
        expect(plan.sx).toBe(0);
        expect(plan.sy).toBe(0);
        expect(plan.sw).toBe(1080);
        expect(plan.sh).toBe(6000);
        expect(plan.th).toBe(384);
        expect(plan.tw).toBe(69);
        expect(Math.max(plan.tw, plan.th)).toBeLessThanOrEqual(384);
    });
});
