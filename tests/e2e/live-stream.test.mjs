// Live streams (ardmediathek.de/live, YouTube live). At the live edge only a few seconds are
// buffered ahead of the playhead, so Buffer Transcribe cannot run ahead: the popup offers Live
// Transcribe, with a tip to go back 5-10 min. Seeked back into the DVR window the player buffers
// well ahead again, so the popup offers Buffer Transcribe ("delayed live"); that session keeps
// transcribing the audio that keeps arriving, never "Done".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  SITE_HOST,
  PLAYER_HOST,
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
  openPopup,
  waitFor
} from './helpers.mjs';

let mock;
let asr;
let extDir;
before(async () => {
  mock = await startMockServer();
  asr = attachFakeAsr(mock.server);
  extDir = extensionCopyGranting([SITE_HOST, PLAYER_HOST]);
});
after(async () => {
  asr.close();
  await mock.close();
  fs.rmSync(extDir, { recursive: true, force: true });
});

const playerState = (page) => page.evaluate(() => {
  const v = document.querySelector('video');
  if (window.__mock?.error) throw new Error(`mock player: ${window.__mock.error}`);
  const b = v.buffered;
  let end = v.currentTime;
  for (let i = 0; i < b.length; i += 1) if (b.start(i) <= v.currentTime + 0.5) end = Math.max(end, b.end(i));
  const s = v.seekable;
  return {
    appended: window.__mock?.appended || 0,
    playing: !v.paused,
    t: v.currentTime,
    duration: v.duration,
    edge: s.length ? s.end(s.length - 1) : null,
    ahead: +(end - v.currentTime).toFixed(1),
    bufferedEnd: end
  };
});

// A few live segments in, playing near the live edge.
async function openLive(mode) {
  const { browser, worker } = await launchWithExtension(extDir);
  await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}`, language: 'en' });
  const page = await browser.newPage();
  await page.goto(`http://${SITE_HOST}:${mock.port}/live?mode=${mode}`);
  const player = await waitFor(async () => {
    const p = await playerState(page);
    return p.appended >= 4 && p.playing ? p : null;
  }, 'live player to play a few segments', 20000);
  return { browser, worker, page, player };
}

async function seekBy(page, deltaSec) {
  await page.evaluate((d) => {
    const v = document.querySelector('video');
    const s = v.seekable;
    v.currentTime = Math.min(v.currentTime + d, s.end(s.length - 1) - 3);
  }, deltaSec);
}

const readOffer = (popup) => popup.evaluate(() => {
  const enable = document.getElementById('enable-buffer-btn');
  return {
    toggle: document.getElementById('toggle-btn').textContent.trim(),
    enableBuffer: enable.hidden ? null : enable.textContent.trim(),
    status: document.getElementById('status-banner')?.textContent.trim() ?? null
  };
});

async function waitOffer(popup, toggle, status, label) {
  let offer;
  await waitFor(async () => {
    offer = await readOffer(popup);
    return offer.toggle === toggle && status.test(offer.status || '');
  }, label, 10000).catch((err) => {
    throw new Error(`${err.message}: ${JSON.stringify(offer)}`);
  });
  return offer;
}

const probe = (popup) => popup.evaluate(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const info = await chrome.tabs.sendMessage(tab.id, { type: 'PROBE_MEDIA_INFO' });
  return { mseAvailable: info?.mseAvailable, isLive: info?.isLive, liveBehindSec: info?.liveBehindSec };
});

for (const mode of ['growing', 'infinity']) {
  test(`live MSE stream (${mode} duration) at the edge -> "Live Transcribe" + go-back tip; seeked back 5 min -> "Buffer Transcribe"`, async () => {
    const { browser, worker, page, player } = await openLive(mode);
    try {
      await page.bringToFront();
      const popup = await openPopup(browser, worker);

      // (1) At the live edge.
      const edge = await waitOffer(popup, 'Live Transcribe', /^Live stream/, 'live offer at the edge');
      let info = await probe(popup);
      let detail = JSON.stringify({ edge, info, player });
      assert.equal(info.mseAvailable, true, `MSE audio must still be available: ${detail}`);
      assert.equal(info.isLive, true, `probe must report a live stream: ${detail}`);
      assert.ok(info.liveBehindSec >= 0 && info.liveBehindSec < 15, `near the edge: ${detail}`);
      assert.equal(edge.enableBuffer, null, detail);
      assert.match(edge.status, /go back 5–10 min/, detail);

      // (2) The user goes back 5 min in the player: the open popup switches to Buffer.
      await seekBy(page, -300);
      const behind = await waitOffer(popup, 'Buffer Transcribe', /^Delayed live: 5 min behind live/, 'delayed-live offer');
      info = await probe(popup);
      detail = JSON.stringify({ behind, info, player: await playerState(page) });
      assert.equal(info.isLive, true, detail);
      assert.ok(Math.abs(info.liveBehindSec - 300) < 10, `~300 s behind the edge: ${detail}`);
      assert.match(behind.status, /keeps running/, detail);

      // Back to the live edge: Live Transcribe again.
      await seekBy(page, 1000);
      await waitOffer(popup, 'Live Transcribe', /^Live stream/, 'live offer back at the edge');
    } finally {
      await browser.close();
    }
  });
}

test('(3) delayed live: Buffer Transcribe keeps transcribing the audio that keeps arriving', async () => {
  const ctx = await openLive('growing');
  try {
    await seekBy(ctx.page, -300);
    const behind = await waitFor(async () => {
      const p = await playerState(ctx.page);
      return p.playing && p.ahead >= 40 ? p : null;
    }, 'player to buffer 40 s ahead after going back', 20000);
    asr.log.length = 0;
    await clickPopup(ctx, 'Buffer Transcribe', 'mse-preload');
    const atStart = await playerState(ctx.page);

    // Play past everything that was buffered when the session started.
    const until = atStart.bufferedEnd + 12;
    const seen = await measure(ctx.page, until, { period: 22 });
    const after = await playerState(ctx.page);
    const s = await ctx.worker.evaluate(() =>
      chrome.storage.session.get(['captureState', 'captureMode', 'liveDelayed', 'transcript', 'lastError'])
    );
    const cues = (s.transcript || []).filter((c) => /^beep \d$/.test(c.text));
    const detail = JSON.stringify({ behind, atStart, after, seen, cues: cues.map((c) => `${c.text}@${c.startSec}`), lastError: s.lastError });

    // Each beep the playhead passed was shown with its audio, also those whose audio the player
    // appended only after the session started.
    const passed = [];
    for (let loop = Math.floor(atStart.t / 22); loop * 22 < after.t; loop += 1) {
      for (const b of BEEPS) {
        const at = loop * 22 + b.sec;
        if (at > atStart.t + 1 && at < after.t - 1) passed.push({ key: `${b.n}@${loop}`, at, late: at > atStart.bufferedEnd });
      }
    }
    assert.ok(passed.some((p) => p.late), `no beep arrived after the start: ${detail}`);
    for (const p of passed) {
      assert.ok(p.key in seen, `beep ${p.key} (${p.at} s${p.late ? ', appended after the start' : ''}) never shown: ${detail}`);
      const off = seen[p.key] - p.at;
      assert.ok(off >= EARLIEST && off <= LATEST, `beep ${p.key} shown at ${seen[p.key]} s for audio at ${p.at} s: ${detail}`);
    }
    for (const c of cues) {
      const beep = BEEPS[Number(c.text.slice(-1)) - 1];
      const loop = Math.round((c.startSec - beep.sec) / 22);
      assert.ok(Math.abs(c.startSec - (loop * 22 + beep.sec)) < 0.3, `${c.text} stamped at ${c.startSec}: ${detail}`);
    }

    // Still running, never "Done".
    assert.equal(s.captureState, 'capturing', detail);
    assert.equal(s.captureMode, 'mse-preload', detail);
    assert.equal(s.liveDelayed, true, detail);
    await ctx.page.bringToFront();
    const popup = await openPopup(ctx.browser, ctx.worker);
    const progress = await waitFor(() => popup.evaluate(() => {
      const label = document.getElementById('latency-chip')?.textContent.trim();
      return label ? label : null;
    }), 'progress label');
    await popup.close();
    assert.match(progress, /min behind live/, detail);

    // The player tops up 3-4 segments at a time, 6-8 s apart, 39-46 s ahead: the extension must not force
    // a commit (flush) in every gap between appends, which would cut ~6 s chunks.
    const flushes = asr.log.filter((m) => m.type === 'flush');
    const firstBehind = asr.log.findIndex((m) => m.type === 'seek' && m.currentTime < atStart.edge - 60);
    const late = asr.log.slice(firstBehind + 1).filter((m) => m.type === 'flush');
    assert.ok(firstBehind >= 0, `no seek to the delayed position: ${JSON.stringify(asr.log.filter((m) => m.type !== 'mediaSync'))}`);
    assert.equal(late.length, 0, `flushes while 40 s ahead: ${JSON.stringify(flushes)} ${detail}`);
  } finally {
    await ctx.browser.close();
  }
});
