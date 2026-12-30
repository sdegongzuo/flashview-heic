export interface EmbedChildLike {
    readonly nodeType: number;
    readonly textContent: string | null;
    readonly classList?: { contains(token: string): boolean };
}

export interface EmbedElementLike {
    readonly nodeType: number;
    readonly classList: { contains(token: string): boolean };
    readonly parentElement: EmbedElementLike | null;
    readonly childNodes: ArrayLike<EmbedChildLike>;
    getAttribute(name: string): string | null;
    querySelector(selector: string): unknown;
}

export interface EmbedMutationLike {
    readonly type: string;
    readonly attributeName?: string | null;
    readonly target: unknown;
    readonly addedNodes: ArrayLike<unknown>;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_NODE = 9;

function isElementLike(value: unknown): value is EmbedElementLike {
    return (
        typeof value === 'object' &&
        value !== null &&
        (value as { nodeType?: unknown }).nodeType === ELEMENT_NODE &&
        typeof (value as { getAttribute?: unknown }).getAttribute === 'function' &&
        typeof (value as { querySelector?: unknown }).querySelector === 'function'
    );
}

export function isHeicEmbedSrc(rawSrc: string | null | undefined): boolean {
    if (!rawSrc) return false;
    const src = rawSrc.split('|')[0].trim().toLowerCase();
    return src.endsWith('.heic') || src.endsWith('.heif');
}

export function hasVisibleNativeEmbedChild(embed: EmbedElementLike): boolean {
    for (let i = 0; i < embed.childNodes.length; i++) {
        const child = embed.childNodes[i];
        if (child.nodeType === TEXT_NODE) {
            if (child.textContent && child.textContent.trim().length > 0) return true;
            continue;
        }
        if (child.nodeType !== ELEMENT_NODE || !child.classList) continue;
        if (child.classList.contains('heic-own') || child.classList.contains('heic-hidden')) continue;
        return true;
    }
    return false;
}

export function collectMutationScanTargets(mutations: readonly EmbedMutationLike[]): EmbedElementLike[] {
    const targets: EmbedElementLike[] = [];
    const seen = new Set<EmbedElementLike>();
    const add = (el: EmbedElementLike) => {
        if (!seen.has(el)) {
            seen.add(el);
            targets.push(el);
        }
    };

    for (const m of mutations) {
        const target = m.target;
        if (m.type === 'attributes') {
            if (
                isElementLike(target) &&
                target.classList.contains('internal-embed') &&
                isHeicEmbedSrc(target.getAttribute('src')) &&
                (
                    m.attributeName === 'src' ||
                    !target.querySelector('.heic-own') ||
                    hasVisibleNativeEmbedChild(target)
                )
            ) {
                add(target);
            }
            continue;
        }

        if (
            isElementLike(target) &&
            target.classList.contains('internal-embed') &&
            isHeicEmbedSrc(target.getAttribute('src')) &&
            (!target.querySelector('.heic-own') || hasVisibleNativeEmbedChild(target))
        ) {
            add(target);
        }

        for (let i = 0; i < m.addedNodes.length; i++) {
            const node = m.addedNodes[i];
            if (!isElementLike(node)) continue;
            if (node.classList.contains('heic-own')) continue;
            if (
                node.classList.contains('internal-embed') ||
                node.querySelector('.internal-embed')
            ) {
                add(node.parentElement || node);
            }
        }
    }

    return targets;
}

export interface ScanSchedulerHost<Root extends object> {
    requestAnimationFrame(cb: () => void): number;
    cancelAnimationFrame(id: number): void;
    setTimeout(cb: () => void, ms: number): number;
    clearTimeout(id: number): void;
    scanRoot(root: Root): void;
    getFallbackRoots(): Root[];
    resolveDisconnectedFallback(root: Root): Root | null;
}

export class EmbedScanScheduler<Root extends object> {
    private pending = new Set<Root>();
    private scheduled = false;
    private rafId: number | null = null;
    private fallbackTimer: number | null = null;
    private deferredTimer: number | null = null;
    private disposed = false;

    constructor(
        private readonly host: ScanSchedulerHost<Root>,
        private readonly fallbackMs = 120
    ) {}

    schedule(root: Root): void {
        if (this.disposed) return;
        this.pending.add(root);
        if (this.scheduled) return;
        this.scheduled = true;
        this.rafId = this.host.requestAnimationFrame(() => this.flush());
        this.fallbackTimer = this.host.setTimeout(() => this.flush(), this.fallbackMs);
    }

    scheduleDeferred(delayMs = 180): void {
        if (this.disposed) return;
        if (this.deferredTimer !== null) {
            this.host.clearTimeout(this.deferredTimer);
        }
        this.deferredTimer = this.host.setTimeout(() => {
            this.deferredTimer = null;
            if (this.disposed) return;
            for (const root of this.host.getFallbackRoots()) {
                this.schedule(root);
            }
        }, delayMs);
    }

    flush(): void {
        if (this.rafId !== null) {
            try {
                this.host.cancelAnimationFrame(this.rafId);
            } catch {
                // Ignore cancellation errors on closed windows.
            }
            this.rafId = null;
        }
        if (this.fallbackTimer !== null) {
            this.host.clearTimeout(this.fallbackTimer);
            this.fallbackTimer = null;
        }
        this.scheduled = false;
        if (this.disposed) {
            this.pending.clear();
            return;
        }

        const roots = [...this.pending];
        this.pending.clear();
        const fallbackDocs = new Set<Root>();
        const scanned = new Set<Root>();

        for (const root of roots) {
            const node = root as { nodeType?: number; isConnected?: boolean };
            const isDoc = node.nodeType === DOCUMENT_NODE;
            if (!isDoc && node.isConnected === false) {
                const fallback = this.host.resolveDisconnectedFallback(root);
                if (fallback) fallbackDocs.add(fallback);
                continue;
            }
            scanned.add(root);
            try {
                this.host.scanRoot(root);
            } catch {
                // Keep scanning remaining roots if one fails.
            }
        }

        for (const doc of fallbackDocs) {
            if (scanned.has(doc)) continue;
            try {
                this.host.scanRoot(doc);
            } catch {
                // Ignore scan errors on detached documents.
            }
        }
    }

    dispose(): void {
        this.disposed = true;
        if (this.rafId !== null) {
            try {
                this.host.cancelAnimationFrame(this.rafId);
            } catch {
                // Ignore cancellation errors on closed windows.
            }
            this.rafId = null;
        }
        if (this.fallbackTimer !== null) {
            this.host.clearTimeout(this.fallbackTimer);
            this.fallbackTimer = null;
        }
        if (this.deferredTimer !== null) {
            this.host.clearTimeout(this.deferredTimer);
            this.deferredTimer = null;
        }
        this.scheduled = false;
        this.pending.clear();
    }
}
