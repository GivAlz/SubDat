// Self-check for MSE segment streaming in extension/offscreen/offscreen.js:
// contiguous segments must reach the server as one stream (one seek, one flush),
// not as isolated seek+flush windows that cut words at every segment boundary,
// and a quiet gap between top-ups must not cut the window either.
// Run: node scripts/test_mse_stream.mjs
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';

let ackFlush = true;
let asrSpeed = 0; // > 0: like the native server, queue everything at once and transcribe it at this speed
let asrFreeAt = 0; // when the audio queued so far is transcribed
const sent = []; // control messages the fake server received (PCM frames as 'pcm')
const swMessages = [];
let listener = null;

class FakeWebSocket {
  static OPEN = 1;
  constructor() {
    this.readyState = 1;
    this.bufferedAmount = 0;
    setTimeout(() => this.onopen?.(), 0);
  }
  send(data) {
    if (typeof data !== 'string') {
      if (asrSpeed) asrFreeAt = Math.max(asrFreeAt, performance.now()) + (data.byteLength / 32 / asrSpeed);
      if (sent.at(-1) !== 'pcm') sent.push('pcm');
      return;
    }
    const msg = JSON.parse(data);
    if (msg.type === 'config') return;
    sent.push(msg.type === 'flush' ? (msg.keepTail ? 'flush-keep' : 'flush') : msg.playheadSec !== undefined ? `playhead@${msg.playheadSec}` : `${msg.type}@${msg.currentTime}`);
    if (msg.type === 'flush' && !ackFlush) return; // slow server: no ack yet
    if (msg.type === 'flush') setTimeout(() => this.onmessage?.({ data: '{"type":"flushed"}' }), asrSpeed ? Math.max(0, asrFreeAt - performance.now()) : 0);
  }
  close() {}
}

const ctx = {
  WebSocket: FakeWebSocket,
  chrome: {
    runtime: {
      onMessage: { addListener: (fn) => { listener = fn; } },
      sendMessage: async (m) => { swMessages.push(m); }
    }
  },
  atob: (b) => Buffer.from(b, 'base64').toString('binary'),
  setTimeout, clearTimeout, performance, Promise, console
};
ctx.globalThis = ctx;
Object.assign(ctx, await import('../extension/offscreen/plain-file.js')); // offscreen.js's own imports are stripped below
vm.createContext(ctx);
// offscreen.js is an ES module (imports the browser engine); this test only drives the native WebSocket path.
const offscreenSrc = fs.readFileSync(new URL('../extension/offscreen/offscreen.js', import.meta.url), 'utf8')
  .replace(/^import .*$/gm, '')
  .concat('\nvar BrowserEngine = class {}, deleteModel = null, downloadModel = null, addRange, downsampleAudioBufferSliceToPcm16, indexMp3, nextSlice, sliceMp3;');
vm.runInContext(offscreenSrc, ctx);

const call = (message) => new Promise((resolve) => listener({ target: 'offscreen', ...message }, {}, resolve));
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const pcm = (sec) => Buffer.alloc(Math.round(sec * 32000)).toString('base64');
const segment = (startSec, durationSec) =>
  call({ type: 'OFFSCREEN_MSE_SEGMENT', startSec, durationSec, pcmBase64: pcm(durationSec) });

await call({ type: 'OFFSCREEN_START_MSE', tabId: 7, config: { serverUrl: 'ws://127.0.0.1:1', engine: 'native' } });
await tick(5);

// Three contiguous 2 s segments (the third 40 ms late, like AAC decode padding), then a jump.
await segment(10, 2);
await segment(12, 2);
await segment(14.04, 2);
await segment(30, 2);
await tick(50);

assert.deepEqual(sent, [
  'seek@10', 'pcm', 'mediaSync@12', 'pcm', 'mediaSync@14.04', 'pcm',
  'flush', // discontinuity: commit the 10-16 s run before jumping
  'seek@30', 'pcm'
]);
const done = () => swMessages.filter((m) => m.type === 'OFFSCREEN_MSE_SEGMENT_DONE').map((m) => m.startSec);
assert.deepEqual(done(), [10, 12, 14.04], 'run marked covered only after its flush');

// The player goes quiet: the idle timer (segment length + 2 s) commits the open run.
await tick(4100);
assert.equal(sent.at(-1), 'flush');
assert.deepEqual(done(), [10, 12, 14.04, 30]);

// Buffer mode forwards the video position only as playheadSec (the server sizes chunks by
// the lead over it), never as currentTime, which would re-anchor the streamed timeline.
await call({ type: 'OFFSCREEN_MEDIA_SYNC', currentTime: 31.5, paused: false, playbackRate: 1 });
assert.equal(sent.at(-1), 'playhead@31.5');

// Far ahead of playback (a delayed live stream topped up in bursts): a quiet gap between appends
// must not commit a short chunk; once playback gets near, all but the run's last words are
// committed, and the next top-up continues those in the same window (no seek, no cut word).
await segment(80, 2);
await segment(82, 2);
await tick(4100);
assert.equal(sent.at(-1), 'pcm', '50 s ahead of the playhead: keep the window open');
await call({ type: 'OFFSCREEN_MEDIA_SYNC', currentTime: 60, paused: false, playbackRate: 1 });
await tick(1100);
assert.equal(sent.at(-1), 'flush-keep', 'playback 24 s from the end of the run: commit its head');
await segment(84, 2);
assert.deepEqual(sent.slice(-2), ['mediaSync@84', 'pcm'], 'the next top-up continues the window');
await tick(4100);
assert.equal(sent.at(-1), 'flush-keep');
assert.deepEqual(done(), [10, 12, 14.04, 30, 80], 'segments in the open tail (last 3 s) are not covered yet');
// Playback about to reach the open tail: commit it.
await call({ type: 'OFFSCREEN_MEDIA_SYNC', currentTime: 81, paused: false, playbackRate: 1 });
await tick(1100);
assert.equal(sent.at(-1), 'flush');
assert.deepEqual(done(), [10, 12, 14.04, 30, 80, 82, 84]);

// A flush the server has not acked (still transcribing: a slow machine) must not mark its audio
// covered, or the panel says "Done" while text is still missing.
ackFlush = false;
await segment(200, 2);
await call({ type: 'OFFSCREEN_MEDIA_SYNC', currentTime: 199, paused: false, playbackRate: 1 });
await tick(4100);
assert.equal(sent.at(-1), 'flush');
assert.ok(!done().includes(200), 'unacked flush: not covered');

// A plain audio file (podcast): the server queues whatever it is sent, so the extension must not send the
// whole file ahead. A seek has to be served next, not after everything queued before it.
{
  const RATE = 8000;
  const SEC = 1710;
  const wav = new Uint8Array(44 + SEC * RATE); // 8-bit mono
  const dv = new DataView(wav.buffer);
  wav.set(Buffer.from('RIFF'), 0); dv.setUint32(4, wav.length - 8, true); wav.set(Buffer.from('WAVEfmt '), 8);
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, RATE, true);
  dv.setUint32(28, RATE, true); dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
  wav.set(Buffer.from('data'), 36); dv.setUint32(40, SEC * RATE, true);
  ctx.fetch = async () => new Response(wav, { headers: { 'content-length': String(wav.length) } });
  ctx.AbortController = AbortController;
  ctx.AudioContext = class {
    async decodeAudioData(b) {
      const length = b.byteLength - 44;
      return { length, sampleRate: RATE, numberOfChannels: 1, getChannelData: () => new Float32Array(length) };
    }
    async close() {}
  };
  const sync = (currentTime) => call({ type: 'OFFSCREEN_MEDIA_SYNC', currentTime, paused: true, playbackRate: 1 });
  const until = async (cond, what) => {
    for (const end = performance.now() + 20000; !cond();) { assert.ok(performance.now() < end, `timeout: ${what}`); await tick(5); }
  };
  const start = (startSec) => call({ type: 'OFFSCREEN_START_MSE', tabId: 7, config: { serverUrl: 'ws://127.0.0.1:1', engine: 'native' }, plainFileUrl: 'http://x/a.wav', startSec });
  asrSpeed = 200; ackFlush = true; asrFreeAt = 0;
  // Stopped while the server still transcribes: the next session must not be stuck.
  await start(0);
  await until(() => sent.includes('seek@0'), 'the start');
  await tick(100);
  sent.length = 0; swMessages.length = 0;
  await start(300); // mid-episode: begins at the playhead
  await until(() => sent.some((m) => m.startsWith('seek@')), 'the second session');
  assert.equal(sent.find((m) => m.startsWith('seek@')), 'seek@300');

  await tick(300);
  const queued = (asrFreeAt - performance.now()) / 1000 * asrSpeed;
  assert.ok(queued < 60, `at most a few slices wait on the server, got ${Math.round(queued)} s`);
  await sync(1500); await sync(600); await sync(1200); // jumping around: only where it ends counts
  const t0 = performance.now();
  await until(() => sent.includes('seek@1200'), 'seek@1200');
  assert.ok((performance.now() - t0) / 1000 * asrSpeed < 100, 'the seek is served after what was in flight');
  assert.ok(!sent.includes('seek@1500') && !sent.includes('seek@600'), `only the last seek: ${sent.filter((m) => m.startsWith('seek'))}`);

  // Then to the end, then the gaps; everything covered, nothing sent twice but the 2 s edge pads.
  await until(() => swMessages.filter((m) => m.type === 'OFFSCREEN_MSE_SEGMENT_DONE').reduce((d, m) => ctx.addRange(d, m.startSec, m.startSec + m.durationSec), []).some(([a, b]) => a < 0.1 && b > SEC - 0.1), 'the whole file');
  const total = swMessages.filter((m) => m.type === 'OFFSCREEN_MSE_SEGMENT_DONE').reduce((n, m) => n + m.durationSec, 0);
  assert.ok(total < SEC + 15, `no audio transcribed twice: ${total} s`);
  // Back to a finished part: nothing to do.
  const n = sent.filter((m) => m.startsWith('seek@')).length;
  await sync(300);
  await tick(300);
  assert.equal(sent.filter((m) => m.startsWith('seek@')).length, n);
}

console.log('MSE-STREAM-OK');
process.exit(0);
