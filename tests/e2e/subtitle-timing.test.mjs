// Subtitle timing: a cue must appear when its audio plays (video.currentTime), never early.
// Fixture: silence with four distinct-pitch beeps at known media times (fixtures/beeps).
// A fake ASR server on the mock site's /ws hears the beeps in the streamed PCM, names each
// one by its pitch, and stamps it with the native servers' timeline math
// (TranscriberSession.swift sampleToTimeSec + mediaSync/seek/reset rules).
// Live Transcribe is not covered: tabCapture needs a real action click (not headless).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WebSocketServer } from 'ws';
import {
  SITE_HOST,
  startMockServer,
  extensionCopyGranting,
  launchWithExtension,
  patchSettings,
  openPopup,
  waitFor
} from './helpers.mjs';

const BEEPS = [
  { n: 1, sec: 3.0, hz: 500 },
  { n: 2, sec: 7.5, hz: 900 },
  { n: 3, sec: 12.5, hz: 1300 },
  { n: 4, sec: 18.5, hz: 1700 }
];
// The overlay shows ASR cues CUE_LEAD_IN_SEC (0.30 s) before speech on purpose; the
// sampler polls every ~50 ms. Anything earlier than this is a timing bug.
const EARLIEST = -0.4;
const LATEST = 1.0;
const RATE = 16000;

// ---------------- fake ASR server (README "WebSocket / HTTP protocol") ----------------

function attachFakeAsr(httpServer) {
  const log = [];
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  wss.on('connection', (ws) => {
    const s = { total: 0, base: null, baseSample: 0, rate: 1, paused: false, tone: null, quiet: 0, frame: [], id: 0 };
    const send = (o) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(o));
    // TranscriberSession.swift sampleToTimeSec / rtsubs_server.c session_sample_to_sec
    const toSec = (sample) =>
      s.base === null ? sample / RATE : Math.max(0, s.base + ((sample - s.baseSample) / RATE) * s.rate);
    const finishTone = () => {
      const t = s.tone;
      s.tone = null;
      if (!t || t.n < RATE * 0.1) return;
      const hz = t.zc / 2 / (t.n / RATE);
      const beep = BEEPS.reduce((a, b) => (Math.abs(b.hz - hz) < Math.abs(a.hz - hz) ? b : a));
      const startSec = Math.round(t.startSec * 1000) / 1000;
      const endSec = Math.round(toSec(t.endSample) * 1000) / 1000;
      const text = `beep ${beep.n}`;
      log.push({ heard: text, hz: Math.round(hz), startSec, endSec });
      send({
        type: 'subtitle', id: ++s.id, text, confirmedText: text, liveText: '', tier: 'studio', modelTier: 'mock',
        isFinal: true, startSec, endSec, speakerId: 0, latencyMs: 1, audioSec: t.n / RATE,
        words: [
          { text: 'beep', start: startSec, end: startSec + 0.2, speakerId: 0 },
          { text: String(beep.n), start: startSec + 0.2, end: endSec, speakerId: 0 }
        ]
      });
    };
    const onFrame = (samples, startSample) => {
      let sq = 0;
      for (const v of samples) sq += v * v;
      const loud = Math.sqrt(sq / samples.length) > 0.05;
      if (loud) {
        if (!s.tone) s.tone = { startSec: toSec(startSample), endSample: 0, n: 0, zc: 0, prev: 0 };
        for (const v of samples) {
          if ((v >= 0) !== (s.tone.prev >= 0)) s.tone.zc += 1;
          s.tone.prev = v;
        }
        s.tone.n += samples.length;
        s.tone.endSample = startSample + samples.length;
        s.quiet = 0;
      } else if (s.tone && ++s.quiet >= 5) {
        finishTone();
      }
    };
    send({ type: 'ready', backend: 'mock', engine: 'mock', model: 'mock', qualityMode: 'nano' });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        for (let i = 0; i + 1 < data.length; i += 2) {
          s.frame.push(data.readInt16LE(i) / 32768);
          if (s.frame.length === 160) {
            onFrame(s.frame, s.total + 1 - 160);
            s.frame = [];
          }
          s.total += 1;
        }
        return;
      }
      const msg = JSON.parse(String(data));
      if (msg.type !== 'config') log.push(msg);
      if (msg.type === 'flush') {
        finishTone();
        send({ type: 'flushed' });
      } else if (msg.type === 'seek') {
        s.tone = null; // the window is dropped, not committed
        s.base = Math.max(0, msg.currentTime);
        s.baseSample = s.total;
      } else if (msg.type === 'reset') {
        Object.assign(s, { total: 0, base: null, baseSample: 0, rate: 1, paused: false, tone: null, frame: [] });
      } else if (msg.type === 'mediaSync' && !Number.isFinite(msg.playheadSec)) {
        const rate = Number.isFinite(msg.playbackRate) ? Math.max(0.25, Math.min(4, msg.playbackRate)) : s.rate;
        const t = Number.isFinite(msg.currentTime) ? Math.max(0, msg.currentTime) : null;
        if (t !== null && s.base !== null) msg.driftSec = +(toSec(s.total) - t).toFixed(4);
        const reanchor = msg.paused || s.base === null || s.paused || Math.abs(rate - s.rate) > 0.01 ||
          (t !== null && Math.abs(toSec(s.total) - t) > 0.6);
        s.paused = Boolean(msg.paused);
        s.rate = rate;
        if (t !== null && reanchor) {
          s.base = t;
          s.baseSample = s.total;
        }
      }
    });
  });
  return { log, close: () => wss.close() };
}

// ---------------- harness ----------------

let mock;
let asr;
const shared = {}; // (a) leaves its browser + cache for (d)
before(async () => {
  mock = await startMockServer();
  asr = attachFakeAsr(mock.server);
});
after(async () => {
  await shared.browser?.close(); // (d) filtered out or failed early
  asr.close();
  await mock.close();
});

const video = (page, fn, arg) => page.evaluate(fn, arg);

async function launch(extDir, query = '') {
  const { browser, worker } = await launchWithExtension(extDir);
  await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}`, language: 'en' });
  const page = await browser.newPage();
  await page.goto(`http://${SITE_HOST}:${mock.port}/beeps${query}`);
  await waitFor(() => video(page, () => {
    if (window.__mock?.error) throw new Error(`mock player: ${window.__mock.error}`);
    const v = document.querySelector('video');
    return !v.paused && v.currentTime > (window.__playerOffset || 0) + 0.3;
  }), 'beeps player to play');
  return { browser, worker, page };
}

async function pauseAt(page, t) {
  await video(page, async (to) => {
    const v = document.querySelector('video');
    v.pause();
    v.currentTime = to;
    await new Promise((r) => (v.seeking ? v.addEventListener('seeked', r, { once: true }) : r()));
  }, t);
}

const session = (worker) =>
  worker.evaluate(() => chrome.storage.session.get(['captureState', 'captureMode', 'transcript', 'lastError']));

// Clicks the popup's main button once it reads `label`, then waits for `mode` to be capturing.
async function clickPopup(ctx, label, mode) {
  await ctx.page.bringToFront();
  const popup = await openPopup(ctx.browser, ctx.worker);
  try {
    const text = () => popup.$eval('#toggle-btn', (b) => b.textContent.trim());
    await waitFor(async () => (await text()) === label, `popup "${label}"`, 15000).catch(async (err) => {
      throw new Error(`${err.message}; toggle="${await text()}"`);
    });
    await popup.click('#toggle-btn');
    await waitFor(async () => {
      const s = await session(ctx.worker);
      return mode ? s.captureState === 'capturing' && s.captureMode === mode : s.captureState === 'idle';
    }, `session ${mode || 'idle'}`);
  } finally {
    await popup.close();
  }
}

async function waitForCues(worker, count) {
  return waitFor(async () => {
    const s = await session(worker);
    const beeps = (s.transcript || []).filter((c) => /^beep \d$/.test(c.text));
    return beeps.length >= count ? beeps : null;
  }, `${count} beep cues`, 45000).catch(async (err) => {
    const s = await session(worker);
    throw new Error(`${err.message}; cues=[${cueTimes(s.transcript || [])}] lastError=${s.lastError} asr=${JSON.stringify(asr.log.slice(0, 60))}`);
  });
}

// Plays from where the video is and records, for each beep, the video time at which its
// cue first shows in any overlay caption box (closed shadow roots, read through CDP pierce).
async function measure(page, untilSec) {
  const cdp = await page.createCDPSession();
  const firstSeen = {};
  let roots = [];
  let rootsAt = 0;
  const findRoots = async () => {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const found = [];
    const walk = (node) => {
      if (node.nodeName === '#document-fragment' && node.shadowRootType === 'closed') found.push(node);
      for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) walk(child);
    };
    walk(root);
    roots = await Promise.all(
      found.map(async (n) => (await cdp.send('DOM.resolveNode', { backendNodeId: n.backendNodeId })).object.objectId)
    );
    rootsAt = Date.now();
  };
  try {
    await video(page, () => document.querySelector('video').play());
    const deadline = Date.now() + (untilSec + 20) * 1000;
    while (Date.now() < deadline) {
      if (Date.now() - rootsAt > 500) await findRoots();
      let t = null;
      const texts = [];
      for (const objectId of roots) {
        const { result } = await cdp
          .send('Runtime.callFunctionOn', {
            objectId,
            returnByValue: true,
            functionDeclaration: `function () {
              const box = this.querySelector('.caption-box');
              const connected = this.host.isConnected;
              return { t: document.querySelector('video').currentTime, connected, text: box && connected ? box.textContent : '' };
            }`
          })
          .catch(() => ({ result: { value: null } }));
        if (result.value) {
          t = result.value.t;
          texts.push(result.value.text);
        }
        if (!result.value?.connected) {
          rootsAt = 0; // the overlay host was replaced: look again next round
          firstSeen.hostSwaps = (firstSeen.hostSwaps || 0) + 1;
        }
      }
      if (t === null) t = await video(page, () => document.querySelector('video').currentTime);
      for (const m of texts.join(' ').matchAll(/beep (\d)/g)) {
        if (!(m[1] in firstSeen)) firstSeen[m[1]] = +t.toFixed(2);
      }
      if (t >= untilSec) break;
      await new Promise((r) => setTimeout(r, 40));
    }
  } finally {
    await cdp.detach();
  }
  return firstSeen;
}

// Asserts each expected beep's cue first appeared within [EARLIEST, LATEST] of its media time.
function assertTimings(label, firstSeen, beepNumbers, offset = 0, extra = {}) {
  const report = beepNumbers.map((n) => {
    const beep = BEEPS[n - 1];
    const at = firstSeen[n];
    return { beep: n, mediaSec: beep.sec + offset, shownAt: at ?? null, offsetSec: at == null ? null : +(at - beep.sec - offset).toFixed(2) };
  });
  console.log(`${label}:`, JSON.stringify(report), `overlay host swaps: ${firstSeen.hostSwaps || 0}`);
  for (const r of report) {
    assert.ok(r.shownAt !== null, `${label}: beep ${r.beep} never shown ${JSON.stringify({ report, firstSeen, ...extra })}`);
    assert.ok(
      r.offsetSec >= EARLIEST && r.offsetSec <= LATEST,
      `${label}: beep ${r.beep} shown at ${r.shownAt}s for audio at ${r.mediaSec}s (${r.offsetSec}s) ${JSON.stringify({ report, ...extra })}`
    );
  }
}

const cueTimes = (cues) => cues.map((c) => `${c.text}@${c.startSec}`).join(', ');

// ---------------- scenarios ----------------


async function bufferFromStart(offset, ctx = {}) {
  ctx.dir = extensionCopyGranting([SITE_HOST]);
  Object.assign(ctx, await launch(ctx.dir, offset ? `?offset=${offset}` : ''));
  await pauseAt(ctx.page, offset);
  asr.log.length = 0;
  await clickPopup(ctx, 'Buffer Transcribe', 'mse-preload');
  const cues = await waitForCues(ctx.worker, 2);
  const seen = await measure(ctx.page, offset + 20.5);
  return { ctx, cues, seen };
}

test('(a) Buffer Transcribe from 0: each beep cue appears with its audio', async () => {
  const { cues, seen } = await bufferFromStart(0, shared);
  shared.seen = seen;
  assertTimings('(a) buffer from 0', seen, [1, 2, 3, 4], 0, { cues: cueTimes(cues) });
});

test('(d) replay from cache after (a) (Play Cached Subtitles, same mediaKey)', async (t) => {
  if (!shared.seen) {
    await shared.browser?.close();
    return t.skip('(a) did not get its cues');
  }
  try {
    await clickPopup(shared, 'Stop Buffer Transcribe', null);
    await patchSettings(shared.worker, { serverUrl: `http://127.0.0.1:${mock.port}/offline` });
    await pauseAt(shared.page, 0);
    await clickPopup(shared, 'Play Cached Subtitles', 'cache-only');
    const seen = await measure(shared.page, 20.5);
    assertTimings('(d) cache replay', seen, [1, 2, 3, 4]);
  } finally {
    await shared.browser.close();
    fs.rmSync(shared.dir, { recursive: true, force: true });
  }
});

test('(b) Buffer Transcribe started mid-video after a seek', async () => {
  const dir = extensionCopyGranting([SITE_HOST]);
  const ctx = { dir, ...(await launch(dir)) };
  try {
    await pauseAt(ctx.page, 10); // beep 2's cue (7.5 s) stays up until 9.5 s
    await clickPopup(ctx, 'Buffer Transcribe', 'mse-preload');
    const cues = await waitForCues(ctx.worker, 2);
    const seen = await measure(ctx.page, 20.5);
    assertTimings('(b) buffer after seek to 10 s', seen, [3, 4], 0, { cues: cueTimes(cues) });
    assert.ok(!seen[1] && !seen[2], `beeps before the seek point shown: ${JSON.stringify(seen)}`);
  } finally {
    await ctx.browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(c) page open and playing, extension reloaded, Buffer Transcribe on the same tab', async () => {
  const dir = extensionCopyGranting([SITE_HOST]);
  const ctx = { dir, ...(await launch(dir)) };
  try {
    // The user's session before the reload: Buffer Transcribe running on the playing tab.
    await clickPopup(ctx, 'Buffer Transcribe', 'mse-preload');
    await new Promise((r) => setTimeout(r, 3000));

    const oldTarget = ctx.browser.targets().find((t) => t.type() === 'service_worker' && t.url().endsWith('/background/service-worker.js'));
    await ctx.worker.evaluate(() => chrome.runtime.reload()).catch(() => {});
    const swTarget = await ctx.browser.waitForTarget(
      (t) => t !== oldTarget && t.type() === 'service_worker' && t.url().endsWith('/background/service-worker.js'),
      { timeout: 15000 }
    );
    ctx.worker = await swTarget.worker();
    await waitFor(() => ctx.worker.evaluate(async () => (await chrome.storage.session.get('captureState')).captureState === 'idle'), 'idle after reload');

    // Same tab, no page reload: the orphaned content scripts and old MAIN-world hook remain.
    await pauseAt(ctx.page, 0);
    asr.log.length = 0;
    await clickPopup(ctx, 'Buffer Transcribe', 'mse-preload');
    const cues = await waitForCues(ctx.worker, 2);
    const seen = await measure(ctx.page, 20.5);
    assertTimings('(c) after extension reload', seen, [1, 2, 3, 4], 0, { cues: cueTimes(cues) });
    // The orphaned pre-reload overlay must stop drawing: otherwise it and the new one keep
    // replacing each other's host and the stale copy flashes its own captions.
    assert.equal(seen.hostSwaps || 0, 0, `overlay host replaced ${seen.hostSwaps} times while playing (two overlays drawing)`);
  } finally {
    await ctx.browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(e) HLS live/DVR-like stream: media time starts at 100 s (timestampOffset)', async () => {
  const ctx = {};
  try {
    const { cues, seen } = await bufferFromStart(100, ctx);
    assertTimings('(e) timestampOffset 100', seen, [1, 2, 3, 4], 100, { cues: cueTimes(cues) });
  } finally {
    await ctx.browser.close();
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});
