// Self-check for cue upserts in extension/background/subtitle-cache.js: a re-transcribed
// piece of audio must not wipe out a longer cue that already covers it.
// Run: node scripts/test_subtitle_cache.mjs
import assert from 'node:assert/strict';
import { upsertCueIntoList } from '../extension/background/subtitle-cache.js';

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

console.log('SUBTITLE-CACHE-OK');
