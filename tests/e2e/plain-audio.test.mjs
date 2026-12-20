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

test('(g) 150 s MP3: growing chunks (15, 15, 30, 60, 30 s) arrive complete and in order', async () => {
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
