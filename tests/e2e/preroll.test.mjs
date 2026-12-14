// A pre-roll ad played in the video's own <video> (YouTube): its own MediaSource and timeline
// from 0, then the video in a new MediaSource, again from 0, same URL. The ad's cues must not
// stand in for the video's own at the same times, nor be cached under the video.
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
  clickPopup,
  measure,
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

const MAIN_KEY = `web:${SITE_HOST}/preroll`;

test('pre-roll ad then the video in the same <video>: the video shows its own cues, the ad is not cached', async () => {
  const dir = extensionCopyGranting([SITE_HOST]);
  const { browser, worker } = await launchWithExtension(dir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}`, language: 'en' });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/preroll`);
    await waitFor(() => page.evaluate(() => {
      if (window.__mock?.error) throw new Error(`mock player: ${window.__mock.error}`);
      return window.__mock?.done && document.querySelector('video').currentTime > 0.3;
    }), 'ad to play');
    await page.evaluate(async () => {
      const v = document.querySelector('video');
      v.pause();
      v.currentTime = 0;
      await new Promise((r) => (v.seeking ? v.addEventListener('seeked', r, { once: true }) : r()));
    });
    await clickPopup({ browser, worker, page }, 'Buffer Transcribe', 'mse-preload');

    const ad = await measure(page, 6.5);
    console.log('during the ad:', JSON.stringify(ad));
    assert.ok(ad.ad1 !== undefined && ad.ad2 !== undefined, `the ad's own cues not shown during the ad: ${JSON.stringify(ad)}`);

    await waitFor(() => page.evaluate(() => {
      if (window.__mock?.error) throw new Error(`mock player: ${window.__mock.error}`);
      const v = document.querySelector('video');
      return window.__main && window.__mock?.done && !v.paused && v.currentTime > 0.1 && v.currentTime < 1.5;
    }), 'the video to play after the ad', 20000);
    const seen = await measure(page, 14);
    console.log('the video after the ad:', JSON.stringify(seen), 'asr:', JSON.stringify(asr.log.filter((m) => m.heard || m.type !== 'mediaSync')));
    assert.ok(seen.ad1 === undefined && seen.ad2 === undefined, `the ad's cues shown over the video: ${JSON.stringify(seen)}`);
    for (const n of [1, 2, 3]) {
      const at = seen[n];
      assert.ok(at !== undefined, `beep ${n} never shown after the ad: ${JSON.stringify(seen)}`);
      const off = at - BEEPS[n - 1].sec;
      assert.ok(off >= EARLIEST && off <= LATEST, `beep ${n} shown at ${at}s for audio at ${BEEPS[n - 1].sec}s`);
    }

    const records = await worker.evaluate(() => new Promise((resolve, reject) => {
      const req = indexedDB.open('subdat-cache-v1');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const all = req.result.transaction('titles').objectStore('titles').getAll();
        all.onsuccess = () => resolve(all.result.map((r) => ({ mediaKey: r.mediaKey, cues: r.cues.map((c) => c.text) })));
        all.onerror = () => reject(all.error);
      };
    }));
    console.log('cached:', JSON.stringify(records));
    for (const r of records) {
      assert.ok(!r.cues.some((t) => /^ad \d$/.test(t)), `ad cues cached under ${r.mediaKey}: ${JSON.stringify(r.cues)}`);
    }
    const main = records.find((r) => r.mediaKey === MAIN_KEY);
    assert.ok(main && ['beep 1', 'beep 2', 'beep 3'].every((t) => main.cues.includes(t)), `the video's cues not cached under ${MAIN_KEY}: ${JSON.stringify(records)}`);
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
