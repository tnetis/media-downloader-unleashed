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
    let count;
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
      count = endTime !== null ? Math.max(0, Math.ceil((endTime - cursor) / duration)) : 0;
    } else {
      count = (Number.isFinite(r) ? r : 0) + 1;
    }

    for (let k = 0; k < count; k++) {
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

    const NS = xmlDoc.documentElement.namespaceURI || 'urn:mpeg:dash:schema:mpd:2011';
    const mpdBase = getDirectoryUrl(manifestUrl);
    const mpdRoot = xmlDoc.getElementsByTagNameNS(NS, 'MPD')[0];
    const period = xmlDoc.getElementsByTagNameNS(NS, 'Period')[0];
    if (!period) return segmentUrls;

    const adaptationSets = Array.from(period.getElementsByTagNameNS(NS, 'AdaptationSet')).filter((asNode) => {
      const mimeType = asNode.getAttribute('mimeType')?.toLowerCase() || '';
      const contentType = asNode.getAttribute('contentType')?.toLowerCase() || '';
      if (mimeType.startsWith('audio/') || mimeType.startsWith('video/')) return true;
      if (contentType === 'audio' || contentType === 'video') return true;

      const reps = asNode.getElementsByTagNameNS(NS, 'Representation');
      for (let i = 0; i < reps.length; i++) {
        const repMimeType = reps[i].getAttribute('mimeType')?.toLowerCase() || '';
        if (repMimeType.startsWith('audio/') || repMimeType.startsWith('video/')) return true;
      }
      return false;
    });

    for (const asNode of adaptationSets) {
      const setSegTmplNode = asNode.getElementsByTagNameNS(NS, 'SegmentTemplate')[0];
      const repNodes = Array.from(asNode.getElementsByTagNameNS(NS, 'Representation'));

      for (const repNode of repNodes) {
        const repId = repNode.getAttribute('id') || '';
        const bandwidth = parseInt(repNode.getAttribute('bandwidth') || '0', 10);
        const repBaseUrl = resolveMpdBaseUrl(repNode, mpdBase);

        const repSegListNode = repNode.getElementsByTagNameNS(NS, 'SegmentList')[0] || asNode.getElementsByTagNameNS(NS, 'SegmentList')[0];
        if (repSegListNode) {
          const initNode = repSegListNode.getElementsByTagNameNS(NS, 'Initialization')[0];
          const initUrl = initNode?.getAttribute('sourceURL') || initNode?.textContent?.trim() || null;
          if (initUrl) {
            addSegmentUrl(initUrl, repBaseUrl);
          }

          const segNodes = Array.from(repSegListNode.getElementsByTagNameNS(NS, 'SegmentURL'));
          for (const segNode of segNodes) {
            const media = segNode.getAttribute('media');
            if (media) {
              addSegmentUrl(media, repBaseUrl);
            }
          }
          continue;
        }

        const repSegBaseNode = repNode.getElementsByTagNameNS(NS, 'SegmentBase')[0] || asNode.getElementsByTagNameNS(NS, 'SegmentBase')[0];
        if (repSegBaseNode) {
          continue;
        }

        const repSegTmplNode = repNode.getElementsByTagNameNS(NS, 'SegmentTemplate')[0];
        const effectiveTmplNode = repSegTmplNode || setSegTmplNode;
        if (!effectiveTmplNode) continue;

        const tmpl = {
          media: effectiveTmplNode.getAttribute('media'),
          initialization: effectiveTmplNode.getAttribute('initialization'),
          duration: parseInt(effectiveTmplNode.getAttribute('duration') || '0', 10),
          timescale: parseInt(effectiveTmplNode.getAttribute('timescale') || '1', 10),
          startNumber: effectiveTmplNode.getAttribute('startNumber') !== null ? parseInt(effectiveTmplNode.getAttribute('startNumber'), 10) : 1,
        };

        if (tmpl.initialization) {
          addSegmentUrl(substituteMpdVariables(tmpl.initialization, { id: repId, bandwidth }), repBaseUrl);
        }

        const mediaPresentationDuration = mpdRoot?.getAttribute('mediaPresentationDuration');
        const timelineNode = effectiveTmplNode.getElementsByTagNameNS(NS, 'SegmentTimeline')[0];
        let segmentStartTimes = null;
        if (timelineNode) {
          const sElems = Array.from(timelineNode.getElementsByTagNameNS(NS, 'S'));
          segmentStartTimes = computeSegmentTimelineStartTimes(
            sElems,
            tmpl.timescale,
            parseIsoDuration(mediaPresentationDuration)
          );
        }

        const usesTimeVar = typeof tmpl.media === 'string' && /\$Time(?:%0\d+d)?\$/.test(tmpl.media);

        if (usesTimeVar) {
          if (!segmentStartTimes?.length) {
            if (tmpl.duration > 0 && mediaPresentationDuration) {
              const totalSeconds = parseIsoDuration(mediaPresentationDuration);
              const segmentLengthSeconds = tmpl.duration / (tmpl.timescale || 1);
              if (segmentLengthSeconds > 0) {
                const estimatedCount = Math.ceil(totalSeconds / segmentLengthSeconds);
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
            if (segmentLengthSeconds > 0) {
              const estimatedCount = Math.ceil(totalSeconds / segmentLengthSeconds);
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
function collectSegmentUrlsFromManifest(manifestText, manifestUrl) {
  let pathname = '';
  try {
    pathname = new URL(manifestUrl).pathname.toLowerCase();
  } catch (error) {
    return new Set();
  }
  if (pathname.endsWith('.m3u8')) {
    return collectM3U8SegmentUrls(manifestText, manifestUrl);
  }
  if (pathname.endsWith('.mpd')) {
    return collectMpdSegmentUrls(manifestText, manifestUrl);
  }
  return new Set();
}
