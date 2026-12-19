// Live Transcribe must keep transcribing at a steady audio level even when the user
// sets the video volume to 0, mutes it, turns it down low, or turns it back up.
// Meanwhile, the page's video.volume / video.muted still reflect what the user chose,
// the offscreen speaker passthrough gain matches the user's volume, and stopping
// capture restores the video's native volume/muted state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SITE_HOST,
  startMockServer,
  extensionCopyGranting,
  launchWithExtension,
  patchSettings,
  attachFakeAsr,
  session,
  clickPopup,
  waitFor
} from './helpers.mjs';

// Generate a deterministic manifest key + matching Chrome extension ID so we can pass
// --allowlisted-extension-id for headless chrome.tabCapture testing.
function extensionCopyWithAllowlistedId() {
  const dir = extensionCopyGranting([]);
  const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const hash = crypto.createHash('sha256').update(der).digest();
  let extId = '';
  for (let i = 0; i < 16; i += 1) {
    extId += String.fromCharCode(97 + (hash[i] >> 4));
    extId += String.fromCharCode(97 + (hash[i] & 0x0f));
  }
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.key = der.toString('base64');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return { dir, extId };
}

async function pauseAt(page, t) {
  await page.evaluate(async (to) => {
    const v = document.querySelector('video');
    v.pause();
    v.currentTime = to;
    await new Promise((r) => (v.seeking ? v.addEventListener('seeked', r, { once: true }) : r()));
  }, t);
}

async function getOffscreenGain(worker) {
  return worker.evaluate(async () => {
    try {
      const resp = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_GET_PASSTHROUGH_GAIN' });
      return resp?.ok ? resp.gain : null;
    } catch {
      return null;
    }
  });
}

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

test('Live Transcribe keeps transcribing at constant RMS when user moves volume to 0, muted, 0.15, and 1.0', async () => {
  const { dir, extId } = extensionCopyWithAllowlistedId();
  const { browser, worker } = await launchWithExtension(dir, {
    ignoreDefaultArgs: ['--mute-audio'],
    extraArgs: [`--allowlisted-extension-id=${extId}`, '--disable-audio-output']
  });
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}`, language: 'en' });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${mock.port}/beeps`);
    await waitFor(() => page.evaluate(() => {
      if (window.__mock?.error) throw new Error(`mock player: ${window.__mock.error}`);
      const v = document.querySelector('video');
      return window.__mock?.done && v && !v.paused && v.currentTime > 0.2;
    }), 'beeps video to start playing', 15000);

    // Rewind to 0 and start with volume = 0 BEFORE starting Live Transcribe.
    await pauseAt(page, 0);
    await page.evaluate(() => {
      const v = document.querySelector('video');
      v.volume = 0;
      v.muted = false;
    });

    asr.log.length = 0;
    await clickPopup({ browser, worker, page }, 'Live Transcribe', 'live');

    // Start playing from 0 with volume = 0 (covers beep 1 at 3.0 s).
    await page.evaluate(() => document.querySelector('video').play());
    await waitFor(async () => {
      const g = await getOffscreenGain(worker);
      return g !== null && Math.abs(g - 0) < 0.01;
    }, 'initial offscreen passthrough gain = 0', 5000);

    // Wait until after beep 1 (3.0 s), then set volume = 0.8 + muted = true (covers beep 2 at 7.5 s).
    await waitFor(() => page.evaluate(() => document.querySelector('video').currentTime >= 5.0), 'past beep 1', 15000);
    const vol1 = await page.evaluate(() => {
      const v = document.querySelector('video');
      const seen = { volume: v.volume, muted: v.muted };
      v.volume = 0.8;
      v.muted = true;
      return seen;
    });
    assert.equal(vol1.volume, 0, 'page video.volume must remain 0 while capturing');
    assert.equal(vol1.muted, false, 'page video.muted must remain false');
    await waitFor(async () => {
      const g = await getOffscreenGain(worker);
      return g !== null && Math.abs(g - 0) < 0.01;
    }, 'offscreen passthrough gain = 0 when muted', 5000);

    // Wait until after beep 2 (7.5 s), then unmute at low volume = 0.15 (covers beep 3 at 12.5 s).
    await waitFor(() => page.evaluate(() => document.querySelector('video').currentTime >= 10.0), 'past beep 2', 15000);
    const vol2 = await page.evaluate(() => {
      const v = document.querySelector('video');
      const seen = { volume: v.volume, muted: v.muted };
      v.muted = false;
      v.volume = 0.15;
      return seen;
    });
    assert.equal(vol2.volume, 0.8, 'page video.volume must remain 0.8');
    assert.equal(vol2.muted, true, 'page video.muted must remain true');
    await waitFor(async () => {
      const g = await getOffscreenGain(worker);
      return g !== null && Math.abs(g - 0.15) < 0.02;
    }, 'offscreen passthrough gain = 0.15', 5000);

    // Wait until after beep 3 (12.5 s), then raise volume to 1.0 (covers beep 4 at 18.5 s).
    await waitFor(() => page.evaluate(() => document.querySelector('video').currentTime >= 15.0), 'past beep 3', 15000);
    await page.evaluate(() => {
      const v = document.querySelector('video');
      v.volume = 1.0;
    });
    await waitFor(async () => {
      const g = await getOffscreenGain(worker);
      return g !== null && Math.abs(g - 1.0) < 0.02;
    }, 'offscreen passthrough gain = 1.0', 5000);

    // Wait for all 4 beeps to be heard and transcribed.
    const heardBeeps = await waitFor(() => {
      const beeps = asr.log.filter((m) => /^beep [1-4]$/.test(m.heard || ''));
      const names = new Set(beeps.map((m) => m.heard));
      return names.size === 4 ? beeps : null;
    }, 'all 4 beeps transcribed despite volume=0 / muted / 0.15 / 1.0', 25000).catch((err) => {
      throw new Error(`${err.message}; heard=${JSON.stringify(asr.log.filter((m) => m.heard))}`);
    });

    // Verify ASR received consistent RMS across all 4 beeps regardless of user volume.
    const rmsValues = heardBeeps.map((b) => b.rms);
    const minRms = Math.min(...rmsValues);
    const maxRms = Math.max(...rmsValues);
    console.log('Live volume test heard:', JSON.stringify(heardBeeps));
    assert.ok(minRms > 0.1, `expected strong ASR RMS even at volume=0/muted/0.15, got ${JSON.stringify(heardBeeps)}`);
    assert.ok(
      maxRms / minRms < 1.25,
      `ASR RMS should stay constant across user volume changes (ratio ${(maxRms / minRms).toFixed(2)}): ${JSON.stringify(heardBeeps)}`
    );

    // Set user volume to 0.25 + muted before stopping, then verify native video restores to it.
    await page.evaluate(() => {
      const v = document.querySelector('video');
      v.volume = 0.25;
      v.muted = true;
    });
    await clickPopup({ browser, worker, page }, 'Stop Live Transcribe', null);

    const restored = await page.evaluate(() => {
      const v = document.querySelector('video');
      return { volume: v.volume, muted: v.muted };
    });
    assert.equal(restored.volume, 0.25, `video.volume must be restored after stop: ${JSON.stringify(restored)}`);
    assert.equal(restored.muted, true, `video.muted must be restored after stop: ${JSON.stringify(restored)}`);
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
