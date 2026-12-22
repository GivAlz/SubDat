/**
 * SubDat IndexedDB Per-Title Per-Language Subtitle Cache.
 * Stores finalized timestamped subtitle cues and merged covered playback ranges
 * keyed by `${mediaKey}::${language}` so rewatching or seeking replays instantly.
 */

export const DB_NAME = 'subdat-cache-v1';
export const DB_VERSION = 2;
export const STORE_NAME = 'titles';
export const DRM_STORE_NAME = 'drm_titles';
export const DRM_KEY_STORE_NAME = 'drm_keys';
export const DRM_KEY_RECORD_ID = 'primary';
export const SESSION_CACHE_STORAGE_KEY = 'subdatSessionCaches';
export const MAX_SESSION_CACHE_TITLES = 6;
export const MAX_DRM_CACHE_TITLES = 50;
export const DRM_CACHE_TTL_MS = 10 * 24 * 60 * 60 * 1000;
export const DRM_GRACE_TTL_MS = DRM_CACHE_TTL_MS;
export const DRM_WINDOW_RADIUS_SEC = 15;
export const MAX_CUES_PER_TITLE = 5000;
export const COVERED_GAP_SEC = 1.2;
export const IMPORT_COVERED_GAP_SEC = 15;
export const CUE_PAD_START_SEC = 0.15;
export const CUE_PAD_END_SEC = 0.35;
export const OVERLAP_RATIO_THRESHOLD = 0.5;

const DRM_MEDIA_KEY_PREFIXES = ['netflix:', 'disneyplus:', 'primevideo:'];
const DRM_HOST_SUFFIXES = [
  'netflix.com',
  'disneyplus.com',
  'primevideo.com',
  'hbomax.com',
  'max.com',
  'hulu.com',
  'peacocktv.com',
  'paramountplus.com',
  'tv.apple.com',
  'crunchyroll.com',
  'skyshowtime.com',
  'nowtv.com',
  'dazn.com',
  'mubi.com',
  'starz.com',
  'mgmplus.com',
  'discoveryplus.com',
  'hotstar.com',
  'fubo.tv',
  'sling.com'
];

function hostMatchesDrmSuffix(host) {
  const normalized = String(host || '').toLowerCase().replace(/^www\./, '');
  if (!normalized) return false;
  for (let i = 0; i < DRM_HOST_SUFFIXES.length; i += 1) {
    const suffix = DRM_HOST_SUFFIXES[i];
    if (normalized === suffix || normalized.endsWith(`.${suffix}`)) {
      return true;
    }
  }
  return false;
}

export function isDrmUrl(urlString) {
  if (typeof urlString !== 'string' || !urlString.trim()) return false;
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = url.pathname || '/';
  if (hostMatchesDrmSuffix(host)) return true;
  if (
    (host === 'amazon.com' || /^amazon\.[a-z.]+$/.test(host)) &&
    (/\/(?:gp\/video|detail|watch)\b/i.test(pathname) || url.searchParams.has('gti'))
  ) {
    return true;
  }
  return false;
}

export function isDrmMediaKey(mediaKey) {
  if (typeof mediaKey !== 'string' || !mediaKey.trim()) return false;
  const lower = mediaKey.trim().toLowerCase();
  for (let i = 0; i < DRM_MEDIA_KEY_PREFIXES.length; i += 1) {
    if (lower.startsWith(DRM_MEDIA_KEY_PREFIXES[i])) return true;
  }
  if (lower.startsWith('web:')) {
    const rest = lower.slice(4);
    const slashIdx = rest.indexOf('/');
    const host = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const pathname = slashIdx >= 0 ? rest.slice(slashIdx) : '/';
    if (hostMatchesDrmSuffix(host)) return true;
    if (
      (host === 'amazon.com' || /^amazon\.[a-z.]+$/.test(host)) &&
      /\/(?:gp\/video|detail|watch)\b/i.test(pathname)
    ) {
      return true;
    }
  }
  return false;
}

// "<key>#ad": an ad played under the video's URL (overlay.js deriveMediaKey), never persisted.
export function isSessionOnlyCache(mediaKey, _options = {}) {
  return String(mediaKey || '').endsWith('#ad');
}

// DRM-protected titles are persisted in a dedicated AES-GCM encrypted IndexedDB store for
// up to DRM_CACHE_TTL_MS (10 days), non-exportable and removable by the user at any time.
export function isEncryptedDrmCache(mediaKey, options = {}) {
  if (isSessionOnlyCache(mediaKey, options)) return false;
  return Boolean(options?.ephemeral) || isDrmMediaKey(mediaKey);
}

let sessionCacheTail = Promise.resolve();
let drmCacheTail = Promise.resolve();
let drmCryptoKey = null;

function bytesToBase64(bytes) {
  const chunkSize = 0x4000;
  const chunks = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(''));
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function runDrmCacheOp(fn) {
  const prev = drmCacheTail;
  const run = (async () => {
    try {
      await prev;
    } catch {
      // Ignore prior operation failure
    }
    return await fn();
  })();
  drmCacheTail = (async () => {
    try {
      await run;
    } catch {
      // Keep queue alive
    }
  })();
  return run;
}

function readDrmKeyFromDb(db) {
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(DRM_KEY_STORE_NAME)) {
      resolve(null);
      return;
    }
    const tx = db.transaction(DRM_KEY_STORE_NAME, 'readonly');
    const store = tx.objectStore(DRM_KEY_STORE_NAME);
    const req = store.get(DRM_KEY_RECORD_ID);
    req.onsuccess = () => resolve(req.result?.key || null);
    req.onerror = () => reject(req.error || new Error('Failed to read DRM cache key.'));
    tx.onabort = () => reject(tx.error || new Error('DRM cache key read aborted.'));
  });
}

function writeDrmKeyToDb(db, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRM_KEY_STORE_NAME, 'readwrite');
    const store = tx.objectStore(DRM_KEY_STORE_NAME);
    store.put({ id: DRM_KEY_RECORD_ID, key });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to store DRM cache key.'));
    tx.onabort = () => reject(tx.error || new Error('DRM cache key write aborted.'));
  });
}

function deleteDrmKeyFromDb(db) {
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(DRM_KEY_STORE_NAME)) {
      resolve();
      return;
    }
    const tx = db.transaction(DRM_KEY_STORE_NAME, 'readwrite');
    const store = tx.objectStore(DRM_KEY_STORE_NAME);
    store.delete(DRM_KEY_RECORD_ID);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to delete DRM cache key.'));
    tx.onabort = () => reject(tx.error || new Error('DRM cache key delete aborted.'));
  });
}

async function loadExistingDrmKey(db) {
  if (drmCryptoKey) return drmCryptoKey;
  const stored = await readDrmKeyFromDb(db);
  if (stored) {
    drmCryptoKey = stored;
    return drmCryptoKey;
  }
  return null;
}

async function getOrCreateDrmKey(db) {
  const existing = await loadExistingDrmKey(db);
  if (existing) return existing;
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  await writeDrmKeyToDb(db, key);
  drmCryptoKey = key;
  return drmCryptoKey;
}

async function encryptRecord(record, key, expiresAt) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(record));
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintext
  );
  return {
    cacheKey: record.cacheKey,
    v: 1,
    alg: 'AES-GCM',
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
    updatedAt: record.updatedAt || Date.now(),
    expiresAt
  };
}

async function decryptRecord(envelope, key) {
  if (
    !key ||
    !envelope ||
    typeof envelope !== 'object' ||
    envelope.alg !== 'AES-GCM' ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.ct !== 'string'
  ) {
    return null;
  }
  if (envelope.expiresAt != null && envelope.expiresAt <= Date.now()) {
    return null;
  }
  try {
    const iv = base64ToBytes(envelope.iv);
    const ct = base64ToBytes(envelope.ct);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      ct
    );
    const parsed = JSON.parse(new TextDecoder().decode(plainBuf));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readAllDrmEnvelopes(db) {
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(DRM_STORE_NAME)) {
      resolve([]);
      return;
    }
    const tx = db.transaction(DRM_STORE_NAME, 'readonly');
    const store = tx.objectStore(DRM_STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
    req.onerror = () => reject(req.error || new Error('Failed to list DRM cache records.'));
    tx.onabort = () => reject(tx.error || new Error('DRM cache list aborted.'));
  });
}

function readDrmEnvelopeByKey(db, cacheKey) {
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(DRM_STORE_NAME)) {
      resolve(null);
      return;
    }
    const tx = db.transaction(DRM_STORE_NAME, 'readonly');
    const store = tx.objectStore(DRM_STORE_NAME);
    const req = store.get(cacheKey);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error || new Error('Failed to read DRM cache record.'));
    tx.onabort = () => reject(tx.error || new Error('DRM cache read aborted.'));
  });
}

function putDrmEnvelope(db, envelope) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DRM_STORE_NAME, 'readwrite');
    const store = tx.objectStore(DRM_STORE_NAME);
    store.put(envelope);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to write DRM cache record.'));
    tx.onabort = () => reject(tx.error || new Error('DRM cache write aborted.'));
  });
}

function deleteDrmEnvelopesByKeys(db, keys) {
  if (!Array.isArray(keys) || keys.length === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(DRM_STORE_NAME)) {
      resolve();
      return;
    }
    const tx = db.transaction(DRM_STORE_NAME, 'readwrite');
    const store = tx.objectStore(DRM_STORE_NAME);
    for (const k of keys) store.delete(k);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to delete DRM cache records.'));
    tx.onabort = () => reject(tx.error || new Error('DRM cache delete aborted.'));
  });
}

function countDrmEnvelopes(db) {
  return new Promise((resolve, reject) => {
    if (!db.objectStoreNames.contains(DRM_STORE_NAME)) {
      resolve(0);
      return;
    }
    const tx = db.transaction(DRM_STORE_NAME, 'readonly');
    const store = tx.objectStore(DRM_STORE_NAME);
    const req = store.count();
    req.onsuccess = () => resolve(Number(req.result) || 0);
    req.onerror = () => reject(req.error || new Error('Failed to count DRM cache records.'));
    tx.onabort = () => reject(tx.error || new Error('DRM cache count aborted.'));
  });
}

function mediaKeyFromCacheKey(cacheKey) {
  const str = String(cacheKey || '');
  const sep = str.lastIndexOf('::');
  return sep >= 0 ? str.slice(0, sep) : str;
}

async function trimExcessDrmEnvelopes(db, now = Date.now()) {
  const all = await readAllDrmEnvelopes(db);
  const toRemove = [];
  const byTitle = new Map();

  for (const entry of all) {
    if (!entry || typeof entry !== 'object' || !entry.cacheKey) continue;
    if (entry.expiresAt != null && entry.expiresAt <= now) {
      toRemove.push(entry.cacheKey);
      continue;
    }
    const mk = mediaKeyFromCacheKey(entry.cacheKey);
    const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
    const group = byTitle.get(mk);
    if (group) {
      group.keys.push(entry.cacheKey);
      if (updatedAt > group.updatedAt) group.updatedAt = updatedAt;
    } else {
      byTitle.set(mk, { updatedAt, keys: [entry.cacheKey] });
    }
  }

  if (byTitle.size > MAX_DRM_CACHE_TITLES) {
    const sorted = [...byTitle.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    for (let i = MAX_DRM_CACHE_TITLES; i < sorted.length; i += 1) {
      toRemove.push(...sorted[i].keys);
    }
  }

  if (toRemove.length > 0) {
    await deleteDrmEnvelopesByKeys(db, toRemove);
  }
}

function computeNextDrmExpiry(envelopes) {
  let earliest = null;
  for (const entry of envelopes) {
    if (entry && Number.isFinite(entry.expiresAt)) {
      if (earliest === null || entry.expiresAt < earliest) {
        earliest = entry.expiresAt;
      }
    }
  }
  return earliest;
}

function readDrmRecord(cacheKey, mediaKey, normLang) {
  return runDrmCacheOp(async () => {
    if (typeof indexedDB === 'undefined') {
      return createEmptyRecord(mediaKey, normLang);
    }
    const db = await openCacheDb();
    try {
      const envelope = await readDrmEnvelopeByKey(db, cacheKey);
      if (!envelope) {
        return createEmptyRecord(mediaKey, normLang);
      }
      const key = await loadExistingDrmKey(db);
      const record = await decryptRecord(envelope, key);
      if (!record) {
        await deleteDrmEnvelopesByKeys(db, [cacheKey]);
        if ((await countDrmEnvelopes(db)) === 0) {
          await deleteDrmKeyFromDb(db);
          drmCryptoKey = null;
        }
        return createEmptyRecord(mediaKey, normLang);
      }
      return {
        cacheKey,
        mediaKey: record.mediaKey || mediaKey,
        language: normalizeLanguage(record.language || normLang),
        title: typeof record.title === 'string' ? record.title : '',
        updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
        cues: Array.isArray(record.cues) ? record.cues : [],
        coveredRanges: Array.isArray(record.coveredRanges) ? record.coveredRanges : []
      };
    } finally {
      db.close();
    }
  });
}

function mutateDrmRecord(cacheKey, mutator) {
  return runDrmCacheOp(async () => {
    if (typeof indexedDB === 'undefined') {
      return mutator(null).record;
    }
    const db = await openCacheDb();
    try {
      const envelope = await readDrmEnvelopeByKey(db, cacheKey);
      let existing = null;
      let staleDeleted = false;

      if (envelope) {
        const key = await loadExistingDrmKey(db);
        existing = await decryptRecord(envelope, key);
        if (!existing) {
          await deleteDrmEnvelopesByKeys(db, [cacheKey]);
          staleDeleted = true;
        }
      }

      const result = mutator(existing);
      if (result.dirty) {
        const key = await getOrCreateDrmKey(db);
        const { expiresAt: _ignored, ...cleanRecord } = result.record;
        const expiresAt = Date.now() + DRM_CACHE_TTL_MS;
        const nextEnvelope = await encryptRecord(cleanRecord, key, expiresAt);
        await putDrmEnvelope(db, nextEnvelope);
        await trimExcessDrmEnvelopes(db);
      } else if (staleDeleted && (await countDrmEnvelopes(db)) === 0) {
        await deleteDrmKeyFromDb(db);
        drmCryptoKey = null;
      }
      return result.record;
    } finally {
      db.close();
    }
  });
}

function runSessionCacheOp(fn) {
  const prev = sessionCacheTail;
  const run = (async () => {
    try {
      await prev;
    } catch {
      // Ignore prior operation failure
    }
    return await fn();
  })();
  sessionCacheTail = (async () => {
    try {
      await run;
    } catch {
      // Keep queue alive
    }
  })();
  return run;
}

async function readSessionCacheMap() {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) {
    return {};
  }
  const stored = await chrome.storage.session.get(SESSION_CACHE_STORAGE_KEY);
  const map = stored?.[SESSION_CACHE_STORAGE_KEY];
  return map && typeof map === 'object' ? { ...map } : {};
}

async function writeSessionCacheMap(map) {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return;
  const entries = Object.entries(map);
  if (entries.length > MAX_SESSION_CACHE_TITLES) {
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    entries.length = MAX_SESSION_CACHE_TITLES;
  }
  const trimmed = Object.fromEntries(entries);
  await chrome.storage.session.set({ [SESSION_CACHE_STORAGE_KEY]: trimmed });
}

function readSessionRecord(cacheKey, mediaKey, normLang) {
  return runSessionCacheOp(async () => {
    const map = await readSessionCacheMap();
    const record = map[cacheKey];
    if (!record || typeof record !== 'object' || record.alg === 'AES-GCM') {
      return createEmptyRecord(mediaKey, normLang);
    }
    return {
      cacheKey,
      mediaKey: record.mediaKey || mediaKey,
      language: normalizeLanguage(record.language || normLang),
      title: typeof record.title === 'string' ? record.title : '',
      updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
      cues: Array.isArray(record.cues) ? record.cues : [],
      coveredRanges: Array.isArray(record.coveredRanges) ? record.coveredRanges : []
    };
  });
}

function mutateSessionRecord(cacheKey, mutator) {
  return runSessionCacheOp(async () => {
    const map = await readSessionCacheMap();
    const raw = map[cacheKey];
    const existing = raw && typeof raw === 'object' && raw.alg !== 'AES-GCM' ? raw : null;
    const result = mutator(existing);
    if (result.dirty) {
      map[cacheKey] = result.record;
      await writeSessionCacheMap(map);
    }
    return result.record;
  });
}

export async function scheduleSessionGraceExpiry(mediaKey, language, graceMs = DRM_CACHE_TTL_MS) {
  if (!mediaKey || typeof indexedDB === 'undefined') {
    return { scheduled: false, expiresAt: null, nextExpiresAt: null };
  }
  const cacheKey = makeCacheKey(mediaKey, language);
  return await runDrmCacheOp(async () => {
    const db = await openCacheDb();
    try {
      const envelope = await readDrmEnvelopeByKey(db, cacheKey);
      if (!envelope) {
        return { scheduled: false, expiresAt: null, nextExpiresAt: null };
      }
      const key = await loadExistingDrmKey(db);
      const now = Date.now();
      if (
        !key ||
        typeof envelope !== 'object' ||
        envelope.alg !== 'AES-GCM' ||
        (envelope.expiresAt != null && envelope.expiresAt <= now)
      ) {
        await deleteDrmEnvelopesByKeys(db, [cacheKey]);
        const remaining = await readAllDrmEnvelopes(db);
        if (remaining.length === 0) {
          await deleteDrmKeyFromDb(db);
          drmCryptoKey = null;
        }
        return { scheduled: false, expiresAt: null, nextExpiresAt: computeNextDrmExpiry(remaining) };
      }
      const ttl = Math.max(1000, Number(graceMs) || DRM_CACHE_TTL_MS);
      const expiresAt = now + ttl;
      await putDrmEnvelope(db, { ...envelope, expiresAt });
      const all = await readAllDrmEnvelopes(db);
      return { scheduled: true, expiresAt, nextExpiresAt: computeNextDrmExpiry(all) };
    } finally {
      db.close();
    }
  });
}

export async function cancelSessionGraceExpiry(mediaKey, language) {
  if (!mediaKey || typeof indexedDB === 'undefined') {
    return { recovered: false };
  }
  const cacheKey = makeCacheKey(mediaKey, language);
  return await runDrmCacheOp(async () => {
    const db = await openCacheDb();
    try {
      const envelope = await readDrmEnvelopeByKey(db, cacheKey);
      if (!envelope) {
        return { recovered: false };
      }
      const key = await loadExistingDrmKey(db);
      const now = Date.now();
      const isInvalidOrExpired =
        !key ||
        typeof envelope !== 'object' ||
        envelope.alg !== 'AES-GCM' ||
        (envelope.expiresAt != null && envelope.expiresAt <= now);

      if (isInvalidOrExpired) {
        await deleteDrmEnvelopesByKeys(db, [cacheKey]);
        if ((await countDrmEnvelopes(db)) === 0) {
          await deleteDrmKeyFromDb(db);
          drmCryptoKey = null;
        }
        return { recovered: false };
      }

      // Refresh the 10-day TTL and recency on active recovery (always keep a finite expiresAt so
      // records still expire even if the browser exits without firing tabs.onRemoved).
      await putDrmEnvelope(db, { ...envelope, updatedAt: now, expiresAt: now + DRM_CACHE_TTL_MS });
      return { recovered: true };
    } finally {
      db.close();
    }
  });
}

export async function purgeExpiredSessionCaches(now = Date.now()) {
  const cutoff = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return await runDrmCacheOp(async () => {
    if (typeof indexedDB === 'undefined') {
      return { removed: 0, remaining: 0, nextExpiresAt: null };
    }
    const db = await openCacheDb();
    try {
      const key = await loadExistingDrmKey(db);
      const all = await readAllDrmEnvelopes(db);
      const toRemove = [];
      const kept = [];
      for (const entry of all) {
        const shouldPurge =
          !key ||
          !entry ||
          typeof entry !== 'object' ||
          entry.alg !== 'AES-GCM' ||
          (entry.expiresAt != null && entry.expiresAt <= cutoff);
        if (shouldPurge) {
          if (entry?.cacheKey) toRemove.push(entry.cacheKey);
        } else {
          kept.push(entry);
        }
      }
      if (toRemove.length > 0) {
        await deleteDrmEnvelopesByKeys(db, toRemove);
      }
      if (kept.length === 0) {
        await deleteDrmKeyFromDb(db);
        drmCryptoKey = null;
      }
      return {
        removed: toRemove.length,
        remaining: kept.length,
        nextExpiresAt: computeNextDrmExpiry(kept)
      };
    } finally {
      db.close();
    }
  });
}

export function sliceCuesForWindow(cues, centerSec, radiusSec = DRM_WINDOW_RADIUS_SEC) {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  const parsedCenter =
    typeof centerSec === 'number' || (typeof centerSec === 'string' && centerSec.trim() !== '')
      ? Number(centerSec)
      : NaN;
  const center = Number.isFinite(parsedCenter) ? parsedCenter : 0;
  const parsedRadius =
    typeof radiusSec === 'number' || (typeof radiusSec === 'string' && radiusSec.trim() !== '')
      ? Number(radiusSec)
      : NaN;
  const radius = Number.isFinite(parsedRadius) && parsedRadius >= 0 ? parsedRadius : DRM_WINDOW_RADIUS_SEC;
  const windowStart = center - radius;
  const windowEnd = center + radius;
  return cues.filter(
    (cue) =>
      cue &&
      Number.isFinite(cue.startSec) &&
      Number.isFinite(cue.endSec) &&
      cue.endSec >= windowStart &&
      cue.startSec <= windowEnd
  );
}

export async function purgeDrmRecordsFromIndexedDb() {
  if (typeof indexedDB === 'undefined') return 0;
  const db = await openCacheDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.openCursor();
      let removed = 0;

      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const val = cursor.value;
        const mk = val?.mediaKey || String(cursor.key || '').split('::')[0];
        if (isDrmMediaKey(mk)) {
          cursor.delete();
          removed += 1;
        }
        cursor.continue();
      };

      req.onerror = () => {
        reject(req.error || new Error('Failed to purge DRM records from IndexedDB.'));
      };

      tx.oncomplete = () => resolve(removed);
      tx.onerror = () => reject(tx.error || new Error('Purge transaction failed.'));
      tx.onabort = () => reject(tx.error || new Error('Purge transaction aborted.'));
    });
  } finally {
    db.close();
  }
}

export function normalizeLanguage(language) {
  const cleaned = typeof language === 'string' ? language.trim().toLowerCase() : '';
  return cleaned || 'auto';
}

export function makeCacheKey(mediaKey, language) {
  return `${mediaKey}::${normalizeLanguage(language)}`;
}

export function createEmptyRecord(mediaKey, language) {
  const normLang = normalizeLanguage(language);
  return {
    cacheKey: makeCacheKey(mediaKey, normLang),
    mediaKey,
    language: normLang,
    title: '',
    updatedAt: 0,
    cues: [],
    coveredRanges: []
  };
}

export function mergeIntervals(ranges, newRange = null, maxGapSec = COVERED_GAP_SEC) {
  const normalized = [];

  if (Array.isArray(ranges)) {
    for (const pair of ranges) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const start = Number(pair[0]);
      const end = Number(pair[1]);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const clampedStart = Math.max(0, start);
      const clampedEnd = Math.max(clampedStart, end);
      if (clampedEnd > clampedStart) {
        normalized.push([clampedStart, clampedEnd]);
      }
    }
  }

  if (Array.isArray(newRange) && newRange.length >= 2) {
    const start = Number(newRange[0]);
    const end = Number(newRange[1]);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      const clampedStart = Math.max(0, start);
      const clampedEnd = Math.max(clampedStart, end);
      if (clampedEnd > clampedStart) {
        normalized.push([clampedStart, clampedEnd]);
      }
    }
  }

  if (normalized.length === 0) return [];

  normalized.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));

  const merged = [normalized[0]];
  for (let i = 1; i < normalized.length; i += 1) {
    const current = merged[merged.length - 1];
    const next = normalized[i];
    if (next[0] <= current[1] + maxGapSec) {
      current[1] = Math.max(current[1], next[1]);
    } else {
      merged.push(next);
    }
  }

  return merged;
}

export function normalizeCue(cue) {
  if (!cue || typeof cue !== 'object') return null;

  const text = typeof cue.text === 'string' ? cue.text.replace(/\s+/g, ' ').trim() : '';
  if (!text) return null;

  const rawStart = Number(cue.startSec);
  const rawEnd = Number(cue.endSec);
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) return null;

  const startSec = Math.max(0, rawStart);
  const endSec = Math.max(startSec, rawEnd);

  const words = Array.isArray(cue.words)
    ? cue.words
        .filter((w) => w && typeof w === 'object' && typeof (w.text ?? w.word) === 'string')
        .map((w) => ({
          ...w,
          text: String(w.text ?? w.word).trim()
        }))
        .filter((w) => w.text.length > 0)
    : [];

  return {
    id: cue.id ?? `cue-${Math.round(startSec * 1000)}-${Math.round(endSec * 1000)}`,
    text,
    confirmedText: typeof cue.confirmedText === 'string' && cue.confirmedText.trim()
      ? cue.confirmedText.trim()
      : text,
    liveText: '',
    isFinal: true,
    startSec,
    endSec,
    speakerId: Number.isInteger(cue.speakerId) ? cue.speakerId : 0,
    words,
    audioSec: Number.isFinite(Number(cue.audioSec)) ? Number(cue.audioSec) : Math.max(0, endSec - startSec),
    timestamp: Number.isFinite(Number(cue.timestamp)) ? Number(cue.timestamp) : Date.now()
  };
}

// Share of cue a's span that cue b overlaps.
export function coveredShare(a, b) {
  const overlap = Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec);
  return Math.max(0, overlap) / Math.max(0.001, a.endSec - a.startSec);
}

// ---- Joining two transcriptions of neighbouring audio that overlap by a few seconds. A jump cuts the
// audio mid-word; filling the gap later transcribes ~2 s past both edges, so the cut words are heard whole
// there. The word times then say where to change over. Same for podcast slices and video segments.
const EDGE_OVERLAP_MAX_SEC = 4.5; // up to here an overlap is an edge, not a re-transcription
const CONTAINED_SLACK_SEC = 0.25;
const MIN_JOIN_OVERLAP_SEC = 0.3; // less is timestamp jitter between consecutive cues
const SAME_WORD_SEC = 0.4; // how far apart two passes may place the same word

const normWord = (w) => w.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const midOf = (w) => (w.start + w.end) / 2;
const hasTimedWords = (cue) => cue.words?.length > 0 && cue.words.every((w) => Number.isFinite(w.start) && Number.isFinite(w.end));

// cue with only words[from, to); null if none are left. The text is cut out of the original one, so
// languages written without spaces keep their form.
function sliceCue(cue, from, to) {
  if (from <= 0 && to >= cue.words.length) return cue;
  const words = cue.words.slice(from, to);
  if (words.length === 0) return null;
  let pos = 0;
  let start = 0;
  let end = cue.text.length;
  let found = true;
  cue.words.forEach((w, i) => {
    const at = cue.text.indexOf(w.text, pos);
    if (at < 0) found = false;
    if (i === from) start = at;
    pos = at + w.text.length;
    if (i === to - 1) end = pos;
  });
  const text = found ? cue.text.slice(start, end) : words.map((w) => w.text).join(' ');
  return { ...cue, words, text, confirmedText: text, startSec: words[0].start, endSec: Math.max(words[0].start, words.at(-1).end) };
}

// `word` is a cut-off piece of a longer word the other cue heard whole.
const isPieceOf = (word, others) => others.some((o) => {
  const inside = Math.min(word.end, o.end) - Math.max(word.start, o.start);
  return o.end - o.start > word.end - word.start && inside >= 0.8 * Math.max(0.01, word.end - word.start);
});

// left starts and ends before right, overlapping: [left, right] without doubled or cut-off words (null =
// nothing left of it). Changes over at a word both heard, the one nearest the middle of the overlap (each
// side is least reliable at its own cut); without one, at the middle.
export function joinCues(left, right) {
  let keepLeft = left.words.length;
  let dropRight = 0;
  const overlap = left.endSec - right.startSec;
  if (overlap >= MIN_JOIN_OVERLAP_SEC) {
    const middle = (left.endSec + right.startSec) / 2;
    let best = Infinity;
    left.words.forEach((l, i) => {
      if (l.end < right.startSec - SAME_WORD_SEC || !normWord(l)) return;
      right.words.forEach((r, j) => {
        const off = Math.abs(midOf(l) - midOf(r));
        if (off > SAME_WORD_SEC || normWord(l) !== normWord(r)) return;
        const score = Math.abs(midOf(l) - middle) + off;
        if (score < best) {
          best = score;
          keepLeft = i + 1;
          dropRight = j + 1;
        }
      });
    });
    if (best === Infinity) {
      while (keepLeft > 0 && midOf(left.words[keepLeft - 1]) >= middle) keepLeft -= 1;
      while (dropRight < right.words.length && midOf(right.words[dropRight]) < middle) dropRight += 1;
    }
  }
  while (keepLeft > 0 && isPieceOf(left.words[keepLeft - 1], right.words.slice(dropRight))) keepLeft -= 1;
  while (dropRight < right.words.length && isPieceOf(right.words[dropRight], left.words.slice(0, keepLeft))) dropRight += 1;
  return [sliceCue(left, 0, keepLeft), sliceCue(right, dropRight, right.words.length)];
}

// Cues that overlap at an edge are joined word by word (joinCues). Otherwise:
// a cue mostly covered by the incoming one is replaced by it (a re-transcription of the
// same audio). An incoming cue mostly inside a kept one is dropped: its audio is already
// transcribed, and replacing a long cue with a short re-transcribed piece of it lost every
// word of the long cue outside that piece.
export function upsertCueIntoList(existingCues, incomingCue, maxCues = MAX_CUES_PER_TITLE) {
  let normalized = normalizeCue(incomingCue);
  const kept = Array.isArray(existingCues)
    ? existingCues.filter((item) => item && Number.isFinite(item.startSec) && Number.isFinite(item.endSec))
    : [];
  if (!normalized) {
    return { updated: false, cue: null, cues: kept };
  }

  const next = [];
  for (const item of kept) {
    const overlap = Math.min(item.endSec, normalized.endSec) - Math.max(item.startSec, normalized.startSec);
    const itemFirst = item.startSec < normalized.startSec - CONTAINED_SLACK_SEC && item.endSec < normalized.endSec - CONTAINED_SLACK_SEC;
    const itemLast = item.startSec > normalized.startSec + CONTAINED_SLACK_SEC && item.endSec > normalized.endSec + CONTAINED_SLACK_SEC;
    const replaces = coveredShare(item, normalized) > OVERLAP_RATIO_THRESHOLD;
    const inside = coveredShare(normalized, item) > OVERLAP_RATIO_THRESHOLD;
    if (
      overlap > 0 && (itemFirst || itemLast) &&
      (overlap <= EDGE_OVERLAP_MAX_SEC || (!replaces && !inside)) &&
      hasTimedWords(item) && hasTimedWords(normalized)
    ) {
      const joined = itemFirst ? joinCues(item, normalized) : joinCues(normalized, item).reverse();
      if (!joined[1]) return { updated: false, cue: null, cues: kept }; // it only repeated what is there
      normalized = joined[1];
      if (joined[0]) next.push(joined[0]);
      continue;
    }
    if (replaces) continue;
    if (inside) {
      return { updated: false, cue: null, cues: kept };
    }
    next.push(item);
  }

  next.push(normalized);
  next.sort((a, b) => (a.startSec - b.startSec) || (a.endSec - b.endSec));

  if (next.length > maxCues) {
    next.splice(0, next.length - maxCues);
  }

  return { updated: true, cue: normalized, cues: next };
}

function openCacheDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'cacheKey' });
      }
      if (!db.objectStoreNames.contains(DRM_STORE_NAME)) {
        db.createObjectStore(DRM_STORE_NAME, { keyPath: 'cacheKey' });
      }
      if (!db.objectStoreNames.contains(DRM_KEY_STORE_NAME)) {
        db.createObjectStore(DRM_KEY_STORE_NAME, { keyPath: 'id' });
      }
    };

    request.onsuccess = () => {
      resolve(request.result);
    };

    request.onerror = () => {
      reject(request.error || new Error('Failed to open subtitle cache database.'));
    };
  });
}

function readRecordByKey(db, cacheKey) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(cacheKey);

    req.onsuccess = () => {
      resolve(req.result || null);
    };

    req.onerror = () => {
      reject(req.error || new Error('Failed to read subtitle cache record.'));
    };

    tx.onabort = () => {
      reject(tx.error || new Error('Subtitle cache read transaction aborted.'));
    };
  });
}

function mutateRecordByKey(db, cacheKey, mutator) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const getReq = store.get(cacheKey);
    let finalRecord = null;

    getReq.onsuccess = () => {
      try {
        const result = mutator(getReq.result || null);
        finalRecord = result.record;
        if (result.dirty) {
          store.put(finalRecord);
        }
      } catch (err) {
        tx.abort();
        reject(err);
      }
    };

    getReq.onerror = () => {
      reject(getReq.error || new Error('Failed to read subtitle cache record for update.'));
    };

    tx.oncomplete = () => {
      resolve(finalRecord);
    };

    tx.onerror = () => {
      reject(tx.error || new Error('Failed to commit subtitle cache update.'));
    };

    tx.onabort = () => {
      reject(tx.error || new Error('Subtitle cache write transaction aborted.'));
    };
  });
}

function deleteRecordByKey(db, cacheKey) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.delete(cacheKey);

    tx.oncomplete = () => {
      resolve();
    };

    tx.onerror = () => {
      reject(tx.error || new Error('Failed to delete subtitle cache record.'));
    };

    tx.onabort = () => {
      reject(tx.error || new Error('Subtitle cache delete transaction aborted.'));
    };
  });
}

export async function getTitleCache(mediaKey, language, options = {}) {
  if (!mediaKey) {
    return createEmptyRecord('', language);
  }
  const normLang = normalizeLanguage(language);
  const cacheKey = makeCacheKey(mediaKey, normLang);
  if (isSessionOnlyCache(mediaKey, options)) {
    return await readSessionRecord(cacheKey, mediaKey, normLang);
  }
  if (isEncryptedDrmCache(mediaKey, options)) {
    return await readDrmRecord(cacheKey, mediaKey, normLang);
  }
  const db = await openCacheDb();
  try {
    const record = await readRecordByKey(db, cacheKey);
    if (!record) {
      return createEmptyRecord(mediaKey, normLang);
    }
    return {
      cacheKey,
      mediaKey: record.mediaKey || mediaKey,
      language: normalizeLanguage(record.language || normLang),
      title: typeof record.title === 'string' ? record.title : '',
      updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
      cues: Array.isArray(record.cues) ? record.cues : [],
      coveredRanges: Array.isArray(record.coveredRanges) ? record.coveredRanges : []
    };
  } finally {
    db.close();
  }
}

export async function upsertCue(mediaKey, language, title, cue, options = {}) {
  if (!mediaKey) {
    return createEmptyRecord('', language);
  }
  const normLang = normalizeLanguage(language);
  const cacheKey = makeCacheKey(mediaKey, normLang);
  const normalizedCue = normalizeCue(cue);

  const mutator = (existing) => {
    const base = existing || createEmptyRecord(mediaKey, normLang);
    if (!normalizedCue) {
      return { dirty: false, record: base };
    }

    const { cues } = upsertCueIntoList(base.cues, normalizedCue, MAX_CUES_PER_TITLE);
    const cueRange = [
      Math.max(0, normalizedCue.startSec - CUE_PAD_START_SEC),
      normalizedCue.endSec + CUE_PAD_END_SEC
    ];
    const coveredRanges = mergeIntervals(base.coveredRanges, cueRange, COVERED_GAP_SEC);

    const record = {
      cacheKey,
      mediaKey,
      language: normLang,
      title: (typeof title === 'string' && title.trim()) ? title.trim() : (base.title || ''),
      updatedAt: Date.now(),
      cues,
      coveredRanges
    };

    return { dirty: true, record };
  };

  if (isSessionOnlyCache(mediaKey, options)) {
    return await mutateSessionRecord(cacheKey, mutator);
  }
  if (isEncryptedDrmCache(mediaKey, options)) {
    return await mutateDrmRecord(cacheKey, mutator);
  }

  const db = await openCacheDb();
  try {
    return await mutateRecordByKey(db, cacheKey, mutator);
  } finally {
    db.close();
  }
}

export async function markCoveredSpan(mediaKey, language, title, startSec, endSec, options = {}) {
  if (!mediaKey) {
    return createEmptyRecord('', language);
  }
  const normLang = normalizeLanguage(language);
  const cacheKey = makeCacheKey(mediaKey, normLang);
  const rawStart = Number(startSec);
  const rawEnd = Number(endSec);
  const isValidSpan = Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawEnd > rawStart;

  const mutator = (existing) => {
    const base = existing || createEmptyRecord(mediaKey, normLang);
    if (!isValidSpan) {
      return { dirty: false, record: base };
    }

    const clampedStart = Math.max(0, rawStart);
    const clampedEnd = Math.max(clampedStart, rawEnd);
    const coveredRanges = mergeIntervals(base.coveredRanges, [clampedStart, clampedEnd], COVERED_GAP_SEC);

    const record = {
      cacheKey,
      mediaKey,
      language: normLang,
      title: (typeof title === 'string' && title.trim()) ? title.trim() : (base.title || ''),
      updatedAt: Date.now(),
      cues: Array.isArray(base.cues) ? base.cues : [],
      coveredRanges
    };

    return { dirty: true, record };
  };

  if (isSessionOnlyCache(mediaKey, options)) {
    return await mutateSessionRecord(cacheKey, mutator);
  }
  if (isEncryptedDrmCache(mediaKey, options)) {
    return await mutateDrmRecord(cacheKey, mutator);
  }

  const db = await openCacheDb();
  try {
    return await mutateRecordByKey(db, cacheKey, mutator);
  } finally {
    db.close();
  }
}

const SRT_TIMESTAMP_RE =
  /^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})(?:\s.*)?$/;
const SRT_STYLE_TAG_RE = /<\/?(?:i|b|u|s|font(?:\s[^>]*)?)>/gi;

function parseSrtTimeParts(hours, minutes, seconds, millis) {
  const h = parseInt(hours, 10);
  const m = parseInt(minutes, 10);
  const s = parseInt(seconds, 10);
  const ms = parseInt(String(millis).padEnd(3, '0').slice(0, 3), 10);
  if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s) || !Number.isFinite(ms)) {
    return NaN;
  }
  return Math.max(0, h * 3600 + m * 60 + s + ms / 1000);
}

export function parseSrtToCues(srtText) {
  if (typeof srtText !== 'string' || !srtText.trim()) {
    return [];
  }

  const normalizedText = srtText
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();

  if (!normalizedText) return [];

  const blocks = normalizedText.split(/\n[ \t]*\n+/);
  const cues = [];

  for (let b = 0; b < blocks.length; b += 1) {
    const rawLines = blocks[b]
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (rawLines.length < 2) continue;

    let timeLineIdx = -1;
    let timeMatch = null;
    for (let i = 0; i < rawLines.length; i += 1) {
      const m = rawLines[i].match(SRT_TIMESTAMP_RE);
      if (m) {
        timeLineIdx = i;
        timeMatch = m;
        break;
      }
    }

    if (timeLineIdx < 0 || !timeMatch) continue;

    const startSec = parseSrtTimeParts(timeMatch[1], timeMatch[2], timeMatch[3], timeMatch[4]);
    const rawEndSec = parseSrtTimeParts(timeMatch[5], timeMatch[6], timeMatch[7], timeMatch[8]);
    if (!Number.isFinite(startSec) || !Number.isFinite(rawEndSec)) continue;
    const endSec = Math.max(startSec, rawEndSec);

    const textLines = rawLines
      .slice(timeLineIdx + 1)
      .map((line) => line.replace(SRT_STYLE_TAG_RE, '').replace(/\s+/g, ' ').trim())
      .filter((line) => line.length > 0);

    if (textLines.length === 0) continue;

    const dashLineCount = textLines.filter((line) => /^-\s+\S/.test(line)).length;
    let text = '';
    let words = [];

    if (dashLineCount >= 2) {
      const turns = [];
      for (const line of textLines) {
        if (/^-\s+/.test(line)) {
          const stripped = line.replace(/^-\s+/, '').trim();
          if (stripped) {
            turns.push(stripped);
          }
        } else if (turns.length > 0) {
          turns[turns.length - 1] = `${turns[turns.length - 1]} ${line}`.trim();
        } else {
          turns.push(line);
        }
      }

      const tokenEntries = [];
      for (let turnIdx = 0; turnIdx < turns.length; turnIdx += 1) {
        const tokens = turns[turnIdx].split(/\s+/).filter(Boolean);
        for (const tok of tokens) {
          tokenEntries.push({ text: tok, speakerId: turnIdx });
        }
      }

      const duration = Math.max(0, endSec - startSec);
      const count = tokenEntries.length;
      const step = count > 0 ? duration / count : 0;

      words = tokenEntries.map((entry, idx) => ({
        text: entry.text,
        start: startSec + idx * step,
        end: startSec + (idx + 1) * step,
        speakerId: entry.speakerId
      }));

      text = turns.map((turn) => `- ${turn}`).join(' ');
    } else {
      text = textLines.join(' ').replace(/\s+/g, ' ').trim();
    }

    if (!text) continue;

    cues.push({
      id: `srt-${cues.length + 1}-${Math.round(startSec * 1000)}`,
      startSec,
      endSec,
      text,
      speakerId: 0,
      words
    });
  }

  cues.sort((a, b) => (a.startSec - b.startSec) || (a.endSec - b.endSec));
  return cues;
}

export function computeCoveredRangesFromCues(cues, maxGapSec = IMPORT_COVERED_GAP_SEC) {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  const spans = [];
  for (const cue of cues) {
    if (!cue || !Number.isFinite(cue.startSec) || !Number.isFinite(cue.endSec)) continue;
    spans.push([
      Math.max(0, cue.startSec - CUE_PAD_START_SEC),
      Math.max(cue.startSec, cue.endSec) + CUE_PAD_END_SEC
    ]);
  }
  return mergeIntervals(spans, null, maxGapSec);
}

export async function replaceTitleCache(mediaKey, language, title, cues, options = {}) {
  if (!mediaKey) {
    return createEmptyRecord('', language);
  }
  const normLang = normalizeLanguage(language);
  const cacheKey = makeCacheKey(mediaKey, normLang);

  const normalizedCues = [];
  if (Array.isArray(cues)) {
    for (const cue of cues) {
      const normalized = normalizeCue(cue);
      if (normalized) {
        normalizedCues.push(normalized);
      }
    }
  }
  normalizedCues.sort((a, b) => (a.startSec - b.startSec) || (a.endSec - b.endSec));
  if (normalizedCues.length > MAX_CUES_PER_TITLE) {
    normalizedCues.splice(MAX_CUES_PER_TITLE);
  }

  const coveredRanges = computeCoveredRangesFromCues(normalizedCues, IMPORT_COVERED_GAP_SEC);
  const mutator = (existing) => {
    const record = {
      cacheKey,
      mediaKey,
      language: normLang,
      title: (typeof title === 'string' && title.trim()) ? title.trim() : (existing?.title || ''),
      updatedAt: Date.now(),
      cues: normalizedCues,
      coveredRanges
    };
    return { dirty: true, record };
  };

  if (isSessionOnlyCache(mediaKey, options)) {
    return await mutateSessionRecord(cacheKey, mutator);
  }
  if (isEncryptedDrmCache(mediaKey, options)) {
    return await mutateDrmRecord(cacheKey, mutator);
  }

  const db = await openCacheDb();
  try {
    return await mutateRecordByKey(db, cacheKey, mutator);
  } finally {
    db.close();
  }
}

// Deletes every cached language of one title (mediaKey null: of every title), from IndexedDB
// (both regular and encrypted DRM stores) and from the ad session store. A title cached under
// several languages (Auto: "auto" until the language is detected, then e.g. "de") is cleared whole.
export async function clearCaches(mediaKey = null) {
  const prefix = mediaKey === null ? null : `${mediaKey}::`;
  await runSessionCacheOp(async () => {
    const map = await readSessionCacheMap();
    const keys = Object.keys(map).filter((k) => prefix === null || k.startsWith(prefix));
    for (const k of keys) delete map[k];
    if (keys.length > 0) await writeSessionCacheMap(map);
  });
  await runDrmCacheOp(async () => {
    if (typeof indexedDB === 'undefined') return;
    const db = await openCacheDb();
    try {
      const storeNames = [STORE_NAME];
      const hasDrmStore = db.objectStoreNames.contains(DRM_STORE_NAME);
      if (hasDrmStore) storeNames.push(DRM_STORE_NAME);
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, 'readwrite');
        for (const name of storeNames) {
          const store = tx.objectStore(name);
          if (prefix === null) store.clear();
          else store.delete(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to clear subtitle cache.'));
        tx.onabort = () => reject(tx.error || new Error('Subtitle cache clear aborted.'));
      });
      if (hasDrmStore && (prefix === null || (await countDrmEnvelopes(db)) === 0)) {
        await deleteDrmKeyFromDb(db);
        drmCryptoKey = null;
      }
    } finally {
      db.close();
    }
  });
}

// With more than one speaker, consecutive cues of a speaker become one paragraph
// starting "**Speaker N:**" (N in order of first appearance).
export function buildTranscriptMarkdown(title, items, speakerLabel = (n) => `Speaker ${n}`) {
  if (!Array.isArray(items) || items.length === 0) return '';
  const ordered = items
    .map((item, idx) => ({
      idx,
      text: typeof item === 'string' ? item.trim() : String(item?.text || '').trim(),
      speakerId: Number.isInteger(item?.speakerId) ? item.speakerId : 0,
      startSec: Number.isFinite(item?.startSec)
        ? item.startSec
        : (Number.isFinite(item?.startTime) ? item.startTime : null)
    }))
    .filter((entry) => entry.text.length > 0);

  if (ordered.length === 0) return '';

  if (ordered.every((entry) => entry.startSec !== null)) {
    ordered.sort((a, b) => (a.startSec - b.startSec) || (a.idx - b.idx));
  }

  const heading = String(title || '').replace(/\s+/g, ' ').trim();
  const speakers = [...new Set(ordered.map((entry) => entry.speakerId))];
  let body;
  if (speakers.length > 1) {
    const turns = [];
    for (const entry of ordered) {
      const last = turns.at(-1);
      if (last?.speakerId === entry.speakerId) last.texts.push(entry.text);
      else turns.push({ speakerId: entry.speakerId, texts: [entry.text] });
    }
    body = turns
      .map((t) => `**${speakerLabel(speakers.indexOf(t.speakerId) + 1)}:** ${t.texts.join(' ')}`)
      .join('\n\n');
  } else {
    body = ordered.map((entry) => entry.text).join('\n\n');
  }
  return heading ? `# ${heading}\n\n${body}\n` : `${body}\n`;
}

export function buildTranscriptFilename(title, date = new Date()) {
  const safe = String(title || '')
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  if (safe) return `${safe}.md`;
  const stamp = (date instanceof Date ? date : new Date()).toISOString().replace(/[:.]/g, '-');
  return `subdat-transcript-${stamp}.md`;
}
