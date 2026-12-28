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
const base = { fontSize: 22, maxLines: 2, maxCharsPerLine: 30, overlayOpacity: 0.8, captionWidth: null };
const text = 'The quick brown fox jumps over the lazy dog and keeps running through the forest until night falls. '.repeat(3).trim();
const seg = (id, speakerId, t) => ({ id, speakerId, confirmedText: t, liveText: '', words: null, isFinal: true });
const lay = (segs, s) => L.computeDisplayLines(segs, { ...base, ...s }, null, measure);
const maxChars = (r) => Math.max(...r.visibleLines.map((l) => l.charCount));
// overlay.js only runs in a page: lift functions out of its source.
const src = fs.readFileSync(new URL('../extension/content/overlay.js', import.meta.url), 'utf8');
const grab = (name) => {
  const i = src.indexOf(`  function ${name}(`);
  let j = src.indexOf('{', i);
  for (let d = 0; j < src.length; j += 1) if (src[j] === '{') d += 1; else if (src[j] === '}' && --d === 0) break;
  return src.slice(i, j + 1);
};
const checks = {
  'lines never exceed max chars'() {
    const r = lay([seg('a', 0, text)], { maxLines: 4 });
    assert.ok(r.visibleLines.length > 0);
    assert.ok(maxChars(r) <= 30, `got ${maxChars(r)}`);
  },
  'only last maxLines kept'() {
    const all = lay([seg('a', 0, text)], { maxLines: 5 });
    assert.ok(all.visibleLines.length > 2, 'text should wrap to >2 lines');
    const r = lay([seg('a', 0, text)], { maxLines: 2 });
    assert.equal(r.visibleLines.length, 2);
    const tail = all.visibleLines.slice(-2).map((l) => l.charCount);
    assert.deepEqual(r.visibleLines.map((l) => l.charCount), tail);
  },
  'line count is exactly maxLines (2-5), live and balanced'() {
    const long = text.repeat(2);
    for (const n of [2, 3, 4, 5]) {
      assert.equal(lay([seg('a', 0, long)], { maxLines: n }).visibleLines.length, n);
      assert.equal(lay([seg('a', 0, long)], { maxLines: n, balanced: true }).visibleLines.length, n);
    }
    assert.equal(lay([seg('a', 0, long)], { maxLines: 9 }).visibleLines.length, 5);
  },
  'default box: big fonts get fewer chars per line, so lines never wrap in the browser'() {
    const at = (fontSize) => L.effectiveMaxCharsPerLine({ ...base, maxCharsPerLine: 42, fontSize }, measure);
    assert.equal(at(22), 42, 'default size keeps the 42-char setting');
    assert.ok(at(40) < 42 && at(40) * 40 * 0.5 <= 680 - 36, `40 px: ${at(40)} chars overflow the 680 px box`);
  },
  'dialogue dash with two speakers'() {
    const r = lay([seg('a', 0, 'Hello there my friend.'), seg('b', 1, 'Hi, how are you?')], {});
    assert.equal(r.showDialogueDashes, true);
    assert.equal(lay([seg('a', 0, 'Hello there my friend.')], {}).showDialogueDashes, false);
  },
  'wider caption box -> more chars per line'() {
    const n = L.effectiveMaxCharsPerLine({ ...base, captionWidth: 400 }, measure);
    const w = L.effectiveMaxCharsPerLine({ ...base, captionWidth: 900 }, measure);
    assert.ok(w > n, `${w} !> ${n}`);
  },
  'bigger font -> fewer chars per line'() {
    const s = L.effectiveMaxCharsPerLine({ ...base, captionWidth: 700, fontSize: 18 }, measure);
    const b = L.effectiveMaxCharsPerLine({ ...base, captionWidth: 700, fontSize: 36 }, measure);
    assert.ok(b < s, `${b} !< ${s}`);
  },
  'clamps bound inputs'() {
    assert.deepEqual([L.clampMaxLines(99), L.clampMaxLines(-5), L.clampMaxLines('x'), L.clampMaxLines(null)], [5, 2, 2, 2]);
    assert.deepEqual([L.clampMaxCharsPerLine(999), L.clampMaxCharsPerLine(1), L.clampMaxCharsPerLine(NaN)], [120, 16, 42]);
    assert.deepEqual([L.clampFontSize(99), L.clampFontSize(1)], [44, 14]);
    assert.deepEqual([L.clampOpacity(5), L.clampOpacity(-1), L.clampOpacity(0), L.clampOpacity(NaN)], [1, 0, 0, 0.82]);
    assert.deepEqual([L.clampCaptionWidth(10), L.clampCaptionWidth(9999), L.clampCaptionWidth(null)], [240, Math.round(1280 * 0.98), null]);
  },
  'long cached cue: every word is on screen at some time'() {
    // A whole-utterance cue like the server's studio finals (~180 chars, 0.25 s per word).
    const tokens = text.split(' ');
    const cue = { text, startSec: 0, endSec: tokens.length / 4, words: tokens.map((w, i) => ({ text: w, start: i / 4, end: (i + 1) / 4 })) };
    const seen = new Set();
    for (let t = -0.5; t <= cue.endSec + 1; t += 0.05) {
      const page = L.cuePageAt(cue, t, base, measure);
      const r = lay([seg('a', 0, page.text)], { balanced: true });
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
  'balanced lines: as few as greedy, even, breaking after punctuation'() {
    const toks = (t) => t.split(' ').map((text) => ({ text, isLive: false }));
    const widths = (lines) => lines.map((l) => l.map((x) => x.text).join(' ').length);
    const w = widths(L.balanceTokens(toks('one two three four five six seven eight nine ten eleven'), 30));
    assert.equal(w.length, 2);
    assert.ok(Math.abs(w[0] - w[1]) <= 6, `uneven: ${w}`);
    const lines = L.balanceTokens(toks('If it rains tomorrow, we will stay at home all day'), 30);
    assert.equal(lines[0].at(-1).text, 'tomorrow,', 'clause break wins when it stays near even');
    assert.equal(L.balanceTokens(toks('short line'), 30).length, 1);
  },
  'balanced lines: each sentence on its own line while the budget allows'() {
    const toks = 'Yes. I know what you mean. We should go.'.split(' ').map((text) => ({ text, isLive: false }));
    const text = (lines) => Array.from(lines, (l) => l.map((x) => x.text).join(' '));
    assert.deepEqual(text(L.balancedLines(toks, 60, 3)), ['Yes.', 'I know what you mean.', 'We should go.']);
    assert.deepEqual(text(L.balancedLines(toks, 60, 2)), ['Yes. I know what you mean.', 'We should go.']);
    assert.equal(L.balancedLines(toks, 60, 1).length, 1);
  },
  'balanced layout: a cue never shares a line with the one before it'() {
    const r = lay([seg('a', 0, 'Short one.'), seg('b', 0, 'Next cue here.')], { balanced: true, maxCharsPerLine: 60 });
    assert.deepEqual(Array.from(r.visibleLines, (l) => l.confirmedPart), ['Short one.', 'Next cue here.']);
  },
  'cue pages: end at sentences, and stay up long enough to read'() {
    const sentences = ['This is the first sentence here.', 'And here comes a second one.', 'Then a third sentence follows.', 'Finally the fourth one ends it.'];
    const tokens = sentences.join(' ').split(' ');
    // Fast speech: 0.1 s per word, so pages would flash past without a reading minimum.
    const cue = { text: tokens.join(' '), words: tokens.map((w, i) => ({ text: w, start: i * 0.1 })) };
    const s = { ...base, maxCharsPerLine: 34 };
    const pages = [];
    for (let t = 0; t <= 5; t += 0.02) {
      const page = L.cuePageAt(cue, t, s, measure).text;
      if (pages.at(-1)?.text !== page) pages.push({ text: page, at: t });
    }
    for (const p of pages) assert.ok(sentences.some((x) => p.text.startsWith(x)), `page starts mid-sentence: ${p.text}`);
    for (let i = 1; i < pages.length - 1; i += 1) {
      assert.ok(pages[i + 1].at - pages[i].at >= 0.98, `page ${i} up for ${(pages[i + 1].at - pages[i].at).toFixed(2)} s`);
    }
    assert.equal(pages.map((p) => p.text).join(' '), cue.text, 'every word on some page, in order');
  },
  'buffered session in a resized box: every word reaches the screen'() {
    // Glyph widths vary, so maxChars depends on the text measured (as with the real canvas).
    const W = (c) => ("iljtf.,;:!' ".includes(c) ? 0.28 : 'mwMW'.includes(c) ? 0.85 : c >= 'A' && c <= 'Z' ? 0.68 : 0.52);
    const glyphs = (t, fs) => [...t].reduce((a, c) => a + W(c), 0) * fs;
    for (const [captionWidth, maxLines] of [[null, 2], [500, 2], [700, 3], [1000, 4], [600, 5], [null, 5]]) {
      const S = { ...base, maxCharsPerLine: 42, captionWidth, maxLines, balanced: true };
      const picker = new Function('L', 'S', 'measure', `
        ${src.match(/const (CUE_|MIN_|RESIZED_HISTORY)[A-Z_]+ = [\d.]+;/g).join('\n')}
        const { cleanText } = L;
        const cuePageAt = (c, t, s) => L.cuePageAt(c, t, s, measure);
        const state = { cachedCueTimings: [], visibleCueSince: new Map(), settings: S };
        const sizeSettings = () => ({ fontSize: S.fontSize, captionWidth: S.captionWidth });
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
        const lines = L.computeDisplayLines(segs, S, null, glyphs).visibleLines;
        assert.ok(lines.length <= maxLines, `${lines.length} lines in a ${maxLines}-line box`);
        // The page on screen is shown whole: the pager and the layout agree on its lines.
        if (segs.length === 1) assert.equal(lines.map((l) => l.confirmedPart).join(' '), segs[0].confirmedText);
        lines.forEach((l) => l.confirmedPart.split(' ').forEach((w) => seen.add(w)));
      }
      const never = cues.flatMap((c) => c.words.map((w) => w.text)).filter((w) => !seen.has(w));
      assert.equal(never.length, 0, `width ${captionWidth}, ${maxLines} lines: never shown: ${never.slice(0, 6).join(' ')}`);
    }
  },  'multi-speaker studio cue: the page fits the box, so what is said is on screen'() {
    // A ~25 s studio chunk the server sends as ONE cue, with per-word speaker ids (noisy at
    // turn changes). The renderer gives each speaker run its own dashed lines: a page counted
    // without them rendered past maxLines and the box kept its LAST lines, so the opening
    // turns never showed and the next speaker's long line appeared seconds before it was said.
    const turns = [
      [2, 'Already sunset?'], [3, 'Right'], [9, 'now.'], [6, 'Okay,'],
      [3, 'Mark, can you come over a second? I am starving here.'],
      [8, 'Finally, John!'], [9, 'Go on, tell me.'],
      [3, 'So, two pasta dishes, a roast with greens, an aubergine bake and a bottle of the red wine, please.'],
      [10, 'Right away. Thanks.']
    ];
    const words = [];
    let t0 = 100;
    for (const [speakerId, text] of turns) {
      for (const w of text.split(' ')) { words.push({ text: w, start: t0, end: t0 + 0.25, speakerId }); t0 += 0.3; }
      t0 += 1.2; // pause between turns
    }
    const cue = { startSec: 100, endSec: t0, text: words.map((w) => w.text).join(' '), confirmedText: '', liveText: '', isFinal: true, speakerId: 3, words };
    cue.confirmedText = cue.text;
    for (const maxLines of [2, 3, 4, 5]) for (const captionWidth of [null, 500, 900]) {
      const s = { ...base, maxLines, captionWidth, balanced: true };
      const seen = new Set();
      for (let t = 100; t <= t0; t += 0.1) {
        const page = L.cuePageAt(cue, t, s, measure);
        const shown = L.computeDisplayLines([page], s, null, measure).visibleLines.map((l) => l.confirmedPart).join(' ');
        assert.equal(shown, page.text, `${maxLines} lines, width ${captionWidth}, t=${t.toFixed(1)}: page cut by the box`);
        page.words.forEach((w) => seen.add(w));
      }
      const never = words.filter((w) => !seen.has(w)).map((w) => w.text);
      assert.equal(never.length, 0, `${maxLines} lines, width ${captionWidth}: never shown: ${never.join(' ')}`);
    }
  },
  'word lookup: word under the offset, its sentence, elisions and CJK'() {
    const at = (text, needle, k = 0) => L.pickWord(text, text.indexOf(needle) + k);
    const en = 'Hello there. I don\'t know, my friend! Next one.';
    assert.deepEqual({ ...at(en, 'know', 2) }, { word: 'know', sentence: 'I don\'t know, my friend!' });
    assert.equal(at(en, 'don\'t').word, 'don\'t', 'English contractions stay whole');
    assert.equal(at(en, ' know'), null, 'a space is no word');
    assert.equal(at(en, ','), null, 'punctuation is no word');
    assert.equal(at('- Bonjour.\n- Salut', 'Salut').sentence, 'Salut', 'speaker turns split, dash dropped');
    const fr = 'C’est l\'homme qu\'il aime aujourd\'hui.';
    assert.equal(at(fr, 'homme').word, 'homme');
    assert.equal(at(fr, 'l\'homme').word, 'l\'', 'the elided article itself');
    assert.equal(at(fr, 'est').word, 'est', 'typographic apostrophe');
    assert.equal(at(fr, 'il ').word, 'il');
    assert.equal(at(fr, 'hui').word, 'aujourd\'hui', 'not an elision');
    assert.equal(at('Era dell\'anno scorso.', 'anno').word, 'anno');
    const ja = '東京に住んでいます。明日行きます。';
    const tokyo = at(ja, '京');
    assert.ok(tokyo.word.includes('京') && !tokyo.word.includes('に'), `got ${tokyo.word}`);
    assert.equal(at(ja, '明').sentence, '明日行きます。');
    assert.equal(at(ja, '。'), null);
  },
  'word lookup: the sentence runs on into the next cue when the cue stops mid-sentence'() {
    const cue = 'Wann fangen wir eigentlich mit dem neuen Projekt, über das wir gestern so lange geredet haben,';
    const page = 'Wann fangen wir eigentlich mit dem neuen Projekt,'; // the page on screen
    assert.equal(L.sentenceInCues([cue], 'an? Gut.', page, 'fangen'), `${cue} an?`);
    assert.equal(L.sentenceInCues(['Ich komme.'], 'Morgen auch.', 'Ich komme.', 'komme'), 'Ich komme.', 'sentence ended: next cue not added');
    assert.equal(L.sentenceInCues(['Erst das.', 'Ich rufe dich'], 'morgen an.', 'Ich rufe dich', 'rufe'), 'Ich rufe dich morgen an.');
    assert.equal(L.sentenceInCues(['Other text.'], '', 'Not there', 'there'), 'Not there', 'not found: as picked');
  },
  'AI context: the text around the sentence, never the sentence itself'() {
    const cues = ['Uno.', 'Due.', 'Tre.', 'Ich rufe dich', 'morgen an. Gut.', 'Sei.', 'Sette.'].map((text) => ({ text }));
    const ctx = (...a) => ({ ...L.contextAround(cues, ...a) }); // spread: L's objects come from another realm
    assert.deepEqual(ctx(2, 2, 'Tre.'), { before: 'Uno. Due.', after: 'Ich rufe dich morgen an. Gut.' });
    assert.deepEqual(ctx(3, 3, 'Ich rufe dich morgen an.'), { before: 'Due. Tre.', after: 'Gut. Sei.' }, 'sentence runs into the next cue');
    assert.deepEqual(ctx(4, 4, 'Gut.'), { before: 'Tre. Ich rufe dich morgen an.', after: 'Sei. Sette.' }, 'rest of the same cue kept');
    assert.deepEqual(ctx(0, 0, 'Uno.'), { before: '', after: 'Due. Tre.' }, 'first cue');
    assert.deepEqual(ctx(2, 2, 'Not there'), { before: 'Uno. Due.', after: 'Ich rufe dich morgen an. Gut.' }, 'not found: whole cues');
    assert.deepEqual(ctx(-1, -1, 'Uno.'), { before: '', after: '' }, 'live, no cues');
    assert.deepEqual({ ...L.contextAround([{ text: 'No.' }, { text: 'No.' }, { text: 'Sì.' }], 1, 1, 'No.') }, { before: 'No.', after: 'Sì.' }, 'repeated line');
  },
  'title image: black, flat and blown-out frames are rejected, a real one passes'() {
    const frame = (px) => { const d = new Uint8ClampedArray(32 * 18 * 4); for (let i = 0; i < 32 * 18; i++) d.set([...px(i), 255], i * 4); return d; };
    assert.equal(L.frameLooksOk(frame(() => [0, 0, 0])), false, 'black (also DRM)');
    assert.equal(L.frameLooksOk(frame(() => [40, 90, 200])), false, 'one flat colour');
    assert.equal(L.frameLooksOk(frame(() => [250, 250, 250])), false, 'white');
    assert.equal(L.frameLooksOk(frame((i) => (i % 32 < 12 ? [5, 5, 5] : [8, 8, 8]))), false, 'nearly black with noise');
    assert.equal(L.frameLooksOk(frame((i) => [(i * 7) % 256, (i * 3) % 200, 90])), true, 'varied scene');
    assert.equal(L.frameLooksOk(frame((i) => (Math.floor(i / 32) < 9 ? [30, 60, 120] : [200, 180, 140]))), true, 'sky and sand');
  },
  'box hold: brief cue gaps keep the box, longer gaps hide it, repeated empty renders do not reset the timer'() {
    let holding = false;
    let scheduled = null;
    let nextId = 1;
    let sets = 0;
    const setT = (fn, ms) => { sets++; scheduled = { id: nextId++, fn, ms }; return scheduled.id; };
    const clearT = (id) => { if (scheduled?.id === id) scheduled = null; };
    const hold = L.createBoxHold((v) => { holding = v; }, 400, setT, clearT);

    // Never holds before the first caption.
    hold.update({ hasCaptions: false, canHold: true });
    assert.equal(holding, false);
    assert.equal(scheduled, null);

    // Caption -> empty gap holds without resetting the timer on repeated renders.
    hold.update({ hasCaptions: true, canHold: false });
    assert.equal(holding, false);
    hold.update({ hasCaptions: false, canHold: true });
    assert.equal(holding, true);
    assert.equal(scheduled?.ms, 400);
    hold.update({ hasCaptions: false, canHold: true });
    assert.equal(sets, 1, 'timer not restarted on repeat empty render');

    // Next caption cancels the timer before it fires.
    hold.update({ hasCaptions: true, canHold: false });
    assert.equal(holding, false);
    assert.equal(scheduled, null);

    // Long gap expires and releases the box (and stays off on further empty renders).
    hold.update({ hasCaptions: false, canHold: true });
    const pending = scheduled.fn;
    scheduled = null;
    pending();
    assert.equal(holding, false);
    assert.equal(scheduled, null);
    hold.update({ hasCaptions: false, canHold: true });
    assert.equal(holding, false);

    // Clear / canHold=false drops immediately.
    hold.update({ hasCaptions: true, canHold: false });
    hold.update({ hasCaptions: false, canHold: false });
    assert.equal(holding, false);
    assert.equal(scheduled, null);
  },
  'transcript time formatting: MM:SS under an hour, H:MM:SS at/over an hour'() {
    assert.equal(L.formatTranscriptTime(0), '0:00');
    assert.equal(L.formatTranscriptTime(5.9), '0:05');
    assert.equal(L.formatTranscriptTime(65), '1:05');
    assert.equal(L.formatTranscriptTime(3599), '59:59');
    assert.equal(L.formatTranscriptTime(3600), '1:00:00');
    assert.equal(L.formatTranscriptTime(3665), '1:01:05');
    assert.equal(L.formatTranscriptTime(-3), '0:00');
    assert.equal(L.formatTranscriptTime(NaN), '0:00');
  },
  'transcript active index: matches current cue and stays on last spoken cue during pauses'() {
    const cues = [
      { startSec: 1.0, endSec: 3.0, text: 'First.' },
      { startSec: 5.0, endSec: 7.5, text: 'Second.' },
      { startSec: 12.0, endSec: 15.0, text: 'Third.' }
    ];
    assert.equal(L.findActiveTranscriptIndex(cues, 0.2), -1, 'before first cue');
    assert.equal(L.findActiveTranscriptIndex(cues, 1.0), 0, 'exact start of cue 0');
    assert.equal(L.findActiveTranscriptIndex(cues, 4.2), 0, 'pause between cue 0 and cue 1 keeps cue 0');
    assert.equal(L.findActiveTranscriptIndex(cues, 5.0), 1, 'exact start of cue 1');
    assert.equal(L.findActiveTranscriptIndex(cues, 12.0), 2, 'exact start of cue 2');
    assert.equal(L.findActiveTranscriptIndex(cues, 30.0), 2, 'after last cue keeps last cue');
    assert.equal(L.findActiveTranscriptIndex([], 5.0), -1, 'empty cues');
  },
  'word highlight: findActiveWordIndex and computeDisplayLines mark only the active word when enabled'() {
    const words = [
      { text: 'Hello', start: 1.0, end: 1.4, speakerId: 0 },
      { text: 'world', start: 1.5, end: 2.0, speakerId: 0 },
      { text: 'today.', start: 2.1, end: 2.6, speakerId: 0 }
    ];
    assert.equal(L.findActiveWordIndex(words, 0.5), -1, 'before first word');
    assert.equal(L.findActiveWordIndex(words, 1.1), 0, 'during word 0');
    assert.equal(L.findActiveWordIndex(words, 1.45), 0, 'brief gap after word 0 stays on word 0');
    assert.equal(L.findActiveWordIndex(words, 1.6), 1, 'during word 1');
    assert.equal(L.findActiveWordIndex(words, 2.3), 2, 'during word 2');
    assert.equal(L.findActiveWordIndex(words, 3.5), -1, 'well past last word clears');

    const segment = {
      id: 's1',
      speakerId: 0,
      confirmedText: 'Hello world today.',
      liveText: '',
      words: null,
      timedWords: words,
      isFinal: true
    };
    const off = L.computeDisplayLines([segment], { ...base, balanced: true }, null, measure);
    assert.equal(off.visibleLines[0].activeConfirmedTokens, null, 'off by default');

    const on = L.computeDisplayLines([segment], { ...base, balanced: true, wordHighlightTime: 1.6 }, null, measure);
    assert.deepEqual(
      JSON.parse(JSON.stringify(on.visibleLines[0].activeConfirmedTokens)),
      [
        { text: 'Hello', glue: false, isActive: false },
        { text: 'world', glue: false, isActive: true },
        { text: 'today.', glue: false, isActive: false }
      ],
      'marks word 1 active'
    );

    // Multi-speaker cue with word-level speaker switches preserves dialogue dashes across word ticks.
    const multiWords = [
      { text: 'Hi', start: 5.0, end: 5.3, speakerId: 0, isLive: false },
      { text: 'there.', start: 5.35, end: 5.7, speakerId: 0, isLive: false },
      { text: 'Hey!', start: 5.8, end: 6.2, speakerId: 1, isLive: false }
    ];
    const multiSeg = {
      id: 's2',
      speakerId: 0,
      confirmedText: 'Hi there. Hey!',
      liveText: '',
      words: multiWords,
      timedWords: null,
      isFinal: true
    };
    const tick1 = L.computeDisplayLines([multiSeg], { ...base, balanced: true, wordHighlightTime: 5.1 }, 1, measure);
    const tick2 = L.computeDisplayLines([multiSeg], { ...base, balanced: true, wordHighlightTime: 5.9 }, 1, measure);
    assert.equal(tick1.showDialogueDashes, true);
    assert.equal(tick2.showDialogueDashes, true);
    assert.equal(tick1.visibleLines[0].activeConfirmedTokens[0].isActive, true);
    assert.equal(tick2.visibleLines[1].activeConfirmedTokens[0].isActive, true);
  },
  'Chinese and Japanese: the highlight moves by timed word, the text keeps its form'() {
    // Words as the server sends them (scripts/test_server_parity.mjs)
    const text = '昨日、新しいMacBookを買いました。プログラミングの勉強を始めようと思っています。';
    const pieces = ['昨日、', '新しい', 'Mac', 'Book', 'を', '買', 'いました。', 'プ', 'ロ', 'グラ', 'ミング', 'の', '勉', '強', 'を', '始め', 'よう', 'と思', 'っています。'];
    const words = pieces.map((t, i) => ({ text: t, start: i, end: i + 1, speakerId: 0 }));
    const at = (time, s = {}) => lay([{ ...seg('a', 0, text), timedWords: words }], { balanced: true, maxCharsPerLine: 42, captionWidth: 1000, wordHighlightTime: time, ...s }).visibleLines;
    pieces.forEach((piece, i) => {
      const active = [...at(i + 0.5)].flatMap((l) => [...(l.activeConfirmedTokens || [])]).filter((t) => t.isActive).map((t) => t.text);
      assert.deepEqual(active, [piece], `at word ${i}`);
    });
    const shown = (lines) => [...lines].map((l) => l.confirmedPart);
    assert.equal(shown(at(3.5)).join(''), text, 'no spaces added, nothing lost');
    assert.deepEqual(shown(at(3.5)), shown(at(undefined)), 'turning the highlight on does not move the lines');

    // A space of the text stays, and other words are not taken for these
    const zh = L.timedTokens('用 iPhone 拍。', [{ text: '用' }, { text: 'i' }, { text: 'Phone' }, { text: '拍。' }]);
    assert.deepEqual([...zh].map((t) => `${t.glue ? '' : ' '}${t.text}`), [' 用', ' i', 'Phone', ' 拍。']);
    assert.equal(L.timedTokens('今天早上', [{ text: '今天' }, { text: '晚上' }]), null);
  },
  'Chinese and Japanese: lines break between words, not inside them'() {
    const text = 'プログラミングの勉強を始めようと思っていますがMacBookは15,000円でした。';
    const pieces = ['プ', 'ロ', 'グラ', 'ミング', 'の', '勉', '強', 'を', '始め', 'よう', 'と思', 'っています', 'が', 'Mac', 'Book', 'は', '15', ',000', '円', 'でした。'];
    const timedWords = pieces.map((t, i) => ({ text: t, start: i, end: i + 1 }));
    for (const balanced of [true, false]) {
      for (let maxCharsPerLine = 20; maxCharsPerLine <= 60; maxCharsPerLine += 1) {
        const lines = [...lay([{ ...seg('a', 0, text), timedWords }], { balanced, maxCharsPerLine, maxLines: 5, wordHighlightTime: 6.5 }).visibleLines];
        const parts = lines.map((l) => l.confirmedPart);
        assert.equal(parts.join(''), text);
        for (const word of ['プログラミング', '勉強', 'MacBook', '15,000']) {
          assert.ok(parts.some((p) => p.includes(word)), `${word} is split at ${maxCharsPerLine}: ${parts.join(' / ')}`);
        }
        assert.ok(lines.every((l) => l.charCount <= maxCharsPerLine), `too long at ${maxCharsPerLine}: ${parts.join(' / ')}`);
        const active = lines.flatMap((l) => [...(l.activeConfirmedTokens || [])]).filter((t) => t.isActive).map((t) => t.text);
        assert.deepEqual(active, ['強'], 'the highlight still moves by piece');
      }
    }
    // A word wider than the line still breaks.
    const long = ['ア', 'イ', 'ウ', 'エ', 'オ'].flatMap((c) => Array(6).fill(c));
    const tokens = long.map((t, i) => ({ text: t, glue: i > 0, noBreak: i > 0 }));
    assert.deepEqual([...L.balanceTokens(tokens, 20)].flat().length, 30);
    assert.ok([...L.balanceTokens(tokens, 20)].every((l) => l.length <= 10));
  },
  'Chinese and Japanese: long cues are paged, in lines that fit the box'() {
    const text = '今日は朝から雨が降っていたので、家で本を読みながらコーヒーを飲みました。午後になると友達が遊びに来てくれました。毎年たくさんの観光客が訪れます。プログラミングの勉強を始めようと思っています。どうぞよろしくお願いします。';
    const words = [...text.matchAll(/[^、。][、。]?/g)].map((m, i) => ({ text: m[0], start: i * 0.2, end: i * 0.2 + 0.2, speakerId: 0 }));
    const cue = { id: 'c', text, words, startSec: 0, endSec: words.length * 0.2 };
    const s = { ...base, maxCharsPerLine: 42 };
    // Latin letters half an em wide, the others a whole one
    const real = (t, fs) => [...t].reduce((a, c) => a + (c > '\u2e80' ? 1 : 0.5), 0) * fs;
    const pages = new Set();
    for (let t = 0; t < cue.endSec; t += 0.1) {
      const page = L.cuePageAt(cue, t, s, real);
      pages.add(page.text);
      const lines = L.computeDisplayLines([{ ...seg('c', 0, page.text), timedWords: page.words }], { ...s, balanced: true, wordHighlightTime: t }, null, real).visibleLines;
      assert.equal(lines.map((l) => l.confirmedPart).join(''), page.text, 'the whole page is on screen');
      for (const l of lines) assert.ok(real(l.confirmedPart, s.fontSize) <= 680 - 36, `too wide: ${l.confirmedPart}`);
    }
    assert.ok(pages.size > 1, `${pages.size} pages`);
    assert.equal([...pages].join(''), text, 'every word on some page, in order');
  },
  'Chinese and Japanese: two speakers, and live text'() {
    const normalizeSegment = new Function('L', `const { cleanText, tokenizeText, layoutTokens, normalizeSpeakerId } = L; ${grab('normalizeSegment')} return normalizeSegment;`)(L);
    const words = [['你', 0], ['好。', 0], ['用', 1], ['i', 1], ['Phone', 1], ['吗?', 1]].map(([text, speakerId], i) => ({ text, speakerId, start: i, end: i + 1 }));
    const parts = (sub, s) => [...lay([normalizeSegment({ id: 1, words, ...sub })], { maxLines: 4, ...s }).visibleLines];
    const lines = parts({ text: '你好。用 iPhone吗?', isFinal: true }, { wordHighlightTime: 4.5 });
    assert.deepEqual(lines.map((l) => l.confirmedPart), ['你好。', '用 iPhone吗?']);
    assert.deepEqual([...lines[1].activeConfirmedTokens].filter((t) => t.isActive).map((t) => t.text), ['Phone']);
    const live = parts({ text: '你好。用 iPhone吗?', confirmedText: '你好。用', liveText: 'iPhone吗?', isFinal: false });
    assert.deepEqual(live.map((l) => [l.confirmedPart, l.livePart]), [['你好。', ''], ['用', 'iPhone吗?']]);
    const [one] = lay([{ ...seg('l', 0, '今日は'), liveText: '朝から', isFinal: false }], {}).visibleLines;
    assert.equal(one.liveGlue, true, 'no space where live text continues the confirmed text');
    const [en] = lay([{ ...seg('l', 0, 'Hi'), liveText: 'there', isFinal: false }], {}).visibleLines;
    assert.equal(en.liveGlue, false);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(checks)) {
  try { fn(); } catch (e) { failed++; console.error(`FAIL: ${name}: ${e.message}`); }
}
if (failed) { console.error(`LAYOUT-FAIL (${failed})`); process.exit(1); }
console.log('LAYOUT-OK');
