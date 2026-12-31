/*
Media Downloader Unleashed!! - https://github.com/helloyanis/media-downloader-unleashed/

Copyright © 2026 🦊 helloyanis

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
let requests
// Check for the existence of the browser object and use chrome if not found
if (typeof browser === 'undefined') {
    var browser = chrome;
}

function findRequestData(url, size) {
    const requestList = requests?.[url];
    if (!Array.isArray(requestList) || requestList.length === 0) {
        throw new Error(`No matching request found for ${url}`);
    }
    const index = Number(size);
    const safeIndex = Number.isInteger(index) && index >= 0 && index < requestList.length ? index : 0;
    const requestData = requestList[safeIndex];
    if (!requestData) {
        throw new Error(`No matching request found for ${url}`);
    }
    return requestData;
}

function getPreviewHeaders(requestData) {
    const headersObject = {};
    for (const header of requestData?.requestHeaders || []) {
        if (!header || typeof header.name !== 'string') continue;
        if (header.name.toLowerCase() === 'referer' || isForbiddenRequestHeader(header.name)) continue;
        headersObject[header.name] = header.value;
    }
    return headersObject;
}

document.addEventListener('DOMContentLoaded', async () => {
    mdui.setColorScheme(await browser.storage.local.get('interfaceColor').then(result => result.interfaceColor) || '#2196f3');
    // URLSearchParams already decodes the query value; decoding again would
    // corrupt URLs containing literal percent-encoded sequences.
    const mediaUrl = new URLSearchParams(document.location.search).get('mediaUrl') || '';
    const mediaSize = new URLSearchParams(document.location.search).get('selectedSize');
    const isStream = new URLSearchParams(document.location.search).get('isStream');

    const stage = document.getElementById('preview-stage');
    const loadingState = document.getElementById('preview-loading');
    const errorState = document.getElementById('preview-error');
    const errorMessage = document.getElementById('preview-error-message');
    const titleElement = document.getElementById('preview-title');
    const sourceElement = document.getElementById('preview-source');
    const downloadButton = document.getElementById('preview-download-button');
    const backButton = document.getElementById('preview-back-button');
    const retryButton = document.getElementById('preview-retry-button');

    const showLoading = () => {
        loadingState.hidden = false;
        errorState.hidden = true;
    };
    const showError = (message) => {
        loadingState.hidden = true;
        errorState.hidden = false;
        if (errorMessage) errorMessage.textContent = message;
    };
    const hideOverlays = () => {
        loadingState.hidden = true;
        errorState.hidden = true;
    };

    const fileTitle = getFileName(mediaUrl) || mediaUrl;
    if (titleElement) titleElement.textContent = fileTitle;
    let sourceLabel = '';
    try {
        sourceLabel = new URL(mediaUrl).hostname;
    } catch (error) {
        sourceLabel = '';
    }
    if (sourceElement) sourceElement.textContent = sourceLabel;

    if (backButton) {
        backButton.addEventListener('click', () => {
            if (window.history.length > 1) {
                window.history.back();
            } else {
                window.close();
            }
        });
    }
    if (retryButton) {
        retryButton.addEventListener('click', () => window.location.reload());
    }

    requests = await browser.runtime.sendMessage({ action: 'getMediaRequests', url: mediaUrl });

    let mediaBlobUrl = mediaUrl; // Default to direct URL
    let mediaBlob = null;
    const downloadMethod = (await browser.storage.local.get('download-method').then((result) => result['download-method'])) ?? 'fetch';

    let previewRequestData = null;
    try {
        previewRequestData = findRequestData(mediaUrl, mediaSize);
    } catch (error) {
        console.debug('No request metadata found for preview download:', error);
    }
    let previewPathname = '';
    try {
        previewPathname = new URL(mediaUrl).pathname.toLowerCase();
    } catch (error) {
        previewPathname = '';
    }
    const previewContentType = getHeaderValue(previewRequestData?.responseHeaders, 'content-type');
    const normalizedPreviewContentType = normalizeContentType(previewContentType);
    const isMpdPreview = previewPathname.endsWith('.mpd') || normalizedPreviewContentType.includes('applicationdashxml');

    let previewDownloadInFlight = false;
    const triggerPreviewDownload = async () => {
        if (previewDownloadInFlight) return;
        previewDownloadInFlight = true;
        if (downloadButton) downloadButton.disabled = true;
        try {
            const requestData = findRequestData(mediaUrl, mediaSize);
            const headers = [];
            for (const header of requestData.requestHeaders || []) {
                if (!header || typeof header.name !== 'string') continue;
                if (isForbiddenRequestHeader(header.name)) continue;
                headers.push({ name: header.name, value: header.value });
            }
            const settings = await browser.storage.local.get([
                'download-method', 'media-cache', 'media-cache-private', 'stream-download'
            ]);
            const downloadMethodForDownload = settings['download-method'] ?? 'fetch';
            const streamDownload = settings['stream-download'] ?? 'offline';
            const inIncognito = !!browser.extension?.inIncognitoContext;
            const skipCache = inIncognito
                ? !isEnabledSetting(settings['media-cache-private'], false)
                : !isEnabledSetting(settings['media-cache'], true);
            const contentType = getHeaderValue(requestData.responseHeaders, 'content-type');
            const normalizedContentType = normalizeContentType(contentType);
            const isM3U8 = previewPathname.endsWith('.m3u8') ||
                normalizedContentType.includes('applicationxmpegurl') ||
                normalizedContentType.includes('applicationvndapplempegurl');
            const isMPD = isMpdPreview || normalizedContentType.includes('applicationdashxml');

            let action = 'downloadRawMedia';
            if (streamDownload === 'offline' && isM3U8) {
                action = 'downloadM3U8Offline';
            } else if (streamDownload === 'offline' && isMPD) {
                action = 'downloadMPDOffline';
            }

            if (action === 'downloadM3U8Offline' || action === 'downloadMPDOffline') {
                // Stream selection/DRM prompts live in the popup UI.
                const tabId = requestData?.tabId;
                const targetUrl = browser.runtime.getURL(`popup.html${Number.isFinite(tabId) && tabId >= 0 ? `?tabId=${tabId}` : ''}`);
                await browser.tabs.create({ url: targetUrl });
                return;
            }

            const result = await browser.runtime.sendMessage({
                action,
                url: mediaUrl,
                fileName: fileTitle || getFileName(mediaUrl) || 'media',
                headers,
                downloadMethod: downloadMethodForDownload,
                request: requestData,
                skipCache,
                incognito: inIncognito
            });
            if (result && result.error) {
                throw new Error(result.error);
            }
            mdui.snackbar({
                message: browser.i18n.getMessage('downloadStartedMessage', [fileTitle || 'media']),
                autoCloseDelay: 4000,
                closeable: true
            });
        } catch (error) {
            console.error('Error starting preview download:', error);
            showError(error?.message || browser.i18n.getMessage('previewMediaError'));
        } finally {
            previewDownloadInFlight = false;
            if (downloadButton) downloadButton.disabled = false;
        }
    };

    if (downloadButton) {
        downloadButton.addEventListener('click', () => {
            triggerPreviewDownload();
        });
    }

    if (isMpdPreview) {
        showError(browser.i18n.getMessage('previewDashUnsupported'));
        return;
    }

    if (isStream !== 'true') {
        try {
            mediaBlob = await fetchMedia(mediaUrl, mediaSize);
            mediaBlobUrl = URL.createObjectURL(mediaBlob);
        } catch (error) {
            console.error("Error fetching media file:", error);
            showError(error?.message || browser.i18n.getMessage('previewMediaError'));
            return;
        }
    }

    const video = document.createElement('video');
    video.controls = true;
    video.preload = 'metadata';
    video.addEventListener('loadeddata', hideOverlays);
    video.addEventListener('playing', hideOverlays);
    video.addEventListener('error', () => {
        showError(browser.i18n.getMessage('previewMediaError'));
    });
    stage.insertBefore(video, loadingState);

    if (isStream === 'true') {
        console.log("Browser can't play this video type natively, trying HLS.js if it's an HLS stream...");
        if (typeof Hls !== 'undefined' && Hls.isSupported()) {
            let config = {}
            if (downloadMethod === 'fetch') {
                console.log('Using fetch API for HLS.js')
                config = {
                    fetchSetup: function (context, initParams) {
                        try {
                            const requestData = findRequestData(mediaUrl, mediaSize);
                            const headers = new Headers();
                            for (const [name, value] of Object.entries(getPreviewHeaders(requestData))) {
                                headers.append(name, value);
                            }
                            initParams.headers = headers;
                            initParams.referrer = getRequestReferer(requestData) || undefined;
                            // Only the manifest request should replay the
                            // captured method/body. Segments, init maps and
                            // keys must be fetched with GET.
                            let isManifestRequest = false;
                            try {
                                isManifestRequest = new URL(context.url, window.location.href).href ===
                                    new URL(mediaUrl, window.location.href).href;
                            } catch (error) {
                                isManifestRequest = context.url === mediaUrl;
                            }
                            if (isManifestRequest && requestData.method && requestData.method !== 'GET') {
                                initParams.method = requestData.method;
                                initParams.body = getRequestFetchBody(requestData);
                            }
                        } catch (error) {
                            console.warn('Could not apply stored request headers to HLS request:', error);
                        }
                        return new Request(context.url, initParams);
                    },
                    progressive: true
                };
            } else {
                config = {
                    xhrSetup: function (xhr) {
                        try {
                            const requestData = findRequestData(mediaUrl, mediaSize);
                            for (const [name, value] of Object.entries(getPreviewHeaders(requestData))) {
                                xhr.setRequestHeader(name, value);
                            }
                        } catch (error) {
                            console.warn('Could not apply stored request headers to HLS XHR request:', error);
                        }
                    }
                };
            }
            const hls = new Hls(config);
            // Always use the original manifest URL as base so relative segment
            // URLs resolve correctly (a blob: manifest URL breaks resolution).
            hls.loadSource(mediaUrl);
            hls.attachMedia(video);
            hls.on(Hls.Events.MANIFEST_PARSED, function () {
                console.log("HLS manifest parsed, starting playback...");
                video.play().catch((error) => console.warn('Could not start preview playback:', error));
            });
            hls.on(Hls.Events.ERROR, function (event, data) {
                console.error("HLS.js error", data);
                if (data.fatal) {
                    switch (data.type) {
                        case Hls.ErrorTypes.NETWORK_ERROR:
                            console.error("Fatal network error encountered.");
                            showError(browser.i18n.getMessage("previewNetworkError"));
                            hls.destroy();
                            break;
                        case Hls.ErrorTypes.MEDIA_ERROR:
                            console.error("Fatal media error encountered.");
                            showError(browser.i18n.getMessage("previewMediaError"));
                            hls.recoverMediaError();
                            break;
                        default:
                            console.error("Unrecoverable error. Destroying HLS instance.");
                            showError(browser.i18n.getMessage("previewMediaError"));
                            hls.destroy();
                            break;
                    }
                }
            });
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
            video.src = mediaUrl;
            video.addEventListener('loadedmetadata', () => {
                video.play().catch((error) => console.warn('Could not start preview playback:', error));
            });
        } else {
            showError(browser.i18n.getMessage('previewMediaError'));
        }
    } else {
        console.log("Browser can play this video type natively.");
        video.src = mediaBlobUrl;
    }
});

async function fetchMedia(url, size) {
    console.log('Fetching media file:', url);

    const requestData = findRequestData(url, size);
    const headersObject = getPreviewHeaders(requestData);

    const response = await fetch(requestData.url || url, {
        method: requestData.method || 'GET',
        headers: headersObject,
        referrer: getRequestReferer(requestData) || undefined,
        body: requestData.method && requestData.method !== 'GET' ? getRequestFetchBody(requestData) : null
    });

    if (!response.ok) {
        throw new Error(`Failed to fetch media: ${response.status} ${response.statusText}`);
    }
    const partialState = getResponsePartialState(response.status, response.headers);
    if (partialState.isPartial) {
        throw new Error(browser.i18n.getMessage('partialResponseError'));
    }

    return response.blob();
}
