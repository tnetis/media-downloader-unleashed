/*
Copyright © 2026 🦊 helloyanis

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
// Shared HLS/DASH parsing helpers used by the background downloader and the
// popup media list.

function parseIsoDuration(duration) {
  const match = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(duration || '');
  if (!match) return 0;

  const years = parseFloat(match[1] || '0');
  const months = parseFloat(match[2] || '0');
  const days = parseFloat(match[3] || '0');
  const hours = parseFloat(match[4] || '0');
  const minutes = parseFloat(match[5] || '0');
  const seconds = parseFloat(match[6] || '0');
  return (years * 365 * 24 * 3600) + (months * 30 * 24 * 3600) + (days * 24 * 3600) + (hours * 3600) + (minutes * 60) + seconds;
}

function parseM3U8Attributes(line) {
  const attrs = {};
  const attrPart = String(line || '').includes(':') ? String(line).slice(String(line).indexOf(':') + 1) : '';
  const regex = /([A-Z0-9-]+)=((?:"[^"]*")|[^,]*)/g;
  let match;
  while ((match = regex.exec(attrPart)) !== null) {
    let value = match[2] || '';
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    attrs[match[1]] = value;
  }
  return attrs;
}

const MAX_DASH_SEGMENTS = 100000;

function validateDashSegmentCount(count) {
  if (!Number.isFinite(count) || count < 0) return 0;
  if (count > MAX_DASH_SEGMENTS) {
    throw new Error(`DASH segment count exceeds limit of ${MAX_DASH_SEGMENTS}.`);
  }
  return Math.floor(count);
}

function getElementsByLocalName(root, localName) {
  if (!root) return [];
  const result = [];
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    if (all[i].localName === localName) result.push(all[i]);
  }
  return result;
}

function getDirectChildByLocalName(node, localName) {
  if (!node) return null;
  for (const child of Array.from(node.children || [])) {
    if (child.localName === localName) return child;
  }
  return null;
}

// Resolve the effective base URL for a DASH element, walking up the
// Representation -> AdaptationSet -> Period -> MPD hierarchy and combining
// every <BaseURL> found along the way.
function resolveMpdBaseUrl(node, fallbackUrl) {
  const bases = [];
  let current = node;
  while (current && current.nodeType === 1) {
    const children = Array.from(current.children || current.childNodes || []);
    const baseChild = children.find(child => child.nodeType === 1 && child.localName === 'BaseURL');
    if (baseChild) {
      const value = baseChild.textContent?.trim();
      if (value) bases.unshift(value);
    }
    current = current.parentElement;
  }
  let resolved = fallbackUrl;
  for (const baseValue of bases) {
    try {
      resolved = new URL(baseValue, resolved).href;
    } catch (error) {
      console.debug('Skipping invalid MPD BaseURL:', baseValue, error);
    }
  }
  return resolved;
}

function computeSegmentTimelineStartTimes(sElems, timescale = 1, fallbackEndSeconds = 0) {
  const starts = [];
  let cursor = null;
  for (let i = 0; i < sElems.length; i++) {
    const s = sElems[i];
    const dAttr = s.getAttribute('d');
    if (!dAttr) continue;
    const duration = parseInt(dAttr, 10);
    if (!Number.isFinite(duration) || duration <= 0) continue;
    const tAttr = s.getAttribute('t');
    const rAttr = s.getAttribute('r');
    if (tAttr !== null) cursor = parseInt(tAttr, 10);
    else if (cursor === null) cursor = 0;
    if (!Number.isFinite(cursor)) cursor = 0;

    const r = rAttr !== null ? parseInt(rAttr, 10) : 0;
    let count = 0;
    if (Number.isFinite(r) && r < 0) {
      // r="-1" means repeat until the next S@t or the end of the Period.
      let endTime = null;
      const nextS = sElems[i + 1];
      if (nextS && nextS.getAttribute('t') !== null) {
        const nextT = parseInt(nextS.getAttribute('t'), 10);
        if (Number.isFinite(nextT)) endTime = nextT;
      }
      if (endTime === null) {
        let period = s.parentElement;
        while (period && period.localName !== 'Period') period = period.parentElement;
        const periodDuration = period?.getAttribute('duration');
        const endSeconds = periodDuration ? parseIsoDuration(periodDuration) : fallbackEndSeconds;
        if (Number.isFinite(endSeconds) && endSeconds > 0) {
          endTime = Math.ceil(endSeconds * (timescale || 1));
        }
      }
      if (endTime !== null) {
        if (!Number.isFinite(endTime)) {
          throw new Error('DASH SegmentTimeline end time is invalid.');
        }
        count = Math.max(0, Math.ceil((endTime - cursor) / duration));
      }
    } else {
      count = (Number.isFinite(r) ? r : 0) + 1;
    }

    const safeCount = validateDashSegmentCount(count);
    if (starts.length + safeCount > MAX_DASH_SEGMENTS) {
      throw new Error(`DASH segment count exceeds limit of ${MAX_DASH_SEGMENTS}.`);
    }
    for (let k = 0; k < safeCount; k++) {
      starts.push(cursor);
      cursor += duration;
    }
  }
  return starts;
}

function substituteMpdVariables(path, rep, extra = {}) {
  const representation = rep || {};
  return String(path || '')
    .replace(/\$RepresentationID\$/g, representation.id ?? '')
    .replace(/\$Bandwidth\$/g, representation.bandwidth ?? 0)
    .replace(/\$(Number|Time)(?:%0(\d+)d)?\$/g, (match, variable, width) => {
      const value = extra[variable.toLowerCase()];
      if (value === undefined) return match;
      const text = String(value);
      return width ? text.padStart(parseInt(width, 10), '0') : text;
    });
}

// Extract segment URLs from an HLS manifest. This is used to hide .m3u8 segment URLs from the user and only show the manifest URL.
function collectM3U8SegmentUrls(manifestText, manifestUrl) {
  const segmentUrls = new Set();
  const lines = String(manifestText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const isMasterPlaylist = lines.some((line) => line.startsWith('#EXT-X-STREAM-INF'));

  if (isMasterPlaylist) {
    return segmentUrls;
  }

  const addUrl = (relativeUrl) => {
    try {
      segmentUrls.add(normalizeUrlForComparison(new URL(relativeUrl, manifestUrl).href));
    } catch (error) {
      console.debug('Skipping invalid HLS segment URL:', relativeUrl, error);
    }
  };

  for (const line of lines) {
    if (!line.startsWith('#')) {
      addUrl(line);
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:') || line.startsWith('#EXT-X-PART:') || line.startsWith('#EXT-X-PRELOAD-HINT:')) {
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch) {
        addUrl(uriMatch[1]);
      }
    }
  }

  return segmentUrls;
}

// Extract segment URLs from a DASH manifest. This is used to hide .mpd segment URLs from the user and only show the manifest URL.
function collectMpdSegmentUrls(manifestText, manifestUrl) {
  const segmentUrls = new Set();
  const addSegmentUrl = (value, baseUrl) => {
    try {
      segmentUrls.add(normalizeUrlForComparison(new URL(value, baseUrl).href));
    } catch (error) {
      console.debug('Skipping invalid MPD segment URL:', value, error);
    }
  };

  try {
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(String(manifestText || ''), 'application/xml');
    if (xmlDoc.querySelector('parsererror')) return segmentUrls;

    const mpdBase = getDirectoryUrl(manifestUrl);
    const mpdRoot = xmlDoc.documentElement;
    if (!mpdRoot || mpdRoot.localName !== 'MPD') return segmentUrls;
    const period = getDirectChildByLocalName(mpdRoot, 'Period');
    if (!period) return segmentUrls;

    const periodSegTmpl = getDirectChildByLocalName(period, 'SegmentTemplate');
    const periodSegList = getDirectChildByLocalName(period, 'SegmentList');
    const periodSegBase = getDirectChildByLocalName(period, 'SegmentBase');

    const adaptationSets = Array.from(period.children)
      .filter(child => child.localName === 'AdaptationSet')
      .filter((asNode) => {
        const mimeType = asNode.getAttribute('mimeType')?.toLowerCase() || '';
        const contentType = asNode.getAttribute('contentType')?.toLowerCase() || '';
        if (mimeType.startsWith('audio/') || mimeType.startsWith('video/')) return true;
        if (contentType === 'audio' || contentType === 'video') return true;

        const reps = Array.from(asNode.children).filter(child => child.localName === 'Representation');
        for (const rep of reps) {
          const repMimeType = rep.getAttribute('mimeType')?.toLowerCase() || '';
          if (repMimeType.startsWith('audio/') || repMimeType.startsWith('video/')) return true;
        }
        return false;
      });

    for (const asNode of adaptationSets) {
      const setSegTmplNode = getDirectChildByLocalName(asNode, 'SegmentTemplate');
      const setSegListNode = getDirectChildByLocalName(asNode, 'SegmentList');
      const setSegBaseNode = getDirectChildByLocalName(asNode, 'SegmentBase');
      const repNodes = Array.from(asNode.children).filter(child => child.localName === 'Representation');

      for (const repNode of repNodes) {
        const repId = repNode.getAttribute('id') || '';
        const bandwidth = parseInt(repNode.getAttribute('bandwidth') || '0', 10);
        const repBaseUrl = resolveMpdBaseUrl(repNode, mpdBase);

        const repSegListNode = getDirectChildByLocalName(repNode, 'SegmentList') || setSegListNode || periodSegList;
        if (repSegListNode) {
          const initNode = getDirectChildByLocalName(repSegListNode, 'Initialization');
          const initUrl = initNode?.getAttribute('sourceURL') || initNode?.textContent?.trim() || null;
          if (initUrl) {
            addSegmentUrl(initUrl, repBaseUrl);
          }

          const segNodes = Array.from(repSegListNode.children).filter(child => child.localName === 'SegmentURL');
          for (const segNode of segNodes) {
            const media = segNode.getAttribute('media');
            if (media) {
              addSegmentUrl(media, repBaseUrl);
            }
          }
          continue;
        }

        const repSegBaseNode = getDirectChildByLocalName(repNode, 'SegmentBase') || setSegBaseNode || periodSegBase;
        if (repSegBaseNode) {
          continue;
        }

        const repSegTmplNode = getDirectChildByLocalName(repNode, 'SegmentTemplate');
        const templateLayers = [repSegTmplNode, setSegTmplNode, periodSegTmpl].filter(Boolean);
        if (templateLayers.length === 0) continue;

        const getTemplateAttribute = (name, fallback = null) => {
          for (const node of templateLayers) {
            if (node.hasAttribute(name)) return node.getAttribute(name);
          }
          return fallback;
        };
        const tmpl = {
          media: getTemplateAttribute('media'),
          initialization: getTemplateAttribute('initialization'),
          duration: parseInt(getTemplateAttribute('duration', '0') || '0', 10),
          timescale: parseInt(getTemplateAttribute('timescale', '1') || '1', 10),
          startNumber: getTemplateAttribute('startNumber') !== null
            ? parseInt(getTemplateAttribute('startNumber'), 10)
            : 1,
        };
        if (!tmpl.media) continue;

        if (tmpl.initialization) {
          addSegmentUrl(substituteMpdVariables(tmpl.initialization, { id: repId, bandwidth }), repBaseUrl);
        }

        const mediaPresentationDuration = mpdRoot.getAttribute('mediaPresentationDuration');
        const timelineNode = templateLayers
          .map(node => getDirectChildByLocalName(node, 'SegmentTimeline'))
          .find(Boolean);
        let segmentStartTimes = null;
        if (timelineNode) {
          const sElems = Array.from(timelineNode.children).filter(child => child.localName === 'S');
          segmentStartTimes = computeSegmentTimelineStartTimes(
            sElems,
            tmpl.timescale,
            parseIsoDuration(mediaPresentationDuration)
          );
        }

        const usesTimeVar = /\$Time(?:%0\d+d)?\$/.test(tmpl.media);

        if (usesTimeVar) {
          if (!segmentStartTimes?.length) {
            if (tmpl.duration > 0 && mediaPresentationDuration) {
              const totalSeconds = parseIsoDuration(mediaPresentationDuration);
              const segmentLengthSeconds = tmpl.duration / (tmpl.timescale || 1);
              if (Number.isFinite(totalSeconds) && totalSeconds > 0 && segmentLengthSeconds > 0) {
                const estimatedCount = validateDashSegmentCount(Math.ceil(totalSeconds / segmentLengthSeconds));
                segmentStartTimes = [];
                for (let index = 0; index < estimatedCount; index++) {
                  segmentStartTimes.push(index * tmpl.duration);
                }
              }
            }
          }

          for (const startTime of segmentStartTimes || []) {
            const mediaPath = substituteMpdVariables(tmpl.media, { id: repId, bandwidth }, { time: startTime, number: tmpl.startNumber });
            addSegmentUrl(mediaPath, repBaseUrl);
          }
        } else {
          if (segmentStartTimes?.length) {
            for (let index = 0; index < segmentStartTimes.length; index++) {
              const mediaPath = substituteMpdVariables(tmpl.media, { id: repId, bandwidth }, { number: tmpl.startNumber + index });
              addSegmentUrl(mediaPath, repBaseUrl);
            }
          } else if (tmpl.duration > 0 && mediaPresentationDuration) {
            const totalSeconds = parseIsoDuration(mediaPresentationDuration);
            const segmentLengthSeconds = tmpl.duration / (tmpl.timescale || 1);
            if (Number.isFinite(totalSeconds) && totalSeconds > 0 && segmentLengthSeconds > 0) {
              const estimatedCount = validateDashSegmentCount(Math.ceil(totalSeconds / segmentLengthSeconds));
              for (let index = 0; index < estimatedCount; index++) {
                const mediaPath = substituteMpdVariables(tmpl.media, { id: repId, bandwidth }, { number: tmpl.startNumber + index });
                addSegmentUrl(mediaPath, repBaseUrl);
              }
            }
          }
        }
      }
    }
  } catch (error) {
    console.warn('Failed to parse cached MPD manifest:', error);
  }

  return segmentUrls;
}

// Collect segment URLs from a manifest based on its type (HLS or DASH).
// The URL may be extensionless (signed CDN endpoints), so also sniff content.
function collectSegmentUrlsFromManifest(manifestText, manifestUrl) {
  let pathname = '';
  try {
    pathname = new URL(manifestUrl).pathname.toLowerCase();
  } catch (error) {
    pathname = '';
  }
  const text = String(manifestText || '');
  const trimmed = text.replace(/^\uFEFF/, '').replace(/^\s+/, '');
  const looksLikeHls = /^#EXTM3U(?:\s|$)/i.test(trimmed);
  const looksLikeDash = /^(?:<\?xml\b[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:[\w.-]+:)?MPD(?:\s|>)/i.test(trimmed);

  if (pathname.endsWith('.m3u8') || looksLikeHls) {
    return collectM3U8SegmentUrls(text, manifestUrl);
  }
  if (pathname.endsWith('.mpd') || looksLikeDash) {
    return collectMpdSegmentUrls(text, manifestUrl);
  }
  return new Set();
}
