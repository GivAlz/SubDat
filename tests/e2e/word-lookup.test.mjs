// Double-click word lookup: dblclick a caption word -> card (live kaikki.org) -> Save -> Esc ->
// Words page (review of the new title, list) + Markdown / Anki TSV export. Cache-only path (import .srt), no ASR server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EXTENSION_DIR, startMockServer, launchWithExtension, patchSettings, openPopup, waitFor, waitForPlayerBuffered } from './helpers.mjs';

const SENTENCE = 'Ti parlavo proprio di questo ieri sera.';
let mock;
let llm;
before(async () => { mock = await startMockServer(); llm = await startFakeLlm(); });
after(() => { mock.close(); llm.close(); });

// Fake Ollama (/api/chat, /api/tags): answers any word-ai.js schema with placeholder values
// ("mock explanation", "mock translation"...); a prompt containing "guasto" gets HTTP 500.
async function startFakeLlm() {
  const fill = (s, key) => (s.type === 'object'
    ? Object.fromEntries(Object.entries(s.properties || {}).map(([k, v]) => [k, fill(v, k)]))
    : s.type === 'array' ? [] : s.type === 'integer' ? s.minimum ?? 1 : s.type === 'boolean' ? true : `mock ${key}`);
  const prompts = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/tags') return send(200, { models: [{ name: 'mock' }] });
    const { messages, format } = JSON.parse(body);
    prompts.push(messages.at(-1).content);
    if (messages.some((m) => m.content.includes('guasto'))) return send(500, { error: 'model exploded' });
    send(200, { message: { role: 'assistant', content: JSON.stringify(fill(format)) } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, prompts, close: () => new Promise((r) => server.close(r)) };
}
const llmSettings = () => ({
  wordAiEnabled: true, wordAiEngine: 'local', wordAiLocalApi: 'ollama', wordAiLocalUrl: `http://127.0.0.1:${llm.port}`, wordAiLocalModel: 'mock'
});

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

// The Words page, opened from the popup's Words bar.
async function openWordsPage(browser, popup) {
  const tab = browser.waitForTarget((t) => t.url().endsWith('/words/words.html'), { timeout: 10000 });
  await popup.click('#words-bar');
  const page = await (await tab).asPage();
  await waitFor(() => page.$('#side .nav'), 'words page');
  return page;
}
const clickNav = (page, label) => page.evaluate((l) => [...document.querySelectorAll('.nav')].find((b) => b.textContent.includes(l)).click(), label);
const contentText = (page) => page.$eval('#content', (c) => c.textContent);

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

test('double-click a caption word: lookup, save, close, Words page, exports', { timeout: 120000 }, async () => {
  const { browser, worker, page, popup, dir } = await setup({ wordLookupEnabled: true });
  try {
    assert.equal(await paused(page), false, 'video should be playing before lookup');
    await waitFor(() => page.evaluate(() => document.querySelector('video').currentTime > 5), 'played 5 s (frames to pick from)', 15000);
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
    const fk = saved[0].contexts[0].frameKey;
    const shots = fk ? await worker.evaluate(async (k) => (await chrome.storage.local.get(k))[k], fk) : [];
    assert.ok(shots.length === 3 && shots.every((u) => u.startsWith('data:image/jpeg')), `word frames: ${shots.length}`);
    console.log(`word frames: ${shots.length}, ${shots.map((u) => Math.round(u.length / 1024) + ' KB').join(', ')}`);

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

    // 6. Words page: the new title waits for review, then the list + exports
    const films = await worker.evaluate(async () => (await chrome.storage.local.get('savedFilms')).savedFilms);
    const [film] = Object.values(films || {});
    assert.equal(film?.reviewed, false, 'a record for the title, to review');
    console.log(`title record: ${film.frames.length} frame(s), page image ${JSON.stringify(film.pageImage)}`);
    const words = await openWordsPage(browser, popup);
    const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-dl-'));
    const cdp = await words.createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    await waitFor(async () => (await contentText(words)).includes('New additions (1)'), 'review strip');
    await words.locator('::-p-text(Looks good)').click();
    await waitFor(async () => !(await contentText(words)).includes('New additions'), 'title reviewed');
    assert.equal(Object.values(await worker.evaluate(async () => (await chrome.storage.local.get('savedFilms')).savedFilms))[0].reviewed, true);
    await clickNav(words, 'All words');
    await waitFor(async () => (await contentText(words)).includes('parlare'), 'word listed');
    await waitFor(() => words.$('.word-thumb .thumb-hint'), 'word thumb bound'); // onclick is set once the frames load
    await words.click('.word-thumb');
    await (await waitFor(() => words.$('#img-popover .pop-shot'), 'word frame picker')).click();
    await waitFor(async () => (await storedWords(worker))[0].contexts[0].frame === 0, 'frame picked');
    const exportAs = async (format, ext) => {
      await words.$eval('#only-new', (c) => { c.checked = false; }); // the Markdown run must not skip the already-exported word
      await words.click(format === 'md' ? '#export-md' : '#export-anki');
      const f = await waitFor(() => fs.readdirSync(downloads).find((n) => n.endsWith('.' + ext)), `${ext} download`, 10000);
      await waitFor(() => !fs.readdirSync(downloads).some((n) => n.endsWith('.crdownload')), 'download finished', 5000);
      return fs.readFileSync(path.join(downloads, f), 'utf8');
    };
    const md = await exportAs('md', 'md');
    console.log('--- MD ---\n' + md);
    assert.match(md, /^# .+/m);
    assert.match(md, /^## parlare/m);
    assert.match(md, /\*from\* \*\*parlavo\*\*/);
    assert.match(md, /^!\[\]\(data:image\/jpeg;base64,/m, 'the picked frame');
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

// Saved first (on an earlier card), then "Explain with AI": the store gets the notes and the Words page shows them.
test('saved word, then Explain with AI: notes stored and shown on the Words page', { timeout: 120000 }, async () => {
  const { browser, worker, page, popup, dir } = await setup({ wordLookupEnabled: true, ...llmSettings() },
    `1\n00:00:00,000 --> 00:01:00,000\n${SENTENCE}\n\n2\n00:01:00,000 --> 00:01:10,000\nNon ricordo.\n`);
  try {
    const { x, y } = await wordRect(page, 'parlavo');
    await page.mouse.click(x, y, { count: 2 });
    await waitFor(async () => (await cardState(page))?.saveText === 'Save' && /parlare/i.test((await cardState(page)).text), 'card ready', 30000);
    await clickInCard(page, '.wc-save');
    await waitFor(async () => (await cardState(page)).saveText === 'Saved ✓', 'Saved ✓', 5000);
    // Saved on an earlier card: close it, open the same word again, then Explain.
    await page.keyboard.press('Escape');
    await waitFor(async () => { const c = await cardState(page); return !c || c.hidden; }, 'card closed', 5000);
    await page.mouse.click(x, y, { count: 2 });
    await waitFor(async () => /parlare/i.test((await cardState(page))?.text || ''), 'card reopened', 30000);
    await waitFor(() => inOverlay(page, `(box, root) => Boolean(root.querySelector('.word-card .wc-explain'))`), 'Explain button', 10000);
    await clickInCard(page, '.wc-explain');
    await waitFor(async () => /mock explanation/.test((await cardState(page)).text), 'explanation on the card', 10000);
    const prompt = llm.prompts.findLast((p) => p.includes('Fill these fields'));
    assert.match(prompt, /Context after[^\n]*\nNon ricordo\.\n/, 'the next cue is the context');
    assert.ok(!prompt.includes('Context before'), 'nothing before the first cue');
    const ai = await waitFor(async () => {
      const [w] = (await worker.evaluate(async () => (await chrome.storage.local.get('savedWords')).savedWords)) || [];
      return w?.ai?.status === 'ready' ? w.ai : null;
    }, 'stored ai notes', 10000);
    assert.equal(ai.explanation, 'mock explanation');
    const words = await openWordsPage(browser, popup);
    await clickNav(words, 'All words');
    // The list shows the AI meaning with the ✦ marker.
    await waitFor(() => words.$eval('.word-row .mean', (m) => m.textContent.includes('mock meaning') && Boolean(m.querySelector('.ai-dot'))).catch(() => false),
      'AI meaning in the list', 5000);
    await (await waitFor(() => words.$('.word-link'), 'word in the list')).click(); // the explanation is shown in the study view
    await waitFor(async () => (await contentText(words)).includes('mock explanation'), 'explanation on the Words page', 5000);
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The context sent with "Explain with AI" belongs to the clicked line, not to the cue on screen (cue 1 here).
test('Explain with AI context: a transcript row, and a web page\'s own text', { timeout: 120000 }, async () => {
  const { browser, worker, page, dir } = await setup({ wordLookupEnabled: true, ...llmSettings() },
    ['00:00:00,000 --> 00:01:00,000\n' + SENTENCE, '00:01:00,000 --> 00:01:10,000\nNon ricordo.', '00:01:10,000 --> 00:01:20,000\nPeccato davvero.']
      .map((c, i) => `${i + 1}\n${c}\n`).join('\n'));
  const toPage = (message) => worker.evaluate(async (m) => {
    const tab = (await chrome.tabs.query({})).find((t) => t.url.endsWith('/page'));
    await chrome.tabs.sendMessage(tab.id, m, { frameId: 0 });
  }, message);
  const explainPrompt = async (word) => {
    const seen = llm.prompts.length;
    await waitFor(() => inOverlay(page, `(box, root, w) => { const c = root.querySelector('.word-card'); return c && c.innerText.includes(w) && Boolean(c.querySelector('.wc-explain')); }`, word), `Explain button for ${word}`, 30000);
    await clickInCard(page, '.wc-explain');
    return waitFor(() => llm.prompts.slice(seen).find((p) => p.includes('Fill these fields')), 'explain prompt', 10000);
  };
  try {
    // What the transcript panel sends for a double-clicked row (time: the row's start).
    await toPage({ type: 'RENDERER_ACTION', action: { type: 'wordLookup', word: 'ricordo', sentence: 'Non ricordo.', time: 60 } });
    const row = await explainPrompt('ricordo');
    assert.ok(row.includes(`Context before (for nuance only, do NOT translate):\n${SENTENCE}\n`), row.slice(0, 400));
    assert.ok(row.includes('Context after (for nuance only, do NOT translate):\nPeccato davvero.\n'), row.slice(0, 400));

    await page.evaluate(() => {
      const p = document.createElement('p');
      p.textContent = 'Il gatto dorme.';
      document.body.append(p);
      const r = document.createRange();
      r.setStart(p.firstChild, 3);
      r.setEnd(p.firstChild, 8);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
    await toPage({ type: 'PAGE_WORD_LOOKUP' });
    const web = await explainPrompt('gatto');
    assert.ok(web.includes('Subtitle line: "Il gatto dorme."') && !web.includes('Context '), web.slice(0, 400));
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Saved words without notes, written straight to storage (a word: [lemma, lang, film]).
const seedWords = (worker, words) => worker.evaluate(async (words) => {
  const savedWords = words.map(([lemma, lang, film], i) => ({
    id: `w${i}`, lemma, lang, target: 'en', pos: '', formNote: '', translations: [], definitions: [], ai: null, forms: [lemma],
    contexts: [{ word: lemma, sentence: `Una frase con ${lemma}.`, lineTranslation: '', time: 1, filmKey: film, filmTitle: film, savedAt: '' }],
    savedAt: '', exported: { anki: null, md: null }
  }));
  await chrome.storage.local.set({ savedWords });
}, words);
const storedWords = (worker) => worker.evaluate(async () => (await chrome.storage.local.get('savedWords')).savedWords);

test('Words page: Add AI notes, shows why a note failed', { timeout: 90000 }, async () => {
  const { browser, worker } = await launchWithExtension(EXTENSION_DIR);
  try {
    await patchSettings(worker, llmSettings());
    await seedWords(worker, [['guasto', 'it', 'Film A'], ['casa', 'it', 'Film A'], ['Haus', 'de', 'Film B']]);
    const job = await openWordsPage(browser, await openPopup(browser, worker));
    await waitFor(() => job.$eval('#ai-btn', (b) => !b.closest('[hidden]') && b.textContent === 'Add AI notes (3)'), 'Add AI notes (3)', 10000);
    await job.click('#ai-btn');
    const words = await waitFor(async () => {
      const w = await storedWords(worker);
      return w.filter((x) => x.ai?.status === 'ready').length === 2 ? w : null;
    }, 'two words with notes', 20000);
    assert.deepEqual(words.filter((x) => x.ai?.status === 'ready').map((x) => x.lemma).sort(), ['Haus', 'casa']);
    const progress = await waitFor(async () => {
      const t = await job.$eval('#ai-progress', (p) => p.textContent);
      return /^3\/3/.test(t) ? t : null;
    }, 'job finished', 10000);
    assert.match(progress, /guasto.*model exploded/, 'the failure reason is shown');
  } finally {
    await browser.close();
  }
});

test('Words page: language filter scopes the list, Add AI notes and export', { timeout: 90000 }, async () => {
  const { browser, worker } = await launchWithExtension(EXTENSION_DIR);
  try {
    await patchSettings(worker, llmSettings());
    await seedWords(worker, [['casa', 'it', 'Film A'], ['cane', 'it', 'Film A'], ['Haus', 'de', 'Film B']]);
    const words = await openWordsPage(browser, await openPopup(browser, worker));
    await waitFor(() => words.$eval('#ai-btn', (b) => b.textContent === 'Add AI notes (3)'), 'Add AI notes (3)', 10000);
    const langs = await words.$$eval('.nav', (b) => b.map((x) => x.textContent));
    assert.ok(langs.some((t) => /German/.test(t)) && langs.some((t) => /Italian/.test(t)), `languages: ${langs}`);
    await clickNav(words, 'German');
    await clickNav(words, 'All words');
    await waitFor(() => words.$eval('#ai-btn', (b) => b.textContent === 'Add AI notes (1)'), 'Add AI notes (1)', 5000);
    const listed = await contentText(words);
    assert.ok(listed.includes('Haus') && !listed.includes('casa'), `list scoped to German: ${listed}`);

    const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-dl-'));
    const cdp = await words.createCDPSession();
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await words.click('#export-md');
    const f = await waitFor(() => fs.readdirSync(downloads).find((n) => n.endsWith('.md')), 'md download', 10000);
    await waitFor(() => !fs.readdirSync(downloads).some((n) => n.endsWith('.crdownload')), 'download finished', 5000);
    const md = fs.readFileSync(path.join(downloads, f), 'utf8');
    fs.rmSync(downloads, { recursive: true, force: true });
    assert.match(md, /^## Haus/m);
    assert.doesNotMatch(md, /^## casa/m);

    await words.click('#ai-btn'); // scoped to the language
    await waitFor(async () => (await storedWords(worker)).find((x) => x.lemma === 'Haus').ai?.status === 'ready', 'Haus noted', 20000);
    await new Promise((r) => setTimeout(r, 1000));
    assert.deepEqual((await storedWords(worker)).filter((x) => x.ai).map((x) => x.lemma), ['Haus'], 'only the German word');
  } finally {
    await browser.close();
  }
});
