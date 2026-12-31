/*
Copyright © 2026 🦊 helloyanis

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/

const ongoingDownloads = new Map(); // requestId -> {abortController, ...}
const pendingPromptResolvers = new Map(); // requestId -> {resolve}

function sanitizeFileName(name) {
  // Remove invalid characters for file names while keeping dots so file
  // extensions survive. Also avoid "." / ".." path components and the
  // trailing dots/spaces that Windows does not allow.
  // Also strip shell expansion characters ($ and backtick): generated
  // ffmpeg commands quote filenames with double quotes.
  let sanitized = String(name ?? '').replace(/[<>:"/\\|?*$`\x00-\x1F]/g, '_').trim();
  sanitized = sanitized.replace(/[. ]+$/g, '');
  if (!sanitized || sanitized === '.' || sanitized === '..') {
    return '_';
  }
  return sanitized;
}

function getMediaExtensionFromBaseUrl(baseURL) {
  const clean = String(baseURL || '').split(/[?#]/)[0];
  const slashIndex = clean.lastIndexOf('/');
  const dotIndex = clean.lastIndexOf('.');
  if (dotIndex <= slashIndex || dotIndex < 0) return '';
  const extension = clean.substring(dotIndex);
  return /^\.[A-Za-z0-9]{1,8}$/.test(extension) ? extension.toLowerCase() : '';
}

function getRepresentationExtension(rep, label) {
  const fromBase = getMediaExtensionFromBaseUrl(rep?.baseURL);
  if (fromBase) return fromBase;
  const fromMime = getExtensionFromContentType(rep?.mimeType || '');
  if (fromMime) return fromMime.toLowerCase();
  return label === 'video' ? '.mp4' : '.m4a';
}

function resolveSegmentBaseUrl(rep, mpdBase) {
  // resolveMpdBaseUrl() already resolves the BaseURL chain for this
  // Representation (MPD -> Period -> AdaptationSet -> Representation).
  const resolved = rep?.baseUrl || mpdBase;
  if (resolved && !resolved.endsWith('/')) {
    return resolved;
  }
  throw new Error(`SegmentBase representation ${rep?.id || ''} has no usable BaseURL.`);
}

function isAbortError(error) {
  return !!(
    error && (
      error.name === 'AbortError' ||
      (typeof error.message === 'string' && /abort|cancel/i.test(error.message))
    )
  );
}

async function isAndroid() {
  // Used to check if the add-on should initiate downloads from the background or if it should queue them for the popup to handle, since on Firefox for Android, downloads triggered from background scripts using the downloads API or blob URLs don't work properly.
  const forcedDeviceType = await browser.storage.local.get('force-device-type').then(result => result['force-device-type']);
  if (forcedDeviceType === 'android') {
    return true;
  }
  if (forcedDeviceType === 'desktop') {
    return false;
  }
  return navigator.userAgent.includes("Mobile;")
}

async function getQueuedAndroidDownloads() {
  return browser.storage.session.get('queuedAndroidDownloads').then((result) => result.queuedAndroidDownloads || []);
}

async function getPendingPopupState() {
  return browser.storage.session.get('pendingPopupState').then((result) => result.pendingPopupState || null);
}

async function refreshExtensionBadge() {
  const pendingPopupState = await getPendingPopupState();
  if (pendingPopupState) {
    browser.action.setBadgeBackgroundColor({ color: '#FF9800' });
    browser.action.setBadgeTextColor({ color: '#000000' });
    browser.action.setBadgeText({ text: '!' });
    return;
  }

  if (ongoingDownloads.size > 0) {
    const downloads = Array.from(ongoingDownloads.values());
    const totalPercentage = downloads.length
      ? Math.round(downloads.reduce((acc, d) => acc + (d.progress?.percentage || 0), 0) / downloads.length)
      : 0;
    browser.action.setBadgeBackgroundColor({ color: '#808080' });
    browser.action.setBadgeTextColor({ color: '#FFFFFF' });
    browser.action.setBadgeText({ text: totalPercentage > 0 ? `${totalPercentage}%` : '' });
    return;
  }

  const queuedDownloads = await getQueuedAndroidDownloads();
  if (queuedDownloads.length > 0) {
    browser.action.setBadgeBackgroundColor({ color: '#4CAF50' });
    browser.action.setBadgeTextColor({ color: '#000000' });
    browser.action.setBadgeText({ text: '!' });
    return;
  }

  browser.action.setBadgeText({ text: '' });
}

/**
 * Queue a download for Android (fetch method).
 * On Firefox for Android, downloads triggered from background scripts using the downloads API or blob URLs don't work properly, so we need to queue them and let the popup handle the actual download when the user opens it.
 */
function withAndroidQueueLock(task) {
  if (typeof withUrlLock === 'function') {
    return withUrlLock('__androidQueue__', task);
  }
  return task();
}

async function queueAndroidDownload(blob, filename, requestId) {
  let blobKey = null;
  try {
    blobKey = `${requestId}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await storeQueuedDownloadBlob(blobKey, blob);
    await withAndroidQueueLock(async () => {
      const queuedDownloads = await browser.storage.session.get('queuedAndroidDownloads')
        .then(r => Array.isArray(r.queuedAndroidDownloads) ? r.queuedAndroidDownloads : []);
      queuedDownloads.push({
        requestId,
        filename,
        key: blobKey,
        timestamp: Date.now()
      });
      await browser.storage.session.set({ queuedAndroidDownloads: queuedDownloads });
    });
    await refreshExtensionBadge();
    // Attempt to send message to frontend, if open, to trigger immediate download without waiting for popup open
    notifyUi({ action: 'triggerQueuedAndroidDownloads' });
  } catch (error) {
    if (blobKey) {
      deleteQueuedDownloadBlob(blobKey).catch(() => {});
    }
    console.error('Error queuing Android download:', error);
    throw error;
  }
}

async function removeQueuedAndroidDownloads(entriesToRemove) {
  const removals = Array.isArray(entriesToRemove) ? entriesToRemove : [];
  if (removals.length === 0) return;
  await withAndroidQueueLock(async () => {
    const queuedDownloads = await browser.storage.session.get('queuedAndroidDownloads')
      .then(r => Array.isArray(r.queuedAndroidDownloads) ? r.queuedAndroidDownloads : []);
    const remaining = queuedDownloads.filter(entry => !removals.some(removal => {
      if (!removal || !entry) return false;
      if (removal.key && entry.key === removal.key) return true;
      if (removal.requestId && entry.requestId === removal.requestId &&
          (removal.timestamp === undefined || removal.timestamp === null || entry.timestamp === removal.timestamp)) {
        return true;
      }
      return false;
    }));
    if (remaining.length > 0) {
      await browser.storage.session.set({ queuedAndroidDownloads: remaining });
    } else {
      await browser.storage.session.remove('queuedAndroidDownloads');
    }
  });
  await refreshExtensionBadge();
}

async function setPendingPopupState(state) {
  await browser.storage.session.set({ pendingPopupState: state });
  await refreshExtensionBadge();
}

async function clearPendingPopupState(requestId) {
  const pendingPopupState = await getPendingPopupState();
  if (pendingPopupState && (!requestId || pendingPopupState.requestId === requestId)) {
    await browser.storage.session.remove('pendingPopupState');
  }
  await refreshExtensionBadge();
}

function waitForPopupResolution(requestId) {
  return new Promise((resolve) => {
    pendingPromptResolvers.set(requestId, { resolve });
  });
}

async function requestPopupPrompt(requestId, state, message) {
  // Register the resolver before writing pending state so a cancel arriving
  // during the async storage write still resolves this prompt.
  const waitForResult = waitForPopupResolution(requestId);
  try {
    await setPendingPopupState(state);
  } catch (error) {
    pendingPromptResolvers.delete(requestId);
    throw error;
  }
  if (!pendingPromptResolvers.has(requestId)) {
    await clearPendingPopupState(requestId).catch(() => {});
    return waitForResult;
  }
  notifyUi(message).catch(() => {});
  return waitForResult;
}

function createAbortError() {
  return new DOMException('Download cancelled by user.', 'AbortError');
}

function notifyUi(message) {
  try {
    return browser.runtime.sendMessage(message).catch(() => {});
  } catch (e) {
    return Promise.resolve();
  }
}

function revokeBlobUrlWhenDownloadEnds(downloadId, objectUrl) {
  if (!objectUrl) return;
  if (!downloadId) {
    URL.revokeObjectURL(objectUrl);
    return;
  }
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    try { browser.downloads.onChanged.removeListener(onChanged); } catch (e) { }
    URL.revokeObjectURL(objectUrl);
  };
  const onChanged = (delta) => {
    if (delta.id !== downloadId) return;
    const state = delta.state?.current;
    if (state === 'complete' || state === 'interrupted') cleanup();
  };
  browser.downloads.onChanged.addListener(onChanged);
  browser.downloads.search({ id: downloadId }).then(items => {
    const item = items && items[0];
    if (!item || item.state === 'complete' || item.state === 'interrupted') cleanup();
  }).catch(() => { });
}

function scheduleBlobUrlRevoke(objectUrl, delay = 60000) {
  if (!objectUrl) return;
  setTimeout(() => URL.revokeObjectURL(objectUrl), delay);
}

function waitForBrowserDownloadCompletion(downloadId, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      try { browser.downloads.onChanged.removeListener(onChanged); } catch (e) { }
      try { signal?.removeEventListener('abort', onAbort); } catch (e) { }
    };
    const rejectWithError = (message) => {
      if (settled) return;
      cleanup();
      reject(signal?.aborted ? createAbortError() : new Error(message || 'Browser download interrupted.'));
    };
    const onChanged = (delta) => {
      if (delta.id !== downloadId) return;
      const state = delta.state?.current;
      if (state === 'complete') {
        cleanup();
        resolve();
      } else if (state === 'interrupted') {
        rejectWithError(delta.error?.current);
      }
    };
    const onAbort = () => {
      browser.downloads.cancel(downloadId).catch(() => {});
    };
    browser.downloads.onChanged.addListener(onChanged);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        rejectWithError();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    browser.downloads.search({ id: downloadId }).then(items => {
      if (settled) return;
      const item = items && items[0];
      if (!item) {
        rejectWithError('Browser download not found.');
      } else if (item.state === 'complete') {
        cleanup();
        resolve();
      } else if (item.state === 'interrupted') {
        rejectWithError(item.error);
      }
    }).catch(error => {
      if (settled) return;
      cleanup();
      reject(error);
    });
  });
}

function sessionListToArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }
  return [];
}

function serializeOngoingDownloads() {
  return Array.from(ongoingDownloads.values()).map(entry => {
    const { abortController, ...rest } = entry;
    return rest;
  });
}

async function persistOngoingDownloads() {
  try {
    await browser.storage.session.set({ ongoingDownloadsState: serializeOngoingDownloads() });
  } catch (error) {
    console.warn('Could not persist ongoing downloads state:', error);
  }
}

let persistOngoingTimer = null;
function schedulePersistOngoingDownloads() {
  if (persistOngoingTimer) return;
  persistOngoingTimer = setTimeout(() => {
    persistOngoingTimer = null;
    void persistOngoingDownloads();
  }, 500);
}

async function recoverInterruptedDownloads() {
  try {
    const stored = await browser.storage.session.get(['ongoingDownloadsState', 'pendingPopupState']);
    const entries = Array.isArray(stored.ongoingDownloadsState) ? stored.ongoingDownloadsState : [];
    if (entries.length > 0) {
      const failedRaw = await browser.storage.session.get('failedDownloads');
      const failedDownloads = sessionListToArray(failedRaw?.failedDownloads);
      for (const entry of entries) {
        if (entry?.requestId && !failedDownloads.includes(entry.requestId)) {
          failedDownloads.push(entry.requestId);
        }
      }
      await browser.storage.session.set({ failedDownloads });
      await browser.storage.session.remove('ongoingDownloadsState');
      console.warn('Recovered interrupted downloads after background restart:', entries.length);
    }

    const pending = stored.pendingPopupState;
    if (pending?.requestId && !entries.some(entry => entry?.requestId === pending.requestId)) {
      await browser.storage.session.remove('pendingPopupState');
    }
    if (entries.length > 0) {
      await refreshExtensionBadge();
    }
  } catch (error) {
    console.warn('Could not recover interrupted download state:', error);
  }
}

function registerAbortController(requestId, url) {
  const existing = ongoingDownloads.get(requestId) || {};
  const abortController = new AbortController();
  ongoingDownloads.set(requestId, {
    ...existing,
    requestId,
    url,
    status: 'in-progress',
    abortController
  });
  void persistOngoingDownloads();
  return abortController;
}

async function applySegmentParamOverrides(url) {
  try {
    const urlObj = new URL(url);
    const dirKey = urlObj.origin + urlObj.pathname.substring(0, urlObj.pathname.lastIndexOf('/') + 1);
    const stored = await browser.storage.session.get('segmentParamOverrides');
    const overrides = (stored && stored.segmentParamOverrides) ? stored.segmentParamOverrides : {};
    const matchingDirKey = Object.keys(overrides)
      .filter(key => dirKey.startsWith(key))
      .sort((a, b) => b.length - a.length)[0];
    const overrideForDir = matchingDirKey ? overrides[matchingDirKey] : null;
    let updated = false;

    if (overrideForDir && overrideForDir.extraParams) {
      for (const [key, value] of Object.entries(overrideForDir.extraParams)) {
        if (!urlObj.searchParams.has(key)) {
          urlObj.searchParams.append(key, value);
          updated = true;
          console.debug(`Appended override param ${key}=${value} to media URL:`, urlObj.href);
        }
      }
    }

    if (updated) {
      console.debug('Appended override params to media URL:', urlObj.href);
    }
    return urlObj.href;
  } catch (e) {
    console.debug('Failed to apply media URL param overrides for', url, e);
    return url;
  }
}

/**
 * Tries to fetch from IndexedDB cache first.
 * If missing, falls back to network fetch.
 */
async function fetchWithCache(url, options = {}, skipCache = false, incognito = false) {
  url = await applySegmentParamOverrides(url);

  // Only cacheable GET requests without a body or Range header may reuse the
  // captured response, and private/normal caches must stay partitioned.
  const requestMethod = String(options.method || 'GET').toUpperCase();
  let hasRangeHeader = false;
  if (options.headers) {
    if (typeof options.headers.has === 'function') {
      hasRangeHeader = options.headers.has('range');
    } else {
      hasRangeHeader = Object.keys(options.headers).some(name => name.toLowerCase() === 'range');
    }
  }
  if (requestMethod !== 'GET' || options.body || hasRangeHeader) {
    skipCache = true;
  }

  // The popup computes skipCache from the media-cache / media-cache-private
  // settings for the browsing context the request came from. The background
  // page's own incognito flag is not reliable for private-window requests.
  if (skipCache) {
    console.log("⚡ Bypassing cache for:", url);
    return fetch(url, options);
  }

  const cacheKey = getCacheKey(url, incognito);
  try {
    const db = await openCacheDB();
    const cachedItem = await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_NAME], "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(cacheKey);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    if (cachedItem && cachedItem.data) {
      const cachedHeaders = Array.isArray(cachedItem.headers) ? cachedItem.headers : [];
      const cachedPartialState = getResponsePartialState(cachedItem.status, cachedHeaders);
      if (cachedPartialState.isPartial) {
        console.debug("⚡ Ignoring partial cached response:", url, "status:", cachedItem.status);
      } else {
        console.log("⚡ IndexedDB Cache hit for:", url);
        const responseHeaders = new Headers();

        for (const h of cachedHeaders) {
          responseHeaders.append(h.name, h.value);
        }
        const cachedStatus = Number(cachedItem.status);
        const safeStatus = Number.isInteger(cachedStatus) && cachedStatus >= 200 && cachedStatus <= 599
          ? cachedStatus
          : 200;
        return new Response(cachedItem.data, {
          status: safeStatus,
          statusText: "OK (Cached)",
          headers: responseHeaders
        });
      }
    } else {
      console.log("⚡ IndexedDB Cache miss for:", url);
    }
  } catch (e) {
    console.warn("Cache lookup failed/miss, fetching from network:", e);
  }

  // Fallback to standard network request
  return fetch(url, options);
}
// ----------------------------------------

async function downloadRawMedia(url, fileName, headers, downloadMethod, request, skipCache = false, incognito = false) {
  try {
  const abortController = registerAbortController(request.requestId, url);
  const signal = abortController.signal;
  let headersArr = []
  headers.forEach(h => {
    headersArr.push({ name: h.name, value: h.value });
  });
      handleProgressUpdate({ action: 'updateProgress', percentage: null, requestId: request.requestId, processed: null, total: null }); // Initialize progress
      fileName = sanitizeFileName(fileName);
      const requestMethod = String(request?.method || 'GET').toUpperCase();
      if (downloadMethod === 'browser' && requestMethod !== 'GET' && requestMethod !== 'HEAD') {
        // browser.downloads cannot replay request bodies; use fetch so POST
        // media requests are downloaded correctly.
        downloadMethod = 'fetch';
      }
      if (downloadMethod === 'browser') {
      if (request?.isPartialResponse) {
        throw new Error(browser.i18n.getMessage("partialResponseError"));
      }
      const downloadUrl = await applySegmentParamOverrides(url);
      // Use the browser.downloads API to download the file
      const downloadId = await browser.downloads.download({
        url: downloadUrl,
        filename: fileName,
        headers: headersArr,
        method: requestMethod,
        incognito: incognito
      });
      const entry = ongoingDownloads.get(request.requestId);
      if (entry) {
        ongoingDownloads.set(request.requestId, { ...entry, downloadId });
        schedulePersistOngoingDownloads();
      }
      if (signal.aborted) {
        browser.downloads.cancel(downloadId).catch(() => {});
        throw createAbortError();
      }
      await waitForBrowserDownloadCompletion(downloadId, signal);
      console.log('Media file downloaded:', downloadId);
      await handleDownloadCompletion(request.requestId);
      notifyUi({ action: 'downloadComplete', requestId: request.requestId });
    } else {
      // Use fetch to download the file
      // Get the request headers as an object to spoof the request

      // Send the request by fetching the URL with the appropriate method and headers (referrer can't be set in headers but can be set as a fetch option) so servers will think the request is coming from the same site
      const response = await fetchWithCache(url, {
        method: requestMethod,
        headers: Object.fromEntries(headers.map(h => [h.name, h.value])),
        referrer: getRequestReferer(request),
        body: requestMethod !== 'GET' && requestMethod !== 'HEAD' ? getRequestFetchBody(request) : null,
        signal,
      },
      skipCache, incognito);

      if (!response.ok) {
        throw new Error(`Error downloading media file with fetch: ${response.status}`);
      }

      const partialState = getResponsePartialState(response.status, response.headers);
      if (partialState.isPartial) {
        throw new Error(browser.i18n.getMessage("partialResponseError"));
      }

      // Get the total size from Content-Length header
      const contentLength = parseInt(response.headers.get('content-length') || '0', 10);
      
      // Update loading bar to show determinate progress
        if (contentLength > 0) {
          handleProgressUpdate({ action: 'updateProgress', percentage: 0, requestId: request.requestId, processed: 0, total: contentLength });
        }

      // Read the response body as a stream to track progress
      const reader = response.body.getReader();
      const chunks = [];
      let receivedLength = 0;

      try {
        while (true) {
          if (signal.aborted) {
            throw createAbortError();
          }
          const { done, value } = await reader.read();
          
          if (done) break;
          
          chunks.push(value);
          receivedLength += value.length;
          
          // Update progress bar if we know the total size
          if (contentLength > 0) {
            const progress = receivedLength / contentLength;
            handleProgressUpdate({ action: 'updateProgress', percentage: Math.round(progress * 100), requestId: request.requestId, processed: receivedLength, total: contentLength });
          }
        }
      } catch (error) {
        reader.cancel();
        throw new Error(`Error reading response stream: ${error.message}`);
      }

      if (contentLength > 0 && receivedLength < contentLength) {
        throw new Error(browser.i18n.getMessage("incompleteDownloadError"));
      }

      // Create a blob from the chunks and trigger a download
      const blob = new Blob(chunks);
      
      // For Android with fetch method, queue the download instead of triggering immediately
      if (await isAndroid() && downloadMethod === 'fetch') {
        await queueAndroidDownload(blob, fileName, request.requestId);
        notifyUi({ action: 'downloadComplete', requestId: request.requestId });
        await handleDownloadCompletion(request.requestId);
        return;
      }
      
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      console.log('Media file downloaded:', blobUrl);
      scheduleBlobUrlRevoke(blobUrl); // Clean up the blob URL after the browser has read it
      notifyUi({ action: 'downloadComplete', requestId: request.requestId });
      await handleDownloadCompletion(request.requestId);
    }
  } catch (e) {
    if (isAbortError(e)) {
      notifyUi({ action: 'downloadCancelled', requestId: request.requestId });
      await handleDownloadCompletion(request.requestId, false, true);
      throw new Error('DOWNLOAD_CANCELLED');
    }
    console.error("Error during raw media download:", e);
    notifyUi({ action: 'downloadFailed', requestId: request.requestId, message: e.message || String(e) });
    await handleDownloadCompletion(request.requestId, true);
    throw e; // Re-throw to allow popup.js to handle it as well
  }
}

/**
 * Downloads and converts an M3U8 stream to an MP4 file for offline use.
 * Uses either browser.downloads API or fetch depending on the download method.
 * Most of the code here is chatGPT so good luck finding out what it does lol (ㆆ_ㆆ)
 * @params {String} m3u8Url - The URL of the M3U8 manifest to download.
 * @params {String} fileName - The name of the file to save the downloaded content as.
 * @params {Array} headers - The headers to include in the request. The headers forbidden by fetch like Sec-* should be omitted from this array before calling this function.
 * @params {String} downloadMethod - The method to use for downloading. Either "browser" to use browser.downloads API or "fetch" to use fetch and create a blob URL.
 * @params {Object} request - The request object containing the request details.
 */
async function downloadM3U8Offline(m3u8Url, fileName, headers, downloadMethod, request, skipCache = false, incognito = false) {
  try {
    const abortController = registerAbortController(request.requestId, m3u8Url);
    const signal = abortController.signal;
    // Add the current download to the ongoingDownloads map
    handleProgressUpdate({ action: 'updateProgress', percentage: null, requestId: request.requestId, processed: null, total: null }); // Initialize progress
    const getText = async (url) => {
      const fetchOptions = {
        headers: Object.fromEntries(headers.map(h => [h.name, h.value])),
        referrer: getRequestReferer(request) || "",
        signal
      };
      // A captured manifest request can use a non-GET method. Only replay it
      // for the original playlist URL; variant playlists and segments are
      // separate subresources and must be requested with GET.
      if (url === m3u8Url && request.method && request.method !== 'GET') {
        fetchOptions.method = request.method;
        fetchOptions.body = getRequestFetchBody(request);
      }
      const res = await fetchWithCache(url, fetchOptions, skipCache, incognito);
      if (!res.ok) {
        throw new Error(`Failed to fetch playlist ${url}: ${res.status}`);
      }
      return { text: await res.text(), url: res.url || url };
    };

    const manifestResult = await getText(m3u8Url);
    const m3u8Text = manifestResult.text;
    const m3u8FinalUrl = manifestResult.url || m3u8Url;
    const isMasterPlaylist = m3u8Text.includes("#EXT-X-STREAM-INF");

    let videoUrl = m3u8Url;
    let videoUrls = [m3u8Url];
    let audioUrl = null;
    let audioUrls = [];

    if (isMasterPlaylist) {
      const lines = m3u8Text.split("\n");
      const base = getDirectoryUrl(m3u8FinalUrl);

      const selectedTracks = await selectStreamVariant(lines, base, {
        headers: Object.fromEntries(headers.map(h => [h.name, h.value])),
        referrer: getRequestReferer(request),
        signal,
        requestId: request.requestId,
        url: m3u8Url,
        incognito
      }, skipCache);
      if (!selectedTracks) {
        //User canceled the variant selection, abort the download
        throw new Error("Download aborted by user during stream variant selection.");
      }
      const selectedVideoTracks = selectedTracks.filter(track => track.type === 'video');
      const selectedAudioTracks = selectedTracks.filter(track => track.type === 'audio');
      const invalidTrack = selectedTracks.find(track => !track.uri);
      if (invalidTrack) {
        throw new Error('The selected M3U8 track did not include a valid playlist URL.');
      }
      videoUrls = selectedVideoTracks.map(track => ({
        url: new URL(track.uri, base).href,
        name: track.name,
        bandwidth: track.bandwidth
      }));
      videoUrl = videoUrls[0]?.url || null;
      audioUrls = selectedAudioTracks.map(track => ({
        url: new URL(track.uri, base).href,
        name: track.name,
        language: track.language,
        bandwidth: track.bandwidth
      }));
      audioUrl = audioUrls[0]?.url || null;
      if (!videoUrl && !audioUrls.length) {
        notifyUi({ action: 'downloadComplete', requestId: request.requestId });
        await handleDownloadCompletion(request.requestId);
        return;
      }
    }
    if (audioUrl) {
      // Display a snackbar message informing the user about the separate audio stream
      notifyUi({ action: 'showAudioStreamSnackbar', requestId: request.requestId });
    }

    async function downloadSegments(playlistUrl) {
      const playlistResult = await getText(playlistUrl);
      const playlistText = playlistResult.text;
      const playlistFinalUrl = playlistResult.url || playlistUrl;
      const rawLines = playlistText.split(/\r?\n/);

      // Helpers for subresource fetch options (keys, init maps, segments).
      // These are always GET requests even if the manifest was captured via
      // POST; replaying the manifest method/body would break them.
      const fetchOpts = {
        headers: Object.fromEntries(headers.map(h => [h.name, h.value])),
        referrer: getRequestReferer(request),
        signal
      };

      const fetchHlsResource = async (url, byteRange = null) => {
        if (!byteRange) {
          return fetchWithCache(url, fetchOpts, skipCache, incognito);
        }
        const rangeHeaders = {
          ...fetchOpts.headers,
          Range: `bytes=${byteRange.start}-${byteRange.end}`
        };
        const res = await fetchWithCache(url, {
          headers: rangeHeaders,
          referrer: fetchOpts.referrer,
          signal
        }, true, incognito);
        if (!res.ok) return res;
        let buffer = await res.arrayBuffer();
        if (res.status !== 206) {
          if (buffer.byteLength >= byteRange.end + 1) {
            buffer = buffer.slice(byteRange.start, byteRange.end + 1);
          } else if (!(byteRange.start === 0 && buffer.byteLength === byteRange.length)) {
            throw new Error(`Server ignored Range request for HLS resource ${url}.`);
          }
        }
        if (buffer.byteLength < byteRange.length) {
          throw new Error(`Incomplete HLS byte range for ${url}.`);
        }
        return new Response(buffer, {
          status: res.status === 206 ? 206 : 200,
          headers: new Headers(res.headers)
        });
      };

      // parse media-sequence if present; scan the whole playlist so a
      // SAMPLE-AES key is found regardless of tag order.
      let mediaSeq = 0;
      let hasDRM = false;
      let drmAbort = false;
      for (const l of rawLines) {
        if (/^#EXT-X-KEY:/i.test(l)) {
          const attrs = parseM3U8Attributes(l);
          const method = String(attrs.METHOD || '').trim().toUpperCase();
          if (method.includes("SAMPLE-AES")) {
            hasDRM = true;
          }
        }
        const m = l.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/);
        if (m) { mediaSeq = parseInt(m[1], 10); }
      }

      if (hasDRM) {
        if (signal.aborted) throw createAbortError();
        const promptResult = await requestPopupPrompt(request.requestId, {
          type: 'drmWarning',
          requestId: request.requestId,
          url: playlistUrl
        }, {
          action: 'promptDRMWarning',
          requestId: request.requestId,
          url: playlistUrl
        });

        drmAbort = !(promptResult && promptResult.continue);
      }

      if (drmAbort) {
        throw new Error("Download aborted by user due to DRM protection.");
      }

      // Build ordered list of playlist "items" so we can process sequentially
      const items = []; // {type: 'key'|'map'|'segment', ...}
      const lastByteRangeEndByUri = new Map();
      const parseByteRange = (value, uri) => {
        const match = /^(\d+)(?:@(\d+))?$/.exec(String(value || '').trim());
        if (!match) return null;
        const length = Number(match[1]);
        if (!Number.isFinite(length) || length <= 0) return null;
        let start;
        if (match[2] !== undefined) {
          start = Number(match[2]);
        } else {
          start = lastByteRangeEndByUri.get(uri) || 0;
        }
        if (!Number.isFinite(start) || start < 0) return null;
        const end = start + length - 1;
        lastByteRangeEndByUri.set(uri, end + 1);
        return { start, end, length };
      };

      let pendingByteRange = null;
      for (let i = 0; i < rawLines.length; i++) {
        const line = rawLines[i].trim();
        if (!line) continue;

        if (line.startsWith('#EXT-X-BYTERANGE:')) {
          pendingByteRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
          continue;
        }
        if (line.startsWith('#EXT-X-KEY')) {
          // capture the full line for attribute parsing later
          items.push({ type: 'key', raw: line });
        } else if (line.startsWith('#EXT-X-MAP')) {
          const attrs = parseM3U8Attributes(line);
          if (!attrs.URI) continue;
          const mapHref = new URL(attrs.URI, playlistFinalUrl).href;
          const byteRange = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, mapHref) : null;
          items.push({ type: 'map', uri: mapHref, byteRange });
        } else if (line.startsWith('#')) {
          // other tags ignored here
          continue;
        } else {
          // segment URI line
          const uri = new URL(line, playlistFinalUrl).href;
          const byteRange = pendingByteRange ? parseByteRange(pendingByteRange, uri) : null;
          pendingByteRange = null;
          items.push({ type: 'segment', uri, rawUri: line, byteRange });
        }
      }

      const segCount = items.filter(it => it.type === 'segment').length;

      const parts = [];
      let container = null; // 'fmp4' | 'ts' | 'unknown'

      // encryption state
      let currentKeyBuffer = null;   // ArrayBuffer containing 16 raw bytes
      let currentKeyUri = null;      // string
      let currentKeyIV = null;       // Uint8Array(16) or null

      // segment-based sequence for IV when not provided in EXT-X-KEY
      let processedSegmentIndex = 0; // counts only segments (for IV calc)

      // utility: build 16-byte IV where last 8 bytes are the sequence number (big-endian)
      function makeSequenceIV(seq) {
        const iv = new Uint8Array(16);
        const dv = new DataView(iv.buffer);
        // prefer setBigUint64 if available for clarity/precision
        if (typeof dv.setBigUint64 === 'function') {
          try {
            dv.setBigUint64(8, BigInt(seq), false); // big-endian, offset 8
          } catch (e) {
            // fallback below
            const high = Math.floor(seq / 0x100000000);
            const low = seq >>> 0;
            dv.setUint32(8, high, false);
            dv.setUint32(12, low, false);
          }
        } else {
          const high = Math.floor(seq / 0x100000000);
          const low = seq >>> 0;
          dv.setUint32(8, high, false);  // bytes 8..11
          dv.setUint32(12, low, false);  // bytes 12..15
        }
        return iv;
      }

      // small util: decode key response robustly (raw 16 bytes / base64 / hex)
      async function fetchAndDecodeKey(keyHref, fetchOpts) {
        const res = await fetchWithCache(keyHref, fetchOpts, skipCache, incognito);
        if (!res.ok) {
          throw new Error(`Failed to fetch HLS key ${keyHref}: ${res.status}`);
        }
        const ab = await res.arrayBuffer();

        // 1. If it's exactly 16 bytes, it's the raw key
        if (ab.byteLength === 16) return ab;

        // 2. Otherwise, treat as text to check for Hex or Base64
        const text = new TextDecoder().decode(ab).trim().replace(/^"(.*)"$/, '$1').trim();

        // Try Hex (32 hex chars)
        if (/^[0-9a-fA-F]{32}$/.test(text)) {
          const u = new Uint8Array(16);
          for (let i = 0; i < 16; i++) u[i] = parseInt(text.substr(i * 2, 2), 16);
          return u.buffer;
        }

        // Try Base64 (A 16-byte key is 24 chars in Base64 including padding)
        if (text.length >= 22 && text.length <= 24) {
          try {
            const bin = atob(text);
            const u = Uint8Array.from(bin, c => c.charCodeAt(0));
            if (u.byteLength === 16) return u.buffer;
          } catch (e) { }
        }

        throw new Error(`Invalid key length: ${ab.byteLength} bytes. Expected 16.`);
      }

      // Decrypt helper (defensive: accept Uint8Array or ArrayBuffer)
      async function decryptSegment(encryptedBuffer, keyBuffer, iv) {
        const cryptoKey = await crypto.subtle.importKey(
          "raw",
          keyBuffer,
          { name: "AES-CBC" },
          false,
          ["decrypt"]
        );

        try {
          const decrypted = await crypto.subtle.decrypt(
            { name: "AES-CBC", iv },
            cryptoKey,
            encryptedBuffer
          );
          return new Uint8Array(decrypted);
        } catch (e) {
          // If decryption fails here, the Key or IV is almost certainly wrong
          throw new Error(`WebCrypto Decrypt Failed. Check if the key/IV is correct for this segment.`);
        }
      }

      // process items sequentially
      for (let idx = 0; idx < items.length; idx++) {
        if (signal.aborted) {
          throw createAbortError();
        }
        const it = items[idx];

        if (it.type === 'key') {
          const attrs = parseM3U8Attributes(it.raw);
          const method = String(attrs.METHOD || '').trim().toUpperCase();
          const keyUri = attrs.URI || '';

          if (!method || method === 'NONE') {
            currentKeyBuffer = null;
            currentKeyUri = null;
            currentKeyIV = null;
            continue;
          }

          if (method === 'AES-128') {
            if (!keyUri) {
              throw new Error('AES-128 key line without URI');
            }
            const keyHref = new URL(keyUri, playlistFinalUrl).href;

            // parse IV if present
            if (attrs.IV) {
              let ivHex = String(attrs.IV).trim().replace(/^0x/i, '');
              if (!/^[0-9a-fA-F]+$/.test(ivHex)) {
                throw new Error('Invalid AES-128 IV in HLS key line');
              }
              ivHex = ivHex.padStart(32, '0');
              if (ivHex.length !== 32) {
                throw new Error('Invalid AES-128 IV length in HLS key line');
              }
              const ivBytes = new Uint8Array(16);
              for (let i = 0; i < 16; i++) {
                ivBytes[i] = parseInt(ivHex.substr(i * 2, 2), 16);
              }
              currentKeyIV = ivBytes;
            } else {
              currentKeyIV = null; // use sequence-derived IV for segments when needed
            }

            // Only fetch key if URI changed (key rotation)
            if (keyHref !== currentKeyUri || !currentKeyBuffer) {
              currentKeyBuffer = await fetchAndDecodeKey(keyHref, fetchOpts);
              currentKeyUri = keyHref;
            }
            continue;
          }

          if (method.startsWith('SAMPLE-AES')) {
            // DRM was already surfaced to the user; do not attempt AES-CBC
            // decryption on sample-encrypted fragments.
            currentKeyBuffer = null;
            currentKeyUri = null;
            currentKeyIV = null;
            continue;
          }

          throw new Error(`Unsupported HLS encryption method: ${method}`);
        }

        if (it.type === 'map') {
          const mapHref = it.uri;
          if (!mapHref) continue;

          const mapRes = await fetchHlsResource(mapHref, it.byteRange);
          if (!mapRes.ok) {
            throw new Error(`Failed to fetch HLS init segment ${mapHref}: ${mapRes.status}`);
          }
          let mapData = new Uint8Array(await mapRes.arrayBuffer());

          // determine container from map if not set
          if (!container) {
            const ct = (mapRes.headers.get && mapRes.headers.get('content-type') || '').toLowerCase();
            if (ct.includes('mp4') || ct.includes('iso') || ct.includes('fmp4')) container = 'fmp4';
            else {
              const hdr = String.fromCharCode(...mapData.slice(4, 8));
              if (hdr === 'ftyp' || hdr === 'styp') container = 'fmp4';
            }
          }

          // decrypt map if key active
          if (currentKeyBuffer) {
            // build IV for map: if currentKeyIV provided, use it; else IV for init per spec usually sequence "0"
            const iv = currentKeyIV
              ? currentKeyIV
              : makeSequenceIV(0); // use sequence 0 for initial map when IV not present

            mapData = await decryptSegment(mapData, currentKeyBuffer, iv);
          }

          parts.push(mapData);
          // mark container as fmp4 (init -> fmp4)
          container = container || 'fmp4';
          continue;
        }

        if (it.type === 'segment') {
          // fetch the segment
          const res = await fetchHlsResource(it.uri, it.byteRange);
          if (!res.ok) {
            throw new Error(`Failed to fetch HLS segment ${it.uri}: ${res.status}`);
          }
          let arr = new Uint8Array(await res.arrayBuffer());

          // container detection from first segment if unknown
          if (!container && processedSegmentIndex === 0) {
            const ct = (res.headers.get && res.headers.get('content-type') || '').toLowerCase();
            if (ct.includes('mp4') || ct.includes('iso') || ct.includes('fmp4')) container = 'fmp4';
            else if (arr[0] === 0x47) container = 'ts';
            else {
              const hdr = String.fromCharCode(...arr.slice(4, 8));
              if (hdr === 'ftyp' || hdr === 'styp') container = 'fmp4';
              else container = 'unknown';
            }
          }

          // decrypt only if we currently have a key
          if (currentKeyBuffer) {
            // determine IV: currentKeyIV or sequence-based (mediaSeq + processedSegmentIndex)
            // The first segment's media sequence number is mediaSeq itself.
            const seq = mediaSeq + processedSegmentIndex;
            const iv = currentKeyIV
              ? currentKeyIV
              : makeSequenceIV(seq);

            try {
              arr = await decryptSegment(arr, currentKeyBuffer, iv);
            } catch (e) {
              throw new Error(`Decryption failed for segment ${it.uri}: ${e.message || e}`);
            }
          }

          parts.push(arr);
          processedSegmentIndex++;

          // update progress
          globalProcessedSegments++;
          handleProgressUpdate({ action: 'updateProgress', percentage: Math.round((globalProcessedSegments / globalTotalSegments) * 100), requestId: request.requestId, processed: globalProcessedSegments, total: globalTotalSegments });

          continue;
        }
      } // end for items

      // create final blob and extension
      if (container === 'fmp4') {
        const finalBlob = new Blob(parts, { type: "video/mp4" });
        return { blob: finalBlob, ext: '.mp4' };
      } else {
        const finalBlob = new Blob(parts, { type: "video/mp2t" });
        return { blob: finalBlob, ext: '.ts' };
      }
    }

    async function countSegments(playlistUrl) {
      const { text } = await getText(playlistUrl);
      return text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')).length;
    }

    let globalTotalSegments = 0;
    let globalProcessedSegments = 0;


    // Count segments first
    for (const videoTrack of videoUrls) {
      globalTotalSegments += await countSegments(typeof videoTrack === 'string' ? videoTrack : videoTrack.url);
    }

    if (audioUrls.length) {
      for (const audioTrack of audioUrls) {
        globalTotalSegments += await countSegments(audioTrack.url);
      }
    }

    // Then download video
    const downloadedTracks = [];
    for (const [index, videoTrack] of videoUrls.entries()) {
      const videoResult = await downloadSegments(typeof videoTrack === 'string' ? videoTrack : videoTrack.url);
      downloadedTracks.push({ ...videoResult, type: 'video', name: videoTrack.name, bandwidth: videoTrack.bandwidth, index });
    }
    const baseFileName = sanitizeFileName(fileName);
    const getTrackSuffix = (track, index) => {
      if (track.name) return `_${sanitizeFileName(track.name)}`;
      if (track.bandwidth) return `_${Math.round(track.bandwidth / 1000)}kbps`;
      return `_track${index + 1}`;
    };

    // For Android with fetch method, queue the download instead of triggering immediately
    if (await isAndroid() && downloadMethod === 'fetch') {
      for (const track of downloadedTracks) {
        const suffix = downloadedTracks.length > 1 ? getTrackSuffix(track, track.index) : '';
        const safeSuffix = suffix ? sanitizeFileName(suffix) : '';
        await queueAndroidDownload(track.blob, `${baseFileName}${track.type === 'video' ? '_video' : '_audio'}${safeSuffix}${track.ext}`, request.requestId);
      }
      for (const [index, audioTrack] of audioUrls.entries()) {
        const audioResult = await downloadSegments(audioTrack.url);
        const suffix = audioTrack.name ? `_${sanitizeFileName(audioTrack.name)}` : audioTrack.bandwidth ? `_${Math.round(audioTrack.bandwidth / 1000)}kbps` : `_track${index + 1}`;
        await queueAndroidDownload(audioResult.blob, `${baseFileName}_audio${suffix}${audioResult.ext}`, request.requestId);
      }
      
      notifyUi({ action: 'downloadComplete', requestId: request.requestId });
      await handleDownloadCompletion(request.requestId);
      return;
    }

    for (const track of downloadedTracks) {
      const objectUrl = URL.createObjectURL(track.blob);
      const suffix = downloadedTracks.length > 1 ? getTrackSuffix(track, track.index) : '';
      const safeSuffix = suffix ? sanitizeFileName(suffix) : '';
      const filename = `${baseFileName}${audioUrls.length ? '_video' : ''}${safeSuffix}${track.ext}`;
      if (downloadMethod === "browser") {
        const downloadId = await browser.downloads.download({ url: objectUrl, filename, incognito });
        revokeBlobUrlWhenDownloadEnds(downloadId, objectUrl);
      } else {
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        scheduleBlobUrlRevoke(objectUrl);
      }
    }


    if (audioUrls.length) {
      const snackbar = document.createElement('mdui-snackbar');
      snackbar.setAttribute('open', true);
      snackbar.setAttribute('timeout', 10000);
      snackbar.textContent = browser.i18n.getMessage("downloadingAudioSnackbar")
      document.body.appendChild(snackbar);
      snackbar.addEventListener('close', () => {
        snackbar.remove();
      });
      const audioFiles = [];
      for (const [index, audioTrack] of audioUrls.entries()) {
        const audioResult = await downloadSegments(audioTrack.url);
        const suffix = audioTrack.name ? `_${sanitizeFileName(audioTrack.name)}` : audioTrack.bandwidth ? `_${Math.round(audioTrack.bandwidth / 1000)}kbps` : `_track${index + 1}`;
        const filename = `${baseFileName}_audio${suffix}${audioResult.ext}`;
        const audioBlobUrl = URL.createObjectURL(audioResult.blob);
        if (downloadMethod === "browser") {
          const downloadId = await browser.downloads.download({ url: audioBlobUrl, filename, incognito });
          revokeBlobUrlWhenDownloadEnds(downloadId, audioBlobUrl);
        } else {
          const audioAnchor = document.createElement("a");
          audioAnchor.href = audioBlobUrl;
          audioAnchor.download = filename;
          document.body.appendChild(audioAnchor);
          audioAnchor.click();
          document.body.removeChild(audioAnchor);
          scheduleBlobUrlRevoke(audioBlobUrl);
        }
        audioFiles.push(filename);
      }
      if (downloadedTracks.length) {
        notifyUi({
          action: 'showSplitDownloadDialog',
          requestId: request.requestId,
          baseName: baseFileName,
          videoFiles: downloadedTracks.map(track => `${baseFileName}_video${downloadedTracks.length > 1 ? getTrackSuffix(track, track.index) : ''}${track.ext}`),
          audioFiles,
          mpdUrl: m3u8Url,
          downloadMethod: downloadMethod
        });
      }
    }
    notifyUi({ action: 'downloadComplete', requestId: request.requestId });
    await handleDownloadCompletion(request.requestId);
  } catch (e) {
    if (isAbortError(e)) {
      notifyUi({ action: 'downloadCancelled', requestId: request.requestId });
      await handleDownloadCompletion(request.requestId, false, true);
      throw new Error('DOWNLOAD_CANCELLED');
    }
    console.error("Error during M3U8 offline download:", e);
    notifyUi({ action: 'downloadFailed', requestId: request.requestId, message: e.message || String(e) });
    await handleDownloadCompletion(request.requestId, true);
    throw e; // Re-throw to allow popup.js to handle it as well
  }
}


/*
  * Selects a stream variant from an m3u8 manifest.
  * If only one variant is available, it returns that variant.
  * If multiple variants are available, it prompts the user to select one based on their preference (highest, lowest, or manual selection).
  * @param {Array<String>} playlistLines - The lines of the m3u8 playlist.
  * @param {String} baseUrl - The base URL for relative URIs in the playlist.
  * @return {Promise<Object>} - A promise that resolves to the selected stream variant object containing bandwidth, resolution, and URI.
*/
async function selectStreamVariant(playlistLines, baseUrl, options = {}, skipCache = false) {
  const variants = [];
  const audioGroups = new Map();
  for (const line of playlistLines) {
    if (!line.startsWith('#EXT-X-MEDIA:') || !line.includes('TYPE=AUDIO')) continue;
    const attrs = parseM3U8Attributes(line);
    const groupId = attrs['GROUP-ID'];
    if (!groupId) continue;

    if (!audioGroups.has(groupId)) {
      audioGroups.set(groupId, []);
    }
    audioGroups.get(groupId).push({
      name: attrs.NAME || null,
      language: attrs.LANGUAGE || null,
      uri: attrs.URI || null,
      bandwidth: parseInt(attrs.BANDWIDTH || '0', 10),
      isDefault: String(attrs.DEFAULT || '').toUpperCase() === 'YES'
    });
  }

  for (let i = 0; i < playlistLines.length; i++) {
    if (playlistLines[i].startsWith("#EXT-X-STREAM-INF")) {
      const attrs = parseM3U8Attributes(playlistLines[i]);
      const bwMatch = playlistLines[i].match(/BANDWIDTH=(\d+)/);
      const resMatch = playlistLines[i].match(/RESOLUTION=(\d+x\d+)/);
      const bandwidth = bwMatch ? parseInt(bwMatch[1]) : 0;
      const resolution = resMatch ? resMatch[1] : "unknown";
      const uri = (playlistLines[i + 1] || '').trim();
      if (!uri) continue;
      const audioGroupTracks = attrs.AUDIO ? (audioGroups.get(attrs.AUDIO) || []) : [];
      const selectedAudioTrack = audioGroupTracks.find(t => t.isDefault) || audioGroupTracks[0] || null;
      variants.push({
        bandwidth,
        resolution,
        uri: new URL(uri, baseUrl).href,
        name: attrs.NAME || null,
        language: attrs.LANGUAGE || null,
        audioName: selectedAudioTrack?.name || null,
        audioLanguage: selectedAudioTrack?.language || null
      });
    }
  }

  // Fetch duration for each variant to estimate size
  await Promise.all(variants.map(async (variant) => {
    try {
      const res = await fetchWithCache(variant.uri, options, skipCache, !!options.incognito);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const text = await res.text();
      const duration = text.split('\n')
        .filter(line => line.startsWith("#EXTINF:"))
        .map(line => parseFloat(line.replace("#EXTINF:", "")))
        .reduce((sum, dur) => sum + dur, 0); // total seconds

      const estimatedSize = (variant.bandwidth * duration) / 8; // bytes
      variant.estimatedSize = estimatedSize;
      variant.duration = duration;
    } catch (e) {
      if (isAbortError(e) || options.signal?.aborted) {
        throw e;
      }
      console.warn("Could not fetch duration for", variant.uri);
      variant.estimatedSize = null;
    }
  }));

  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const audioTracks = Array.from(audioGroups.values()).flat().filter(track => track.uri);
  variants.audioTracks = audioTracks;

  // If there is only one selectable track, avoid prompting.
  if (variants.length === 1 && audioTracks.length <= 1) {
    return [
      { ...variants[0], type: 'video' },
      ...audioTracks.map(track => ({ ...track, type: 'audio' }))
    ];
  }

  const preference = (await browser.storage.local.get("stream-quality").then((result) => result["stream-quality"]));
  if (preference === "highest" || preference === "lowest") {
    if (!variants.length) return null;
    const chosenVariant = preference === "highest"
      ? variants.reduce((a, b) => (a.bandwidth > b.bandwidth ? a : b))
      : variants.reduce((a, b) => (a.bandwidth < b.bandwidth ? a : b));
    // Keep the default audio track for each audio group; dropping audio
    // here would silently download a mute stream when a separate audio
    // rendition exists.
    const chosenAudioTracks = [];
    for (const group of audioGroups.values()) {
      const defaultTrack = group.find(track => track.uri && track.isDefault) || group.find(track => track.uri);
      if (defaultTrack) {
        chosenAudioTracks.push({ ...defaultTrack, type: 'audio' });
      }
    }
    return [{ ...chosenVariant, type: 'video' }, ...chosenAudioTracks];
  }

  const requestId = options.requestId;
  if (!requestId) return null;
  if (options.signal?.aborted) {
    throw createAbortError();
  }

  const promptUrl = options.url || baseUrl;
  const selectedVideoResult = await requestPopupPrompt(requestId, {
    type: 'streamVideoTracks',
    requestId,
    url: promptUrl,
    variants
  }, {
    action: 'promptStreamVariant',
    trackType: 'video',
    variants,
    requestId,
    url: promptUrl
  });

  if (!selectedVideoResult || !Array.isArray(selectedVideoResult.selectedTracks) || selectedVideoResult.selectedTracks.length === 0) {
    return null;
  }

  let selectedAudioTracks = [];
  if (audioTracks.length > 1) {
    const selectedAudioResult = await requestPopupPrompt(requestId, {
      type: 'streamAudioTracks',
      requestId,
      url: promptUrl,
      audioTracks
    }, {
      action: 'promptStreamVariant',
      trackType: 'audio',
      audioTracks,
      requestId,
      url: promptUrl
    });
    if (!selectedAudioResult || !Array.isArray(selectedAudioResult.selectedTracks)) {
      return null;
    }
    selectedAudioTracks = selectedAudioResult.selectedTracks;
  } else if (audioTracks.length === 1) {
    selectedAudioTracks = [{ ...audioTracks[0], type: 'audio' }];
  }

  return [...selectedVideoResult.selectedTracks, ...selectedAudioTracks];
}


/**
 * Download a DASH (.mpd) stream offline + all segments (audio + one chosen video),
 * packaged into a ZIP so VLC can play it locally from the unzipped folder.
 *
 * Dependencies:
 *   - Client-zip (https://github.com/Touffy/client-zip) must be loaded in advance.
 *
 * @param {String} mpdUrl
 * @param {Array<{name:string,value:string}>} headers
 * @param {String} downloadMethod   – (ignored here; always uses fetch)
 * @param {Object} request          – the single request object (requests[url][selectedSizeIndex])
 */
async function downloadMPDOffline(mpdUrl, fileName, headers, downloadMethod, request, skipCache = false, incognito = false) {
  try {
    const abortController = registerAbortController(request.requestId, mpdUrl);
    const signal = abortController.signal;
    const requestHeaders = [...headers];
    const referer = getRequestReferer(request);
    if (referer && !requestHeaders.some(h => h.name.toLowerCase() === "referer")) {
      requestHeaders.push({ name: "Referer", value: referer });
    }
    const browserDownloadHeaders = requestHeaders.map(h => ({ name: h.name, value: h.value }));
    // --- Helpers
    function sanitizeZipPath(originalPath) {
      if (!originalPath || typeof originalPath !== "string") return originalPath || "";
      let pathValue = originalPath;
      if (/^https?:\/\//i.test(pathValue) || /^\/\//i.test(pathValue)) {
        try {
          const parsed = new URL(pathValue, "http://example.invalid");
          pathValue = parsed.pathname || parsed.hostname;
        } catch (e) {
          pathValue = pathValue.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
        }
      } else {
        pathValue = pathValue.split(/[?#]/, 1)[0];
      }
      const parts = String(pathValue).split(/[\\/]+/);
      const out = [];
      for (let i = 0; i < parts.length; i++) {
        let seg = parts[i];
        if (!seg || seg === ".") continue;
        if (seg === "..") {
          if (out.length > 0) out.pop();
          continue;
        }
        // Drop drive prefixes/UNC roots and characters invalid on Windows/ZIP
        // extractors so a manifest cannot produce Zip Slip entries.
        seg = seg.replace(/^[A-Za-z]:/, "");
        seg = seg.replace(/[<>:"|?*\x00-\x1F]/g, "_").trim();
        seg = seg.replace(/[. ]+$/g, "");
        if (!seg || seg === "." || seg === "..") continue;
        out.push(seg);
      }
      if (out.length === 0) {
        let fallback = String(pathValue).split(/[\\/]/).filter(Boolean).slice(-1)[0] || "file";
        fallback = fallback.replace(/^[A-Za-z]:/, "").replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").trim();
        fallback = fallback.replace(/[. ]+$/g, "");
        if (!fallback || fallback === "." || fallback === "..") return "file";
        return fallback;
      }
      return out.join("/");
    }

    function getRepresentationZipPrefix(rep) {
      return `rep_${sanitizeFileName(String(rep?.id || "unknown"))}/`;
    }

    function sanitizeRepresentationZipPath(rep, rawPath) {
      return sanitizeZipPath(`${getRepresentationZipPrefix(rep)}${sanitizeZipPath(String(rawPath || ""))}`);
    }

    // Fetch MPD manifest
    const manifestFetchOptions = {
      method: request.method,
      headers: Object.fromEntries(requestHeaders.map(h => [h.name, h.value])),
      referrer: referer || "",
      body: request.method && request.method !== 'GET' ? getRequestFetchBody(request) : null,
      signal,
    };
    const manifestUrl = await applySegmentParamOverrides(mpdUrl);
    const resp = downloadMethod === "browser"
      ? await fetch(manifestUrl, manifestFetchOptions)
      : await fetchWithCache(mpdUrl, manifestFetchOptions, skipCache, incognito);
    if (!resp.ok) throw new Error(`Failed to fetch MPD manifest: ${resp.status}.`);
    let mpdXmlText = await resp.text();
    const mpdFinalUrl = resp.url || mpdUrl;

    // Parse MPD
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(mpdXmlText, "application/xml");
    const NS = xmlDoc.documentElement.namespaceURI || "urn:mpeg:dash:schema:mpd:2011";

    const hasDRM = !!xmlDoc.getElementsByTagNameNS(NS, "ContentProtection").length;
    let drmAbort = false;
    if (hasDRM) {
      if (signal.aborted) throw createAbortError();
      const promptResult = await requestPopupPrompt(request.requestId, {
        type: 'drmWarning',
        requestId: request.requestId,
        url: mpdUrl
      }, {
        action: 'promptDRMWarning',
        requestId: request.requestId,
        url: mpdUrl
      });

      drmAbort = !(promptResult && promptResult.continue);
    }

    if (drmAbort) {
      throw new Error("Download aborted by user due to DRM protection.");
    }

    // Locate Period
    const periodList = xmlDoc.getElementsByTagNameNS(NS, "Period");
    if (!periodList || periodList.length === 0) throw new Error("MPD has no Period entry.");
    if (periodList.length > 1) throw new Error("Multi-period MPD is not supported yet.");
    const period = periodList[0];
    const mpdBase = getDirectoryUrl(mpdFinalUrl);

    // Derive baseURL for ZIP entries
    let baseURLNode = Array.from(period.children).find(node => node.namespaceURI === NS && node.localName === "BaseURL");
    let baseURLForZip = baseURLNode ? baseURLNode.textContent.trim() : "";
    if (baseURLForZip) {
      try {
        if (/^(?:https?:)?\/\//i.test(baseURLForZip)) {
          baseURLForZip = new URL(baseURLForZip, mpdFinalUrl).pathname;
        }
        baseURLForZip = sanitizeZipPath(baseURLForZip);
      } catch (e) {
        baseURLForZip = "";
      }
    }
    if (baseURLForZip && !baseURLForZip.endsWith("/")) baseURLForZip += "/";

    // Collect AdaptationSets
    const allSets = Array.from(period.getElementsByTagNameNS(NS, "AdaptationSet"));
    const adaptationSets = allSets.filter(asNode => {
      const mimeType = asNode.getAttribute("mimeType")?.toLowerCase() || "";
      const contentType = asNode.getAttribute("contentType")?.toLowerCase() || "";
      if (mimeType.startsWith("audio/") || mimeType.startsWith("video/")) return true;
      if (contentType === "audio" || contentType === "video") return true;
      const reps = asNode.getElementsByTagNameNS(NS, "Representation");
      for (let i = 0; i < reps.length; i++) {
        const rm = reps[i].getAttribute("mimeType")?.toLowerCase() || "";
        if (rm.startsWith("audio/") || rm.startsWith("video/")) return true;
      }
      return false;
    });
    if (adaptationSets.length === 0) throw new Error("MPD’s Period has no AdaptationSet for audio/video.");

    // Normalize adaptation sets
    const parsedAdaptations = adaptationSets.map(asNode => {
      const declaredType = asNode.getAttribute("contentType");
      let contentType;
      if (declaredType === "video" || declaredType === "audio") contentType = declaredType;
      else {
        const mimeType = asNode.getAttribute("mimeType")?.toLowerCase() || "";
        if (mimeType.startsWith("video/") || mimeType.startsWith("audio/")) contentType = mimeType.startsWith("video/") ? "video" : "audio";
        else {
          const reps = asNode.getElementsByTagNameNS(NS, "Representation");
          if (reps.length > 0) {
            const repMimeType = reps[0].getAttribute("mimeType")?.toLowerCase() || "";
            contentType = repMimeType.startsWith("video/") ? "video" : "audio";
          } else contentType = "video";
        }
      }

      const setSegTmplNode = asNode.getElementsByTagNameNS(NS, "SegmentTemplate")[0];

      let baseSegTmpl = null;
      if (setSegTmplNode) {
        baseSegTmpl = {
          media: setSegTmplNode.getAttribute("media"),
          initialization: setSegTmplNode.getAttribute("initialization"),
          duration: parseInt(setSegTmplNode.getAttribute("duration") || "0", 10),
          timescale: parseInt(setSegTmplNode.getAttribute("timescale") || "1", 10),
          startNumber: setSegTmplNode.getAttribute("startNumber") !== null ? parseInt(setSegTmplNode.getAttribute("startNumber"), 10) : 1,
        };
      }

      const repNodes = Array.from(asNode.getElementsByTagNameNS(NS, "Representation"));
      if (repNodes.length === 0) throw new Error("AdaptationSet has no Representation elements.");

      const adaptationLanguage =
        asNode.getAttribute("lang") ||
        asNode.getAttribute("language") ||
        null;
      const adaptationLabelNode = asNode.getElementsByTagNameNS(NS, "Label")[0];
      const adaptationName =
        asNode.getAttribute("label") ||
        asNode.getAttribute("name") ||
        adaptationLabelNode?.textContent?.trim() ||
        null;

      const representations = repNodes.map(rNode => {
        const id = rNode.getAttribute("id");
        const bandwidth = parseInt(rNode.getAttribute("bandwidth") || "0", 10);
        const width = parseInt(rNode.getAttribute("width") || "0", 10);
        const height = parseInt(rNode.getAttribute("height") || "0", 10);
        const repLabelNode = rNode.getElementsByTagNameNS(NS, "Label")[0];
        const name =
          rNode.getAttribute("label") ||
          rNode.getAttribute("name") ||
          repLabelNode?.textContent?.trim() ||
          adaptationName;
        const language =
          rNode.getAttribute("lang") ||
          rNode.getAttribute("language") ||
          adaptationLanguage;
        const mimeType =
          rNode.getAttribute("mimeType") ||
          asNode.getAttribute("mimeType") ||
          "";
        const repBaseUrl = resolveMpdBaseUrl(rNode, mpdBase);

        const repSegTmplNode = rNode.getElementsByTagNameNS(NS, "SegmentTemplate")[0];
        if (repSegTmplNode || setSegTmplNode) {
          const tmplNode = repSegTmplNode || setSegTmplNode;
          // Representation-level SegmentTemplate attributes override the
          // AdaptationSet template, but missing attributes inherit from it.
          const segTmpl = {
            media: tmplNode.getAttribute("media") || baseSegTmpl?.media || null,
            initialization: tmplNode.getAttribute("initialization") || baseSegTmpl?.initialization || null,
            duration: parseInt(tmplNode.getAttribute("duration") || (baseSegTmpl ? baseSegTmpl.duration.toString() : "0"), 10),
            timescale: parseInt(tmplNode.getAttribute("timescale") || (baseSegTmpl ? baseSegTmpl.timescale.toString() : "1"), 10),
            startNumber: tmplNode.getAttribute("startNumber") !== null ? parseInt(tmplNode.getAttribute("startNumber"), 10) : (baseSegTmpl ? baseSegTmpl.startNumber : 1),
          };
          return { id, bandwidth, width, height, name, language, mimeType, baseUrl: repBaseUrl, type: "segmentTemplate", segmentTemplate: segTmpl };
        }

        const repSegBaseNode = rNode.getElementsByTagNameNS(NS, "SegmentBase")[0] || asNode.getElementsByTagNameNS(NS, "SegmentBase")[0];
        if (repSegBaseNode) {
          const initNode = repSegBaseNode.getElementsByTagNameNS(NS, "Initialization")[0];
          const initRange = initNode ? initNode.getAttribute("range") : null;
          const indexRange = repSegBaseNode.getAttribute("indexRange") || null;
          const repBaseURLNode = rNode.getElementsByTagNameNS(NS, "BaseURL")[0] || asNode.getElementsByTagNameNS(NS, "BaseURL")[0];
          const baseURLText = repBaseURLNode ? repBaseURLNode.textContent.trim() : null;
          return { id, bandwidth, width, height, name, language, mimeType, baseUrl: repBaseUrl, type: "segmentBase", baseURL: baseURLText, initRange, indexRange };
        }

        const repSegListNode = rNode.getElementsByTagNameNS(NS, "SegmentList")[0] || asNode.getElementsByTagNameNS(NS, "SegmentList")[0];
        if (repSegListNode) {
          const initNode = repSegListNode.getElementsByTagNameNS(NS, "Initialization")[0];
          const initUrl = initNode?.getAttribute("sourceURL") || initNode?.textContent?.trim() || null;

          const segNodes = Array.from(repSegListNode.getElementsByTagNameNS(NS, "SegmentURL"));
          const segmentUrls = segNodes
            .map(n => n.getAttribute("media"))
            .filter(Boolean);

          if (!initUrl) {
            throw new Error("SegmentList is missing Initialization@sourceURL.");
          }
          if (segmentUrls.length === 0) {
            throw new Error("SegmentList has no SegmentURL entries.");
          }

          return {
            id,
            bandwidth,
            width,
            height,
            name,
            language,
            mimeType,
            baseUrl: repBaseUrl,
            type: "segmentList",
            initializationUrl: initUrl,
            segmentUrls,
          };
        }

        throw new Error("AdaptationSet missing SegmentTemplate/SegmentBase. Downloading this MPD is not supported yet.");
      });

      return { contentType, representations, node: asNode };
    });

    // find video/audio and prompt selection
    const videoAdaptations = parsedAdaptations.filter(a => a.contentType === "video");
    const audioAdaptations = parsedAdaptations.filter(a => a.contentType === "audio");

    if (!videoAdaptations.length && !audioAdaptations.length) {
      throw new Error("MPD has no audio or video AdaptationSet.");
    }

    const videoRepresentations = videoAdaptations.flatMap(adaptation => adaptation.representations);
    const audioRepresentations = audioAdaptations.flatMap(adaptation => adaptation.representations);
    if (signal.aborted) throw createAbortError();
    const chosenVideoReps = videoRepresentations.length
      ? await selectMPDVideoRepresentation(videoRepresentations, request.requestId, mpdUrl)
      : [];
    if (signal.aborted) throw createAbortError();
    if (chosenVideoReps === null) {
      throw new Error("Download aborted by user during MPD track selection.");
    }
    const chosenAudioReps = audioRepresentations.length
      ? await selectMPDAudioRepresentation(audioRepresentations, request.requestId, mpdUrl)
      : [];
    if (signal.aborted) throw createAbortError();
    if (chosenAudioReps === null) {
      throw new Error("Download aborted by user during MPD track selection.");
    }
    if (!chosenVideoReps.length && !chosenAudioReps.length) {
      throw new Error("Download aborted by user during MPD track selection.");
    }

    const sanitizedMpdName = sanitizeFileName(fileName);
    const mpdFilename = /\.mpd$/i.test(sanitizedMpdName) ? sanitizedMpdName : `${sanitizedMpdName}.mpd`;
    const baseName = mpdFilename.replace(/\.mpd$/i, "");

    const isSegmentBaseOnly =
      downloadMethod !== "browser" &&
      (chosenVideoReps.length || chosenAudioReps.length) &&
      chosenVideoReps.every(rep => rep.type === "segmentBase") &&
      chosenAudioReps.every(rep => rep.type === "segmentBase");

    // Unified streaming fetch with progress (single GET, no HEAD)
    // onStart(contentLength) — called once after headers are available (contentLength may be 0 if unknown)
    // onChunk(receivedBytes, contentLength) — called repeatedly while streaming
    async function fetchWithProgress(url, { onStart, onChunk } = {}) {
      const r = await fetchWithCache(url, {
        headers: Object.fromEntries(headers.map(h => [h.name, h.value])),
        referrer: getRequestReferer(request) || "",
        signal,
      }, skipCache, incognito);
      if (!r.ok) throw new Error(`Fetch failed: ${url} (${r.status})`);

      const contentLength = Number(r.headers.get("Content-Length")) || 0;
      if (onStart) onStart(contentLength);

      if (!r.body) {
        if (onChunk) onChunk(0, contentLength);
        return new ArrayBuffer(0);
      }

      const reader = r.body.getReader();
      const chunks = [];
      let received = 0;
      try {
        while (true) {
          if (signal.aborted) {
            throw createAbortError();
          }
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.byteLength;
          if (onChunk) onChunk(received, contentLength);
        }
      } catch (err) {
        try { reader.cancel(); } catch (e) { }
        throw new Error(`Error reading response stream: ${err?.message || err}`);
      }
      if (contentLength > 0 && received < contentLength) {
        throw new Error(browser.i18n.getMessage("incompleteDownloadError"));
      }

      // join chunks
      const buffer = new Uint8Array(received);
      let offset = 0;
      for (const c of chunks) {
        buffer.set(c, offset);
        offset += c.byteLength;
      }
      return buffer.buffer;
    }

    // Keep ZIP inputs lazy. Buffering every segment before client-zip runs can
    // duplicate several gigabytes of media in memory.
    // Lazily fetch each ZIP input when client-zip actually reads it. Starting
    // every fetch in the task loop would leave all response bodies unconsumed
    // until the ZIP is generated, exhausting browser connections (HTTP/1.1
    // limits concurrent requests per host) before the ZIP starts.
    function fetchStreamWithProgress(url, { onStart, onChunk, onDone } = {}) {
      let reader = null;
      let contentLength = 0;
      let received = 0;
      let doneNotified = false;
      const notifyDone = () => {
        if (doneNotified) return;
        doneNotified = true;
        if (onDone) onDone();
      };
      return new ReadableStream({
        async pull(controller) {
          try {
            if (!reader) {
              if (signal.aborted) throw createAbortError();
              const response = await fetchWithCache(url, {
                headers: Object.fromEntries(headers.map(h => [h.name, h.value])),
                referrer: getRequestReferer(request) || "",
                signal,
              }, skipCache, incognito);
              if (!response.ok) throw new Error(`Fetch failed: ${url} (${response.status})`);

              contentLength = Number(response.headers.get("Content-Length")) || 0;
              if (onStart) onStart(contentLength);
              if (!response.body) {
                notifyDone();
                controller.close();
                return;
              }
              reader = response.body.getReader();
            }
            if (signal.aborted) throw createAbortError();
            const { done, value } = await reader.read();
            if (done) {
              if (contentLength > 0 && received < contentLength) {
                throw new Error(browser.i18n.getMessage("incompleteDownloadError"));
              }
              notifyDone();
              controller.close();
              return;
            }
            received += value.byteLength;
            if (onChunk) onChunk(received, contentLength);
            controller.enqueue(value);
          } catch (error) {
            try { if (reader) await reader.cancel(); } catch (e) { }
            controller.error(error);
          }
        },
        async cancel(reason) {
          try { if (reader) await reader.cancel(reason); } catch (e) { }
        }
      });
    }

    // If SegmentBase-only -> download files directly (no ZIP)
    if (isSegmentBaseOnly) {
      const snackbar = document.createElement('mdui-snackbar');
      snackbar.setAttribute('open', true);
      snackbar.setAttribute('timeout', 10000);
      snackbar.textContent = browser.i18n.getMessage("splitDownloadWarningSnackbar")
      document.body.appendChild(snackbar);
      snackbar.addEventListener('close', () => {
        snackbar.remove();
      });
      const downloads = [];
      chosenVideoReps.forEach(rep => downloads.push({ rep, label: "video" }));
      chosenAudioReps.forEach(rep => downloads.push({ rep, label: "audio" }));
      const downloadedVideoFiles = [];
      const downloadedAudioFiles = [];
      const useSplitTrackWeighting = downloads.length === 2;

      // Set up byte-tracking (max will grow as we discover Content-Lengths)
      handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: 0, total: 0 });
      let downloadedBytes = 0;
      let maxBytes = 0;
      let sawUnknownLength = false;
      let currentFileIndex = 0; // Track which file is currently being downloaded

      // Helper to safely add to max
      function addToMax(n) {
        maxBytes += n;
        // When using split tracking, calculate weighted percentage instead of raw byte ratio
        if (useSplitTrackWeighting) {
          const weightedPercentage = Math.round(((currentFileIndex + 0) / downloads.length) * 100);
          handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes, percentage: weightedPercentage });
        } else {
          handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes });
        }
      }

      // For Android with fetch method, queue all downloads instead of triggering immediately
      if (await isAndroid() && downloadMethod === 'fetch') {
        for (let fileIndex = 0; fileIndex < downloads.length; fileIndex++) {
          currentFileIndex = fileIndex; // Update the outer scoped variable
          const d = downloads[fileIndex];
          const url = resolveSegmentBaseUrl(d.rep, mpdBase);
          let candidate = baseName;
          const trackSuffix = downloads.length > 1 ? `_${d.rep.name || d.rep.id || fileIndex + 1}` : '';
          const trackExtension = getRepresentationExtension(d.rep, d.label);
          if (!candidate || candidate === "") {
            candidate = d.label === "video" ? `${baseName}_video${trackSuffix}${trackExtension}` : `${baseName}_audio${trackSuffix}${trackExtension}`;
          } else {
            candidate += d.label === "video" ? `_video${trackSuffix}${trackExtension}` : `_audio${trackSuffix}${trackExtension}`;
          }
          const filename = sanitizeFileName(candidate);

          console.log(`>>> Direct download ${filename} at ${d.label}:`, url);

          let lastReceivedForFile = 0;
          const buffer = await fetchWithProgress(url, {
            onStart: (contentLength) => {
              if (contentLength && contentLength > 0) {
                addToMax(contentLength);
              } else {
                sawUnknownLength = true;
                handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: null, percentage: null });
              }
            },
            onChunk: (received, contentLength) => {
              const delta = received - lastReceivedForFile;
              lastReceivedForFile = received;
              downloadedBytes += delta;
              if (useSplitTrackWeighting && contentLength > 0) {
                const perTrackProgress = received / contentLength;
                const weightedPercentage = Math.round(((currentFileIndex + perTrackProgress) / downloads.length) * 100);
                handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes > 0 ? maxBytes : null, percentage: weightedPercentage });
              } else {
                const max = contentLength && contentLength > 0 ? downloadedBytes + (contentLength - received) : maxBytes;
                if (max > 0) {
                  handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: max, percentage: Math.round((downloadedBytes / max) * 100) });
                }
              }
            }
          });

          if (useSplitTrackWeighting) {
            const weightedPercentage = Math.round(((currentFileIndex + 1) / downloads.length) * 100);
            handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes > 0 ? maxBytes : null, percentage: weightedPercentage });
          }

          if (sawUnknownLength) {
            handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes, percentage: Math.round((downloadedBytes / maxBytes) * 100) });
          }

          const blob = new Blob([buffer]);
          await queueAndroidDownload(blob, filename, request.requestId);
          if (d.label === "video") downloadedVideoFiles.push(filename);
          else downloadedAudioFiles.push(filename);
        }

        const finalMax = sawUnknownLength ? null : maxBytes;
        handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: finalMax, percentage: finalMax ? Math.round((downloadedBytes / finalMax) * 100) : null });

        console.log("✅ Direct downloads queued for Android.");
        if(downloads.length > 1) {
          notifyUi({
            action: 'showSplitDownloadDialog',
            requestId: request.requestId,
            baseName: baseName,
            videoFiles: downloadedVideoFiles,
            audioFiles: downloadedAudioFiles,
            mpdUrl: mpdUrl,
            downloadMethod: downloadMethod
          });
        }
        
        notifyUi({ action: 'downloadComplete', requestId: request.requestId });
        await handleDownloadCompletion(request.requestId);
        return;
      }

      for (let fileIndex = 0; fileIndex < downloads.length; fileIndex++) {
        currentFileIndex = fileIndex; // Update the outer scoped variable
        const d = downloads[fileIndex];
        const url = resolveSegmentBaseUrl(d.rep, mpdBase);
        // Determine filename: prefer extension from baseURL/mime, otherwise fallback
        let candidate = baseName;
        const trackSuffix = downloads.length > 1 ? `_${d.rep.name || d.rep.id || fileIndex + 1}` : '';
        const trackExtension = getRepresentationExtension(d.rep, d.label);
        if (!candidate || candidate === "") {
          candidate = d.label === "video" ? `${baseName}_video${trackSuffix}${trackExtension}` : `${baseName}_audio${trackSuffix}${trackExtension}`;
        } else {
          candidate += d.label === "video" ? `_video${trackSuffix}${trackExtension}` : `_audio${trackSuffix}${trackExtension}`;
        }
        const filename = sanitizeFileName(candidate);

        console.log(`>>> Direct download ${filename} at ${d.label}:`, url);

        let lastReceivedForFile = 0;
        const buffer = await fetchWithProgress(url, {
          onStart: (contentLength) => {
            if (contentLength && contentLength > 0) {
              addToMax(contentLength);
            } else {
              // unknown content-length — show indeterminate
              sawUnknownLength = true;
              handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: null, percentage: null });
            }
          },
          onChunk: (received, contentLength) => {
            const delta = received - lastReceivedForFile;
            lastReceivedForFile = received;
            downloadedBytes += delta;
            if (useSplitTrackWeighting && contentLength > 0) {
              const perTrackProgress = received / contentLength;
              const weightedPercentage = Math.round(((currentFileIndex + perTrackProgress) / downloads.length) * 100);
              handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes > 0 ? maxBytes : null, percentage: weightedPercentage });
            } else {
              // if we know any max, update value
              const max = contentLength && contentLength > 0 ? downloadedBytes + (contentLength - received) : maxBytes;
              if (max > 0) {
                handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: max, percentage: Math.round((downloadedBytes / max) * 100) });
              }
            }
          }
        });

        if (useSplitTrackWeighting) {
          const weightedPercentage = Math.round(((currentFileIndex + 1) / downloads.length) * 100);
          handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes > 0 ? maxBytes : null, percentage: weightedPercentage });
        }

        // If we had been indeterminate and now we have bytes, clear indeterminate
        if (sawUnknownLength) {
          // If we discovered content-length for this file earlier it would have added to max.
          // We still remove indeterminate so the bar shows bytes progress accumulation.
          handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes, percentage: Math.round((downloadedBytes / maxBytes) * 100) });
        }

        // Trigger download for this file
        const blob = new Blob([buffer]);
        const objectUrl = URL.createObjectURL(blob);
        if (downloadMethod === "browser") {
          const downloadId = await browser.downloads.download({ url: objectUrl, filename: filename, incognito });
          revokeBlobUrlWhenDownloadEnds(downloadId, objectUrl);
        } else {
          const a = document.createElement("a");
          a.href = objectUrl;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          a.remove();
          scheduleBlobUrlRevoke(objectUrl);
        }
        if (d.label === "video") downloadedVideoFiles.push(filename);
        else downloadedAudioFiles.push(filename);
      }

      // Finalize progress
      const finalMax = sawUnknownLength ? null : maxBytes;
      handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: finalMax, percentage: finalMax ? Math.round((downloadedBytes / finalMax) * 100) : null });

      console.log("✅ Direct downloads complete.");
      if(downloads.length > 1) {
        notifyUi({
          action: 'showSplitDownloadDialog',
          requestId: request.requestId,
          baseName: baseName,
          videoFiles: downloadedVideoFiles,
          audioFiles: downloadedAudioFiles,
          mpdUrl: mpdUrl,
          downloadMethod: downloadMethod
        });
      }
      
      notifyUi({ action: 'downloadComplete', requestId: request.requestId });
      await handleDownloadCompletion(request.requestId);
      return;
    }

    // --- Otherwise: existing ZIP flow (templates + bases zipped). Keep streaming progress for all resources.

    function buildSegmentUrlsForTemplate(rep) {
      const tmpl = rep.segmentTemplate;
      if (!tmpl.media) throw new Error("SegmentTemplate is missing the media attribute.");
      const baseUrl = rep.baseUrl || mpdBase;
      const initPath = tmpl.initialization ? substituteMpdVariables(tmpl.initialization, rep, {}) : null;
      const initUrl = initPath ? new URL(initPath, baseUrl).href : null;
      const initZipPath = initPath ? sanitizeRepresentationZipPath(rep, initPath) : null;

      // find template node to examine SegmentTimeline if present
      let repNode = Array.from(xmlDoc.getElementsByTagNameNS(NS, "Representation")).find(r => r.getAttribute("id") === rep.id);
      let tmplNode = null;
      if (repNode) {
        tmplNode = repNode.getElementsByTagNameNS(NS, "SegmentTemplate")[0];
        if (!tmplNode && repNode.parentElement) tmplNode = repNode.parentElement.getElementsByTagNameNS(NS, "SegmentTemplate")[0];
      } else tmplNode = xmlDoc.getElementsByTagNameNS(NS, "SegmentTemplate")[0];

      let segmentStartTimes = null;
      const timelineNode = tmplNode ? tmplNode.getElementsByTagNameNS(NS, "SegmentTimeline")[0] : null;
      if (timelineNode) {
        const sElems = Array.from(timelineNode.getElementsByTagNameNS(NS, "S"));
        const mpdRoot = xmlDoc.getElementsByTagNameNS(NS, "MPD")[0];
        const totalDurationSeconds = parseIsoDuration(mpdRoot?.getAttribute("mediaPresentationDuration"));
        segmentStartTimes = computeSegmentTimelineStartTimes(sElems, tmpl.timescale, totalDurationSeconds);
      }

      const usesTimeVar = /\$Time(?:%0\d+d)?\$/.test(tmpl.media);
      const mediaPaths = [];
      const mediaZipPaths = [];
      const segmentUrls = [];
      const firstIndex = tmpl.startNumber ?? 1;

      if (usesTimeVar) {
        if (!segmentStartTimes) {
          if (tmpl.duration && tmpl.duration > 0) {
            const segLen = tmpl.duration;
            const mpdRoot = xmlDoc.getElementsByTagNameNS(NS, "MPD")[0];
            const totalDurationISO = mpdRoot.getAttribute("mediaPresentationDuration");
            const totalSec = parseIsoDuration(totalDurationISO);
            const segLenSec = segLen / (tmpl.timescale || 1);
            if (!Number.isFinite(totalSec) || totalSec <= 0 || !Number.isFinite(segLenSec) || segLenSec <= 0) {
              throw new Error("Cannot compute $Time$ segments: invalid mediaPresentationDuration or SegmentTemplate duration.");
            }
            const estimatedCount = validateDashSegmentCount(Math.ceil(totalSec / segLenSec));
            // Build times as multiples of segLen (in timescale units)
            segmentStartTimes = [];
            for (let i = 0; i < estimatedCount; i++) segmentStartTimes.push(i * segLen);
          } else {
            throw new Error("Cannot compute $Time$ segments: SegmentTimeline missing and no fixed duration provided.");
          }
        }

        // Build media paths by replacing $Time$ with each start time
        for (let i = 0; i < segmentStartTimes.length; i++) {
          const t = segmentStartTimes[i];
          const mediaPath = substituteMpdVariables(tmpl.media, rep, { time: t, number: firstIndex + i });
          mediaPaths.push(mediaPath);
          mediaZipPaths.push(sanitizeRepresentationZipPath(rep, mediaPath));
          segmentUrls.push(new URL(mediaPath, baseUrl).href);
        }
      } else {
        // 1. Check if we parsed a SegmentTimeline earlier.
        // If the MPD has a timeline, we trust it for the segment count, 
        // even if we are using $Number$ instead of $Time$.
        if (segmentStartTimes && segmentStartTimes.length > 0) {
          for (let i = 0; i < segmentStartTimes.length; i++) {
            const number = (tmpl.startNumber ?? 1) + i;
            const mediaPath = substituteMpdVariables(tmpl.media, rep, { number });
            mediaPaths.push(mediaPath);
            mediaZipPaths.push(sanitizeRepresentationZipPath(rep, mediaPath));
            segmentUrls.push(new URL(mediaPath, baseUrl).href);
          }
        } else {
          // 2. Fallback: If no timeline, compute using fixed duration
          const mpdRoot = xmlDoc.getElementsByTagNameNS(NS, "MPD")[0];
          const totalDurationISO = mpdRoot.getAttribute("mediaPresentationDuration");
          const totalSec = parseIsoDuration(totalDurationISO);

          // segLenSec: if tmpl.duration is 0/absent this will be 0 => guard
          const segLenSec = (tmpl.duration || 0) / (tmpl.timescale || 1);
          if (!segLenSec || segLenSec <= 0) throw new Error("Cannot compute number-based segments: no SegmentTimeline and duration/timescale missing or zero.");
          if (!Number.isFinite(totalSec) || totalSec <= 0) throw new Error("Cannot compute number-based segments: invalid mediaPresentationDuration.");
          const segmentCount = validateDashSegmentCount(Math.ceil(totalSec / segLenSec));
          for (let i = 0; i < segmentCount; i++) {
            const number = (tmpl.startNumber ?? 1) + i;
            const mediaPath = substituteMpdVariables(tmpl.media, rep, { number });
            mediaPaths.push(mediaPath);
            mediaZipPaths.push(sanitizeRepresentationZipPath(rep, mediaPath));
            segmentUrls.push(new URL(mediaPath, baseUrl).href);
          }
        }
      }

      return {
        initPath,
        initZipPath,
        initUrl,
        mediaPaths,
        mediaZipPaths,
        segmentUrls,
        firstIndex
      };
    }

    // Prepare zip entries and tasks
    const zipEntries = [];
    const manifestZipEntry = { name: mpdFilename, input: new TextEncoder().encode(mpdXmlText) };
    const usedZipPaths = new Set([mpdFilename.toLowerCase()]);

    function allocateUniqueZipPath(path) {
      const directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
      const filename = path.slice(directory.length);
      const extensionIndex = filename.lastIndexOf(".");
      const stem = extensionIndex > 0 ? filename.slice(0, extensionIndex) : filename;
      const extension = extensionIndex > 0 ? filename.slice(extensionIndex) : "";
      let candidate = path;
      let duplicateIndex = 1;
      while (usedZipPaths.has(candidate.toLowerCase())) {
        candidate = `${directory}${stem} (${duplicateIndex++})${extension}`;
      }
      usedZipPaths.add(candidate.toLowerCase());
      return candidate;
    }

    function representationLocalPath(path) {
      return baseURLForZip && path.startsWith(baseURLForZip)
        ? path.slice(baseURLForZip.length)
        : path;
    }

    const tasks = [];
    function queueTemplateDownloads(repObj) {
      const info = buildSegmentUrlsForTemplate(repObj);
      tasks.push({ type: "template", rep: repObj, info });
    }
    function queueBaseDownload(repObj) {
      const baseURLText = repObj.baseURL || "";
      const resolvedUrl = resolveSegmentBaseUrl(repObj, mpdBase);
      let sanitized = sanitizeZipPath(baseURLText || "");
      if (!sanitized) sanitized = sanitizeZipPath(`${baseName}_rep${repObj.id}.mp4`) || "file.mp4";
      else if (!sanitized.match(/\.[a-zA-Z0-9]{1,6}$/)) sanitized = sanitized + `.mp4`;
      tasks.push({ type: "base", rep: repObj, url: resolvedUrl, zipName: sanitized, baseURLText });
    }
    function queueListDownload(repObj) {
      const repBaseUrl = repObj.baseUrl || mpdBase;
      const initUrl = new URL(repObj.initializationUrl, repBaseUrl).href;
      const initZipPath = sanitizeRepresentationZipPath(repObj, repObj.initializationUrl);

      const segmentUrls = repObj.segmentUrls.map(u => new URL(u, repBaseUrl).href);
      const segmentZipPaths = repObj.segmentUrls.map(u => sanitizeRepresentationZipPath(repObj, u));

      tasks.push({
        type: "list",
        rep: repObj,
        info: {
          initUrl,
          initZipPath,
          segmentUrls,
          segmentZipPaths,
        }
      });
    }

    // Queue chosen reps
    for (const representation of [...chosenVideoReps, ...chosenAudioReps]) {
      if (representation.type === "segmentTemplate") queueTemplateDownloads(representation);
      else if (representation.type === "segmentBase") queueBaseDownload(representation);
      else if (representation.type === "segmentList") queueListDownload(representation);
      else throw new Error("Unsupported representation type");
    }

    const mpdFixSetting = await browser.storage.local.get("mpd-fix").then((result) => result["mpd-fix"]);
    const mpdFixEnabled = mpdFixSetting === undefined || mpdFixSetting === "1" || mpdFixSetting === 1 || mpdFixSetting === true;

    if (downloadMethod === "browser") {
      const downloadFolder = sanitizeFileName(baseName || "media");
      const browserRepIdToLocalName = {};
      const browserFiles = [];

      for (const task of tasks) {
        if (task.type === "template") {
          let initLocalPath = null;
          if (task.info.initUrl) {
            initLocalPath = allocateUniqueZipPath(prefixedName(task.info.initZipPath));
            browserFiles.push({ url: task.info.initUrl, path: `${downloadFolder}/${initLocalPath}` });
          }
          for (let i = 0; i < task.info.segmentUrls.length; i++) {
            const segmentLocalPath = allocateUniqueZipPath(prefixedName(task.info.mediaZipPaths[i]));
            browserFiles.push({ url: task.info.segmentUrls[i], path: `${downloadFolder}/${segmentLocalPath}` });
          }
          if (mpdFixEnabled) browserRepIdToLocalName[task.rep.id] = {
            type: "template",
            initialization: initLocalPath || null,
            media: prefixedName(sanitizeRepresentationZipPath(task.rep, task.rep.segmentTemplate.media))
          };
        } else if (task.type === "base") {
          const localPath = allocateUniqueZipPath(prefixedName(task.zipName));
          browserFiles.push({ url: task.url, path: `${downloadFolder}/${localPath}`, representationId: task.rep.id });
          if (mpdFixEnabled) browserRepIdToLocalName[task.rep.id] = localPath;
        } else if (task.type === "list") {
          const initLocalPath = allocateUniqueZipPath(prefixedName(task.info.initZipPath));
          browserFiles.push({ url: task.info.initUrl, path: `${downloadFolder}/${initLocalPath}` });
          const segmentLocalPaths = [];
          for (let i = 0; i < task.info.segmentUrls.length; i++) {
            const segmentLocalPath = allocateUniqueZipPath(prefixedName(task.info.segmentZipPaths[i]));
            browserFiles.push({ url: task.info.segmentUrls[i], path: `${downloadFolder}/${segmentLocalPath}` });
            segmentLocalPaths.push(segmentLocalPath);
          }
          if (mpdFixEnabled) browserRepIdToLocalName[task.rep.id] = {
            type: "list",
            init: initLocalPath,
            segments: segmentLocalPaths
          };
        }
      }

      async function downloadBrowserFile(file, index) {
        if (signal.aborted) throw createAbortError();
        const resolvedFileUrl = file.blob ? null : await applySegmentParamOverrides(file.url);
        if (signal.aborted) throw createAbortError();
        let downloadId;
        let settled = false;
        let resolveDownload;
        let rejectDownload;
        let latestBytesReceived = 0;
        let latestTotalBytes = 0;
        let lastProgressUpdateAt = 0;
        let progressTimer = null;
        let pendingObjectUrl = null;
        const getInterruptedError = (browserError) => signal.aborted
          ? createAbortError()
          : new Error(browserError || "Browser download interrupted.");
        const reportProgress = (force = false) => {
          if (latestTotalBytes <= 0 || latestBytesReceived < 0) return;
          const now = Date.now();
          if (!force && now - lastProgressUpdateAt < 1000) return;
          lastProgressUpdateAt = now;
          const fileProgress = Math.min(latestBytesReceived / latestTotalBytes, 1);
          handleProgressUpdate({
            action: "updateProgress",
            requestId: request.requestId,
            processed: index + fileProgress,
            total: browserFiles.length + 1,
            percentage: ((index + fileProgress) / (browserFiles.length + 1)) * 100
          });
        };
        const updateFromDownloadItem = (item) => {
          if (!item) return;
          if (typeof item.totalBytes === "number" && item.totalBytes > 0) latestTotalBytes = item.totalBytes;
          if (typeof item.bytesReceived === "number" && item.bytesReceived >= 0) latestBytesReceived = item.bytesReceived;
          reportProgress(item.state === "complete");
          if (item.state === "complete") finish(() => resolveDownload(item.filename || file.path));
          if (item.state === "interrupted") finish(() => rejectDownload(getInterruptedError(item.error)));
        };
        const onChanged = (delta) => {
          if (delta.id !== downloadId) return;
          const totalBytes = delta.totalBytes?.current;
          const bytesReceived = delta.bytesReceived?.current;
          if (typeof totalBytes === "number" && totalBytes > 0) latestTotalBytes = totalBytes;
          if (typeof bytesReceived === "number" && bytesReceived >= 0) latestBytesReceived = bytesReceived;
          reportProgress(delta.state?.current === "complete");
          if (delta.state?.current === "complete") {
            browser.downloads.search({ id: downloadId })
              .then(items => finish(() => resolveDownload(items[0]?.filename || file.path)))
              .catch(() => finish(() => resolveDownload(file.path)));
          }
          if (delta.state?.current === "interrupted") finish(() => rejectDownload(getInterruptedError(delta.error?.current)));
        };
        const finish = (callback) => {
          if (settled) return;
          settled = true;
          browser.downloads.onChanged.removeListener(onChanged);
          if (progressTimer) {
            clearInterval(progressTimer);
            progressTimer = null;
          }
          const entry = ongoingDownloads.get(request.requestId);
          if (entry?.downloadId === downloadId) {
            ongoingDownloads.set(request.requestId, { ...entry, downloadId: null });
            schedulePersistOngoingDownloads();
          }
          callback();
        };

        return new Promise((resolve, reject) => {
          resolveDownload = resolve;
          rejectDownload = reject;
          pendingObjectUrl = file.blob ? URL.createObjectURL(file.blob) : null;
          browser.downloads.download({
            url: pendingObjectUrl || resolvedFileUrl,
            filename: file.path,
            headers: browserDownloadHeaders,
            method: "GET",
            saveAs: false,
            incognito
          }).then(id => {
            downloadId = id;
            if (signal.aborted) {
              browser.downloads.cancel(id).catch(() => {});
              if (pendingObjectUrl) {
                URL.revokeObjectURL(pendingObjectUrl);
                pendingObjectUrl = null;
              }
              finish(() => rejectDownload(createAbortError()));
              return;
            }
            browser.downloads.onChanged.addListener(onChanged);
            const entry = ongoingDownloads.get(request.requestId);
            ongoingDownloads.set(request.requestId, { ...entry, downloadId });
            schedulePersistOngoingDownloads();
            // A blob URL must stay alive until the browser has finished
            // reading the file; revoking it right after download() starts
            // can make the download fail.
            if (pendingObjectUrl) {
              revokeBlobUrlWhenDownloadEnds(downloadId, pendingObjectUrl);
              pendingObjectUrl = null;
            }

            const pollProgress = () => {
              browser.downloads.search({ id: downloadId })
                .then(items => updateFromDownloadItem(items[0]))
                .catch(error => console.warn("Could not read browser download progress:", error));
            };
            pollProgress();
            progressTimer = setInterval(pollProgress, 1000);
          }).catch(error => {
            if (pendingObjectUrl) {
              URL.revokeObjectURL(pendingObjectUrl);
              pendingObjectUrl = null;
            }
            finish(() => reject(error));
          });
        });
      }

      handleProgressUpdate({ action: "updateProgress", requestId: request.requestId, processed: 0, total: browserFiles.length + 1, percentage: 0 });
      for (let index = 0; index < browserFiles.length; index++) {
        const file = browserFiles[index];
        const actualFilename = await downloadBrowserFile(file, index);
        if (mpdFixEnabled && file.representationId) {
          const normalizedFilename = String(actualFilename || file.path).replace(/\\/g, "/");
          const folderMarker = `/${downloadFolder}/`;
          const folderIndex = normalizedFilename.lastIndexOf(folderMarker);
          const relativePath = folderIndex >= 0
            ? normalizedFilename.slice(folderIndex + folderMarker.length)
            : file.path.slice(downloadFolder.length + 1);
          browserRepIdToLocalName[file.representationId] = relativePath;
        }
        handleProgressUpdate({ action: "updateProgress", requestId: request.requestId, processed: index + 1, total: browserFiles.length + 1, percentage: ((index + 1) / (browserFiles.length + 1)) * 100 });
      }

      if (mpdFixEnabled) {
        const selectedRepIds = new Set([...chosenVideoReps, ...chosenAudioReps].map(rep => rep.id));
        pruneToSelectedRepresentations(xmlDoc, NS, selectedRepIds);
        // Drop original BaseURL elements so the local MPD resolves paths
        // against its own folder instead of the remote CDN.
        Array.from(xmlDoc.getElementsByTagNameNS(NS, "BaseURL"))
          .forEach(node => node.parentElement?.removeChild(node));
        for (const repId in browserRepIdToLocalName) {
          const repNode = Array.from(xmlDoc.getElementsByTagNameNS(NS, "Representation"))
            .find(r => r.getAttribute("id") === repId);
          if (!repNode) continue;
          const meta = browserRepIdToLocalName[repId];
          if (typeof meta === "string") {
            const segmentBase = repNode.getElementsByTagNameNS(NS, "SegmentBase")[0];
            segmentBase?.parentElement?.removeChild(segmentBase);
            let baseNode = repNode.getElementsByTagNameNS(NS, "BaseURL")[0];
            if (!baseNode) {
              baseNode = xmlDoc.createElementNS(NS, "BaseURL");
              repNode.insertBefore(baseNode, repNode.firstChild);
            }
            baseNode.textContent = meta;
          } else if (meta.type === "list") {
            const segList = repNode.getElementsByTagNameNS(NS, "SegmentList")[0]
              || repNode.parentElement?.getElementsByTagNameNS(NS, "SegmentList")[0];
            if (segList) {
              const initNode = segList.getElementsByTagNameNS(NS, "Initialization")[0];
              if (initNode) initNode.setAttribute("sourceURL", meta.init);
              Array.from(segList.getElementsByTagNameNS(NS, "SegmentURL")).forEach((node, index) => {
                if (meta.segments[index]) node.setAttribute("media", meta.segments[index]);
              });
            }
          } else if (meta.type === "template") {
            const segmentTemplate = repNode.getElementsByTagNameNS(NS, "SegmentTemplate")[0]
              || repNode.parentElement?.getElementsByTagNameNS(NS, "SegmentTemplate")[0];
            if (segmentTemplate) {
              if (meta.initialization) {
                segmentTemplate.setAttribute("initialization", meta.initialization);
              } else {
                segmentTemplate.removeAttribute("initialization");
              }
              segmentTemplate.setAttribute("media", meta.media);
            }
          }
        }
      }

      const manifestBlob = new Blob([
        mpdFixEnabled ? new XMLSerializer().serializeToString(xmlDoc) : mpdXmlText
      ], { type: "application/dash+xml" });
      await downloadBrowserFile({
        blob: manifestBlob,
        url: mpdUrl,
        path: `${downloadFolder}/${mpdFilename}`
      }, browserFiles.length);
      handleProgressUpdate({ action: "updateProgress", requestId: request.requestId, processed: browserFiles.length + 1, total: browserFiles.length + 1, percentage: 100 });
      notifyUi({ action: "downloadComplete", requestId: request.requestId });
      await handleDownloadCompletion(request.requestId);
      return;
    }

    // Setup progress tracking for ZIP flow
    handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: 0, total: tasks.length, percentage: 0 });
    let downloadedBytes = 0;
    let maxBytes = 0;

    function addToMax(n) {
      maxBytes += n;
      handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes, percentage: Math.round((downloadedBytes / maxBytes) * 100) });
    }

    const repIdToLocalName = {};

    //Calculate maxBytes for template flows (count-based)
    for (const t of tasks) {
      if (t.type === "template") {
        maxBytes += (t.info.initUrl ? 1 : 0) + t.info.segmentUrls.length; // init + segments
      }
    }

    // Process tasks sequentially (streaming)
    for (const t of tasks) {
      if (signal.aborted) {
        throw createAbortError();
      }
      if (t.type === "template") {
        // init
        let initEntryName = null;
        if (t.info.initUrl) {
          console.log(">>> Preparing template init:", t.info.initUrl);
          // Use a simple count-based progress for template flows (init + N segments)
          // and keep totals cumulative across tasks. Progress is updated when
          // the lazy stream finishes while generating the ZIP.
          const initBuf = fetchStreamWithProgress(t.info.initUrl, {
            onDone: () => {
              downloadedBytes += 1;
              handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes, percentage: Math.round((downloadedBytes / maxBytes) * 100) });
            }
          });
          initEntryName = allocateUniqueZipPath(prefixedName(t.info.initZipPath));
          zipEntries.push({ name: initEntryName, input: initBuf });
        }
        if (mpdFixEnabled) {
          repIdToLocalName[t.rep.id] = {
            type: "template",
            initialization: initEntryName || null,
            media: prefixedName(sanitizeRepresentationZipPath(t.rep, t.rep.segmentTemplate.media))
          };
        }

        // segments
        for (let i = 0; i < t.info.segmentUrls.length; i++) {
          const segUrl = t.info.segmentUrls[i];
          const segZipPath = t.info.mediaZipPaths[i];
          console.log(`>>> Preparing template segment #${i + 1}:`, segUrl);
          const buf = fetchStreamWithProgress(segUrl, {
            onDone: () => {
              downloadedBytes += 1;
              handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes, percentage: Math.round((downloadedBytes / maxBytes) * 100) });
            }
          });
          const segmentEntryName = allocateUniqueZipPath(prefixedName(segZipPath));
          zipEntries.push({ name: segmentEntryName, input: buf });
        }

      } else if (t.type === "base") {
        console.log(">>> Preparing SegmentBase file (single-file MP4):", t.url);
        let lastReceivedForFile = 0;
        const baseStream = fetchStreamWithProgress(t.url, {
          onStart: (contentLength) => {
            if (contentLength && contentLength > 0) addToMax(contentLength);
            else handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: null, percentage: null });
          },
          onChunk: (received) => {
            const delta = received - lastReceivedForFile;
            lastReceivedForFile = received;
            downloadedBytes += delta;
            const max = maxBytes || 0
            if (max > 0) handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: max, percentage: Math.round(((downloadedBytes) / max) * 100) });
          }
        });

        const finalZipName = allocateUniqueZipPath(prefixedName(t.zipName));
        zipEntries.push({ name: finalZipName, input: baseStream });

        if (mpdFixEnabled) repIdToLocalName[t.rep.id] = finalZipName;
      } else if (t.type === "list") {
        console.log(">>> Preparing SegmentList init:", t.info.initUrl);
        let lastReceivedForFile = 0;
        const initBuf = fetchStreamWithProgress(t.info.initUrl, {
          onStart: (contentLength) => {
            if (contentLength && contentLength > 0) addToMax(contentLength);
            else handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: null, percentage: null });
          },
          onChunk: (received) => {
            const delta = received - lastReceivedForFile;
            lastReceivedForFile = received;
            downloadedBytes += delta;
            const max = maxBytes || 0;
            if (max > 0) handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: max, percentage: Math.round(((downloadedBytes) / max) * 100) });
          }
        });

        const initEntryName = allocateUniqueZipPath(prefixedName(t.info.initZipPath));
        zipEntries.push({ name: initEntryName, input: initBuf });
        // SegmentList init is already accounted for in byte mode; add only segment count
        // and keep totals cumulative across tasks.
        maxBytes += t.info.segmentUrls.length;
        const actualSegmentPaths = [];
        for (let i = 0; i < t.info.segmentUrls.length; i++) {
          const segUrl = t.info.segmentUrls[i];
          const segZipPath = t.info.segmentZipPaths[i];

          console.log(`>>> Preparing SegmentList segment #${i + 1}:`, segUrl);
          const buf = fetchStreamWithProgress(segUrl, {
            onDone: () => {
              downloadedBytes += 1;
              handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes, percentage: Math.round((downloadedBytes / maxBytes) * 100) });
            }
          });
          const segmentEntryName = allocateUniqueZipPath(prefixedName(segZipPath));
          zipEntries.push({ name: segmentEntryName, input: buf });
          actualSegmentPaths.push(segmentEntryName);
        }
        if (mpdFixEnabled) repIdToLocalName[t.rep.id] = {
          type: "list",
          init: initEntryName,
          segments: actualSegmentPaths
        };
      }
    }

    // mpd-fix rewrite if needed
    function pruneToSelectedRepresentations(xmlDoc, NS, selectedRepIds) {
      const adaptationSets = Array.from(xmlDoc.getElementsByTagNameNS(NS, "AdaptationSet"));

      for (const asNode of adaptationSets) {
        const reps = Array.from(asNode.getElementsByTagNameNS(NS, "Representation"));

        for (const rep of reps) {
          const repId = rep.getAttribute("id");
          if (!selectedRepIds.has(repId)) {
            rep.parentElement?.removeChild(rep);
          }
        }

        // Remove empty AdaptationSets
        if (!asNode.getElementsByTagNameNS(NS, "Representation").length) {
          asNode.parentElement?.removeChild(asNode);
        }
      }
    }
    if (mpdFixEnabled) {
      // Build selected representations set
      const selectedRepIds = new Set();
      [...chosenVideoReps, ...chosenAudioReps].forEach(rep => selectedRepIds.add(rep.id));

      // Remove unused representations
      pruneToSelectedRepresentations(xmlDoc, NS, selectedRepIds);
      // Drop all original BaseURL elements so the local MPD resolves paths
      // against its own folder instead of the remote CDN.
      Array.from(xmlDoc.getElementsByTagNameNS(NS, "BaseURL"))
        .forEach(node => node.parentElement?.removeChild(node));
      for (const repId in repIdToLocalName) {
        const repNode = Array.from(xmlDoc.getElementsByTagNameNS(NS, "Representation"))
          .find(r => r.getAttribute("id") === repId);
        if (!repNode) continue;

        const meta = repIdToLocalName[repId];

        if (typeof meta === "string") {
          // existing SegmentBase logic
          const segBases = Array.from(repNode.getElementsByTagNameNS(NS, "SegmentBase"));
          segBases.forEach(n => n.parentElement && n.parentElement.removeChild(n));
          let baseNode = repNode.getElementsByTagNameNS(NS, "BaseURL")[0];
          if (!baseNode) {
            baseNode = xmlDoc.createElementNS(NS, "BaseURL");
            if (repNode.firstChild) repNode.insertBefore(baseNode, repNode.firstChild);
            else repNode.appendChild(baseNode);
          }
          baseNode.textContent = meta;
        } else if (meta?.type === "list") {
          const segList = repNode.getElementsByTagNameNS(NS, "SegmentList")[0]
            || repNode.parentElement?.getElementsByTagNameNS(NS, "SegmentList")[0];
          if (segList) {
            const initNode = segList.getElementsByTagNameNS(NS, "Initialization")[0];
            if (initNode) {
              initNode.setAttribute("sourceURL", meta.init);
            }

            const segNodes = Array.from(segList.getElementsByTagNameNS(NS, "SegmentURL"));
            segNodes.forEach((node, idx) => {
              if (meta.segments[idx]) {
                node.setAttribute("media", meta.segments[idx]);
              }
            });
          }
        } else if (meta?.type === "template") {
          const segmentTemplate = repNode.getElementsByTagNameNS(NS, "SegmentTemplate")[0]
            || repNode.parentElement?.getElementsByTagNameNS(NS, "SegmentTemplate")[0];
          if (segmentTemplate) {
            if (meta.initialization) {
              segmentTemplate.setAttribute("initialization", meta.initialization);
            } else {
              segmentTemplate.removeAttribute("initialization");
            }
            if (meta.media) {
              segmentTemplate.setAttribute("media", meta.media);
            }
          }
        }
      }

      const serializer = new XMLSerializer();
      mpdXmlText = serializer.serializeToString(xmlDoc);
      manifestZipEntry.input = new TextEncoder().encode(mpdXmlText);
    }

    // finalize progress
    handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: downloadedBytes, total: maxBytes, percentage: maxBytes ? Math.round((downloadedBytes / maxBytes) * 100) : null });

    // Generate ZIP and trigger download
    console.log("▶️ All segments fetched; generating ZIP…");
    zipEntries.push(manifestZipEntry);
    const zipBlob = await downloadZip(zipEntries).blob();
    handleProgressUpdate({ action: 'updateProgress', requestId: request.requestId, processed: maxBytes, total: maxBytes, percentage: 100 });
    const zipName = sanitizeFileName(`${baseName}.zip`);
    // For Android with fetch method, queue the ZIP download instead of triggering immediately
    if (await isAndroid() && downloadMethod === 'fetch') {
      await queueAndroidDownload(zipBlob, zipName, request.requestId);
      notifyUi({ action: 'downloadComplete', requestId: request.requestId });
      await handleDownloadCompletion(request.requestId);
      return;
    }

        // Use a temporary <a> element to trigger download
    const zipObjectUrl = URL.createObjectURL(zipBlob);
    const a = document.createElement("a");
    a.href = zipObjectUrl;
    a.download = zipName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    scheduleBlobUrlRevoke(zipObjectUrl);


    notifyUi({ action: 'showMPDDownloadCompleteDialog', requestId: request.requestId, baseName: baseName, mpdUrl: mpdUrl, downloadMethod: downloadMethod });
    notifyUi({ action: 'downloadComplete', requestId: request.requestId });
    await handleDownloadCompletion(request.requestId);

    // Helper: prefix zip path
    function prefixedName(path) {
      if (!baseURLForZip) return path;
      if (path.startsWith(baseURLForZip)) return path;
      return baseURLForZip + path;
    }
  } catch (err) {
    if (isAbortError(err)) {
      notifyUi({ action: 'downloadCancelled', requestId: request.requestId });
      await handleDownloadCompletion(request.requestId, false, true);
      throw new Error('DOWNLOAD_CANCELLED');
    } else {
      console.error("Error during MPD download process:", err);
      notifyUi({ action: 'downloadFailed', requestId: request.requestId, message: err.message || String(err) });
      await handleDownloadCompletion(request.requestId, true, false);
      throw err; // rethrow to show error popup
    }
  }
}

/**
 * Helper: prompt the user to select one video Representation from an MPD’s AdaptationSet.
 * Very similar to selectStreamVariant(...) for m3u8, but adapted to DASH.
 *
 * @param {Array<{ id: string, bandwidth: number, width: number, height: number }>} reps
 *        Array of all <Representation> objects (with at least id, bandwidth, width, height).
 * @returns {Promise<{ id: string, bandwidth: number, width: number, height: number }>}
 *          Resolves to the chosen representation object.
 */
async function selectMPDVideoRepresentation(reps, requestId, url = null) {
  // If there's only one rep, no need to ask.
  if (reps.length === 1) {
    return [reps[0]];
  }

  // Check saved preference
  const preference = (await browser.storage.local.get("stream-quality").then((result) => result["stream-quality"])); // "highest" | "lowest" or "ask"

  if (preference === "highest") {
    return [reps.reduce((a, b) => (a.bandwidth > b.bandwidth ? a : b))];
  } else if (preference === "lowest") {
    return [reps.reduce((a, b) => (a.bandwidth < b.bandwidth ? a : b))];
  }

  const promptResult = await requestPopupPrompt(requestId, {
    type: 'mpdVideoRepresentation',
    requestId,
    url,
    reps
  }, {
    action: 'promptMPDVideoRepresentation',
    reps,
    requestId,
    url
  });

  return promptResult?.selectedRepresentations ?? null;
}

/**
 * Helper: prompt the user to select one audio Representation from an MPD’s AdaptationSet.
 * Very similar to selectStreamVariant(...) for m3u8, but adapted to DASH.
 * @param {Array<{ id: string, bandwidth: number }>} reps
 *       Array of all <Representation> objects (with at least id, bandwidth).
 * @returns {Promise<{ id: string, bandwidth: number }>}
 *          Resolves to the chosen representation object.
 */
async function selectMPDAudioRepresentation(reps, requestId, url = null) {
  // If there's only one rep, no need to ask.
  if (reps.length === 1) {
    return [reps[0]];
  }

  // Check saved preference
  const preference = (await browser.storage.local.get("stream-quality").then((result) => result["stream-quality"])); // "highest" | "lowest" or "ask"

  if (preference === "highest") {
    return [reps.reduce((a, b) => (a.bandwidth > b.bandwidth ? a : b))];
  } else if (preference === "lowest") {
    return [reps.reduce((a, b) => (a.bandwidth < b.bandwidth ? a : b))];
  }

  const promptResult = await requestPopupPrompt(requestId, {
    type: 'mpdAudioRepresentation',
    requestId,
    url,
    reps
  }, {
    action: 'promptMPDAudioRepresentation',
    reps,
    requestId,
    url
  });

  return promptResult?.selectedRepresentations ?? null;
}

function handleProgressUpdate(message) {
  notifyUi(message).catch(() => {}); // Forward to front-end to update the loading bar there as well
  const id = message.requestId;
  const { percentage, processed, total } = message;
  if (!id) return;

  const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
  const clampPercent = (v) => Math.max(0, Math.min(100, Math.round(v)));

  let normalizedPercentage = null;
  if (isFiniteNumber(percentage)) {
    normalizedPercentage = clampPercent(percentage);
  } else if (isFiniteNumber(processed) && isFiniteNumber(total) && total > 0) {
    normalizedPercentage = clampPercent((processed / total) * 100);
  }

  const existing = ongoingDownloads.get(id);
  const nextEntry = {
    requestId: id,
    url: message.url ?? existing?.url,
    status: 'in-progress',
    progress: {
      percentage: normalizedPercentage,
      processed,
      total
    }
  };

  ongoingDownloads.set(id, existing ? { ...existing, ...nextEntry } : nextEntry);
  schedulePersistOngoingDownloads();

  // Update the extension badge with global progress percentage from all ongoing downloads
  const downloads = Array.from(ongoingDownloads.values());
  const totalPercentage = downloads.length
    ? Math.round(downloads.reduce((acc, d) => acc + (d.progress?.percentage || 0), 0) / downloads.length)
    : 0;
  browser.action.setBadgeText({ text: totalPercentage > 0 ? `${totalPercentage}%` : '' });
}

async function handleDownloadCompletion(id, failed = false, cancelled = false) {

  const existing = ongoingDownloads.get(id);
  if (existing) {
    // Remove from ongoing downloads
    ongoingDownloads.delete(id);
  }
  await persistOngoingDownloads();

  await refreshExtensionBadge();

  // Add request ID to session storage completed/failed lists.
  // Storage values may be missing, wrapped in an object, or legacy JSON strings.
  const toArray = (value) => {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
      } catch (e) {
        return [];
      }
    }
    return [];
  };

  const updateStatus = async () => {
    const completedRaw = await browser.storage.session.get('completedDownloads');
    const failedRaw = await browser.storage.session.get('failedDownloads');
    const completedDownloads = toArray(completedRaw?.completedDownloads);
    const failedDownloads = toArray(failedRaw?.failedDownloads);

    // Replace existing entries instead of duplicating when a retry flips status.
    const existingCompletedIndex = completedDownloads.indexOf(id);
    if (existingCompletedIndex !== -1) completedDownloads.splice(existingCompletedIndex, 1);
    const existingFailedIndex = failedDownloads.indexOf(id);
    if (existingFailedIndex !== -1) failedDownloads.splice(existingFailedIndex, 1);

    if (!cancelled) {
      if (!failed) {
        completedDownloads.push(id);
      } else {
        failedDownloads.push(id);
      }
    }

    await browser.storage.session.set({ completedDownloads, failedDownloads });
  };

  // Serialize the read-modify-write so two downloads finishing at the same
  // time cannot overwrite each other's completed/failed status.
  if (typeof withUrlLock === 'function') {
    await withUrlLock('__downloadStatus__', updateStatus);
  } else {
    await updateStatus();
  }
}

browser.runtime.onMessage.addListener((message) => {
  console.log("Received message in content script:", message?.action);
  switch (message.action) {
    case 'downloadRawMedia':
      return downloadRawMedia(message.url, message.fileName, message.headers, message.downloadMethod, message.request, message.skipCache, message.incognito).then(() => ({ success: true }))
      break;
    case 'downloadM3U8Offline':
      return downloadM3U8Offline(message.url, message.fileName, message.headers, message.downloadMethod, message.request, message.skipCache, message.incognito).then(() => ({ success: true }))
      break;
    case 'downloadMPDOffline':
      return downloadMPDOffline(message.url, message.fileName, message.headers, message.downloadMethod, message.request, message.skipCache, message.incognito).then(() => ({ success: true }))
      break;
    case 'getOngoingDownloads':
      return Promise.resolve(Array.from(ongoingDownloads.values()).map(d => ({ requestId: d.requestId, url: d.url, status: d.status, progress: d.progress })));
      break;
    case 'cancelDownload': {
      let cancelled = false;

      // A download may be waiting on a popup prompt (track selection, DRM
      // warning, ...). Resolve that prompt as cancelled even when the
      // download entry itself exists, otherwise the background stays stuck.
      const pendingPrompt = pendingPromptResolvers.get(message.requestId);
      if (pendingPrompt) {
        pendingPromptResolvers.delete(message.requestId);
        clearPendingPopupState(message.requestId).catch((error) => {
          console.error('Failed to clear pending popup state after cancel:', error);
        });
        pendingPrompt.resolve(null);
        cancelled = true;
      }

      const entry = ongoingDownloads.get(message.requestId);
      if (!entry) {
        return Promise.resolve({ cancelled });
      }

      if (entry.downloadId !== null && entry.downloadId !== undefined) {
        browser.downloads.cancel(entry.downloadId).catch((error) => {
          console.error('Failed to cancel browser download:', error);
        });
        // When cancellation cleanup is enabled, call browser.downloads.removeFile(entry.downloadId) here.
      }

      if (entry.abortController && !entry.abortController.signal.aborted) {
        entry.abortController.abort();
      }

      return Promise.resolve({ cancelled: true });
    }
    case 'popupResolved': {
      const pending = pendingPromptResolvers.get(message.requestId);
      if (pending) {
        pendingPromptResolvers.delete(message.requestId);
        pending.resolve(message.result || null);
      }
      // Always clear the stored prompt state, even if the background was
      // restarted while the popup was open and the resolver is gone.
      clearPendingPopupState(message.requestId).catch((error) => {
        console.error('Failed to clear pending popup state:', error);
      });
      return Promise.resolve({ success: true });
    }
    case 'refreshBadgeState':
      return refreshExtensionBadge().then(() => ({ success: true }));
    case 'removeQueuedAndroidDownloads':
      return removeQueuedAndroidDownloads(message.entries)
        .then(() => ({ success: true }));
  }
});

void recoverInterruptedDownloads();