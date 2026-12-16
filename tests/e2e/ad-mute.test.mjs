// YouTube ad detection (Option A): when .html5-video-player gains .ad-showing (or .ad-interrupting),
// the extension must immediately mute ASR (muteAsr: true) so ad audio does not pollute diarization
// or subtitles, and unmute (muteAsr: false) when the ad ends without resetting speaker clusters.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  SITE_HOST,
  startMockServer,
  extensionCopyGranting,
  launchWithExtension,
  patchSettings,
  attachFakeAsr,
  clickPopup,
  waitFor
} from './helpers.mjs';

let mock;
let asr;
before(async () => {
  mock = await startMockServer();
  asr = attachFakeAsr(mock.server);
});
after(async () => {
  asr.close();
  await mock.close();
});

test('YouTube .ad-showing toggles muteAsr true -> false without resetting speakers', async () => {
  const dir = extensionCopyGranting([SITE_HOST]);
  const { browser, worker } = await launchWithExtension(dir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}`, language: 'en' });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/beeps`);
    await waitFor(() => page.evaluate(() => {
      if (window.__mock?.error) throw new Error(`mock player: ${window.__mock.error}`);
      const v = document.querySelector('video');
      return window.__mock?.done && v && !v.paused && v.currentTime > 0.2;
    }), 'video to start playing', 15000);

    // Wrap the <video> in a YouTube-like .html5-video-player container.
    await page.evaluate(() => {
      const v = document.querySelector('video');
      const wrap = document.createElement('div');
      wrap.className = 'html5-video-player';
      v.parentNode.insertBefore(wrap, v);
      wrap.appendChild(v);
    });

    await clickPopup({ browser, worker, page }, 'Buffer Transcribe', 'mse-preload');
    await waitFor(() => asr.log.some((m) => m.type === 'mediaSync'), 'first mediaSync', 10000);

    asr.log.length = 0;

    // Simulate YouTube mid-roll ad starting.
    await page.evaluate(() => {
      document.querySelector('.html5-video-player').classList.add('ad-showing');
    });

    await waitFor(
      () => asr.log.some((m) => m.type === 'muteAsr' && m.muted === true),
      'muteAsr(true) when .ad-showing starts',
      5000
    );

    // Simulate ad ending.
    await page.evaluate(() => {
      document.querySelector('.html5-video-player').classList.remove('ad-showing');
    });

    await waitFor(
      () => asr.log.some((m) => m.type === 'muteAsr' && m.muted === false),
      'muteAsr(false) when .ad-showing ends',
      5000
    );

    const resets = asr.log.filter((m) => m.type === 'reset' && m.keepSpeakers !== true);
    assert.equal(resets.length, 0, `ad transition must not reset speakers: ${JSON.stringify(resets)}`);
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
