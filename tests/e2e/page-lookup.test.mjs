// Word lookup on a plain web page: select a word -> PAGE_WORD_LOOKUP (what the right-click menu and
// the Alt+L shortcut send) -> card alone, no captions -> Save -> the word sits under Websites, no images.
// Live kaikki.org, AI off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EXTENSION_DIR, SITE_HOST, launchWithExtension, patchSettings, openPopup, startMockServer, waitFor } from './helpers.mjs';

const ARTICLE = `<!doctype html><html lang="it"><head><title>Una giornata qualunque | Il Giornale Finto</title></head><body>
<article><p>Era tardi. Ieri sera <b>ti</b> parlavo proprio di questo con Marco. Poi siamo usciti.</p></article></body></html>`;

// The card's text and whether the caption box shows, from inside the closed shadow root (CDP pierce).
async function overlay(page) {
  const cdp = await page.createCDPSession();
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const find = (n) => {
      const a = n.attributes || [];
      if (a.includes('class') && /\bword-card\b/.test(a[a.indexOf('class') + 1])) return n;
      for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) { const h = find(c); if (h) return h; }
      return null;
    };
    const card = find(root);
    if (!card) return null;
    const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: card.backendNodeId });
    const { result } = await cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId, returnByValue: true,
      functionDeclaration: `function () {
        const box = this.getRootNode().querySelector('.caption-box');
        return { hidden: this.hidden, text: this.innerText, saveText: this.querySelector('.wc-save')?.textContent ?? null,
          captionsShown: getComputedStyle(box).display !== 'none' };
      }`
    });
    return result.value;
  } finally { await cdp.detach(); }
}
const clickSave = async (page) => {
  const cdp = await page.createCDPSession();
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const find = (n) => (n.attributes?.includes('class') && /\bwc-save\b/.test(n.attributes[n.attributes.indexOf('class') + 1]) ? n
      : [...(n.children || []), ...(n.shadowRoots || [])].map(find).find(Boolean) || null);
    const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: find(root).backendNodeId });
    await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: 'function () { this.click(); }' });
  } finally { await cdp.detach(); }
};

test('select a word on a web page: card only, save under Websites, no images', { timeout: 90000 }, async () => {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(ARTICLE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { browser, worker } = await launchWithExtension(EXTENSION_DIR);
  try {
    await patchSettings(worker, { wordLookupEnabled: true, wordAiEnabled: false, wordTargetLang: 'en' });
    const page = await browser.newPage();
    const url = `http://localhost:${server.address().port}/2026/giornata`;
    await page.goto(url);
    await page.bringToFront();
    // A double-click selection of "parlavo" (with the space before it, as some pages give).
    await page.evaluate(() => {
      const text = document.querySelector('p').lastChild; // " parlavo proprio di questo con Marco. Poi siamo usciti."
      const r = document.createRange();
      r.setStart(text, 0);
      r.setEnd(text, ' parlavo'.length);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });

    // What lookUpSelection (service worker) does on the menu click / shortcut.
    await worker.evaluate(async (u) => {
      const [tab] = await chrome.tabs.query({ url: u });
      await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ['i18n.js', 'content/overlay-renderer.js', 'content/word-ai.js', 'content/overlay.js'] });
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.tabs.sendMessage(tab.id, { type: 'PAGE_WORD_LOOKUP', settings }, { frameId: 0 });
    }, url);

    const card = await waitFor(async () => {
      const s = await overlay(page);
      return s && !s.hidden && /parlare/i.test(s.text) ? s : null;
    }, 'card with parlare', 30000);
    console.log('card text:', JSON.stringify(card.text));
    assert.equal(card.captionsShown, false, 'no caption box on a web page');
    assert.match(card.text, /talk|speak/i);

    await clickSave(page);
    await waitFor(async () => (await overlay(page)).saveText === 'Saved ✓', 'Saved ✓', 5000);
    const [w] = await worker.evaluate(async () => (await chrome.storage.local.get('savedWords')).savedWords);
    const c = w.contexts[0];
    assert.equal(w.lemma, 'parlare');
    assert.equal(w.lang, 'it');
    assert.equal(c.sentence, 'Ieri sera ti parlavo proprio di questo con Marco.');
    assert.equal(c.filmKey, 'page:localhost/2026/giornata');
    assert.equal(c.filmTitle, 'Una giornata qualunque | Il Giornale Finto');
    assert.equal(c.time, null);
    assert.equal(c.frameKey, undefined, 'no word frames');
    const films = await worker.evaluate(async () => (await chrome.storage.local.get('savedFilms')).savedFilms);
    assert.equal(Object.keys(films || {}).length, 0, 'no title record to review');

    // Esc closes the card.
    await page.keyboard.press('Escape');
    await waitFor(async () => (await overlay(page)).hidden === true, 'card closed', 3000);

    // Words page: a "Websites" section with the site, its page inside.
    const words = await browser.newPage();
    await words.goto(worker.url().replace('/background/service-worker.js', '/words/words.html'));
    await waitFor(() => words.$('#side .nav'), 'words page');
    await words.evaluate(() => [...document.querySelectorAll('.nav')].find((b) => b.textContent.includes('Websites')).click());
    const lib = await waitFor(async () => {
      const t = await words.$eval('#content', (el) => el.textContent);
      return t.includes('localhost') ? t : null;
    }, 'website tile');
    assert.match(lib, /1 page/);
    await words.evaluate(() => document.querySelector('.tile').click());
    await waitFor(async () => (await words.$eval('#content', (el) => el.textContent)).includes('parlare'), 'word in the website view');
  } finally {
    await browser.close();
    server.close();
  }
});

// Copy of extension/ holding the all-sites grant the Option + double-click checkbox asks for
// (stands in for an accepted prompt: the popup's request then resolves at once).
function extensionCopyWithAllSites() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-ext-'));
  fs.cpSync(EXTENSION_DIR, dir, { recursive: true });
  const file = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.host_permissions.push('https://*/*', 'http://*/*');
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  return dir;
}

test('Option + double-click: setting on, lookup on an open page; the buffer stays per site', { timeout: 90000 }, async () => {
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(ARTICLE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const mock = await startMockServer();
  const extDir = extensionCopyWithAllSites();
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { wordLookupEnabled: true, wordAiEnabled: false, wordTargetLang: 'en', serverUrl: `http://127.0.0.1:${mock.port}` });
    const page = await browser.newPage();
    await page.goto(`http://localhost:${server.address().port}/2026/giornata`); // open before the setting goes on
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(() => popup.$('#page-dblclick-toggle'), 'popup');
    assert.match(await popup.$eval('#page-dblclick-label', (e) => e.textContent), /^(Option|Alt) \+ double-click/);
    await popup.$eval('#page-dblclick-toggle', (c) => c.click()); // in the Settings tab (evaluate counts as a user gesture)
    await waitFor(() => worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts({ ids: ['subdat-page-dblclick'] })).length === 1), 'listener registered');
    await popup.close();

    // A plain double-click only selects; with Alt (Option) the card opens.
    await waitFor(() => worker.evaluate(async () => { // added to the already open page (isolated world)
      const [tab] = await chrome.tabs.query({ url: 'http://localhost/*' });
      const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => Boolean(window.__subdatPageDblclick) });
      return r.result;
    }), 'listener on the open page');
    const at = await page.evaluate(() => {
      const text = document.querySelector('p').lastChild;
      const r = document.createRange();
      r.setStart(text, 3);
      r.setEnd(text, 4);
      const b = r.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    });
    await page.mouse.click(at.x, at.y, { count: 2 });
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(await overlay(page), null, 'plain double-click: no card');
    await page.keyboard.down('Alt');
    await page.mouse.click(at.x, at.y, { count: 2 });
    await page.keyboard.up('Alt');
    const card = await waitFor(async () => {
      const s = await overlay(page);
      return s && !s.hidden && /parlare/i.test(s.text) ? s : null;
    }, 'card with parlare', 30000);
    assert.match(card.text, /^parlavo/);
    await page.keyboard.press('Escape');
    await waitFor(async () => (await overlay(page)).hidden === true, 'card closed', 3000);

    // Off again: the listener goes; on a page still running it, Option + double-click does nothing,
    // while the shortcut / right-click path (lookUpSelection) still opens the card.
    const popupOff = await openPopup(browser, worker);
    await waitFor(() => popupOff.$eval('#page-dblclick-toggle', (c) => c.checked), 'checkbox shows on');
    await popupOff.$eval('#page-dblclick-toggle', (c) => c.click());
    await waitFor(() => worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts({ ids: ['subdat-page-dblclick'] })).length === 0), 'listener unregistered');
    assert.equal(await worker.evaluate(async () => (await chrome.storage.local.get('settings')).settings.pageDblclickLookup), false);
    await popupOff.close();
    await page.bringToFront();
    await page.evaluate(() => getSelection().removeAllRanges());
    await page.keyboard.down('Alt');
    await page.mouse.click(at.x, at.y, { count: 2 });
    await page.keyboard.up('Alt');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await overlay(page)).hidden, true, 'setting off: Option + double-click opens nothing');
    await worker.evaluate(async () => { // what the Alt+L shortcut and the right-click menu do
      const [tab] = await chrome.tabs.query({ url: 'http://localhost/*' });
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.tabs.sendMessage(tab.id, { type: 'PAGE_WORD_LOOKUP', settings }, { frameId: 0 });
    });
    await waitFor(async () => {
      const s = await overlay(page);
      return s && !s.hidden && /parlare/i.test(s.text);
    }, 'card from the shortcut path', 30000);
    await page.keyboard.press('Escape');

    // The all-sites grant doesn't enable the buffer on a site never enabled.
    const video = await browser.newPage();
    await video.goto(`http://${SITE_HOST}:${mock.port}/page`);
    await video.bringToFront();
    const popup2 = await openPopup(browser, worker);
    const offer = await waitFor(() => popup2.evaluate(() => {
      const b = document.getElementById('enable-buffer-btn');
      return b.hidden ? null : b.textContent.trim();
    }), 'buffer offer');
    assert.equal(offer, 'Enable Buffer for this site');
    const mse = await worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts({ ids: ['subdat-dynamic-mse-hook'] })).map((x) => x.matches));
    assert.ok(!mse.flat().some((m) => m.startsWith('https://*/') || m.startsWith('http://*/')), `MSE hook not on every site: ${JSON.stringify(mse)}`);
  } finally {
    await browser.close();
    server.close();
    mock.close();
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});
