// A jump cuts the audio in the middle of a word (here: a 1 s beep). When the gap is filled later, the word
// must come out whole and once, on both sides of the gap: video (MSE segments) and podcast (plain file).
// Unit tests: scripts/test_plain_file.mjs (padSlice, RunEdges), scripts/test_subtitle_cache.mjs (joinCues).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  SITE_HOST, PLAYER_HOST, startMockServer, attachFakeAsr, extensionCopyGranting, launchWithExtension,
  patchSettings, openPopup, waitFor
} from './helpers.mjs';

let mock;
let asr;
let extDir;
before(async () => {
  mock = await startMockServer();
  asr = attachFakeAsr(mock.server);
  extDir = extensionCopyGranting([SITE_HOST, PLAYER_HOST]);
});
after(async () => {
  await asr.close();
  await mock.close();
  fs.rmSync(extDir, { recursive: true, force: true });
});

// Opens `path`, runs prepare(page), starts Buffer Transcribe, then run({ page, cues }).
async function buffered(path, prepare, run) {
  asr.log.length = 0;
  const { browser, worker } = await launchWithExtension(extDir);
  try {
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}`, language: 'en' });
    const page = await browser.newPage();
    await page.goto(`http://${SITE_HOST}:${mock.port}${path}`);
    await prepare(page);
    await page.bringToFront();
    const popup = await openPopup(browser, worker);
    await waitFor(
      () => popup.evaluate(() => document.getElementById('toggle-btn').textContent.trim() === 'Buffer Transcribe'),
      'Buffer Transcribe offer'
    );
    await popup.evaluate(() => document.getElementById('toggle-btn').click());
    const cues = () => worker.evaluate(async () => ((await chrome.storage.session.get('transcript')).transcript || []).map((c) => [c.startSec, c.endSec]));
    await run({ page, popup, cues });
  } finally {
    mock.slow.upTo(1);
    await browser.close();
  }
}
const near = (cue, start, end) => Math.abs(cue[0] - start) < 0.15 && Math.abs(cue[1] - end) < 0.15;
const heard = () => asr.log.filter((m) => m.heard).map((m) => [m.startSec, m.endSec]);

// The tone plays from 7.5 to 8.5 s, across the 8 s segment boundary.
for (const [name, first, then, fill] of [
  ['transcription stopped inside the word', [0, 1, 2, 3], [8, 9, 10], [4, 5, 6, 7]],
  ['transcription started inside the word', [4, 5, 6, 7], [8, 9, 10], [0, 1, 2, 3]]
]) {
  test(`video: ${name}, then the gap is filled`, async () => {
    const append = (page, segs) => page.evaluate((s) => window.__append(...s), segs);
    await buffered('/manual', async (page) => {
      await waitFor(() => page.evaluate(() => Boolean(window.__append)), 'player');
      await append(page, first);
      await page.evaluate((t) => { document.querySelector('video').currentTime = t; }, first[0] * 2 + 0.5);
    }, async ({ page, cues }) => {
      await waitFor(() => asr.log.filter((m) => m.type === 'seek' || m.type === 'mediaSync' && !('playheadSec' in m)).length >= 4, 'the first run');
      await append(page, then);
      await waitFor(async () => (await cues()).some((c) => near(c, 18.5, 19.5)), 'the part after');
      await append(page, fill);
      await waitFor(async () => (await cues()).some((c) => near(c, 7.5, 8.5)), `the whole word; heard ${JSON.stringify(heard())}`, 15000);
      await new Promise((r) => setTimeout(r, 1000));
      const all = await cues();
      assert.equal(all.filter((c) => c[1] > 7 && c[0] < 9).length, 1, `once: ${JSON.stringify(all)}`);
      assert.ok(heard().some((h) => h[1] - h[0] < 0.7), `it was cut the first time: ${JSON.stringify(heard())}`);
    });
  });
}

// The .m4a's first 40% ends inside the beep at 65 s; the listener jumps into the one at 105 s.
test('podcast: stopped inside one word, restarted inside another, then the gap is filled', async () => {
  mock.slow.upTo(0.4);
  let frame;
  await buffered('/podcast?slow=m4a', async (page) => {
    frame = await waitFor(() => page.frames().find((f) => f.url().includes(`${PLAYER_HOST}:`)), 'player iframe');
    await waitFor(() => frame.evaluate(() => document.querySelector('audio')?.readyState >= 1), 'audio metadata');
  }, async ({ popup, cues }) => {
    await waitFor(() => heard().length >= 6, 'the start');
    await frame.evaluate(() => { document.querySelector('audio').currentTime = 105.5; });
    await new Promise((r) => setTimeout(r, 1500)); // position reaches the offscreen page
    mock.slow.upTo(1);
    await waitFor(() => popup.evaluate(() => document.getElementById('latency-chip').textContent.trim() === 'Done'), 'Done', 30000);
    const all = await cues();
    assert.equal(all.length, 15, JSON.stringify(all));
    all.forEach((c, i) => assert.ok(near(c, 5 + 10 * i, 6 + 10 * i), `word ${i}: ${c}`));
    assert.equal(heard().filter((h) => h[1] - h[0] < 0.7).length, 2, `both were cut the first time: ${JSON.stringify(heard())}`);
  });
});
