/**
 * RTSubs IndexedDB Per-Title Per-Language Subtitle Cache.
 * Stores finalized timestamped subtitle cues and merged covered playback ranges
 * keyed by `${mediaKey}::${language}` so rewatching or seeking replays instantly.
 */

export const DB_NAME = 'rtsubs-cache-v1';
export const DB_VERSION = 1;
export const STORE_NAME = 'titles';
export const MAX_CUES_PER_TITLE = 5000;
export const COVERED_GAP_SEC = 1.2;
export const IMPORT_COVERED_GAP_SEC = 15;
export const CUE_PAD_START_SEC = 0.15;
export const CUE_PAD_END_SEC = 0.35;
export const OVERLAP_RATIO_THRESHOLD = 0.5;
export const START_DIFF_THRESHOLD_SEC = 0.45;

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

export function cuesOverlapHeavily(existing, incoming) {
  if (Math.abs(existing.startSec - incoming.startSec) < START_DIFF_THRESHOLD_SEC) {
    return true;
  }
  const overlap = Math.min(existing.endSec, incoming.endSec) - Math.max(existing.startSec, incoming.startSec);
  if (overlap <= 0) return false;

  const existingLen = Math.max(0.001, existing.endSec - existing.startSec);
  const incomingLen = Math.max(0.001, incoming.endSec - incoming.startSec);
  const minLen = Math.min(existingLen, incomingLen);
  return (overlap / minLen) > OVERLAP_RATIO_THRESHOLD;
}

export function upsertCueIntoList(existingCues, incomingCue, maxCues = MAX_CUES_PER_TITLE) {
  const normalized = normalizeCue(incomingCue);
  if (!normalized) {
    return { updated: false, cue: null, cues: Array.isArray(existingCues) ? [...existingCues] : [] };
  }

  const next = [];
  if (Array.isArray(existingCues)) {
    for (const item of existingCues) {
      if (!item || !Number.isFinite(item.startSec) || !Number.isFinite(item.endSec)) continue;
      if (cuesOverlapHeavily(item, normalized)) continue;
      next.push(item);
    }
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

export async function getTitleCache(mediaKey, language) {
  if (!mediaKey) {
    return createEmptyRecord('', language);
  }
  const cacheKey = makeCacheKey(mediaKey, language);
  const db = await openCacheDb();
  try {
    const record = await readRecordByKey(db, cacheKey);
    if (!record) {
      return createEmptyRecord(mediaKey, language);
    }
    return {
      cacheKey,
      mediaKey: record.mediaKey || mediaKey,
      language: normalizeLanguage(record.language || language),
      title: typeof record.title === 'string' ? record.title : '',
      updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
      cues: Array.isArray(record.cues) ? record.cues : [],
      coveredRanges: Array.isArray(record.coveredRanges) ? record.coveredRanges : []
    };
  } finally {
    db.close();
  }
}

export async function upsertCue(mediaKey, language, title, cue) {
  if (!mediaKey) {
    return createEmptyRecord('', language);
  }
  const normLang = normalizeLanguage(language);
  const cacheKey = makeCacheKey(mediaKey, normLang);
  const normalizedCue = normalizeCue(cue);

  const db = await openCacheDb();
  try {
    return await mutateRecordByKey(db, cacheKey, (existing) => {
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
    });
  } finally {
    db.close();
  }
}

export async function markCoveredSpan(mediaKey, language, title, startSec, endSec) {
  if (!mediaKey) {
    return createEmptyRecord('', language);
  }
  const normLang = normalizeLanguage(language);
  const cacheKey = makeCacheKey(mediaKey, normLang);
  const rawStart = Number(startSec);
  const rawEnd = Number(endSec);
  const isValidSpan = Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawEnd > rawStart;

  const db = await openCacheDb();
  try {
    return await mutateRecordByKey(db, cacheKey, (existing) => {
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
    });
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

export async function replaceTitleCache(mediaKey, language, title, cues) {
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

  const db = await openCacheDb();
  try {
    return await mutateRecordByKey(db, cacheKey, (existing) => {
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
    });
  } finally {
    db.close();
  }
}

export async function clearTitleCache(mediaKey, language) {
  if (!mediaKey) return;
  const cacheKey = makeCacheKey(mediaKey, language);
  const db = await openCacheDb();
  try {
    await deleteRecordByKey(db, cacheKey);
  } finally {
    db.close();
  }
}
