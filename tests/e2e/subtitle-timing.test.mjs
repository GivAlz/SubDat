// Subtitle timing: a cue must appear when its audio plays (video.currentTime), never early.
// Fixture: silence with four distinct-pitch beeps at known media times (fixtures/beeps),
// heard by the fake ASR server (helpers.mjs attachFakeAsr).
// Live Transcribe is not covered: tabCapture needs a real action click (not headless).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  SITE_HOST,
  BEEPS,
  EARLIEST,
  LATEST,
  startMockServer,
  extensionCopyGranting,
  launchWithExtension,
  patchSettings,
  attachFakeAsr,
  session,
  clickPopup,
  measure,
  waitFor
} from './helpers.mjs';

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
