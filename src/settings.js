/*
Media Downloader Unleashed!! - https://github.com/helloyanis/media-downloader-unleashed/

Copyright © 2026 🦊 helloyanis

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
// Check for the existence of the browser object and use chrome if not found
if (typeof browser === 'undefined') {
    var browser = chrome;
}

document.addEventListener('DOMContentLoaded', async () => {
    initializeSettings();

    const resetDialogPreferencesButton = document.querySelector('#reset-dialog-preferences-button');
    if (resetDialogPreferencesButton) {
        resetDialogPreferencesButton.addEventListener('click', async () => {
            const resetValues = {};
            for (const preferenceKey of dialogPreferenceKeys) {
                resetValues[preferenceKey] = '0';
            }
            // These two toggles use '1' as the "show" default.
            resetValues['show-youtube-alert'] = '1';
            resetValues['android-incognito-download-warning'] = '1';

            await browser.storage.local.set(resetValues);
            mdui.snackbar({
                message: browser.i18n.getMessage('dialogPreferencesResetMessage'),
                closeable: true,
            });
        });
    }

    // Settings search
    const settingsSearch = document.querySelector('#settings-search');
    if (settingsSearch) {
        const handleSettingsSearch = () => applySettingsFilter(settingsSearch.value);
        settingsSearch.addEventListener('input', handleSettingsSearch);
        settingsSearch.addEventListener('clear', handleSettingsSearch);
    }

    // Reset all settings
    const resetSettingsButton = document.querySelector('#reset-settings-button');
    if (resetSettingsButton) {
        resetSettingsButton.addEventListener('click', () => {
            mdui.confirm({
                headline: browser.i18n.getMessage('resetSettingsConfirmTitle'),
                description: browser.i18n.getMessage('resetSettingsConfirmDescription'),
                confirmText: browser.i18n.getMessage('resetSettingsButton'),
                cancelText: browser.i18n.getMessage('cancelButton'),
                onConfirm: async () => {
                    await resetAllSettings();
                }
            });
        });
    }

    // Share button functionality
    const shareButton = document.querySelector('#share-button');
    if (shareButton) {
        shareButton.addEventListener('click', async () => {
            if (!navigator.share) {
                console.error('Web Share API is not supported in this browser.');
                mdui.alert({
                    description: browser.i18n.getMessage('shareUnsupportedDescription'),
                    headline: browser.i18n.getMessage('shareUnsupportedTitle')
                });
                return;
            }
            const shareData = {
                title: browser.i18n.getMessage('shareTitle'),
                text: browser.i18n.getMessage('shareText'),
                url: 'https://addons.mozilla.org/addon/media-downloader-unleashed?utm_source=inapp-share'
            };

            try {
                await navigator.share(shareData);
                console.log('Share was successful.');
            } catch (error) {
                console.error('Sharing failed:', error);
            }
        });
    }
});

function applySettingsFilter(query) {
    const normalizedQuery = String(query || '').trim().toLowerCase();
    const collapse = document.querySelector('mdui-collapse');
    const collapseItems = Array.from(document.querySelectorAll('mdui-collapse-item'));
    let firstMatch = null;
    for (const item of collapseItems) {
        const matches = !normalizedQuery || item.textContent.toLowerCase().includes(normalizedQuery);
        item.classList.toggle('settings-collapse-hidden', !matches);
        if (matches && !firstMatch) firstMatch = item;
    }
    if (normalizedQuery && collapse && firstMatch) {
        collapse.value = firstMatch.getAttribute('value');
    }
}

async function resetAllSettings() {
    const defaultSettings = {
        'url-detection': '1',
        'mime-detection': '1',
        'hide-segments': '1',
        'download-method': 'fetch',
        'media-cache': '1',
        'media-cache-private': '0',
        'rename-downloads-v2': 'tab',
        'stream-download': 'offline',
        'stream-quality': 'ask',
        'mpd-fix': '1',
        'force-device-type': 'default',
        'open-preference': 'tab',
        'show-youtube-alert': '1',
        'android-incognito-download-warning': '1'
    };
    for (const preferenceKey of dialogPreferenceKeys) {
        defaultSettings[preferenceKey] = '0';
    }
    await browser.storage.local.set(defaultSettings);
    await browser.storage.local.remove([
        'interfaceColor',
        'ratings-at-attempt',
        'originPermissionDismissed',
        'last-stream-video-selection',
        'last-stream-audio-selection',
        'last-mpd-video-selection',
        'last-mpd-audio-selection'
    ]);
    window.location.reload();
}

async function initializeSettings() {
    let isInitialized = false;

    const dialogPreferenceDefaults = await browser.storage.local.get(dialogPreferenceKeys);
    const missingDialogPreferences = {};
    for (const preferenceKey of dialogPreferenceKeys) {
        if (dialogPreferenceDefaults[preferenceKey] === undefined) {
            missingDialogPreferences[preferenceKey] = '0';
        }
    }
    if (Object.keys(missingDialogPreferences).length > 0) {
        await browser.storage.local.set(missingDialogPreferences);
    }

    let urlDetection = await browser.storage.local.get('url-detection').then((result) => result['url-detection']) || '1';
    browser.storage.local.set({ 'url-detection': urlDetection });

    let mimeDetection = await browser.storage.local.get('mime-detection').then((result) => result['mime-detection']) || '1';
    browser.storage.local.set({ 'mime-detection': mimeDetection });

    // Select the current detectionMethod
    let detectionCheckbox = document.querySelector(`mdui-switch[name="url-detection"]`);
    if (detectionCheckbox && urlDetection === '1') {
        detectionCheckbox.setAttribute('checked', true);
    }
    detectionCheckbox = document.querySelector(`mdui-switch[name="mime-detection"]`);
    if (detectionCheckbox && mimeDetection === '1') {
        detectionCheckbox.setAttribute('checked', true);
    }

    let mpdFix = await browser.storage.local.get('mpd-fix').then((result) => result['mpd-fix']) || '1';
    browser.storage.local.set({ 'mpd-fix': mpdFix });

    // Select the current mpdFix
    let mpdCheckbox = document.querySelector(`mdui-switch[name="mpd-fix"]`);
    if (mpdCheckbox) {
        if (mpdFix === '1') {
            mpdCheckbox.setAttribute('checked', true);
        }
    }

    // Check for downloadMethod setting
    let downloadMethod = await browser.storage.local.get('download-method').then((result) => result['download-method']) || 'fetch';
    browser.storage.local.set({ 'download-method': downloadMethod });

    // Select the current downloadMethod
    let downloadRadioGroup = document.querySelector(`mdui-radio-group[name="download-method"]`);
    if (downloadRadioGroup) {
        downloadRadioGroup.value = downloadMethod;
    }

    // Check for streamDownload setting
    let streamDownload = await browser.storage.local.get('stream-download').then((result) => result['stream-download']) || 'offline';
    browser.storage.local.set({ 'stream-download': streamDownload });

    // Select the current downloadMethod
    let streamRadioGroup = document.querySelector(`mdui-radio-group[name="stream-download"]`);
    if (streamRadioGroup) {
        streamRadioGroup.value = streamDownload;
    }

    // Check for mediaCache setting
    let mediaCache = await browser.storage.local.get('media-cache').then((result) => result['media-cache']) || '1';
    browser.storage.local.set({ 'media-cache': mediaCache });

    // Media cache in private browsing (this is opt-in)
    let mediaCachePrivate = await browser.storage.local.get('media-cache-private').then((result) => result['media-cache-private']) || '0';
    browser.storage.local.set({ 'media-cache-private': mediaCachePrivate });

    // Select the current mediaCache
    let mediaCacheCheckbox = document.querySelector(`mdui-switch[name="media-cache"]`);
    if (mediaCacheCheckbox) {
        if ((mediaCache === '1' && !browser.extension.inIncognitoContext) || (mediaCachePrivate === '1' && browser.extension.inIncognitoContext)) {
            mediaCacheCheckbox.setAttribute('checked', true);
        }
        if(browser.extension.inIncognitoContext){
            mediaCacheCheckbox.name="media-cache-private"
        }
    }

    // Check for renameDownloads setting
    let renameDownloads = await browser.storage.local.get('rename-downloads-v2').then((result) => result['rename-downloads-v2']) || 'tab';
    browser.storage.local.set({ 'rename-downloads-v2': renameDownloads });

    // Select the current renameDownloads
    let renameDownloadsRadioGroup = document.querySelector(`mdui-radio-group[name="rename-downloads-v2"]`);
    if (renameDownloadsRadioGroup) {
        renameDownloadsRadioGroup.value = renameDownloads;
    }

    // Check for hideSegments setting
    let hideSegments = await browser.storage.local.get('hide-segments').then((result) => result['hide-segments']) || '1';
    browser.storage.local.set({ 'hide-segments': hideSegments });

    // Select the current hideSegments
    let hideSegmentsCheckbox = document.querySelector(`mdui-switch[name="hide-segments"]`);
    if (hideSegmentsCheckbox) {
        if (hideSegments === '1') {
            hideSegmentsCheckbox.setAttribute('checked', true);
        }
    }

    // Check for the opening preference
    let openPreference = await browser.storage.local.get('open-preference').then((result) => result['open-preference']) || 'tab';
    browser.storage.local.set({ 'open-preference': openPreference });

    // Select the current opening preference
    let openRadioGroup = document.querySelector(`mdui-radio-group[name="open-preference"]`);
    if (openRadioGroup) {
        openRadioGroup.value = openPreference;
    }

    // Check for the stream quality preference
    let streamQuality = await browser.storage.local.get('stream-quality').then((result) => result['stream-quality']) || 'ask';
    browser.storage.local.set({ 'stream-quality': streamQuality });
    // Select the current stream quality preference
    let qualityRadioGroup = document.querySelector(`mdui-radio-group[name="stream-quality"]`);
    if (qualityRadioGroup) {
        qualityRadioGroup.value = streamQuality;
    }

    // Add event listeners to the radio buttons
    document.querySelectorAll('mdui-radio-group').forEach(radio => {
        radio.addEventListener('change', async (event) => {
            const group = event.currentTarget;
            let setting = event.target.name;
            let value = event.target.value;
            if ((value === 'window' || value === 'floating' || value === 'browser') && isInitialized) {
                document.querySelector('.mobile-incompatible-warning').open = true;
            }
            if (value !== 'browser') {
                browser.storage.local.set({ [setting]: value });
            }
            else {
                // Call permissions.request synchronously inside the user
                // gesture handler; awaiting anything first can make Firefox
                // reject the permission prompt.
                browser.permissions.request({
                    permissions: ["downloads"]
                }).then(async (granted) => {
                    if (granted) {
                        browser.storage.local.set({ [setting]: value });
                    } else if (group) {
                        // The permission prompt was denied: keep the previous
                        // saved option and reflect it in the UI.
                        const previousValue = await browser.storage.local.get(setting)
                            .then((result) => result[setting] ?? 'fetch');
                        group.value = previousValue;
                    }
                }).catch((error) => {
                    console.warn('Could not request downloads permission:', error);
                });
            }

        });
    });

    // Check is the extension has permissions to access all URLs
    if (!await browser.permissions.contains({ origins: ["<all_urls>"] })) {
        requestOriginsPermission();
    }

    browser.permissions.onRemoved.addListener((removedPermissions) => {
        const removedPermissionsList = removedPermissions?.permissions || [];
        const removedOrigins = removedPermissions?.origins || [];
        // Check if the 'downloads' permission was removed
        if (removedPermissionsList.includes("downloads")) {
            // Revert the download method to 'fetch'
            let downloadMethod = 'fetch';
            browser.storage.local.set({ 'download-method': downloadMethod });
            const downloadRadioGroup = document.querySelector(`mdui-radio-group[name="download-method"]`);
            if (downloadRadioGroup) downloadRadioGroup.value = downloadMethod;
        }
        // Check if the 'all_urls' permission was removed
        if (removedOrigins.includes("<all_urls>")) {
            requestOriginsPermission();
        }
    })

    browser.runtime.sendMessage({ action: 'initCacheListener' }); // Attempt to initialize the cache listener (will only attach if media-cache is enabled)

    // Add event listeners to the switches
    document.querySelectorAll('mdui-switch').forEach(switchElement => {
        switchElement.addEventListener('change', (event) => {
            let setting = event.target.name;
            let value = event.target.checked ? '1' : '0';
            browser.storage.local.set({ [setting]: value });
            switch (setting) {
                case 'media-cache':
                case 'media-cache-private':
                    // Re-initialize the listener to reflect changes
                    browser.runtime.sendMessage({ action: 'initCacheListener' });
                    break;
            }
        });
    });

    // Function to generate a system-based color scheme
    function generateSystemColor() {
        const defaultColor = '#2196f3';
        try {
            const rgbToHex = (r, g, b) => '#' + [r, g, b]
                .map(x => x.toString(16).padStart(2, '0')).join('')
            // Generate a color based on the system theme
            const accentColorEl = document.createElement('div');
            accentColorEl.style.backgroundColor = 'AccentColor';
            document.body.appendChild(accentColorEl);
            const bgColor = getComputedStyle(accentColorEl).backgroundColor;
            document.body.removeChild(accentColorEl);
            const rgb = (bgColor.match(/\d+/g) || []).map(Number);
            if (rgb.length < 3 || rgb.some(channel => !Number.isFinite(channel) || channel < 0 || channel > 255)) {
                return defaultColor;
            }
            const hexColor = rgbToHex(rgb[0], rgb[1], rgb[2]);
            return (hexColor !== '#000000' && hexColor !== '#ffffff') ? hexColor : defaultColor;
        } catch (error) {
            console.warn('Could not generate system color:', error);
            return defaultColor;
        }
    }

    // Check for interfaceColor setting
    let interfaceColor = await browser.storage.local.get('interfaceColor').then((result) => result.interfaceColor) || generateSystemColor();
    browser.storage.local.set({ 'interfaceColor': interfaceColor });
    mdui.setColorScheme(interfaceColor);

    // Select color picker element safely
    let colorPicker = document.querySelector('#color-picker-input');
    if (colorPicker) {
        colorPicker.value = interfaceColor;
        colorPicker.addEventListener('change', (event) => {
            mdui.setColorScheme(event.target.value);
            browser.storage.local.set({ 'interfaceColor': event.target.value });
        });
    }
    document.getElementById('loading').hidden = true;
    document.getElementById('content').hidden = false;

    // Disable media cache checkbox if in private browsing mode
    if (browser.extension.inIncognitoContext) {
        document.querySelector(`span[data-translate="mediaCacheExplain"]`).innerText += browser.i18n.getMessage("mediaCacheExplainPrivate");
    }
    // Initialize force-device-type setting (ensure this runs after DOM elements exist)
    const current = await browser.storage.local.get('force-device-type').then(r => r['force-device-type']);
    const value = current === undefined ? 'default' : current;
    await browser.storage.local.set({ 'force-device-type': value });
    const rg = document.querySelector(`mdui-radio-group[name="force-device-type"]`);
    if (rg) rg.value = value;

    isInitialized = true;
}


async function requestOriginsPermission() {
    // Request permissions to access all URLs
    if (await browser.storage.local.get('originPermissionDismissed').then((result) => result.originPermissionDismissed) === '1') {
        return; // If the user has dismissed the permission request, do not show it again
    }
    mdui.confirm({
        headline: browser.i18n.getMessage('permissionRequestTitle'),
        description: browser.i18n.getMessage('permissionRequestDescription'),
        confirmText: browser.i18n.getMessage('grantPermissionButton'),
        cancelText: browser.i18n.getMessage('denyPermissionButton'),
        onConfirm: async () => {
            const granted = await browser.permissions.request({ origins: ["<all_urls>"] });
            if (granted) {
                mdui.snackbar({
                    message: browser.i18n.getMessage('permissionGrantedMessage'),
                    closeable: true,
                });
            } else {
                mdui.snackbar({
                    message: browser.i18n.getMessage('permissionGrantFailedMessage'),
                    closeable: true,
                });
            }
        },
        onCancel: () => {
            browser.storage.local.set({ 'originPermissionDismissed': '1' });
            mdui.snackbar({
                message: browser.i18n.getMessage('permissionDeniedMessage'),
            });
        }
    });
}

if (window.navigation && typeof window.navigation.addEventListener === 'function') {
    window.navigation.addEventListener("navigate", (event) => {
        try {
            if (!new URL(event.destination.url).hash) return; // If there is no hash in the URL, do nothing
            const settingsContainers = document.querySelectorAll(".settings-container");
            const lastContainer = settingsContainers[settingsContainers.length - 1];
            if (lastContainer && lastContainer.querySelector(new URL(event.destination.url).hash)) {
                // If the user is navigating to a specific section within the settings, switch to the settings tab
                const settingsTab = document.querySelector("mdui-tab[value='settings']");
                if (settingsTab) settingsTab.click();
                // Highlight the relevant section
                const targetSection = lastContainer.querySelector(new URL(event.destination.url).hash).parentNode;
                if (targetSection) {
                    targetSection.classList.add("highlighted");
                    setTimeout(() => {
                        targetSection.classList.remove("highlighted");
                    }, 4000);
                }
            }
        } catch (e) {
            console.warn('Error handling navigation event', e);
        }
    });
}
