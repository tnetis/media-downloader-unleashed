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

let ratingCount = 0;
let youtubeAlertHandled = false;
const activeProgressListeners = new Set();
sessionStorage.setItem('shownYoutubeAlert', 0); //To prevent multiple youtube alerts in the same session

const SVG_NS = 'http://www.w3.org/2000/svg';

function createSpriteIcon(iconId, idAttribute = null) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 -960 960 960');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `icons/icons.svg#${iconId}`);
  if (idAttribute) use.id = idAttribute;
  svg.appendChild(use);
  return { svg, use };
}

function setSpriteIcon(useElement, iconId) {
  if (useElement) useElement.setAttribute('href', `icons/icons.svg#${iconId}`);
}

function getProjectUrl(path = '') {
  const homepage = browser.runtime.getManifest().homepage_url || 'https://github.com/helloyanis/media-downloader-unleashed';
  return `${homepage.replace(/\/$/, '')}/${String(path).replace(/^\//, '')}`;
}

const VOLATILE_MEDIA_QUERY_KEYS = new Set([
  'bytestart', 'byteend', 'range', 'start', 'end', 'begin', 'rn', 'rbuf',
  'oh', 'oe', '__gda__', '_', 'expires', 'expire'
]);

function getMediaGroupKey(url) {
  try {
    const parsed = new URL(url);
    const params = Array.from(parsed.searchParams.entries())
      .filter(([key]) => !VOLATILE_MEDIA_QUERY_KEYS.has(key.toLowerCase()))
      .sort(([a], [b]) => a.localeCompare(b));
    const search = params.length ? `?${new URLSearchParams(params).toString()}` : '';
    return `${parsed.origin}${parsed.pathname}${search}`;
  } catch (error) {
    return normalizeUrlForComparison(url);
  }
}

function isRequestPartialResponse(request) {
  if (!request) return false;
  if (request.isPartialResponse === true) return true;
  if (request.isPartialResponse === false) return false;
  const headers = request.responseHeaders || [];
  const status = request.responseStatus ?? request.statusCode ?? 0;
  return getResponsePartialState(status, headers).isPartial;
}

function getSafeSourceHostname(request) {
  const referer = getRequestReferer(request);
  for (const candidate of [referer, request?.url]) {
    if (!candidate) continue;
    for (const value of [candidate, safeDecodeURI(candidate)]) {
      try {
        const hostname = new URL(value).hostname;
        if (hostname) return hostname;
      } catch (error) {
        // Try next candidate.
      }
    }
  }
  return browser.i18n.getMessage("requestSourceUnknown");
}

function formatRequestTimestamp(timeStamp) {
  if (timeStamp === null || timeStamp === undefined || timeStamp === '') return "??:??";
  const timestampNumber = Number(timeStamp);
  if (!Number.isFinite(timestampNumber) || timestampNumber <= 0) return "??:??";
  const date = new Date(timestampNumber);
  if (Number.isNaN(date.getTime())) return "??:??";
  return date.toLocaleTimeString(browser.i18n.getUILanguage());
}

let pendingPopupState = null; // Track if a popup is currently open
let isPopupClosing = false; // Track if the popup is closing

// Keep in-memory pending popup state synchronized across multiple popup tabs.
// This prevents a stale tab from re-saving a resolved popup state on close.
browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'session' || !changes.pendingPopupState) {
    return;
  }

  const newPendingState = changes.pendingPopupState.newValue || null;
  const oldPendingState = changes.pendingPopupState.oldValue || null;

  if (!newPendingState) {
    if (!pendingPopupState) {
      return;
    }
    // Only clear local state if it corresponds to the same pending request
    // that was removed from session storage.
    if (!oldPendingState || pendingPopupState.requestId === oldPendingState.requestId) {
      pendingPopupState = null;
    }
    return;
  }

  pendingPopupState = newPendingState;
});

document.addEventListener('DOMContentLoaded', () => {
  initializeDialogPreferences();

  // Check for queued Android downloads and trigger them
  triggerQueuedAndroidDownloadsIfAny();

  // Check for pending popups that were blocked by the popup page being closed
  restorePendingPopupIfExists();

  loadMediaList();
  refreshDownloadActivityList();

  const navbar = document.getElementById('navbar');
  navbar.addEventListener('change', () => {
    if (navbar.value === 'downloads') {
      refreshDownloadActivityList();
    }
  });

  document.getElementById('refresh-list').addEventListener('click', () => loadMediaList());
  const refreshListTop = document.getElementById('refresh-list-top');
  if (refreshListTop) refreshListTop.addEventListener('click', () => loadMediaList());
  const retryMediaList = document.getElementById('retry-media-list');
  if (retryMediaList) retryMediaList.addEventListener('click', () => loadMediaList());
  const mediaSearch = document.getElementById('media-search');
  if (mediaSearch) {
    mediaSearch.addEventListener('input', scheduleMediaListReload);
    mediaSearch.addEventListener('clear', scheduleMediaListReload);
  }
  const mediaFilter = document.getElementById('media-filter');
  if (mediaFilter) mediaFilter.addEventListener('change', () => loadMediaList());
  const mediaSort = document.getElementById('media-sort');
  if (mediaSort) mediaSort.addEventListener('change', () => loadMediaList());
  const showFragmentsToggle = document.getElementById('show-fragments');
  if (showFragmentsToggle) showFragmentsToggle.addEventListener('change', () => loadMediaList());
  const refreshDownloads = document.getElementById('refresh-downloads');
  if (refreshDownloads) refreshDownloads.addEventListener('click', () => refreshDownloadActivityList());
  document.getElementById('clear-list').addEventListener('click', () => {
    clearMediaList();
  });

  checkAndShowRatingBanner().catch((error) => console.warn('Could not initialize rating banner:', error));
  document.getElementById('dont-show-again-button').addEventListener('click', (event) => {
    dismissRatingBanner();
  });

  // Remind me later button
  document.getElementById('remind-me-later-button').addEventListener('click', async (event) => {
    const ratingBanner = document.getElementById('rating-banner');
    ratingBanner.hidden = true;
    // Reset install date to now so we remind in 7 days
    await browser.storage.local.set({ 'install-date': Temporal.Now.plainDateISO().toString() });
  });

  document.getElementById('rate-now-button').addEventListener('click', async (event) => {
    //Check the amount of ratings before opening the page
    try {
      const response = await fetch("https://addons.mozilla.org/api/v5/addons/addon/media-downloader-unleashed/");
      if (!response.ok) return;
      const ratingData = await response.json();
      ratingCount = ratingData?.ratings?.count ?? 0;
      console.log("Current rating count:", ratingCount);
      // Save rating count to local storage, in case the user opens a new extension window after rating
      await browser.storage.local.set({ 'ratings-at-attempt': ratingCount.toString() });
      // On focus we will check if the rating count increased
      window.onfocus = async () => {
        try {
          const focusResponse = await fetch("https://addons.mozilla.org/api/v5/addons/addon/media-downloader-unleashed/");
          if (focusResponse.ok) {
            const focusData = await focusResponse.json();
            const newRatingCount = focusData?.ratings?.count ?? ratingCount;
            console.log("New rating count:", newRatingCount);
            if (newRatingCount > ratingCount) {
              // User rated, dismiss the banner
              await dismissRatingBanner();
            }
          }
        } catch (error) {
          console.warn("Could not check rating count:", error);
        } finally {
          await browser.storage.local.remove("ratings-at-attempt");
          window.onfocus = null; // Remove the onfocus handler after it's been used
        }
      };
    } catch (error) {
      console.warn("Could not fetch rating count:", error);
    }
  })

  // Check if the options page is requested
  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('options') === 'true') {
    const settingsTab = document.querySelector('mdui-tab[value="settings"]');
    if (settingsTab) settingsTab.click();
  }

  // Track when the popup is about to close
  window.addEventListener('beforeunload', () => {
    isPopupClosing = true;
    if (pendingPopupState) {
      // Save the pending popup state before closing
      browser.storage.session.set({ pendingPopupState });
      browser.action.setBadgeText({ text: '!' });
      browser.action.setBadgeBackgroundColor({ color: '#FF9800' });
    }
  });

});

let queuedAndroidProcessing = false;

/**
 * Trigger queued Android downloads if any exist
 */
async function triggerQueuedAndroidDownloadsIfAny() {
  if (queuedAndroidProcessing) return;
  queuedAndroidProcessing = true;
  try {
    const queuedDownloads = await browser.storage.session.get('queuedAndroidDownloads')
      .then(r => Array.isArray(r.queuedAndroidDownloads) ? r.queuedAndroidDownloads : []);
    if (queuedDownloads.length > 0) {
      console.log(`Triggering ${queuedDownloads.length} queued Android downloads`);
      const processedEntries = [];
      for (const download of queuedDownloads) {
        let blobUrl = download.blobUrl || null;
        let createdObjectUrl = false;
        if (!blobUrl && download.key && typeof getQueuedDownloadBlob === 'function') {
          try {
            const blob = await getQueuedDownloadBlob(download.key);
            if (blob) {
              blobUrl = URL.createObjectURL(blob);
              createdObjectUrl = true;
            }
          } catch (error) {
            console.warn('Could not load queued download blob:', error);
          }
        }
        if (!blobUrl) {
          console.warn('Dropping queued download without a usable blob:', download.filename || download.requestId);
          if (download.key && typeof deleteQueuedDownloadBlob === 'function') {
            deleteQueuedDownloadBlob(download.key).catch(() => {});
          }
          processedEntries.push({ key: download.key, requestId: download.requestId, timestamp: download.timestamp });
          continue;
        }

        try {
          const a = document.createElement("a");
          a.href = blobUrl;
          a.download = download.filename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          if (download.key && typeof deleteQueuedDownloadBlob === 'function') {
            deleteQueuedDownloadBlob(download.key).catch(() => {});
          }
          processedEntries.push({ key: download.key, requestId: download.requestId, timestamp: download.timestamp });
        } catch (error) {
          console.error('Could not trigger queued download:', error);
          if (createdObjectUrl) {
            URL.revokeObjectURL(blobUrl);
          }
          continue;
        }

        // Small delay to avoid browser blocking multiple downloads at once
        await new Promise(resolve => setTimeout(resolve, 100));
        // Revoke the blob URL later so the browser has time to read it;
        // revoking immediately after click can abort the download.
        setTimeout(() => {
          try { URL.revokeObjectURL(blobUrl); } catch (error) { console.warn('Could not revoke queued download URL:', error); }
        }, 60000);
      }
      if (processedEntries.length > 0) {
        try {
          // Let the background remove only the entries processed here,
          // serialized with new enqueues so concurrent tracks are not lost.
          await browser.runtime.sendMessage({
            action: 'removeQueuedAndroidDownloads',
            entries: processedEntries
          });
        } catch (error) {
          console.warn('Could not remove processed queued downloads:', error);
        }
      }
    }
  } catch (error) {
    console.error('Error triggering queued Android downloads:', error);
  } finally {
    queuedAndroidProcessing = false;
  }
}

/**
 * Restore pending popup if it was blocked by the popup page being closed
 */
async function restorePendingPopupIfExists() {
  try {
    const stored = await browser.storage.session.get('pendingPopupState').then(r => r.pendingPopupState);
    if (stored) {
      console.log('Restoring pending popup:', stored);
      
      // Restore and display the pending popup based on its type
      if (stored.type === 'streamVideoTracks' || stored.type === 'streamAudioTracks') {
        await promptStreamVariant(stored.variants || [], stored.url, stored.requestId, stored.audioTracks || [], stored.type === 'streamAudioTracks' ? 'audio' : 'video');
      } else if (stored.type === 'drmWarning') {
        await promptDRMWarning(stored.requestId);
      } else if (stored.type === 'mpdVideoRepresentation') {
        await promptMPDVideoRepresentation(stored.reps, "video", stored.requestId);
      } else if (stored.type === 'mpdAudioRepresentation') {
        await promptMPDVideoRepresentation(stored.reps, "audio", stored.requestId);
      }
    }
  } catch (error) {
    console.error('Error restoring pending popup:', error);
  }
}

// Check if we should show the rating banner
async function checkAndShowRatingBanner() {

  if (typeof Temporal !== 'undefined') {
    if (!await browser.storage.local.get('install-date') || !(await browser.storage.local.get('install-date')).hasOwnProperty('install-date')) {
      await browser.storage.local.set({ 'install-date': Temporal.Now.plainDateISO().toString() });
      return;
    }

    const installDate = Temporal.PlainDate.from(await browser.storage.local.get('install-date').then(result => result['install-date']));
    const hasRated = await browser.storage.local.get('has-rated').then(result => result['has-rated']);
    const now = Temporal.Now.plainDateISO();

    const daysSinceInstall = now.since(installDate).days
    if (daysSinceInstall >= 7 && !hasRated) {
      const ratingAttempt = await browser.storage.local.get("ratings-at-attempt");
      if (ratingAttempt["ratings-at-attempt"] !== undefined) {
        // User has attempted to rate, check if the ratings are higher than the stored ones
        try {
          const response = await fetch("https://addons.mozilla.org/api/v5/addons/addon/media-downloader-unleashed/");
          if (!response.ok) return;
          const ratingData = await response.json();
          const newRatingCount = ratingData?.ratings?.count ?? 0;
          const previousRatingCount = parseInt(ratingAttempt["ratings-at-attempt"], 10);
          if (newRatingCount > previousRatingCount) {
            // User rated, do not show the banner
            return dismissRatingBanner();
          }
        } catch (error) {
          console.warn("Could not check rating count:", error);
          return;
        }
      }
      // Show the rating banner
      const ratingBanner = document.getElementById('rating-banner');
      ratingBanner.hidden = false; //Show the banner
    }
  } else {
    // If Temporal is not supported (Chrome), don't show the banner
  }
}

// Dismiss the rating banner
async function dismissRatingBanner() {
  const ratingBanner = document.getElementById('rating-banner');
  ratingBanner.hidden = true;
  await browser.storage.local.set({ 'has-rated': 'true' });
}

/**
 * Show a dialog with a message and an optional title.
 * This function creates a dialog element, adds a title and message to it, and provides buttons for reporting an issue or closing the dialog. Used when an error occurs or when the user needs to be informed about something.
 * @param {String} message The message to display in the dialog
 * @param {String} [title=null] The title of the dialog, if not provided a random error title will be used
 * @returns {void} Does not return anything, but creates a dialog element in the DOM
*/
function showDialog(message, title = null, errorData = null) {
  const dialog = document.createElement('mdui-dialog');
  dialog.setAttribute('close-on-esc', 'true');
  dialog.setAttribute('close-on-overlay-click', 'true');
  //Add the title to the dialog
  const titleElement = document.createElement('div');
  titleElement.setAttribute('slot', 'headline');
  const errorTitles = [browser.i18n.getMessage("errorTitle1"), browser.i18n.getMessage("errorTitle2"), browser.i18n.getMessage("errorTitle3"), browser.i18n.getMessage("errorTitle4"), browser.i18n.getMessage("errorTitle5"), browser.i18n.getMessage("errorTitle6")];
  if (title) {
    titleElement.textContent = title;
  } else {
    titleElement.textContent = errorTitles[~~(Math.random() * errorTitles.length)];
  }

  dialog.appendChild(titleElement);

  //Add the message to the dialog. Error messages can contain
  //semi-controlled text (URLs, exception messages), so never render them as HTML.
  const messageElement = document.createElement('div');
  messageElement.setAttribute('slot', 'description');
  messageElement.textContent = String(message ?? '');
  dialog.appendChild(messageElement);

  //Add an buttons to the dialog
  const reportButton = document.createElement('mdui-button');
  reportButton.variant = "text"
  reportButton.textContent = browser.i18n.getMessage("reportIssue");
  reportButton.slot = 'action';
  reportButton.addEventListener('click', async () => {
    reportButton.disabled = true;
    if (!await shareDiagnosticData(errorData)) reportButton.disabled = false;
  });
  dialog.appendChild(reportButton);

  const okButton = document.createElement('mdui-button');
  okButton.variant = "text"
  okButton.textContent = browser.i18n.getMessage("okButton");
  okButton.slot = 'action';
  okButton.addEventListener('click', () => {
    dialog.removeAttribute('open');
  });
  dialog.appendChild(okButton);

  document.body.appendChild(dialog);
  dialog.setAttribute('open', true)
}

async function getDialogPreference(preferenceKey) {
  const result = await browser.storage.local.get(preferenceKey);
  return result[preferenceKey] ?? '0';
}

async function setDialogPreference(preferenceKey, value) {
  await browser.storage.local.set({ [preferenceKey]: String(value) });
}

async function initializeDialogPreferences() {
  const storedPreferences = await browser.storage.local.get(Object.values(dialogPreferenceKeys));
  const missingPreferences = {};

  for (const preferenceKey of Object.values(dialogPreferenceKeys)) {
    if (storedPreferences[preferenceKey] === undefined) {
      missingPreferences[preferenceKey] = '0';
    }
  }

  if (Object.keys(missingPreferences).length > 0) {
    await browser.storage.local.set(missingPreferences);
  }
}

async function showDontRemindMeSnackbar(message, preferenceKey) {
  mdui.snackbar({
    message,
    action: browser.i18n.getMessage("dontRemindMeSnackbarAction"),
    closeable: true,
    autoCloseDelay: 10000,
    onActionClick: async () => {
      await setDialogPreference(preferenceKey, '2');
    }
  });
}

async function showPreferenceAwareCompletionNotice({ preferenceKey, headline, description }) {
  const preferenceValue = await getDialogPreference(preferenceKey);

  if (preferenceValue === '2') {
    return;
  }

  if (preferenceValue === '1') {
    await showDontRemindMeSnackbar(headline, preferenceKey);
    return;
  }

  await showDialogCustom({
    headline,
    description,
    confirmText: browser.i18n.getMessage("okButton"),
    showTextField: false,
    showCheckbox: true,
    showCancelButton: false,
    checkboxLabel: browser.i18n.getMessage("dontRemindMeCheckbox"),
    onConfirm: async (checked) => {
      if (checked) {
        await setDialogPreference(preferenceKey, '1');
      }
    },
  });
}

/**
 * Show a customizable dialog with options for headline, description, confirm and cancel buttons, and an optional text field. This function is used to ask the user for input or confirmation before performing an action.
 * @param {Object} options An object containing the options for the dialog
 */
async function showDialogCustom({
  headline = "",
  description = "",
  confirmText = "OK",
  cancelText = "Cancel",
  onConfirm = () => { },
  onCancel = () => { },
  showTextField = true,
  showCheckbox = false,
  checkboxLabel = "",
  showCancelButton = true,
  textFieldOptions = {},
  showDontShowAgainCheckbox = false,
  onDontShowAgainChange = null
}) {
  return new Promise((resolve) => {

    const dialog = document.createElement("mdui-dialog");
    dialog.setAttribute('close-on-esc', 'true');
    dialog.setAttribute('close-on-overlay-click', 'true');
    let settled = false;

    if (showDontShowAgainCheckbox) {
      showCheckbox = true;
      if (!checkboxLabel) {
        checkboxLabel = browser.i18n.getMessage("dontRemindMeCheckbox");
      }
    }

    // ----- Headline -----
    const headlineElement = document.createElement("div");
    headlineElement.setAttribute("slot", "headline");
    headlineElement.textContent = headline;
    dialog.appendChild(headlineElement);

    // ----- Body ------
    const dialogBodyElement = document.createElement("div");
    dialogBodyElement.className = "dialog-body";
    dialog.appendChild(dialogBodyElement);

    // ----- Description -----
    const descriptionElement = document.createElement("div");
    descriptionElement.setAttribute("slot", "description");
    descriptionElement.innerHTML = description;
    dialogBodyElement.appendChild(descriptionElement);

    // ----- Text Field -----
    const textField = document.createElement("mdui-text-field");
    textField.setAttribute("slot", "description");

    for (const [key, val] of Object.entries(textFieldOptions)) {
      if (val !== undefined && val !== null) {
        textField.setAttribute(key, val);
      }
    }
    if (showTextField) {
      dialogBodyElement.appendChild(textField);
    }

    const checkbox = document.createElement("mdui-checkbox");
    checkbox.id = `dialog-checkbox-${Math.random().toString(36).slice(2)}`;
    checkbox.innerText = checkboxLabel;

    if (showCheckbox) {
      dialogBodyElement.appendChild(checkbox);
    }
    if (showCheckbox && typeof onDontShowAgainChange === 'function') {
      checkbox.addEventListener('change', () => {
        Promise.resolve(onDontShowAgainChange(checkbox.checked)).catch((error) => {
          console.error('Error saving dialog preference:', error);
        });
      });
    }

    // ----- Cancel Button -----
    if (showCancelButton) {
      const cancelBtn = document.createElement("mdui-button");
      cancelBtn.variant = "text";
      cancelBtn.slot = "action";
      cancelBtn.textContent = cancelText;
      cancelBtn.addEventListener("click", () => {
        if (settled) return;
        settled = true;
        dialog.removeAttribute("open");
        Promise.resolve(onCancel())
          .catch((error) => console.error('Error in dialog cancel handler:', error))
          .finally(() => resolve(false));
      });
      dialog.appendChild(cancelBtn);
    }

    // ----- Confirm Button -----
    const confirmBtn = document.createElement("mdui-button");
    confirmBtn.variant = "text";
    confirmBtn.slot = "action";
    confirmBtn.textContent = confirmText;
    confirmBtn.addEventListener("click", () => {
      if (settled) return;
      settled = true;
      dialog.removeAttribute("open");
      const checkboxValue = showCheckbox ? checkbox.checked : undefined;
      const callbackResult = showTextField
        ? onConfirm(textField.value, checkboxValue)
        : onConfirm(checkboxValue);
      Promise.resolve(callbackResult)
        .catch((error) => console.error('Error in dialog confirm handler:', error))
        .finally(() => resolve(true));
    });
    dialog.appendChild(confirmBtn);

    // Dismissing the dialog with Escape or the backdrop must settle the
    // promise too; otherwise callers (e.g. the DRM warning) stay pending
    // forever and the background download never receives a response.
    dialog.addEventListener('closed', () => {
      if (settled) return;
      settled = true;
      Promise.resolve(onCancel())
        .catch((error) => console.error('Error in dialog close handler:', error))
        .finally(() => resolve(false));
    });

    // Show dialog
    document.body.appendChild(dialog);
    dialog.setAttribute("open", true);
  });
}


async function shareDiagnosticData(errorData) {
  console.log("Sharing diagnostic data:", errorData);
  const manifest = browser.runtime.getManifest();
  const title = `[Bug] ${errorData?.error || 'Download issue'}`.slice(0, 120);
  const body = [
    '### What happened?',
    String(errorData?.error || 'N/A'),
    '',
    '### Media URL',
    String(errorData?.url || 'N/A'),
    '',
    '### Environment',
    `- Extension version: ${manifest.version}`,
    `- User agent: ${navigator.userAgent}`,
    '',
    '<!-- Please review the report before submitting and remove anything private. -->'
  ].join('\n');
  const issueUrl = new URL(getProjectUrl('issues/new'));
  issueUrl.searchParams.set('template', 'bug_report.yml');
  issueUrl.searchParams.set('title', title);
  issueUrl.searchParams.set('body', body);
  window.open(issueUrl.href, '_blank');
  return true;
}

/**
 * Normalizes a value to an array of session IDs.
 * @param {*} value The value to normalize.
 * @returns {string[]} An array of session IDs.
 */
function normalizeSessionList(value) {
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

function isManifestRequest(url, request) {
  let pathname;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch (error) {
    return false;
  }
  const contentType = normalizeContentType(getHeaderValue(request?.responseHeaders, 'content-type'));

  return pathname.endsWith('.m3u8') ||
    pathname.endsWith('.mpd') ||
    contentType.includes('applicationxmpegurl') ||
    contentType.includes('applicationvndapplempegurl') ||
    contentType.includes('applicationdashxml');
}

// Read the cached response body for a manifest URL from IndexedDB. This is used to extract segment URLs for DASH and HLS streams, as the manifest file contains the list of segments to download.
async function readCachedManifestText(url) {
  return await browser.runtime.sendMessage({
    action: 'readCachedBodyText',
    url,
    incognito: !!browser.extension?.inIncognitoContext
  });
}

// Build an index of manifest URLs and their associated segment URLs for all media requests. This is used to determine which segment URLs should be hidden from the user interface, as they are part of a manifest-based stream.
async function buildManifestSegmentIndex(mediaRequests) {
  const manifestIndex = new Map();

  const manifestCandidates = [];
  for (const [url, requests] of Object.entries(mediaRequests || {})) {
    try {
      const request = Array.isArray(requests) ? requests[0] : null;
      if (!request || !isManifestRequest(url, request)) continue;
      manifestCandidates.push({ url, origin: new URL(url).origin });
    } catch (error) {
      console.debug('Skipping invalid manifest URL while building segment index:', url, error);
    }
  }

  await Promise.all(manifestCandidates.map(async ({ url, origin }) => {
    try {
      const manifestText = await readCachedManifestText(url);
      if (!manifestText) return;

      const segmentUrls = collectSegmentUrlsFromManifest(manifestText, url);
      if (segmentUrls.size === 0) {
        // Master playlists and manifests with byte-range/SegmentBase
        // references do not enumerate segment URLs. Do not mark the origin as
        // fully indexed in that case: shouldHideSegment() would skip its
        // extension/content-type fallbacks for every resource on the origin.
        return;
      }
      const existing = manifestIndex.get(origin) || { hasReadableManifest: false, segments: new Set() };
      existing.hasReadableManifest = true;
      for (const segmentUrl of segmentUrls) {
        existing.segments.add(segmentUrl);
      }
      manifestIndex.set(origin, existing);
    } catch (error) {
      console.debug('Could not parse cached manifest for segment index:', url, error);
    }
  }));

  return manifestIndex;
}

// Determine if a given URL should be hidden from the user interface as a stream segment. This function checks if the URL is part of a manifest-based stream by looking it up in the manifest index, and also applies heuristics based on content type and file extension to identify potential segment URLs if the manifest is not readable.
function shouldHideSegment(url, request, manifestIndex) {
  const mediaURL = new URL(url);
  const originData = manifestIndex.get(mediaURL.origin);
  const normalizedUrl = normalizeUrlForComparison(url);

  if (isManifestRequest(url, request)) {
    return false;
  }

  if (originData?.hasReadableManifest) {
    return originData.segments.has(normalizedUrl);
  }

  const pathname = mediaURL.pathname.toLowerCase();
  const resHeaders = request?.responseHeaders || [];
  const contentType = getHeaderValue(resHeaders, 'content-type').toLowerCase();
  const contentLengthHeader = getHeaderValue(resHeaders, 'content-length');
  const contentLength = contentLengthHeader ? parseInt(contentLengthHeader, 10) : null;

  const segmentContentTypeRe = /video\/mp2t|video\/iso\.segment|application\/octet-stream|video\/x-mpegurl/i;
  const segmentExtRe = /\.(ts|m4s|seg|frag|fragment)(?:$|\?)/i;
  const subtitleExtRe = /\.(srt|vtt|sub|ass|ssa|idx|ttml|dfxp)(?:$|\?)/i;
  const mayBeSubtitle = subtitleExtRe.test(pathname);

  const looksLikeSegmentByType = contentType && segmentContentTypeRe.test(contentType);
  const looksLikeSegmentByExt = segmentExtRe.test(pathname);


  if ((looksLikeSegmentByType && !mayBeSubtitle) || looksLikeSegmentByExt) {
    console.debug('Hiding stream segment:', url, { contentType, contentLength });
    return true;
  }

  return false;
}

function isDownloadCancelledError(error) {
  const message = (error && error.message) ? error.message : String(error || '');
  return message.includes('DOWNLOAD_CANCELLED') || /abort|cancel/i.test(message);
}

function createProgressUI(requestId) {
  const progressContainer = document.createElement('div');
  progressContainer.className = 'download-progress';

  const loadingBar = document.createElement('mdui-linear-progress');
  loadingBar.setAttribute('indeterminate', 'true');

  const cancelButton = document.createElement('mdui-button-icon');
  cancelButton.variant = 'standard';
  cancelButton.setAttribute('title', browser.i18n.getMessage("cancelDownloadButton"));
  cancelButton.setAttribute('aria-label', browser.i18n.getMessage("cancelDownloadButton"));
  cancelButton.addEventListener('click', async () => {
    cancelButton.disabled = true;
    try {
      await browser.runtime.sendMessage({ action: 'cancelDownload', requestId });
    } catch (error) {
      cancelButton.disabled = false;
      console.error('Error cancelling download:', error);
    }
  });

  const cancelIconContainer = document.createElement('mdui-icon');
  const cancelIcon = createSpriteIcon('cancel');
  cancelIconContainer.appendChild(cancelIcon.svg);
  cancelButton.appendChild(cancelIconContainer);

  progressContainer.appendChild(loadingBar);
  progressContainer.appendChild(cancelButton);

  return { progressContainer, loadingBar, cancelButton };
}

/**
 * Load the media list from the background script and display it in the window.
 * This function retrieves media requests from the background script, filters them based on MIME types and file extensions, and displays them in a list format.
 * It's a chunky bit of code, but it does what it's supposed to so it's staying there ヾ(⌐■_■)ノ♪
 */
let mediaListReloadTimer = null;
let mediaListLoadCounter = 0;
let downloadActivityRefreshTimer = null;

function scheduleDownloadActivityRefresh() {
  const navbar = document.getElementById('navbar');
  if (!navbar || navbar.value !== 'downloads') return;
  // Throttle instead of debouncing so continuous progress messages still
  // refresh the list regularly.
  if (downloadActivityRefreshTimer) return;
  downloadActivityRefreshTimer = setTimeout(() => {
    downloadActivityRefreshTimer = null;
    void refreshDownloadActivityList();
  }, 250);
}

let downloadActivityRefreshCounter = 0;

async function refreshDownloadActivityList() {
  const refreshToken = ++downloadActivityRefreshCounter;
  const list = document.getElementById('download-activity-list');
  const emptyState = document.getElementById('downloads-empty-state');
  if (!list || !emptyState) return;

  let ongoingDownloads = [];
  let queuedDownloads = [];
  try {
    ongoingDownloads = await browser.runtime.sendMessage({ action: 'getOngoingDownloads' }) || [];
  } catch (error) {
    console.warn('Could not get ongoing downloads:', error);
  }
  try {
    const storedQueued = await browser.storage.session.get('queuedAndroidDownloads');
    queuedDownloads = Array.isArray(storedQueued?.queuedAndroidDownloads) ? storedQueued.queuedAndroidDownloads : [];
  } catch (error) {
    console.warn('Could not get queued downloads:', error);
  }
  if (refreshToken !== downloadActivityRefreshCounter) return;
  list.innerHTML = '';

  if (ongoingDownloads.length === 0 && queuedDownloads.length === 0) {
    emptyState.hidden = false;
    return;
  }
  emptyState.hidden = true;

  const createActivityIcon = (iconId) => {
    const icon = document.createElement('mdui-icon');
    icon.className = 'download-activity-icon';
    icon.appendChild(createSpriteIcon(iconId).svg);
    return icon;
  };

  for (const download of ongoingDownloads) {
    const item = document.createElement('div');
    item.className = 'download-activity-item';
    item.appendChild(createActivityIcon('download'));

    const info = document.createElement('div');
    info.className = 'download-activity-info';
    const title = document.createElement('div');
    title.className = 'download-activity-title';
    title.textContent = getFileName(download.url) || download.url || download.requestId;
    info.appendChild(title);

    const percentage = download.progress?.percentage;
    const status = document.createElement('div');
    status.className = 'download-activity-status';
    status.textContent = (typeof percentage === 'number' && Number.isFinite(percentage))
      ? browser.i18n.getMessage('downloadingProgressStatus', [String(percentage)])
      : browser.i18n.getMessage('downloadingUnknownProgressStatus');
    info.appendChild(status);

    const progressBar = document.createElement('mdui-linear-progress');
    if (typeof percentage === 'number' && Number.isFinite(percentage)) {
      progressBar.value = percentage / 100;
    } else {
      progressBar.setAttribute('indeterminate', 'true');
    }
    info.appendChild(progressBar);
    item.appendChild(info);

    const cancelButton = document.createElement('mdui-button-icon');
    cancelButton.setAttribute('title', browser.i18n.getMessage('cancelDownloadButton'));
    cancelButton.setAttribute('aria-label', browser.i18n.getMessage('cancelDownloadButton'));
    cancelButton.appendChild(createSpriteIcon('cancel').svg);
    cancelButton.addEventListener('click', async () => {
      cancelButton.disabled = true;
      try {
        await browser.runtime.sendMessage({ action: 'cancelDownload', requestId: download.requestId });
      } catch (error) {
        console.error('Could not cancel download:', error);
        cancelButton.disabled = false;
      }
      scheduleDownloadActivityRefresh();
    });
    item.appendChild(cancelButton);
    list.appendChild(item);
  }

  for (const download of queuedDownloads) {
    const item = document.createElement('div');
    item.className = 'download-activity-item queued';
    item.appendChild(createActivityIcon('download'));
    const info = document.createElement('div');
    info.className = 'download-activity-info';
    const title = document.createElement('div');
    title.className = 'download-activity-title';
    title.textContent = download.filename || getFileName(download.url) || browser.i18n.getMessage('queuedDownloadFallbackName');
    info.appendChild(title);
    const status = document.createElement('div');
    status.className = 'download-activity-status';
    status.textContent = browser.i18n.getMessage('queuedAndroidDownloadStatus');
    info.appendChild(status);
    item.appendChild(info);
    list.appendChild(item);
  }
}

function scheduleMediaListReload() {
  clearTimeout(mediaListReloadTimer);
  mediaListReloadTimer = setTimeout(() => loadMediaList(), 250);
}

function appendListSeparator(container, translationKey) {
  const separator = document.createElement('mdui-list-subheader');
  separator.setAttribute('nonclickable', 'true');
  separator.classList.add('separator');
  separator.textContent = browser.i18n.getMessage(translationKey);
  container.appendChild(separator);
}

function addDownloadHelpLink(mediaDiv) {
  try {
    if (!mediaDiv.querySelector('.download-help-link')) {
      const helpLink = document.createElement('a');
      helpLink.className = 'download-help-link';
      helpLink.href = getProjectUrl('wiki/Troubleshooting#file-saving-errors');
      helpLink.target = '_blank';
      helpLink.rel = 'noopener';
      helpLink.textContent = browser.i18n.getMessage("downloadNotStartedHelpLink");
      mediaDiv.appendChild(helpLink);
    }
  } catch (e) {
    console.warn('Could not append download help link', e);
  }
}

function setDownloadIconState(mediaDiv, state) {
  const iconUse = mediaDiv.querySelector('.download-icon-path');
  setSpriteIcon(iconUse, state === 'done' ? 'download-done' : state === 'failed' ? 'download-error' : 'download');
}

/**
 * Load the media list from the background script and display it in the window.
 */
function loadMediaList() {
  const loadToken = ++mediaListLoadCounter;
  const mediaContainer = document.getElementById('media-list');
  const loadingBar = document.getElementById('loading-media-list');
  const loadingState = document.getElementById('media-loading-state');
  const emptyState = document.getElementById('media-empty-state');
  const errorState = document.getElementById('media-error-state');
  const errorMessage = document.getElementById('media-error-message');
  const countLabel = document.getElementById('media-count');
  const hiddenSegmentsInfo = document.getElementById('hidden-segments-info');
  const hiddenFragmentsInfo = document.getElementById('hidden-fragments-info');
  const endOfMediaList = document.getElementById('end-of-media-list');
  const endOfMediaListLink = document.getElementById('end-of-media-list-link');
  const androidEndNote = document.getElementById('end-of-media-list-android');

  for (const listener of activeProgressListeners) {
    try { browser.runtime.onMessage.removeListener(listener); } catch (error) { console.warn('Could not remove stale progress listener:', error); }
  }
  activeProgressListeners.clear();

  mediaContainer.innerHTML = '';
  loadingState.hidden = false;
  loadingBar.hidden = false;
  emptyState.hidden = true;
  errorState.hidden = true;
  hiddenSegmentsInfo.hidden = true;
  if (hiddenFragmentsInfo) hiddenFragmentsInfo.hidden = true;
  if (endOfMediaList) endOfMediaList.hidden = true;
  if (countLabel) countLabel.textContent = '';
  if (endOfMediaListLink) {
    endOfMediaListLink.href = `${getProjectUrl('issues/new')}?template=media_request.yml`;
  }
  if (androidEndNote) {
    androidEndNote.hidden = !navigator.userAgent.includes('Mobile;');
  }

  browser.runtime.sendMessage({
    action: 'getMediaRequests',
    tabId: parseInt(new URLSearchParams(window.location.search).get('tabId'), 10)
  }).then(async (mediaRequests) => {
    const detectionSettings = await browser.storage.local.get(['mime-detection', 'url-detection', 'hide-segments']);
    if (loadToken !== mediaListLoadCounter) return;
    const useMimeDetection = isEnabledSetting(detectionSettings['mime-detection'], true);
    const useUrlDetection = isEnabledSetting(detectionSettings['url-detection'], true);
    const hideSegments = isEnabledSetting(detectionSettings['hide-segments'], true);

    const searchQuery = String(document.getElementById('media-search')?.value || '').trim().toLowerCase();
    const filterValue = document.getElementById('media-filter')?.value || 'all';
    const sortValue = document.getElementById('media-sort')?.value || 'newest';
    const showFragments = !!document.getElementById('show-fragments')?.checked;

    const ongoingDownloads = await browser.runtime.sendMessage({ action: 'getOngoingDownloads' }) || [];
    if (loadToken !== mediaListLoadCounter) return;
    const completedRaw = await browser.storage.session.get('completedDownloads');
    const failedRaw = await browser.storage.session.get('failedDownloads');
    const completedDownloads = normalizeSessionList(completedRaw?.completedDownloads);
    const failedDownloads = normalizeSessionList(failedRaw?.failedDownloads);
    const currentTabId = parseInt(new URLSearchParams(window.location.search).get('tabId'), 10);
    const manifestSegmentIndex = hideSegments ? await buildManifestSegmentIndex(mediaRequests) : new Map();
    if (loadToken !== mediaListLoadCounter) return;

    let hiddenSegmentCount = 0;
    const entries = [];

    for (const url in mediaRequests) {
      const requests = mediaRequests[url];
      let mediaURL;
      try {
        mediaURL = new URL(url);
      } catch (error) {
        continue;
      }

      if (mediaURL.hostname.includes("youtube.com") || mediaURL.hostname.includes("youtu.be") || mediaURL.hostname.includes("googlevideo.com")) {
        void handleYoutubeMediaRequest(url).catch((error) => console.warn('Error handling YouTube media request:', error));
        continue;
      }

      if (!Array.isArray(requests) || requests.length === 0) {
        continue;
      }

      // Pick the best request for display, but keep the original array order
      // for size-selector indices so downloads/previews resolve to the same
      // request stored by the background.
      const primaryRequest = [...requests].sort((a, b) =>
        Number(isRequestPartialResponse(a)) - Number(isRequestPartialResponse(b)) ||
        (parseInt(b?.size, 10) || 0) - (parseInt(a?.size, 10) || 0) ||
        (Number(b?.timeStamp) || 0) - (Number(a?.timeStamp) || 0)
      )[0] || requests[0];
      const firstRequest = primaryRequest;
      const contentType = getHeaderValue(firstRequest?.responseHeaders, 'content-type').toLowerCase();
      let mimeMatch = false;
      if (useMimeDetection && Array.isArray(firstRequest?.responseHeaders)) {
        mimeMatch = firstRequest.responseHeaders.some(header => {
          const normalizedValue = normalizeContentType(header?.value);
          return MEDIA_TYPES_NORMALIZED.some(type => normalizedValue.includes(type)) ||
            normalizedValue.includes('video') || normalizedValue.includes('audio');
        });
      }
      const urlMatch = useUrlDetection
        ? fileExtensions.some(ext => mediaURL.pathname.toLowerCase().endsWith(ext))
        : false;

      if (hideSegments && shouldHideSegment(url, firstRequest, manifestSegmentIndex)) {
        hiddenSegmentCount++;
        continue;
      }

      if ((useMimeDetection || useUrlDetection) && !(mimeMatch || urlMatch)) {
        continue;
      }

      const displayName = firstRequest?.name || getFileName(url) || url;
      if (searchQuery && !`${displayName} ${url}`.toLowerCase().includes(searchQuery)) {
        continue;
      }

      const kind = getMediaKind(url, contentType);
      if (filterValue !== 'all' && kind !== filterValue) {
        continue;
      }

      const requestSizes = requests.map(request => parseInt(request?.size, 10) || 0);
      const isPartial = requests.length > 0 && requests.every(request => isRequestPartialResponse(request));
      const isManifest = isManifestRequest(url, firstRequest);

      entries.push({
        url,
        requests,
        primaryRequest,
        mediaURL,
        kind,
        displayName,
        contentType,
        timeStamp: Number(firstRequest?.timeStamp) || 0,
        size: requestSizes.length ? Math.max(...requestSizes) : 0,
        isPartial,
        isManifest,
        isFromCurrentTab: Number.isFinite(currentTabId) && requests.some(request => request.tabId === currentTabId)
      });
    }

    const getEntryRank = (entry) => {
      if (entry.isManifest) return 0;
      if (entry.isPartial) return 2;
      return 1;
    };

    const groupMap = new Map();
    for (const entry of entries) {
      const key = `${getMediaGroupKey(entry.url)}|${entry.kind}`;
      if (!groupMap.has(key)) groupMap.set(key, []);
      groupMap.get(key).push(entry);
    }

    let hiddenFragmentCount = 0;
    const groupedEntries = [];
    for (const groupEntries of groupMap.values()) {
      groupEntries.sort((a, b) =>
        getEntryRank(a) - getEntryRank(b) ||
        (b.size || 0) - (a.size || 0) ||
        (b.timeStamp || 0) - (a.timeStamp || 0)
      );
      const best = groupEntries[0];
      const partialEntries = groupEntries.filter(entry => entry.isPartial);
      if (best.isPartial) {
        if (showFragments) {
          for (const entry of groupEntries) {
            entry.groupedVariantCount = groupEntries.length;
            groupedEntries.push(entry);
          }
        } else {
          hiddenFragmentCount += groupEntries.length;
        }
        continue;
      }
      if (showFragments) {
        for (const entry of partialEntries) {
          entry.groupedVariantCount = groupEntries.length;
          groupedEntries.push(entry);
        }
      } else {
        hiddenFragmentCount += partialEntries.length;
        best.hiddenPartialCount = partialEntries.length;
      }
      best.groupedVariantCount = groupEntries.length;
      groupedEntries.push(best);
    }

    const compareEntries = (a, b) => {
      const rankDiff = getEntryRank(a) - getEntryRank(b);
      if (rankDiff !== 0) return rankDiff;
      switch (sortValue) {
        case 'oldest':
          return (a.timeStamp || 0) - (b.timeStamp || 0);
        case 'name':
          return a.displayName.localeCompare(b.displayName);
        case 'size':
          return (b.size || 0) - (a.size || 0);
        case 'newest':
        default:
          return (b.timeStamp || 0) - (a.timeStamp || 0);
      }
    };

    const tabEntries = groupedEntries.filter(entry => entry.isFromCurrentTab).sort(compareEntries);
    const otherEntries = groupedEntries.filter(entry => !entry.isFromCurrentTab).sort(compareEntries);
    const orderedEntries = [...tabEntries, ...otherEntries];

    if (countLabel) {
      countLabel.textContent = browser.i18n.getMessage('mediaFoundCount', [String(orderedEntries.length)]);
    }

    const createIconElement = (iconId, className = null) => {
      const icon = document.createElement('mdui-icon');
      if (className) icon.className = className;
      icon.appendChild(createSpriteIcon(iconId).svg);
      return icon;
    };

    const renderMediaEntry = async (entry) => {
      const { url, requests, mediaURL, kind } = entry;
      const firstRequest = entry.primaryRequest || requests[0];

      let iconId = 'media-file';
      if (kind === 'stream') {
        let manifestText = null;
        try {
          manifestText = await readCachedManifestText(url);
        } catch (error) {
          console.debug('Could not read cached manifest for icon:', url, error);
        }
        if (loadToken !== mediaListLoadCounter) return;
        if (manifestText && manifestText.includes('RESOLUTION=')) {
          iconId = 'media-stream-video';
        } else if (manifestText && manifestText.includes('TYPE=AUDIO')) {
          iconId = 'media-audio';
        } else if (manifestText && (manifestText.includes('<MPD') || manifestText.includes(':MPD'))) {
          iconId = 'media-video';
        } else {
          iconId = 'media-stream';
        }
      } else if (kind === 'video') {
        iconId = 'media-video';
      } else if (kind === 'audio') {
        iconId = 'media-audio';
      } else if (kind === 'subtitle') {
        iconId = 'media-subtitle';
      }

      const mediaDiv = document.createElement('article');
      mediaDiv.className = 'media-card';
      mediaDiv.dataset.url = url;
      mediaDiv.dataset.kind = kind;

      const header = document.createElement('div');
      header.className = 'media-card-header';
      const mediaIconContainer = createIconElement(iconId, 'media-card-icon');
      mediaIconContainer.setAttribute('aria-hidden', 'true');

      const infoDiv = document.createElement('div');
      infoDiv.className = 'media-card-info';
      const fileNameDiv = document.createElement('div');
      fileNameDiv.className = 'media-title';
      fileNameDiv.textContent = firstRequest?.name || getFileName(url) || url;
      infoDiv.appendChild(fileNameDiv);

      if (firstRequest?.name) {
        const urlNameDiv = document.createElement('div');
        urlNameDiv.className = 'media-url';
        urlNameDiv.textContent = getFileName(url) || url;
        infoDiv.appendChild(urlNameDiv);
      }

      const metaDiv = document.createElement('div');
      metaDiv.className = 'media-meta';
      const kindKeyMap = {
        video: 'mediaKindVideo',
        audio: 'mediaKindAudio',
        stream: 'mediaKindStream',
        subtitle: 'mediaKindSubtitle',
        unknown: 'mediaKindUnknown'
      };
      const kindBadge = document.createElement('span');
      kindBadge.className = `media-kind-badge media-kind-${kind}`;
      kindBadge.textContent = browser.i18n.getMessage(kindKeyMap[kind] || 'mediaKindUnknown');
      metaDiv.appendChild(kindBadge);

      if (entry.isPartial) {
        const fragmentBadge = document.createElement('span');
        fragmentBadge.className = 'media-fragment-badge';
        fragmentBadge.textContent = browser.i18n.getMessage('mediaFragmentBadge');
        metaDiv.appendChild(fragmentBadge);
      }

      const descriptionDiv = document.createElement('span');
      descriptionDiv.className = 'media-description';
      descriptionDiv.textContent = browser.i18n.getMessage("requestText", [
        firstRequest?.method ?? browser.i18n.getMessage("requestMethodUnknown"),
        getSafeSourceHostname(firstRequest),
        formatRequestTimestamp(firstRequest?.timeStamp)
      ]);
      metaDiv.appendChild(descriptionDiv);
      infoDiv.appendChild(metaDiv);
      header.append(mediaIconContainer, infoDiv);
      mediaDiv.appendChild(header);

      const actionsDiv = document.createElement('div');
      actionsDiv.className = 'media-actions';

      const sizeSelect = document.createElement('mdui-select');
      sizeSelect.variant = 'outlined';
      sizeSelect.label = browser.i18n.getMessage('sizeText');
      sizeSelect.classList.add('media-size-select');

      const matchingOngoing = requests
        .map(request => ongoingDownloads.find(download => download.requestId === request.requestId))
        .find(Boolean);
      const ongoingRequest = matchingOngoing
        ? requests.find(request => request.requestId === matchingOngoing.requestId)
        : null;
      const primaryRequestIndex = firstRequest ? requests.indexOf(firstRequest) : -1;
      const selectedInitialIndex = ongoingRequest
        ? requests.indexOf(ongoingRequest)
        : (primaryRequestIndex >= 0 ? primaryRequestIndex : 0);

      requests.forEach((request, requestIndex) => {
        const option = document.createElement('mdui-menu-item');
        option.value = String(requestIndex);
        option.textContent = getHumanReadableSize(request.size);
        sizeSelect.appendChild(option);
      });
      if (requests.length > 0) {
        const safeInitialIndex = Number.isInteger(selectedInitialIndex) && requests[selectedInitialIndex] ? selectedInitialIndex : 0;
        sizeSelect.value = String(safeInitialIndex);
      }

      sizeSelect.addEventListener('change', () => {
        const selectedIndex = parseInt(sizeSelect.value, 10);
        const request = requests[Number.isInteger(selectedIndex) ? selectedIndex : 0] || firstRequest;
        descriptionDiv.textContent = browser.i18n.getMessage("requestText", [
          request?.method || browser.i18n.getMessage("requestMethodUnknown"),
          getSafeSourceHostname(request),
          formatRequestTimestamp(request?.timeStamp)
        ]);
      });

      const downloadButton = document.createElement('mdui-button');
      downloadButton.variant = 'filled';
      downloadButton.classList.add('download-button');
      const downloadButtonIcon = document.createElement('mdui-icon');
      downloadButtonIcon.setAttribute('slot', 'icon');
      const downloadIconInfo = createSpriteIcon('download');
      downloadIconInfo.use.classList.add('download-icon-path');
      downloadButtonIcon.appendChild(downloadIconInfo.svg);
      downloadButton.appendChild(downloadButtonIcon);
      const downloadLabel = document.createElement('span');
      downloadLabel.textContent = browser.i18n.getMessage("downloadMedia");
      downloadButton.appendChild(downloadLabel);
      downloadButton.addEventListener('click', () => {
        downloadFile(url, firstRequest?.name, mediaDiv);
      });

      const isCompleted = requests.some(request => completedDownloads.includes(request.requestId));
      const isFailed = !isCompleted && requests.some(request => failedDownloads.includes(request.requestId));
      setSpriteIcon(downloadIconInfo.use, isCompleted ? 'download-done' : isFailed ? 'download-error' : 'download');

      const dropdown = document.createElement('mdui-dropdown');
      const dropdownTrigger = document.createElement('mdui-button-icon');
      dropdownTrigger.slot = 'trigger';
      dropdownTrigger.classList.add('toolbar-icon-button');
      dropdownTrigger.setAttribute('aria-label', browser.i18n.getMessage('moreActionsButton'));
      dropdownTrigger.setAttribute('title', browser.i18n.getMessage('moreActionsButton'));
      dropdownTrigger.appendChild(createIconElement('more'));
      dropdown.appendChild(dropdownTrigger);

      const menu = document.createElement('mdui-menu');

      const copyItem = document.createElement('mdui-menu-item');
      const copyIcon = document.createElement('mdui-icon');
      copyIcon.slot = 'icon';
      copyIcon.appendChild(createSpriteIcon('copy').svg);
      copyItem.appendChild(copyIcon);
      const copyText = document.createElement('span');
      copyText.textContent = browser.i18n.getMessage("copyURL");
      copyItem.appendChild(copyText);
      copyItem.addEventListener('click', () => {
        navigator.clipboard.writeText(url).then(() => {
          mdui.snackbar({
            message: browser.i18n.getMessage("urlCopiedMessage"),
            autoCloseDelay: 3000,
            closeable: true
          });
        }).catch((error) => {
          console.error('Error copying URL to clipboard:', error);
          showDialog(browser.i18n.getMessage("URLCopyError"), null, { error: `Error copying URL to clipboard: ${error}` });
        });
      });

      const previewItem = document.createElement('mdui-menu-item');
      const previewIcon = document.createElement('mdui-icon');
      previewIcon.slot = 'icon';
      previewIcon.appendChild(createSpriteIcon('media-video').svg);
      previewItem.appendChild(previewIcon);
      const previewText = document.createElement('span');
      previewText.textContent = browser.i18n.getMessage("previewMedia");
      previewItem.appendChild(previewText);
      previewItem.addEventListener('click', () => {
        const parsedIndex = parseInt(sizeSelect.value, 10);
        const selectedSizeIndex = Number.isInteger(parsedIndex) && parsedIndex >= 0 && parsedIndex < requests.length ? parsedIndex : 0;
        const pathname = mediaURL.pathname.toLowerCase();
        const streamMimePatterns = ["applicationvndapplempegurl", "applicationxmpegurl", "applicationdashxml"];
        let isStream = streamExtensions.some(ext => pathname.endsWith(ext)) ||
          (firstRequest?.responseHeaders || []).some(header => {
            if (!header || typeof header.name !== 'string' || header.name.toLowerCase() !== "content-type") return false;
            const normalized = normalizeContentType(header.value);
            return streamMimePatterns.some(pattern => normalized.includes(pattern));
          });
        if (isStream && pathname.endsWith('.mpd')) {
          isStream = '';
        }
        browser.tabs.create({
          url: browser.runtime.getURL(`/mediaPreviewer.html?mediaUrl=${encodeURIComponent(url)}&selectedSize=${selectedSizeIndex}&isStream=${isStream}`),
        });
      });

      menu.append(copyItem, previewItem);
      dropdown.appendChild(menu);

      actionsDiv.append(sizeSelect, downloadButton, dropdown);
      mediaDiv.appendChild(actionsDiv);

      if (ongoingRequest) {
        const requestId = ongoingRequest.requestId;
        downloadButton.disabled = true;
        downloadButton.loading = true;
        const progressUI = createProgressUI(requestId);
        const progressContainer = progressUI.progressContainer;
        const progressBar = progressUI.loadingBar;
        mediaDiv.appendChild(progressContainer);

        let progressListener = null;
        progressListener = function (message) {
          if (!message) return;
          if (message.action === 'updateProgress' && message.requestId === requestId) {
            if (message.percentage !== null && message.percentage !== undefined) {
              progressBar.removeAttribute('indeterminate');
              progressBar.value = message.percentage / 100;
            } else {
              progressBar.setAttribute('indeterminate', 'true');
            }
          }
          const finish = (iconState) => {
            if (progressContainer.parentElement === mediaDiv) {
              mediaDiv.removeChild(progressContainer);
            }
            downloadButton.loading = false;
            downloadButton.disabled = false;
            setDownloadIconState(mediaDiv, iconState);
            browser.runtime.onMessage.removeListener(progressListener);
            activeProgressListeners.delete(progressListener);
            progressListener = null;
          };
          if (message.action === 'downloadComplete' && message.requestId === requestId) {
            finish('done');
            addDownloadHelpLink(mediaDiv);
          } else if (message.action === 'downloadFailed' && message.requestId === requestId) {
            finish('failed');
          } else if (message.action === 'downloadCancelled' && message.requestId === requestId) {
            finish('download');
          }
        };
        browser.runtime.onMessage.addListener(progressListener);
        activeProgressListeners.add(progressListener);
      }

      if (loadToken !== mediaListLoadCounter) return;
      mediaContainer.appendChild(mediaDiv);
    };

    if (loadToken !== mediaListLoadCounter) return;
    if (orderedEntries.length === 0 && hiddenFragmentCount === 0) {
      emptyState.hidden = false;
    }

    if (tabEntries.length > 0) {
      appendListSeparator(mediaContainer, 'mediaFromThisTab');
      for (const entry of tabEntries) {
        await renderMediaEntry(entry);
        if (loadToken !== mediaListLoadCounter) return;
      }
    }
    if (otherEntries.length > 0) {
      if (loadToken !== mediaListLoadCounter) return;
      appendListSeparator(mediaContainer, 'mediaFromOtherTabs');
      for (const entry of otherEntries) {
        await renderMediaEntry(entry);
        if (loadToken !== mediaListLoadCounter) return;
      }
    }

    if (hiddenSegmentCount > 0) {
      hiddenSegmentsInfo.hidden = false;
      hiddenSegmentsInfo.textContent = browser.i18n.getMessage("hiddenSegmentsInfo", [String(hiddenSegmentCount)]);
    }
    if (hiddenFragmentsInfo && hiddenFragmentCount > 0) {
      hiddenFragmentsInfo.hidden = false;
      hiddenFragmentsInfo.textContent = browser.i18n.getMessage("hiddenFragmentsInfo", [String(hiddenFragmentCount)]);
    }
    if (orderedEntries.length > 0 && endOfMediaList) {
      endOfMediaList.hidden = false;
    }

    loadingState.hidden = true;
    loadingBar.hidden = true;
  }).catch((error) => {
    if (loadToken !== mediaListLoadCounter) return;
    loadingState.hidden = true;
    loadingBar.hidden = true;
    errorState.hidden = false;
    if (errorMessage) {
      errorMessage.textContent = browser.i18n.getMessage("listLoadError", [String(error?.message || error)]);
    }
    if (countLabel) countLabel.textContent = '';
    console.error('Error retrieving media requests:', error);
  });
}

/** Handle media requests from YouTube by showing an alert once per session */
async function handleYoutubeMediaRequest(url) {
  // Mark as handled synchronously: several YouTube URLs in the same list are
  // handled before the async storage read resolves, and would otherwise
  // open multiple dialogs.
  if (youtubeAlertHandled) {
    return;
  }
  youtubeAlertHandled = true;
  if (await browser.storage.local.get('show-youtube-alert').then(result => result['show-youtube-alert']) === '0') {
    return; // Do not show the alert if it's been disabled
  }
  sessionStorage.setItem('shownYoutubeAlert', '1');
  showDialogCustom({
    showTextField: false,
    headline: browser.i18n.getMessage("youtubeDialogAskTitle"),
    description: browser.i18n.getMessage("youtubeDialogAskMessage"),
    confirmText: browser.i18n.getMessage("youtubeDialogAskOkButton"),
    cancelText: browser.i18n.getMessage("cancelButton"),
    onConfirm: () => {
      // Show Invidious download page on Android
      mdui.confirm({
        headline: browser.i18n.getMessage("youtubeDialogDownloaderTitle"),
        description: browser.i18n.getMessage("youtubeDialogDownloaderMessage"),
        onConfirm: () => {
          window.open('https://inv.nadeko.net', '_blank');
        }
      });
    },
    onCancel: () => { },
  });
  const dontShowAgainCheckbox = document.getElementById('youtube-dialog-dont-show-again');
  if (dontShowAgainCheckbox) {
    dontShowAgainCheckbox.addEventListener('change', async (event) => {
      if (event.target.checked) {
        await browser.storage.local.set({ 'show-youtube-alert': '0' });
      } else {
        await browser.storage.local.set({ 'show-youtube-alert': '1' });
      }
    });
  }
  
}

/**
 * Clear the media list from the local storage and refresh the display of the media list. Will not clear ongoing downloads.
 * @returns {null} Does not return anything, but throws on error
 */
function clearMediaList() {
  browser.runtime.sendMessage({ action: 'getOngoingDownloads' }).then((ongoingDownloads) => {
    browser.runtime.sendMessage({ action: 'clearStorage', ongoingDownloads: ongoingDownloads }).then(() => {
      console.log('Media list cleared');
      loadMediaList(); //Refresh the display
    }).catch((error) => {
      console.error('Error clearing media list:', error);
      showDialog(browser.i18n.getMessage("listClearError", [error]), null, { error: `Error clearing media list: ${error}` });
    });
  }).catch((error) => {
    console.error('Error retrieving ongoing downloads:', error);
    showDialog(browser.i18n.getMessage("listClearError", [error]), null, { error: `Error retrieving ongoing downloads: ${error}` });
  });
}

/**
 * Convert size in bytes to a human-readable format
 * @param {Number} size Size in bytes (like 1024, 2048, etc.)
 * @returns {String} Human-readable size (e.g. "1.00 Kb", "2.00 Mb", etc.)
 */
function getHumanReadableSize(size) {
  const units = ['b', 'Kb', 'Mb', 'Gb', 'Tb'];
  const numericSize = Number(size);
  if (size === null || size === undefined || size === '' || !Number.isFinite(numericSize) || numericSize < 0) {
    return browser.i18n.getMessage("unknownSize"); // Return a message if size is not a number
  }
  let unitIndex = 0;
  let sizeInBytes = numericSize;
  while (sizeInBytes >= 1024 && unitIndex < units.length - 1) {
    sizeInBytes /= 1024;
    unitIndex++;
  }
  return `${sizeInBytes.toFixed(2)} ${units[unitIndex]}`;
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

async function shouldDownload() {
  if(await isAndroid() && browser.extension.inIncognitoContext ) {
    if(await browser.storage.local.get('android-incognito-download-warning').then(result => result['android-incognito-download-warning']) === '0') {
      return true; // User has opted to not show the warning again, proceed with download
    }
    // On Android, downloads from extension incognito windows are not allowed, so we show a dialog to the user and ask if they want to cancel the download
    return new Promise((resolve) => {
      showDialogCustom({
        showTextField: false,
        headline: browser.i18n.getMessage("androidIncognitoDownloadTitle"),
        description: browser.i18n.getMessage("androidIncognitoDownloadMessage"),
        confirmText: browser.i18n.getMessage("androidIncognitoDownloadOkButton"),
        cancelText: browser.i18n.getMessage("cancelButton"),
        onConfirm: async (checked) => {
          // Persist only when the user actually confirms the download.
          await browser.storage.local.set({
            'android-incognito-download-warning': checked ? '0' : '1'
          });
          resolve(true); // User confirmed, proceed with download
        },
        onCancel: () => {
          resolve(false); // User cancelled, do not proceed with download
        },
        showDontShowAgainCheckbox: true,
      });
    });
  } else {
    return true; // If not on Android or not in incognito, proceed with download
  }
}


/**
* Download the media file using the selected size and method
* @param {String} url The URL of the media file to download
* @param {HTMLElement} mediaDiv The div element of the list item to be downloaded, used to get the selected size, show the loading bar and change the button state
* @returns {Promise<void>} A promise that resolves when the download is complete or fails
*/
async function downloadFile(url, fileName = null, mediaDiv) {
  const downloadButton = mediaDiv?.querySelector('.download-button');
  if (downloadButton?.dataset.busy === 'true') return;
  if (downloadButton) downloadButton.dataset.busy = 'true';
  try {
    await downloadFileInner(url, fileName, mediaDiv);
  } finally {
    if (downloadButton) delete downloadButton.dataset.busy;
  }
}

async function downloadFileInner(url, fileName = null, mediaDiv) {
  if(!await shouldDownload()) {
    console.warn('Download was cancelled.');
    return;
  }
  console.log('Downloading media file:', url);
  let wakeLock = null
  let progressListener = null;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    console.debug("Wake Lock is active!");
  } catch (err) {
    // The Wake Lock request has failed - usually system related, such as battery.
    console.warn(`Could not activate wake lock due to error ${err.name}, ${err.message}`);
  }

  const cacheSettings = await browser.storage.local.get(['media-cache', 'media-cache-private']);
  const inIncognito = !!browser.extension?.inIncognitoContext;

  //skipCache is to know if we should use the media cache (get media file or segments from cache) or refetch, based on the user settings
  const skipCache = inIncognito
    ? !isEnabledSetting(cacheSettings['media-cache-private'], false)
    : !isEnabledSetting(cacheSettings['media-cache'], true);

  const sizeSelect = mediaDiv.querySelector('.media-size-select');
  let loadingBar = null;
  let progressContainer = null;
  const requests = await browser.runtime.sendMessage({ action: 'getMediaRequests', url: url }); // Get the media requests for the given URL from the background script
  const selectedValue = sizeSelect.value;
  let selectedSizeIndex = parseInt(selectedValue, 10);
  try {

    // If no size is selected, default to index 0
    if (!Number.isInteger(selectedSizeIndex) || selectedSizeIndex < 0) {
      console.warn('No size selected, defaulting to index 0');
      selectedSizeIndex = 0;
    }

    // Set the request headers for the download to the same headers that were used to fetch the media file on the site, to reproduce the same request, without the headers forbidden by the fetch api.
    if (!requests[url] || !requests[url][selectedSizeIndex] || !requests[url][selectedSizeIndex].requestHeaders) {
      throw new Error(browser.i18n.getMessage("noRequestFoundError"));
    }
    const headers = requests[url][selectedSizeIndex].requestHeaders.filter(header =>
      header && typeof header.name === 'string' && !isForbiddenRequestHeader(header.name)
    );
    const requestId = requests[url][selectedSizeIndex].requestId;

    const downloadSettings = await browser.storage.local.get(['download-method', 'stream-download']);
    const downloadMethod = downloadSettings['download-method'] ?? 'fetch';
    const streamDownload = downloadSettings['stream-download'] ?? 'offline';

    progressListener = function (message, sender, sendResponse) {
      if (message.action === 'updateProgress' && message.requestId === requestId) {
        if (message.percentage !== null && message.percentage !== undefined) {
          loadingBar.removeAttribute('indeterminate');
          loadingBar.value = message.percentage / 100;
        } else {
          loadingBar.setAttribute('indeterminate', 'true');
        }
      }
      if (message.action === 'downloadComplete' && message.requestId === requestId) {
        if (progressContainer && progressContainer.parentElement === mediaDiv) {
          mediaDiv.removeChild(progressContainer);
        }
        mediaDiv.querySelector(".download-button").loading = false;
        mediaDiv.querySelector(".download-button").disabled = false;
        browser.runtime.onMessage.removeListener(progressListener);
        activeProgressListeners.delete(progressListener);
        setDownloadIconState(mediaDiv, 'done');
        progressListener = null;
        addDownloadHelpLink(mediaDiv);
      }
      if (message.action === 'downloadFailed' && message.requestId === requestId) {
        if (progressContainer && progressContainer.parentElement === mediaDiv) {
          mediaDiv.removeChild(progressContainer);
        }
        mediaDiv.querySelector(".download-button").loading = false;
        mediaDiv.querySelector(".download-button").disabled = false;
        browser.runtime.onMessage.removeListener(progressListener);
        activeProgressListeners.delete(progressListener);
        setDownloadIconState(mediaDiv, 'failed');
        progressListener = null;
      }
      if (message.action === 'downloadCancelled' && message.requestId === requestId) {
        if (progressContainer && progressContainer.parentElement === mediaDiv) {
          mediaDiv.removeChild(progressContainer);
        }
        mediaDiv.querySelector(".download-button").loading = false;
        mediaDiv.querySelector(".download-button").disabled = false;
        setDownloadIconState(mediaDiv, 'download');
        browser.runtime.onMessage.removeListener(progressListener);
        activeProgressListeners.delete(progressListener);
        progressListener = null;
      }
    };

    browser.runtime.onMessage.addListener(progressListener);
    activeProgressListeners.add(progressListener);

    // Change the UI to indicate that the download is in progress
    mediaDiv.querySelector(".download-button").loading = true
    mediaDiv.querySelector(".download-button").disabled = true
    const progressUI = createProgressUI(requestId);
    progressContainer = progressUI.progressContainer;
    loadingBar = progressUI.loadingBar;
    mediaDiv.appendChild(progressContainer);

    const lowerPath = new URL(url).pathname.toLowerCase();
    const responseHeaders = requests[url][selectedSizeIndex].responseHeaders || [];
    const hasMimeType = mimeType => responseHeaders.some(header =>
      header && /*header.name.toLowerCase() === 'content-type' &&*/ normalizeContentType(header.value).includes(mimeType)
    );
    const isM3U8 = lowerPath.endsWith('.m3u8') || hasMimeType('applicationxmpegurl') || hasMimeType('applicationvndapplempegurl')
    const isMPD = lowerPath.endsWith('.mpd') || hasMimeType('applicationdashxml');
    const renamePreference = await browser.storage.local.get('rename-downloads-v2').then(result => result['rename-downloads-v2']);
    const responseContentType = responseHeaders.find(h =>
      h && typeof h.name === 'string' && h.name.toLowerCase() === 'content-type'
    )?.value || '';
    const targetExtension = isM3U8 ? '.m3u8' : isMPD ? '.mpd'
      : (getUrlExtension(url) || getExtensionFromContentType(responseContentType));
    const offlineStreamHandlesExtension = streamDownload === 'offline' && (isM3U8 || isMPD);
    if (renamePreference === 'ask' ) {
      const suggestedName = getFileName(url);
      const urlExtension = getUrlExtension(url);
      const suggestedBaseName = urlExtension && suggestedName.toLowerCase().endsWith(urlExtension.toLowerCase())
        ? suggestedName.substring(0, suggestedName.length - urlExtension.length)
        : suggestedName;
      try{
      const enteredName = await mdui.prompt({
        headline: browser.i18n.getMessage("fileNamePromptTitle"),
        description: browser.i18n.getMessage("fileNamePromptDescription"),
        cancelText: browser.i18n.getMessage("cancelButton"),
        textFieldOptions: {
          label: browser.i18n.getMessage("fileNamePromptLabel"),
          placeholder: suggestedBaseName,
          required: true,
          suffix: targetExtension,
        }
      });
      if (enteredName) {
        fileName = enteredName;
      }
    } catch (error) {
      // If the user cancels the prompt, we catch the error and return without downloading
      if (progressListener) {
        browser.runtime.onMessage.removeListener(progressListener);
        activeProgressListeners.delete(progressListener);
        progressListener = null;
      }
      if (progressContainer && progressContainer.parentElement === mediaDiv) {
        mediaDiv.removeChild(progressContainer);
      }
      mediaDiv.querySelector(".download-button").loading = false;
      mediaDiv.querySelector(".download-button").disabled = false;
      return;
    }
    } else if (renamePreference === 'url' || fileName === null) {
      fileName = getFileName(url);
    }

    if (!offlineStreamHandlesExtension && fileName && targetExtension &&
        !fileName.toLowerCase().endsWith(targetExtension.toLowerCase())) {
      fileName += targetExtension;
    }

    let contentType = (requests[url][selectedSizeIndex].responseHeaders || []).find(h =>
      h && typeof h.name === 'string' && h.name.toLowerCase() === "content-type"
    )?.value;

    console.log(`MIME is : ${contentType}, isM3U8: ${isM3U8}, isMPD: ${isMPD}, fileName: ${fileName}`);

    if (streamDownload === 'offline' && isM3U8) {
      console.log('M3U8 detected → downloadM3U8Offline()');
      //await downloadM3U8Offline(url, headers, downloadMethod, loadingBar, requests[url][selectedSizeIndex]);
      const result = await browser.runtime.sendMessage({ action: 'downloadM3U8Offline', url, fileName, headers, downloadMethod, request: requests[url][selectedSizeIndex], skipCache: skipCache, incognito: inIncognito });
      if (result && result.error) {
        throw new Error(result.error);
      }
      return;
    }

    if (streamDownload === 'offline' && isMPD) {
      console.log('MPD detected → downloadMPDOffline()');
      //await downloadMPDOffline(url, headers, downloadMethod, loadingBar, requests[url][selectedSizeIndex]);
      const result = await browser.runtime.sendMessage({ action: 'downloadMPDOffline', url, fileName, headers, downloadMethod, request: requests[url][selectedSizeIndex], skipCache: skipCache, incognito: inIncognito });
      if (result && result.error) {
        throw new Error(result.error);
      }
      return;
    }


    //At this point the media is not a stream or should not be treated as such, so initiate a regular download
    const result = await browser.runtime.sendMessage({ action: 'downloadRawMedia', url, fileName, headers, downloadMethod, request: requests[url][selectedSizeIndex], skipCache: skipCache, incognito: inIncognito });
    if (result && result.error) {
      throw new Error(result.error);
    }
  } catch (error) {
    if (progressListener) {
      browser.runtime.onMessage.removeListener(progressListener);
      activeProgressListeners.delete(progressListener);
      progressListener = null;
    }
    if (progressContainer && progressContainer.parentElement === mediaDiv) {
      mediaDiv.removeChild(progressContainer);
    }
    mediaDiv.querySelector(".download-button").loading = false;
    mediaDiv.querySelector(".download-button").disabled = false;

    if (isDownloadCancelledError(error)) {
      return;
    }

    if (!navigator.onLine) {
      mdui.snackbar({
        message: browser.i18n.getMessage("offlineError"),
        autoCloseDelay: 15000,
        closeable: true,
      });
    }
    console.error('Error downloading media file:', error);
    showDialog(browser.i18n.getMessage("downloadError", [error.message]), null, { error: `Error downloading media file: ${error.message}`, url: url });
  }
  finally {
    if (wakeLock) {
      wakeLock.release().then(() => {
        wakeLock = null;
      }).catch((error) => {
        console.warn('Could not release wake lock:', error);
      });
    }
  }
}

// Handle messages from the background script

browser.runtime.onMessage.addListener(handleMessage);

function handleMessage(message, sender, sendResponse) {
  console.log('Received message in popup:', message);
  switch (message.action) {
    case 'promptStreamVariant':
      return promptStreamVariant(message.variants || [], message.url, message.requestId, message.audioTracks || [], message.trackType || 'video')
        .then(selectedTracks => ({ selectedTracks }));
        break;
    case 'showSplitDownloadDialog':
      {
      const videoFiles = message.videoFiles || [`${message.baseName}_video.mp4`];
      const audioFiles = message.audioFiles || [`${message.baseName}_audio.mp4`];
      const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
      const inputs = [...videoFiles, ...audioFiles].map(file => `-i "${escapeHtml(file)}"`).join(' ');
      const videoMaps = videoFiles.map((file, index) => `-map ${index}:v?`).join(' ');
      const audioMaps = audioFiles.map((file, index) => `-map ${videoFiles.length + index}:a?`).join(' ');
      const ffmpegCommand = `ffmpeg ${inputs} ${videoMaps} ${audioMaps} -c copy "${escapeHtml(message.baseName)}.mp4"`;
      void showPreferenceAwareCompletionNotice({
        preferenceKey: "split-download-complete-dont-remind-me",
        headline: browser.i18n.getMessage("splitAudioVideoDownloadCompleteTitle"),
        description: browser.i18n.getMessage("splitDownloadMergeInstructions", [ffmpegCommand]),
      }).catch((error) => console.error('Error showing split download completion notice:', error));
      return Promise.resolve();
      }
      break;
    case 'promptMPDVideoRepresentation':
      return promptMPDVideoRepresentation(message.reps, "video", message.requestId)
        .then(selectedRepresentations => ({ selectedRepresentations }));
        break;
    case 'promptMPDAudioRepresentation':
      return promptMPDVideoRepresentation(message.reps, "audio", message.requestId)
        .then(selectedRepresentations => ({ selectedRepresentations }));
        break;
    case 'showMPDDownloadCompleteDialog':
      void showPreferenceAwareCompletionNotice({
        preferenceKey: "mpd-download-complete-dont-remind-me",
        headline: browser.i18n.getMessage("mpdDownloadCompleteTitle"),
        description: browser.i18n.getMessage("mpdDownloadCompleteMessage", [message.baseName, ".mp4"]),
      }).catch((error) => console.error('Error showing MPD completion notice:', error));
      return Promise.resolve();
      break;
    case 'promptDRMWarning':
      return promptDRMWarning(message.requestId);
    case 'showAudioStreamSnackbar':
      mdui.snackbar({
        message: browser.i18n.getMessage("splitDownloadWarningSnackbar"),
        autoCloseDelay: 10000,
        closeable: true,
      });
      return Promise.resolve();
    case 'triggerQueuedAndroidDownloads':
      return triggerQueuedAndroidDownloadsIfAny().catch((error) => {
        console.error('Error triggering queued Android downloads:', error);
        return undefined;
      });
    // High-frequency download messages are handled by the per-download
    // progress listeners; avoid warning about them here.
    case 'updateProgress':
    case 'downloadComplete':
    case 'downloadFailed':
    case 'downloadCancelled':
      scheduleDownloadActivityRefresh();
      return undefined;
    default:
      console.warn(`Unknown message action: ${message.action}`);
      return undefined;
  }
}


function humanizeLanguageTag(languageTag) {
  if (!languageTag || typeof languageTag !== 'string') return null;
  const normalized = languageTag.trim();
  if (!normalized) return null;
  const primaryTag = normalized.split(/[-_]/)[0];
  try {
    const displayNames = new Intl.DisplayNames([browser.i18n.getUILanguage()], { type: 'language' });
    return displayNames.of(primaryTag) || normalized;
  } catch (error) {
    return normalized;
  }
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

function getDefaultOptionIndex(options) {
  if (!Array.isArray(options) || options.length === 0) return 0;
  const defaultAudioIndex = options.findIndex(option => option.isDefault);
  if (defaultAudioIndex >= 0) return defaultAudioIndex;
  let bestIndex = 0;
  let bestBandwidth = -1;
  options.forEach((option, index) => {
    const bandwidth = Number(option.bandwidth) || 0;
    if (bandwidth > bestBandwidth) {
      bestBandwidth = bandwidth;
      bestIndex = index;
    }
  });
  return bestIndex;
}

function appendDialogActionButtons(dialog, onCancel, onConfirm) {
  const actions = document.createElement("div");
  actions.className = "mdui-dialog-actions";
  const cancelBtn = document.createElement("mdui-button");
  cancelBtn.textContent = browser.i18n.getMessage("cancelButton");
  cancelBtn.setAttribute("variant", "text");
  cancelBtn.addEventListener("click", onCancel);
  actions.appendChild(cancelBtn);
  const confirmBtn = document.createElement("mdui-button");
  confirmBtn.textContent = browser.i18n.getMessage("okButton");
  confirmBtn.setAttribute("variant", "text");
  confirmBtn.addEventListener("click", onConfirm);
  actions.appendChild(confirmBtn);
  dialog.appendChild(actions);
}

async function promptStreamVariant(variants, url, requestId, audioTracks = [], trackType = 'video') {
  const rememberKey = trackType === 'audio' ? 'last-stream-audio-selection' : 'last-stream-video-selection';
  const rememberedValue = await browser.storage.local.get(rememberKey).then(result => result[rememberKey]).catch(() => null);
  return new Promise((resolve) => {
    // Mark this popup as pending
    pendingPopupState = {
      type: trackType === 'audio' ? 'streamAudioTracks' : 'streamVideoTracks',
      variants,
      audioTracks,
      url,
      requestId
    };

    const variantOptions = variants.map(variant => {
      const labelParts = [];

      if (variant.resolution && variant.resolution !== 'unknown') {
        labelParts.push(variant.resolution);
      }
      if (variant.name) {
        labelParts.push(variant.name);
      }
      if (variant.audioName) {
        labelParts.push(variant.audioName);
      }

      const languageLabel = humanizeLanguageTag(variant.language || variant.audioLanguage);
      if (languageLabel) {
        labelParts.push(languageLabel);
      }

      const baseLabel = labelParts.join(' - ') || variant.codecs || variant.uri || variant.url || browser.i18n.getMessage('streamFallbackLabel');
      const bitrateLabel = variant.bandwidth ? `${Math.round(variant.bandwidth / 1000)} kbps` : null;
      let label = bitrateLabel ? `${baseLabel} (${bitrateLabel})` : baseLabel;
      const extras = [];
      if (Number.isFinite(variant.estimatedSize) && variant.estimatedSize > 0) {
        extras.push(browser.i18n.getMessage('estimatedSizeLabel', [getHumanReadableSize(Math.round(variant.estimatedSize))]));
      }
      if (Number.isFinite(variant.duration) && variant.duration > 0) {
        extras.push(formatDuration(variant.duration));
      }
      if (extras.length) {
        label += ` · ${extras.join(' · ')}`;
      }

      return {
        ...variant,
        label,
        value: variant.uri || variant.url,
        uri: variant.uri || variant.url,
        type: 'video'
      };
    });

    const audioOptions = audioTracks.map((track, index) => {
      const trackName = track.name || browser.i18n.getMessage('audioTrackNumberLabel', [String(index + 1)]);
      const details = track.language || `${Math.round((track.bandwidth || 0) / 1000)} kbps`;
      return {
        ...track,
        label: `${trackName} (${details})`,
        value: track.uri,
        uri: track.uri,
        type: 'audio'
      };
    });

    const options = trackType === 'audio' ? audioOptions : variantOptions;
    let defaultIndex = getDefaultOptionIndex(options);
    if (rememberedValue) {
      const rememberedIndex = options.findIndex(option => (option.value || option.uri) === rememberedValue);
      if (rememberedIndex >= 0) defaultIndex = rememberedIndex;
    }

    const dialog = document.createElement("mdui-dialog");
    dialog.headline = browser.i18n.getMessage("streamQualityDialogTitle");
    dialog.setAttribute("close-on-esc", "true");
    dialog.setAttribute("close-on-overlay-click", "true");

    const form = document.createElement("form");
    form.className = "prompt-form";
    const radioGroup = document.createElement("mdui-radio-group");
    radioGroup.className = "prompt-radio-group";
    options.forEach((option, index) => {
      const radio = document.createElement("mdui-radio");
      radio.value = String(index);
      radio.textContent = trackType === 'audio'
        ? browser.i18n.getMessage('audioTrackOptionLabel', [option.label])
        : browser.i18n.getMessage('videoTrackOptionLabel', [option.label]);
      radioGroup.appendChild(radio);
    });
    if (options.length > 0) {
      radioGroup.value = String(defaultIndex);
    }
    form.appendChild(radioGroup);
    dialog.appendChild(form);

    let resolved = false;
    const settle = (selectedTracks) => {
      if (resolved) return;
      resolved = true;
      pendingPopupState = null;
      resolve(selectedTracks);
      browser.runtime.sendMessage({ action: 'popupResolved', requestId, result: { selectedTracks } }).catch(() => {});
    };

    appendDialogActionButtons(dialog, () => {
      dialog.open = false;
      settle(null);
    }, () => {
      dialog.open = false;
      const selectedIndex = parseInt(radioGroup.value, 10);
      const safeIndex = Number.isInteger(selectedIndex) && options[selectedIndex] ? selectedIndex : defaultIndex;
      const selectedTracks = options[safeIndex] ? [options[safeIndex]] : [];
      const selectedOption = options[safeIndex];
      if (selectedOption?.value) {
        browser.storage.local.set({ [rememberKey]: selectedOption.value }).catch((error) => {
          console.warn('Could not remember stream selection:', error);
        });
      }
      settle(selectedTracks);
    });

    dialog.addEventListener("closed", () => settle(null));

    document.body.appendChild(dialog);
    requestAnimationFrame(() => dialog.open = true);
  });
}

async function promptMPDVideoRepresentation(reps, type, requestId) {
  const rememberKey = type === 'audio' ? 'last-mpd-audio-selection' : 'last-mpd-video-selection';
  const rememberedValue = await browser.storage.local.get(rememberKey).then(result => result[rememberKey]).catch(() => null);
  return new Promise((resolve) => {
    // Mark this popup as pending
    const popupType = type === 'audio' ? 'mpdAudioRepresentation' : 'mpdVideoRepresentation';
    pendingPopupState = {
      type: popupType,
      reps,
      requestId
    };

    console.log('Prompting user to select MPD representation:', reps);
    const dialog = document.createElement("mdui-dialog");
    if (type === 'audio') {
      dialog.headline = browser.i18n.getMessage("audioQualityDialogTitle");
    } else {
      dialog.headline = browser.i18n.getMessage("videoQualityDialogTitle");
    }
    dialog.setAttribute("close-on-esc", "true");
    dialog.setAttribute("close-on-overlay-click", "true");

    const form = document.createElement("form");
    form.className = "prompt-form";
    const radioGroup = document.createElement("mdui-radio-group");
    radioGroup.className = "prompt-radio-group";

    reps.forEach((rep, index) => {
      const radio = document.createElement("mdui-radio");
      radio.value = String(index);
      const trackPrefix = type === 'audio'
        ? browser.i18n.getMessage('audioTrackNumberLabel', [String(index + 1)])
        : browser.i18n.getMessage('videoTrackNumberLabel', [String(index + 1)]);
      const labelParts = [trackPrefix];
      if (rep.name) {
        labelParts.push(rep.name);
      }
      const languageLabel = humanizeLanguageTag(rep.language);
      if (languageLabel) {
        labelParts.push(languageLabel);
      }
      const details = [];
      if (type !== 'audio' && rep.width && rep.height) {
        details.push(`${rep.width}x${rep.height}`);
      }
      if (rep.bandwidth) {
        details.push(`${Math.round(rep.bandwidth / 1000)} kbps`);
      }
      const detailsSuffix = details.length ? ` (${details.join(', ')})` : '';
      radio.textContent = `${labelParts.join(' - ')}${detailsSuffix}`;
      radioGroup.appendChild(radio);
    });
    let defaultIndex = getDefaultOptionIndex(reps);
    if (rememberedValue) {
      const rememberedIndex = reps.findIndex(rep => rep.id === rememberedValue);
      if (rememberedIndex >= 0) defaultIndex = rememberedIndex;
    }
    if (reps.length > 0) {
      radioGroup.value = String(defaultIndex);
    }
    form.appendChild(radioGroup);
    dialog.appendChild(form);

    let resolved = false;
    const settle = (selectedRepresentations) => {
      if (resolved) return;
      resolved = true;
      pendingPopupState = null;
      resolve(selectedRepresentations);
      browser.runtime.sendMessage({ action: 'popupResolved', requestId, result: { selectedRepresentations } }).catch(() => {});
    };

    appendDialogActionButtons(dialog, () => {
      dialog.open = false;
      settle(null);
    }, () => {
      dialog.open = false;
      const selectedIndex = parseInt(radioGroup.value, 10);
      const safeIndex = Number.isInteger(selectedIndex) && reps[selectedIndex] ? selectedIndex : defaultIndex;
      const selectedRepresentations = reps[safeIndex] ? [reps[safeIndex]] : [];
      if (reps[safeIndex]?.id) {
        browser.storage.local.set({ [rememberKey]: reps[safeIndex].id }).catch((error) => {
          console.warn('Could not remember MPD selection:', error);
        });
      }
      settle(selectedRepresentations);
    });

    dialog.addEventListener("closed", () => settle(null));

    document.body.appendChild(dialog);
    requestAnimationFrame(() => dialog.open = true);
  });
}

async function promptDRMWarning(requestId) {
  const drmPreferenceKey = "drm-warning-dont-remind-me";
  const preferenceValue = await getDialogPreference(drmPreferenceKey);

  if (preferenceValue === '2') {
    browser.runtime.sendMessage({ action: 'popupResolved', requestId, result: { continue: true } }).catch(() => {});
    return { continue: true };
  }

  if (preferenceValue === '1') {
    await showDontRemindMeSnackbar(browser.i18n.getMessage("drmWarningTitle"), drmPreferenceKey);
    browser.runtime.sendMessage({ action: 'popupResolved', requestId, result: { continue: true } }).catch(() => {});
    return { continue: true };
  }

  return new Promise((resolve) => {
    // Mark this popup as pending
    pendingPopupState = {
      type: 'drmWarning',
      requestId
    };

    showDialogCustom({
      headline: browser.i18n.getMessage("drmWarningTitle"),
      description: browser.i18n.getMessage("drmWarningDescription"),
      confirmText: browser.i18n.getMessage("drmWarningConntinueButton"),
      cancelText: browser.i18n.getMessage("cancelButton"),
      showTextField: false,
      showCheckbox: true,
      checkboxLabel: browser.i18n.getMessage("dontRemindMeCheckbox"),
      onCancel: async () => {
        pendingPopupState = null;
        resolve({ continue: false });
        browser.runtime.sendMessage({ action: 'popupResolved', requestId, result: { continue: false } }).catch(() => {});
      },
      onConfirm: async (checked) => {
        if (checked) {
          await setDialogPreference(drmPreferenceKey, '1');
        }
        pendingPopupState = null;
        resolve({ continue: true });
        browser.runtime.sendMessage({ action: 'popupResolved', requestId, result: { continue: true } }).catch(() => {});
      },
    });
  });
}