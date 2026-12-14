// YouTube appends each ~10 s WebM/Opus audio Cluster in several appendBuffer calls as it
// downloads: a first piece starting with the Cluster ID, then 16 KiB pieces starting mid-block.
// Buffer Transcribe must send the ASR server all of the audio, not just each first piece (it
// lost ~90% on YouTube). Same for fMP4 whose mdat is split across appends.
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
  waitFor,
  waitForPlayerBuffered
} from './helpers.mjs';

let mock;
let asr;
let extDir;
before(async () => {
  mock = await startMockServer();
  asr = attachFakeAsr(mock.server);
  extDir = extensionCopyGranting([SITE_HOST]);
});
after(async () => {
  asr.close();
  await mock.close();
  fs.rmSync(extDir, { recursive: true, force: true });
});

// Buffer Transcribe from 0 on a player appending in pieces: the media time the fake ASR server
// received audio for must cover >= 90% of the media.
async function assertFullAudio(query) {
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}`, language: 'en' });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}/chunked?${query}`);
    const player = await waitForPlayerBuffered(page.mainFrame());
    const duration = await page.evaluate(async () => {
      const v = document.querySelector('video');
      v.pause();
      v.currentTime = 0;
      await new Promise((r) => (v.seeking ? v.addEventListener('seeked', r, { once: true }) : r()));
      return v.duration;
    });
    asr.heard.clear();
    asr.log.length = 0;
    await clickPopup({ browser, worker, page }, 'Buffer Transcribe', 'mse-preload');
    const want = 0.9 * duration;
    const heardSec = () => asr.heard.size / 10;
    await waitFor(() => heardSec() >= want, `${want.toFixed(1)} s of audio at the server`, 30000).catch(() => {});
    const detail = JSON.stringify({
      query,
      player,
      duration,
      heardSec: heardSec(),
      asr: asr.log.filter((m) => m.type !== 'mediaSync').slice(0, 40)
    });
    console.log(`${query}: server received ${heardSec()} s of ${duration.toFixed(2)} s`);
    assert.ok(heardSec() >= want, `server received ${heardSec()} s of ${duration} s audio: ${detail}`);
  } finally {
    await browser.close();
  }
}

test('YouTube-like WebM/Opus: 10 s Clusters appended as a 16 KiB first piece + 16 KiB pieces', async () => {
  await assertFullAudio('fixture=webm&first=16384&chunk=16384');
});

test('fMP4 (beeps) with each mdat split across appends', async () => {
  // The fixture's segments are 0.5-4 KB: pieces scaled down, the first still holding the moof.
  await assertFullAudio('fixture=beeps&first=600&chunk=256');
});
