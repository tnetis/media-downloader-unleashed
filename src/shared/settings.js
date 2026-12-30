/*
Copyright © 2026 🦊 helloyanis

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
// Shared setting keys, defaults and helpers.

const dialogPreferenceKeys = [
  'drm-warning-dont-remind-me',
  'split-download-complete-dont-remind-me',
  'mpd-download-complete-dont-remind-me'
];

function isFlagEnabled(val) {
  return val === '1' || val === 1 || val === true || val === 'true';
}

function isEnabledSetting(value, defaultValue = true) {
  if (value === undefined || value === null) return defaultValue;
  return isFlagEnabled(value);
}

function getExtensionSettings() {
  return browser.storage.local.get(['mime-detection', 'url-detection', 'media-cache', 'media-cache-private'])
    .then((result) => {
      const settings = result || {};
      return {
        mimeDetection: isEnabledSetting(settings['mime-detection'], true),
        urlDetection: isEnabledSetting(settings['url-detection'], true),
        mediaCache: isEnabledSetting(settings['media-cache'], true),
        mediaCachePrivate: isEnabledSetting(settings['media-cache-private'], false)
      };
    });
}
