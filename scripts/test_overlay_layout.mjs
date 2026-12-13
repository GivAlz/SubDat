// Self-check for the pure layout functions in extension/content/overlay-renderer.js.
// Run: node scripts/test_overlay_layout.mjs
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const file = new URL('../extension/content/overlay-renderer.js', import.meta.url);
const ctx = { innerWidth: 1280, OffscreenCanvas: class { getContext() { return { measureText: (t) => ({ width: t.length * 10 }) }; } } };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(file, 'utf8'), ctx);
const L = ctx.__subdatOverlayLayout;
assert.ok(L, '__subdatOverlayLayout not exposed');

// Fake measurer: glyph width scales with font size, so font/width effects are testable.
const measure = (t, fs) => t.length * fs * 0.5;
const base = { fontSize: 22, maxLines: 2, maxCharsPerLine: 30, overlayOpacity: 0.8, captionWidth: null, captionLines: null };
const text = 'The quick brown fox jumps over the lazy dog and keeps running through the forest until night falls. '.repeat(3).trim();
const seg = (id, speakerId, t) => ({ id, speakerId, confirmedText: t, liveText: '', words: null, isFinal: true });
const lay = (segs, s) => L.computeDisplayLines(segs, { ...base, ...s }, null, measure);
const maxChars = (r) => Math.max(...r.visibleLines.map((l) => l.charCount));
const checks = {
  'lines never exceed max chars'() {
    const r = lay([seg('a', 0, text)], { maxLines: 4 });
    assert.ok(r.visibleLines.length > 0);
    assert.ok(maxChars(r) <= 30, `got ${maxChars(r)}`);
  },
  'only last maxLines kept'() {
    const all = lay([seg('a', 0, text)], { maxLines: 4, captionLines: 12 });
    assert.ok(all.visibleLines.length > 2, 'text should wrap to >2 lines');
    const r = lay([seg('a', 0, text)], { maxLines: 2 });
    assert.equal(r.visibleLines.length, 2);
    const tail = all.visibleLines.slice(-2).map((l) => l.charCount);
    assert.deepEqual(r.visibleLines.map((l) => l.charCount), tail);
  },
  'captionLines overrides maxLines'() {
    assert.equal(L.effectiveMaxLines({ maxLines: 2, captionLines: 3 }), 3);
    assert.equal(lay([seg('a', 0, text)], { maxLines: 1, captionLines: 3 }).visibleLines.length, 3);
  },
  'dialogue dash with two speakers'() {
    const r = lay([seg('a', 0, 'Hello there my friend.'), seg('b', 1, 'Hi, how are you?')], {});
    assert.equal(r.showDialogueDashes, true);
    assert.equal(lay([seg('a', 0, 'Hello there my friend.')], {}).showDialogueDashes, false);
  },
  'wider caption box -> more chars per line'() {
    const n = L.effectiveMaxCharsPerLine({ ...base, captionWidth: 400 }, text, measure);
    const w = L.effectiveMaxCharsPerLine({ ...base, captionWidth: 900 }, text, measure);
    assert.ok(w > n, `${w} !> ${n}`);
  },
  'bigger font -> fewer chars per line'() {
    const s = L.effectiveMaxCharsPerLine({ ...base, captionWidth: 700, fontSize: 18 }, text, measure);
    const b = L.effectiveMaxCharsPerLine({ ...base, captionWidth: 700, fontSize: 36 }, text, measure);
    assert.ok(b < s, `${b} !< ${s}`);
  },
  'clamps bound inputs'() {
    assert.deepEqual([L.clampMaxLines(99), L.clampMaxLines(-5), L.clampMaxLines('x')], [4, 1, 2]);
    assert.deepEqual([L.clampMaxCharsPerLine(999), L.clampMaxCharsPerLine(1), L.clampMaxCharsPerLine(NaN)], [120, 16, 42]);
    assert.deepEqual([L.clampFontSize(99), L.clampFontSize(1)], [44, 14]);
    assert.deepEqual([L.clampOpacity(5), L.clampOpacity(0)], [1, 0.1]);
    assert.deepEqual([L.clampCaptionLines(99), L.clampCaptionLines(0), L.clampCaptionLines(null)], [12, 1, null]);
    assert.deepEqual([L.clampCaptionWidth(10), L.clampCaptionWidth(9999), L.clampCaptionWidth(null)], [240, Math.round(1280 * 0.98), null]);
  },
  'long cached cue: every word is on screen at some time'() {
    // A whole-utterance cue like the server's studio finals (~180 chars, 0.25 s per word).
    const tokens = text.split(' ');
    const cue = { text, startSec: 0, endSec: tokens.length / 4, words: tokens.map((w, i) => ({ text: w, start: i / 4, end: (i + 1) / 4 })) };
    const seen = new Set();
    for (let t = -0.5; t <= cue.endSec + 1; t += 0.05) {
      const page = L.cuePageAt(cue, t, base, measure);
      const r = lay([seg('a', 0, page.text)], {});
      assert.ok(r.visibleLines.length <= 2);
      const shown = r.visibleLines.map((l) => l.confirmedPart).join(' ');
      assert.equal(shown, page.text, `page overflows maxLines at t=${t}`);
      page.words.forEach((w) => seen.add(w.start));
    }
    assert.equal(seen.size, tokens.length, 'some words were never shown');
    assert.equal(L.cuePageAt(cue, 0, base, measure).words[0].text, 'The', 'first page shows the opening words');
    const short = { text: 'Hello there.', words: [{ text: 'Hello', start: 0 }, { text: 'there.', start: 0.3 }] };
    assert.equal(L.cuePageAt(short, 5, base, measure), short, 'cue that fits is unchanged');
  },
  'buffered session in a resized box: every word reaches the screen'() {
    // overlay.js only runs in a page: lift the cue picker out of its source.
    const src = fs.readFileSync(new URL('../extension/content/overlay.js', import.meta.url), 'utf8');
    const grab = (name) => {
      const i = src.indexOf(`  function ${name}(`);
      let j = src.indexOf('{', i);
      for (let d = 0; j < src.length; j += 1) if (src[j] === '{') d += 1; else if (src[j] === '}' && --d === 0) break;
      return src.slice(i, j + 1);
    };
    // Glyph widths vary, so maxChars depends on the text measured (as with the real canvas).
    const W = (c) => ("iljtf.,;:!' ".includes(c) ? 0.28 : 'mwMW'.includes(c) ? 0.85 : c >= 'A' && c <= 'Z' ? 0.68 : 0.52);
    const glyphs = (t, fs) => [...t].reduce((a, c) => a + W(c), 0) * fs;
    for (const captionWidth of [500, 700, 1000]) {
      const S = { ...base, maxCharsPerLine: 42, captionWidth };
      const picker = new Function('L', 'S', 'measure', `
        ${src.match(/const (CUE_|MIN_|RESIZED_HISTORY)[A-Z_]+ = [\d.]+;/g).join('\n')}
        const { cleanText } = L;
        const cuePageAt = (c, t, s) => L.cuePageAt(c, t, s, measure);
        const state = { cachedCueTimings: [], visibleCueSince: new Map(), settings: S };
        const sizeSettings = () => ({ fontSize: S.fontSize, captionWidth: S.captionWidth, captionLines: S.captionLines });
        const isCaptionResized = () => true;
        ${grab('computeCachedCueTimings')}
        ${grab('findActiveCachedCues')}
        return { state, computeCachedCueTimings, findActiveCachedCues };`)(L, S, glyphs);

      // Studio-like cues: 3-60 words, back to back or after a pause.
      let seed = 1;
      const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
      const vocab = 'the quick brown fox jumps over lazy dog and keeps running Bundesregierung heute gesagt dass'.split(' ');
      const cues = [];
      let t = 0;
      for (let c = 0; c < 40; c += 1) {
        const words = [];
        for (let i = 3 + Math.floor(rnd() * 58); i > 0; i -= 1) {
          const d = 0.15 + rnd() * 0.5;
          words.push({ text: `${vocab[Math.floor(rnd() * vocab.length)]}${rnd() < 0.1 ? '.' : ''}#${cues.length}.${words.length}`, start: t, end: t + d });
          t += d + 0.02;
        }
        cues.push({ id: `c${c}`, text: words.map((w) => w.text).join(' '), startSec: words[0].start, endSec: words.at(-1).end, words });
        t += rnd() < 0.3 ? 2 + rnd() * 2 : 0.05;
      }
      picker.state.cachedCueTimings = picker.computeCachedCueTimings(cues);
      const seen = new Set();
      for (let now = 0; now < t + 3; now += 0.04) {
        const segs = picker.findActiveCachedCues(now).map((c) => seg(c.id, 0, c.text));
        for (const l of L.computeDisplayLines(segs, S, null, glyphs).visibleLines) l.confirmedPart.split(' ').forEach((w) => seen.add(w));
      }
      const never = cues.flatMap((c) => c.words.map((w) => w.text)).filter((w) => !seen.has(w));
      assert.equal(never.length, 0, `width ${captionWidth}: never shown: ${never.slice(0, 6).join(' ')}`);
    }
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(checks)) {
  try { fn(); } catch (e) { failed++; console.error(`FAIL: ${name}: ${e.message}`); }
}
if (failed) { console.error(`LAYOUT-FAIL (${failed})`); process.exit(1); }
console.log('LAYOUT-OK');
