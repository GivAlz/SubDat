// Bug 1: on a non-DRM site whose player feeds unencrypted MSE audio, the popup must offer
// "Buffer Transcribe" (site already granted) or "Enable Buffer for this site" (not granted).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  EXTENSION_DIR,
  SITE_HOST,
  PLAYER_HOST,
  startMockServer,
  extensionCopyGranting,
  launchWithExtension,
  patchSettings,
  openPopup,
  waitFor,
  waitForPlayerBuffered
} from './helpers.mjs';

let mock;
before(async () => {
  mock = await startMockServer();
});
after(() => mock.close());

// Loads the page, waits for buffered audio, opens the popup over it and returns what it offers.
// clickToPlay: the page only has a poster (ARD-like); the popup is opened first, then the user
// starts playback while it is open, and the popup gets 15 s to pick up the buffered audio.
async function popupOfferFor(extDir, pagePath, { clickToPlay = false } = {}) {
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    // Fake ASR server online, so the test isolates the buffer logic (renderSession hides
    // the buffer options while the server is offline).
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}${pagePath}`);
    const playerFrame = pagePath === '/embed'
      ? await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe')
      : page.mainFrame();
    const player = clickToPlay ? null : await waitForPlayerBuffered(playerFrame);
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    const read = () =>
      popup.evaluate(() => {
        const btn = document.getElementById('toggle-btn');
        const enable = document.getElementById('enable-buffer-btn');
        return {
          toggle: btn.textContent.trim(),
          enableBuffer: enable.hidden ? null : enable.textContent.trim(),
          serverPill: document.getElementById('server-pill')?.textContent.trim() ?? null
        };
      });
    // Settle: server check + tab probe are async; stop early once something buffer-ish shows.
    let offer = await read();
    let atOpen = null;
    if (clickToPlay) {
      await new Promise((r) => setTimeout(r, 2000));
      atOpen = await read();
      await playerFrame.evaluate(() => document.getElementById('poster').click()); // user gesture
      await waitForPlayerBuffered(playerFrame);
    }
    const deadline = Date.now() + (clickToPlay ? 15000 : 8000);
    while (Date.now() < deadline && offer.toggle !== 'Buffer Transcribe' && !offer.enableBuffer) {
      await new Promise((r) => setTimeout(r, 250));
      offer = await read();
    }
    // What the page's content scripts report to the popup (same message the popup's probe sends).
    const probe = await popup.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const info = await chrome.tabs.sendMessage(tab.id, { type: 'PROBE_MEDIA_INFO' }).catch((e) => ({ error: e.message }));
      const origin = new URL(tab.url).origin + '/*';
      return {
        url: tab.url,
        topPermission: await chrome.permissions.contains({ origins: [origin] }),
        mseHookInstalled: info?.mseHookInstalled,
        mseAvailable: info?.mseAvailable,
        mseBufferedCount: info?.mseBufferedCount,
        hasDrm: info?.hasDrm,
        error: info?.error
      };
    });
    return { offer, atOpen, probe, player };
  } finally {
    await browser.close();
  }
}

const both = [SITE_HOST, PLAYER_HOST];

test('(a) granted origin, MSE video on the top page -> "Buffer Transcribe"', async () => {
  const dir = extensionCopyGranting(both);
  try {
    const r = await popupOfferFor(dir, '/page');
    assert.equal(r.offer.toggle, 'Buffer Transcribe', `popup offered: ${JSON.stringify(r)}`);
    assert.equal(r.probe.mseAvailable, true, `probe: ${JSON.stringify(r.probe)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(b) granted origins, MSE video in a cross-origin iframe -> "Buffer Transcribe"', async () => {
  const dir = extensionCopyGranting(both);
  try {
    const r = await popupOfferFor(dir, '/embed');
    assert.equal(r.offer.toggle, 'Buffer Transcribe', `popup offered: ${JSON.stringify(r)}`);
    assert.equal(r.probe.mseAvailable, true, `probe: ${JSON.stringify(r.probe)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('(d) granted origin, ARD-like click-to-play player started while the popup is open -> "Buffer Transcribe"', async () => {
  const dir = extensionCopyGranting(both);
  try {
    const r = await popupOfferFor(dir, '/lazy', { clickToPlay: true });
    assert.equal(r.offer.toggle, 'Buffer Transcribe', `popup offered: ${JSON.stringify(r)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const pagePath of ['/page', '/embed']) {
  test(`(c) not-granted origin (${pagePath}) -> "Enable Buffer for this site" (or Buffer)`, async () => {
    const r = await popupOfferFor(EXTENSION_DIR, pagePath);
    assert.ok(
      r.offer.enableBuffer === 'Enable Buffer for this site' || r.offer.toggle === 'Buffer Transcribe',
      `popup offered only: ${JSON.stringify(r)}`
    );
  });
}
