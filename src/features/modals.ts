import { App, Modal } from 'obsidian';
import { getMessages } from '../i18n';

interface ConfirmOptions {
    title: string;
    body: string;
    confirmText: string;
    danger?: boolean;
}

class ConfirmModal extends Modal {
    private settled = false;

    constructor(app: App, private options: ConfirmOptions, private resolve: (value: boolean) => void) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText(this.options.title);
        this.contentEl.createEl('p', { text: this.options.body });
        const row = this.contentEl.createDiv({ cls: 'flashview-modal-buttons' });
        const cancel = row.createEl('button', { text: getMessages().renameCancel });
        cancel.addEventListener('click', () => this.finish(false));
        const confirm = row.createEl('button', {
            text: this.options.confirmText,
            cls: this.options.danger ? 'mod-warning' : 'mod-cta'
        });
        confirm.addEventListener('click', () => this.finish(true));
    }

    onClose(): void {
        this.contentEl.empty();
        if (!this.settled) {
            this.settled = true;
            this.resolve(false);
        }
    }

    private finish(value: boolean): void {
        if (this.settled) return;
        this.settled = true;
        this.resolve(value);
        this.close();
    }
}

export function confirmDialog(app: App, options: ConfirmOptions): Promise<boolean> {
    return new Promise(resolve => {
        new ConfirmModal(app, options, resolve).open();
    });
}

interface TextPromptOptions {
    title: string;
    description?: string;
    initialValue: string;
    placeholder?: string;
    confirmText: string;
}

class TextPromptModal extends Modal {
    private settled = false;

    constructor(app: App, private options: TextPromptOptions, private resolve: (value: string | null) => void) {
        super(app);
    }

    onOpen(): void {
        this.titleEl.setText(this.options.title);
        if (this.options.description) {
            this.contentEl.createEl('p', { text: this.options.description });
        }
        const input = this.contentEl.createEl('input', {
            cls: 'flashview-text-input',
            attr: { type: 'text', placeholder: this.options.placeholder ?? '' }
        });
        input.value = this.options.initialValue;
        const row = this.contentEl.createDiv({ cls: 'flashview-modal-buttons' });
        const cancel = row.createEl('button', { text: getMessages().renameCancel });
        cancel.addEventListener('click', () => this.finish(null));
        const confirm = row.createEl('button', { text: this.options.confirmText, cls: 'mod-cta' });
        confirm.addEventListener('click', () => this.finish(input.value));
        input.addEventListener('keydown', event => {
            event.stopPropagation();
            if (event.key === 'Enter') {
                event.preventDefault();
                this.finish(input.value);
            } else if (event.key === 'Escape') {
                event.preventDefault();
                this.finish(null);
            }
        });
        window.setTimeout(() => {
            input.focus();
            input.select();
        }, 0);
    }

    onClose(): void {
        this.contentEl.empty();
        if (!this.settled) {
            this.settled = true;
            this.resolve(null);
        }
    }

    private finish(value: string | null): void {
        if (this.settled) return;
        this.settled = true;
        this.resolve(value);
        this.close();
    }
}

export function promptText(app: App, options: TextPromptOptions): Promise<string | null> {
    return new Promise(resolve => {
        new TextPromptModal(app, options, resolve).open();
    });
}
