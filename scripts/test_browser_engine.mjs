// Checks the in-browser engine's VAD/chunking and protocol with a stub transcriber.
// Run: node scripts/test_browser_engine.mjs
import assert from 'node:assert/strict';
import { BrowserEngine, SAMPLE_RATE, MAX_CHUNK_SEC } from '../extension/offscreen/browser-engine.js';

const sec = (s) => Math.round(s * SAMPLE_RATE);
const silence = (s) => Int16Array.from({ length: sec(s) }, () => Math.round((Math.random() - 0.5) * 60)); // rms ~0.0005
const speech = (s) => Int16Array.from({ length: sec(s) }, (_, i) => {
  const t = i / SAMPLE_RATE;
  return Math.round(8000 * Math.sin(2 * Math.PI * 220 * t) * (0.6 + 0.4 * Math.abs(Math.sin(2 * Math.PI * 3 * t))));
});

async function makeEngine({ delayMs = 0, words } = {}) {
  const calls = [];
  const opts = [];
  const engine = new BrowserEngine({
    transcribe: async (samples, o) => {
      calls.push(samples.length / SAMPLE_RATE);
      opts.push(o);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return { text: 'hello brave new world', words };
    }
  });
  const messages = [];
  engine.onmessage = (e) => messages.push(JSON.parse(e.data));
  await new Promise((r) => { engine.onopen = r; });
  engine.send(JSON.stringify({ type: 'config', silenceCommitMs: 650, maxWindowSec: 22 }));
  engine.send(JSON.stringify({ type: 'mediaSync', currentTime: 100, paused: false, playbackRate: 1 }));
  // Stream in 100 ms frames like the AudioWorklet does.
  const stream = (pcm) => {
    for (let off = 0; off < pcm.length; off += 1600) engine.send(pcm.slice(off, off + 1600).buffer);
  };
  const settle = async () => {
    await engine.whenIdle();
    await new Promise((r) => setTimeout(r, 5));
  };
  const subtitles = () => messages.filter((m) => m.type === 'subtitle');
  return { engine, messages, calls, opts, stream, settle, subtitles };
}

// ready on open
{
  const { messages, settle } = await makeEngine();
  await settle();
  assert.equal(messages[0].type, 'ready');
  assert.equal(messages[0].backend, 'browser');
}

// silence produces nothing
{
  const { stream, settle, subtitles, calls } = await makeEngine();
  stream(silence(6));
  await settle();
  assert.equal(subtitles().length, 0);
  assert.equal(calls.length, 0);
}

// speech burst + pause commits once, anchored to media time
{
  const { stream, settle, subtitles } = await makeEngine();
  stream(silence(1));
  stream(speech(2));
  stream(silence(1.5));
  await settle();
  const subs = subtitles();
  assert.equal(subs.length, 1);
  const [s] = subs;
  assert.ok(Math.abs(s.startSec - 101) <= 0.11, `startSec ${s.startSec}`);
  assert.ok(s.endSec >= 103 && s.endSec <= 103.3, `endSec ${s.endSec}`);
  assert.equal(s.isFinal, true);
  assert.equal(s.engine, 'browser');
  assert.equal(s.words.length, 4);
  assert.equal(s.words[0].start, s.startSec);
  assert.equal(s.words.at(-1).end, s.endSec);
  assert.ok(s.audioSec > 2 && s.audioSec < 2.3);
  assert.ok(s.latencyMs >= 0);
}

// model word timestamps are used (chunk-relative -> media time); language/mode reach the model
{
  const words = [{ text: 'hello', start: 0.2, end: 0.5 }, { text: 'world', start: 0.9, end: 1.4 }];
  const { stream, settle, subtitles, opts, engine } = await makeEngine({ words });
  engine.send(JSON.stringify({ type: 'config', language: 'fr', mode: 'clean' }));
  stream(silence(1));
  stream(speech(2));
  stream(silence(1.5));
  await settle();
  const [s] = subtitles();
  assert.deepEqual(opts.at(-1), { language: 'fr', mode: 'clean' });
  assert.deepEqual(s.words.map((w) => w.text), ['hello', 'world']);
  assert.ok(Math.abs(s.words[0].start - (s.startSec)) < 1e-9 && Math.abs(s.words[0].start - 101.2) <= 0.11, `start ${s.words[0].start}`);
  assert.ok(Math.abs(s.words[1].end - s.words[0].start - 1.2) < 0.002);
  engine.send(JSON.stringify({ type: 'config', language: 'auto', mode: 'bogus' }));
  stream(speech(2));
  stream(silence(1.5));
  await settle();
  assert.deepEqual(opts.at(-1), { language: null, mode: null });
}

// 40 s of continuous speech is split into contiguous chunks <= 28 s
{
  const { stream, settle, subtitles, calls, engine } = await makeEngine();
  stream(speech(40));
  engine.send(JSON.stringify({ type: 'flush' }));
  await settle();
  assert.ok(calls.length >= 2, `chunks ${calls}`);
  assert.ok(calls.every((d) => d <= MAX_CHUNK_SEC), `chunks ${calls}`);
  assert.ok(Math.abs(calls.reduce((a, b) => a + b, 0) - 40) < 0.11, `total ${calls}`);
  const subs = subtitles();
  for (let i = 1; i < subs.length; i += 1) {
    assert.ok(Math.abs(subs[i].startSec - (subs[i - 1].startSec + subs[i - 1].audioSec)) < 0.02, 'chunks are contiguous');
  }
  assert.ok(Math.abs(subs[0].startSec - 100) < 0.01);
}

// studio mode: chunks of ~studioChunkSec
{
  const { stream, settle, calls, engine } = await makeEngine();
  engine.send(JSON.stringify({ type: 'config', studioMode: true, studioChunkSec: 10 }));
  stream(speech(25));
  await settle();
  assert.ok(calls.length === 2 && calls.every((d) => d > 7 && d <= 10), `studio chunks ${calls}`);
}

// buffer mode, between top-ups: no audio arrives, but playback nearing the received end
// shrinks the chunk target, so a playhead update alone commits the due chunk
{
  const { stream, settle, calls, engine } = await makeEngine();
  engine.send(JSON.stringify({ type: 'config', studioMode: true }));
  engine.send(JSON.stringify({ type: 'mediaSync', playheadSec: 70 })); // audio starts at 100
  stream(speech(20)); // 50 s ahead: target 28 s, nothing due
  await settle();
  assert.equal(calls.length, 0, `committed too early: ${calls}`);
  engine.send(JSON.stringify({ type: 'mediaSync', playheadSec: 105 })); // 15 s ahead: target 12 s
  await settle();
  assert.equal(calls.length, 1, 'playhead update did not commit the due chunk');
}

// flush finalizes pending audio, then replies flushed
{
  const { stream, settle, messages, calls, engine } = await makeEngine({ delayMs: 50 });
  stream(speech(1.5));
  assert.equal(calls.length, 0);
  engine.send(JSON.stringify({ type: 'flush' }));
  await settle();
  const types = messages.map((m) => m.type);
  assert.deepEqual(types.slice(-2), ['subtitle', 'flushed']);
  assert.equal(calls.length, 1);
}

// flush with keepTail commits all but the last <= 2.5 s; the next audio continues that tail
{
  const { stream, settle, messages, calls, engine } = await makeEngine();
  engine.send(JSON.stringify({ type: 'config', studioMode: true, studioChunkSec: 30 }));
  stream(speech(1.5));
  engine.send(JSON.stringify({ type: 'flush', keepTail: true }));
  await settle();
  assert.equal(calls.length, 0, 'a short window is kept whole');
  stream(speech(8.5));
  engine.send(JSON.stringify({ type: 'flush', keepTail: true }));
  await settle();
  assert.equal(messages.at(-1).type, 'flushed');
  assert.ok(calls.length === 1 && calls[0] >= 7.5 && calls[0] < 9, `head ${calls}`);
  stream(speech(2));
  engine.send(JSON.stringify({ type: 'flush' }));
  await settle();
  assert.ok(Math.abs(calls.reduce((a, b) => a + b, 0) - 12) < 0.11, `tail continued: ${calls}`);
}

console.log('test_browser_engine: all checks passed');
