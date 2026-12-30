import { setIcon } from 'obsidian';

export type SlideshowInterval = 3000 | 5000 | 10000;

export interface SlideshowLabels {
    playing: string;
    paused: string;
    stop: string;
    secondsShort: (s: number) => string;
}

const SLIDESHOW_INTERVALS: readonly SlideshowInterval[] = [3000, 5000, 10000];

export class SlideshowController {
    private hudEl: HTMLElement;
    private progressEl: HTMLElement;
    private toggleBtn: HTMLButtonElement;
    private stopBtn: HTMLButtonElement;
    private chipBtns = new Map<SlideshowInterval, HTMLButtonElement>();

    private intervalMs: SlideshowInterval = 5000;
    private playing = false;
    private hudVisible = false;
    private disposed = false;
    private timer: number | null = null;

    constructor(
        root: HTMLElement,
        private onAdvance: () => boolean,
        private onStateChange: (playing: boolean) => void,
        private labels: SlideshowLabels
    ) {
        this.hudEl = root.createDiv({ cls: 'heic-slideshow-hud is-hidden' });
        this.hudEl.setCssProps({ '--heic-slide-duration': `${this.intervalMs}ms` });
        this.hudEl.addEventListener('pointerdown', this.stopEventPropagation);
        this.hudEl.addEventListener('click', this.stopEventPropagation);

        const trackEl = this.hudEl.createDiv({ cls: 'heic-slideshow-progress-track' });
        this.progressEl = trackEl.createDiv({ cls: 'heic-slideshow-progress' });

        const controlsEl = this.hudEl.createDiv({ cls: 'heic-slideshow-controls' });

        this.toggleBtn = controlsEl.createEl('button', {
            cls: 'heic-slideshow-btn',
            attr: { type: 'button', 'aria-label': labels.playing, title: labels.playing },
        });
        this.toggleBtn.addEventListener('click', this.onToggleBtnClick);

        const chipsEl = controlsEl.createDiv({ cls: 'heic-slideshow-chips' });
        for (const ms of SLIDESHOW_INTERVALS) {
            const chip = chipsEl.createEl('button', {
                cls: 'heic-slideshow-chip',
                text: labels.secondsShort(ms / 1000),
                attr: { type: 'button' },
            });
            chip.toggleClass('is-active', ms === this.intervalMs);
            chip.addEventListener('click', () => {
                this.setIntervalMs(ms);
            });
            this.chipBtns.set(ms, chip);
        }

        this.stopBtn = controlsEl.createEl('button', {
            cls: 'heic-slideshow-btn heic-slideshow-stop',
            attr: { type: 'button', 'aria-label': labels.stop, title: labels.stop },
        });
        setIcon(this.stopBtn, 'x');
        this.stopBtn.addEventListener('click', this.onStopBtnClick);

        this.syncControls();
    }

    private stopEventPropagation = (event: Event) => {
        event.stopPropagation();
    };

    private onToggleBtnClick = () => {
        if (this.playing) {
            this.pause();
        } else {
            this.start();
        }
    };

    private onStopBtnClick = () => {
        this.stop();
    };

    private clearTimer() {
        if (this.timer !== null) {
            window.clearTimeout(this.timer);
            this.timer = null;
        }
    }

    private restartProgress() {
        this.hudEl.setCssProps({ '--heic-slide-duration': `${this.intervalMs}ms` });
        this.progressEl.removeClass('is-running');
        // Force style reflow so the CSS animation restarts cleanly from 0%.
        void this.progressEl.offsetWidth;
        if (this.playing) {
            this.progressEl.addClass('is-running');
        }
    }

    private scheduleTick() {
        this.clearTimer();
        if (!this.playing || this.disposed) return;
        this.restartProgress();
        this.timer = window.setTimeout(() => {
            this.timer = null;
            if (!this.playing || this.disposed) return;
            const advanced = this.onAdvance();
            if (!advanced) {
                this.stop();
                return;
            }
            this.scheduleTick();
        }, this.intervalMs);
    }

    private syncControls() {
        const label = this.playing ? this.labels.playing : this.labels.paused;
        this.toggleBtn.setAttribute('aria-label', label);
        this.toggleBtn.setAttribute('title', label);
        setIcon(this.toggleBtn, this.playing ? 'pause' : 'play');

        for (const [ms, chip] of this.chipBtns.entries()) {
            chip.toggleClass('is-active', ms === this.intervalMs);
        }

        this.hudEl.toggleClass('is-hidden', !this.hudVisible);
        this.hudEl.toggleClass('is-playing', this.playing);
    }

    start(): void {
        if (this.disposed) return;
        const wasPlaying = this.playing;
        this.hudVisible = true;
        this.playing = true;
        this.syncControls();
        this.scheduleTick();
        if (!wasPlaying) {
            this.onStateChange(true);
        }
    }

    private pause(): void {
        if (this.disposed || !this.playing) return;
        this.clearTimer();
        this.playing = false;
        this.progressEl.removeClass('is-running');
        this.syncControls();
        this.onStateChange(false);
    }

    stop(): void {
        if (this.disposed) return;
        const wasPlaying = this.playing;
        this.clearTimer();
        this.playing = false;
        this.hudVisible = false;
        this.progressEl.removeClass('is-running');
        this.syncControls();
        if (wasPlaying) {
            this.onStateChange(false);
        }
    }

    /** True while playing or while the paused HUD is still visible. */
    isActive(): boolean {
        return this.playing || this.hudVisible;
    }

    toggle(): void {
        if (this.playing) {
            // Pause keeps the HUD visible so the user can resume; only stop() hides it.
            this.pause();
        } else {
            this.start();
        }
    }

    setIntervalMs(ms: SlideshowInterval): void {
        this.intervalMs = ms;
        this.hudEl.setCssProps({ '--heic-slide-duration': `${ms}ms` });
        this.syncControls();
        if (this.playing) {
            this.scheduleTick();
        }
    }

    getIntervalMs(): SlideshowInterval {
        return this.intervalMs;
    }

    isPlaying(): boolean {
        return this.playing;
    }

    notifyUserInteraction(): void {
        if (this.playing && !this.disposed) {
            this.scheduleTick();
        }
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.clearTimer();
        this.hudEl.removeEventListener('pointerdown', this.stopEventPropagation);
        this.hudEl.removeEventListener('click', this.stopEventPropagation);
        this.toggleBtn.removeEventListener('click', this.onToggleBtnClick);
        this.stopBtn.removeEventListener('click', this.onStopBtnClick);
        this.hudEl.remove();
    }
}
