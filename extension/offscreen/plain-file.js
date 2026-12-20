// Pure helpers for transcribing a plain audio file (podcast .mp3), unit-tested by
// scripts/test_plain_file.mjs: a frame index for random access, how big the next slice is, and which
// part of the file comes next.
// Decoding stays sequential: measured ~680x realtime (1 h in 5 s, ~130 MB over baseline for any slice
// of 30-180 s), far faster than the ASR it feeds, so parallel decode would gain nothing.

export const MIN_SLICE_SEC = 8; // at the playhead: words must appear soon even on a slow machine
export const MAX_SLICE_SEC = 180; // far ahead (or behind): fewer round trips; bounds the decoded buffer
const GAP_EPS = 0.1; // frame alignment leaves < 1 frame (26 ms) between neighbouring slices

// Slice length for audio `distanceSec` ahead of the playhead: half the distance, so the margin
// stays proportional (a slice never takes longer than the audio between it and the playhead).
// Distance <= 0 (transcription at or behind playback, e.g. a slow machine or a seek) -> shortest.
export function sliceSecFor(distanceSec) {
  const d = Number.isFinite(distanceSec) ? distanceSec : 0;
  return Math.max(MIN_SLICE_SEC, Math.min(MAX_SLICE_SEC, d * 0.5));
}

// done: sorted, merged [start, end] ranges. Returns a new list with [a, b] added.
export function addRange(done, a, b) {
  const all = [...done, [a, b]].sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [s, e] of all) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + GAP_EPS) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

// First uncovered time in [from, to) and where the next covered range starts after it.
function firstGap(done, from, to) {
  let p = from;
  for (const [a, b] of done) {
    if (b <= p + GAP_EPS) continue;
    if (a > p + GAP_EPS) return { start: p, limit: Math.min(a, to) };
    p = Math.max(p, b);
  }
  return p < to - GAP_EPS ? { start: p, limit: to } : null;
}

// The next [startSec, endSec) to transcribe, or null when the whole file is covered:
// the first gap from the playhead forward, sized by its distance from the playhead; once the end
// is reached, the gaps before the playhead from the start of the file (a skipped intro), in big
// slices since nothing is waiting on them. Re-evaluated per slice, so a seek just moves the anchor.
export function nextSlice({ playheadSec, durationSec, done }) {
  const ph = Math.min(Math.max(0, Number(playheadSec) || 0), durationSec);
  const ahead = firstGap(done, ph, durationSec);
  if (ahead) {
    return { startSec: ahead.start, endSec: Math.min(ahead.limit, ahead.start + sliceSecFor(ahead.start - ph)) };
  }
  const behind = firstGap(done, 0, ph);
  return behind ? { startSec: behind.start, endSec: Math.min(behind.limit, behind.start + MAX_SLICE_SEC) } : null;
}

// MP3 (MPEG Layer III) -> { offsets, frameSec, duration }: byte offset of every frame (offsets[n] = end),
// all frames of equal length. Null if the file is not MP3.
// ponytail: assumes one sample rate for the whole file (true for podcasts); per-frame times if not.
export function indexMp3(buf) {
  const u8 = new Uint8Array(buf);
  const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  let pos = 0;
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
    pos = 10 + (((u8[6] & 0x7f) << 21) | ((u8[7] & 0x7f) << 14) | ((u8[8] & 0x7f) << 7) | (u8[9] & 0x7f));
  }
  const offsets = [];
  let frameSec = 0;
  while (pos + 4 <= u8.length) {
    const ver = (u8[pos + 1] >> 3) & 3;
    const bri = u8[pos + 2] >> 4;
    const sri = (u8[pos + 2] >> 2) & 3;
    if (u8[pos] !== 0xff || (u8[pos + 1] & 0xe0) !== 0xe0 || ver === 1 || ((u8[pos + 1] >> 1) & 3) !== 1 || bri === 0 || bri === 15 || sri === 3) {
      pos += 1; // not a Layer III frame header: resync (skips tags, junk)
      continue;
    }
    const rate = SR[ver][sri];
    const kbps = (ver === 3 ? BR1 : BR2)[bri];
    const size = Math.floor(((ver === 3 ? 144 : 72) * kbps * 1000) / rate) + ((u8[pos + 2] >> 1) & 1);
    if (pos + size > u8.length) break;
    if (!frameSec) frameSec = (ver === 3 ? 1152 : 576) / rate;
    offsets.push(pos);
    pos += size;
  }
  if (offsets.length <= 10) return null;
  offsets.push(pos);
  return { offsets: Uint32Array.from(offsets), frameSec, duration: (offsets.length - 1) * frameSec };
}

// Whole frames from the frame nearest startSec to the one nearest endSec: { startSec, durationSec } are
// exact. The same time rounds to the same frame on both sides of a boundary, so neighbouring slices
// neither share a frame nor leave one out.
export function sliceMp3(buf, index, startSec, endSec) {
  const n = index.offsets.length - 1;
  const i0 = Math.max(0, Math.min(n - 1, Math.round(startSec / index.frameSec)));
  const i1 = Math.max(i0 + 1, Math.min(n, Math.round(endSec / index.frameSec)));
  return {
    startSec: i0 * index.frameSec,
    durationSec: (i1 - i0) * index.frameSec,
    bytes: new Uint8Array(buf, index.offsets[i0], index.offsets[i1] - index.offsets[i0])
  };
}
