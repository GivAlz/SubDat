// Self-check for extension/content/mse-hook.js: a media unit appended in several chunks, the way
// YouTube appends each ~10 s WebM/Opus Cluster (captured live: a 16-128 KiB first chunk that
// starts with the Cluster ID, then 16 KiB continuations starting mid-SimpleBlock, then an odd
// tail), must be kept and posted whole. Runs the hook in a vm with fake MSE classes.
// node scripts/test_mse_chunked.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const HOOK = fs.readFileSync(new URL('../extension/content/mse-hook.js', import.meta.url), 'utf8');

// ---------------- byte builders ----------------

const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
let seed = 7;
const noise = (n) => Uint8Array.from({ length: n }, () => (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24);

// EBML element; size as a 4-byte vint, or unknown (live WebM).
const ebml = (id, payload, unknown = false) =>
  cat(Uint8Array.from(id), Uint8Array.from(unknown ? [0x01, 255, 255, 255, 255, 255, 255, 255] : [0x10 | (payload.length >>> 24), ...u32(payload.length).slice(1)]), payload);
const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function webmInit({ encrypted = false } = {}) {
  const encryption = encrypted
    ? ebml([0x6d, 0x80], ebml([0x62, 0x40], ebml([0x50, 0x35], new Uint8Array(0))))
    : new Uint8Array(0);
  return cat(
    ebml([0x1a, 0x45, 0xdf, 0xa3], ebml([0x42, 0x82], ascii('webm'))),
    ebml([0x18, 0x53, 0x80, 0x67], cat(
      ebml([0x15, 0x49, 0xa9, 0x66], ebml([0x2a, 0xd7, 0xb1], Uint8Array.from(u32(1000000)))),
      ebml([0x16, 0x54, 0xae, 0x6b], ebml([0xae], cat(ebml([0x86], ascii('A_OPUS')), encryption)))
    ), true)
  );
}

// ~160 KB Cluster like YouTube's: Timecode + SimpleBlocks of codec-looking noise.
function cluster(timecodeMs, { unknownSize = false, blocks = 160 } = {}) {
  const body = [ebml([0xe7], Uint8Array.from(u32(timecodeMs)))];
  for (let i = 0; i < blocks; i += 1) body.push(ebml([0xa3], noise(1000)));
  return ebml([0x1f, 0x43, 0xb6, 0x75], cat(...body), unknownSize);
}

const box = (type, ...payload) => {
  const body = cat(...payload);
  return cat(Uint8Array.from(u32(body.length + 8)), ascii(type), body);
};
const full = (version, ...fields) => Uint8Array.from([version, 0, 0, 0, ...fields.flat()]);

// ftyp + moov with one audio trak (track `id`, timescale 48000); mvex/trex when `trex`.
const mp4Init = (id = 1, trex = false) => cat(
  box('ftyp', ascii('iso6'), Uint8Array.from(u32(0)), ascii('iso6')),
  box('moov', box('trak',
    box('tkhd', full(0, u32(0), u32(0), u32(id), new Array(68).fill(0))),
    box('mdia',
      box('mdhd', full(0, u32(0), u32(0), u32(48000), u32(0), [0x55, 0xc4], [0, 0])),
      box('hdlr', full(0, u32(0), [...ascii('soun')], new Array(13).fill(0))))),
    ...(trex ? [box('mvex', box('trex', full(0, u32(id), u32(1), u32(0), u32(0), u32(0))))] : []))
);
// moof (mfhd, traf: tfhd track `id`, tfdt v1) + a 100 KB mdat.
const mp4Fragment = (seq, decodeTime, id = 1) => cat(
  box('moof',
    box('mfhd', full(0, u32(seq))),
    box('traf', box('tfhd', full(0, u32(id))), box('tfdt', full(1, u32(0), u32(decodeTime))))),
  box('mdat', noise(100000))
);

// YouTube's pattern: first chunk, then 16 KiB continuations, the tail whatever is left.
function chunks(bytes, first = 16384) {
  const out = [bytes.subarray(0, first)];
  for (let o = first; o < bytes.length; o += 16384) out.push(bytes.subarray(o, o + 16384));
  return out;
}

// ---------------- fake page + MSE ----------------

function setup() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const posts = [];
  const listeners = {};
  const videos = [];

  class FakeSourceBuffer extends EventTarget {
    constructor() {
      super();
      this.ranges = [];
      this.timestampOffset = 0;
      this.updating = false;
      this.nextEnd = null; // buffered end after the pending append (set by the test)
    }
    get buffered() {
      const r = this.ranges;
      return { length: r.length, start: (i) => r[i][0], end: (i) => r[i][1] };
    }
    appendBuffer() {
      this.updating = true;
      const [start, end] = this.nextEnd ?? [];
      queueMicrotask(() => {
        if (end !== undefined) {
          const hit = this.ranges.find((r) => r[1] >= start - 0.05 && r[0] <= end);
          if (hit) hit[1] = Math.max(hit[1], end);
          else this.ranges.push([start, end]);
        }
        this.updating = false;
        this.dispatchEvent(new Event('updateend'));
      });
    }
    abort() {}
    remove() {}
  }
  class FakeMediaSource {
    constructor() {
      this.duration = NaN;
      this.readyState = 'open';
    }
    addSourceBuffer() {
      return new FakeSourceBuffer();
    }
  }

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=x' },
    MediaSource: FakeMediaSource,
    SourceBuffer: FakeSourceBuffer,
    document: { querySelectorAll: () => videos },
    performance,
    queueMicrotask,
    setTimeout: (fn, ms) => {
      timers.set(nextId, { at: now + ms, fn });
      return nextId++;
    },
    clearTimeout: (id) => timers.delete(id),
    addEventListener: (type, fn) => (listeners[type] ||= []).push(fn),
    postMessage: (msg) => posts.push(msg)
  };
  win.window = win;
  win.top = win;
  vm.createContext(win);
  vm.runInContext(HOOK, win);
  const self = vm.runInContext('window', win); // the context's global proxy, not `win`

  const tick = (ms) => {
    now += ms;
    for (const [id, t] of [...timers]) {
      if (t.at <= now) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  const send = (type, extra = {}) =>
    listeners.message.forEach((fn) => fn({ source: self, data: { source: 'subdat-ext', type, ...extra } }));
  const append = (sb, bytes, range = null) =>
    new Promise((resolve) => {
      sb.nextEnd = range;
      sb.addEventListener('updateend', resolve, { once: true });
      sb.appendBuffer(bytes);
    });
  // Appends `unit` as YouTube does; buffered grows chunk by chunk over [startSec, startSec + dur].
  const appendUnit = async (sb, unit, startSec, dur = 10, first = 16384) => {
    const parts = chunks(unit, first);
    let done = 0;
    for (const p of parts) {
      done += p.length;
      await append(sb, p, [startSec, startSec + (dur * done) / unit.length]);
    }
  };
  const segments = () => posts.filter((m) => m.type === 'MSE_SEGMENT');
  return { win, ms: new FakeMediaSource(), videos, posts, tick, send, append, appendUnit, segments };
}

// Posted media bytes (after the init) equal `expected`.
function assertSegment(seg, init, expected, startSec, label) {
  const bytes = new Uint8Array(seg.initAndMediaBuffer);
  assert.equal(seg.startSec, startSec, `${label}: startSec`);
  assert.equal(bytes.length, init.length + expected.length, `${label}: ${bytes.length - init.length} of ${expected.length} media bytes`);
  assert.deepEqual(bytes.subarray(0, init.length), init, `${label}: init bytes`);
  assert.ok(Buffer.from(bytes.subarray(init.length)).equals(Buffer.from(expected)), `${label}: media bytes`);
}

// ---------------- cases ----------------

const WEBM = 'audio/webm; codecs="opus"';

{
  // (a) YouTube WebM/Opus: 3 clusters, each 16 KiB / 128 KiB first chunk + 16 KiB continuations + odd tail.
  const t = setup();
  const sb = t.ms.addSourceBuffer(WEBM);
  const init = webmInit();
  t.send('MSE_START', { fromTime: 0 });
  await t.append(sb, init);
  const clusters = [cluster(0), cluster(10000), cluster(20000)];
  assert.ok(clusters[0].length > 131072 + 16384 && clusters[0].length % 16384 !== 0, 'fixture: odd tail');
  for (let i = 0; i < clusters.length; i += 1) {
    await t.appendUnit(sb, clusters[i], 10 * i, 10, i === 1 ? 131072 : 16384);
    assert.equal(t.segments().length, i + 1, `(a) cluster ${i} posted as soon as its last chunk is appended`);
  }
  t.segments().forEach((s, i) => assertSegment(s, init, clusters[i], 10 * i, `(a) cluster ${i}`));
  t.tick(60000);
  assert.equal(t.segments().length, 3, '(a) no duplicate post');
  console.log('ok (a) chunked WebM clusters posted whole');
}

{
  // (b) Unknown-size cluster (live WebM): open until the next cluster starts, or idle.
  const t = setup();
  const sb = t.ms.addSourceBuffer(WEBM);
  const init = webmInit();
  t.send('MSE_START', { fromTime: 0 });
  await t.append(sb, init);
  const c0 = cluster(0, { unknownSize: true });
  const c1 = cluster(10000, { unknownSize: true });
  await t.appendUnit(sb, c0, 0);
  assert.equal(t.segments().length, 0, '(b) unknown size: still open');
  await t.appendUnit(sb, c1, 10);
  assert.equal(t.segments().length, 1, '(b) next cluster closes the previous one');
  assertSegment(t.segments()[0], init, c0, 0, '(b) cluster 0');
  t.tick(500);
  assert.equal(t.segments().length, 1, '(b) not closed while appends may still come');
  t.tick(10000);
  assert.equal(t.segments().length, 2, '(b) idle closes the last cluster');
  assertSegment(t.segments()[1], init, c1, 10, '(b) cluster 1');
  console.log('ok (b) unknown-size clusters: next cluster / idle finalize');
}

{
  // (c) A cluster appended in one piece is posted at its updateend, as before.
  const t = setup();
  const sb = t.ms.addSourceBuffer(WEBM);
  const init = webmInit();
  t.send('MSE_START', { fromTime: 0 });
  await t.append(sb, init);
  const c0 = cluster(0, { blocks: 20 });
  await t.append(sb, c0, [0, 10]);
  assert.equal(t.segments().length, 1, '(c) posted without waiting');
  assertSegment(t.segments()[0], init, c0, 0, '(c)');
  console.log('ok (c) whole cluster in one append');
}

{
  // (d) fMP4 fragments with the mdat split across appends; the first one in the same append as
  // the init (moofOffset slicing).
  const t = setup();
  const sb = t.ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const init = mp4Init();
  const f0 = mp4Fragment(1, 0);
  const f1 = mp4Fragment(2, 480000);
  t.send('MSE_START', { fromTime: 0 });
  const first = cat(init, f0);
  await t.appendUnit(sb, first, 0, 10);
  await t.appendUnit(sb, f1, 10, 10);
  assert.equal(t.segments().length, 2, '(d) two fragments');
  assertSegment(t.segments()[0], init, f0, 0, '(d) fragment 0 (init + moof in one append)');
  assertSegment(t.segments()[1], init, f1, 10, '(d) fragment 1');
  console.log('ok (d) fMP4 fragments with a split mdat');
}

{
  // (e) Streaming off while appending, then MSE_START replays whole segments; an unknown-size
  // cluster still open at MSE_START is posted once it closes.
  const t = setup();
  const sb = t.ms.addSourceBuffer(WEBM);
  const init = webmInit();
  await t.append(sb, init);
  const c0 = cluster(0);
  const c1 = cluster(10000);
  const c2 = cluster(20000, { unknownSize: true });
  await t.appendUnit(sb, c0, 0);
  await t.appendUnit(sb, c1, 10, 10, 131072);
  await t.appendUnit(sb, c2, 20);
  assert.equal(t.segments().length, 0, '(e) nothing posted while not streaming');
  t.send('MSE_START', { fromTime: 0 });
  assert.equal(t.segments().length, 2, '(e) replayed closed segments');
  assertSegment(t.segments()[0], init, c0, 0, '(e) replay 0');
  assertSegment(t.segments()[1], init, c1, 10, '(e) replay 1');
  t.tick(10000);
  assert.equal(t.segments().length, 3, '(e) the open cluster posted when it closes');
  assertSegment(t.segments()[2], init, c2, 20, '(e) cluster 2');
  t.send('MSE_STOP');
  t.send('MSE_START', { fromTime: 0 });
  assert.equal(t.segments().length, 6, '(e) second replay');
  assertSegment(t.segments()[5], init, c2, 20, '(e) replay 2');
  console.log('ok (e) MSE_START replays whole segments');
}

{
  // (f) Encrypted: nothing kept, nothing posted.
  const t = setup();
  const sb = t.ms.addSourceBuffer(WEBM);
  t.send('MSE_START', { fromTime: 0 });
  await t.append(sb, webmInit({ encrypted: true }));
  await t.appendUnit(sb, cluster(0), 0);
  t.tick(60000);
  t.send('MSE_START', { fromTime: 0 });
  assert.equal(t.segments().length, 0, '(f) ContentEncryption init');

  // DRM shows up (video.mediaKeys) while a cluster is half appended.
  const u = setup();
  const sb2 = u.ms.addSourceBuffer(WEBM);
  u.send('MSE_START', { fromTime: 0 });
  await u.append(sb2, webmInit());
  const c0 = cluster(0);
  const parts = chunks(c0);
  await u.append(sb2, parts[0], [0, 1]);
  u.videos.push({ mediaKeys: {} });
  for (const p of parts.slice(1)) await u.append(sb2, p, [0, 10]);
  u.tick(60000);
  u.send('MSE_START', { fromTime: 0 });
  assert.equal(u.segments().length, 0, '(f) DRM detected mid-cluster');
  console.log('ok (f) encrypted: nothing kept');
}

{
  // (g) abort() mid-cluster (YouTube seeks): the part appended so far is kept, the cluster
  // after the abort starts a new segment.
  const t = setup();
  const sb = t.ms.addSourceBuffer(WEBM);
  const init = webmInit();
  t.send('MSE_START', { fromTime: 0 });
  await t.append(sb, init);
  const c0 = cluster(0);
  const parts = chunks(c0);
  for (const p of parts.slice(0, 3)) await t.append(sb, p, [0, 3]);
  sb.abort();
  assert.equal(t.segments().length, 1, '(g) abort closes the open cluster');
  assertSegment(t.segments()[0], init, c0.subarray(0, 3 * 16384), 0, '(g) partial cluster');
  const c5 = cluster(50000);
  await t.appendUnit(sb, c5, 50);
  assertSegment(t.segments()[1], init, c5, 50, '(g) cluster after the seek');
  console.log('ok (g) abort mid-cluster');
}

{
  // (h) A new media is a new MediaSource (YouTube: pre-roll ad, then the video in the same
  // <video>), never a duration change: a live stream's duration grows or is Infinity on one
  // MediaSource. The new one drops the previous media's audio and tells the overlay once.
  const t = setup();
  const sb = t.ms.addSourceBuffer(WEBM);
  const init = webmInit();
  t.send('MSE_START', { fromTime: 0 });
  await t.append(sb, init);
  for (let i = 0; i < 3; i += 1) {
    t.ms.duration = 10 * (i + 1); // live edge, growing
    await t.append(sb, cluster(10000 * i, { blocks: 20 }), [10 * i, 10 * (i + 1)]);
  }
  t.ms.duration = Infinity;
  await t.append(sb, cluster(30000, { blocks: 20 }), [30, 40]);
  const changed = () => t.posts.filter((m) => m.type === 'MSE_MEDIA_CHANGED').length;
  assert.equal(changed(), 0, '(h) growing / Infinity duration on one MediaSource: same media');
  assert.equal(t.segments().length, 4, '(h) live clusters posted');

  const ms2 = new t.win.MediaSource();
  const sb2 = ms2.addSourceBuffer(WEBM);
  assert.equal(changed(), 1, '(h) new MediaSource: MSE_MEDIA_CHANGED');
  ms2.addSourceBuffer(WEBM);
  assert.equal(changed(), 1, '(h) a second SourceBuffer on it: still the same media');
  await t.append(sb2, init);
  const v0 = cluster(0, { blocks: 20 });
  await t.append(sb2, v0, [0, 10]);
  t.send('MSE_STOP');
  t.send('MSE_START', { fromTime: 0 });
  const replay = t.segments().slice(5);
  assert.equal(replay.length, 1, '(h) replay holds only the new media');
  assertSegment(replay[0], init, v0, 0, '(h) new media');
  console.log('ok (h) new media = new MediaSource, not a live duration change');
}

{
  // (i) RaiPlay Sound: the only track is numbered 0 (tkhd, trex, tfhd). decodeAudioData rejects
  // that, so the posted copy carries track 1 everywhere; the timing and the audio bytes are kept.
  const t = setup();
  const sb = t.ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const f0 = mp4Fragment(1, 0, 0);
  const f1 = mp4Fragment(2, 480000, 0);
  t.send('MSE_START', { fromTime: 0 });
  await t.append(sb, cat(mp4Init(0, true), f0), [0, 10]);
  await t.append(sb, f1, [10, 20]);
  assert.equal(t.segments().length, 2, '(i) two fragments');
  // Expected: the headers of the same fragment built as track 1, the original 100 KB mdat payload.
  const renumbered = (frag, seq, decodeTime) =>
    cat(mp4Fragment(seq, decodeTime, 1).subarray(0, -100000), frag.subarray(-100000));
  assertSegment(t.segments()[0], mp4Init(1, true), renumbered(f0, 1, 0), 0, '(i) fragment 0 (init + moof in one append)');
  assertSegment(t.segments()[1], mp4Init(1, true), renumbered(f1, 2, 480000), 10, '(i) fragment 1');
  console.log('ok (i) track 0 renumbered to 1 for decodeAudioData');
}

{
  // (j) audioOnly flag on MSE_STATUS: true when only audio SourceBuffers exist, false once a video SourceBuffer is added.
  const t = setup();
  const sbAudio = t.ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  await t.append(sbAudio, mp4Init(1, true), [0, 10]);
  t.send('MSE_PROBE', { requestId: 1 });
  const statusAudioOnly = t.posts.find((m) => m.type === 'MSE_STATUS' && m.requestId === 1);
  assert.equal(statusAudioOnly?.available, true, '(j) audio-only MSE is available');
  assert.equal(statusAudioOnly?.audioOnly, true, '(j) audio-only MSE sets audioOnly=true');

  t.ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');
  t.send('MSE_PROBE', { requestId: 2 });
  const statusWithVideo = t.posts.find((m) => m.type === 'MSE_STATUS' && m.requestId === 2);
  assert.equal(statusWithVideo?.available, true, '(j) video+audio MSE is available');
  assert.equal(statusWithVideo?.audioOnly, false, '(j) video+audio MSE sets audioOnly=false');
  console.log('ok (j) audioOnly flag distinguishes audio-only MSE from video+audio MSE');
}

console.log('test_mse_chunked: all ok');
