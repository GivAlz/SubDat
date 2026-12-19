// Browser WebGPU model management:
// 1. In Welcome, starting a download shows "Stop & remove"; clicking it cancels the
//    in-progress download, closes the idle offscreen doc, deletes partial Cache Storage
//    entries (both transformers-cache and experimental_transformers-hash-cache), and
//    resets state to 'none' without stale progress resurrecting it.
// 2. In the Popup Settings tab, the user can download, stop & remove, and remove the
//    downloaded WebGPU model, staying in sync with chrome.storage.local.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  extensionCopyGranting,
  launchWithExtension,
  openPopup,
  waitFor
} from './helpers.mjs';

async function seedPartialModelCaches(worker) {
  await worker.evaluate(async () => {
    const c1 = await caches.open('transformers-cache');
    await c1.put('https://huggingface.co/fake/partial.onnx', new Response('partial-bytes'));
    const c2 = await caches.open('experimental_transformers-hash-cache');
    await c2.put('https://huggingface.co/fake/partial.onnx', new Response('hash-bytes'));
  });
}

async function listTransformersCaches(worker) {
  return worker.evaluate(async () => {
    const keys = await caches.keys();
    return keys.filter((k) => k.includes('transformers'));
  });
}

async function getBrowserModel(worker) {
  return worker.evaluate(async () => (await chrome.storage.local.get('browserModel')).browserModel || null);
}

test('Welcome: Stop & remove cancels in-progress download and deletes partial caches', async () => {
  const dir = extensionCopyGranting([]);
  const { browser, worker } = await launchWithExtension(dir);
  try {
    const extId = new URL(worker.url()).hostname;
    const welcome = await browser.newPage();
    await welcome.goto(`chrome-extension://${extId}/welcome/welcome.html`);

    await waitFor(
      () => welcome.evaluate(() => !document.getElementById('download-btn').hidden),
      'Welcome Download button visible'
    );

    // Seed partial cache entries as if some model files had already been fetched.
    await seedPartialModelCaches(worker);
    assert.equal((await listTransformersCaches(worker)).length, 2);

    // Start download from Welcome.
    await welcome.click('#download-btn');
    await waitFor(
      () => welcome.evaluate(() => {
        const stopBtn = document.getElementById('stop-remove-btn');
        const dlBtn = document.getElementById('download-btn');
        const prog = document.getElementById('progress-wrap');
        return !stopBtn.hidden && dlBtn.hidden && !prog.hidden;
      }),
      'Welcome Stop & remove button and progress bar during download',
      10000
    );

    // Stop & remove mid-download.
    await welcome.click('#stop-remove-btn');

    await waitFor(
      async () => {
        const m = await getBrowserModel(worker);
        const remaining = await listTransformersCaches(worker);
        return m?.state === 'none' && remaining.length === 0;
      },
      'browserModel state=none and all transformers caches deleted',
      10000
    );

    // Wait briefly and confirm no late progress/error event resurrects the cancelled download.
    await new Promise((r) => setTimeout(r, 800));
    const afterModel = await getBrowserModel(worker);
    assert.equal(afterModel?.state, 'none', `cancelled download must stay none: ${JSON.stringify(afterModel)}`);
    assert.deepEqual(await listTransformersCaches(worker), []);

    const ui = await welcome.evaluate(() => ({
      downloadHidden: document.getElementById('download-btn').hidden,
      stopHidden: document.getElementById('stop-remove-btn').hidden,
      removeHidden: document.getElementById('remove-btn').hidden,
      progressHidden: document.getElementById('progress-wrap').hidden,
      errorHidden: document.getElementById('model-error').hidden
    }));
    assert.deepEqual(ui, {
      downloadHidden: false,
      stopHidden: true,
      removeHidden: true,
      progressHidden: true,
      errorHidden: true
    });
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Popup: download, stop & remove, and remove ready WebGPU model from Settings', async () => {
  const dir = extensionCopyGranting([]);
  const { browser, worker } = await launchWithExtension(dir);
  try {
    const popup = await openPopup(browser, worker);
    await popup.click('#tab-settings');

    const readUi = () => popup.evaluate(() => ({
      downloadHidden: document.getElementById('browser-model-download-btn').hidden,
      stopHidden: document.getElementById('browser-model-stop-btn').hidden,
      readyHidden: document.getElementById('browser-model-ready').hidden,
      removeHidden: document.getElementById('browser-model-remove-btn').hidden,
      progressHidden: document.getElementById('browser-model-progress-wrap').hidden
    }));

    // Initially none -> Download button visible.
    await waitFor(async () => !(await readUi()).downloadHidden, 'Popup Download button visible');

    // Simulate a ready downloaded model with cached files -> Remove button visible.
    await seedPartialModelCaches(worker);
    await worker.evaluate(() => chrome.storage.local.set({
      browserModel: { state: 'ready', progress: 1, loadedBytes: 100, totalBytes: 100, modelId: 'test', sizeLabel: '100 MB', error: '' }
    }));

    await waitFor(async () => {
      const ui = await readUi();
      return !ui.readyHidden && !ui.removeHidden && ui.downloadHidden;
    }, 'Popup Ready badge and Remove button');

    // Click Remove -> clears caches and returns to Download button.
    await popup.click('#browser-model-remove-btn');
    await waitFor(async () => {
      const m = await getBrowserModel(worker);
      const remaining = await listTransformersCaches(worker);
      const ui = await readUi();
      return m?.state === 'none' && remaining.length === 0 && !ui.downloadHidden && ui.removeHidden;
    }, 'Popup Remove deletes model and resets UI');

    // Start download from Popup -> Stop & remove appears -> click it -> cancelled and cleaned up.
    await seedPartialModelCaches(worker);
    await popup.click('#browser-model-download-btn');
    await waitFor(async () => {
      const ui = await readUi();
      return !ui.stopHidden && !ui.progressHidden && ui.downloadHidden;
    }, 'Popup Stop & remove during download');

    await popup.click('#browser-model-stop-btn');
    await waitFor(async () => {
      const m = await getBrowserModel(worker);
      const remaining = await listTransformersCaches(worker);
      const ui = await readUi();
      return m?.state === 'none' && remaining.length === 0 && !ui.downloadHidden && ui.stopHidden;
    }, 'Popup Stop & remove cancels download and cleans caches');
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
