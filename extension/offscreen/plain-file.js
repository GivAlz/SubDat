// Pure helpers for transcribing a plain audio file (podcast .mp3): split into growing chunks.
// Decoding stays sequential: measured ~680x realtime (1 h in 5 s, ~130 MB over baseline for any chunk
// of 30-180 s), far faster than the ASR it feeds, so parallel decode would gain nothing.
// Unit-tested by scripts/test_plain_file.mjs.

// Small chunks first so the first words appear fast, then a few minutes each.
const CHUNK_RAMP_SEC = [15, 15, 30, 60, 120];
export const MAX_CHUNK_SEC = 180;
export function chunkSecAt(index) {
  return CHUNK_RAMP_SEC[index] ?? MAX_CHUNK_SEC;
}

// MP3 -> whole-frame groups of ~chunkSecFor(index) seconds with exact start times (frame headers give each frame's
// length and duration), so each group decodes alone. Null if the file is not MPEG Layer III.
export function splitMp3(buf, chunkSecFor = chunkSecAt) {
  const u8 = new Uint8Array(buf);
  const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  let pos = 0;
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
    pos = 10 + (((u8[6] & 0x7f) << 21) | ((u8[7] & 0x7f) << 14) | ((u8[8] & 0x7f) << 7) | (u8[9] & 0x7f));
  }
  const pieces = [];
  let groupStart = -1;
  let groupBeginSec = 0;
  let t = 0;
  let frames = 0;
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
    const samples = ver === 3 ? 1152 : 576;
    const size = Math.floor(((ver === 3 ? 144 : 72) * kbps * 1000) / rate) + ((u8[pos + 2] >> 1) & 1);
    if (pos + size > u8.length) break;
    if (groupStart < 0) {
      groupStart = pos;
      groupBeginSec = t;
    }
    t += samples / rate;
    pos += size;
    frames += 1;
    if (t - groupBeginSec >= chunkSecFor(pieces.length)) {
      pieces.push({ startSec: groupBeginSec, durationSec: t - groupBeginSec, bytes: u8.subarray(groupStart, pos) });
      groupStart = -1;
    }
  }
  if (groupStart >= 0) pieces.push({ startSec: groupBeginSec, durationSec: t - groupBeginSec, bytes: u8.subarray(groupStart, pos) });
  return frames > 10 ? pieces : null;
}
