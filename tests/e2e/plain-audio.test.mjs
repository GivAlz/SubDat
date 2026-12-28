// A podcast page embedding a hosted player (like derStandard.at + Podigee) whose <audio> plays
// a plain file (no MediaSource), site already granted for Buffer. The popup must:
// (a) not offer "Download transcript" for an earlier capture's leftover transcript,
// (b) offer "Buffer Transcribe" for the plain audio file (both paused and playing),
// (c) actually buffer-transcribe the plain audio file to completion, and
// (d) show "Download transcript (x% complete)" while partial and drop the percentage once done.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  SITE_HOST,
  PLAYER_HOST,
  startMockServer,
  attachFakeAsr,
  extensionCopyGranting,
  launchWithExtension,
  patchSettings,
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
  await asr.close();
  await mock.close();
  fs.rmSync(extDir, { recursive: true, force: true });
});

// Opens the podcast page (optionally playing), seeds the session, opens the popup and returns
// what it shows once it has recognised the audio-only player (the .md export appears).
async function popupOverPodcast({ play = false, session = {} } = {}) {
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast`);
    const frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
    if (play) {
      await frame.evaluate(() => document.querySelector('audio').play());
      await waitFor(() => frame.evaluate(() => document.querySelector('audio').currentTime > 0.3), 'audio playing');
    }
    await worker.evaluate((s) => chrome.storage.session.set(s), session);
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    const read = () =>
      popup.evaluate(() => {
        const shown = (id) => !document.getElementById(id).hidden;
        return {
          audioOnly: shown('download-md-btn'),
          downloadTranscript: shown('download-transcript-btn'),
          downloadTranscriptText: document.getElementById('download-transcript-btn').textContent.trim(),
          toggle: document.getElementById('toggle-btn').textContent.trim(),
          enableBuffer: shown('enable-buffer-btn') ? document.getElementById('enable-buffer-btn').textContent.trim() : null,
          status: document.getElementById('status-banner').textContent.trim()
        };
      });
    await waitFor(async () => (await read()).audioOnly, 'popup to detect the audio-only player');
    await new Promise((r) => setTimeout(r, 1500)); // let the MSE poll settle too
    return await read();
  } finally {
    await browser.close();
  }
}

test('(a) leftover transcript of an earlier capture -> no "Download transcript"', async () => {
  const r = await popupOverPodcast({
    session: { captureState: 'idle', transcript: [{ text: 'A line from some other video', startSec: 1 }] }
  });
  assert.equal(r.downloadTranscript, false, `popup showed: ${JSON.stringify(r)}`);
});

for (const play of [false, true]) {
  test(`(b) plain audio file, granted, ${play ? 'playing' : 'not started'} -> offers Buffer Transcribe`, async () => {
    const r = await popupOverPodcast({ play });
    assert.equal(r.toggle, 'Buffer Transcribe', `popup showed: ${JSON.stringify(r)}`);
    assert.equal(r.enableBuffer, null, `popup showed: ${JSON.stringify(r)}`);
  });
}

test('(c) clicking Buffer Transcribe on plain-file podcast transcribes full audio to Done', async () => {
  asr.log.length = 0;
  asr.heard.clear();
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast`);
    const frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(() => document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
      'Buffer Transcribe offer'
    );
    await popup.evaluate(() => document.getElementById('toggle-btn').click());

    await waitFor(
      () => popup.evaluate(() => document.getElementById('latency-chip').textContent.trim() === 'Done'),
      'plain-file buffer transcription to reach Done',
      20000
    );

    const state = await popup.evaluate(() => ({
      toggle: document.getElementById('toggle-btn').textContent.trim(),
      chip: document.getElementById('latency-chip').textContent.trim(),
      downloadShown: !document.getElementById('download-transcript-btn').hidden,
      downloadText: document.getElementById('download-transcript-btn').textContent.trim()
    }));
    assert.equal(state.toggle, 'Stop Buffer Transcribe', `state: ${JSON.stringify(state)}`);
    assert.equal(state.chip, 'Done', `state: ${JSON.stringify(state)}`);
    assert.equal(state.downloadShown, true, `state: ${JSON.stringify(state)}`);
    assert.equal(state.downloadText, 'Download transcript', `state: ${JSON.stringify(state)}`);
    assert.ok(asr.heard.size >= 180, `expected >= 18 s of audio heard, got ${asr.heard.size * 0.1} s`);
  } finally {
    await browser.close();
  }
});

test('(d) partial transcript shows "(x% complete)" and drops percentage once done', async () => {
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast`);
    const frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(() => !document.getElementById('download-md-btn').hidden),
      'popup to detect audio-only player'
    );

    // Seed an active partial capture (25% of 20 s)
    await worker.evaluate(() =>
      chrome.storage.session.set({
        captureState: 'capturing',
        captureMode: 'mse-preload',
        activeIsAudioOnly: true,
        activeMediaDuration: 20,
        transcribedSec: 5,
        transcript: [{ text: 'Partial line', startSec: 1, endSec: 5 }]
      })
    );
    await waitFor(
      () => popup.evaluate(() => document.getElementById('download-transcript-btn').textContent.trim() === 'Download transcript (25% complete)'),
      'partial download label (25% complete)'
    );

    // Advance to completion (within 3 s of duration)
    await worker.evaluate(() => chrome.storage.session.set({ transcribedSec: 18 }));
    await waitFor(
      () => popup.evaluate(() => document.getElementById('download-transcript-btn').textContent.trim() === 'Download transcript'),
      'complete download label without percentage'
    );
  } finally {
    await browser.close();
  }
});

test('(e) audio file on a CDN origin out of reach -> falls back to live capture instead of a dead buffer session', async () => {
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast?cdn`); // audio redirects to an ungranted, CORS-less origin
    const frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(() => document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
      'Buffer Transcribe offer'
    );
    await popup.evaluate(() => document.getElementById('toggle-btn').click());
    // Headless Chrome can't tabCapture without an allowlisted id (live-volume.test.mjs does that),
    // so the live start may error; what matters is that no dead buffer session was started.
    await new Promise((r) => setTimeout(r, 5000));
    const session = await worker.evaluate(() => chrome.storage.session.get(['captureMode', 'lastError']));
    assert.notEqual(session.captureMode, 'mse-preload', `session: ${JSON.stringify(session)}`);
    assert.doesNotMatch(session.lastError || '', /Could not fetch audio file/, `session: ${JSON.stringify(session)}`);
  } finally {
    await browser.close();
  }
});

test('(f) MP3 podcast is decoded chunk by chunk and transcribed end to end', async () => {
  asr.log.length = 0;
  asr.heard.clear();
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast?mp3`);
    const frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(() => document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
      'Buffer Transcribe offer'
    );
    await popup.evaluate(() => document.getElementById('toggle-btn').click());
    await waitFor(
      () => popup.evaluate(() => document.getElementById('latency-chip').textContent.trim() === 'Done'),
      'MP3 buffer transcription to reach Done',
      30000
    );
    // 40 s file: every chunk (15 s each) must have reached the server, not just the first.
    assert.ok(asr.heard.size >= 370, `expected >= 37 s of audio heard, got ${asr.heard.size * 0.1} s`);
  } finally {
    await browser.close();
  }
});

test('(g) 150 s MP3: growing chunks (8 to 24 s) arrive complete and in order', async () => {
  asr.log.length = 0;
  asr.heard.clear();
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast?mp3long`);
    const frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(() => document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
      'Buffer Transcribe offer'
    );
    await popup.evaluate(() => document.getElementById('toggle-btn').click());
    await waitFor(
      () => popup.evaluate(() => document.getElementById('latency-chip').textContent.trim() === 'Done'),
      'long MP3 buffer transcription to reach Done',
      60000
    );
    assert.ok(asr.heard.size >= 1450, `expected >= 145 s of audio heard, got ${asr.heard.size * 0.1} s`);
  } finally {
    await browser.close();
  }
});

test('(h) skipping ahead: transcribes from the playhead first, then the skipped start; no word lost, in order', async () => {
  asr.log.length = 0;
  asr.heard.clear();
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast?mp3long`); // 1 s beep at 5 s, 15 s ... 145 s
    const frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
    await frame.evaluate(async () => {
      const a = document.querySelector('audio');
      a.pause();
      a.currentTime = 100; // the listener skipped the first 100 s
      await new Promise((r) => (a.seeking ? a.addEventListener('seeked', r, { once: true }) : r()));
    });
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(() => document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
      'Buffer Transcribe offer'
    );
    await popup.evaluate(() => document.getElementById('toggle-btn').click());
    await waitFor(
      () => popup.evaluate(() => document.getElementById('latency-chip').textContent.trim() === 'Done'),
      'transcription of the whole file to reach Done',
      60000
    );

    // Order the server got the audio in: the playhead first, then the skipped start.
    const seeks = asr.log.filter((m) => m.type === 'seek').map((m) => m.currentTime);
    assert.ok(Math.abs(seeks[0] - 100) < 1, `first seek at the playhead, got ${JSON.stringify(seeks)}`);
    const wrap = seeks.findIndex((t) => t < 1);
    assert.ok(wrap > 0, `then back to the start, seeks ${JSON.stringify(seeks)}`);
    const beeps = asr.log.filter((m) => m.heard);
    const firstEarly = beeps.findIndex((b) => b.startSec < 100);
    assert.ok(beeps.slice(0, firstEarly).every((b) => b.startSec >= 100) && firstEarly > 0,
      `words from 100 s on come first: ${JSON.stringify(beeps.map((b) => b.startSec))}`);

    // The transcript: every beep exactly once, at its real time, in time order.
    const { transcript } = await worker.evaluate(() => chrome.storage.session.get('transcript'));
    const starts = transcript.map((c) => c.startSec);
    assert.equal(transcript.length, 15, `cues: ${JSON.stringify(starts)}`);
    assert.deepEqual(starts, [...starts].sort((a, b) => a - b), 'cues in time order');
    starts.forEach((t, i) => assert.ok(Math.abs(t - (5 + 10 * i)) < 0.6, `cue ${i} at ${t}, expected ~${5 + 10 * i}`));
    assert.ok(asr.heard.size >= 1450, `expected >= 145 s of audio heard, got ${asr.heard.size * 0.1} s`);
  } finally {
    await browser.close();
  }
});

// Buffer Transcribe on podcast-long (150 s, a 1 s beep at 5 s, 15 s ... 145 s) in format `ext`, of which
// only the first ~40% has downloaded so far (mock.slow.upTo() lets more through). The .m4a stops a little
// earlier: at 40% the download ends inside a beep (jump-edges.test.mjs covers that).
async function onSlowEpisode(ext, run) {
  asr.log.length = 0;
  asr.heard.clear();
  mock.slow.upTo(ext === 'm4a' ? 0.37 : 0.4);
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast?slow=${ext}`);
    const frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
    await page.bringToFront();
    const popup = await openPopup(browser, worker);
    const start = async () => {
      await waitFor(
        () => popup.evaluate(() => document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
        'Buffer Transcribe offer'
      );
      await popup.evaluate(() => document.getElementById('toggle-btn').click());
    };
    const beeps = () => asr.log.filter((m) => m.heard).map((m) => m.startSec);
    await start();
    await waitFor(() => beeps().length >= 4, 'subtitles while the download is stalled at 40%', 15000);
    assert.ok(beeps().every((t) => t < 80), `only the downloaded part: ${beeps()}`);
    await run({
      worker,
      popup,
      start,
      beeps,
      cues: () => worker.evaluate(async () => (await chrome.storage.session.get('transcript')).transcript.map((c) => c.startSec)),
      jumpTo: (sec) => frame.evaluate(async (t) => {
        const a = document.querySelector('audio');
        a.currentTime = t;
        await new Promise((r) => (a.seeking ? a.addEventListener('seeked', r, { once: true }) : r()));
      }, sec),
      waitDone: () => waitFor(
        () => popup.evaluate(() => document.getElementById('latency-chip').textContent.trim() === 'Done'),
        'the whole file to reach Done',
        30000
      )
    });
  } finally {
    mock.slow.upTo(1);
    await browser.close();
  }
}

function assertEveryBeepOnce(starts) {
  assert.equal(starts.length, 15, `beeps: ${JSON.stringify(starts)}`);
  starts.forEach((t, i) => assert.ok(Math.abs(t - (5 + 10 * i)) < 0.6, `beep ${i} at ${t}, expected ~${5 + 10 * i}`));
}

test('(j) still downloading: clearing the cache starts the file over', async () => {
  await onSlowEpisode('mp3', async ({ popup, cues, waitDone }) => {
    const before = mock.slow.downloads;
    await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'CLEAR_TITLE_CACHE' }));
    await waitFor(() => mock.slow.downloads > before, 'the file to be fetched again');
    await waitFor(async () => (await cues()).length >= 4, 'subtitles again after the clear', 15000);
    mock.slow.upTo(1);
    await waitDone();
    assertEveryBeepOnce(await cues());
  });
});

// Transcribed from 0 to where the download is, then the listener jumps ahead of it: the audio from there on
// comes next, and the holes (skipped middle) are filled last. Nothing lost, nothing shown twice.
for (const ext of ['mp3', 'm4a', 'opus', 'ogg', 'wav']) {
  test(`(k) ${ext} still downloading, jump past the download: start, then the new position, then the hole`, async () => {
    await onSlowEpisode(ext, async ({ beeps, cues, jumpTo, waitDone }) => {
      const first = beeps().length;
      await jumpTo(100);
      await new Promise((r) => setTimeout(r, 1500)); // position reaches the offscreen page
      mock.slow.upTo(0.85);
      await waitFor(() => beeps().some((t) => t >= 100), 'subtitles at the new position, download still running', 15000);
      mock.slow.upTo(1);
      await waitDone();
      const order = beeps();
      const jump = order.findIndex((t) => t >= 100);
      const hole = order.findIndex((t, i) => i > jump && t < 100);
      assert.ok(jump >= first && hole > jump, `start, new position, hole: ${JSON.stringify(order)}`);
      assert.ok(order.slice(jump, hole).at(-1) > 140, `everything ahead before the hole: ${JSON.stringify(order)}`);
      assert.ok(order.length <= 17, `only what a jump cut is heard again: ${JSON.stringify(order)}`);
      assertEveryBeepOnce(await cues());
    });
  });
}

test('(l) stopped with only parts transcribed (0-1 min, then from 100 s): starting again transcribes just the rest', async () => {
  await onSlowEpisode('mp3', async ({ worker, popup, start, beeps, cues, jumpTo, waitDone }) => {
    await jumpTo(100);
    await new Promise((r) => setTimeout(r, 1500));
    mock.slow.upTo(0.85);
    await waitFor(() => beeps().some((t) => t >= 100), 'subtitles at the new position', 15000);
    await popup.evaluate(() => document.getElementById('toggle-btn').click()); // Stop
    await waitFor(() => worker.evaluate(async () => (await chrome.storage.session.get('captureState')).captureState === 'idle'), 'stopped');

    asr.log.length = 0;
    mock.slow.upTo(1);
    await start();
    await waitDone();
    assert.ok(beeps().every((t) => t > 50), `the first minute is not transcribed again: ${JSON.stringify(beeps())}`);
    assertEveryBeepOnce(await cues());
  });
});

// Several jumps while the file downloads leave islands of transcribed audio (like 0-1 min and 6-8 min of
// an episode): everything between and after them must be filled in, each second once.
test('(m) jumping around while buffering: every gap is filled in the end', async () => {
  await onSlowEpisode('mp3', async ({ beeps, cues, jumpTo, waitDone }) => {
    const count = () => beeps().length;
    const jump = async (sec) => {
      await jumpTo(sec);
      await new Promise((r) => setTimeout(r, 1500)); // position reaches the offscreen page
    };
    await jump(100); // not downloaded yet
    const start = count(); // island 1: 0 to ~1 min
    mock.slow.upTo(0.85);
    await waitFor(() => beeps().some((t) => t > 110), 'island 2: from 100 s to where the download is', 15000);
    const second = count();
    await jump(70); // back, between the islands
    await waitFor(() => beeps().some((t) => t > 90 && t < 100), 'island 3: 70 to 100 s', 15000);
    const third = count();
    const order = beeps();
    assert.ok(order.slice(0, start).every((t) => t < 62), `start: ${JSON.stringify(order)}`);
    assert.ok(order.slice(start, second).every((t) => t >= 100), `after the first jump: ${JSON.stringify(order)}`);
    assert.ok(order.slice(second, third).every((t) => t >= 70 && t < 100), `after the second: ${JSON.stringify(order)}`);
    assert.ok(third < 15 && !order.some((t) => t > 62 && t < 70), `a hole is left at 65 s: ${JSON.stringify(order)}`);

    mock.slow.upTo(1);
    await waitDone();
    assert.ok(count() <= 19, `only what a jump cut is heard again: ${JSON.stringify(beeps())}`);
    assertEveryBeepOnce(await cues());
    assert.ok(asr.heard.size >= 1480, `all 150 s sent, got ${asr.heard.size * 0.1} s`);
  });
});

async function withOverlayShadow(page, fn, ...args) {
  const cdp = await page.createCDPSession();
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const findHost = (node) => {
      if (node.attributes) {
        const i = node.attributes.indexOf('id');
        if (i >= 0 && i % 2 === 0 && node.attributes[i + 1] === 'subdat-overlay-host') return node;
      }
      for (const list of [node.children, node.shadowRoots]) {
        for (const c of list || []) {
          const hit = findHost(c);
          if (hit) return hit;
        }
      }
      return null;
    };
    const host = findHost(root);
    const shadow = host?.shadowRoots?.[0];
    if (!shadow) return null;
    const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: shadow.backendNodeId });
    const res = await cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: `function(...a) { return (${fn.toString()})(this, ...a); }`,
      arguments: args.map((v) => ({ value: v })),
      returnByValue: true
    });
    return res.result.value;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

test('(n) language recognised from the text partway: the audio already done still counts, so it reaches Done', async () => {
  asr.log.length = 0;
  asr.heard.clear();
  // Two lines too short to tell the language, then Italian: the transcript moves from "auto" to "it".
  asr.say = (startSec) => (startSec > 20 ? 'questa è una storia che non abbiamo ancora raccontato perché è molto lunga' : null);
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}`, language: 'auto' });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast?mp3long`);
    const frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
    await page.bringToFront();
    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(() => document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
      'Buffer Transcribe offer'
    );
    await popup.evaluate(() => document.getElementById('toggle-btn').click());
    const read = () => worker.evaluate(() => chrome.storage.session.get(['transcribedSec', 'effectiveCacheLanguage', 'transcript']));
    await waitFor(() => asr.heard.size >= 1490, 'the whole file to be sent', 60000);
    await waitFor(async () => (await read()).transcribedSec >= 147, 'the whole file to count as transcribed', 8000)
      .catch(async (err) => { const r = await read(); throw new Error(`${err.message}: ${r.transcribedSec} s of 150, ${r.effectiveCacheLanguage}`); });
    const r = await read();
    assert.equal(r.effectiveCacheLanguage, 'it');
    assert.equal(r.transcript.length, 15, 'every line once');
  } finally {
    asr.say = null;
    await browser.close();
  }
});

test('(i) podcast transcript mode: button appears once done, scrolls cues, double-click timestamp or Alt+click seeks while staying paused', async () => {
  asr.log.length = 0;
  asr.heard.clear();
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast?mp3`);
    const frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(() => document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
      'Buffer Transcribe offer'
    );
    await popup.evaluate(() => document.getElementById('toggle-btn').click());
    await waitFor(
      () => popup.evaluate(() => document.getElementById('latency-chip').textContent.trim() === 'Done'),
      'MP3 buffer transcription to reach Done',
      30000
    );
    await page.bringToFront();

    // Button appears on the overlay toolbar once fully transcribed.
    await waitFor(
      () => withOverlayShadow(page, (sr) => {
        const btn = sr.querySelector('button[data-action="transcript"]');
        return Boolean(btn && !btn.hidden);
      }),
      'Transcript mode button to appear on overlay'
    );

    // Clicking it opens the scrollable transcript panel with rows and timestamps.
    await withOverlayShadow(page, (sr) => {
      sr.querySelector('button[data-action="transcript"]').click();
    });

    const rows = await waitFor(
      () => withOverlayShadow(page, (sr) => {
        const panel = sr.querySelector('.transcript-panel');
        if (!panel || panel.hidden) return null;
        const els = [...sr.querySelectorAll('.transcript-row')];
        if (els.length < 2) return null;
        return els.map((r) => ({
          start: Number(r.dataset.start),
          time: r.querySelector('.transcript-time')?.textContent?.trim() || '',
          text: r.querySelector('.transcript-text')?.textContent?.trim() || ''
        }));
      }),
      'transcript panel rows'
    );
    assert.ok(rows.length >= 2, `expected >= 2 transcript rows, got ${rows.length}`);
    assert.match(rows[0].time, /^\d+:\d{2}$/, `expected formatted timestamp, got ${rows[0].time}`);

    // Single-clicking the second timestamp must NOT seek.
    const beforeSingle = await frame.evaluate(() => document.querySelector('audio').currentTime);
    await withOverlayShadow(page, (sr) => {
      sr.querySelectorAll('.transcript-time')[1].click();
    });
    await new Promise((r) => setTimeout(r, 200));
    const afterSingle = await frame.evaluate(() => document.querySelector('audio').currentTime);
    assert.ok(Math.abs(afterSingle - beforeSingle) < 0.2, `single click should not seek: ${beforeSingle} -> ${afterSingle}`);

    // Double-clicking the second timestamp seeks the iframe <audio>, keeps it paused, and highlights row 1.
    await withOverlayShadow(page, (sr) => {
      sr.querySelectorAll('.transcript-time')[1].dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    });
    await waitFor(
      async () => {
        const cur = await frame.evaluate(() => document.querySelector('audio').currentTime);
        return Math.abs(cur - rows[1].start) < 0.5;
      },
      `iframe audio to seek to row 1 (${rows[1].start}s)`
    );
    const pausedAfterSeek = await frame.evaluate(() => document.querySelector('audio').paused);
    assert.equal(pausedAfterSeek, true, 'audio should stay paused after seeking');

    await waitFor(
      async () => (await withOverlayShadow(page, (sr) => {
        const active = sr.querySelector('.transcript-row.is-active');
        return active ? Number(active.dataset.index) : -1;
      })) === 1,
      'row 1 to become active'
    );

    // Alt+click on row 0 seeks back to row 0 and updates active highlight.
    await withOverlayShadow(page, (sr) => {
      sr.querySelectorAll('.transcript-row')[0].dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true })
      );
    });
    await waitFor(
      async () => {
        const cur = await frame.evaluate(() => document.querySelector('audio').currentTime);
        return Math.abs(cur - rows[0].start) < 0.5;
      },
      `iframe audio to seek to row 0 (${rows[0].start}s) via Alt+click`
    );
    await waitFor(
      async () => (await withOverlayShadow(page, (sr) => {
        const active = sr.querySelector('.transcript-row.is-active');
        return active ? Number(active.dataset.index) : -1;
      })) === 0,
      'row 0 to become active'
    );

    // Optional word-level highlight: off by default, toggles on in both transcript mode and subtitle mode.
    const whInitial = await withOverlayShadow(page, (sr) => {
      const btn = sr.querySelector('button[data-action="wordHighlight"]');
      return {
        shown: Boolean(btn && !btn.hidden),
        pressed: btn?.getAttribute('aria-pressed'),
        activeWord: sr.querySelector('.transcript-panel .word-active')?.textContent || null
      };
    });
    assert.equal(whInitial.shown, true, 'Word highlight button should appear when timed words exist');
    assert.equal(whInitial.pressed, 'false', 'Word highlight must be off by default');
    assert.equal(whInitial.activeWord, null, 'no word highlighted when off');

    // Toggle Word highlight ON in transcript mode.
    await withOverlayShadow(page, (sr) => {
      sr.querySelector('button[data-action="wordHighlight"]').click();
    });
    const transcriptWord = await waitFor(
      () => withOverlayShadow(page, (sr) => sr.querySelector('.transcript-panel .word-active')?.textContent || null),
      'active word highlight in transcript mode'
    );
    assert.ok(transcriptWord && transcriptWord.length > 0, `expected highlighted word in transcript, got ${transcriptWord}`);

    // Exit transcript mode back to normal subtitle box -> word highlight works there too.
    await withOverlayShadow(page, (sr) => {
      sr.querySelector('button[data-action="transcript"]').click();
    });
    const captionWord = await waitFor(
      () => withOverlayShadow(page, (sr) => sr.querySelector('.caption-box .word-active')?.textContent || null),
      'active word highlight in subtitle box'
    );
    assert.ok(captionWord && captionWord.length > 0, `expected highlighted word in caption box, got ${captionWord}`);

    // Toggle Word highlight OFF -> clears .word-active.
    await withOverlayShadow(page, (sr) => {
      sr.querySelector('button[data-action="wordHighlight"]').click();
    });
    await waitFor(
      async () => (await withOverlayShadow(page, (sr) => sr.querySelector('.word-active') === null)),
      'word highlight to clear when toggled off'
    );
  } finally {
    await browser.close();
  }
});

for (const play of [false, true]) {
  test(`(o) podcast with idle video embed placed first, ${play ? 'playing' : 'paused'} -> detects podcast and offers Buffer Transcribe`, async () => {
    const { browser, worker } = await launchWithExtension(extDir);
    try {
      await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
      const page = await browser.newPage();
      await page.goto(`http://${SITE_HOST}:${mock.port}/podcast?withvideo&mp3&lazy`);
      const idleFrame = await waitFor(() => page.frames().find((f) => f.url().includes('/idle-embed')), 'idle video iframe');
      const podcastFrame = await waitFor(() => page.frames().find((f) => f.url().includes('/podcast-player')), 'podcast iframe');
      await waitFor(() => idleFrame.evaluate(() => Boolean(document.querySelector('video'))), 'idle video element');
      await page.bringToFront();

      // Open the popup while /idle-embed is the only frame with media, so it locks remoteVideo.
      const popup = await openPopup(browser, worker);
      await waitFor(
        () => popup.evaluate(async () => {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          const info = await chrome.tabs.sendMessage(tab.id, { type: 'PROBE_MEDIA_INFO' }).catch(() => null);
          return Boolean(info && info.hasVideo === true && info.isAudioOnly === false);
        }),
        'idle video embed to lock remoteVideo'
      );

      // Load the podcast <audio> src asynchronously (like Podigee's postMessage config).
      await podcastFrame.evaluate(() => window.__loadAudio());
      await waitFor(() => podcastFrame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'podcast audio metadata');
      if (play) {
        await podcastFrame.evaluate(() => document.querySelector('audio').play());
        await waitFor(() => podcastFrame.evaluate(() => document.querySelector('audio').currentTime > 0.3), 'podcast audio playing');
      }

      const read = () =>
        popup.evaluate(() => {
          const shown = (id) => !document.getElementById(id).hidden;
          return {
            audioOnly: shown('download-md-btn'),
            toggle: document.getElementById('toggle-btn').textContent.trim(),
            enableBuffer: shown('enable-buffer-btn') ? document.getElementById('enable-buffer-btn').textContent.trim() : null
          };
        });
      await waitFor(async () => {
        const r = await read();
        return r.audioOnly && r.toggle === 'Buffer Transcribe';
      }, 'popup to detect podcast over idle video embed', 6000);
      const r = await read();
      assert.equal(r.audioOnly, true, `popup showed: ${JSON.stringify(r)}`);
      assert.equal(r.toggle, 'Buffer Transcribe', `popup showed: ${JSON.stringify(r)}`);
      assert.equal(r.enableBuffer, null, `popup showed: ${JSON.stringify(r)}`);
    } finally {
      await browser.close();
    }
  });
}

test('(p) clicking Buffer Transcribe on podcast with idle video embed transcribes to Done', async () => {
  asr.log.length = 0;
  asr.heard.clear();
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast?withvideo&lazy`);
    const idleFrame = await waitFor(() => page.frames().find((f) => f.url().includes('/idle-embed')), 'idle video iframe');
    const podcastFrame = await waitFor(() => page.frames().find((f) => f.url().includes('/podcast-player')), 'podcast iframe');
    await waitFor(() => idleFrame.evaluate(() => Boolean(document.querySelector('video'))), 'idle video element');
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const info = await chrome.tabs.sendMessage(tab.id, { type: 'PROBE_MEDIA_INFO' }).catch(() => null);
        return Boolean(info && info.hasVideo === true && info.isAudioOnly === false);
      }),
      'idle video embed to lock remoteVideo'
    );

    await podcastFrame.evaluate(() => window.__loadAudio());
    await waitFor(() => podcastFrame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'podcast audio metadata');
    await waitFor(
      () => popup.evaluate(() => document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
      'Buffer Transcribe offer over idle video embed',
      6000
    );
    await popup.evaluate(() => document.getElementById('toggle-btn').click());
    await waitFor(
      () => popup.evaluate(() => document.getElementById('latency-chip').textContent.trim() === 'Done'),
      'plain-file buffer transcription with idle video embed to reach Done',
      20000
    );
    assert.ok(asr.heard.size >= 180, `expected >= 18 s of audio heard, got ${asr.heard.size * 0.1} s`);
  } finally {
    await browser.close();
  }
});

test('(q) podcast playing alongside buffered paused MSE video iframe -> offers plain-file Buffer Transcribe', async () => {
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/podcast?withmse&mp3&lazy`);
    const mseFrame = await waitFor(() => page.frames().find((f) => f.url().includes('/player')), 'MSE video iframe');
    const podcastFrame = await waitFor(() => page.frames().find((f) => f.url().includes('/podcast-player')), 'podcast iframe');
    await waitFor(
      () => mseFrame.evaluate(() => {
        const v = document.querySelector('video');
        return Boolean(v && v.buffered.length > 0 && v.readyState >= 2);
      }),
      'MSE video iframe to buffer'
    );
    await mseFrame.evaluate(() => document.querySelector('video')?.pause());
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const info = await chrome.tabs.sendMessage(tab.id, { type: 'PROBE_MEDIA_INFO' }).catch(() => null);
        return Boolean(info && info.mseAvailable === true && info.isAudioOnly === false);
      }),
      'MSE video iframe to be detected first'
    );

    await podcastFrame.evaluate(() => window.__loadAudio());
    await waitFor(() => podcastFrame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'podcast audio metadata');
    await podcastFrame.evaluate(() => document.querySelector('audio').play());
    await waitFor(() => podcastFrame.evaluate(() => document.querySelector('audio').currentTime > 0.3), 'podcast audio playing');

    await waitFor(
      () => popup.evaluate(() => !document.getElementById('download-md-btn').hidden && document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
      'popup to detect playing podcast over paused MSE video iframe',
      6000
    );
    const probe = await popup.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return chrome.tabs.sendMessage(tab.id, { type: 'PROBE_MEDIA_INFO' });
    });
    assert.equal(probe.isAudioOnly, true, `probe: ${JSON.stringify(probe)}`);
    assert.ok(probe.plainFileSrc && probe.plainFileSrc.includes('/episode.mp3'), `probe: ${JSON.stringify(probe)}`);
    assert.equal(probe.mseAvailable, false, `probe: ${JSON.stringify(probe)}`);
  } finally {
    await browser.close();
  }
});
