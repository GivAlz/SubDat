// A live stream (ardmediathek.de/live, YouTube live) has only a few seconds buffered ahead of the
// playhead, so Buffer Transcribe cannot run ahead of it: the popup must offer Live Transcribe
// even on a granted origin with unencrypted MSE audio.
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

for (const mode of ['growing', 'infinity']) {
  test(`granted origin, live MSE stream (${mode} duration) -> "Live Transcribe", no Buffer`, async () => {
    const { browser, worker } = await launchWithExtension(extDir);
    try {
      await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
      const page = await browser.newPage();
      await page.goto(`http://${SITE_HOST}:${mock.port}/live?mode=${mode}`);
      // A few live segments in, playing near the live edge.
      const player = await waitFor(() => page.evaluate(() => {
        const v = document.querySelector('video');
        if (window.__mock?.error) throw new Error(`mock player: ${window.__mock.error}`);
        return window.__mock?.appended >= 4 && !v.paused
          ? { appended: window.__mock.appended, t: v.currentTime, duration: v.duration, ahead: v.buffered.end(v.buffered.length - 1) - v.currentTime }
          : null;
      }), 'live player to play a few segments', 20000);
      await page.bringToFront();

      const popup = await openPopup(browser, worker);
      const read = () => popup.evaluate(() => {
        const enable = document.getElementById('enable-buffer-btn');
        return {
          toggle: document.getElementById('toggle-btn').textContent.trim(),
          enableBuffer: enable.hidden ? null : enable.textContent.trim(),
          status: document.getElementById('status-banner')?.textContent.trim() ?? null
        };
      });
      let offer = await read();
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !/^Live stream/.test(offer.status || '')) {
        await new Promise((r) => setTimeout(r, 250));
        offer = await read();
      }
      const probe = await popup.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const info = await chrome.tabs.sendMessage(tab.id, { type: 'PROBE_MEDIA_INFO' });
        return { mseAvailable: info?.mseAvailable, isLive: info?.isLive };
      });
      const detail = JSON.stringify({ offer, probe, player });
      assert.equal(probe.mseAvailable, true, `MSE audio must still be available: ${detail}`);
      assert.equal(probe.isLive, true, `probe must report a live stream: ${detail}`);
      assert.equal(offer.toggle, 'Live Transcribe', detail);
      assert.equal(offer.enableBuffer, null, detail);
      assert.match(offer.status, /^Live stream/, detail);
    } finally {
      await browser.close();
    }
  });
}
