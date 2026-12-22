// Self-check for extension/background/subtitle-cache.js: a re-transcribed piece of audio must
// not wipe out a longer cue that already covers it; clearing a film clears all its languages.
// Run: node scripts/test_subtitle_cache.mjs
import assert from 'node:assert/strict';
import {
  DRM_CACHE_TTL_MS,
  DRM_GRACE_TTL_MS,
  MAX_DRM_CACHE_TITLES,
  DRM_STORE_NAME,
  DRM_KEY_STORE_NAME,
  STORE_NAME,
  upsertCueIntoList,
  upsertCue,
  getTitleCache,
  purgeExpiredSessionCaches,
  scheduleSessionGraceExpiry,
  clearCaches,
  isSessionOnlyCache,
  isEncryptedDrmCache,
  buildTranscriptMarkdown,
  buildTranscriptFilename
} from '../extension/background/subtitle-cache.js';

const cue = (startSec, endSec, text) => ({ startSec, endSec, text });
const texts = (r) => r.cues.map((c) => c.text);

// A 20 s studio chunk, then the player re-appends a 2 s segment inside it.
const long = upsertCueIntoList([], cue(90, 110, 'twenty seconds of words'));
let r = upsertCueIntoList(long.cues, cue(104, 106, 'piece'));
assert.deepEqual(texts(r), ['twenty seconds of words'], 'short re-transcription inside a long cue is dropped');
assert.equal(r.updated, false);
r = upsertCueIntoList(long.cues, cue(90.2, 91, 'start'));
assert.deepEqual(texts(r), ['twenty seconds of words'], 'nor does a piece starting with it replace it');

// A re-transcription of (most of) the same span replaces the old cue.
r = upsertCueIntoList(long.cues, cue(89.8, 109.5, 'better words'));
assert.deepEqual(texts(r), ['better words']);
r = upsertCueIntoList([cue(104, 106, 'piece')], cue(90, 110, 'whole'));
assert.deepEqual(texts(r), ['whole'], 'a cue covering a short one replaces it');

// Neighbours that only touch both stay, in time order.
r = upsertCueIntoList(long.cues, cue(109.8, 115, 'next'));
assert.deepEqual(texts(r), ['twenty seconds of words', 'next']);
r = upsertCueIntoList(r.cues, cue(80, 90.1, 'before'));
assert.deepEqual(texts(r), ['before', 'twenty seconds of words', 'next']);

// A gap filled after a jump, transcribed ~2 s past both edges: cut words come out whole, once.
{
  // 'text@start-end ...' -> cue with word times
  const timed = (spec, glue = ' ') => {
    const words = spec.split(' ').map((w) => {
      const [, text, start, end] = /^(.+)@([\d.]+)-([\d.]+)$/.exec(w);
      return { text, start: Number(start), end: Number(end), speakerId: 0 };
    });
    return { startSec: words[0].start, endSec: words.at(-1).end, text: words.map((w) => w.text).join(glue), words };
  };
  const join = (...cues) => cues.reduce((list, c) => upsertCueIntoList(list, c).cues, []);
  const said = (list) => list.map((c) => c.text).join(' | ');
  const first = timed('we@57-57.3 talked@57.4-57.9 about@58-58.4 the@58.5-58.7 whole@58.8-59.2 epi@59.6-60'); // cut in "episode"
  const island = timed('sis@100-100.3 is@100.5-100.7 not@100.8-101.1 over@101.2-101.6 yet@101.7-102 folks@102.2-102.8'); // starts in "crisis"
  const fill = timed('bout@58.1-58.4 the@58.5-58.7 whole@58.8-59.2 episode@59.6-60.3 and@61-61.2 the@99-99.2 crisis@99.4-100.3 is@100.5-100.7 not@100.8-101.1 over@101.3-101.7 ye@101.8-102');
  const want = 'we talked about the whole | episode and the crisis is not | over yet folks';
  for (const order of [[first, island, fill], [island, first, fill], [fill, first, island], [first, fill, island]]) {
    const got = said(join(...order)).replaceAll(' | ', ' ');
    assert.equal(got, want.replaceAll(' | ', ' '));
  }
  assert.ok(join(first, island, fill).every((c) => c.words.map((w) => w.text).join(' ') === c.text && c.startSec === c.words[0].start));

  // Both passes heard different words around the edge: change over in the middle, no gap, no double.
  assert.equal(said(join(timed('o@7-7.4 a@10-10.4 b@10.5-10.9 x@11-11.4 y@11.5-11.9'), timed('p@10.1-10.4 q@10.5-10.9 c@11-11.4 d@11.5-11.9 e@12-12.4'))), 'o a b | c d e');
  // Real repeats are kept: said twice in one pass, or across two cues that only touch.
  assert.equal(said(join(timed('oh@9-9.3 no@10-10.2 no@10.3-10.5 wait@10.7-11'), timed('no@10-10.2 no@10.3-10.5 wait@10.7-11 stop@11.2-11.6'))), 'oh no no | wait stop');
  assert.equal(said(join(timed('you@8-8.3 say@8.4-8.7 no@8.8-9.1'), timed('No@9.1-9.3 maybe@9.4-9.9'))), 'you say no | No maybe');
  // No spaces between words (Chinese, Japanese): the text keeps its form.
  assert.equal(said(join(timed('今日@1-1.4 は@1.5-1.7 天@2-2.2', ''), timed('は@1.5-1.7 天気@2-2.5 が@2.6-2.8', ''))), '今日は | 天気が');
  // A fill that repeats what is there adds nothing.
  assert.equal(said(join(timed('one@1-1.5 two@2-2.5 three@3-3.5'), timed('two@2-2.5 three@3-3.9'))).replaceAll(' | ', ' '), 'one two three');
}

// clearCaches: a film is cleared in every language (Auto caches it as "auto" until the language
// is detected, then e.g. "de"), other films stay; null clears everything. Both stores.
{
  const keys = ['film:a::auto', 'film:a::de', 'film:ab::de', 'film:b::en'];
  let session = Object.fromEntries(keys.map((k) => [k, { updatedAt: 1 }]));
  globalThis.chrome = {
    storage: { session: {
      get: async () => ({ subdatSessionCaches: session }),
      set: async (o) => { session = o.subdatSessionCaches; }
    } }
  };
  // Minimal IndexedDB: one store keyed by cacheKey; delete(range) / clear(), then oncomplete.
  const idb = new Set(keys);
  globalThis.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
  globalThis.indexedDB = {
    open() {
      const req = {};
      const db = {
        objectStoreNames: { contains: (name) => name === STORE_NAME },
        close() {},
        transaction() {
          const tx = {
            objectStore: () => ({
              delete: (r) => { for (const k of [...idb]) if (k >= r.lower && k <= r.upper) idb.delete(k); },
              clear: () => idb.clear()
            })
          };
          setTimeout(() => tx.oncomplete?.(), 0);
          return tx;
        }
      };
      setTimeout(() => { req.result = db; req.onsuccess?.(); }, 0);
      return req;
    }
  };
  await clearCaches('film:a');
  assert.deepEqual(Object.keys(session).sort(), ['film:ab::de', 'film:b::en'], 'session store');
  assert.deepEqual([...idb].sort(), ['film:ab::de', 'film:b::en'], 'IndexedDB');
  await clearCaches();
  assert.deepEqual([Object.keys(session).length, idb.size], [0, 0], 'clear all');
}

// An ad played under the video's URL (overlay.js deriveMediaKey) never reaches IndexedDB.
assert.equal(isSessionOnlyCache('youtube:abc#ad'), true, 'ad key is session-only');
assert.equal(isSessionOnlyCache('youtube:abc'), false, 'video key is persisted');
assert.equal(isEncryptedDrmCache('youtube:abc#ad'), false, 'ad key is not in DRM store');
assert.equal(isEncryptedDrmCache('netflix:81234567'), true, 'Netflix key uses encrypted DRM store');
assert.equal(isEncryptedDrmCache('web:example.com/v1', { ephemeral: true }), true, 'EME-flagged key uses encrypted DRM store');
assert.equal(isEncryptedDrmCache('youtube:abc'), false, 'regular video uses plain store');
assert.equal(DRM_CACHE_TTL_MS, 10 * 24 * 60 * 60 * 1000, 'DRM TTL is 10 days');
assert.equal(DRM_GRACE_TTL_MS, DRM_CACHE_TTL_MS, 'DRM grace alias matches 10-day TTL');

// Encrypted DRM persistence in IndexedDB: AES-GCM ciphertext, non-extractable key, 10-day TTL, manual clear.
{
  const stores = {
    [STORE_NAME]: new Map(),
    [DRM_STORE_NAME]: new Map(),
    [DRM_KEY_STORE_NAME]: new Map()
  };
  const makeReq = (val) => {
    const req = {};
    setTimeout(() => { req.result = val; req.onsuccess?.(); }, 0);
    return req;
  };
  globalThis.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
  globalThis.indexedDB = {
    open() {
      const req = {};
      const db = {
        objectStoreNames: { contains: (name) => Object.prototype.hasOwnProperty.call(stores, name) },
        close() {},
        transaction(_names) {
          const tx = {
            objectStore: (name) => {
              const map = stores[name];
              return {
                get: (k) => makeReq(map.get(k)),
                getAll: () => makeReq([...map.values()]),
                count: () => makeReq(map.size),
                put: (v) => { map.set(v.cacheKey ?? v.id, v); },
                delete: (k) => {
                  if (k && typeof k === 'object' && 'lower' in k) {
                    for (const key of [...map.keys()]) {
                      if (key >= k.lower && key <= k.upper) map.delete(key);
                    }
                  } else {
                    map.delete(k);
                  }
                },
                clear: () => map.clear()
              };
            }
          };
          setTimeout(() => tx.oncomplete?.(), 0);
          return tx;
        }
      };
      setTimeout(() => { req.result = db; req.onsuccess?.(); }, 0);
      return req;
    }
  };

  const before = Date.now();
  await upsertCue('netflix:999', 'en', 'Secret Show', { startSec: 10, endSec: 13, text: 'Confidential line' });

  // Plain store stays empty; DRM store has encrypted envelope; key is non-extractable.
  assert.equal(stores[STORE_NAME].size, 0, 'DRM title must not be stored in plaintext store');
  assert.equal(stores[DRM_STORE_NAME].size, 1, 'DRM title stored in encrypted store');
  const envelope = stores[DRM_STORE_NAME].get('netflix:999::en');
  assert.equal(envelope.alg, 'AES-GCM');
  assert.equal(JSON.stringify(envelope).includes('Confidential line'), false, 'ciphertext hides subtitle text');
  assert.equal(JSON.stringify(envelope).includes('Secret Show'), false, 'ciphertext hides title');
  assert.ok(envelope.expiresAt >= before + DRM_CACHE_TTL_MS - 1000, 'expiresAt is ~10 days out');

  const storedKey = stores[DRM_KEY_STORE_NAME].get('primary')?.key;
  assert.ok(storedKey, 'DRM CryptoKey is persisted in IndexedDB');
  assert.equal(storedKey.extractable, false, 'DRM CryptoKey is non-extractable');

  // Round-trip read decrypts cues cleanly.
  const loaded = await getTitleCache('netflix:999', 'en');
  assert.equal(loaded.cues.length, 1);
  assert.equal(loaded.cues[0].text, 'Confidential line');

  // Survives 9 days, expires after 10 days.
  const atNineDays = await purgeExpiredSessionCaches(before + 9 * 24 * 60 * 60 * 1000);
  assert.equal(atNineDays.removed, 0, 'kept at 9 days');
  assert.equal(atNineDays.remaining, 1);
  assert.ok(Number.isFinite(atNineDays.nextExpiresAt));

  // Manual hand removal clears the DRM title and shreds the key when empty.
  await clearCaches('netflix:999');
  assert.equal(stores[DRM_STORE_NAME].size, 0, 'manual clear removes DRM title');
  assert.equal(stores[DRM_KEY_STORE_NAME].size, 0, 'key removed when no DRM titles remain');

  // Re-insert and verify 10-day expiry purge removes it and clears the key.
  await upsertCue('netflix:888', 'en', 'Another Show', { startSec: 1, endSec: 3, text: 'Line two' });
  const sched = await scheduleSessionGraceExpiry('netflix:888', 'en');
  assert.equal(sched.scheduled, true);
  assert.ok(sched.expiresAt >= Date.now() + DRM_CACHE_TTL_MS - 1000);
  const afterTenDays = await purgeExpiredSessionCaches(sched.expiresAt + 1000);
  assert.equal(afterTenDays.removed, 1, 'purged after 10 days');
  assert.equal(afterTenDays.remaining, 0);
  assert.equal(afterTenDays.nextExpiresAt, null);
  assert.equal(stores[DRM_STORE_NAME].size, 0);
  assert.equal(stores[DRM_KEY_STORE_NAME].size, 0);

  // Max 50 DRM titles: adding a 51st evicts the oldest title (and multiple languages of one title count as 1).
  assert.equal(MAX_DRM_CACHE_TITLES, 50);
  await upsertCue('netflix:title-0', 'auto', 'Oldest', { startSec: 1, endSec: 2, text: 'auto' });
  await upsertCue('netflix:title-0', 'en', 'Oldest', { startSec: 1, endSec: 2, text: 'en' });
  // Give title-0 an explicitly older updatedAt so ordering is deterministic regardless of same-ms writes.
  for (const k of ['netflix:title-0::auto', 'netflix:title-0::en']) {
    const e = stores[DRM_STORE_NAME].get(k);
    stores[DRM_STORE_NAME].set(k, { ...e, updatedAt: 1000 });
  }
  for (let i = 1; i <= MAX_DRM_CACHE_TITLES; i += 1) {
    await upsertCue(`netflix:title-${i}`, 'en', `Show ${i}`, { startSec: 1, endSec: 2, text: `Cue ${i}` });
    const e = stores[DRM_STORE_NAME].get(`netflix:title-${i}::en`);
    stores[DRM_STORE_NAME].set(`netflix:title-${i}::en`, { ...e, updatedAt: 2000 + i });
  }
  // Both languages of the oldest title (title-0) were evicted; the 50 newest remain.
  assert.equal(stores[DRM_STORE_NAME].has('netflix:title-0::auto'), false, 'oldest title auto evicted');
  assert.equal(stores[DRM_STORE_NAME].has('netflix:title-0::en'), false, 'oldest title en evicted');
  assert.equal(stores[DRM_STORE_NAME].size, MAX_DRM_CACHE_TITLES, 'capped at 50 titles');
  assert.equal(stores[DRM_STORE_NAME].has('netflix:title-1::en'), true, 'second oldest kept');
  assert.equal(stores[DRM_STORE_NAME].has(`netflix:title-${MAX_DRM_CACHE_TITLES}::en`), true, 'newest kept');
}

// Markdown transcript export: title heading + chronologically ordered paragraphs.
assert.equal(buildTranscriptMarkdown('Radio 3', []), '', 'empty cues produce empty markdown');
assert.equal(
  buildTranscriptMarkdown('  Radio 3  —  Zapping ', [
    { startSec: 12, text: 'Second paragraph.' },
    { startSec: 2, text: '  First paragraph. ' },
    { startSec: 20, text: '   ' }
  ]),
  '# Radio 3 — Zapping\n\nFirst paragraph.\n\nSecond paragraph.\n',
  'sorts by startSec, trims whitespace, skips blank cues'
);
assert.equal(
  buildTranscriptMarkdown('', [{ text: 'Untimed line 1' }, { text: 'Untimed line 2' }]),
  'Untimed line 1\n\nUntimed line 2\n',
  'preserves order when untimed and omits heading if title is empty'
);
assert.equal(
  buildTranscriptMarkdown('Talk', [
    { startSec: 0, speakerId: 3, text: 'Hello.' },
    { startSec: 2, speakerId: 3, text: 'Welcome.' },
    { startSec: 4, speakerId: 0, text: 'Thanks.' },
    { startSec: 6, speakerId: 3, text: 'So,' }
  ], (n) => `Sprecher ${n}`),
  '# Talk\n\n**Sprecher 1:** Hello. Welcome.\n\n**Sprecher 2:** Thanks.\n\n**Sprecher 1:** So,\n',
  'two speakers: one labelled paragraph per turn, numbered by first appearance'
);
assert.equal(
  buildTranscriptMarkdown('', [{ startSec: 0, speakerId: 2, text: 'A.' }, { startSec: 1, speakerId: 2, text: 'B.' }]),
  'A.\n\nB.\n',
  'a single speaker gets no labels'
);
assert.equal(
  buildTranscriptFilename('Zapping: Puntata del 14/12/2026!'),
  'Zapping-Puntata-del-14-12-2026.md',
  'builds safe markdown filename from title'
);
assert.equal(
  buildTranscriptFilename('Città aperta'),
  'Città-aperta.md',
  'preserves unicode letters in filename'
);
assert.match(
  buildTranscriptFilename('   ', new Date('2026-12-15T12:00:00.000Z')),
  /^subdat-transcript-2026-12-15T12-00-00-000Z\.md$/,
  'falls back to timestamped filename when title is blank'
);

console.log('SUBTITLE-CACHE-OK');
