// Double-click word lookup: dblclick a caption word -> card (live kaikki.org) -> Save -> Esc ->
// Words tab list + Markdown / Anki TSV export. Cache-only path (import .srt), no ASR server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXTENSION_DIR, startMockServer, launchWithExtension, patchSettings, openPopup, waitFor, waitForPlayerBuffered } from './helpers.mjs';

const SENTENCE = 'Ti parlavo proprio di questo ieri sera.';
let mock;
before(async () => { mock = await startMockServer(); });
after(() => mock.close());

// Run `fn` (a function source taking (box, arg)) inside the closed shadow root, via CDP pierce.
async function inOverlay(page, fn, arg) {
  const cdp = await page.createCDPSession();
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const find = (n) => {
      const a = n.attributes || [];
      if (a.includes('class') && /\bcaption-box\b/.test(a[a.indexOf('class') + 1])) return n;
      for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) { const h = find(c); if (h) return h; }
      return null;
    };
    const box = find(root);
    if (!box) return null;
    const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: box.backendNodeId });
    const { result, exceptionDetails } = await cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId, returnByValue: true,
      functionDeclaration: `function (arg) { const box = this; const root = this.getRootNode(); return (${fn})(box, root, arg); }`,
      arguments: [{ value: arg }]
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || 'overlay eval failed');
    return result.value;
  } finally { await cdp.detach(); }
}

const wordRect = (page, word) => inOverlay(page, `(box, root, w) => {
  for (const line of box.querySelectorAll('.caption-line')) {
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode()); ) {
      const i = n.data.indexOf(w);
      if (i < 0) continue;
      const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + w.length);
      const b = r.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    }
  }
  return null;
}`, word);

const cardState = (page) => inOverlay(page, `(box, root) => {
  const c = root.querySelector('.word-card');
  return c ? { hidden: c.hidden, text: c.innerText, saveText: c.querySelector('.wc-save')?.textContent ?? null } : null;
}`);

const clickInCard = (page, sel) => inOverlay(page, `(box, root, s) => { root.querySelector('.word-card ' + s).click(); }`, sel);
const paused = (page) => page.evaluate(() => document.querySelector('video').paused);

async function setup(settings, srt = `1\n00:00:00,000 --> 00:01:00,000\n${SENTENCE}\n`, firstWord = 'parlavo') {
  const srtPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-srt-')), 'film.srt');
  fs.writeFileSync(srtPath, srt);
  const { browser, worker } = await launchWithExtension(EXTENSION_DIR);
  await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}/offline`, language: 'it', wordTargetLang: 'en', ...settings });
  const page = await browser.newPage();
  await page.goto(`http://localhost:${mock.port}/page`);
  await waitForPlayerBuffered(page.mainFrame());
  await page.bringToFront();
  const popup = await openPopup(browser, worker);
  await waitFor(() => popup.$('#import-srt-input'), 'popup');
  await (await popup.$('#import-srt-input')).uploadFile(srtPath);
  const toggle = () => popup.$eval('#toggle-btn', (b) => b.textContent.trim());
  await waitFor(async () => (await toggle()) === 'Play Cached Subtitles', 'Play Cached Subtitles', 10000);
  await popup.click('#toggle-btn');
  await waitFor(() => wordRect(page, firstWord), `caption with ${firstWord}`);
  return { browser, worker, page, popup, dir: path.dirname(srtPath) };
}

test('double-click a caption word: lookup, save, close, Words tab, exports', { timeout: 120000 }, async () => {
  const { browser, worker, page, popup, dir } = await setup({ wordLookupEnabled: true });
  try {
    assert.equal(await paused(page), false, 'video should be playing before lookup');
    const { x, y } = await wordRect(page, 'parlavo');
    await page.mouse.click(x, y, { count: 2 });

    // 3. paused, card visible, entry from live kaikki.org
    await waitFor(async () => (await cardState(page))?.hidden === false, 'word card visible', 5000);
    assert.equal(await paused(page), true, 'video should pause while the card is open');
    const loaded = await waitFor(async () => {
      const s = await cardState(page);
      return /parlare/i.test(s.text) ? s : null;
    }, 'lookup result with parlare', 30000);
    console.log('card text:', JSON.stringify(loaded.text));
    assert.match(loaded.text, /talk|speak/i, 'English translation');
    assert.match(loaded.text, /imperfect/i, 'form note');

    // 4. Save
    assert.equal(loaded.saveText, 'Save');
    await clickInCard(page, '.wc-save');
    await waitFor(async () => (await cardState(page)).saveText === 'Saved ✓', 'Saved ✓', 5000);
    const saved = await worker.evaluate(async () => (await chrome.storage.local.get('savedWords')).savedWords);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].lemma, 'parlare');
    assert.deepEqual(saved[0].forms, ['parlavo']);
    assert.match(saved[0].contexts[0].sentence, /parlavo/);
    assert.ok(saved[0].contexts[0].filmTitle, 'filmTitle set');

    // 5. Esc closes and resumes
    await page.keyboard.press('Escape');
    await waitFor(async () => (await cardState(page)).hidden === true, 'card hidden', 3000);
    await waitFor(async () => (await paused(page)) === false, 'video resumed', 3000);

    // 5b. The same word again: recognised as saved, Save becomes "Add this example"
    const again = await wordRect(page, 'parlavo');
    await page.mouse.click(again.x, again.y, { count: 2 });
    const seen = await waitFor(async () => {
      const s = await cardState(page);
      return /Saved before/.test(s?.text || '') && /parlare/i.test(s.text) ? s : null;
    }, 'saved-before line', 30000);
    assert.equal(seen.saveText, 'Add this example');
    await page.keyboard.press('Escape');
    await waitFor(async () => (await cardState(page)).hidden === true, 'card hidden again', 3000);

    // 6. Words tab + exports
    const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-dl-'));
    const cdp = await popup.createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    await popup.click('#tab-words');
    await waitFor(() => popup.$eval('#words-list', (u) => u.textContent.includes('parlare')), 'word listed');
    const exportAs = async (format, ext) => {
      await popup.select('#words-format', format);
      await popup.select('#words-which', 'all'); // the Markdown run must not skip the already-exported word
      await popup.click('#words-export-btn');
      const f = await waitFor(() => fs.readdirSync(downloads).find((n) => n.endsWith('.' + ext)), `${ext} download`, 10000);
      await waitFor(() => !fs.readdirSync(downloads).some((n) => n.endsWith('.crdownload')), 'download finished', 5000);
      return fs.readFileSync(path.join(downloads, f), 'utf8');
    };
    const md = await exportAs('md', 'md');
    console.log('--- MD ---\n' + md);
    assert.match(md, /^# .+/m);
    assert.match(md, /^## parlare/m);
    assert.match(md, /^- clicked: parlavo/m);
    const tsv = await exportAs('anki', 'tsv');
    console.log('--- TSV ---\n' + tsv);
    assert.match(tsv, /^#separator:tab/m);
    assert.match(tsv, /<b>parlavo<\/b>/);
    fs.rmSync(downloads, { recursive: true, force: true });
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wordLookupEnabled: false -> dblclick does not open the card', { timeout: 60000 }, async () => {
  const { browser, page, dir } = await setup({ wordLookupEnabled: false });
  try {
    const { x, y } = await wordRect(page, 'parlavo');
    await page.mouse.click(x, y, { count: 2 });
    await new Promise((r) => setTimeout(r, 1500));
    const s = await cardState(page);
    assert.ok(!s || s.hidden, 'card must stay hidden');
    assert.equal(await paused(page), false, 'video must keep playing');
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// German separable verb split over two cues: "rufe" is looked up as anrufen (the particle is in the
// next cue), "Also: rufen" switches, Save keeps the unit's headword and kind.
test('separable verb across cues: anrufen, Also: rufen, saved as anrufen', { timeout: 120000 }, async () => {
  const srt = '1\n00:00:00,000 --> 00:00:40,000\nIch rufe dich\n\n2\n00:00:40,000 --> 00:01:20,000\nmorgen an.\n';
  const { browser, worker, page, dir } = await setup({ wordLookupEnabled: true, language: 'de' }, srt, 'rufe');
  try {
    const { x, y } = await wordRect(page, 'rufe');
    await page.mouse.click(x, y, { count: 2 });
    const unit = await waitFor(async () => {
      const s = await cardState(page);
      return /Part of: anrufen \(separable verb\)/.test(s?.text || '') ? s : null;
    }, 'card with anrufen', 30000);
    console.log('card text:', JSON.stringify(unit.text));
    assert.match(unit.text, /Also:\s*rufen/);
    await clickInCard(page, '.wc-alt');
    const plain = await waitFor(async () => {
      const s = await cardState(page);
      return /Also:\s*anrufen/.test(s?.text || '') && !/Part of/.test(s.text) ? s : null;
    }, 'switched to rufen', 15000);
    assert.match(plain.text, /^rufen/m);
    await clickInCard(page, '.wc-alt');
    await waitFor(async () => /Part of: anrufen/.test((await cardState(page))?.text || ''), 'back to anrufen', 15000);
    await clickInCard(page, '.wc-save');
    await waitFor(async () => (await cardState(page)).saveText === 'Saved ✓', 'Saved ✓', 5000);
    const [saved] = await worker.evaluate(async () => (await chrome.storage.local.get('savedWords')).savedWords);
    assert.deepEqual([saved.lemma, saved.kind, saved.forms], ['anrufen', 'separable', ['rufe']]);
    assert.equal(saved.contexts[0].sentence, 'Ich rufe dich morgen an.');
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
