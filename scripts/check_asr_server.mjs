// End-to-end checks (macOS) against a running ASR server, never the user's on 8765, e.g.:
//   server/mac/.build/release/subdat-mac --port 18765 --nano-only --no-diarization
// Run: node scripts/check_asr_server.mjs [port=18765]
//  1. A word repeated across a pause is not stripped ("...say no?" / "No, I said maybe."
//     used to lose the second "No": the new window was stripped against the last final).
//  2. Buffer mode (studio + playheadSec) sizes chunks by lead: right after a seek the first
//     chunk is short, then chunks grow long, and no word is lost at the cuts.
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
const stream = async (pcm) => {
  for (let o = 0; o < pcm.length; o += 3200) ws.send(pcm.subarray(o, Math.min(o + 3200, pcm.length)));
  await new Promise((r) => { onFlushed = r; send({ type: 'flush' }); });
  return finals.splice(0);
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
const chunks = await stream(speak(story));
const lens = chunks.map((f) => f.endSec - f.startSec);
assert.ok(lens[0] <= 9, `first chunk after a seek should be short, got ${lens.map((l) => l.toFixed(1))}`);
assert.ok(Math.max(...lens.slice(1)) >= 15, `later chunks should grow long, got ${lens.map((l) => l.toFixed(1))}`);
const said = norm(story);
const heard = norm(chunks.map((f) => f.text).join(' '));
const missing = said.filter((w, i) => !heard.includes(w) || said.slice(0, i + 1).filter((x) => x === w).length > heard.filter((x) => x === w).length);
assert.deepEqual(missing, [], 'words lost at buffer-mode cuts');

ws.close();
console.log(`ASR-SERVER-OK (buffer-mode chunks: ${lens.map((l) => l.toFixed(1)).join(' ')} s)`);
