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
