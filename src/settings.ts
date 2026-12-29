import { App, Plugin, PluginSettingTab, Setting } from 'obsidian';
import { getMessages } from './i18n';

export type BackgroundMode = 'transparent' | 'black' | 'white' | 'custom';
export type TopBarLayout = 'split' | 'center';

export interface FlashViewSettings {
    invertColors: boolean;
    backgroundMode: BackgroundMode;
    customBackgroundColor: string;
    enableForAllImages: boolean;
    loopNavigation: boolean;
    showFilmstrip: boolean;
    topBarLayout: TopBarLayout;
}

export const DEFAULT_SETTINGS: FlashViewSettings = {
    invertColors: false,
    backgroundMode: 'transparent',
    customBackgroundColor: '#161616',
    enableForAllImages: true,
    loopNavigation: true,
    showFilmstrip: true,
    topBarLayout: 'split',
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

        new Setting(containerEl)
            .setName(msg.settingShowFilmstripName)
            .setDesc(msg.settingShowFilmstripDesc)
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.showFilmstrip)
                .onChange(async value => {
                    this.plugin.settings.showFilmstrip = value;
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
    }
}
