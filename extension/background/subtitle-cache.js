/**
 * SubDat IndexedDB Per-Title Per-Language Subtitle Cache.
 * Stores finalized timestamped subtitle cues and merged covered playback ranges
 * keyed by `${mediaKey}::${language}` so rewatching or seeking replays instantly.
 */

export const DB_NAME = 'subdat-cache-v1';
export const DB_VERSION = 1;
export const STORE_NAME = 'titles';
export const SESSION_CACHE_STORAGE_KEY = 'subdatSessionCaches';
export const MAX_SESSION_CACHE_TITLES = 6;
export const DRM_GRACE_TTL_MS = 5 * 60 * 1000;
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
export function isSessionOnlyCache(mediaKey, options = {}) {
  return Boolean(options?.ephemeral) || isDrmMediaKey(mediaKey) || String(mediaKey).endsWith('#ad');
}

let sessionCacheTail = Promise.resolve();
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

async function getOrCreateDrmKey() {
  if (drmCryptoKey) return drmCryptoKey;
  drmCryptoKey = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  return drmCryptoKey;
}

async function encryptRecord(record) {
  const key = await getOrCreateDrmKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(record));
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintext
  );
  return {
    v: 1,
    alg: 'AES-GCM',
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
    updatedAt: record.updatedAt || Date.now(),
    expiresAt: record.expiresAt ?? null
  };
}

async function decryptRecord(envelope) {
  if (
    !drmCryptoKey ||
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
      drmCryptoKey,
      ct
    );
    const parsed = JSON.parse(new TextDecoder().decode(plainBuf));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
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
    if (!Object.prototype.hasOwnProperty.call(map, cacheKey)) {
      return createEmptyRecord(mediaKey, normLang);
    }
    const envelope = map[cacheKey];
    const record = await decryptRecord(envelope);
    if (!record) {
      delete map[cacheKey];
      await writeSessionCacheMap(map);
      if (Object.keys(map).length === 0) {
        drmCryptoKey = null;
      }
      return createEmptyRecord(mediaKey, normLang);
    }
    if (envelope.expiresAt != null) {
      map[cacheKey] = { ...envelope, expiresAt: null };
      await writeSessionCacheMap(map);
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
    const hasEnvelope = Object.prototype.hasOwnProperty.call(map, cacheKey);
    const envelope = hasEnvelope ? map[cacheKey] : null;
    let existing = null;
    let staleDeleted = false;

    if (hasEnvelope) {
      existing = await decryptRecord(envelope);
      if (!existing) {
        delete map[cacheKey];
        staleDeleted = true;
      }
    }

    const result = mutator(existing);
    if (result.dirty) {
      const { expiresAt: _clearedExpiry, ...cleanRecord } = result.record;
      map[cacheKey] = await encryptRecord(cleanRecord);
      await writeSessionCacheMap(map);
    } else if (existing && envelope && envelope.expiresAt != null) {
      map[cacheKey] = { ...envelope, expiresAt: null };
      await writeSessionCacheMap(map);
    } else if (staleDeleted) {
      await writeSessionCacheMap(map);
      if (Object.keys(map).length === 0) {
        drmCryptoKey = null;
      }
    }
    return result.record;
  });
}

function deleteSessionRecord(cacheKey) {
  return runSessionCacheOp(async () => {
    const map = await readSessionCacheMap();
    if (Object.prototype.hasOwnProperty.call(map, cacheKey)) {
      delete map[cacheKey];
      await writeSessionCacheMap(map);
    }
    if (Object.keys(map).length === 0) {
      drmCryptoKey = null;
    }
  });
}

export async function scheduleSessionGraceExpiry(mediaKey, language, graceMs = DRM_GRACE_TTL_MS) {
  if (!mediaKey) {
    return { scheduled: false, expiresAt: null };
  }
  const cacheKey = makeCacheKey(mediaKey, language);
  return await runSessionCacheOp(async () => {
    const map = await readSessionCacheMap();
    if (!Object.prototype.hasOwnProperty.call(map, cacheKey)) {
      return { scheduled: false, expiresAt: null };
    }
    const envelope = map[cacheKey];
    const now = Date.now();
    if (
      !drmCryptoKey ||
      !envelope ||
      typeof envelope !== 'object' ||
      envelope.alg !== 'AES-GCM' ||
      (envelope.expiresAt != null && envelope.expiresAt <= now)
    ) {
      delete map[cacheKey];
      await writeSessionCacheMap(map);
      if (Object.keys(map).length === 0) {
        drmCryptoKey = null;
      }
      return { scheduled: false, expiresAt: null };
    }
    const ttl = Math.max(1000, Number(graceMs) || DRM_GRACE_TTL_MS);
    const expiresAt = now + ttl;
    map[cacheKey] = { ...envelope, expiresAt };
    await writeSessionCacheMap(map);
    return { scheduled: true, expiresAt };
  });
}

export async function cancelSessionGraceExpiry(mediaKey, language) {
  if (!mediaKey) {
    return { recovered: false };
  }
  const cacheKey = makeCacheKey(mediaKey, language);
  return await runSessionCacheOp(async () => {
    const map = await readSessionCacheMap();
    if (!Object.prototype.hasOwnProperty.call(map, cacheKey)) {
      return { recovered: false };
    }
    const envelope = map[cacheKey];
    const now = Date.now();
    const isInvalidOrExpired =
      !drmCryptoKey ||
      !envelope ||
      typeof envelope !== 'object' ||
      envelope.alg !== 'AES-GCM' ||
      (envelope.expiresAt != null && envelope.expiresAt <= now);

    if (isInvalidOrExpired) {
      delete map[cacheKey];
      await writeSessionCacheMap(map);
      if (Object.keys(map).length === 0) {
        drmCryptoKey = null;
      }
      return { recovered: false };
    }

    map[cacheKey] = { ...envelope, expiresAt: null };
    await writeSessionCacheMap(map);
    return { recovered: true };
  });
}

export async function purgeExpiredSessionCaches(now = Date.now()) {
  const cutoff = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return await runSessionCacheOp(async () => {
    const map = await readSessionCacheMap();
    let removed = 0;
    for (const key of Object.keys(map)) {
      const entry = map[key];
      const shouldPurge =
        !drmCryptoKey ||
        !entry ||
        typeof entry !== 'object' ||
        entry.alg !== 'AES-GCM' ||
        (entry.expiresAt != null && entry.expiresAt <= cutoff);
      if (shouldPurge) {
        delete map[key];
        removed += 1;
      }
    }
    const remaining = Object.keys(map).length;
    if (removed > 0) {
      await writeSessionCacheMap(map);
    }
    if (remaining === 0) {
      drmCryptoKey = null;
    }
    return { removed, remaining };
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

// A cue mostly covered by the incoming one is replaced by it (a re-transcription of the
// same audio). An incoming cue mostly inside a kept one is dropped: its audio is already
// transcribed, and replacing a long cue with a short re-transcribed piece of it lost every
// word of the long cue outside that piece.
export function upsertCueIntoList(existingCues, incomingCue, maxCues = MAX_CUES_PER_TITLE) {
  const normalized = normalizeCue(incomingCue);
  const kept = Array.isArray(existingCues)
    ? existingCues.filter((item) => item && Number.isFinite(item.startSec) && Number.isFinite(item.endSec))
    : [];
  if (!normalized) {
    return { updated: false, cue: null, cues: kept };
  }

  const next = [];
  for (const item of kept) {
    if (coveredShare(item, normalized) > OVERLAP_RATIO_THRESHOLD) continue;
    if (coveredShare(normalized, item) > OVERLAP_RATIO_THRESHOLD) {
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

  const db = await openCacheDb();
  try {
    return await mutateRecordByKey(db, cacheKey, mutator);
  } finally {
    db.close();
  }
}

// Deletes every cached language of one title (mediaKey null: of every title), from IndexedDB
// and from the DRM session store. A title cached under several languages (Auto: "auto" until
// the language is detected, then e.g. "de") is cleared whole.
export async function clearCaches(mediaKey = null) {
  const prefix = mediaKey === null ? null : `${mediaKey}::`;
  await runSessionCacheOp(async () => {
    const map = await readSessionCacheMap();
    const keys = Object.keys(map).filter((k) => prefix === null || k.startsWith(prefix));
    for (const k of keys) delete map[k];
    if (keys.length > 0) await writeSessionCacheMap(map);
    if (Object.keys(map).length === 0) drmCryptoKey = null;
  });
  if (typeof indexedDB === 'undefined') return;
  const db = await openCacheDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      if (prefix === null) store.clear();
      else store.delete(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to clear subtitle cache.'));
      tx.onabort = () => reject(tx.error || new Error('Subtitle cache clear aborted.'));
    });
  } finally {
    db.close();
  }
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
