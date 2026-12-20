// Self-check for extension/offscreen/plain-file.js (plain-file podcast transcription helpers).
// Run: node scripts/test_plain_file.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  MIN_SLICE_SEC, MAX_SLICE_SEC, sliceSecFor, addRange, nextSlice, indexMp3, sliceMp3
} from '../extension/offscreen/plain-file.js';

// Synthetic MPEG1 Layer III file: 44.1 kHz, 64 kbps frames (208 bytes), 1152 samples each.
function fakeMp3(seconds, { id3 = true } = {}) {
  const frames = Math.ceil((seconds * 44100) / 1152);
  const head = id3 ? Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 20, ...new Array(20).fill(0)]) : Buffer.alloc(0);
  const frame = Buffer.alloc(208);
  frame.set([0xff, 0xfb, 0x50, 0x00]); // MPEG1, Layer III, no CRC, 64 kbps, 44.1 kHz
  return Buffer.concat([head, ...new Array(frames).fill(frame)]);
}
const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.length);

// 1. slice size: shortest at the playhead (and when transcription is behind it), half the distance
//    further ahead, capped.
assert.equal(sliceSecFor(0), MIN_SLICE_SEC);
assert.equal(sliceSecFor(-50), MIN_SLICE_SEC);
assert.equal(sliceSecFor(NaN), MIN_SLICE_SEC);
assert.equal(sliceSecFor(30), 15);
assert.equal(sliceSecFor(120), 60);
assert.equal(sliceSecFor(100000), MAX_SLICE_SEC);
assert.ok(MIN_SLICE_SEC >= 5 && MIN_SLICE_SEC <= 10 && MAX_SLICE_SEC >= 60 && MAX_SLICE_SEC <= 180);
let prev = 0;
for (let d = 0; d <= 600; d += 5) { assert.ok(sliceSecFor(d) >= prev); prev = sliceSecFor(d); } // monotonic

// 2. addRange merges, sorts, tolerates frame-sized gaps.
assert.deepEqual(addRange([], 5, 10), [[5, 10]]);
assert.deepEqual(addRange([[5, 10]], 0, 5), [[0, 10]]);
assert.deepEqual(addRange([[0, 10], [20, 30]], 9.95, 20.02), [[0, 30]]);
assert.deepEqual(addRange([[0, 10], [20, 30]], 12, 14), [[0, 10], [12, 14], [20, 30]]);

// 3. planner. Drives it like preloadPlainFile: ask, "transcribe", record, repeat.
function run({ duration, playhead = () => 0, done = [], onSlice = () => {}, maxSteps = 10000 }) {
  const slices = [];
  for (let step = 0; step < maxSteps; step += 1) {
    const s = nextSlice({ playheadSec: playhead(slices), durationSec: duration, done });
    if (!s) return { slices, done };
    assert.ok(s.endSec > s.startSec, `empty slice ${JSON.stringify(s)}`);
    slices.push(s);
    done = addRange(done, s.startSec, s.endSec);
    onSlice(s, slices);
  }
  throw new Error('planner did not terminate');
}
const covers = (slices, duration) => {
  let d = [];
  for (const s of slices) d = addRange(d, s.startSec, s.endSec);
  return d.length === 1 && d[0][0] <= 0.01 && d[0][1] >= duration - 0.01;
};
const overlapSec = (slices) => {
  let total = 0;
  const sorted = [...slices].sort((a, b) => a.startSec - b.startSec);
  for (let i = 1; i < sorted.length; i += 1) total += Math.max(0, sorted[i - 1].endSec - sorted[i].startSec);
  return total;
};

// 3a. from the start: forward, small first, growing, whole file once, no overlap.
{
  const { slices } = run({ duration: 3600 });
  assert.equal(slices[0].startSec, 0);
  assert.equal(slices[0].endSec - slices[0].startSec, MIN_SLICE_SEC);
  assert.ok(slices.every((s, i) => i === 0 || Math.abs(s.startSec - slices[i - 1].endSec) < 1e-9)); // contiguous, in order
  assert.ok(slices[5].endSec - slices[5].startSec > slices[0].endSec - slices[0].startSec); // grows
  assert.ok(slices.every((s) => s.endSec - s.startSec <= MAX_SLICE_SEC + 1e-9));
  assert.ok(covers(slices, 3600));
  assert.ok(overlapSec(slices) < 1e-6);
}

// 3b. skipped 30 minutes: first slice at the playhead, forward to the end, THEN the intro; nothing lost.
{
  const { slices } = run({ duration: 3600, playhead: () => 1800 });
  assert.equal(slices[0].startSec, 1800);
  assert.equal(slices[0].endSec - slices[0].startSec, MIN_SLICE_SEC);
  const wrap = slices.findIndex((s) => s.startSec < 1800);
  assert.ok(wrap > 0, 'wraps to the intro');
  assert.equal(slices[wrap].startSec, 0);
  assert.ok(slices.slice(0, wrap).every((s) => s.startSec >= 1800)); // everything ahead before anything behind
  assert.ok(slices.slice(wrap).every((s) => s.endSec <= 1800 + 1e-9)); // then only the intro
  assert.ok(slices.slice(1, wrap).every((s, i) => Math.abs(s.startSec - slices[i].endSec) < 1e-9));
  assert.ok(covers(slices, 3600));
  assert.ok(overlapSec(slices) < 1e-6);
}

// 3c. margin: the further ahead of the playhead, the longer the slice; right after a seek, short again.
{
  const { slices } = run({ duration: 3600, playhead: () => 600 });
  const lens = slices.filter((s) => s.startSec >= 600).map((s) => s.endSec - s.startSec);
  assert.ok(lens[0] === MIN_SLICE_SEC && lens.at(-2) === MAX_SLICE_SEC, `lens ${lens.slice(0, 4)}`);
  assert.ok(lens.every((l, i) => i === 0 || l >= lens[i - 1] - 1e-9 || l < MIN_SLICE_SEC + 1e-9 || i === lens.length - 1));
}

// 3d. playhead keeps moving (playing at 1x while transcribing slowly): slices stay short, near the playhead.
{
  let clock = 0;
  const { slices } = run({
    duration: 600,
    playhead: () => clock,
    onSlice: (s) => { clock += (s.endSec - s.startSec) * 0.9; } // ASR slower than realtime: playhead catches up
  });
  const lens = slices.filter((s) => s.startSec >= 0).map((s) => s.endSec - s.startSec);
  assert.ok(covers(slices, 600));
  assert.ok(Math.max(...lens.slice(0, 20)) <= 60, `slow machine -> short slices, got ${Math.max(...lens.slice(0, 20))}`);
}

// 3e. seeks mid-run (including back into done audio, forward past the cursor, and to the very end):
//     always terminates, covers everything, never transcribes the same audio twice.
{
  const seeks = [[3, 2000], [7, 100], [12, 3590], [20, 1500], [25, 0]];
  let playhead = 1000;
  const { slices } = run({
    duration: 3600,
    playhead: () => playhead,
    onSlice: (_, all) => { for (const [n, to] of seeks) if (all.length === n) playhead = to; }
  });
  assert.ok(covers(slices, 3600));
  assert.ok(overlapSec(slices) < 1e-6, `overlap ${overlapSec(slices)}`);
  // right after the seek to 2000 the next slice starts at (or after) 2000: the new position is served first
  assert.ok(slices[3].startSec >= 2000 - 1e-9, `slice after seek: ${JSON.stringify(slices[3])}`);
}

// 3f. cached ranges are skipped, the rest still comes in the right order; a fully cached file is done.
{
  const cached = [[0, 1700], [1750, 2400]];
  const { slices } = run({ duration: 3600, playhead: () => 1800, done: cached });
  assert.equal(slices[0].startSec, 2400); // first uncovered point at/after the playhead
  assert.equal(slices.at(-1).startSec, 1700); // the hole behind the playhead comes last
  assert.ok(slices.every((s) => !(s.startSec < 1700 && s.startSec > 0)));
  assert.ok(covers([...slices, { startSec: 0, endSec: 1700 }, { startSec: 1750, endSec: 2400 }], 3600));
  assert.equal(nextSlice({ playheadSec: 5, durationSec: 100, done: [[0, 100]] }), null);
  assert.equal(nextSlice({ playheadSec: 5, durationSec: 100, done: [[0, 99.95]] }), null); // < one frame left
}

// 3g. playhead outside the file (stale or past the end) still transcribes everything.
for (const ph of [-5, 99999, NaN, undefined]) {
  assert.ok(covers(run({ duration: 300, playhead: () => ph }).slices, 300), `playhead ${ph}`);
}

// 4. MP3 index and slicing: exact, contiguous, every frame exactly once.
{
  const buf = fakeMp3(3600);
  const index = indexMp3(ab(buf));
  assert.ok(Math.abs(index.duration - 3600) < 0.05, `duration ${index.duration}`);
  assert.ok(Math.abs(index.frameSec - 1152 / 44100) < 1e-9);
  const data = ab(buf);
  // slice the file with the planner's own sizes from a mid-file playhead, in planner order
  const { slices } = run({ duration: index.duration, playhead: () => 1800 });
  let bytes = 0;
  const parts = slices.map((s) => sliceMp3(data, index, s.startSec, s.endSec));
  for (const p of parts) {
    bytes += p.bytes.length;
    assert.ok(p.bytes[0] === 0xff && (p.bytes[1] & 0xe0) === 0xe0, 'slice starts on a frame header');
  }
  assert.equal(bytes, index.offsets.at(-1) - index.offsets[0]); // no frame lost or duplicated across all slices
  const sorted = [...parts].sort((a, b) => a.startSec - b.startSec);
  for (let i = 1; i < sorted.length; i += 1) {
    assert.ok(Math.abs(sorted[i].startSec - (sorted[i - 1].startSec + sorted[i - 1].durationSec)) < 1e-6);
  }
  const one = sliceMp3(data, index, 100, 108);
  assert.ok(Math.abs(one.startSec - 100) <= index.frameSec / 2 + 1e-9);
  assert.ok(Math.abs(one.startSec + one.durationSec - 108) <= index.frameSec / 2 + 1e-9);
  const tail = sliceMp3(data, index, index.duration - 1, index.duration + 50); // past the end clamps
  assert.ok(Math.abs(tail.startSec + tail.durationSec - index.duration) < 1e-6);
}

// 5. index skips junk between frames, rejects non-MP3, reads real LAME files.
{
  const good = fakeMp3(30, { id3: false });
  const junky = Buffer.concat([Buffer.from('not a frame'), good.subarray(0, 208 * 100), Buffer.from([1, 2, 3]), good.subarray(208 * 100)]);
  assert.ok(Math.abs(indexMp3(ab(junky)).duration - 30) < 0.1);
  assert.equal(indexMp3(new ArrayBuffer(5000)), null);
  for (const [file, sec] of [['podcast.mp3', 40], ['podcast-long.mp3', 150]]) {
    const real = fs.readFileSync(new URL(`../tests/e2e/fixtures/${file}`, import.meta.url));
    assert.ok(Math.abs(indexMp3(ab(real)).duration - sec) < 0.3, `${file} duration`);
  }
}

console.log('plain-file: all checks passed');
