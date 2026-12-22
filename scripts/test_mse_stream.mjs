// Self-check for MSE segment streaming in extension/offscreen/offscreen.js:
// contiguous segments must reach the server as one stream (one seek, one flush),
// not as isolated seek+flush windows that cut words at every segment boundary,
// and a quiet gap between top-ups must not cut the window either.
// Run: node scripts/test_mse_stream.mjs
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';

let ackFlush = true;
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
      if (sent.at(-1) !== 'pcm') sent.push('pcm');
      return;
    }
    const msg = JSON.parse(data);
    if (msg.type === 'config') return;
    sent.push(msg.type === 'flush' ? (msg.keepTail ? 'flush-keep' : 'flush') : msg.playheadSec !== undefined ? `playhead@${msg.playheadSec}` : `${msg.type}@${msg.currentTime}`);
    if (msg.type === 'flush' && !ackFlush) return; // slow server: no ack yet
    if (msg.type === 'flush') setTimeout(() => this.onmessage?.({ data: '{"type":"flushed"}' }), 0);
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
  .concat('\nvar BrowserEngine = null, deleteModel = null, downloadModel = null, addRange, downsampleAudioBufferSliceToPcm16, indexMp3, nextSlice, sliceMp3;');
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

console.log('MSE-STREAM-OK');
