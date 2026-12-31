/*
Copyright © 2026 🦊 helloyanis

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
// Description: This file contains the code to intercept media requests and responses and store them in session storage.
// The code is executed in the background script of the extension.

// Check for the existence of the browser object and use chrome if not found
if (typeof browser === 'undefined') {
    var browser = chrome;
}

let urlList = ["<all_urls>"];
let headersSentListener, headersReceivedListener;
let mimeDetectionEnabled = true;
let urlDetectionEnabled = true;
let mediaCacheEnabled = true;
let mediaCachePrivateEnabled = false;
let detectionListenersAttached = false;

function replaceContentTypeHeader(headers, mime) {
    const updated = Array.isArray(headers) ? headers.map(h => ({ ...h })) : [];
    const index = updated.findIndex(
        h => h && h.name && h.name.toLowerCase() === "content-type"
    );

    if (index >= 0) {
        updated[index] = { ...updated[index], value: mime };
    } else {
        updated.push({ name: "Content-Type", value: mime });
    }
    return updated;
}

// Inspect only the beginning of a text response. A generic text/plain response
// is not a media response unless its contents have a recognizable media format.
async function detectPlainTextMediaMime(blob) {
    if (!(blob instanceof Blob) || blob.size === 0) return null;

    const sample = await blob.slice(0, 256 * 1024).text();
    const text = sample.replace(/^\uFEFF/, "").trimStart();

    // Require the actual HLS header, not merely an incidental #EXTINF string.
    if (/^#EXTM3U(?:\s|$)/i.test(text)) {
        return "application/vnd.apple.mpegurl";
    }

    // Permit an XML declaration and comments before the DASH MPD root element.
    if (/^(?:<\?xml\b[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:[\w.-]+:)?MPD(?:\s|>)/i.test(text)) {
        return "application/dash+xml";
    }

    if (/^WEBVTT(?:[ \t].*)?(?:\r?\n|$)/i.test(text)) {
        return "text/vtt";
    }

    return null;
}

async function storeInCache(url, blob, headers, status, incognito = false) {
    console.debug("Storing in cache:", url, "status:", status);
    try {
        if (cacheClearPromise) {
            await cacheClearPromise;
        }
        const partialState = getResponsePartialState(status, headers);
        if (partialState.isPartial) {
            console.debug("Refusing to cache partial response:", url, "status:", status);
            return;
        }
        const cacheKey = getCacheKey(url, incognito);
        const db = await openCacheDB();

        const cachedItem = await new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME], "readonly");
            const req = tx.objectStore(STORE_NAME).get(cacheKey);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });

        // Headers are always stored as an array.
        const safeHeaders = Array.isArray(headers)
            ? headers
            : (Array.isArray(cachedItem?.headers) ? cachedItem.headers : []);

        const item = {
            url: cacheKey,
            headers: safeHeaders,
            status: status ?? cachedItem?.status ?? "000",
            data: blob || cachedItem?.data || null,
            mime: getContentType(safeHeaders) || cachedItem?.mime || "",
            timestamp: cachedItem?.timestamp || Date.now()
        };

        await new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME], "readwrite");
            tx.objectStore(STORE_NAME).put(item);
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
            tx.onerror = () => reject(tx.error);
        });
    } catch (e) {
        console.error("Failed to store in cache:", e);
    }
}

async function removeFromCache(url) {
    try {
        const db = await openCacheDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME], "readwrite");
            const store = tx.objectStore(STORE_NAME);
            store.delete(getCacheKey(url, false));
            store.delete(getCacheKey(url, true));
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
            tx.onerror = () => reject(tx.error);
        });
    } catch (e) {
        console.error("Failed to remove from cache:", e);
    }
}
// -------------------------------------------------------------------------------

const temporaryHeaderMap = new Map();
const temporaryRequestBodyMap = new Map();
const temporaryCookieMap = new Map(); // requestId -> cookie header value
const sessionUrlLocks = new Map();

// Serialize read-modify-write operations on storage.session for a given key.
function withUrlLock(url, task) {
    const previous = sessionUrlLocks.get(url) || Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const tail = run.catch(() => {});
    sessionUrlLocks.set(url, tail);
    tail.finally(() => {
        if (sessionUrlLocks.get(url) === tail) {
            sessionUrlLocks.delete(url);
        }
    });
    return run;
}

// Latest response metadata for each webRequest requestId. Redirect responses may
// reuse an ID; the final response headers overwrite the redirect metadata.
// Response headers and bodies can arrive in either order.
const temporaryResponseMetaMap = new Map();
const pendingResponseBodies = new Map();
// Track requestIds whose response has already been observed so a slow
// onSendHeaders handler (e.g. awaiting tabs.get) cannot add a stale
// placeholder after onHeadersReceived already handled/redirected it.
const recentlyReceivedResponses = new Map();

function markResponseReceived(requestId) {
    if (requestId === undefined || requestId === null) return;
    const now = Date.now();
    recentlyReceivedResponses.set(requestId, now);
    if (recentlyReceivedResponses.size > 2000) {
        for (const [id, timestamp] of recentlyReceivedResponses) {
            if (now - timestamp > 60000) recentlyReceivedResponses.delete(id);
        }
    }
}

function hasRecentResponse(requestId) {
    if (requestId === undefined || requestId === null) return false;
    const timestamp = recentlyReceivedResponses.get(requestId);
    if (timestamp === undefined) return false;
    if (Date.now() - timestamp > 60000) {
        recentlyReceivedResponses.delete(requestId);
        return false;
    }
    return true;
}

// Use requestId + URL to keep redirect hops separate.
function getResponseKey(requestId, url) {
    return `${requestId}\u0000${url}`;
}

async function removeSessionRequest(url, requestId) {
    try {
        await withUrlLock(url, async () => {
            const result = await browser.storage.session.get(url);
            const requests = Array.isArray(result[url]) ? result[url] : [];
            const remaining = requests.filter(request => request.requestId !== requestId);

            if (remaining.length === requests.length) return;
            if (remaining.length) {
                await browser.storage.session.set({ [url]: remaining });
            } else {
                await browser.storage.session.remove(url);
            }
        });
    } catch (e) {
        console.warn("Failed to remove rejected text response from session storage:", url, e);
    }
}

// Add a text/plain response to the media list only after its body
// has been positively identified as HLS, DASH, or WebVTT.
async function upsertSniffedTextMediaRequest(
    responseMeta,
    requestId,
    headers,
    mime,
    blob
) {
    const url = responseMeta.url;

    try {
        return await withUrlLock(url, async () => {
            const result = await browser.storage.session.get(url);
            const requests = Array.isArray(result[url])
                ? [...result[url]]
                : [];

            const index = requests.findIndex(
                item => item.requestId === requestId
            );

            const existing = index >= 0 ? requests[index] : null;

            const settings = await new Promise(resolve =>
                getSettings(resolve)
            );

            const urlMatches = matchesMediaUrl(url);

            // MIME detection admits a positively sniffed manifest.
            // URL detection preserves the existing URL-based behavior.
            const shouldAdd =
                !!existing ||
                settings.mimeDetection ||
                (settings.urlDetection && urlMatches) ||
                (!settings.mimeDetection && !settings.urlDetection);

            if (!shouldAdd) {
                return false;
            }

            let name = existing?.name || null;

            if (!name && browser.tabs && responseMeta.tabId !== -1) {
                try {
                    name = (
                        await browser.tabs.get(responseMeta.tabId)
                    ).title;
                } catch (e) {
                    console.debug(
                        "Could not read tab title for sniffed media request:",
                        requestId,
                        e
                    );
                }
            }

            const contentLength = headers.find(h =>
                h && h.name &&
                h.name.toLowerCase() === "content-length"
            )?.value;

            const entry = {
                ...(existing || {}),
                requestId,
                url,
                name,
                method: responseMeta.method || existing?.method || "GET",

                requestHeaders:
                    temporaryHeaderMap.get(requestId) ||
                    existing?.requestHeaders ||
                    null,

                responseHeaders: headers,

                requestBody:
                    temporaryRequestBodyMap.get(requestId) ||
                    existing?.requestBody ||
                    null,

                cookie:
                    temporaryCookieMap.get(requestId) ||
                    existing?.cookie ||
                    "",

                size: contentLength || String(blob.size),

                timeStamp:
                    responseMeta.timeStamp ||
                    existing?.timeStamp ||
                    Date.now(),

                tabId:
                    responseMeta.tabId ??
                    existing?.tabId ??
                    -1,

                responseStatus: responseMeta.statusCode ?? existing?.responseStatus ?? null,
                isPartialResponse: getResponsePartialState(responseMeta.statusCode, headers).isPartial,
                contentRange: getHeaderValue(headers, 'content-range') || existing?.contentRange || null,

                mime,
                contentType: mime
            };

            if (index >= 0) {
                requests[index] = entry;
            } else {
                requests.push(entry);
            }

            await browser.storage.session.set({
                [url]: requests
            });

            console.debug(
                "Added verified text media request:",
                url,
                "mime:",
                mime
            );

            try {
                recordParamDiff(url);
            } catch (e) {
                console.debug(
                    "recordParamDiff failed after text sniff",
                    e
                );
            }

            return true;
        });

    } catch (e) {
        console.error(
            "Failed to add sniffed text media request:",
            url,
            e
        );

        return false;
    }
}


// Helper: directory key for grouping segment URLs (origin + directory path)
function getDirKeyFromUrl(urlString) {
    try {
        const u = new URL(urlString);
        return u.origin + u.pathname.substring(0, u.pathname.lastIndexOf('/') + 1);
    } catch (e) {
        return urlString.split('?')[0];
    }
}

// Record differences in query parameters for URLs in the same directory.
function recordParamDiff(urlString) {
    try {
        const u = new URL(urlString);
        const dirKey = getDirKeyFromUrl(urlString);
        const keys = Array.from(u.searchParams.keys());

        void withUrlLock('__segmentParamOverrides__', async () => {
            try {
                const res = await browser.storage.session.get('segmentParamOverrides');
                const map = res?.segmentParamOverrides || {};
                const existing = map[dirKey] || { observedParams: [], extraParams: {}, lastSeen: Date.now(), example: '' };
                const existingSet = new Set(existing.observedParams || []);

                const newExtra = {};
                let added = false;
                for (const k of keys) {
                    if (!existingSet.has(k)) {
                        newExtra[k] = u.searchParams.get(k);
                        added = true;
                    }
                }

                if (added) {
                    existing.observedParams = Array.from(new Set((existing.observedParams || []).concat(keys)));
                    existing.extraParams = Object.assign(existing.extraParams || {}, newExtra);
                    existing.lastSeen = Date.now();
                    existing.example = existing.example || urlString;
                    map[dirKey] = existing;
                    await browser.storage.session.set({ segmentParamOverrides: map });
                    console.log('Detected extra query params for', dirKey, 'keys:', Object.keys(newExtra));
                } else if (!existing.observedParams || existing.observedParams.length === 0) {
                    existing.observedParams = keys;
                    existing.lastSeen = Date.now();
                    existing.example = existing.example || urlString;
                    map[dirKey] = existing;
                    await browser.storage.session.set({ segmentParamOverrides: map });
                }
            } catch (e) {
                console.error('recordParamDiff error', e);
            }
        });
    } catch (e) {
        console.error('recordParamDiff error', e);
    }
}

// get local settings (callback kept for existing callers)
function getSettings(callback) {
    getExtensionSettings().then(callback).catch((e) => {
        console.error("Failed to read extension settings:", e);
        callback({
            mimeDetection: true,
            urlDetection: true,
            mediaCache: true,
            mediaCachePrivate: false
        });
    });
}

// Helper: convert ArrayBuffer to base64 safely in chunks
function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode.apply(null, chunk);
    }
    return btoa(binary);
}

let beforeRequestListener, beforeSendHeadersListener;
let cacheClearPromise = null;

function clearCacheOncePerSession() {
    if (cacheClearPromise) return cacheClearPromise;
    cacheClearPromise = (async () => {
        try {
            const initState = await browser.storage.session.get('cacheInitialized');
            if (initState.cacheInitialized) return;
            const db = await openCacheDB();
            await new Promise((resolve, reject) => {
                const tx = db.transaction([STORE_NAME, QUEUED_DOWNLOADS_STORE], "readwrite");
                tx.objectStore(STORE_NAME).clear();
                tx.objectStore(QUEUED_DOWNLOADS_STORE).clear();
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error);
            });
            await browser.storage.session.set({ cacheInitialized: true });
        } catch (e) {
            console.error("Failed to clear IndexedDB cache on init:", e);
        }
    })();
    return cacheClearPromise;
}

function initListener() {
    // Clear indexedDB cache once per browser session to avoid stale data.
    // Event pages reload their background scripts during the session, and
    // clearing on every reload would throw away valid cached responses.
    void clearCacheOncePerSession();
    void initCacheState();

    // Event page listeners must be attached synchronously during script
    // evaluation; waiting for storage settings would miss the event that
    // woke the event page. Settings are loaded asynchronously and applied to
    // the flags read by the handlers.
    if (detectionListenersAttached) return;
    detectionListenersAttached = true;

    beforeRequestListener = function (details) {
            try {
                if (!details || !details.requestBody) return;
                const protocol = new URL(details.originUrl || details.url).protocol;
                if (protocol === 'moz-extension:' || protocol === 'chrome-extension:') {
                    return;
                }

                const rb = details.requestBody;

                if (rb.formData) {
                    temporaryRequestBodyMap.set(details.requestId, { type: 'formData', data: rb.formData });
                } else if (rb.raw && rb.raw.length) {
                    try {
                        let totalLen = 0;
                        for (let part of rb.raw) {
                            if (part && part.bytes) {
                                totalLen += part.bytes.byteLength || part.bytes.length || 0;
                            }
                        }
                        if (totalLen === 0) return;

                        const combined = new Uint8Array(totalLen);
                        let offset = 0;
                        for (let part of rb.raw) {
                            if (!part || !part.bytes) continue;
                            const src = new Uint8Array(part.bytes);
                            combined.set(src, offset);
                            offset += src.length;
                        }
                        const base64 = arrayBufferToBase64(combined.buffer);
                        temporaryRequestBodyMap.set(details.requestId, { type: 'base64', data: base64 });
                    } catch (e) {
                        console.warn("Failed to serialize raw request body for requestId", details.requestId, e);
                    }
                }
            } catch (e) {
                console.error("Error in onBeforeRequest listener (requestBody capture):", e);
            }
        };

        try {
            if (browser.webRequest && browser.webRequest.onBeforeRequest && !browser.webRequest.onBeforeRequest.hasListener(beforeRequestListener)) {
                browser.webRequest.onBeforeRequest.addListener(
                    beforeRequestListener,
                    { urls: urlList },
                    ['requestBody']
                );
            }
        } catch (e) {
            console.warn("Failed to attach onBeforeRequest requestBody listener:", e);
        }

        beforeSendHeadersListener = async function (details) {
            console.log("BSEND");
            const protocol = new URL(details.originUrl || details.url).protocol;
            if (protocol === 'moz-extension:' || protocol === 'chrome-extension:') {
                try {
                    const cookie = await browser.storage.session.get(details.url).then(result => {
                        const entries = Array.isArray(result?.[details.url]) ? result[details.url] : [];
                        for (let i = entries.length - 1; i >= 0; i--) {
                            const value = entries[i]?.cookie;
                            if (typeof value === 'string' && value) return value;
                        }
                        return '';
                    });
                    if (cookie) {
                        if (!details.requestHeaders.some(h => h.name.toLowerCase() === 'cookie')) {
                            details.requestHeaders.push({ name: 'Cookie', value: cookie });
                        } else {
                            details.requestHeaders = details.requestHeaders.map(h => {
                                if (h.name.toLowerCase() === 'cookie') {
                                    return { name: 'Cookie', value: cookie };
                                }
                                return h;
                            });
                        }
                        console.debug("Added stored Cookie header to extension request.");
                    }
                } catch (e) {
                    console.error("Error adding Cookie header to extension request:", e);
                }
            } else {
                const cookie = details.requestHeaders.find(h => h.name.toLowerCase() === 'cookie')?.value || '';
                temporaryCookieMap.set(details.requestId, cookie);
            }
            return { requestHeaders: details.requestHeaders };
        };

        browser.webRequest.onBeforeSendHeaders.addListener(
            beforeSendHeadersListener,
            { urls: urlList },
            ['requestHeaders', 'blocking']
        );
        console.log("Attached onBeforeSendHeaders listener.");

        headersSentListener = async function (details) {
            console.log("HSENT");
            const protocol = new URL(details.originUrl || details.url).protocol;
            if (protocol === 'moz-extension:' || protocol === 'chrome-extension:') {
                return;
            }
            try {
                if (details.requestHeaders) {
                    temporaryHeaderMap.set(details.requestId, details.requestHeaders);
                }

                const urlMatches = matchesMediaUrl(details.url);

                // When MIME detection is on, non-matching URLs can still be
                // added later in onHeadersReceived if their MIME matches.
                // When only URL detection is on, only matching URLs should
                // be saved at all.
                const shouldSaveOnSend = (!mimeDetectionEnabled && !urlDetectionEnabled) ||
                    (urlDetectionEnabled && urlMatches);
                if (!shouldSaveOnSend) {
                    return;
                }

                const cachedBody = temporaryRequestBodyMap.get(details.requestId) || null;

                let requestName = null;
                if (browser.tabs && details.tabId !== -1) {
                    try {
                        requestName = (await browser.tabs.get(details.tabId)).title;
                    } catch (e) {
                        console.debug("Could not read tab title for request:", details.requestId, e);
                    }
                }

                let mediaRequest = {
                    requestId: details.requestId,
                    url: details.url,
                    name: requestName,
                    method: details.method,
                    requestHeaders: details.requestHeaders,
                    responseHeaders: null,
                    requestBody: cachedBody,
                    cookie: temporaryCookieMap.get(details.requestId) || '',
                    size: null,
                    timeStamp: null,
                    tabId: details.tabId,
                    responseStatus: null,
                    isPartialResponse: null,
                    contentRange: null
                };

                await withUrlLock(details.url, async () => {
                    if (hasRecentResponse(details.requestId)) {
                        // onHeadersReceived already handled this response
                        // (or it was a redirect).
                        return;
                    }
                    const stored = await browser.storage.session.get(details.url);
                    let existingRequests = Array.isArray(stored?.[details.url]) ? stored[details.url] : [];

                    if (existingRequests.length > 1000) {
                        const oldestRequest = existingRequests.shift();
                        temporaryRequestBodyMap.delete(oldestRequest.requestId);
                        temporaryHeaderMap.delete(oldestRequest.requestId);
                        temporaryCookieMap.delete(oldestRequest.requestId);
                        removeFromCache(oldestRequest.url).catch(e => {
                            console.error("Failed to remove from cache for oldest request:", oldestRequest.url, e);
                        });
                        console.warn("Removed oldest request to maintain limit of 1000 for", details.url);
                    }

                    // onHeadersReceived may have already created the entry for
                    // this request while onSendHeaders was awaiting async data.
                    if (!existingRequests.some(request => request.requestId === details.requestId)) {
                        existingRequests.push(mediaRequest);
                    }
                    await browser.storage.session.set({ [details.url]: existingRequests });
                });
                console.debug('Media request intercepted (onSendHeaders):', mediaRequest.requestId, mediaRequest.method, mediaRequest.url);
                try { recordParamDiff(details.url); } catch (e) { console.debug('recordParamDiff failed (onSendHeaders)', e); }
            } catch (e) {
                console.error("Error in onSendHeaders handler:", e);
            }
        };

        browser.webRequest.onSendHeaders.addListener(
            headersSentListener,
            { urls: urlList },
            ['requestHeaders']
        );

        // onHeadersReceived: update size/responseHeaders and save requests
        // when mime-detection triggers.
        headersReceivedListener = async function (details) {
            const protocol = new URL(details.originUrl || details.url).protocol;
            if (protocol === 'moz-extension:' || protocol === 'chrome-extension:') {
                return;
            }
            markResponseReceived(details.requestId);

            try {
                let responseHeaders = details.responseHeaders || [];
                let mediaSizeHeader = responseHeaders.find(header =>
                    header.name && header.name.toLowerCase() === 'content-length'
                );
                let size = mediaSizeHeader ? mediaSizeHeader.value : 'unknown';

                let contentTypeHeader = responseHeaders.find(header =>
                    header.name && header.name.toLowerCase() === 'content-type'
                );
                let contentType = contentTypeHeader
                    ? (contentTypeHeader.value || '').toLowerCase()
                    : '';

                if (contentType.indexOf(';') !== -1) {
                    contentType = contentType.split(';')[0].trim().toLowerCase();
                }


                const responseMeta = {
                    url: details.url,
                    responseHeaders: responseHeaders,
                    statusCode: details.statusCode,
                    contentType: contentType,
                    timeStamp: details.timeStamp,
                    method: details.method || 'GET',
                    tabId: details.tabId,
                    incognito: details.incognito
                };

                const responseKey = getResponseKey(
                    details.requestId,
                    details.url
                );

                // Without filterResponseData there is no body capture and no
                // consumer for this metadata; keeping it would leak entries
                // for every response in the browser session.
                if (typeof browser.webRequest.filterResponseData === "function") {
                    temporaryResponseMetaMap.set(responseKey, responseMeta);

                    // The body might already have arrived.
                    // Try processing it now.
                    void processPendingCapturedResponse(
                        details.requestId,
                        details.url
                    );
                }

                // Redirects are not media resources.
                // Wait for Firefox to report the final response.
                if (
                    details.statusCode >= 300 &&
                    details.statusCode < 400 &&
                    details.statusCode !== 304
                ) {
                    console.debug(
                        "Ignoring redirect response for media list:",
                        details.url,
                        "status:",
                        details.statusCode
                    );
                    await removeSessionRequest(details.url, details.requestId);

                    return;
                }

                // text/plain responses must be inspected before they
                // are allowed into the media list.
                if (contentType === 'text/plain') {
                    console.debug(
                        "Deferring text/plain response until body sniffing:",
                        details.url
                    );

                    return;
                }


                if (contentType === 'application/vnd.yt-ump') {
                    console.debug("Detected youtube video, adding placeholder entry for", details.url);
                    await browser.storage.session.set({
                        [details.url]: [{ contentType: contentType }]
                    });
                    return;
                }

                const mimeMatches = isMediaContentType(contentType);
                const urlMatches = matchesMediaUrl(details.url);

                const userSettings = await getExtensionSettings();

                if (userSettings.mimeDetection && !mimeMatches && !(userSettings.urlDetection && urlMatches)) {
                    console.debug("Skipping cache for non-media MIME:", details.url);
                    await removeSessionRequest(details.url, details.requestId);
                    return;
                }

                const mimeEnabledNow = !!userSettings.mimeDetection;
                const urlEnabledNow = !!userSettings.urlDetection;
                const shouldSaveNow = (() => {
                    if (!mimeEnabledNow && !urlEnabledNow) return true;
                    if (mimeEnabledNow && mimeMatches) return true;
                    if (urlEnabledNow && urlMatches) return true;
                    return false;
                })();

                let cachedHeaders = null;
                let cachedBody = null;
                let requestName = null;
                if (shouldSaveNow) {
                    cachedHeaders = temporaryHeaderMap.get(details.requestId) || null;
                    cachedBody = temporaryRequestBodyMap.get(details.requestId) || null;
                    if (browser.tabs && details.tabId !== -1) {
                        try {
                            requestName = (await browser.tabs.get(details.tabId)).title;
                        } catch (e) {
                            console.debug("Could not read tab title for request:", details.requestId, e);
                        }
                    }
                }

                const partialState = getResponsePartialState(details.statusCode, responseHeaders);

                await withUrlLock(details.url, async () => {
                    const result = await browser.storage.session.get(details.url);
                    let existingRequests = Array.isArray(result?.[details.url]) ? result[details.url] : [];
                    let updated = false;
                    let addedNew = false;

                    // Match by requestId: several concurrent requests can share
                    // the same URL (e.g. Range/stream requests), and updating
                    // the first unmatched placeholder would attach these
                    // response headers to the wrong request.
                    const placeholderRequest = existingRequests.find(request =>
                        request.requestId === details.requestId &&
                        !request.size &&
                        (!request.responseHeaders || request.responseHeaders === null)
                    );
                    if (placeholderRequest) {
                        placeholderRequest.size = size;
                        placeholderRequest.responseHeaders = responseHeaders;
                        placeholderRequest.timeStamp = details.timeStamp;
                        placeholderRequest.responseStatus = details.statusCode;
                        placeholderRequest.isPartialResponse = partialState.isPartial;
                        placeholderRequest.contentRange = partialState.contentRangeHeader || null;
                        updated = true;
                    }

                    if (!updated && shouldSaveNow) {
                        let mediaRequest = {
                            requestId: details.requestId,
                            url: details.url,
                            name: requestName,
                            method: details.method || 'GET',
                            requestHeaders: cachedHeaders,
                            responseHeaders: responseHeaders,
                            requestBody: cachedBody,
                            cookie: temporaryCookieMap.get(details.requestId) || '',
                            size: size,
                            timeStamp: details.timeStamp,
                            tabId: details.tabId,
                            responseStatus: details.statusCode,
                            isPartialResponse: partialState.isPartial,
                            contentRange: partialState.contentRangeHeader || null
                        };

                        existingRequests.push(mediaRequest);
                        addedNew = true;
                        console.debug('Media request added (onHeadersReceived):', mediaRequest.requestId, mediaRequest.method, mediaRequest.url);
                    } else if (updated) {
                        console.debug('Media response updated (onHeadersReceived) for', details.url);
                    }

                    if (existingRequests.length > 0) {
                        await browser.storage.session.set({ [details.url]: existingRequests });
                    }

                    if (addedNew) {
                        try { recordParamDiff(details.url); } catch (e) { console.debug('recordParamDiff failed (onHeadersReceived)', e); }
                    }
                });
            } catch (e) {
                console.error("Error in onHeadersReceived handler:", e);
            }
        };

        browser.webRequest.onHeadersReceived.addListener(
            headersReceivedListener,
            { urls: urlList },
            ['responseHeaders']
        );
}

// Send media request data to the popup
browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'getMediaRequests') {
        browser.storage.session.get(null, function (items) {
            delete items['completedDownloads'];
            delete items['failedDownloads'];
            delete items['queuedAndroidDownloads'];
            delete items['pendingPopupState'];
            delete items['segmentParamOverrides'];
            delete items['cacheInitialized'];
            delete items['ongoingDownloadsState'];

            const requestedTabId = parseInt(message.tabId, 10);
            if (Number.isFinite(requestedTabId)) {
                const tabId = requestedTabId;
                const tabMediaUrls = Object.keys(items).filter(url =>
                    Array.isArray(items[url]) && items[url].some(r => r.tabId === tabId)
                );
                const otherMediaUrls = Object.keys(items).filter(url =>
                    !tabMediaUrls.includes(url)
                );

                const sortedUrls = [...tabMediaUrls, ...otherMediaUrls];
                const sortedItems = {};
                for (const url of sortedUrls) {
                    sortedItems[url] = items[url];
                }
                sendResponse(sortedItems);
            } else {
                sendResponse(items);
            }
        });
        return true;
    }

    if (message && message.action === 'readCachedBodyText') {
        const url = message.url;
        const cacheKey = getCacheKey(url, !!message.incognito);
        openCacheDB().then(db => {
            const tx = db.transaction([STORE_NAME], "readonly");
            const store = tx.objectStore(STORE_NAME);
            const request = store.get(cacheKey);

            request.onsuccess = async function (event) {
                const cachedItem = event.target.result;

                if (!cachedItem?.data) {
                    sendResponse(null);
                    return;
                }

                try {
                    sendResponse(await cachedItem.data.text());
                } catch (e) {
                    console.error("Failed to decode cached body:", e);
                    sendResponse(null);
                }
            };

            request.onerror = function (event) {
                console.error("Failed to read from IndexedDB cache:", event.target.error);
                sendResponse(null);
            };
        }).catch(e => {
            console.error("Failed to open IndexedDB cache:", e);
            sendResponse(null);
        });

        return true;
    }

    if (message.action === 'clearStorage') {
        const ongoingDownloads = Array.isArray(message.ongoingDownloads) ? message.ongoingDownloads : [];
        const ongoingIDs = new Set(ongoingDownloads.map(d => d && d.requestId));
        const ongoingURLs = new Set(ongoingDownloads.map(d => d && d.url));

        return (async () => {
            try {
                const items = await browser.storage.session.get(null);
                const preservedKeys = new Set([
                    'queuedAndroidDownloads',
                    'pendingPopupState',
                    'segmentParamOverrides',
                    'cacheInitialized',
                    'ongoingDownloadsState'
                ]);
                const keysToClear = Object.keys(items).filter(key => !preservedKeys.has(key));
                await Promise.all(keysToClear.map(key => withUrlLock(key, async () => {
                    const current = await browser.storage.session.get(key);
                    const value = current?.[key];
                    if (value === undefined) return;
                    if (!Array.isArray(value)) {
                        await browser.storage.session.remove(key);
                        return;
                    }
                    const filteredRequests = value.filter(r => r && ongoingIDs.has(r.requestId));
                    if (filteredRequests.length > 0) {
                        await browser.storage.session.set({ [key]: filteredRequests });
                    } else {
                        await browser.storage.session.remove(key);
                    }
                })));
            } catch (e) {
                console.error("Failed to clear session storage:", e);
            }

            try {
                const db = await openCacheDB();
                await new Promise((resolve, reject) => {
                    const tx = db.transaction([STORE_NAME], "readwrite");
                    const store = tx.objectStore(STORE_NAME);
                    const request = store.openCursor();

                    request.onsuccess = function (event) {
                        const cursor = event.target.result;
                        if (cursor) {
                            const originalUrl = getCacheUrlFromKey(cursor.value?.url);
                            if (!ongoingURLs.has(originalUrl)) {
                                store.delete(cursor.primaryKey);
                            }
                            cursor.continue();
                        }
                    };
                    tx.oncomplete = () => resolve();
                    tx.onerror = () => reject(tx.error);
                    tx.onabort = () => reject(tx.error);
                });
            } catch (e) {
                console.error("Failed to clear IndexedDB cache:", e);
            }

            return { success: true };
        })();
    }
});

// Initialize the listener
initListener();

browser.action.onClicked.addListener((tab) => {
    browser.storage.local.get('open-preference', async function (result) {
        console.log('Open preference:', result['open-preference']);

        if (result['open-preference'] === 'window') {
            browser.windows.create({
                url: browser.runtime.getURL(`popup.html?tabId=${tab.id}`),
                width: 900,
                height: 700,
            });
        } else if (result['open-preference'] === 'floating') {
            // Open a compact popup-like window directly. Using
            // action.setPopup/openPopup was fragile and could leave the
            // popup target set if the action failed.
            browser.windows.create({
                url: browser.runtime.getURL(`popup.html?tabId=${tab.id}`),
                type: 'popup',
                width: 420,
                height: 640,
            });
        } else {
            browser.tabs.create({
                url: browser.runtime.getURL(`popup.html?tabId=${tab.id}`),
            });
        }
    });
});

browser.runtime.onInstalled.addListener((details) => {
    if (details.reason === 'install') {
        browser.tabs.create({
            url: `https://github.com/helloyanis/media-downloader-unleashed/blob/master/src/installed.md#thank-you-for-installing-the-media-downloader-unleashed-add-on`,
        });
    }
});

browser.runtime.onStartup.addListener(initListener);

const extensionHomepage = browser.runtime.getManifest().homepage_url || 'https://github.com/helloyanis/media-downloader-unleashed';
browser.runtime.setUninstallURL(`${extensionHomepage}/issues/new?template=bug_report.yml`);


// ----------------- Capture & cache media response bodies -----------------
// We use onHeadersReceived to detect Content-Type, and if it's a media type
// we attach a filterResponseData stream to capture the response body and store
// it into IndexedDB.
// ------------------------------------------------------------------------------

let cacheListener = null;

// helper to safely remove current listener
function detachCacheListener() {
    if (!cacheListener) return;
    try {
        browser.webRequest.onBeforeRequest.removeListener(cacheListener);
    } catch (e) {
        // ignore if already removed
    }
    cacheListener = null;
    console.debug("Cache listener detached.");
}


async function processPendingCapturedResponse(requestId, url) {
    const key = getResponseKey(requestId, url);

    const captured = pendingResponseBodies.get(key);
    const responseMeta = temporaryResponseMetaMap.get(key);

    // Wait until BOTH the body and response headers exist.
    if (!captured || !responseMeta || captured.processing) {
        return;
    }

    captured.processing = true;

    const responseUrl = responseMeta.url || url;
    const statusCode = Number(responseMeta.statusCode || 0);

    try {
        // Never cache redirect responses.
        if (statusCode >= 300 && statusCode < 400) {
            console.debug(
                "Skipping cache for redirect response:",
                responseUrl,
                "status:",
                statusCode
            );
            return;
        }

        const responsePartialState = getResponsePartialState(
            statusCode,
            responseMeta.responseHeaders
        );
        if (responsePartialState.isPartial) {
            console.debug(
                "Skipping partial response:",
                responseUrl,
                "status:",
                statusCode,
                "content-range:",
                responsePartialState.contentRangeHeader
            );
            return;
        }

        const blob = captured.blob;
        const totalSize = blob.size;

        if (totalSize === 0) {
            console.debug("Skipping empty response:", responseUrl);
            return;
        }

        if (totalSize > 2 * 1024 * 1024 * 1024) {
            console.warn("Skipping response larger than 2GB:", responseUrl);
            return;
        }

        // Preserve the existing Range request protection.
        const requestHeaders =
            temporaryHeaderMap.get(requestId) || [];

        const rangeHeader = requestHeaders.find(
            h => h && h.name &&
                h.name.toLowerCase() === "range"
        )?.value?.trim().toLowerCase() || null;

        if (
            rangeHeader &&
            rangeHeader !== "bytes=0-" &&
            rangeHeader !== `bytes=0-${totalSize - 1}`
        ) {
            console.debug(
                "Skipping partial response:",
                responseUrl
            );
            return;
        }

        const contentType =
            responseMeta.contentType ||
            getContentType(responseMeta.responseHeaders);

        let finalMime = contentType;

        let finalHeaders = Array.isArray(responseMeta.responseHeaders)
            ? responseMeta.responseHeaders
            : [];

        // --------------------------------------------------
        // TEXT/PLAIN SNIFFING
        // --------------------------------------------------

        if (contentType === "text/plain") {

            finalMime = await detectPlainTextMediaMime(blob);

            if (!finalMime) {
                console.debug(
                    "Skipping ordinary text/plain response:",
                    responseUrl
                );

                await removeFromCache(responseUrl);

                await removeSessionRequest(
                    responseUrl,
                    requestId
                );

                return;
            }

            // Update cached MIME metadata.
            finalHeaders = replaceContentTypeHeader(
                finalHeaders,
                finalMime
            );

            // Only now add the request to the media list.
            await upsertSniffedTextMediaRequest(
                responseMeta,
                requestId,
                finalHeaders,
                finalMime,
                blob
            );

            console.debug(
                "Detected text/plain media response:",
                responseUrl,
                "->",
                finalMime
            );

        } else {

            // --------------------------------------------------
            // NORMAL MEDIA MIME DETECTION
            // --------------------------------------------------

            const urlMatches = matchesMediaUrl(responseUrl);

            if (!isMediaContentType(contentType) && !urlMatches) {
                console.debug(
                    "Skipping cache for non-media response:",
                    responseUrl,
                    "content-type:",
                    contentType || "(missing)"
                );

                return;
            }
        }

        // --------------------------------------------------
        // CACHE RESPONSE BODY
        // --------------------------------------------------

        const isIncognito = !!responseMeta.incognito;

        const shouldCache =
            (mediaCacheEnabled && !isIncognito) ||
            (mediaCachePrivateEnabled && isIncognito);

        if (!shouldCache) {
            console.debug(
                "Skipping body cache because media-cache is disabled:",
                responseUrl
            );
            return;
        }

        const storedBlob = new Blob([blob], {
            type: finalMime || "application/octet-stream"
        });

        await storeInCache(
            responseUrl,
            storedBlob,
            finalHeaders,
            statusCode,
            isIncognito
        );

        console.log(
            "Cached media response for:",
            responseUrl,
            "bytes:",
            storedBlob.size,
            "mime:",
            finalMime || "(not supplied)"
        );

    } catch (e) {
        console.error(
            "Failed to classify/cache response body:",
            responseUrl,
            e
        );

    } finally {

        // Delete only the exact entries we processed.
        if (pendingResponseBodies.get(key) === captured) {
            pendingResponseBodies.delete(key);
        }

        if (temporaryResponseMetaMap.get(key) === responseMeta) {
            temporaryResponseMetaMap.delete(key);
        }

        if (temporaryRequestBodyMap.has(requestId)) {
            temporaryRequestBodyMap.delete(requestId);
        }

        if (temporaryHeaderMap.has(requestId)) {
            temporaryHeaderMap.delete(requestId);
        }

        if (temporaryCookieMap.has(requestId)) {
            temporaryCookieMap.delete(requestId);
        }
    }
}

// attach listener
function attachCacheListener() {
    if (cacheListener) return;

    // guard: if runtime doesn't support filterResponseData, don't attach
    if (!browser.webRequest || !browser.webRequest.filterResponseData) {
        console.warn("filterResponseData not available; not attaching cache listener.");
        return;
    }

    cacheListener = (details) => {
        try {
            // Do not intercept requests initiated by the extension itself
            // (downloads, preview fetches): their bodies are already handled
            // by the caller and buffering them again can exhaust memory.
            try {
                const protocol = new URL(details.originUrl || details.url).protocol;
                if (protocol === 'moz-extension:' || protocol === 'chrome-extension:') {
                    return;
                }
            } catch (e) {
                return;
            }

            let filter;

            try {
                filter = browser.webRequest.filterResponseData(details.requestId);
            } catch (e) {
                const key = getResponseKey(details.requestId, details.url);
                pendingResponseBodies.delete(key);
                temporaryResponseMetaMap.delete(key);
                temporaryRequestBodyMap.delete(details.requestId);
                temporaryHeaderMap.delete(details.requestId);
                temporaryCookieMap.delete(details.requestId);
                console.warn("filterResponseData failed for requestId", details.requestId, e);
                return;
            }

            const chunks = [];

            filter.ondata = (event) => {
                try {
                    // Only buffer bodies that processPendingCapturedResponse
                    // can actually use: text/plain bodies (manifest sniffing)
                    // and cacheable media bodies when the media cache is
                    // enabled for this request. Headers may not have arrived
                    // yet, in which case we buffer optimistically.
                    const meta = temporaryResponseMetaMap.get(
                        getResponseKey(details.requestId, details.url)
                    );
                    let shouldBuffer = true;
                    if (meta) {
                        const metaContentType = meta.contentType || getContentType(meta.responseHeaders);
                        const metaUrlMatches = matchesMediaUrl(details.url);
                        const cacheEnabledForRequest = meta.incognito
                            ? mediaCachePrivateEnabled
                            : mediaCacheEnabled;
                        const metaPartialState = getResponsePartialState(meta.statusCode, meta.responseHeaders);
                        shouldBuffer = !metaPartialState.isPartial && (
                            metaContentType === "text/plain" ||
                            (cacheEnabledForRequest &&
                                (isMediaContentType(metaContentType) || metaUrlMatches))
                        );
                    }
                    if (shouldBuffer) {
                        chunks.push(event.data);
                    }
                    filter.write(event.data);
                } catch (e) {
                    console.error("Error writing chunk back to filter:", e);
                }
            };


            filter.onstop = async () => {
                try {
                    filter.disconnect();

                    const blob = new Blob(chunks);

                    const key = getResponseKey(
                        details.requestId,
                        details.url
                    );

                    const captured = {
                        url: details.url,
                        blob: blob,
                        capturedAt: Date.now(),
                        processing: false
                    };

                    // Keep the captured body until its response metadata arrives.
                    pendingResponseBodies.set(key, captured);

                    if (!temporaryResponseMetaMap.has(key)) {
                        console.debug(
                            "Response body captured; waiting for response headers:",
                            details.url
                        );
                    }

                    // This processes immediately if headers have already arrived.
                    // Otherwise, onHeadersReceived will trigger it later.
                    await processPendingCapturedResponse(
                        details.requestId,
                        details.url
                    );

                    // Cleanup in case response headers never arrive. Skip the
                    // timer if the body was already processed above, so the
                    // captured blob is not kept alive for 60 more seconds.
                    if (pendingResponseBodies.get(key) === captured) {
                        setTimeout(() => {
                            if (pendingResponseBodies.get(key) === captured) {
                                pendingResponseBodies.delete(key);
                                temporaryResponseMetaMap.delete(key);
                                temporaryRequestBodyMap.delete(details.requestId);
                                temporaryHeaderMap.delete(details.requestId);
                                temporaryCookieMap.delete(details.requestId);

                                console.debug(
                                    "Discarding response body that never received headers:",
                                    details.url
                                );
                            }
                        }, 60000);
                    }

                } catch (e) {
                    console.error(
                        "Failed to capture response body:",
                        details.url,
                        e
                    );
                }
            };


            filter.onerror = (err) => {
                try {
                    filter.disconnect();
                } catch (e) { }

                const key = getResponseKey(
                    details.requestId,
                    details.url
                );

                pendingResponseBodies.delete(key);
                temporaryResponseMetaMap.delete(key);
                temporaryRequestBodyMap.delete(details.requestId);
                temporaryHeaderMap.delete(details.requestId);
                temporaryCookieMap.delete(details.requestId);

                console.error(
                    `Filter error for request ${details.requestId}`,
                    err
                );
            };
        } catch (e) {
            console.error("Error in cache listener:", e);
        }
    };

    browser.webRequest.onBeforeRequest.addListener(
        cacheListener,
        { urls: ["<all_urls>"] },
        ["blocking"]
    );

    console.debug("Cache listener attached.");
}

// Read initial settings from storage. The cache listener is attached
// synchronously below so event-page startup never misses the first request.
async function initCacheState() {
    try {
        const settings = await getExtensionSettings();
        mediaCacheEnabled = !!settings.mediaCache;
        mediaCachePrivateEnabled = !!settings.mediaCachePrivate;
        mimeDetectionEnabled = !!settings.mimeDetection;
        urlDetectionEnabled = !!settings.urlDetection;

        console.debug(
            "Initialized cache state, with cache",
            mediaCacheEnabled,
            "and private cache",
            mediaCachePrivateEnabled
        );
    } catch (e) {
        console.error("Failed to read media-cache setting:", e);
        mediaCacheEnabled = false;
        mediaCachePrivateEnabled = false;
    }
}

// watch for runtime changes to storage and update flags immediately
browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (Object.prototype.hasOwnProperty.call(changes, 'media-cache')) {
        const newValue = changes['media-cache'].newValue;
        mediaCacheEnabled = newValue === undefined ? true : !!isFlagEnabled(newValue);
        console.debug("Changed media cache to", mediaCacheEnabled);
    }

    if (Object.prototype.hasOwnProperty.call(changes, 'media-cache-private')) {
        mediaCachePrivateEnabled = !!isFlagEnabled(changes['media-cache-private'].newValue);
        console.debug("Changed private media cache to", mediaCachePrivateEnabled);
    }

    if (Object.prototype.hasOwnProperty.call(changes, 'mime-detection')) {
        const newValue = changes['mime-detection'].newValue;
        mimeDetectionEnabled = newValue === undefined ? true : !!isFlagEnabled(newValue);
    }

    if (Object.prototype.hasOwnProperty.call(changes, 'url-detection')) {
        const newValue = changes['url-detection'].newValue;
        urlDetectionEnabled = newValue === undefined ? true : !!isFlagEnabled(newValue);
    }
});

// optional: message API to force re-init from elsewhere
browser.runtime.onMessage.addListener((message) => {
    if (message && message.action === 'initCacheListener') {
        initCacheState();
    }
});

// Attach synchronously during top-level script evaluation (MV3 event page).
attachCacheListener();
