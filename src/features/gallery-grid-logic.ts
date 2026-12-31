export type GridFitMode = 'cover' | 'contain';
export type GridDensity = 'comfortable' | 'compact';
export type GridSortMode =
    | 'default'
    | 'name-asc'
    | 'name-desc'
    | 'mtime-desc'
    | 'mtime-asc'
    | 'size-desc'
    | 'size-asc'
    | 'random';

export interface GridSourceItem {
    id: string;
    name: string;
    originalIndex: number;
    ext: string;
    mtime?: number;
    size?: number;
    canTrash?: boolean;
    canReveal?: boolean;
    canRename?: boolean;
    canMove?: boolean;
    canOpenExternal?: boolean;
    canCopyPath?: boolean;
    canCopyEmbed?: boolean;
    canCopyBase64?: boolean;
}

export interface GridExtCount {
    ext: string;
    count: number;
}

export interface GridVisibleOptions {
    query: string;
    extFilter?: string | null;
    sortMode: GridSortMode;
    shuffleSeed?: number;
}

export interface GridDateGroup {
    key: string;
    label: string;
    items: GridSourceItem[];
}

export interface GridGroupedResult {
    groups: GridDateGroup[];
    flatItems: GridSourceItem[];
}

export type GridNavKey =
    | 'ArrowLeft'
    | 'ArrowRight'
    | 'ArrowUp'
    | 'ArrowDown'
    | 'a'
    | 'd'
    | 'j'
    | 'k'
    | 'Home'
    | 'End'
    | 'PageUp'
    | 'PageDown';

export interface GridDateGroupLike {
    items: GridSourceItem[];
}

export type GridRefreshMutation =
    | { type: 'rename' }
    | { type: 'trash'; keptOriginalIndices: number[] }
    | { type: 'move'; keptOriginalIndices?: number[] };

export interface GridRefreshState {
    activeOriginalIndex: number | null;
    selectedOriginalIndices: number[];
    multiSelect: boolean;
    displayOrder?: number[];
    oldCount?: number;
}

export interface GridRefreshResult extends GridRefreshState {
    multiSelect: boolean;
}

export const DESKTOP_TILE_SIZES = [80, 100, 124, 148, 180, 220, 280, 360] as const;
export const MOBILE_TILE_SIZES = [72, 88, 104, 128, 160, 200, 240] as const;
export const DESKTOP_DEFAULT_TILE_SIZE = 148;
export const MOBILE_DEFAULT_TILE_SIZE = 104;

// Pixel buckets keep wheel-zoom from minting a new cached thumbnail for every 4px step.
export const GRID_THUMB_EDGE_BUCKETS = [192, 256, 384, 512, 768] as const;

/** Target thumbnail pixel size for a CSS tile edge, rounded up into a small bucket set. */
export function computeGridThumbEdge(cssSize: number, dpr = 1): number {
    const css = Number.isFinite(cssSize) && cssSize > 0 ? cssSize : DESKTOP_DEFAULT_TILE_SIZE;
    const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    const needed = css * ratio;
    for (const bucket of GRID_THUMB_EDGE_BUCKETS) {
        if (needed <= bucket) return bucket;
    }
    return GRID_THUMB_EDGE_BUCKETS[GRID_THUMB_EDGE_BUCKETS.length - 1];
}

export interface ThumbDrawPlan {
    sx: number;
    sy: number;
    sw: number;
    sh: number;
    tw: number;
    th: number;
}

/**
 * Cover crops a square window out of the source before downscaling so the source
 * region itself has full pixel density; contain preserves aspect ratio at `edge`.
 */
export function computeThumbDrawPlan(srcW: number, srcH: number, fit: GridFitMode, edge: number): ThumbDrawPlan {
    const w = Number.isFinite(srcW) && srcW > 0 ? srcW : 1;
    const h = Number.isFinite(srcH) && srcH > 0 ? srcH : 1;
    const target = Math.max(1, Math.round(Number.isFinite(edge) && edge > 0 ? edge : DESKTOP_DEFAULT_TILE_SIZE));
    if (fit === 'contain') {
        const scale = target / Math.max(w, h);
        return {
            sx: 0,
            sy: 0,
            sw: w,
            sh: h,
            tw: Math.max(1, Math.round(w * scale)),
            th: Math.max(1, Math.round(h * scale))
        };
    }
    const side = Math.min(w, h);
    return {
        sx: Math.round((w - side) / 2),
        sy: Math.round((h - side) / 2),
        sw: side,
        sh: side,
        tw: target,
        th: target
    };
}

export function extractExt(name: string): string {
    const dot = name.lastIndexOf('.');
    if (dot <= 0 || dot === name.length - 1) return '';
    return name.slice(dot + 1).toLowerCase();
}

export function collectAvailableExts(items: readonly GridSourceItem[]): GridExtCount[] {
    const counts = new Map<string, number>();
    for (const item of items) {
        if (!item.ext) continue;
        counts.set(item.ext, (counts.get(item.ext) ?? 0) + 1);
    }
    return Array.from(counts.entries())
        .map(([ext, count]) => ({ ext, count }))
        .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext));
}

export function getAvailableSortModes(items: readonly GridSourceItem[]): GridSortMode[] {
    const modes: GridSortMode[] = ['default', 'name-asc', 'name-desc'];
    const hasMtime = items.some(item => typeof item.mtime === 'number' && Number.isFinite(item.mtime));
    const hasSize = items.some(item => typeof item.size === 'number' && Number.isFinite(item.size));
    if (hasMtime) modes.push('mtime-desc', 'mtime-asc');
    if (hasSize) modes.push('size-desc', 'size-asc');
    modes.push('random');
    return modes;
}

function compareName(a: GridSourceItem, b: GridSourceItem): number {
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
}

function compareWithMissingLast(
    a: GridSourceItem,
    b: GridSourceItem,
    pick: (item: GridSourceItem) => number | undefined,
    direction: 1 | -1
): number {
    const av = pick(a);
    const bv = pick(b);
    const aOk = typeof av === 'number' && Number.isFinite(av);
    const bOk = typeof bv === 'number' && Number.isFinite(bv);
    if (aOk && bOk && av !== bv) return (av - bv) * direction;
    if (aOk !== bOk) return aOk ? -1 : 1;
    return a.originalIndex - b.originalIndex;
}

function createRandom(seed: number): () => number {
    let state = (seed >>> 0) || 0x9e3779b9;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function computeVisibleItems(
    items: readonly GridSourceItem[],
    options: GridVisibleOptions
): GridSourceItem[] {
    const query = options.query.trim().toLowerCase();
    const extFilter = options.extFilter ? options.extFilter.toLowerCase() : '';
    const filtered = items.filter(item => {
        if (query && !item.name.toLowerCase().includes(query)) return false;
        if (extFilter && item.ext !== extFilter) return false;
        return true;
    });

    const sorted = filtered.slice();
    switch (options.sortMode) {
        case 'default':
            sorted.sort((a, b) => a.originalIndex - b.originalIndex);
            break;
        case 'name-asc':
            sorted.sort((a, b) => compareName(a, b) || a.originalIndex - b.originalIndex);
            break;
        case 'name-desc':
            sorted.sort((a, b) => compareName(b, a) || a.originalIndex - b.originalIndex);
            break;
        case 'mtime-desc':
            sorted.sort((a, b) => compareWithMissingLast(a, b, item => item.mtime, -1));
            break;
        case 'mtime-asc':
            sorted.sort((a, b) => compareWithMissingLast(a, b, item => item.mtime, 1));
            break;
        case 'size-desc':
            sorted.sort((a, b) => compareWithMissingLast(a, b, item => item.size, -1));
            break;
        case 'size-asc':
            sorted.sort((a, b) => compareWithMissingLast(a, b, item => item.size, 1));
            break;
        case 'random': {
            const rng = createRandom(options.shuffleSeed ?? 1);
            for (let i = sorted.length - 1; i > 0; i--) {
                const j = Math.floor(rng() * (i + 1));
                const tmp = sorted[i];
                sorted[i] = sorted[j];
                sorted[j] = tmp;
            }
            break;
        }
    }
    return sorted;
}

function startOfLocalDay(ts: number): number {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
}

function pad2(value: number): string {
    return value < 10 ? `0${value}` : String(value);
}

export function groupVisibleItemsByDate(
    visibleItems: readonly GridSourceItem[],
    nowTs: number
): GridGroupedResult {
    const now = new Date(nowTs);
    const todayStart = startOfLocalDay(nowTs);
    const dayMs = 24 * 60 * 60 * 1000;
    const yesterdayStart = todayStart - dayMs;
    const weekStartDate = new Date(todayStart);
    const mondayOffset = (weekStartDate.getDay() + 6) % 7;
    weekStartDate.setDate(weekStartDate.getDate() - mondayOffset);
    const weekStart = weekStartDate.getTime();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

    const buckets = new Map<string, GridSourceItem[]>();
    const monthKeys = new Set<string>();
    for (const item of visibleItems) {
        if (typeof item.mtime !== 'number' || !Number.isFinite(item.mtime)) {
            const bucket = buckets.get('none') ?? [];
            bucket.push(item);
            buckets.set('none', bucket);
            continue;
        }
        const ts = item.mtime;
        let key: string;
        if (ts >= todayStart) {
            key = 'today';
        } else if (ts >= yesterdayStart) {
            key = 'yesterday';
        } else if (ts >= weekStart) {
            key = 'week';
        } else if (ts >= monthStart) {
            key = 'month';
        } else {
            const d = new Date(ts);
            key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
            monthKeys.add(key);
        }
        const bucket = buckets.get(key) ?? [];
        bucket.push(item);
        buckets.set(key, bucket);
    }

    const labels: Record<string, string> = {
        today: '今天',
        yesterday: '昨天',
        week: '本周',
        month: '本月',
        none: '无日期'
    };
    const orderedKeys = ['today', 'yesterday', 'week', 'month'];
    const sortedMonths = Array.from(monthKeys).sort((a, b) => b.localeCompare(a));
    orderedKeys.push(...sortedMonths, 'none');

    const groups: GridDateGroup[] = [];
    for (const key of orderedKeys) {
        const bucket = buckets.get(key);
        if (!bucket || bucket.length === 0) continue;
        groups.push({ key, label: labels[key] ?? key, items: bucket });
    }
    return {
        groups,
        flatItems: groups.flatMap(group => group.items)
    };
}

export interface ResolveActiveState {
    query: string;
    currentOriginalIndex: number;
    activeOriginalIndex: number | null;
    userMovedInQuery: boolean;
}

export function resolveActiveAfterFilter(
    flatItems: readonly GridSourceItem[],
    state: ResolveActiveState
): number | null {
    if (flatItems.length === 0) return null;
    const hasActive = (index: number | null): index is number =>
        index !== null && flatItems.some(item => item.originalIndex === index);
    const query = state.query.trim();
    if (query.length > 0) {
        if (state.userMovedInQuery && hasActive(state.activeOriginalIndex)) {
            return state.activeOriginalIndex;
        }
        return flatItems[0].originalIndex;
    }
    if (!state.userMovedInQuery && hasActive(state.currentOriginalIndex)) {
        return state.currentOriginalIndex;
    }
    if (hasActive(state.activeOriginalIndex)) return state.activeOriginalIndex;
    return flatItems[0].originalIndex;
}

function buildNavRows(
    flatItems: readonly GridSourceItem[],
    columns: number,
    groups?: readonly GridDateGroupLike[]
): GridSourceItem[][] {
    const safeCols = Math.max(1, Math.floor(columns));
    const rowSets: GridSourceItem[][] = [];
    if (groups && groups.length > 0) {
        for (const group of groups) {
            for (let i = 0; i < group.items.length; i += safeCols) {
                rowSets.push(group.items.slice(i, i + safeCols));
            }
        }
        return rowSets;
    }
    for (let i = 0; i < flatItems.length; i += safeCols) {
        rowSets.push(flatItems.slice(i, i + safeCols));
    }
    return rowSets;
}

export function computeGridNavTarget(
    flatItems: readonly GridSourceItem[],
    activeOrigIdx: number | null,
    columns: number,
    key: GridNavKey,
    pageRows: number,
    groups?: readonly GridDateGroupLike[]
): number | null {
    if (flatItems.length === 0) return null;
    const flatPos = activeOrigIdx === null
        ? -1
        : flatItems.findIndex(item => item.originalIndex === activeOrigIdx);
    const currentPos = flatPos >= 0 ? flatPos : 0;
    const rows = buildNavRows(flatItems, columns, groups);
    let rowIdx = 0;
    let colIdx = 0;
    let found = false;
    outer: for (let r = 0; r < rows.length; r++) {
        for (let c = 0; c < rows[r].length; c++) {
            if (rows[r][c].originalIndex === flatItems[currentPos].originalIndex) {
                rowIdx = r;
                colIdx = c;
                found = true;
                break outer;
            }
        }
    }
    if (!found) {
        rowIdx = 0;
        colIdx = 0;
    }

    const pickRow = (r: number): number | null => {
        if (r < 0 || r >= rows.length) return null;
        const row = rows[r];
        if (row.length === 0) return null;
        return row[Math.min(colIdx, row.length - 1)].originalIndex;
    };
    const page = Math.max(1, Math.floor(pageRows));

    switch (key) {
        case 'ArrowLeft':
        case 'a':
            return currentPos > 0 ? flatItems[currentPos - 1].originalIndex : null;
        case 'ArrowRight':
        case 'd':
            return currentPos < flatItems.length - 1 ? flatItems[currentPos + 1].originalIndex : null;
        case 'ArrowUp':
        case 'k':
            return pickRow(rowIdx - 1);
        case 'ArrowDown':
        case 'j':
            return pickRow(rowIdx + 1);
        case 'Home':
            return flatItems[0].originalIndex;
        case 'End':
            return flatItems[flatItems.length - 1].originalIndex;
        case 'PageUp':
            return pickRow(rowIdx - page);
        case 'PageDown':
            return pickRow(rowIdx + page);
    }
}

export function computeRangeSelection(
    flatItems: readonly GridSourceItem[],
    anchorOrigIdx: number | null,
    targetOrigIdx: number | null
): number[] {
    if (anchorOrigIdx === null || targetOrigIdx === null) return [];
    const anchorPos = flatItems.findIndex(item => item.originalIndex === anchorOrigIdx);
    const targetPos = flatItems.findIndex(item => item.originalIndex === targetOrigIdx);
    if (anchorPos < 0 || targetPos < 0) return [];
    const start = Math.min(anchorPos, targetPos);
    const end = Math.max(anchorPos, targetPos);
    return flatItems.slice(start, end + 1).map(item => item.originalIndex);
}

function tileSizes(isMobile: boolean): readonly number[] {
    return isMobile ? MOBILE_TILE_SIZES : DESKTOP_TILE_SIZES;
}

export function clampTileSize(value: number, isMobile: boolean): number {
    const sizes = tileSizes(isMobile);
    const min = sizes[0];
    const max = sizes[sizes.length - 1];
    if (!Number.isFinite(value)) return isMobile ? MOBILE_DEFAULT_TILE_SIZE : DESKTOP_DEFAULT_TILE_SIZE;
    return Math.max(min, Math.min(max, Math.round(value)));
}

export function stepTileSize(current: number, dir: number, isMobile: boolean): number {
    const sizes = tileSizes(isMobile);
    const clamped = clampTileSize(current, isMobile);
    if (dir > 0) {
        for (const size of sizes) {
            if (size > clamped) return size;
        }
        return sizes[sizes.length - 1];
    }
    if (dir < 0) {
        for (let i = sizes.length - 1; i >= 0; i--) {
            if (sizes[i] < clamped) return sizes[i];
        }
        return sizes[0];
    }
    return clamped;
}

export function defaultTileSize(isMobile: boolean): number {
    return isMobile ? MOBILE_DEFAULT_TILE_SIZE : DESKTOP_DEFAULT_TILE_SIZE;
}

export function computeWheelZoomSize(current: number, deltaY: number, isMobile: boolean): number {
    const delta = Math.max(-100, Math.min(100, Number.isFinite(deltaY) ? deltaY : 0));
    const next = current * (1 - delta * 0.004);
    return clampTileSize(next, isMobile);
}

export function computeZoomScrollTop(
    prevScrollTop: number,
    prevAnchorTop: number,
    nextAnchorTop: number,
    maxScrollTop: number
): number {
    const next = prevScrollTop + (nextAnchorTop - prevAnchorTop);
    return Math.max(0, Math.min(Math.max(0, maxScrollTop), next));
}

/** Drops selected items (and anchor) that are no longer in the filtered visible list. */
export function pruneHiddenSelection(
    selected: ReadonlySet<number>,
    visibleItems: readonly GridSourceItem[],
    anchor: number | null
): { selected: Set<number>; anchor: number | null } {
    const visible = new Set(visibleItems.map(item => item.originalIndex));
    const next = new Set<number>();
    for (const idx of selected) {
        if (visible.has(idx)) next.add(idx);
    }
    return { selected: next, anchor: anchor !== null && visible.has(anchor) ? anchor : null };
}

/** Initial synchronous render stays at one page even when the active item sits far down. */
export function computeInitialRenderCount(totalTiles: number, pageSize: number): number {
    return Math.max(0, Math.min(totalTiles, Math.max(1, pageSize)));
}

/**
 * Next cumulative tile count for progressively filling toward a far-away active
 * item across frames. Returns current count (no-op) once the active item has been
 * rendered so callers can stop the frame loop and scroll to it.
 */
export function nextInitialFillCount(
    currentRendered: number,
    totalTiles: number,
    activePos: number,
    pageSize: number
): number {
    if (activePos < 0 || activePos < currentRendered) return currentRendered;
    return Math.min(totalTiles, currentRendered + Math.max(1, pageSize) * 2);
}

export function sameOriginalOrder(
    a: readonly GridSourceItem[],
    b: readonly GridSourceItem[]
): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i].originalIndex !== b[i].originalIndex) return false;
    }
    return true;
}

export function sameGroupKeys(
    a: readonly GridDateGroup[] | null,
    b: readonly GridDateGroup[] | null
): boolean {
    if (!a || !b || a.length !== b.length) return a === b || (!a?.length && !b?.length);
    for (let i = 0; i < a.length; i++) {
        if (a[i].key !== b[i].key || a[i].items.length !== b[i].items.length) return false;
    }
    return true;
}

export function reconcileStateAfterRefresh(
    prevState: GridRefreshState,
    newItems: readonly GridSourceItem[],
    newCurrentIndex: number,
    mutation: GridRefreshMutation
): GridRefreshResult {
    void newCurrentIndex;
    const count = newItems.length;
    const prevActive = prevState.activeOriginalIndex;

    if (mutation.type === 'rename' || (mutation.type === 'move' && !mutation.keptOriginalIndices)) {
        const active = prevActive !== null && prevActive >= 0 && prevActive < count
            ? prevActive
            : count > 0 ? 0 : null;
        return {
            activeOriginalIndex: active,
            selectedOriginalIndices: prevState.selectedOriginalIndices.filter(index => index >= 0 && index < count),
            multiSelect: prevState.multiSelect && count > 0,
            displayOrder: prevState.displayOrder,
            oldCount: prevState.oldCount
        };
    }

    const kept = mutation.type === 'trash'
        ? mutation.keptOriginalIndices
        : (mutation.keptOriginalIndices ?? []);
    const oldToNew = new Map<number, number>();
    const limitedKept = kept.slice(0, count);
    for (let i = 0; i < limitedKept.length; i++) {
        oldToNew.set(limitedKept[i], i);
    }

    let active: number | null = null;
    if (prevActive !== null && oldToNew.has(prevActive)) {
        active = oldToNew.get(prevActive) ?? null;
    } else {
        const oldCount = prevState.oldCount ??
            (Math.max(0, ...kept, ...(prevActive !== null ? [prevActive] : [])) + 1);
        const order = prevState.displayOrder && prevState.displayOrder.length > 0
            ? prevState.displayOrder
            : Array.from({ length: oldCount }, (_, i) => i);
        const pos = prevActive === null ? -1 : order.indexOf(prevActive);
        let candidate: number | null = null;
        if (pos >= 0) {
            for (let i = pos + 1; i < order.length; i++) {
                if (oldToNew.has(order[i])) {
                    candidate = oldToNew.get(order[i]) ?? null;
                    break;
                }
            }
            if (candidate === null) {
                for (let i = pos - 1; i >= 0; i--) {
                    if (oldToNew.has(order[i])) {
                        candidate = oldToNew.get(order[i]) ?? null;
                        break;
                    }
                }
            }
        }
        if (candidate === null && oldToNew.size > 0) {
            candidate = Array.from(oldToNew.values())[0] ?? null;
        }
        active = candidate;
    }

    return {
        activeOriginalIndex: active,
        selectedOriginalIndices: [],
        multiSelect: false,
        displayOrder: prevState.displayOrder,
        oldCount: prevState.oldCount
    };
}
