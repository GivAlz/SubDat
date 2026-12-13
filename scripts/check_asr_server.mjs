// End-to-end checks (macOS) against a running ASR server, never the user's on 8765, e.g.:
//   server/mac/.build/release/subdat-mac --port 18765 --nano-only --no-diarization
// Run: node scripts/check_asr_server.mjs [port=18765]
//  1. A word repeated across a pause is not stripped ("...say no?" / "No, I said maybe."
//     used to lose the second "No": the new window was stripped against the last final).
//  2. Buffer mode (studio + playheadSec) sizes chunks by lead: right after a seek the first
//     chunk is short, then chunks grow long, and no word is lost at the cuts.
//  3. A delayed live stream appended in bursts that end mid-word: between bursts the extension
//     commits all but the last words (flush + keepTail), the next burst continues them; no word
//     is lost or doubled at the bursts (a plain flush + seek there did both).
//  4. A word repeated across a sentence end where a studio chunk is cut is kept.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const port = process.argv[2] || '18765';
const norm = (s) => s.toLowerCase().replace(/[^a-z ]/g, ' ').split(/\s+/).filter(Boolean);

function speak(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-check-'));
  execFileSync('say', ['-r', '175', '-o', path.join(dir, 'a.aiff'), text]);
  execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', path.join(dir, 'a.aiff'), path.join(dir, 'a.wav')]);
  const wav = fs.readFileSync(path.join(dir, 'a.wav'));
  fs.rmSync(dir, { recursive: true });
  const at = wav.indexOf('data');
  return wav.subarray(at + 8, at + 8 + wav.readUInt32LE(at + 4));
}

const finals = [];
const ws = new WebSocket(`ws://127.0.0.1:${port}`);
let onFlushed;
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.type === 'flushed') onFlushed();
  if (m.type === 'subtitle' && m.isFinal) finals.push(m);
};
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error(`no server on ${port}`)); });
const send = (msg) => ws.send(JSON.stringify(msg));
const flush = (msg = {}) => new Promise((r) => { onFlushed = r; send({ type: 'flush', ...msg }); });
const stream = async (pcm) => {
  for (let o = 0; o < pcm.length; o += 3200) ws.send(pcm.subarray(o, Math.min(o + 3200, pcm.length)));
  await flush();
  return finals.splice(0);
};
const count = (words) => words.reduce((m, w) => m.set(w, (m.get(w) || 0) + 1), new Map());
// Words said more often than heard (lost) and heard more often than said (doubled or garbled).
const wordDiff = (said, heard) => {
  const s = count(said), h = count(heard);
  return {
    missing: [...s].filter(([w, n]) => n > (h.get(w) || 0)).map(([w]) => w),
    extra: [...h].filter(([w, n]) => n > (s.get(w) || 0)).map(([w]) => w)
  };
};

// 1. Repeat across a pause, studio and live mode.
const repeat = speak('Did you really say no? [[slnc 1300]] No, I said maybe. [[slnc 1300]] We will meet again tomorrow. [[slnc 1300]] Tomorrow is Friday, right?');
for (const studioMode of [true, false]) {
  send({ type: 'config', language: 'en', qualityMode: 'nano', studioMode });
  send({ type: 'reset' });
  const got = norm((await stream(repeat)).map((f) => f.text).join(' ')).join(' ');
  assert.equal(got, 'did you really say no no i said maybe we will meet again tomorrow tomorrow is friday right', `studioMode=${studioMode}`);
}

// 2. Buffer mode after a seek: the playhead sits at the window start (lead 0) while ~40 s of
// buffered audio arrives at once, as when a player refills after a seek.
const story = 'Yesterday morning my brother called me from the train station because he had missed the early connection to Milan, and he wanted to know whether I could drive him to the airport before lunch. I told him that the traffic around the ring road is usually terrible on Fridays, but he insisted that a taxi would cost far too much money for such a short distance. So I grabbed my keys, checked the fuel gauge, and left the house without even finishing my coffee. When I finally arrived at the station he was sitting on a bench reading a newspaper, completely relaxed, as if nothing had happened at all. We loaded his heavy suitcase into the trunk and drove slowly through the narrow streets of the old town.';
send({ type: 'config', language: 'en', qualityMode: 'nano', studioMode: true, studioChunkSec: 10, silenceCommitMs: 650 });
send({ type: 'reset' });
send({ type: 'mediaSync', playheadSec: 100 });
send({ type: 'seek', currentTime: 100 });
const storyPcm = speak(story);
const chunks = await stream(storyPcm);
const lens = chunks.map((f) => f.endSec - f.startSec);
assert.ok(lens[0] <= 9, `first chunk after a seek should be short, got ${lens.map((l) => l.toFixed(1))}`);
assert.ok(Math.max(...lens.slice(1)) >= 15, `later chunks should grow long, got ${lens.map((l) => l.toFixed(1))}`);
assert.deepEqual(wordDiff(norm(story), norm(chunks.map((f) => f.text).join(' '))).missing, [], 'words lost at buffer-mode cuts');

// 3. Delayed live: bursts of 6.1 s (cut wherever that falls), playback 20 s behind each burst end.
const burst = 6.1 * 32000;
send({ type: 'reset' });
send({ type: 'seek', currentTime: 100 });
for (let o = 0; o < storyPcm.length; o += burst) {
  send({ type: 'mediaSync', playheadSec: 100 + (o + burst) / 32000 - 20 });
  if (o > 0) send({ type: 'mediaSync', currentTime: 100 + o / 32000, paused: false, playbackRate: 1 });
  for (let f = o; f < Math.min(o + burst, storyPcm.length); f += 3200) ws.send(storyPcm.subarray(f, Math.min(f + 3200, o + burst, storyPcm.length)));
  await flush({ keepTail: true });
}
await flush();
const live = finals.splice(0);
assert.deepEqual(wordDiff(norm(story), norm(live.map((f) => f.text).join(' '))), { missing: [], extra: [] }, 'words lost or doubled at bursts');
assert.ok(live.at(-1).endSec - live.at(-1).startSec <= 4, 'a keepTail flush leaves at most ~3 s open');

// 4. Every sentence ends with the word the next one starts with; buffer-mode cuts prefer sentence ends.
const chain = 'My sister told me that what she really wanted for her birthday this year was peace. Peace and quiet, she said, far away from the city and the noise of the traffic outside her window. Window shopping was never her thing, she preferred long walks along the river with her old dog. Dog owners understand this, she told me, because a walk is the only meeting you never cancel. Cancel everything, I said, and come with me to the mountains next weekend for a change. Change is good, she answered, but only if somebody else is driving the car all the way there. There is a little cabin near the lake where we used to spend the winter holidays as children. Children grow up so fast, she said, looking at the old photographs we had left on the kitchen table.';
for (const lead of [0, 15, 30]) {
  send({ type: 'reset' });
  send({ type: 'mediaSync', playheadSec: 100 - lead });
  send({ type: 'seek', currentTime: 100 });
  const got = await stream(speak(chain));
  assert.deepEqual(wordDiff(norm(chain), norm(got.map((f) => f.text).join(' '))).missing, [], `repeat lost at a cut (lead ${lead})`);
}

ws.close();
console.log(`ASR-SERVER-OK (buffer-mode chunks: ${lens.map((l) => l.toFixed(1)).join(' ')} s)`);
