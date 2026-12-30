export class TFile {
    path = '';
    name = '';
    basename = '';
    extension = '';
    stat = { ctime: 0, mtime: 0, size: 0 };
}

export function requireApiVersion(): boolean {
    return true;
}

/** Captures notice text so tests can assert on user-facing messages. */
export class Notice {
    static messages: string[] = [];
    message: string;

    constructor(message: string, _timeout?: number) {
        this.message = String(message);
        Notice.messages.push(this.message);
    }

    setMessage(message: string): void {
        this.message = String(message);
        Notice.messages.push(this.message);
    }

    hide(): void {}
}

export class Modal {
    constructor(public app?: unknown) {}
    open(): void {}
    close(): void {}
}

export class Setting {
    constructor(_containerEl?: unknown) {}
}

export class PluginSettingTab {
    containerEl = { empty() {} };
    constructor(public app?: unknown, public plugin?: unknown) {}
}

export class ItemView {
    constructor(_leaf?: unknown) {}
}

export class WorkspaceLeaf {}

export function setIcon(): void {}

export const Platform = {
    isMobileApp: false,
    isDesktopApp: true
};

export const moment = {
    locale: () => 'en'
};

export async function requestUrl(): Promise<never> {
    throw new Error('requestUrl is not mocked');
}
