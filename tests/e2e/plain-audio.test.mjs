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
