import { moment } from 'obsidian';

const EN = {
    decodingHeic: 'Decoding HEIC…',
    decodingFile: (name: string) => `Decoding ${name}…`,
    unableToLoadImage: 'Unable to load image',
    decodeFailed: (name: string) => `Decode failed: ${name}`,
    alreadyFirstImage: 'Already at the first image',
    alreadyLastImage: 'Already at the last image',
    invertOn: 'Color invert enabled',
    invertOff: 'Color invert disabled',
    bgDefault: 'Default background',
    bgBlack: 'Black background',
    bgWhite: 'White background',
    hideChromeShortcut: 'Hide toolbar (H)',
    showChromeShortcut: 'Show toolbar (H)',
    chromeHiddenToast: 'Toolbar hidden (press H to show)',
    chromeShownToast: 'Toolbar visible',
    resetTransform: 'Reset zoom and rotation',
    resetTransformShortcut: 'Click to reset zoom and rotation (0)',
    rotate90: 'Rotate 90° (R)',
    copyImage: 'Copy image (Ctrl+C)',
    revealInFolder: 'Reveal in folder',
    openInDefaultApp: 'Open in default app',
    toggleFilmstrip: 'Show/hide thumbnail strip (T)',
    invertShortcut: 'Invert colors (I)',
    cycleBackgroundShortcut: 'Switch background (B)',
    zoomOutShortcut: 'Zoom out (-)',
    zoomInShortcut: 'Zoom in (+)',
    closeShortcut: 'Close (Esc)',
    prevImageShortcut: 'Previous image (←)',
    nextImageShortcut: 'Next image (→)',
    imageNotLoadedYet: 'Image has not finished loading',
    copyFailed: 'Failed to copy image',
    copiedToClipboard: 'Image copied to clipboard',
    copyNotSupported: 'Image clipboard copy is not supported in this environment',

    // Settings
    settingEnableAllImagesName: 'Enable lightbox for all images',
    settingEnableAllImagesDesc: 'Open JPG, PNG, WebP, GIF, SVG, and other standard images in the fullscreen viewer with previous/next gallery navigation.',
    settingLoopNavName: 'Loop gallery navigation',
    settingLoopNavDesc: 'Wrap around from the last image back to the first when navigating previous/next.',
    settingShowFilmstripName: 'Show thumbnail strip by default',
    settingShowFilmstripDesc: 'Display a clickable thumbnail strip at the bottom of the lightbox when a note has multiple images (toggleable with T).',
    settingTopBarLayoutName: 'Lightbox toolbar layout',
    settingTopBarLayoutDesc: 'Place the filename and toolbar buttons in separate top-left and top-right pills, or combine them into a single centered pill.',
    settingTopBarSplit: 'Split left and right (default)',
    settingTopBarCenter: 'Centered single pill',
    settingInvertColorsName: 'Invert image colors',
    settingInvertColorsDesc: 'Invert all HEIC images. Useful for reading scanned documents in dark themes.',
    settingBgModeName: 'Background behind transparency',
    settingBgModeDesc: 'Choose how transparent regions of HEIC images are filled.',
    settingBgTransparent: 'Transparent (default)',
    settingBgBlack: 'Black',
    settingBgWhite: 'White',
    settingBgCustom: 'Custom color',
    settingCustomBgName: 'Custom background color',
} as const;

type MessageTable = {
    [K in keyof typeof EN]: (typeof EN)[K] extends (...args: infer A) => string
        ? (...args: A) => string
        : string;
};

const ZH: MessageTable = {
    decodingHeic: '正在解码 HEIC…',
    decodingFile: (name: string) => `正在解码 ${name}…`,
    unableToLoadImage: '无法加载该图片',
    decodeFailed: (name: string) => `解码失败：${name}`,
    alreadyFirstImage: '已经是第一张',
    alreadyLastImage: '已经是最后一张',
    invertOn: '反色已开启',
    invertOff: '反色已关闭',
    bgDefault: '默认背景',
    bgBlack: '黑色背景',
    bgWhite: '白色背景',
    hideChromeShortcut: '隐藏工具栏 (H)',
    showChromeShortcut: '显示工具栏 (H)',
    chromeHiddenToast: '工具栏已隐藏（按 H 显示）',
    chromeShownToast: '工具栏已显示',
    resetTransform: '复位缩放与旋转',
    resetTransformShortcut: '点击复位缩放与旋转 (0)',
    rotate90: '旋转 90° (R)',
    copyImage: '复制图片 (Ctrl+C)',
    revealInFolder: '在文件夹中定位',
    openInDefaultApp: '用默认应用打开',
    toggleFilmstrip: '显示/隐藏缩略图条 (T)',
    invertShortcut: '反色 (I)',
    cycleBackgroundShortcut: '切换背景 (B)',
    zoomOutShortcut: '缩小 (-)',
    zoomInShortcut: '放大 (+)',
    closeShortcut: '关闭 (Esc)',
    prevImageShortcut: '上一张 (←)',
    nextImageShortcut: '下一张 (→)',
    imageNotLoadedYet: '图片尚未加载完成',
    copyFailed: '复制图片失败',
    copiedToClipboard: '已复制图片到剪贴板',
    copyNotSupported: '当前环境不支持复制图片',

    // Settings
    settingEnableAllImagesName: '为所有图片启用灯箱',
    settingEnableAllImagesDesc: '点击 JPG、PNG、WebP、GIF、SVG 等常见图片时同样打开全屏灯箱，并支持画廊上下张切换。',
    settingLoopNavName: '画廊循环翻页',
    settingLoopNavDesc: '在最后一张继续向后翻页时自动回到第一张，反之亦然。',
    settingShowFilmstripName: '默认显示底部缩略图条',
    settingShowFilmstripDesc: '笔记包含多张图片时在灯箱底部显示可点击的缩略图胶片条（可按 T 切换）。',
    settingTopBarLayoutName: '灯箱顶栏布局',
    settingTopBarLayoutDesc: '将文件名与按钮分开放在左上/右上两端（避免被居中图片盖住），或合并为顶部居中单条。',
    settingTopBarSplit: '左右分开两端（默认）',
    settingTopBarCenter: '顶部居中合并',
    settingInvertColorsName: '反色显示 HEIC 图片',
    settingInvertColorsDesc: '反转所有 HEIC 图片颜色，适合在暗黑模式下阅读扫描文档。',
    settingBgModeName: '透明区域背景',
    settingBgModeDesc: '设置带透明通道的 HEIC 图片背后显示的底色。',
    settingBgTransparent: '透明（默认）',
    settingBgBlack: '黑色',
    settingBgWhite: '白色',
    settingBgCustom: '自定义颜色',
    settingCustomBgName: '自定义背景颜色',
};

function isChineseLocale(): boolean {
    try {
        const obsidianLocale = moment.locale();
        if (obsidianLocale) {
            return obsidianLocale.toLowerCase().startsWith('zh');
        }
    } catch {
        // Ignore and fall back to navigator language.
    }
    if (typeof navigator !== 'undefined' && navigator.language) {
        return navigator.language.toLowerCase().startsWith('zh');
    }
    return false;
}

export function getMessages(): MessageTable {
    return isChineseLocale() ? ZH : EN;
}
