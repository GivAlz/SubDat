// Self-check for extension/offscreen/plain-file.js (plain-file podcast transcription helpers).
// Run: node scripts/test_plain_file.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  chunkSecAt, MAX_CHUNK_SEC, splitMp3
} from '../extension/offscreen/plain-file.js';

// Synthetic MPEG1 Layer III file: 44.1 kHz, 64 kbps frames (208 bytes + padding bit 0), 1152 samples each.
function fakeMp3(seconds, { id3 = true } = {}) {
  const frames = Math.ceil((seconds * 44100) / 1152);
  const head = id3 ? Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 20, ...new Array(20).fill(0)]) : Buffer.alloc(0);
  const frame = Buffer.alloc(208);
  frame.set([0xff, 0xfb, 0x50, 0x00]); // MPEG1, Layer III, no CRC, 64 kbps, 44.1 kHz
  return Buffer.concat([head, ...new Array(frames).fill(frame)]);
}

// 1. chunk schedule: starts small, grows, caps.
assert.deepEqual([0, 1, 2, 3, 4, 5, 99].map(chunkSecAt), [15, 15, 30, 60, 120, 180, 180]);

// 2. split: contiguous, exact, follows the schedule, covers the whole file.
{
  const buf = fakeMp3(3600);
  const p = splitMp3(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  assert.ok(p.length > 20 && p.length < 40, `pieces: ${p.length}`);
  assert.ok(p[0].durationSec >= 15 && p[0].durationSec < 16);
  assert.ok(p[2].durationSec >= 30 && p[2].durationSec < 31);
  assert.ok(p[4].durationSec >= 120 && p[4].durationSec < 121);
  assert.ok(p.slice(5, -1).every((x) => x.durationSec >= MAX_CHUNK_SEC && x.durationSec < MAX_CHUNK_SEC + 1));
  for (let i = 1; i < p.length; i += 1) assert.ok(Math.abs(p[i].startSec - (p[i - 1].startSec + p[i - 1].durationSec)) < 1e-9);
  const end = p.at(-1).startSec + p.at(-1).durationSec;
  assert.ok(Math.abs(end - 3600) < 0.05, `total ${end}`);
  assert.equal(p.reduce((n, x) => n + x.bytes.length, 0), 208 * Math.ceil((3600 * 44100) / 1152)); // no frame lost or duplicated
}

// 3. split skips junk between frames and rejects non-MP3.
{
  const good = fakeMp3(30, { id3: false });
  const junky = Buffer.concat([Buffer.from('not a frame'), good.subarray(0, 208 * 100), Buffer.from([1, 2, 3]), good.subarray(208 * 100)]);
  const p = splitMp3(junky.buffer.slice(junky.byteOffset, junky.byteOffset + junky.length));
  assert.ok(Math.abs(p.at(-1).startSec + p.at(-1).durationSec - 30) < 0.1);
  assert.equal(splitMp3(new ArrayBuffer(5000)), null);
  const wav = fs.readFileSync(new URL('../tests/e2e/fixtures/podcast.mp3', import.meta.url)); // real LAME file
  const real = splitMp3(wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.length));
  assert.ok(Math.abs(real.at(-1).startSec + real.at(-1).durationSec - 40) < 0.2);
}

// 4. the chunk size is capped (bounds the decoded buffer: 180 s at 16 kHz stereo floats ~ 23 MB).
assert.ok(MAX_CHUNK_SEC <= 180 && MAX_CHUNK_SEC >= 60);

console.log('plain-file: all checks passed');
