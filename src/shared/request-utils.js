/*
Copyright © 2026 🦊 helloyanis

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
// Shared request helpers for header filtering and captured request bodies.

const FORBIDDEN_REQUEST_HEADERS = new Set([
  "accept-charset", "accept-encoding", "access-control-request-headers", "access-control-request-method",
  "connection", "content-length", "cookie", "date", "dnt", "expect", "host", "keep-alive", "origin",
  "permissions-policy", "range", "te", "trailer", "transfer-encoding", "upgrade", "via"
]);

function isForbiddenRequestHeader(name) {
  const lowerName = String(name || '').toLowerCase();
  return FORBIDDEN_REQUEST_HEADERS.has(lowerName) ||
    lowerName.startsWith('sec-') ||
    lowerName.startsWith('proxy-');
}

function getRequestReferer(request) {
  return request?.requestHeaders?.find(
    header => header && typeof header.name === 'string' && header.name.toLowerCase() === "referer"
  )?.value || "";
}

function safeDecodeURI(value) {
  if (typeof value !== 'string') return '';
  try {
    return decodeURI(value);
  } catch (error) {
    return value;
  }
}

// requestBody captured by detector.js is wrapped as {type:'base64'|'formData', data}
// so it can be stored in session storage. Fetch needs the decoded body.
function getRequestFetchBody(request) {
  const requestBody = request?.requestBody;
  if (!requestBody) return null;
  if (typeof requestBody === 'string') return requestBody;
  if (requestBody.type === 'base64' && typeof requestBody.data === 'string') {
    try {
      const binary = atob(requestBody.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes;
    } catch (e) {
      console.warn("Could not decode base64 request body:", e);
      return null;
    }
  }
  if (requestBody.type === 'formData' && Array.isArray(requestBody.data)) {
    try {
      const formData = new FormData();
      for (const entry of requestBody.data) {
        if (!entry || entry.name === undefined) continue;
        if (entry.file instanceof Blob) {
          formData.append(entry.name, entry.file, entry.file.name || 'file');
        } else if (entry.value !== undefined) {
          formData.append(entry.name, entry.value);
        }
      }
      return formData;
    } catch (e) {
      console.warn("Could not rebuild formData request body:", e);
      return null;
    }
  }
  return requestBody;
}
