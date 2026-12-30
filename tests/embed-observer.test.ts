import { describe, expect, it } from 'vitest';
import {
    type EmbedChildLike,
    type EmbedElementLike,
    type EmbedMutationLike,
    EmbedScanScheduler,
    collectMutationScanTargets,
    hasVisibleNativeEmbedChild,
    isHeicEmbedSrc
} from '../src/features/embed-observer';

function makeEl(options: {
    classes?: string[];
    src?: string | null;
    parent?: EmbedElementLike | null;
    children?: EmbedChildLike[];
    hasHeicOwn?: boolean;
    hasNestedEmbed?: boolean;
} = {}): EmbedElementLike {
    const classSet = new Set(options.classes ?? []);
    const children = options.children ?? [];
    return {
        nodeType: 1,
        classList: { contains: token => classSet.has(token) },
        parentElement: options.parent ?? null,
        childNodes: children,
        getAttribute: name => (name === 'src' ? (options.src ?? null) : null),
        querySelector: selector => {
            if (selector === '.heic-own') return options.hasHeicOwn ? {} : null;
            if (selector === '.internal-embed') return options.hasNestedEmbed ? {} : null;
            return null;
        }
    };
}

function makeChild(classes: string[], nodeType = 1, textContent: string | null = null): EmbedChildLike {
    const set = new Set(classes);
    return {
        nodeType,
        textContent,
        classList: nodeType === 1 ? { contains: token => set.has(token) } : undefined
    };
}

describe('embed-observer mutation filtering', () => {
    it('recognizes .heic and .heif embed sources with size suffixes', () => {
        expect(isHeicEmbedSrc('18812.heic')).toBe(true);
        expect(isHeicEmbedSrc('folder/photo.HEIF|400')).toBe(true);
        expect(isHeicEmbedSrc('image.png')).toBe(false);
        expect(isHeicEmbedSrc(null)).toBe(false);
    });

    it('detects visible native fallback children while ignoring heic-own and heic-hidden', () => {
        const clean = makeEl({
            children: [
                makeChild(['heic-hidden']),
                makeChild(['heic-own', 'heic-image']),
                makeChild([], 3, '   ')
            ]
        });
        expect(hasVisibleNativeEmbedChild(clean)).toBe(false);

        const withFallback = makeEl({
            children: [
                makeChild(['heic-own', 'heic-image']),
                makeChild(['file-embed-title'])
            ]
        });
        expect(hasVisibleNativeEmbedChild(withFallback)).toBe(true);

        const withText = makeEl({
            children: [makeChild([], 3, '18812.heic')]
        });
        expect(hasVisibleNativeEmbedChild(withText)).toBe(true);
    });

    it('rescans HEIC embeds when class changes add internal-embed/is-loaded or native title appears', () => {
        const heicUnrendered = makeEl({
            classes: ['internal-embed', 'file-embed', 'is-loaded'],
            src: '18812.heic',
            hasHeicOwn: false
        });
        const heicAlreadyRendered = makeEl({
            classes: ['internal-embed', 'heic-bg'],
            src: '19388.heic',
            hasHeicOwn: true,
            children: [makeChild(['heic-own']), makeChild(['heic-hidden'])]
        });
        const heicWithLateTitle = makeEl({
            classes: ['internal-embed', 'file-embed', 'is-loaded'],
            src: '19787.heic',
            hasHeicOwn: true,
            children: [makeChild(['heic-own']), makeChild(['file-embed-title'])]
        });
        const pngEmbed = makeEl({
            classes: ['internal-embed', 'image-embed'],
            src: 'photo.png',
            hasHeicOwn: false
        });

        const mutations: EmbedMutationLike[] = [
            { type: 'attributes', attributeName: 'class', target: heicUnrendered, addedNodes: [] },
            { type: 'attributes', attributeName: 'class', target: heicAlreadyRendered, addedNodes: [] },
            { type: 'childList', target: heicWithLateTitle, addedNodes: [] },
            { type: 'attributes', attributeName: 'class', target: pngEmbed, addedNodes: [] }
        ];

        const targets = collectMutationScanTargets(mutations);
        expect(targets).toEqual([heicUnrendered, heicWithLateTitle]);
    });

    it('ignores own added nodes and scans parent container for dynamically inserted embeds', () => {
        const parent = makeEl({ classes: ['memo-card'] });
        const wrapper = makeEl({ classes: ['memo-body'], parent, hasNestedEmbed: true });
        const ownImg = makeEl({ classes: ['heic-own', 'heic-image'], parent });

        const targets = collectMutationScanTargets([
            { type: 'childList', target: parent, addedNodes: [ownImg, wrapper] }
        ]);
        expect(targets).toEqual([parent]);
    });
});

describe('EmbedScanScheduler background and disconnection recovery', () => {
    interface FakeRoot {
        nodeType: number;
        isConnected: boolean;
        id: string;
    }

    function makeHarness(doc: FakeRoot) {
        let nextId = 1;
        const rafs = new Map<number, () => void>();
        const timers = new Map<number, { cb: () => void; ms: number }>();
        const scanned: FakeRoot[] = [];

        const scheduler = new EmbedScanScheduler<FakeRoot>({
            requestAnimationFrame: cb => {
                const id = nextId++;
                rafs.set(id, cb);
                return id;
            },
            cancelAnimationFrame: id => {
                rafs.delete(id);
            },
            setTimeout: (cb, ms) => {
                const id = nextId++;
                timers.set(id, { cb, ms });
                return id;
            },
            clearTimeout: id => {
                timers.delete(id);
            },
            scanRoot: root => {
                scanned.push(root);
            },
            getFallbackRoots: () => [doc],
            resolveDisconnectedFallback: () => doc
        }, 120);

        return { scheduler, rafs, timers, scanned };
    }

    it('runs via fallback timer when background window pauses requestAnimationFrame', () => {
        const doc: FakeRoot = { nodeType: 9, isConnected: true, id: 'doc' };
        const card: FakeRoot = { nodeType: 1, isConnected: true, id: 'card' };
        const { scheduler, rafs, timers, scanned } = makeHarness(doc);

        scheduler.schedule(card);
        expect(rafs.size).toBe(1);
        expect(timers.size).toBe(1);

        // Simulate rAF paused while fallback timer fires.
        const [timerEntry] = [...timers.values()];
        timerEntry.cb();

        expect(scanned).toEqual([card]);
        expect(rafs.size).toBe(0);
    });

    it('falls back to scanning the document when a scheduled subtree disconnects before flush', () => {
        const doc: FakeRoot = { nodeType: 9, isConnected: true, id: 'doc' };
        const replacedCard: FakeRoot = { nodeType: 1, isConnected: false, id: 'old-card' };
        const { scheduler, rafs, scanned } = makeHarness(doc);

        scheduler.schedule(replacedCard);
        const [rafCb] = [...rafs.values()];
        rafCb();

        expect(scanned).toEqual([doc]);
    });

    it('debounces deferred markdown rescan and cleans up on dispose', () => {
        const doc: FakeRoot = { nodeType: 9, isConnected: true, id: 'doc' };
        const { scheduler, rafs, timers, scanned } = makeHarness(doc);

        scheduler.scheduleDeferred(180);
        scheduler.scheduleDeferred(180);
        expect(timers.size).toBe(1);

        const [deferred] = [...timers.values()];
        timers.clear();
        deferred.cb();
        expect(rafs.size).toBe(1);

        const [rafCb] = [...rafs.values()];
        rafCb();
        expect(scanned).toEqual([doc]);

        scheduler.schedule(doc);
        scheduler.scheduleDeferred(180);
        scheduler.dispose();
        expect(rafs.size).toBe(0);
        expect(timers.size).toBe(0);
    });
});
