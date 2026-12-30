import { App, Plugin, PluginSettingTab, Setting } from 'obsidian';
import { getMessages } from './i18n';

export type BackgroundMode = 'transparent' | 'black' | 'white' | 'custom';
export type TopBarLayout = 'split' | 'center';
export type ToolbarStyle = 'compact' | 'expanded';
export type FilmstripPosition = 'bottom' | 'left' | 'right';
export type DoubleClickZoomMode = '2x' | '1to1';
export type PasteConvertFormat = 'none' | 'webp' | 'jpeg';

export interface FlashViewSettings {
    invertColors: boolean;
    backgroundMode: BackgroundMode;
    customBackgroundColor: string;
    enableForAllImages: boolean;
    loopNavigation: boolean;
    showFilmstrip: boolean;
    filmstripPosition: FilmstripPosition;
    filmstripSize: number;
    topBarLayout: TopBarLayout;
    toolbarStyle: ToolbarStyle;
    doubleClickZoomMode: DoubleClickZoomMode;
    autoInvertWhiteInDark: boolean;
    pasteImageRename: boolean;
    pasteNameTemplate: string;
    pasteConvertFormat: PasteConvertFormat;
    pasteConvertQuality: number;
    pasteMaxLongEdge: number;
    exportWatermarkEnabled: boolean;
    exportWatermarkText: string;
}

export const DEFAULT_SETTINGS: FlashViewSettings = {
    invertColors: false,
    backgroundMode: 'transparent',
    customBackgroundColor: '#161616',
    enableForAllImages: true,
    loopNavigation: true,
    showFilmstrip: true,
    filmstripPosition: 'bottom',
    filmstripSize: 48,
    topBarLayout: 'split',
    toolbarStyle: 'compact',
    doubleClickZoomMode: '2x',
    autoInvertWhiteInDark: false,
    pasteImageRename: false,
    pasteNameTemplate: '{note}-{date}-{n}',
    pasteConvertFormat: 'none',
    pasteConvertQuality: 90,
    pasteMaxLongEdge: 0,
    exportWatermarkEnabled: false,
    exportWatermarkText: '',
};

export interface SettingsHostPlugin extends Plugin {
    settings: FlashViewSettings;
    saveSettings(): Promise<void>;
}

export class FlashViewSettingTab extends PluginSettingTab {
    constructor(app: App, private plugin: SettingsHostPlugin) {
        super(app, plugin);
    }

    display(): void {
        const { containerEl } = this;
        const msg = getMessages();
        containerEl.empty();

        new Setting(containerEl).setName(msg.settingViewerHeading).setHeading();

        new Setting(containerEl)
            .setName(msg.settingEnableAllImagesName)
            .setDesc(msg.settingEnableAllImagesDesc)
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.enableForAllImages)
                .onChange(async value => {
                    this.plugin.settings.enableForAllImages = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName(msg.settingLoopNavName)
            .setDesc(msg.settingLoopNavDesc)
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.loopNavigation)
                .onChange(async value => {
                    this.plugin.settings.loopNavigation = value;
                    await this.plugin.saveSettings();
                }));

        const filmstripEnabled = this.plugin.settings.showFilmstrip;
        new Setting(containerEl)
            .setName(msg.settingShowFilmstripName)
            .setDesc(msg.settingShowFilmstripDesc)
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.showFilmstrip)
                .onChange(async value => {
                    this.plugin.settings.showFilmstrip = value;
                    await this.plugin.saveSettings();
                    this.display();
                }));

        const filmstripPosSetting = new Setting(containerEl)
            .setName(msg.settingFilmstripPosName)
            .setDesc(msg.settingFilmstripPosDesc)
            .addDropdown(dropdown => dropdown
                .addOption('bottom', msg.settingFilmstripPosBottom)
                .addOption('left', msg.settingFilmstripPosLeft)
                .addOption('right', msg.settingFilmstripPosRight)
                .setValue(this.plugin.settings.filmstripPosition)
                .onChange(async value => {
                    this.plugin.settings.filmstripPosition = value as FilmstripPosition;
                    await this.plugin.saveSettings();
                }));
        filmstripPosSetting.setDisabled(!filmstripEnabled);

        const thumbSizeSetting = new Setting(containerEl)
            .setName(msg.settingFilmstripSizeName)
            .setDesc(msg.settingFilmstripSizeDesc(this.plugin.settings.filmstripSize))
            .setDisabled(!filmstripEnabled);
        thumbSizeSetting.addSlider(slider => slider
            .setLimits(36, 192, 4)
            .setValue(this.plugin.settings.filmstripSize)
            .setDynamicTooltip()
            .onChange(async value => {
                this.plugin.settings.filmstripSize = value;
                thumbSizeSetting.setDesc(msg.settingFilmstripSizeDesc(value));
                await this.plugin.saveSettings();
            }));

        new Setting(containerEl)
            .setName(msg.settingTopBarLayoutName)
            .setDesc(msg.settingTopBarLayoutDesc)
            .addDropdown(dropdown => dropdown
                .addOption('split', msg.settingTopBarSplit)
                .addOption('center', msg.settingTopBarCenter)
                .setValue(this.plugin.settings.topBarLayout)
                .onChange(async value => {
                    this.plugin.settings.topBarLayout = value as TopBarLayout;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName(msg.settingToolbarStyleName)
            .setDesc(msg.settingToolbarStyleDesc)
            .addDropdown(dropdown => dropdown
                .addOption('compact', msg.settingToolbarCompact)
                .addOption('expanded', msg.settingToolbarExpanded)
                .setValue(this.plugin.settings.toolbarStyle)
                .onChange(async value => {
                    this.plugin.settings.toolbarStyle = value as ToolbarStyle;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName(msg.settingDoubleClickZoomName)
            .setDesc(msg.settingDoubleClickZoomDesc)
            .addDropdown(dropdown => dropdown
                .addOption('2x', msg.settingDoubleClick2x)
                .addOption('1to1', msg.settingDoubleClick1to1)
                .setValue(this.plugin.settings.doubleClickZoomMode)
                .onChange(async value => {
                    this.plugin.settings.doubleClickZoomMode = value as DoubleClickZoomMode;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl).setName(msg.settingDisplayHeading).setHeading();

        new Setting(containerEl)
            .setName(msg.settingInvertColorsName)
            .setDesc(msg.settingInvertColorsDesc)
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.invertColors)
                .onChange(async value => {
                    this.plugin.settings.invertColors = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName(msg.settingBgModeName)
            .setDesc(msg.settingBgModeDesc)
            .addDropdown(dropdown => dropdown
                .addOption('transparent', msg.settingBgTransparent)
                .addOption('black', msg.settingBgBlack)
                .addOption('white', msg.settingBgWhite)
                .addOption('custom', msg.settingBgCustom)
                .setValue(this.plugin.settings.backgroundMode)
                .onChange(async value => {
                    this.plugin.settings.backgroundMode = value as BackgroundMode;
                    await this.plugin.saveSettings();
                    this.display();
                }));

        if (this.plugin.settings.backgroundMode === 'custom') {
            new Setting(containerEl)
                .setName(msg.settingCustomBgName)
                .addColorPicker(picker => picker
                    .setValue(this.plugin.settings.customBackgroundColor)
                    .onChange(async value => {
                        this.plugin.settings.customBackgroundColor = value;
                        await this.plugin.saveSettings();
                    }));
        }

        new Setting(containerEl)
            .setName(msg.settingAutoInvertName)
            .setDesc(msg.settingAutoInvertDesc)
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.autoInvertWhiteInDark)
                .onChange(async value => {
                    this.plugin.settings.autoInvertWhiteInDark = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl).setName(msg.settingPasteHeading).setHeading();

        const pasteRenameEnabled = this.plugin.settings.pasteImageRename;
        new Setting(containerEl)
            .setName(msg.settingPasteRenameName)
            .setDesc(msg.settingPasteRenameDesc)
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.pasteImageRename)
                .onChange(async value => {
                    this.plugin.settings.pasteImageRename = value;
                    await this.plugin.saveSettings();
                    this.display();
                }));

        const templateSetting = new Setting(containerEl)
            .setName(msg.settingPasteTemplateName)
            .setDesc(msg.settingPasteTemplateDesc)
            .addText(text => {
                text.setPlaceholder('{note}-{date}-{n}')
                    .setValue(this.plugin.settings.pasteNameTemplate)
                    .onChange(async value => {
                        this.plugin.settings.pasteNameTemplate = value.trim() || DEFAULT_SETTINGS.pasteNameTemplate;
                        await this.plugin.saveSettings();
                    });
                text.inputEl.addClass('flashview-text-input');
                text.inputEl.addEventListener('blur', () => {
                    const stored = this.plugin.settings.pasteNameTemplate;
                    if (text.inputEl.value !== stored) text.inputEl.value = stored;
                });
            });
        templateSetting.setDisabled(!pasteRenameEnabled);

        let syncPasteQualityState = () => {};
        new Setting(containerEl)
            .setName(msg.settingPasteConvertName)
            .setDesc(msg.settingPasteConvertDesc)
            .addDropdown(dropdown => dropdown
                .addOption('none', msg.pasteFormatNone)
                .addOption('webp', msg.pasteFormatWebp)
                .addOption('jpeg', msg.pasteFormatJpeg)
                .setValue(this.plugin.settings.pasteConvertFormat)
                .onChange(async value => {
                    this.plugin.settings.pasteConvertFormat = value as PasteConvertFormat;
                    await this.plugin.saveSettings();
                    syncPasteQualityState();
                }));

        const qualitySetting = new Setting(containerEl)
            .setName(msg.settingPasteQualityName)
            .setDesc(msg.settingPasteQualityDesc(this.plugin.settings.pasteConvertQuality));
        qualitySetting.addSlider(slider => slider
            .setLimits(40, 100, 1)
            .setValue(this.plugin.settings.pasteConvertQuality)
            .setDynamicTooltip()
            .onChange(async value => {
                this.plugin.settings.pasteConvertQuality = value;
                qualitySetting.setDesc(msg.settingPasteQualityDesc(value));
                await this.plugin.saveSettings();
            }));
        syncPasteQualityState = () => {
            qualitySetting.setDisabled(!(this.plugin.settings.pasteConvertFormat !== 'none' || this.plugin.settings.pasteMaxLongEdge > 0));
        };
        syncPasteQualityState();

        new Setting(containerEl)
            .setName(msg.settingPasteMaxEdgeName)
            .setDesc(msg.settingPasteMaxEdgeDesc)
            .addText(text => {
                text.inputEl.type = 'number';
                text.inputEl.min = '0';
                text.inputEl.max = '12000';
                text.setPlaceholder('0')
                    .setValue(String(this.plugin.settings.pasteMaxLongEdge || 0))
                    .onChange(async value => {
                        const parsed = Math.round(Number(value));
                        this.plugin.settings.pasteMaxLongEdge = Number.isFinite(parsed) && parsed > 0 ? Math.min(12000, parsed) : 0;
                        await this.plugin.saveSettings();
                        syncPasteQualityState();
                    });
                text.inputEl.addClass('flashview-text-input');
                text.inputEl.addEventListener('blur', () => {
                    const stored = String(this.plugin.settings.pasteMaxLongEdge || 0);
                    if (text.inputEl.value !== stored) text.inputEl.value = stored;
                });
            });

        new Setting(containerEl).setName(msg.settingExportHeading).setHeading();

        const watermarkEnabled = this.plugin.settings.exportWatermarkEnabled;
        new Setting(containerEl)
            .setName(msg.settingWatermarkName)
            .setDesc(msg.settingWatermarkDesc)
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.exportWatermarkEnabled)
                .onChange(async value => {
                    this.plugin.settings.exportWatermarkEnabled = value;
                    await this.plugin.saveSettings();
                    this.display();
                }));

        const watermarkTextSetting = new Setting(containerEl)
            .setName(msg.settingWatermarkTextName)
            .setDesc(msg.settingWatermarkTextDesc)
            .addText(text => {
                text.setPlaceholder('© …')
                    .setValue(this.plugin.settings.exportWatermarkText)
                    .onChange(async value => {
                        this.plugin.settings.exportWatermarkText = value.slice(0, 120);
                        await this.plugin.saveSettings();
                    });
                text.inputEl.addClass('flashview-text-input');
                text.inputEl.maxLength = 120;
                text.inputEl.addEventListener('blur', () => {
                    const stored = this.plugin.settings.exportWatermarkText;
                    if (text.inputEl.value !== stored) text.inputEl.value = stored;
                });
            });
        watermarkTextSetting.setDisabled(!watermarkEnabled);
    }
}
