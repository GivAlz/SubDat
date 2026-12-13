// Bug 2: after widening the subtitle box (drag its right edge), a long subtitle must use
// the box's width instead of staying in a narrow column. Cached cues are laid out in even
// lines (not filled to the edge), so "uses the width" means: more characters per line,
// more of the cue on screen, and no line wrapping or overflowing inside the box.
// Real path: popup "Import .srt" -> "Play Cached Subtitles" (cache-only, no ASR server).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EXTENSION_DIR,
  startMockServer,
  launchWithExtension,
  patchSettings,
  openPopup,
  waitFor,
  waitForPlayerBuffered
} from './helpers.mjs';

// ~200-char cues: one long sentence, and ordinary dialogue made of several sentences
// (what a real subtitle / transcript looks like).
const CUES = {
  'one long sentence':
    'This is a deliberately long subtitle line that keeps going well past the usual forty two ' +
    'characters so that it has to wrap over several lines in the default caption box, and then ' +
    'should spread out once the box is widened.',
  'several sentences':
    'I told you we should have left much earlier. Now the trains are not running anymore. ' +
    'We will have to walk all the way back to the hotel tonight. Maybe we can find a taxi near the old station.'
};

let mock;
before(async () => {
  mock = await startMockServer();
});
after(() => mock.close());

// The overlay is a closed shadow root: reach .caption-box through CDP (pierce) and measure
// the rendered text lines with Range.getClientRects() on it.
async function measureCaptions(page) {
  const cdp = await page.createCDPSession();
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const find = (node) => {
      const attrs = node.attributes || [];
      const cls = attrs[attrs.indexOf('class') + 1];
      if (attrs.includes('class') && /\bcaption-box\b/.test(cls)) return node;
      for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) {
        const hit = find(child);
        if (hit) return hit;
      }
      return null;
    };
    const box = find(root);
    if (!box) return null;
    const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: box.backendNodeId });
    const { result } = await cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      returnByValue: true,
      functionDeclaration: `function () {
        const cs = getComputedStyle(this);
        const rect = this.getBoundingClientRect();
        const innerWidth = this.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        const visual = []; // visual text lines: rects grouped by their top
        for (const line of this.querySelectorAll('.caption-line')) {
          const range = document.createRange();
          range.selectNodeContents(line);
          for (const r of range.getClientRects()) {
            if (r.width < 1) continue;
            const row = visual.find((v) => Math.abs(v.top - r.top) < 4);
            if (row) { row.left = Math.min(row.left, r.left); row.right = Math.max(row.right, r.right); }
            else visual.push({ top: r.top, left: r.left, right: r.right });
          }
        }
        return {
          boxRect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width },
          innerWidth,
          captionLines: [...this.querySelectorAll('.caption-line')].map((l) => l.textContent),
          visualLineWidths: visual.sort((a, b) => a.top - b.top).map((v) => Math.round(v.right - v.left))
        };
      }`
    });
    return result.value;
  } finally {
    await cdp.detach();
  }
}

const summary = (m) => ({
  boxWidth: Math.round(m.boxRect.width),
  innerWidth: Math.round(m.innerWidth),
  visualLines: m.visualLineWidths.length,
  longestLine: Math.max(...m.visualLineWidths),
  fill: +(Math.max(...m.visualLineWidths) / m.innerWidth).toFixed(2),
  longestChars: Math.max(...m.captionLines.map((l) => l.length)),
  lines: m.captionLines
});

for (const [name, cueText] of Object.entries(CUES)) test(`long cached cue (${name}) fills a widened subtitle box`, async () => {
  const srtPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-srt-')), 'long.srt');
  fs.writeFileSync(srtPath, `1\n00:00:00,000 --> 00:01:00,000\n${cueText}\n`);
  assert.ok(cueText.length >= 190, `cue is ${cueText.length} chars`);

  const { browser, worker } = await launchWithExtension(EXTENSION_DIR);
  try {
    // ASR server deliberately offline (health 404s): cached replay must not need it.
    await patchSettings(worker, { serverUrl: `http://127.0.0.1:${mock.port}/offline` });
    const page = await browser.newPage();
    // localhost is pre-granted, so the popup can inject the overlay without a prompt.
    await page.goto(`http://localhost:${mock.port}/page`);
    await waitForPlayerBuffered(page.mainFrame());
    await page.bringToFront();

    const popup = await openPopup(browser, worker);
    await waitFor(() => popup.$('#import-srt-input'), 'popup');
    await (await popup.$('#import-srt-input')).uploadFile(srtPath);
    const toggleText = () => popup.$eval('#toggle-btn', (b) => b.textContent.trim());
    await waitFor(async () => (await toggleText()) === 'Play Cached Subtitles', '"Play Cached Subtitles" after import', 10000)
      .catch(async (err) => {
        const banner = await popup.$eval('#error-banner', (e) => e.textContent).catch(() => '');
        throw new Error(`${err.message}; toggle="${await toggleText()}" error-banner="${banner}"`);
      });
    await popup.click('#toggle-btn');

    const initial = await waitFor(async () => {
      const m = await measureCaptions(page);
      return m && m.visualLineWidths.length > 0 ? m : null;
    }, 'overlay captions');
    const control = summary(initial);
    console.log('default box:', JSON.stringify(control));
    assert.ok(control.visualLines >= 2, `control: long cue should wrap in the default box ${JSON.stringify(control)}`);

    // Drag the box's right edge 250 px to the right (box is centered: +500 px width).
    const { boxRect } = initial;
    const y = (boxRect.top + boxRect.bottom) / 2;
    await page.mouse.move(boxRect.right - 1, y);
    await page.mouse.down();
    await page.mouse.move(boxRect.right + 250, y, { steps: 10 });
    await page.mouse.up();

    await waitFor(async () => {
      const m = await measureCaptions(page);
      return m && m.boxRect.width > boxRect.width + 200 && m.visualLineWidths.length > 0 ? m : null;
    }, 'box to widen after dragging its right edge', 5000);
    await new Promise((r) => setTimeout(r, 500)); // let the debounced re-render land
    const widened = summary(await measureCaptions(page));
    console.log('widened box:', JSON.stringify(widened));

    assert.ok(widened.boxWidth > control.boxWidth + 200, `box did not widen: ${control.boxWidth} -> ${widened.boxWidth}`);
    for (const m of [control, widened]) {
      assert.equal(m.visualLines, m.lines.length, `a caption line wrapped inside the box: ${JSON.stringify(m)}`);
      assert.ok(m.fill <= 1, `a caption line overflows the box: ${JSON.stringify(m)}`);
    }
    assert.ok(
      widened.longestChars > control.longestChars,
      `characters per line did not grow: ${control.longestChars} -> ${widened.longestChars}`
    );
    assert.ok(
      widened.visualLines < control.visualLines || widened.lines.join(' ').length > control.lines.join(' ').length,
      `widening should need fewer lines (show more of the cue): ${control.visualLines} lines -> ${widened.visualLines} lines`
    );
  } finally {
    await browser.close();
    fs.rmSync(path.dirname(srtPath), { recursive: true, force: true });
  }
});
