import { setIcon } from 'obsidian';

export type CompareMode = 'side-by-side' | 'curtain';

export interface CompareItemOption {
    id: string;
    name: string;
    resolveUrl: () => Promise<string | null>;
}

export interface CompareLabels {
    title: string;
    modeSideBySide: string;
    modeCurtain: string;
    resetZoom: string;
    swap: string;
    close: string;
    selectSecondImage: string;
    loading: string;
    failed: string;
}

const MIN_COMPARE_SCALE = 0.5;
const MAX_COMPARE_SCALE = 8;

/**
 * Side-by-side & split curtain image comparison overlay mounted inside ImageLightbox.
 * Provides synchronized zoom/pan across both images with zero disk cache and zero
 * mutation of vault files.
 */
export class CompareOverlay {
    private overlayEl: HTMLElement | null = null;
    private stageEl: HTMLElement | null = null;
    private sideBySideEl: HTMLElement | null = null;
    private curtainEl: HTMLElement | null = null;
    private curtainDividerEl: HTMLElement | null = null;
    private leftPaneEl: HTMLElement | null = null;
    private rightPaneEl: HTMLElement | null = null;
    private leftImgSbs: HTMLImageElement | null = null;
    private rightImgSbs: HTMLImageElement | null = null;
    private leftImgCurtain: HTMLImageElement | null = null;
    private rightImgCurtain: HTMLImageElement | null = null;
    private leftTagCurtain: HTMLElement | null = null;
    private rightTagCurtain: HTMLElement | null = null;
    private leftLoaderSbs: HTMLElement | null = null;
    private rightLoaderSbs: HTMLElement | null = null;
    private curtainLoader: HTMLElement | null = null;
    private leftSelect: HTMLSelectElement | null = null;
    private rightSelect: HTMLSelectElement | null = null;
    private sideModeBtn: HTMLButtonElement | null = null;
    private curtainModeBtn: HTMLButtonElement | null = null;
    private resetBtn: HTMLButtonElement | null = null;

    private items: CompareItemOption[] = [];
    private leftIndex = 0;
    private rightIndex = 0;
    private mode: CompareMode = 'side-by-side';
    private splitPct = 50;

    private scale = 1;
    private tx = 0;
    private ty = 0;

    private leftToken = 0;
    private rightToken = 0;
    private leftLoading = false;
    private rightLoading = false;
    private leftUrl: string | null = null;
    private rightUrl: string | null = null;
    private leftPendingCleanup: (() => void) | null = null;
    private rightPendingCleanup: (() => void) | null = null;

    private panState: { pointerId: number; startX: number; startY: number; startTx: number; startTy: number } | null = null;
    private pointers = new Map<number, { x: number; y: number }>();
    private pinchStartDistance = 0;
    private pinchStartScale = 1;
    private dividerDragging = false;
    private dividerPointerId: number | null = null;

    constructor(
        private root: HTMLElement,
        private labels: CompareLabels,
        private onClose?: () => void,
    ) {}

    public open(items: CompareItemOption[], leftIndex: number, rightIndex: number): void {
        if (items.length === 0) return;

        this.closeInternal(false);
        this.items = items.slice();
        this.leftIndex = Math.max(0, Math.min(this.items.length - 1, leftIndex));
        this.rightIndex = Math.max(0, Math.min(this.items.length - 1, rightIndex));
        this.scale = 1;
        this.tx = 0;
        this.ty = 0;
        this.splitPct = 50;
        this.leftUrl = null;
        this.rightUrl = null;
        this.leftLoading = false;
        this.rightLoading = false;

        this.buildDom();
        this.applyMode();
        this.applyTransform();
        this.applySplitPct();
        this.syncSelectsAndTags();

        void this.loadSide('left', this.leftIndex);
        void this.loadSide('right', this.rightIndex);
    }

    public close(): void {
        this.closeInternal(true);
    }

    public isOpen(): boolean {
        return this.overlayEl !== null;
    }

    private closeInternal(notify: boolean): void {
        this.leftPendingCleanup?.();
        this.leftPendingCleanup = null;
        this.rightPendingCleanup?.();
        this.rightPendingCleanup = null;
        this.leftToken++;
        this.rightToken++;
        this.leftLoading = false;
        this.rightLoading = false;
        this.leftUrl = null;
        this.rightUrl = null;
        this.panState = null;
        this.dividerDragging = false;
        this.dividerPointerId = null;

        if (this.overlayEl) {
            this.overlayEl.remove();
            this.overlayEl = null;
        }
        this.stageEl = null;
        this.sideBySideEl = null;
        this.curtainEl = null;
        this.curtainDividerEl = null;
        this.leftPaneEl = null;
        this.rightPaneEl = null;
        this.leftImgSbs = null;
        this.rightImgSbs = null;
        this.leftImgCurtain = null;
        this.rightImgCurtain = null;
        this.leftTagCurtain = null;
        this.rightTagCurtain = null;
        this.leftLoaderSbs = null;
        this.rightLoaderSbs = null;
        this.curtainLoader = null;
        this.leftSelect = null;
        this.rightSelect = null;
        this.sideModeBtn = null;
        this.curtainModeBtn = null;
        this.resetBtn = null;

        if (notify && this.onClose) {
            this.onClose();
        }
    }

    private buildDom(): void {
        const overlay = this.root.createDiv({
            cls: 'heic-compare-overlay',
            attr: { role: 'dialog', 'aria-modal': 'true', 'aria-label': this.labels.title }
        });
        this.overlayEl = overlay;

        // Isolate overlay from underlying lightbox pointer/wheel/click gestures.
        const stopProp = (e: Event) => e.stopPropagation();
        overlay.addEventListener('pointerdown', stopProp);
        overlay.addEventListener('pointermove', stopProp);
        overlay.addEventListener('pointerup', stopProp);
        overlay.addEventListener('pointercancel', stopProp);
        overlay.addEventListener('click', stopProp);
        overlay.addEventListener('dblclick', stopProp);
        overlay.addEventListener('wheel', stopProp, { passive: false });

        // Header bar
        const bar = overlay.createDiv({ cls: 'heic-compare-bar' });

        const titleEl = bar.createSpan({ cls: 'heic-compare-title', text: this.labels.title });
        titleEl.setAttribute('aria-hidden', 'true');

        // Pickers group
        const pickers = bar.createDiv({ cls: 'heic-compare-pickers' });
        this.leftSelect = this.createSelect(pickers, 'left');

        const swapBtn = pickers.createEl('button', {
            cls: 'heic-compare-btn heic-compare-swap',
            attr: { type: 'button', title: this.labels.swap, 'aria-label': this.labels.swap },
        });
        setIcon(swapBtn, 'arrow-left-right');
        swapBtn.addEventListener('click', () => this.swapSides());

        this.rightSelect = this.createSelect(pickers, 'right');

        // Actions group
        const actions = bar.createDiv({ cls: 'heic-compare-actions' });

        const segmented = actions.createDiv({ cls: 'heic-compare-segmented' });
        this.sideModeBtn = segmented.createEl('button', {
            cls: 'heic-compare-btn heic-compare-mode-btn',
            attr: {
                type: 'button',
                title: this.labels.modeSideBySide,
                'aria-label': this.labels.modeSideBySide,
            },
        });
        setIcon(this.sideModeBtn, 'columns-2');
        this.sideModeBtn.addEventListener('click', () => {
            this.mode = 'side-by-side';
            this.applyMode();
        });

        this.curtainModeBtn = segmented.createEl('button', {
            cls: 'heic-compare-btn heic-compare-mode-btn',
            attr: {
                type: 'button',
                title: this.labels.modeCurtain,
                'aria-label': this.labels.modeCurtain,
            },
        });
        setIcon(this.curtainModeBtn, 'sliders-horizontal');
        this.curtainModeBtn.addEventListener('click', () => {
            this.mode = 'curtain';
            this.applyMode();
        });

        this.resetBtn = actions.createEl('button', {
            cls: 'heic-compare-btn heic-compare-reset',
            text: '100%',
            attr: {
                type: 'button',
                title: this.labels.resetZoom,
                'aria-label': this.labels.resetZoom,
            },
        });
        this.resetBtn.addEventListener('click', () => this.resetView());

        const closeBtn = actions.createEl('button', {
            cls: 'heic-compare-btn heic-compare-close',
            attr: {
                type: 'button',
                title: this.labels.close,
                'aria-label': this.labels.close,
            },
        });
        setIcon(closeBtn, 'x');
        closeBtn.addEventListener('click', () => this.close());

        // Stage
        const stage = overlay.createDiv({ cls: 'heic-compare-stage' });
        this.stageEl = stage;

        // Side-by-side layout
        const sbs = stage.createDiv({ cls: 'heic-compare-sbs' });
        this.sideBySideEl = sbs;

        const leftPane = sbs.createDiv({ cls: 'heic-compare-pane' });
        this.leftPaneEl = leftPane;
        this.leftImgSbs = leftPane.createEl('img', {
            cls: 'heic-compare-img',
            attr: { alt: '', draggable: 'false' },
        });
        this.leftLoaderSbs = this.createLoader(leftPane);
        this.attachPaneInteractions(leftPane);

        const rightPane = sbs.createDiv({ cls: 'heic-compare-pane' });
        this.rightPaneEl = rightPane;
        this.rightImgSbs = rightPane.createEl('img', {
            cls: 'heic-compare-img',
            attr: { alt: '', draggable: 'false' },
        });
        this.rightLoaderSbs = this.createLoader(rightPane);
        this.attachPaneInteractions(rightPane);

        // Curtain layout
        const curtain = stage.createDiv({ cls: 'heic-compare-curtain' });
        this.curtainEl = curtain;

        const rightLayer = curtain.createDiv({ cls: 'heic-compare-curtain-layer is-right' });
        this.rightImgCurtain = rightLayer.createEl('img', {
            cls: 'heic-compare-img',
            attr: { alt: '', draggable: 'false' },
        });

        const leftLayer = curtain.createDiv({ cls: 'heic-compare-curtain-layer is-left' });
        this.leftImgCurtain = leftLayer.createEl('img', {
            cls: 'heic-compare-img',
            attr: { alt: '', draggable: 'false' },
        });

        this.leftTagCurtain = curtain.createDiv({ cls: 'heic-compare-tag is-left' });
        this.rightTagCurtain = curtain.createDiv({ cls: 'heic-compare-tag is-right' });
        this.curtainLoader = this.createLoader(curtain);

        const divider = curtain.createDiv({ cls: 'heic-compare-divider' });
        this.curtainDividerEl = divider;
        const handle = divider.createDiv({ cls: 'heic-compare-divider-handle' });
        setIcon(handle, 'chevrons-left-right');
        this.attachDividerInteractions(divider, curtain);
        this.attachPaneInteractions(curtain);
    }

    private createSelect(parent: HTMLElement, side: 'left' | 'right'): HTMLSelectElement {
        const select = parent.createEl('select', {
            cls: 'heic-compare-select',
            attr: { 'aria-label': side === 'left' ? this.labels.title : this.labels.selectSecondImage },
        });
        this.items.forEach((item, index) => {
            select.createEl('option', {
                text: item.name,
                attr: { value: String(index) },
            });
        });
        select.addEventListener('change', () => {
            const nextIndex = Number.parseInt(select.value, 10);
            if (!Number.isFinite(nextIndex) || nextIndex < 0 || nextIndex >= this.items.length) return;
            if (side === 'left') {
                this.leftIndex = nextIndex;
                void this.loadSide('left', nextIndex);
            } else {
                this.rightIndex = nextIndex;
                void this.loadSide('right', nextIndex);
            }
            this.syncSelectsAndTags();
        });
        return select;
    }

    private createLoader(parent: HTMLElement): HTMLElement {
        const loader = parent.createDiv({ cls: 'heic-compare-loader' });
        loader.createDiv({ cls: 'heic-lightbox-spinner-ring' });
        loader.createDiv({ cls: 'heic-compare-loader-text', text: this.labels.loading });
        return loader;
    }

    private attachPaneInteractions(target: HTMLElement): void {
        target.addEventListener('wheel', (event: WheelEvent) => {
            event.preventDefault();
            event.stopPropagation();
            const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
            if (delta === 0) return;
            const factor = Math.pow(1.0018, -delta);
            this.zoomAround(target, this.scale * factor, event.clientX, event.clientY);
        }, { passive: false });

        target.addEventListener('pointerdown', (event: PointerEvent) => {
            if (event.button !== 0 && event.pointerType === 'mouse') return;
            if (this.dividerDragging) return;
            event.stopPropagation();
            this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
            try {
                target.setPointerCapture(event.pointerId);
            } catch {
                // Ignore unsupported capture targets.
            }

            if (this.pointers.size === 2) {
                this.panState = null;
                const [a, b] = [...this.pointers.values()];
                this.pinchStartDistance = Math.hypot(a.x - b.x, a.y - b.y);
                this.pinchStartScale = this.scale;
                target.removeClass('is-grabbing');
                return;
            }

            if (this.scale <= 1.001) return;
            this.panState = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                startTx: this.tx,
                startTy: this.ty,
            };
            target.addClass('is-grabbing');
        });

        target.addEventListener('pointermove', (event: PointerEvent) => {
            const tracked = this.pointers.get(event.pointerId);
            if (tracked) {
                tracked.x = event.clientX;
                tracked.y = event.clientY;
            }
            if (this.pointers.size === 2 && this.pinchStartDistance > 0) {
                event.stopPropagation();
                const [a, b] = [...this.pointers.values()];
                const dist = Math.hypot(a.x - b.x, a.y - b.y);
                const midX = (a.x + b.x) / 2;
                const midY = (a.y + b.y) / 2;
                this.zoomAround(target, this.pinchStartScale * (dist / this.pinchStartDistance), midX, midY);
                return;
            }
            if (!this.panState || event.pointerId !== this.panState.pointerId) return;
            event.stopPropagation();
            this.tx = this.panState.startTx + (event.clientX - this.panState.startX);
            this.ty = this.panState.startTy + (event.clientY - this.panState.startY);
            this.clampPan(target);
            this.applyTransform();
        });

        const endPan = (event: PointerEvent) => {
            this.pointers.delete(event.pointerId);
            if (this.pointers.size < 2) {
                this.pinchStartDistance = 0;
            }
            if (this.pointers.size === 1 && this.scale > 1.001) {
                const [[remId, rem]] = [...this.pointers.entries()];
                this.panState = {
                    pointerId: remId,
                    startX: rem.x,
                    startY: rem.y,
                    startTx: this.tx,
                    startTy: this.ty,
                };
                target.addClass('is-grabbing');
            } else if (this.panState && event.pointerId === this.panState.pointerId) {
                this.panState = null;
                target.removeClass('is-grabbing');
            }
            if (this.pointers.size === 0) {
                this.panState = null;
                target.removeClass('is-grabbing');
            }
            event.stopPropagation();
            try {
                if (target.hasPointerCapture(event.pointerId)) {
                    target.releasePointerCapture(event.pointerId);
                }
            } catch {
                // Ignore capture release errors.
            }
        };
        target.addEventListener('pointerup', endPan);
        target.addEventListener('pointercancel', endPan);

        target.addEventListener('dblclick', (event: MouseEvent) => {
            event.preventDefault();
            event.stopPropagation();
            if (this.scale > 1.05) {
                this.resetView();
            } else {
                this.zoomAround(target, 2, event.clientX, event.clientY);
            }
        });
    }

    private attachDividerInteractions(divider: HTMLElement, curtain: HTMLElement): void {
        const updateFromClientX = (clientX: number) => {
            const rect = curtain.getBoundingClientRect();
            if (rect.width <= 0) return;
            const pct = ((clientX - rect.left) / rect.width) * 100;
            this.splitPct = Math.max(2, Math.min(98, pct));
            this.applySplitPct();
        };

        divider.addEventListener('pointerdown', (event: PointerEvent) => {
            event.preventDefault();
            event.stopPropagation();
            this.dividerDragging = true;
            this.dividerPointerId = event.pointerId;
            divider.addClass('is-dragging');
            try {
                divider.setPointerCapture(event.pointerId);
            } catch {
                // Ignore unsupported capture targets.
            }
            updateFromClientX(event.clientX);
        });

        divider.addEventListener('pointermove', (event: PointerEvent) => {
            if (!this.dividerDragging || event.pointerId !== this.dividerPointerId) return;
            event.stopPropagation();
            updateFromClientX(event.clientX);
        });

        const endDrag = (event: PointerEvent) => {
            if (!this.dividerDragging || event.pointerId !== this.dividerPointerId) return;
            event.stopPropagation();
            this.dividerDragging = false;
            this.dividerPointerId = null;
            divider.removeClass('is-dragging');
            try {
                if (divider.hasPointerCapture(event.pointerId)) {
                    divider.releasePointerCapture(event.pointerId);
                }
            } catch {
                // Ignore capture release errors.
            }
        };
        divider.addEventListener('pointerup', endDrag);
        divider.addEventListener('pointercancel', endDrag);
    }

    private zoomAround(referenceEl: HTMLElement, nextRawScale: number, clientX: number, clientY: number): void {
        const prevScale = this.scale;
        const nextScale = Math.max(MIN_COMPARE_SCALE, Math.min(MAX_COMPARE_SCALE, nextRawScale));
        this.scale = nextScale;

        if (nextScale <= 1.001) {
            this.tx = 0;
            this.ty = 0;
        } else if (prevScale > 0) {
            const rect = referenceEl.getBoundingClientRect();
            const mx = clientX - (rect.left + rect.width / 2);
            const my = clientY - (rect.top + rect.height / 2);
            const ratio = nextScale / prevScale;
            this.tx = mx - (mx - this.tx) * ratio;
            this.ty = my - (my - this.ty) * ratio;
            this.clampPan(referenceEl);
        }

        this.applyTransform();
    }

    private clampPan(referenceEl: HTMLElement): void {
        if (this.scale <= 1.001) {
            this.tx = 0;
            this.ty = 0;
            return;
        }
        const rect = referenceEl.getBoundingClientRect();
        const maxTx = Math.max(0, (rect.width * (this.scale - 1)) / 2);
        const maxTy = Math.max(0, (rect.height * (this.scale - 1)) / 2);
        this.tx = Math.max(-maxTx, Math.min(maxTx, this.tx));
        this.ty = Math.max(-maxTy, Math.min(maxTy, this.ty));
    }

    private resetView(): void {
        this.scale = 1;
        this.tx = 0;
        this.ty = 0;
        this.applyTransform();
    }

    private swapSides(): void {
        const tmpIdx = this.leftIndex;
        this.leftIndex = this.rightIndex;
        this.rightIndex = tmpIdx;

        const tmpUrl = this.leftUrl;
        this.leftUrl = this.rightUrl;
        this.rightUrl = tmpUrl;

        this.leftToken++;
        this.rightToken++;
        const tmpLoading = this.leftLoading;
        this.leftLoading = this.rightLoading;
        this.rightLoading = tmpLoading;

        this.applyImageUrl('left', this.leftUrl);
        this.applyImageUrl('right', this.rightUrl);
        this.syncLoaders();
        this.syncSelectsAndTags();

        if (!this.leftUrl) {
            void this.loadSide('left', this.leftIndex);
        }
        if (!this.rightUrl) {
            void this.loadSide('right', this.rightIndex);
        }
    }

    private applyMode(): void {
        const isCurtain = this.mode === 'curtain';
        if (this.sideBySideEl) {
            this.sideBySideEl.toggleClass('is-hidden', isCurtain);
        }
        if (this.curtainEl) {
            this.curtainEl.toggleClass('is-hidden', !isCurtain);
        }
        if (this.sideModeBtn) {
            this.sideModeBtn.toggleClass('is-active', !isCurtain);
            this.sideModeBtn.setAttribute('aria-pressed', String(!isCurtain));
        }
        if (this.curtainModeBtn) {
            this.curtainModeBtn.toggleClass('is-active', isCurtain);
            this.curtainModeBtn.setAttribute('aria-pressed', String(isCurtain));
        }
        this.applyTransform();
    }

    private applyTransform(): void {
        if (!this.stageEl) return;
        const transform = `translate(${this.tx.toFixed(2)}px, ${this.ty.toFixed(2)}px) scale(${this.scale.toFixed(4)})`;
        this.stageEl.setCssProps({ '--heic-cmp-transform': transform });
        this.stageEl.toggleClass('is-zoomed', this.scale > 1.001);
        if (this.resetBtn) {
            this.resetBtn.setText(`${Math.round(this.scale * 100)}%`);
        }
    }

    private applySplitPct(): void {
        if (!this.curtainEl) return;
        this.curtainEl.setCssProps({ '--heic-split-pct': `${this.splitPct.toFixed(2)}%` });
    }

    private syncSelectsAndTags(): void {
        if (this.leftSelect) {
            this.leftSelect.value = String(this.leftIndex);
        }
        if (this.rightSelect) {
            this.rightSelect.value = String(this.rightIndex);
        }
        const leftName = this.items[this.leftIndex]?.name ?? '';
        const rightName = this.items[this.rightIndex]?.name ?? '';
        if (this.leftTagCurtain) {
            this.leftTagCurtain.setText(leftName);
        }
        if (this.rightTagCurtain) {
            this.rightTagCurtain.setText(rightName);
        }
    }

    private applyImageUrl(side: 'left' | 'right', url: string | null): void {
        const imgs = side === 'left'
            ? [this.leftImgSbs, this.leftImgCurtain]
            : [this.rightImgSbs, this.rightImgCurtain];
        for (const img of imgs) {
            if (!img) continue;
            if (url) {
                img.src = url;
                img.removeClass('is-empty');
            } else {
                img.removeAttribute('src');
                img.addClass('is-empty');
            }
        }
    }

    private updateLoader(loader: HTMLElement | null, loading: boolean, failed: boolean): void {
        if (!loader) return;
        loader.toggleClass('is-visible', loading || failed);
        loader.toggleClass('is-error', !loading && failed);
        const text = loader.querySelector<HTMLElement>('.heic-compare-loader-text');
        if (text) {
            const label = !loading && failed ? this.labels.failed : this.labels.loading;
            if (text.textContent !== label) text.textContent = label;
        }
    }

    private syncLoaders(): void {
        const leftFailed = !this.leftLoading && this.leftUrl === null;
        const rightFailed = !this.rightLoading && this.rightUrl === null;
        this.updateLoader(this.leftLoaderSbs, this.leftLoading, leftFailed);
        this.updateLoader(this.rightLoaderSbs, this.rightLoading, rightFailed);
        const curtainLoading = this.leftLoading || this.rightLoading;
        const curtainFailed = !curtainLoading && (leftFailed || rightFailed);
        this.updateLoader(this.curtainLoader, curtainLoading, curtainFailed);
    }

    private currentToken(side: 'left' | 'right'): number {
        return side === 'left' ? this.leftToken : this.rightToken;
    }

    private finishSideLoad(side: 'left' | 'right', token: number, url: string | null): void {
        if (token !== this.currentToken(side)) return;
        if (side === 'left') {
            this.leftLoading = false;
            this.leftUrl = url;
        } else {
            this.rightLoading = false;
            this.rightUrl = url;
        }
        this.applyImageUrl(side, url);
        this.syncLoaders();
    }

    private async loadSide(side: 'left' | 'right', index: number): Promise<void> {
        const item = this.items[index];
        if (!item) return;

        const token = side === 'left' ? ++this.leftToken : ++this.rightToken;
        if (side === 'left') {
            this.leftPendingCleanup?.();
            this.leftPendingCleanup = null;
            this.leftLoading = true;
            this.leftUrl = null;
        } else {
            this.rightPendingCleanup?.();
            this.rightPendingCleanup = null;
            this.rightLoading = true;
            this.rightUrl = null;
        }
        this.applyImageUrl(side, null);
        this.syncLoaders();

        let resolved: string | null = null;
        try {
            resolved = await item.resolveUrl();
        } catch {
            resolved = null;
        }

        if (!this.isOpen()) return;
        if (token !== this.currentToken(side)) return;

        if (!resolved) {
            this.finishSideLoad(side, token, null);
            return;
        }

        const imgs = (side === 'left'
            ? [this.leftImgSbs, this.leftImgCurtain]
            : [this.rightImgSbs, this.rightImgCurtain]
        ).filter((el): el is HTMLImageElement => el !== null);
        const loaded = await this.watchSideImages(side, token, imgs, () => this.applyImageUrl(side, resolved));
        if (!this.isOpen()) return;
        if (token !== this.currentToken(side)) return;
        this.finishSideLoad(side, token, loaded ? resolved : null);
    }

    /** Waits for the real <img> elements to decode, tied to the current side token. */
    private watchSideImages(
        side: 'left' | 'right',
        token: number,
        imgs: HTMLImageElement[],
        apply: () => void
    ): Promise<boolean> {
        return new Promise(resolve => {
            if (imgs.length === 0) {
                apply();
                resolve(true);
                return;
            }
            const loaded = new Set<HTMLImageElement>();
            let settled = false;
            const cleanup = () => {
                for (const img of imgs) {
                    img.removeEventListener('load', onLoad);
                    img.removeEventListener('error', onError);
                }
                if (side === 'left') this.leftPendingCleanup = null;
                else this.rightPendingCleanup = null;
            };
            const done = (ok: boolean) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(token === this.currentToken(side) ? ok : false);
            };
            const cancel = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(false);
            };
            // Each <img> counts once: a cached image can be both complete and fire load.
            const markLoaded = (img: HTMLImageElement) => {
                if (settled || loaded.has(img)) return;
                loaded.add(img);
                if (loaded.size >= imgs.length) done(true);
            };
            const onLoad = (event: Event) => {
                markLoaded(event.currentTarget as HTMLImageElement);
            };
            const onError = () => done(false);
            for (const img of imgs) {
                img.addEventListener('load', onLoad);
                img.addEventListener('error', onError);
            }
            if (side === 'left') this.leftPendingCleanup = cancel;
            else this.rightPendingCleanup = cancel;
            apply();
            // Cached images can already be complete without firing load after src assignment.
            for (const img of imgs) {
                if (settled) break;
                if (img.complete) {
                    if (img.naturalWidth > 0) markLoaded(img);
                    else done(false);
                }
            }
        });
    }
}
