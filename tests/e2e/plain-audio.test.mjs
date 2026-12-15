// A podcast page embedding a hosted player whose <audio> plays a plain file (no MediaSource),
// site already granted for Buffer. The popup must (a) not offer "Download transcript" for an
// earlier capture's leftover transcript and (b) not promise Buffer Transcribe it cannot deliver.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  SITE_HOST,
  PLAYER_HOST,
  startMockServer,
  extensionCopyGranting,
  launchWithExtension,
  patchSettings,
  openPopup,
  waitFor
} from './helpers.mjs';

let mock;
let extDir;
before(async () => {
  mock = await startMockServer();
  extDir = extensionCopyGranting([SITE_HOST, PLAYER_HOST]);
});
after(async () => {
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
  test(`(b) plain audio file, granted, ${play ? 'playing' : 'not started'} -> Live Transcribe, no Buffer promise`, async () => {
    const r = await popupOverPodcast({ play });
    assert.equal(r.toggle, 'Live Transcribe', `popup showed: ${JSON.stringify(r)}`);
    assert.equal(r.enableBuffer, null, `popup showed: ${JSON.stringify(r)}`);
    assert.doesNotMatch(r.status, /Start the video/, `popup showed: ${JSON.stringify(r)}`);
    assert.match(r.status, /plain audio file/, `popup showed: ${JSON.stringify(r)}`);
  });
}
