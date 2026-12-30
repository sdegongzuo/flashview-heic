import { setIcon } from 'obsidian';

export interface ShortcutGroup {
    title: string;
    items: Array<{ keys: string[]; desc: string }>;
}

export interface ShortcutsOverlayMessages {
    title: string;
    close: string;
    groups: ShortcutGroup[];
}

export class ShortcutsOverlay {
    private backdropEl: HTMLElement | null = null;

    constructor(
        private container: HTMLElement,
        private getMessages: () => ShortcutsOverlayMessages
    ) {}

    isOpen(): boolean {
        return this.backdropEl !== null;
    }

    toggle(): void {
        if (this.isOpen()) {
            this.close();
        } else {
            this.open();
        }
    }

    open(): void {
        if (this.isOpen()) return;
        const data = this.getMessages();

        const backdrop = this.container.createDiv({ cls: 'heic-shortcuts-backdrop' });
        backdrop.addEventListener('pointerdown', event => event.stopPropagation());
        backdrop.addEventListener('click', event => {
            event.stopPropagation();
            if (event.target === backdrop) {
                this.close();
            }
        });

        const card = backdrop.createDiv({
            cls: 'heic-shortcuts-card',
            attr: { role: 'dialog', 'aria-modal': 'true', 'aria-label': data.title }
        });
        card.addEventListener('click', event => event.stopPropagation());

        const header = card.createDiv({ cls: 'heic-shortcuts-header' });
        header.createSpan({ cls: 'heic-shortcuts-title', text: data.title });

        const closeBtn = header.createEl('button', {
            cls: 'heic-shortcuts-close',
            attr: { type: 'button', title: data.close, 'aria-label': data.close }
        });
        setIcon(closeBtn, 'x');
        closeBtn.addEventListener('click', event => {
            event.stopPropagation();
            this.close();
        });

        const body = card.createDiv({ cls: 'heic-shortcuts-body' });
        for (const group of data.groups) {
            const section = body.createDiv({ cls: 'heic-shortcuts-group' });
            section.createDiv({ cls: 'heic-shortcuts-group-title', text: group.title });

            const list = section.createDiv({ cls: 'heic-shortcuts-list' });
            for (const entry of group.items) {
                const row = list.createDiv({ cls: 'heic-shortcuts-row' });
                const keysWrap = row.createDiv({ cls: 'heic-shortcuts-keys' });
                for (let i = 0; i < entry.keys.length; i++) {
                    if (i > 0) {
                        keysWrap.createSpan({ cls: 'heic-shortcuts-sep', text: '/' });
                    }
                    keysWrap.createEl('kbd', { cls: 'heic-kbd', text: entry.keys[i] });
                }
                row.createSpan({ cls: 'heic-shortcuts-desc', text: entry.desc });
            }
        }

        this.backdropEl = backdrop;
    }

    handleKeyDown(event: KeyboardEvent): void {
        if (!this.isOpen()) return;
        if (event.key === 'Escape' || event.key === '?') {
            event.preventDefault();
            event.stopPropagation();
            this.close();
        }
    }

    close(): void {
        this.backdropEl?.remove();
        this.backdropEl = null;
    }
}
