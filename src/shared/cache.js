/*
Copyright © 2026 🦊 helloyanis

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
// Shared IndexedDB cache used to store media response bodies.

const DB_NAME = "MediaCacheDB";
const DB_VERSION = 2;
const STORE_NAME = "network-cache";
const QUEUED_DOWNLOADS_STORE = "queued-downloads";
const PRIVATE_CACHE_PREFIX = "private:";

let cacheDbPromise = null;

function getCacheKey(url, incognito = false) {
  return incognito ? `${PRIVATE_CACHE_PREFIX}${url}` : String(url);
}

function getCacheUrlFromKey(key) {
  const text = String(key || "");
  return text.startsWith(PRIVATE_CACHE_PREFIX)
    ? text.slice(PRIVATE_CACHE_PREFIX.length)
    : text;
}

function openCacheDB() {
  if (cacheDbPromise) return cacheDbPromise;
  cacheDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onerror = (event) => {
      cacheDbPromise = null;
      reject(event.target.error || "IDB Open Error");
    };
    request.onblocked = () => {
      console.warn("MediaCacheDB upgrade is blocked by another extension view.");
    };
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "url" });
      }
      if (!db.objectStoreNames.contains(QUEUED_DOWNLOADS_STORE)) {
        db.createObjectStore(QUEUED_DOWNLOADS_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = (event) => {
      const db = event.target.result;
      db.onversionchange = () => {
        db.close();
        cacheDbPromise = null;
      };
      resolve(db);
    };
  });
  return cacheDbPromise;
}

async function storeQueuedDownloadBlob(id, blob) {
  const db = await openCacheDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction([QUEUED_DOWNLOADS_STORE], "readwrite");
    tx.objectStore(QUEUED_DOWNLOADS_STORE).put({ id, blob });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function getQueuedDownloadBlob(id) {
  const db = await openCacheDB();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction([QUEUED_DOWNLOADS_STORE], "readonly");
    const req = tx.objectStore(QUEUED_DOWNLOADS_STORE).get(id);
    req.onsuccess = () => resolve(req.result?.blob || null);
    req.onerror = () => reject(req.error);
  });
}

async function deleteQueuedDownloadBlob(id) {
  const db = await openCacheDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction([QUEUED_DOWNLOADS_STORE], "readwrite");
    tx.objectStore(QUEUED_DOWNLOADS_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
