// Pure helpers for transcribing a plain audio file (podcast .mp3), unit-tested by
// scripts/test_plain_file.mjs: a frame index for random access, how big the next slice is, and which
// part of the file comes next.
// Decoding stays sequential: measured ~680x realtime (1 h in 5 s, ~130 MB over baseline for any slice
// of 30-180 s), far faster than the ASR it feeds, so parallel decode would gain nothing.

export const MIN_SLICE_SEC = 8; // at the playhead: words must appear soon even on a slow machine
export const MAX_SLICE_SEC = 24; // far ahead (or behind): about one ASR chunk. A slice cannot be interrupted, so a seek waits for it
export const RUN_GAP_SEC = 0.3; // audio starting this close to where the last piece ended continues it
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

// Widens a slice that starts or ends where earlier audio was cut (a jump, a stopped session) by
// EDGE_PAD_SEC into that audio, so the word cut there is heard whole; the cue merge (joinCues in
// subtitle-cache.js) drops what is then transcribed twice. runEndSec: where the previous slice ended: a
// slice that continues it is not an edge.
export const EDGE_PAD_SEC = 2;
export function padSlice({ startSec, endSec }, { done, runEndSec = null }) {
  const continues = runEndSec !== null && Math.abs(startSec - runEndSec) <= RUN_GAP_SEC;
  const before = !continues && done.find(([a, b]) => a < startSec && Math.abs(b - startSec) <= RUN_GAP_SEC);
  const after = done.find(([a, b]) => b > endSec && Math.abs(a - endSec) <= RUN_GAP_SEC);
  return {
    startSec: before ? Math.max(before[0], startSec - EDGE_PAD_SEC) : startSec,
    endSec: after ? Math.min(after[1], endSec + EDGE_PAD_SEC) : endSec
  };
}

// The same for a video: its player hands over each piece of audio once, so keep 2 s at both ends of every
// run (audio streamed without a break) and add them when a later segment fills in next to it.
// Audio: 16 kHz mono PCM16 bytes.
const PCM_BYTES_PER_SEC = 32000;
const MAX_EDGES = 64; // 64 KB each
export class RunEdges {
  constructor() {
    this.done = [];
    this.heads = []; // { sec, pcm }: the first audio of a run, from sec
    this.tails = []; // the last audio of a run, up to sec
    this.last = null; // the current run's tail so far
  }

  // item { startSec, durationSec, pcmBytes } -> the same, widened where it meets the cut end of another run.
  widen(item) {
    const endSec = item.startSec + item.durationSec;
    const want = padSlice({ startSec: item.startSec, endSec }, { done: this.done, runEndSec: this.last?.sec ?? null });
    const near = (list, sec) => list.findLast((e) => Math.abs(e.sec - sec) <= RUN_GAP_SEC)?.pcm;
    if (this.last && Math.abs(item.startSec - this.last.sec) > RUN_GAP_SEC) { // a jump: that run ends here
      this.tails = [...this.tails, this.last].slice(-MAX_EDGES);
      this.last = null;
    }
    const before = want.startSec < item.startSec ? near(this.tails, item.startSec) : null;
    const after = want.endSec > endSec ? near(this.heads, endSec) : null;
    const edge = EDGE_PAD_SEC * PCM_BYTES_PER_SEC;
    if (!this.last) this.heads = [...this.heads, { sec: item.startSec, pcm: item.pcmBytes.slice(0, edge) }].slice(-MAX_EDGES);
    this.last = { sec: endSec, pcm: item.pcmBytes.slice(-edge) };
    this.done = addRange(this.done, item.startSec, endSec);
    if (!before && !after) return item;
    const beforeSec = (before?.length || 0) / PCM_BYTES_PER_SEC;
    return {
      ...item,
      startSec: item.startSec - beforeSec,
      durationSec: beforeSec + item.durationSec + (after?.length || 0) / PCM_BYTES_PER_SEC,
      pcmBytes: concat([before, item.pcmBytes, after].filter(Boolean))
    };
  }
}

// nextSlice while the file is still downloading: only its first `availableSec` can be decoded. Null = wait
// for more: the playhead is not downloaded yet, or what is there would make a needlessly short slice.
// Never goes back for the part before the playhead: that waits until the file is complete.
export function nextStreamSlice({ playheadSec, availableSec, done }) {
  const ph = Math.max(0, Number(playheadSec) || 0);
  if (ph >= availableSec) return null;
  const s = nextSlice({ playheadSec: ph, durationSec: availableSec, done });
  if (!s || s.startSec < ph) return null;
  const cutByDownload = s.endSec >= availableSec - GAP_EPS;
  return cutByDownload && s.endSec - s.startSec < MIN_SLICE_SEC - GAP_EPS ? null : s;
}

// MP3 (MPEG Layer III) -> { offsets, frameSec, duration }: byte offset of every frame (offsets[n] = end),
// all frames of equal length. Null if the file is not MP3. `length`: how many bytes of buf are filled
// (a file still downloading); frames found in a prefix stay the same as it grows.
// ponytail: assumes one sample rate for the whole file (true for podcasts); per-frame times if not.
export function indexMp3(buf, length = buf.byteLength) {
  const u8 = new Uint8Array(buf, 0, length);
  const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  // Size in bytes of the Layer III frame whose header is at p, 0 if there is none.
  const frameSize = (p) => {
    const ver = (u8[p + 1] >> 3) & 3;
    const bri = u8[p + 2] >> 4;
    const sri = (u8[p + 2] >> 2) & 3;
    if (u8[p] !== 0xff || (u8[p + 1] & 0xe0) !== 0xe0 || ver === 1 || ((u8[p + 1] >> 1) & 3) !== 1 || bri === 0 || bri === 15 || sri === 3) return 0;
    const kbps = (ver === 3 ? BR1 : BR2)[bri];
    return Math.floor(((ver === 3 ? 144 : 72) * kbps * 1000) / SR[ver][sri]) + ((u8[p + 2] >> 1) & 1);
  };
  let pos = 0;
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
    pos = 10 + (((u8[6] & 0x7f) << 21) | ((u8[7] & 0x7f) << 14) | ((u8[8] & 0x7f) << 7) | (u8[9] & 0x7f));
  }
  const offsets = [];
  let frameSec = 0;
  let synced = false; // the previous frame ended right here
  while (pos + 4 <= u8.length) {
    const size = frameSize(pos);
    // Header-like bytes turn up by chance in other formats (m4a) and in junk: out of sync, a frame
    // only counts if another one follows it.
    if (!size || (!synced && pos + size + 4 <= u8.length && !frameSize(pos + size))) {
      pos += 1; // resync (skips tags, junk)
      synced = false;
      continue;
    }
    if (pos + size > u8.length || (!synced && pos + size + 4 > u8.length)) break;
    if (!frameSec) {
      const ver = (u8[pos + 1] >> 3) & 3;
      frameSec = (ver === 3 ? 1152 : 576) / SR[ver][(u8[pos + 2] >> 2) & 3];
    }
    offsets.push(pos);
    pos += size;
    synced = true;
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

// ---- Other formats. Each index is { duration, slice(buf, startSec, endSec) }, like MP3 once wrapped by
// indexAudio: slice returns { startSec, durationSec, bytes }, bytes being a small file of its own that
// decodeAudioData accepts. An index covers only what is downloaded (`length` bytes).

const tag = (u8, p) => String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let p = 0;
  for (const x of parts) { out.set(x, p); p += x.length; }
  return out;
};
// Frames of equal length: the same time rounds to the same frame on both sides of a slice boundary.
const frameRange = (n, frameSec, startSec, endSec) => {
  const i0 = Math.max(0, Math.min(n - 1, Math.round(startSec / frameSec)));
  return [i0, Math.max(i0 + 1, Math.min(n, Math.round(endSec / frameSec)))];
};

// Uncompressed WAV (PCM or float): the fmt chunk in front of any run of samples.
function indexWav(buf, length) {
  const u8 = new Uint8Array(buf, 0, length);
  const dv = new DataView(buf, 0, length);
  let fmt = null;
  for (let p = 12; p + 8 <= length;) {
    const size = dv.getUint32(p + 4, true);
    const id = tag(u8, p);
    if (id === 'fmt ' && size >= 16 && p + 8 + size <= length) fmt = u8.slice(p, p + 8 + size);
    if (id === 'data') {
      if (!fmt) return null;
      const f = new DataView(fmt.buffer);
      const rate = f.getUint32(12, true);
      const align = f.getUint16(20, true);
      if (![1, 3, 0xfffe].includes(f.getUint16(8, true)) || !rate || !align) return null;
      const base = p + 8;
      const n = Math.floor(Math.min(size, length - base) / align);
      if (n <= 0) return null;
      return {
        duration: n / rate,
        slice(b, startSec, endSec) {
          const [i0, i1] = frameRange(n, 1 / rate, startSec, endSec);
          const bytes = (i1 - i0) * align;
          const head = new Uint8Array(12);
          head.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]); // RIFF....WAVE
          new DataView(head.buffer).setUint32(4, 4 + fmt.length + 8 + bytes, true);
          const data = new Uint8Array([0x64, 0x61, 0x74, 0x61, 0, 0, 0, 0]); // data
          new DataView(data.buffer).setUint32(4, bytes, true);
          return { startSec: i0 / rate, durationSec: (i1 - i0) / rate, bytes: concat([head, fmt, data, new Uint8Array(b, base + i0 * align, bytes)]) };
        }
      };
    }
    p += 8 + size + (size & 1);
  }
  return null;
}

// Boxes in [from, to): calls visit(type, bodyStart, end); stops where the bytes are not there.
function eachBox(dv, u8, from, to, visit) {
  let p = from;
  while (p + 8 <= to) {
    let size = dv.getUint32(p);
    let head = 8;
    if (size === 1) {
      if (p + 16 > to) return;
      size = Number(dv.getBigUint64(p + 8));
      head = 16;
    } else if (size === 0) size = to - p;
    if (size < head) return;
    visit(tag(u8, p + 4), p + head, p + size);
    p += size;
  }
}

// Where the index (moov) of an MP4 starts when it sits after the audio, not downloaded yet; else null.
export function mp4IndexOffset(buf, length) {
  const u8 = new Uint8Array(buf, 0, length);
  if (length < 16 || tag(u8, 4) !== 'ftyp') return null;
  let offset = null;
  let moov = false;
  eachBox(new DataView(buf, 0, length), u8, 0, length, (type, _body, end) => {
    if (type === 'moov') moov = true;
    if (type === 'mdat' && end > length) offset = end;
  });
  return moov ? null : offset;
}

// M4A / MP4 with AAC: the sample table gives every frame's place; an ADTS header makes each one standalone.
// tailStart: bytes from there to the end of buf are already filled too (an index fetched ahead).
// The encoder's silent lead-in (edit list) is taken off the times.
// ponytail: Apple's encoder keeps its delay in an iTunSMPB tag instead, not read (times 0.05-0.1 s late);
// fragmented MP4 and other codecs -> null (decoded whole).
function indexMp4(buf, length, tailStart) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  let found = null;
  const parseTrack = (from, to) => {
    const box = {};
    const walk = (a, b) => eachBox(dv, u8, a, b, (type, body, end) => {
      if (['mdia', 'minf', 'stbl', 'edts'].includes(type)) walk(body, Math.min(end, b));
      else box[type] = { p: body, end };
    });
    walk(from, to);
    const { hdlr, mdhd, stsd, stts, stsz, stsc } = box;
    const stco = box.stco || box.co64;
    if (!hdlr || tag(u8, hdlr.p + 8) !== 'soun' || !mdhd || !stsd || !stts || !stsz || !stsc || !stco) return null;
    if (tag(u8, stsd.p + 12) !== 'mp4a') return null;
    // AudioSpecificConfig: in esds, behind the DecoderSpecificInfo descriptor (tag 5).
    let esds = -1;
    for (let p = stsd.p + 16; p + 4 < stsd.end; p += 1) if (tag(u8, p) === 'esds') { esds = p + 8; break; }
    if (esds < 0) return null;
    let p = esds;
    const descriptor = () => {
      const id = u8[p++];
      while (u8[p] & 0x80) p += 1;
      p += 1;
      return id;
    };
    if (descriptor() !== 3) return null;
    const flags = u8[p + 2];
    p += 3 + (flags & 0x80 ? 2 : 0) + (flags & 0x40 ? 1 + u8[p + 3] : 0) + (flags & 0x20 ? 2 : 0);
    if (descriptor() !== 4 || u8[p] !== 0x40) return null; // 0x40: MPEG-4 audio
    p += 13;
    if (descriptor() !== 5) return null;
    const objectType = u8[p] >> 3;
    const rateIndex = ((u8[p] & 7) << 1) | (u8[p + 1] >> 7);
    const channels = (u8[p + 1] >> 3) & 15;
    if (![2, 5, 29].includes(objectType) || rateIndex > 12 || !channels || channels > 7) return null; // AAC-LC, HE-AAC

    const timescale = dv.getUint32(mdhd.p + (u8[mdhd.p] === 1 ? 20 : 12));
    const frameSec = dv.getUint32(stts.p + 12) / timescale;
    let delaySec = 0;
    if (box.elst && dv.getUint32(box.elst.p + 4) === 1) { // one edit: media starts at media_time
      const start = u8[box.elst.p] === 1 ? Number(dv.getBigInt64(box.elst.p + 16)) : dv.getInt32(box.elst.p + 12);
      if (start > 0 && start / timescale < 1) delaySec = start / timescale;
    }
    const count = dv.getUint32(stsz.p + 8);
    if (!count || !(frameSec > 0)) return null;
    const fixed = dv.getUint32(stsz.p + 4);
    const wide = Boolean(box.co64);
    const chunks = dv.getUint32(stco.p + 4);
    const runs = dv.getUint32(stsc.p + 4);
    const offsets = [];
    const sizes = [];
    let run = 0;
    for (let c = 0; c < chunks && offsets.length < count; c += 1) {
      while (run + 1 < runs && dv.getUint32(stsc.p + 8 + (run + 1) * 12) <= c + 1) run += 1;
      let at = wide ? Number(dv.getBigUint64(stco.p + 8 + c * 8)) : dv.getUint32(stco.p + 8 + c * 4);
      for (let k = dv.getUint32(stsc.p + 12 + run * 12); k > 0 && offsets.length < count; k -= 1) {
        const size = fixed || dv.getUint32(stsz.p + 12 + offsets.length * 4);
        if (at + size > length) return { offsets, sizes, frameSec, delaySec, rateIndex, channels }; // not downloaded yet
        offsets.push(at);
        sizes.push(size);
        at += size;
      }
    }
    return { offsets, sizes, frameSec, delaySec, rateIndex, channels };
  };
  const readMoov = (type, body, end) => {
    if (type !== 'moov' || (end > length && body < tailStart) || end > buf.byteLength) return;
    eachBox(dv, u8, body, end, (t, b, e) => { if (t === 'trak' && !found) found = parseTrack(b, e); });
  };
  eachBox(dv, u8, 0, length, readMoov);
  if (!found && tailStart < buf.byteLength) eachBox(dv, u8, tailStart, buf.byteLength, readMoov);
  if (!found?.offsets.length) return null;
  const { offsets, sizes, frameSec, delaySec, rateIndex, channels } = found;
  return {
    duration: Math.max(0, offsets.length * frameSec - delaySec),
    slice(b, startSec, endSec) {
      const [i0, i1] = frameRange(offsets.length, frameSec, startSec + delaySec, endSec + delaySec);
      const parts = [];
      for (let i = i0; i < i1; i += 1) {
        const n = sizes[i] + 7;
        parts.push(
          Uint8Array.of(0xff, 0xf1, 0x40 | (rateIndex << 2) | (channels >> 2), ((channels & 3) << 6) | (n >> 11), (n >> 3) & 0xff, ((n & 7) << 5) | 0x1f, 0xfc),
          new Uint8Array(b, offsets[i], sizes[i])
        );
      }
      return { startSec: Math.max(0, i0 * frameSec - delaySec), durationSec: (i1 - i0) * frameSec, bytes: concat(parts) };
    }
  };
}

// Ogg (Opus or Vorbis): the header pages in front of any run of pages. A page's time comes from its
// granule position, so slices begin and end on page boundaries (~1 s apart or less).
// ponytail: a packet spanning two slices is lost (~20 ms); chained streams -> null (decoded whole).
function indexOgg(buf, length) {
  const u8 = new Uint8Array(buf, 0, length);
  const dv = new DataView(buf, 0, length);
  let rate = 0;
  let preskip = 0;
  let serial = null;
  let headEnd = 0;
  let headPackets = 0; // header packets still to come (Opus 2, Vorbis 3); audio starts on a fresh page
  const at = []; // page starts, then the end of the last one
  const time = [0]; // time[i]..time[i + 1]: page i
  let from = -1; // a page where no packet ends has no time: it goes with the next one
  let p = 0;
  while (p + 27 <= length && tag(u8, p) === 'OggS') {
    const segments = u8[p + 26];
    if (p + 27 + segments > length) break;
    let size = 27 + segments;
    for (let i = 0; i < segments; i += 1) size += u8[p + 27 + i];
    if (p + size > length) break;
    const body = p + 27 + segments;
    if (serial === null) {
      serial = dv.getUint32(p + 14, true);
      if (tag(u8, body) === 'Opus') {
        rate = 48000;
        headPackets = 2;
        preskip = dv.getUint16(body + 10, true);
      } else if (u8[body] === 1 && tag(u8, body + 1) === 'vorb') {
        rate = dv.getUint32(body + 12, true);
        headPackets = 3;
      }
      if (!rate) return null;
    } else if (dv.getUint32(p + 14, true) !== serial) return null;
    const granule = Number(dv.getBigInt64(p + 6, true));
    if (headPackets > 0) {
      for (let i = 0; i < segments; i += 1) if (u8[p + 27 + i] < 255) headPackets -= 1;
      headEnd = p + size;
    } else if (granule < 0) {
      if (from < 0) from = p;
    } else {
      at.push(from >= 0 ? from : p);
      from = -1;
      time.push(Math.max(time[time.length - 1], (granule - preskip) / rate));
    }
    p += size;
  }
  const n = at.length;
  if (!n) return null;
  at.push(from >= 0 ? from : p);
  const pageAt = (sec) => { // the page that contains sec
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (time[mid] <= sec + 1e-3) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
  return {
    duration: time[n],
    slice(b, startSec, endSec) {
      const i0 = pageAt(startSec);
      const i1 = Math.max(i0, pageAt(endSec - 2e-3)) + 1;
      return {
        startSec: time[i0],
        durationSec: time[i1] - time[i0],
        bytes: concat([new Uint8Array(b, 0, headEnd), new Uint8Array(b, at[i0], at[i1] - at[i0])])
      };
    }
  };
}

// The index of whatever format buf holds, from its first `length` bytes; null = not a format that can be
// sliced, or not enough downloaded to tell.
export function indexAudio(buf, length = buf.byteLength, tailStart = Infinity) {
  if (length < 16) return null;
  const u8 = new Uint8Array(buf, 0, length);
  try {
    if (tag(u8, 0) === 'RIFF' && tag(u8, 8) === 'WAVE') return indexWav(buf, length);
    if (tag(u8, 0) === 'OggS') return indexOgg(buf, length);
    if (tag(u8, 4) === 'ftyp') return indexMp4(buf, length, tailStart);
  } catch {
    return null; // malformed index
  }
  const mp3 = indexMp3(buf, length);
  return mp3 && { duration: mp3.duration, slice: (b, startSec, endSec) => sliceMp3(b, mp3, startSec, endSec) };
}

export function downsampleAudioBufferSliceToPcm16(audioBuffer, startSample, endSample, targetRate = 16000) {
  const srcRate = audioBuffer.sampleRate;
  const numChannels = audioBuffer.numberOfChannels;
  const srcLen = Math.max(0, endSample - startSample);
  if (!srcLen || !numChannels || !Number.isFinite(srcRate) || srcRate <= 0) {
    return new Uint8Array(0);
  }

  const mono = new Float32Array(srcLen);
  const invCh = 1 / numChannels;
  for (let ch = 0; ch < numChannels; ch += 1) {
    const data = audioBuffer.getChannelData(ch);
    for (let i = 0; i < srcLen; i += 1) {
      mono[i] += data[startSample + i] * invCh;
    }
  }

  const ratio = srcRate / targetRate;
  const outLen = Math.max(1, Math.floor(srcLen / ratio));
  const pcm16 = new Int16Array(outLen);

  if (ratio >= 1) {
    for (let i = 0; i < outLen; i += 1) {
      const s0 = Math.floor(i * ratio);
      const s1 = Math.min(srcLen, Math.max(s0 + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = s0; j < s1; j += 1) sum += mono[j];
      const v = Math.max(-1, Math.min(1, sum / (s1 - s0)));
      pcm16[i] = v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
    }
  } else {
    for (let i = 0; i < outLen; i += 1) {
      const pos = i * ratio;
      const idx = Math.min(srcLen - 1, Math.floor(pos));
      const nextIdx = Math.min(srcLen - 1, idx + 1);
      const frac = pos - idx;
      const v = Math.max(-1, Math.min(1, mono[idx] + (mono[nextIdx] - mono[idx]) * frac));
      pcm16[i] = v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
    }
  }

  return new Uint8Array(pcm16.buffer);
}
