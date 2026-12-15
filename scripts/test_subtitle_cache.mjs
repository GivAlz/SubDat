// Self-check for extension/background/subtitle-cache.js: a re-transcribed piece of audio must
// not wipe out a longer cue that already covers it; clearing a film clears all its languages.
// Run: node scripts/test_subtitle_cache.mjs
import assert from 'node:assert/strict';
import {
  upsertCueIntoList,
  clearCaches,
  isSessionOnlyCache,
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
        objectStoreNames: { contains: () => true },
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
