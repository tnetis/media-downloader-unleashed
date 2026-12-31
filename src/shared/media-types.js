/*
Copyright © 2026 🦊 helloyanis

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
// Shared media type/extension definitions used by the background scripts,
// popup and media preview page.

const videoExtensions = [".3g2", ".3gp", ".asx", ".avi", ".divx", ".4v", ".flv", ".ismv", ".m2t", ".m2ts", ".m2v", ".m4s", ".m4v", ".mk3d", ".mkv", ".mng", ".mov", ".mp2v", ".mp4", ".mp4v", ".mpe", ".mpeg", ".mpeg1", ".mpeg2", ".mpeg4", ".mpg", ".mxf", ".ogm", ".ogv", ".qt", ".rm", ".swf", ".ts", ".vob", ".vp9", ".webm", ".wmv"];
const audioExtensions = [".3ga", ".aac", ".ac3", ".adts", ".aif", ".aiff", ".alac", ".ape", ".asf", ".au", ".dts", ".f4a", ".f4b", ".flac", ".isma", ".it", ".m4a", ".m4b", ".m4r", ".mid", ".mka", ".mod", ".mp1", ".mp2", ".mp3", ".mp4a", ".mpa", ".mpga", ".oga", ".ogg", ".ogx", ".opus", ".ra", ".shn", ".spx", ".vorbis", ".wav", ".weba", ".wma", ".xm"];
const streamExtensions = [".f4f", ".f4m", ".m3u8", ".mpd", ".smil"];
const subtitleExtensions = [".srt", ".vtt", ".sub", ".ass", ".ssa", ".idx", ".ttml", ".dfxp"];

const allExtensions = videoExtensions.concat(audioExtensions, streamExtensions, subtitleExtensions);
const fileExtensions = allExtensions;

// Build a safe regex from extensions (escape dots already present).
const extPattern = allExtensions.map(e => e.replace(/^\./, '').replace(/\+/g, '\\+')).join('|');
const detectionRegex = new RegExp('\\.(?:' + extPattern + ')(?:[?#].*)?$', 'i');

const MEDIA_TYPES_NORMALIZED = [
  "video/x-flv",
  "video/x-msvideo",
  "video/x-ms-wmv",
  "video/quicktime",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/3gpp",
  "video/mp2t",
  "video/x-matroska",
  "video/mpeg",
  "audio/x-pcm",
  "audio/wav",
  "audio/x-wav",
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/webm",
  "audio/x-ms-wma",
  "audio/flac",
  "audio/opus",
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "application/dash+xml",
  "application/x-mpegurl",
  "application/octet-stream",
  "text/plain",
  "text/vtt",
  "application/ttml+xml",
  "application/x-subrip",
  "application/x-srt"
].map(normalizeContentType);

const CONTENT_TYPE_EXTENSIONS = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/ogg': '.ogv',
  'video/x-matroska': '.mkv',
  'video/quicktime': '.mov',
  'video/x-msvideo': '.avi',
  'video/mp2t': '.ts',
  'video/3gpp': '.3gp',
  'video/x-flv': '.flv',
  'video/mpeg': '.mpeg',
  'video/x-ms-wmv': '.wmv',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/webm': '.weba',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/flac': '.flac',
  'audio/opus': '.opus',
  'audio/x-ms-wma': '.wma',
  'application/vnd.apple.mpegurl': '.m3u8',
  'application/x-mpegurl': '.m3u8',
  'application/dash+xml': '.mpd',
  'text/vtt': '.vtt',
  'application/x-subrip': '.srt',
  'application/x-srt': '.srt',
  'application/ttml+xml': '.ttml'
};

function getSafePathname(url) {
  try {
    return new URL(url).pathname.toLowerCase();
  } catch (error) {
    return '';
  }
}

function normalizeContentType(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function getHeaderValue(headers, headerName) {
  if (!headers) return '';
  const lowerHeaderName = String(headerName || '').toLowerCase();
  if (typeof headers.get === 'function' && !Array.isArray(headers)) {
    return headers.get(lowerHeaderName) || '';
  }
  if (!Array.isArray(headers)) return '';
  return headers.find((header) =>
    header && typeof header.name === 'string' &&
    header.name.toLowerCase() === lowerHeaderName
  )?.value || '';
}

function parseContentRange(value) {
  if (!value) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value).trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  const isComplete = total !== null && start === 0 && end === total - 1;
  return {
    start,
    end,
    total,
    isComplete,
    isPartial: !isComplete
  };
}

function getResponsePartialState(statusCode, headers) {
  const status = Number(statusCode) || 0;
  const contentRangeHeader = getHeaderValue(headers, 'content-range');
  const contentRange = parseContentRange(contentRangeHeader);
  const partialByStatus = status === 206 && !(contentRange && contentRange.isComplete);
  const partialByRange = !!contentRange && !contentRange.isComplete;
  return {
    status,
    contentRange,
    contentRangeHeader: contentRangeHeader || '',
    isCompleteRange: !!(contentRange && contentRange.isComplete),
    isPartial: partialByStatus || partialByRange
  };
}

function getContentType(headers) {
  return getHeaderValue(headers, 'content-type').split(';')[0].trim().toLowerCase();
}

function isMediaContentType(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  return (
    type.startsWith('audio/') ||
    type.startsWith('video/') ||
    type === 'application/vnd.apple.mpegurl' ||
    type === 'application/x-mpegurl' ||
    type === 'application/dash+xml' ||
    type === 'application/x-matroska' ||
    type === 'application/octet-stream' ||
    type === 'text/vtt' ||
    type === 'application/ttml+xml' ||
    type === 'application/x-subrip' ||
    type === 'application/x-srt'
  );
}

function matchesMediaUrl(url) {
  const stringUrl = String(url || '');
  try {
    return detectionRegex.test(decodeURI(stringUrl));
  } catch (error) {
    return detectionRegex.test(stringUrl);
  }
}

function getDirectoryUrl(url) {
  try {
    return new URL('.', url).href;
  } catch (error) {
    return String(url || '').split(/[?#]/)[0].replace(/[^/]*$/, '');
  }
}

function normalizeUrlForComparison(url) {
  try {
    const parsedUrl = new URL(url);
    return `${parsedUrl.origin}${parsedUrl.pathname}`.toLowerCase();
  } catch (error) {
    return String(url || '').split('#')[0].split('?')[0].toLowerCase();
  }
}

function getUrlExtension(url) {
  try {
    const pathname = new URL(url).pathname;
    const fileName = pathname.substring(pathname.lastIndexOf('/') + 1);
    const dotIndex = fileName.lastIndexOf('.');
    return dotIndex > 0 ? fileName.substring(dotIndex) : '';
  } catch (error) {
    return '';
  }
}

function getExtensionFromContentType(contentType) {
  const normalized = String(contentType || '').split(';')[0].trim().toLowerCase();
  return CONTENT_TYPE_EXTENSIONS[normalized] || '';
}

function getFileName(url, maxLength = 100) {
  try {
    const parsedUrl = new URL(url);
    let pathname = parsedUrl.pathname;
    let fileName = pathname.substring(pathname.lastIndexOf('/') + 1);
    fileName = fileName.split('?')[0];

    // Decode before sanitizing so percent-encoded markup (e.g. %3Cimg%3E)
    // cannot bypass the filename sanitization and reach innerHTML sinks.
    try {
      fileName = decodeURIComponent(fileName);
    } catch (error) {
      // Keep the raw filename if percent-decoding fails.
    }
    fileName = fileName.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');

    if (fileName === '') {
      fileName = parsedUrl.hostname;
    }

    if (fileName.length > maxLength) {
      const dotIndex = fileName.lastIndexOf('.');
      const extension = dotIndex > 0 ? fileName.substring(dotIndex) : '';
      const stem = extension ? fileName.substring(0, dotIndex) : fileName;
      fileName = stem.substring(0, maxLength) + '…' + extension;
    }

    return fileName;
  } catch (error) {
    console.error("Invalid URL", error);
    return '';
  }
}

// Classify a media request for the UI (icon/filter).
function getMediaKind(url, contentType) {
  const pathname = getSafePathname(url);
  const type = String(contentType || '').toLowerCase();
  if (streamExtensions.some(ext => pathname.endsWith(ext)) ||
      type.includes('application/vnd.apple.mpegurl') ||
      type.includes('application/x-mpegurl') ||
      type.includes('application/dash+xml')) {
    return 'stream';
  }
  if (videoExtensions.some(ext => pathname.endsWith(ext)) || type.startsWith('video/')) {
    return 'video';
  }
  if (audioExtensions.some(ext => pathname.endsWith(ext)) || type.startsWith('audio/')) {
    return 'audio';
  }
  if (subtitleExtensions.some(ext => pathname.endsWith(ext)) ||
      type.includes('text/vtt') ||
      type.includes('application/x-subrip') ||
      type.includes('application/x-srt') ||
      type.includes('application/ttml+xml')) {
    return 'subtitle';
  }
  return 'unknown';
}
