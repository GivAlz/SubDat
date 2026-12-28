/**
 * SubDat subtitle overlay renderer (content script, isolated world).
 * Display only: draws whatever render model the engine (overlay.js) hands it,
 * and reports user actions back through onAction. Never calls chrome.* APIs (its own text
 * comes from i18n.js, injected before this file).
 *
 *   const renderer = globalThis.__subdatCreateRenderer({ onAction, mode: 'windowed' });
 *   renderer.render(model); renderer.destroy();
 *
 * Render model (plain JSON, structured-clone safe):
 *   {
 *     visible: boolean,            // false: hide; no other field is read
 *     cardOnly: boolean,           // a web page's word card: only wordCard and settings are read
 *     drm: boolean,                // non-selectable captions
 *     dot: 'ok' | 'warn' | 'error',
 *     statusLabel: string,         // toolbar label, e.g. "SubDat · Cached"
 *     latencyText: string,         // '' hides it
 *     forceToolbar: boolean,       // keep the toolbar shown (error / lookahead buffering)
 *     message: null | { kind: 'error' | 'status', text: string }, // replaces the captions
 *     idleText: null | string,     // shown (and toolbar forced) when there are no caption lines
 *     segments: [{ id, speakerId, confirmedText, liveText, words: null | [{ text, speakerId, isLive }], isFinal }],
 *     announcements: [string],     // aria-live text, each delivered once
 *     speakerEpoch: number,        // bumped by the engine to reset dialogue-dash speaker memory
 *     settings: { fontSize, maxLines, maxCharsPerLine, overlayOpacity, captionWidth,
 *                 balanced },       // balanced: cached cues, laid out in even, centered lines
 *     wordLookup: boolean,         // double-clicking a caption word asks for a lookup
 *     wordCard: null | { word, sentence, status: 'loading' | 'ready' | 'error', error,
 *                        result: null | { lang, target, fallbackNote, suggestedLang,
 *                                         entries: [{ lemma, pos, formNote, grammar, fits, translations: [{ text, sense, picked }], definitions: [{ text, picked }] }],
 *                                         unit, alternatives: [{ headword, kind }] },  // multi-word unit (dictionary.js lookupInContext)
 *                        saveState: 'idle' | 'saving' | 'saved' | 'error',
 *                        canExplain: boolean,   // AI on: show "Explain with AI" (until ai is set)
 *                        picking: string,       // non-empty while the AI chooses the meaning (fits: its choice)
 *                        saved: null | { id, film, times },  // the word was saved before (Save adds this example)
 *                        ai: null | { status: 'loading' | 'ready' | 'unavailable', experimental, note,  // from word-ai.js;
 *                                     fromSaved,                                 // the saved entry's notes
 *                                     lineTranslation, lineVariations: [string], meaning, frequency, explanation, usageNote,
 *                                     otherMeanings: [{ translation, note, example }],
 *                                     examples: [{ text, translation }], commonExamples: [{ text, translation }],
 *                                     related: [{ text, gloss }], pitfalls: [string] } }
 *   }
 *
 * onAction(action), action is one of:
 *   { type: 'setFontSize', value }                 // persist
 *   { type: 'setCaptionWidth', value, persist }    // value px | null; persist=false while dragging
 *   { type: 'setMaxLines', value, persist }        // value 2-5 lines (box's top/bottom edge)
 *   { type: 'stop' }
 *   { type: 'wordLookup', word, sentence }         // a caption word was double-clicked
 *   { type: 'wordCardClose' }                      // ✕, Esc or a click outside the overlay
 *   { type: 'wordSave' }
 *   { type: 'wordExplain' }                        // "Explain with AI"
 *   { type: 'wordUnit', headword }                 // "Also: …": look the word up as this headword instead
 *   { type: 'wordLang', lang }                     // "Try <Lang>?": retry an empty lookup in another language
 *
 * Pure layout helpers are also exposed as globalThis.__subdatOverlayLayout.
 */
(() => {
  if (globalThis.__subdatCreateRenderer) return;

  const HOST_ID = 'subdat-overlay-host';

  const SPEAKER_PALETTE = [
    '#FFFFFF',
    '#FDE047',
    '#67E8F9',
    '#FDA4AF',
    '#86EFAC',
    '#C4B5FD'
  ];

  // Caption lines: the popup slider and the box's top/bottom edge both set this.
  const MIN_LINES = 2;
  const MAX_LINES = 5;
  function clampMaxLines(value) {
    const num = Number(value);
    if (value == null || !Number.isFinite(num)) return MIN_LINES;
    return Math.max(MIN_LINES, Math.min(MAX_LINES, Math.round(num)));
  }

  function clampMaxCharsPerLine(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 42;
    return Math.max(16, Math.min(120, Math.round(num)));
  }

  function clampFontSize(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 22;
    return Math.max(14, Math.min(44, Math.round(num)));
  }

  function clampOpacity(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 0.82;
    return Math.max(0, Math.min(1, num));
  }

  // Keep the empty caption box mounted briefly across short cue gaps (e.g. 0.04-0.3 s) so it doesn't flicker.
  const BOX_HIDE_DELAY_MS = 400;
  function createBoxHold(onChange, delayMs = BOX_HIDE_DELAY_MS, setT = setTimeout, clearT = clearTimeout) {
    let hadCaptions = false;
    let timer = null;
    const reset = (keepHad) => {
      if (timer !== null) {
        clearT(timer);
        timer = null;
      }
      if (!keepHad) hadCaptions = false;
      onChange(false);
    };
    return {
      update({ hasCaptions, canHold }) {
        if (hasCaptions) {
          hadCaptions = true;
          reset(true);
          return;
        }
        if (canHold && hadCaptions) {
          onChange(true);
          if (timer === null) {
            timer = setT(() => {
              timer = null;
              hadCaptions = false;
              onChange(false);
            }, delayMs);
          }
          return;
        }
        reset(false);
      },
      clear: () => reset(false)
    };
  }

  function clampCaptionWidth(value) {
    const num = Number(value);
    if (value == null || !Number.isFinite(num)) return null;
    return Math.max(240, Math.min(Math.round(num), Math.round(globalThis.innerWidth * 0.98)));
  }

  // Width in px of `text` in the caption font. The only canvas-dependent layout piece;
  // effectiveMaxCharsPerLine takes a stand-in so layout runs without a browser.
  let measureCtx = null;
  function measureTextWidth(text, fontSize) {
    measureCtx ??= new OffscreenCanvas(1, 1).getContext('2d');
    measureCtx.font = `500 ${fontSize}px system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    return measureCtx.measureText(text).width;
  }

  // Characters per line that fit the box in the caption font: a user-resized box is filled,
  // the default box (CSS: min(86vw, 680px)) holds at most maxCharsPerLine. Measured on a
  // fixed sample, so the engine's pager and the renderer always agree on the line count.
  const WIDTH_SAMPLE = 'The quick brown fox jumps over the lazy dog. Der Hund, die Katze!';
  function effectiveMaxCharsPerLine(settings, measure = measureTextWidth) {
    const resized = clampCaptionWidth(settings.captionWidth);
    const width = resized ?? Math.min(globalThis.innerWidth * 0.86, 680);
    const avgCharPx = measure(WIDTH_SAMPLE, clampFontSize(settings.fontSize)) / WIDTH_SAMPLE.length;
    // ponytail: average glyph width; 0.95 leaves room for lines heavy in wide glyphs.
    const fit = Math.max(16, Math.floor(((width - 36) * 0.95) / avgCharPx));
    return resized ? fit : Math.min(fit, clampMaxCharsPerLine(settings.maxCharsPerLine));
  }

  function normalizeSpeakerId(raw, fallback = 0) {
    if (raw == null) return fallback;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return Math.max(0, Math.floor(raw));
    }
    if (typeof raw === 'string') {
      const match = raw.match(/\d+/);
      if (match) {
        return Math.max(0, parseInt(match[0], 10));
      }
      let hash = 0;
      for (let i = 0; i < raw.length; i += 1) {
        hash = (hash * 31 + raw.charCodeAt(i)) >>> 0;
      }
      return hash;
    }
    return fallback;
  }

  function speakerColor(speakerId) {
    const idx = normalizeSpeakerId(speakerId, 0) % SPEAKER_PALETTE.length;
    return SPEAKER_PALETTE[idx];
  }

  function cleanText(text) {
    if (typeof text !== 'string') return '';
    return text.replace(/\s+/g, ' ').trim();
  }

  function tokenizeText(text) {
    const cleaned = cleanText(text);
    return cleaned ? cleaned.split(' ') : [];
  }

  // One token per timed word: { text, glue, at }, `glue` = no space before it, `at` = where it starts in
  // the text. Chinese and Japanese have no spaces to split at, so there the text is cut where its words
  // start. null when the words are not those of the text.
  function timedTokens(text, words) {
    const cleaned = cleanText(text);
    const parts = tokenizeText(cleaned);
    if (!Array.isArray(words) || words.length === 0 || parts.length > words.length) return null;
    let pos = 0;
    if (parts.length === words.length) {
      return parts.map((part) => {
        const at = pos;
        pos += part.length + 1;
        return { text: part, glue: false, at };
      });
    }
    const starts = [];
    for (const w of words) {
      const wordText = cleanText(String(w?.text ?? w?.word ?? ''));
      const at = wordText ? cleaned.indexOf(wordText, pos) : -1;
      if (at < 0) return null;
      starts.push(starts.length ? at : 0);
      pos = at + wordText.length;
    }
    return starts.map((at, i) => ({
      text: cleaned.slice(at, starts[i + 1]).trim(),
      glue: i > 0 && cleaned[at - 1] !== ' ',
      at
    }));
  }

  // timedTokens for laying out lines: `noBreak` = the token continues the word before it (勉|強, 15|,000),
  // so no line may start with it.
  const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
  function layoutTokens(text, words) {
    const tokens = timedTokens(text, words);
    if (!tokens?.some((t) => t.glue)) return tokens;
    const wordStarts = new Set(Array.from(wordSegmenter.segment(cleanText(text)), (w) => w.index));
    return tokens.map((t) => ({ ...t, noBreak: t.glue && !wordStarts.has(t.at) }));
  }

  // Tokens in groups that stay on one line, each as one token: { text, glue, tokens }. A word wider than
  // the line is left in pieces. Most languages have none: their tokens come back as they are.
  function unbreakable(tokens, maxChars) {
    if (!tokens.some((t) => t.noBreak)) return tokens;
    const groups = [];
    for (const tok of tokens) {
      if (tok.noBreak && groups.length > 0) groups[groups.length - 1].push(tok);
      else groups.push([tok]);
    }
    return groups
      .flatMap((g) => (g.length > 1 && textCols(joinTokens(g)) > maxChars ? g.map((tok) => [tok]) : [g]))
      .map((g) => ({ text: joinTokens(g), glue: g[0].glue, tokens: g }));
  }

  function joinTokens(tokens) {
    return tokens.map((t, i) => (i === 0 || t.glue ? t.text : ` ${t.text}`)).join('');
  }

  // Width of a text in average Latin letters: Chinese, Japanese and Korean characters are twice as wide.
  const WIDE_CHARS = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff01-\uff60]/g;
  function textCols(text) {
    return text.length + (text.match(WIDE_CHARS)?.length || 0);
  }
  const UNSPACED_CHAR = /[\u3001-\u30ff\u3400-\u9fff\uf900-\ufaff\uff01-\uff60]/;

  function isSentenceEnd(tokenText) {
    return /[.!?。！？]["')\]」』）】]*$/.test(tokenText);
  }

  function isClauseEnd(tokenText) {
    return /[,;:、，；：]["')\]」』）】]*$/.test(tokenText);
  }

  function segmentFullText(seg) {
    if (seg.confirmedText && seg.liveText) {
      return `${seg.confirmedText} ${seg.liveText}`;
    }
    if (seg.confirmedText) return seg.confirmedText;
    if (seg.liveText) return seg.liveText;
    if (seg.words && seg.words.length > 0) {
      return joinTokens(seg.words);
    }
    return '';
  }

  function findActiveWordIndex(words, t) {
    if (!Number.isFinite(t) || !Array.isArray(words) || words.length === 0) return -1;
    const tol = 0.04;
    let firstStart = Infinity;
    let lastEnd = -Infinity;
    let containing = -1;
    let latestStarted = -1;
    for (let i = 0; i < words.length; i += 1) {
      const w = words[i];
      if (!w || !Number.isFinite(w.start)) continue;
      if (w.start < firstStart) firstStart = w.start;
      const wEnd = Number.isFinite(w.end) && w.end >= w.start ? w.end : w.start;
      if (wEnd > lastEnd) lastEnd = wEnd;
      if (w.start <= t + tol) {
        latestStarted = i;
        if (Number.isFinite(w.end) && t <= w.end + tol) {
          containing = i;
        }
      }
    }
    if (containing >= 0) return containing;
    if (latestStarted >= 0 && t >= firstStart - tol && t <= lastEnd + 0.35) {
      return latestStarted;
    }
    return -1;
  }

  function buildSpeakerRuns(segments, activeTime = null) {
    const runs = [];
    const highlightOn = Number.isFinite(activeTime);

    function appendToken(speakerId, token) {
      const lastRun = runs[runs.length - 1];
      if (lastRun && lastRun.speakerId === speakerId) {
        lastRun.tokens.push(token);
      } else {
        runs.push({ speakerId, tokens: [token] });
      }
    }

    for (const seg of segments) {
      if (seg.words && seg.words.length > 0) {
        const activeIdx = highlightOn && seg.isFinal ? findActiveWordIndex(seg.words, activeTime) : -1;
        for (let i = 0; i < seg.words.length; i += 1) {
          const w = seg.words[i];
          appendToken(w.speakerId, {
            text: w.text,
            glue: Boolean(w.glue),
            noBreak: w.noBreak,
            isLive: seg.isFinal ? false : w.isLive,
            isActive: i === activeIdx
          });
        }
      } else {
        const timed = seg.isFinal ? layoutTokens(seg.confirmedText, seg.timedWords) : null;
        const confirmedTokens = timed || tokenizeText(seg.confirmedText).map((text) => ({ text, glue: false }));
        const activeIdx = timed && highlightOn ? findActiveWordIndex(seg.timedWords, activeTime) : -1;
        for (let i = 0; i < confirmedTokens.length; i += 1) {
          appendToken(seg.speakerId, {
            text: confirmedTokens[i].text,
            glue: confirmedTokens[i].glue,
            noBreak: confirmedTokens[i].noBreak,
            isLive: false,
            isActive: i === activeIdx
          });
        }
        if (!seg.isFinal) {
          const liveTokens = tokenizeText(seg.liveText);
          for (let i = 0; i < liveTokens.length; i += 1) {
            const glue = i === 0 && UNSPACED_CHAR.test(liveTokens[0][0]) && UNSPACED_CHAR.test((seg.confirmedText || '').slice(-1));
            appendToken(seg.speakerId, { text: liveTokens[i], glue, isLive: true, isActive: false });
          }
        }
      }
    }

    return runs;
  }

  function splitOversizedTokens(tokens, maxChars) {
    const limit = Math.max(8, maxChars);
    const out = [];
    for (const tok of tokens) {
      if (textCols(tok.text) <= limit) {
        out.push(tok);
        continue;
      }
      let piece = '';
      let first = true;
      const push = () => {
        out.push({ text: piece, glue: first ? Boolean(tok.glue) : true, isLive: tok.isLive, isActive: Boolean(tok.isActive) });
        first = false;
      };
      for (const c of tok.text) {
        if (piece && textCols(piece + c) > limit) {
          push();
          piece = '';
        }
        piece += c;
      }
      push();
    }
    return out;
  }

  function tokensToLineObject(tokensSlice, speakerId, runIndex, isRunStart) {
    const confirmedTokens = [];
    const liveTokens = [];
    let hasActive = false;
    for (const tok of tokensSlice) {
      if (tok.isLive) {
        liveTokens.push(tok);
      } else {
        confirmedTokens.push(tok);
        if (tok.isActive) hasActive = true;
      }
    }
    const confirmedPart = joinTokens(confirmedTokens);
    const livePart = joinTokens(liveTokens);

    return {
      speakerId,
      runIndex,
      isRunStart,
      confirmedPart,
      activeConfirmedTokens: hasActive
        ? confirmedTokens.map((t) => ({ text: t.text, glue: Boolean(t.glue), isActive: Boolean(t.isActive) }))
        : null,
      livePart,
      liveGlue: Boolean(liveTokens[0]?.glue),
      charCount: textCols(joinTokens(tokensSlice)),
      showDash: false
    };
  }

  // A token's width on a line, with the space before it
  const tokenCols = (tok) => textCols(tok.text) + (tok.glue ? 0 : 1);

  function wrapSpeakerRun(run, runIndex, maxChars, firstLineMaxChars) {
    const limit = Math.min(maxChars, firstLineMaxChars);
    const tokens = unbreakable(splitOversizedTokens(run.tokens, limit), limit);
    const lines = [];
    let cursor = 0;

    while (cursor < tokens.length) {
      const isFirstLine = lines.length === 0;
      const budget = isFirstLine ? firstLineMaxChars : maxChars;

      // Greedy forward word wrapping: words fill the current line up to budget;
      // earlier lines stay put as later words arrive. Sentences share a line while
      // they fit. When a line overflows, break after its last sentence end (else
      // clause punctuation) if that keeps the line >= 60% full; otherwise at a word.
      let end = cursor;
      let lineLen = 0;
      let sentenceEnd = null; // { end, len } of the line's last sentence / clause end
      let clauseEnd = null;

      while (end < tokens.length) {
        const nextLen =
          end === cursor ? textCols(tokens[end].text) : lineLen + tokenCols(tokens[end]);
        if (nextLen > budget && end > cursor) {
          const balanced = (b) => b && b.len >= budget * 0.6;
          end = balanced(sentenceEnd) ? sentenceEnd.end : balanced(clauseEnd) ? clauseEnd.end : end;
          break;
        }
        lineLen = nextLen;
        end += 1;
        if (isSentenceEnd(tokens[end - 1].text)) sentenceEnd = clauseEnd = { end, len: lineLen };
        else if (isClauseEnd(tokens[end - 1].text)) clauseEnd = { end, len: lineLen };
      }

      const chosenEnd = Math.max(cursor + 1, end);
      lines.push(
        tokensToLineObject(
          tokens.slice(cursor, chosenEnd).flatMap((t) => t.tokens || t),
          run.speakerId,
          runIndex,
          isFirstLine
        )
      );
      cursor = chosenEnd;
    }

    return lines;
  }

  // Buffered (cached) cues are known whole, so their lines are balanced instead of
  // filled: as few lines as greedy wrapping needs, as even as possible, breaking after
  // sentence / clause punctuation when that keeps them close to even.
  function balanceTokens(allTokens, maxChars) {
    const tokens = unbreakable(allTokens, maxChars);
    const n = tokens.length;
    if (n === 0) return [];
    const pre = [0];
    for (const tok of tokens) pre.push(pre[pre.length - 1] + tokenCols(tok));
    const width = (i, j) => pre[j] - pre[i] - (tokens[i].glue ? 0 : 1);
    const fits = (i, j) => j - i === 1 || width(i, j) <= maxChars;

    let lineCount = 1;
    for (let i = 0, start = 0; i < n; i += 1) {
      if (!fits(start, i + 1)) { lineCount += 1; start = i; }
    }

    const breakBonus = (j) => {
      if (j >= n) return 0;
      const text = tokens[j - 1].text;
      if (isSentenceEnd(text)) return 0.3 * maxChars * maxChars;
      return isClauseEnd(text) ? 0.15 * maxChars * maxChars : 0;
    };
    // cost[k][j]: best split of tokens[0, j) into k lines (sum of squared widths, which is
    // smallest when the widths are even, minus the break bonuses).
    let cost = [0, ...Array(n).fill(Infinity)];
    const from = [];
    for (let k = 1; k <= lineCount; k += 1) {
      const next = Array(n + 1).fill(Infinity);
      const back = Array(n + 1).fill(-1);
      for (let j = 1; j <= n; j += 1) {
        for (let i = j - 1; i >= 0 && fits(i, j); i -= 1) {
          if (cost[i] === Infinity) continue;
          const c = cost[i] + width(i, j) ** 2 - breakBonus(j);
          if (c < next[j]) { next[j] = c; back[j] = i; }
        }
      }
      from.push(back);
      cost = next;
    }
    const lines = [];
    for (let k = lineCount - 1, j = n; k >= 0; k -= 1) {
      const i = from[k][j];
      lines.unshift(tokens.slice(i, j).flatMap((t) => t.tokens || t));
      j = i;
    }
    return lines;
  }

  function splitSentences(tokens) {
    const groups = [];
    let current = [];
    for (let i = 0; i < tokens.length; i += 1) {
      current.push(tokens[i]);
      if (isSentenceEnd(tokens[i].text) && !tokens[i + 1]?.noBreak) { groups.push(current); current = []; }
    }
    if (current.length > 0) groups.push(current);
    return groups;
  }

  // Each sentence starts a new line while the lines fit lineBudget; past it the shortest
  // neighbouring sentences share lines first.
  function balancedLines(tokens, maxChars, lineBudget) {
    const groups = splitSentences(tokens);
    const wrapped = groups.map((g) => balanceTokens(g, maxChars));
    const total = () => wrapped.reduce((a, w) => a + w.length, 0);
    const chars = (g) => g.reduce((a, tok) => a + tokenCols(tok), 0);
    while (groups.length > 1 && total() > lineBudget) {
      let best = 0;
      for (let i = 1; i < groups.length - 1; i += 1) {
        if (chars(groups[i]) + chars(groups[i + 1]) < chars(groups[best]) + chars(groups[best + 1])) best = i;
      }
      groups.splice(best, 2, [...groups[best], ...groups[best + 1]]);
      wrapped.splice(best, 2, balanceTokens(groups[best], maxChars));
    }
    return wrapped.flat();
  }

  // Splits a cue's tokens into pages of at most maxLines balanced lines, ending pages at
  // sentence ends where it can. Returns [from, to) token index ranges.
  // Tokens may carry a speakerId: the renderer lays out each speaker run on its own lines
  // (dialogue dashes), so pages are counted the same way, or a page rendered past maxLines
  // and the box kept its last lines: the words being spoken were cut, later ones shown early.
  function pageRanges(tokens, maxChars, maxLines) {
    const runs = (a, b) => { // same-speaker [from, to) ranges
      const out = [];
      for (let i = a; i < b; i += 1) {
        if (i > a && tokens[i].speakerId === tokens[i - 1].speakerId) out[out.length - 1][1] = i + 1;
        else out.push([i, i + 1]);
      }
      return out;
    };
    const lineCount = (a, b) =>
      runs(a, b).reduce((n, [x, y]) => n + balancedLines(tokens.slice(x, y), maxChars, maxLines).length, 0);
    const items = []; // [from, to): one speaker's sentences, long ones cut into maxLines-line pieces
    for (const [x, y] of runs(0, tokens.length)) {
      let at = x;
      for (const sentence of splitSentences(tokens.slice(x, y))) {
        const lines = balanceTokens(sentence, maxChars);
        for (let i = 0; i < lines.length; i += maxLines) {
          const count = lines.slice(i, i + maxLines).reduce((a, l) => a + l.length, 0);
          items.push([at, at + count]);
          at += count;
        }
      }
    }
    const pages = [];
    for (const [a, b] of items) {
      const page = pages[pages.length - 1];
      if (page && lineCount(page[0], b) <= maxLines) page[1] = b;
      else pages.push([a, b]);
    }
    return pages;
  }

  function layoutCaptionLines(runs, maxLines, maxCharsPerLine, reserveDashOnFirstLine, lastRenderedSpeakerId = null, balanced = false) {
    const firstBudget = reserveDashOnFirstLine
      ? Math.max(12, maxCharsPerLine - 2)
      : maxCharsPerLine;

    const allLines = [];
    for (let i = 0; i < runs.length; i += 1) {
      const wrapped = balanced
        ? balancedLines(splitOversizedTokens(runs[i].tokens, firstBudget), firstBudget, maxLines).map((toks, li) =>
            tokensToLineObject(toks, runs[i].speakerId, i, li === 0))
        : wrapSpeakerRun(runs[i], i, maxCharsPerLine, firstBudget);
      for (const line of wrapped) {
        allLines.push(line);
      }
    }

    const visibleLines = allLines.slice(-maxLines);
    if (visibleLines.length === 0) {
      return { visibleLines: [], showDialogueDashes: false };
    }

    const visibleSpeakers = new Set(visibleLines.map((l) => l.speakerId));
    const allSpeakers = new Set(allLines.map((l) => l.speakerId));

    const switchedJustNow =
      (allSpeakers.size > 1 && visibleLines[0].isRunStart) ||
      (lastRenderedSpeakerId != null &&
        visibleLines[0].speakerId !== lastRenderedSpeakerId &&
        visibleLines[0].isRunStart);

    const showDialogueDashes = visibleSpeakers.size > 1 || switchedJustNow;

    if (showDialogueDashes) {
      for (let i = 0; i < visibleLines.length; i += 1) {
        const prev = i > 0 ? visibleLines[i - 1] : null;
        if (!prev || prev.runIndex !== visibleLines[i].runIndex) {
          visibleLines[i].showDash = true;
        }
      }
    }

    return { visibleLines, showDialogueDashes };
  }

  // Lays out the segments the engine chose to show. `measure` defaults to the canvas.
  function computeDisplayLines(segments, settings, lastRenderedSpeakerId = null, measure = measureTextWidth) {
    if (segments.length === 0) {
      return { visibleLines: [], showDialogueDashes: false };
    }

    // Balanced (cached cues): every segment starts on a fresh line, so a cue page never
    // shares a line with the cue before it.
    const balanced = Boolean(settings.balanced);
    const activeTime = Number.isFinite(settings.wordHighlightTime) ? settings.wordHighlightTime : null;
    const runs = balanced
      ? segments.flatMap((seg) => buildSpeakerRuns([seg], activeTime))
      : buildSpeakerRuns(segments, activeTime);
    if (runs.length === 0) {
      return { visibleLines: [], showDialogueDashes: false };
    }

    const maxLines = clampMaxLines(settings.maxLines);
    const maxCharsPerLine = effectiveMaxCharsPerLine(settings, measure);

    let result = layoutCaptionLines(runs, maxLines, maxCharsPerLine, false, lastRenderedSpeakerId, balanced);

    // If dialogue dashes push any visible dashed line past maxCharsPerLine, re-wrap with 2-char dash budget
    if (
      result.showDialogueDashes &&
      result.visibleLines.some((l) => l.showDash && l.charCount + 2 > maxCharsPerLine)
    ) {
      result = layoutCaptionLines(runs, maxLines, maxCharsPerLine, true, lastRenderedSpeakerId, balanced);
    }

    return result;
  }

  const PAGE_MIN_SEC = 1.0; // shortest time a page of a long cue stays up
  const PAGE_READ_CPS = 20; // reading speed that sets how long a page needs
  const PAGE_MAX_LAG_SEC = 1.0; // how far a page may trail its speech to leave the one before it up

  // A long cached cue is shown a page (at most maxLines balanced lines, ending at a sentence
  // end where it can) at a time. Returns the page on screen at media time t, from the cue's
  // word timestamps; the cue itself when it fits or has no usable timings. A page comes up
  // when its first word is spoken, or later while the page before has not been up long
  // enough to be read: by at most PAGE_MAX_LAG_SEC, and only while the page itself keeps
  // its own reading time before the next page's first word (the last page: the cue's end).
  function cuePageAt(cue, t, settings, measure = measureTextWidth) {
    const words = cue.words;
    const tokens = layoutTokens(cue.text, words);
    if (!tokens || !words.every((w) => Number.isFinite(w.start))) {
      return cue;
    }
    const maxLines = clampMaxLines(settings.maxLines);
    // 2 chars of slack for the dialogue dashes the renderer may add.
    const maxChars = Math.max(16, effectiveMaxCharsPerLine(settings, measure) - 2);
    const pages = pageRanges(tokens.map((tok, i) => ({ ...tok, isLive: false, speakerId: words[i].speakerId })), maxChars, maxLines);
    if (pages.length <= 1) return cue;

    const readSec = ([a, b]) => Math.max(PAGE_MIN_SEC, textCols(joinTokens(tokens.slice(a, b))) / PAGE_READ_CPS);
    const cueEnd = Number.isFinite(words[words.length - 1].end) ? words[words.length - 1].end : words[words.length - 1].start;
    let current = pages[0];
    let shownAt = words[0].start;
    for (let p = 1; p < pages.length; p += 1) {
      const start = words[pages[p][0]].start;
      const nextStart = p + 1 < pages.length ? words[pages[p + 1][0]].start : cueEnd;
      const showAt = Math.max(start, Math.min(
        shownAt + readSec(pages[p - 1]),
        start + PAGE_MAX_LAG_SEC,
        nextStart - readSec(pages[p])
      ));
      if (showAt > t) break;
      current = pages[p];
      shownAt = showAt;
    }
    const [from, to] = current;
    const text = joinTokens(tokens.slice(from, to));
    return { ...cue, text, confirmedText: text, words: words.slice(from, to) };
  }

  // French/Italian/Catalan elisions ("l'homme", "dell'anno", "qu'il"): Intl.Segmenter keeps
  // them as one word, but the lookup wants the half that was clicked.
  // ponytail: prefix list, not a per-language rule; extend it when a language needs more.
  const ELISION_PREFIX = /^(?:[cdjlmnst]|qu|jusqu|lorsqu|puisqu|quoiqu|un|dell|nell|all|dall|sull|coll|quell|bell|sant|tutt|gl)['’]/i;

  // The word at a character offset of a caption text, and the sentence it is in.
  // Null when the offset is on a space or punctuation.
  function pickWord(text, offset) {
    const str = String(text || '');
    const hit = new Intl.Segmenter(undefined, { granularity: 'word' }).segment(str).containing(offset);
    if (!hit || !hit.isWordLike) return null;
    let word = hit.segment;
    const elided = ELISION_PREFIX.exec(word);
    if (elided && elided[0].length < word.length) {
      word = offset - hit.index < elided[0].length ? elided[0] : word.slice(elided[0].length);
    }
    const sentence = new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(str).containing(offset);
    return { word, sentence: sentence.segment.trim().replace(/^[-–—]\s*/, '') };
  }

  // The sentence a clicked word is in, over whole cues: `texts` are the cues on screen (a long cue
  // shows a page at a time), `next` the cue after them, added when the last one stops mid-sentence
  // (a German particle may only come there). `sentence` is the one picked on screen, returned when
  // it can't be found in them.
  function sentenceInCues(texts, next, sentence, word) {
    const parts = texts.filter(Boolean);
    if (next && !/[.!?…」]["'»”’)\]]*\s*$/.test(parts.at(-1) || '')) parts.push(next);
    const text = parts.join(' ');
    const at = text.indexOf(sentence);
    if (!sentence || at < 0) return sentence;
    return pickWord(text, at + Math.max(0, sentence.indexOf(word)))?.sentence || sentence;
  }

  // The text around a clicked sentence, for the AI prompt: up to `radius` cues before cues[first] and after
  // cues[last] (the cues it was picked from), plus what those cues say besides the sentence itself.
  function contextAround(cues, first, last, sentence, radius = 2) {
    if (first < 0 || last < first) return { before: '', after: '' };
    const join = (from, to) => cues.slice(Math.max(0, from), to).map((c) => cleanText(c?.text || '')).filter(Boolean).join(' ');
    const before = join(first - radius, first);
    const text = [before, join(first, last + 1 + radius)].filter(Boolean).join(' ');
    const line = cleanText(sentence);
    const at = line ? text.indexOf(line, before.length) : -1;
    if (at < 0) return { before, after: join(last + 1, last + 1 + radius) };
    return { before: text.slice(0, at).trim(), after: text.slice(at + line.length).trim() };
  }

  // A video frame worth offering as a title's image (rgba: a small getImageData of it): not black (also
  // what a DRM-protected video draws), not blown out, not one flat colour. Thresholds: luma 0-255.
  const FRAME_MIN_MEAN = 20;
  const FRAME_MAX_MEAN = 235;
  const FRAME_MIN_SD = 12;
  function frameLooksOk(rgba) {
    let sum = 0;
    let sq = 0;
    const n = rgba.length / 4;
    for (let i = 0; i < rgba.length; i += 4) {
      const y = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
      sum += y;
      sq += y * y;
    }
    const mean = sum / n;
    const sd = Math.sqrt(Math.max(0, sq / n - mean * mean));
    return n > 0 && mean > FRAME_MIN_MEAN && mean < FRAME_MAX_MEAN && sd > FRAME_MIN_SD;
  }

  function formatTranscriptTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const total = Math.floor(sec);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const ss = String(secs).padStart(2, '0');
    if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${ss}`;
    return `${mins}:${ss}`;
  }

  function findActiveTranscriptIndex(cues, t) {
    if (!Number.isFinite(t) || !Array.isArray(cues) || cues.length === 0) return -1;
    const tol = 0.05;
    let active = -1;
    for (let i = 0; i < cues.length; i += 1) {
      const cue = cues[i];
      if (!cue || !Number.isFinite(cue.startSec)) continue;
      if (cue.startSec > t + tol) break;
      active = i;
    }
    return active;
  }

  globalThis.__subdatOverlayLayout = {
    frameLooksOk,
    pickWord,
    sentenceInCues,
    contextAround,
    clampMaxLines,
    clampMaxCharsPerLine,
    clampFontSize,
    clampOpacity,
    clampCaptionWidth,
    effectiveMaxCharsPerLine,
    measureTextWidth,
    normalizeSpeakerId,
    speakerColor,
    cleanText,
    tokenizeText,
    timedTokens,
    layoutTokens,
    isSentenceEnd,
    segmentFullText,
    buildSpeakerRuns,
    splitOversizedTokens,
    tokensToLineObject,
    wrapSpeakerRun,
    balanceTokens,
    balancedLines,
    pageRanges,
    layoutCaptionLines,
    computeDisplayLines,
    cuePageAt,
    formatTranscriptTime,
    findActiveTranscriptIndex,
    findActiveWordIndex,
    BOX_HIDE_DELAY_MS,
    createBoxHold
  };

  // mode: 'windowed' (the engine's instance in the top frame) or 'fullscreen' (the
  // instance overlay-frame-host.js creates inside a fullscreen player frame). Informational.
  globalThis.__subdatCreateRenderer = function ({ onAction, mode }) {
    const i18n = globalThis.__subdatI18n;
    let hostEl = null;
    let shadowRoot = null;
    let containerEl = null;
    let linesEl = null;
    let transcriptPanelEl = null;
    let transcriptListEl = null;
    let transcriptFollowEl = null;
    let transcriptBtnEl = null;
    let wordHighlightBtnEl = null;
    let transcriptRenderKey = '';
    let transcriptRowEls = [];
    let transcriptRowTexts = [];
    let transcriptActiveIdx = -1;
    let transcriptActiveWordKey = '';
    let transcriptHighlightedRow = -1;
    let transcriptWordSpans = [];
    let transcriptActiveWordSpanIdx = -1;
    let transcriptUserScrolled = false;
    let transcriptProgrammaticUntil = 0;
    let liveRegionEl = null;
    let statusBadgeEl = null;
    let latencyEl = null;
    let cardEl = null;
    let cardKey = ''; // JSON of the word card last drawn, with the interface language ('' = closed)
    let labelsLang = ''; // interface language of the toolbar and handle labels (data-i18n-*)
    let flashedFor = ''; // the card (word|time) whose AI-picked entry already had its move-to-top flash
    let model = { visible: false }; // last model rendered (a hidden one keeps the last settings)
    let position = null; // { x, y } once user drags; renderer-local, not persisted
    let lastRenderedSpeakerId = null;
    let prevCueSpeakerId = null;
    let lastCueKey = '';
    let speakerEpoch = 0;
    const boxHold = createBoxHold((holding) => {
      if (linesEl) linesEl.classList.toggle('is-holding', holding);
    });

    function ensureOverlay() {
      if (hostEl && document.contains(hostEl)) return;

      const existing = document.getElementById(HOST_ID);
      if (existing) existing.remove();

      hostEl = document.createElement('div');
      hostEl.id = HOST_ID;
      hostEl.setAttribute('popover', 'manual');
      // Reset host popover default UA styles cleanly on the host element
      Object.assign(hostEl.style, {
        position: 'fixed',
        inset: 'auto',
        margin: '0',
        padding: '0',
        border: '0',
        background: 'transparent',
        overflow: 'visible',
        pointerEvents: 'none',
        zIndex: '2147483647'
      });

      shadowRoot = hostEl.attachShadow({ mode: 'closed' });
      shadowRoot.innerHTML = `
        <style>
          @layer base, components;

          @layer base {
            :host {
              all: initial;
              color-scheme: dark;
              font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
              --subdat-font-size: 22px;
              --subdat-bg-alpha: 0.82;
              --subdat-min-lines: 2;
              --subdat-caption-width: min(86vw, 680px);
            }
          }

          @layer components {
            .overlay {
              position: fixed;
              inset-block-end: 7vh;
              inset-inline-start: 50%;
              transform: translateX(-50%);
              inline-size: min(98vw, max(min(92vw, 960px), var(--subdat-caption-width)));
              pointer-events: auto;
              display: flex;
              flex-direction: column;
              align-items: center;
              gap: 6px;
              opacity: 1;
              transition: opacity 200ms ease;
              user-select: none;
            }

            .overlay.is-hidden {
              display: none;
            }

            /* A web page's word card (model.cardOnly): no captions, toolbar or handles. */
            .overlay.is-card-only {
              pointer-events: none;
            }

            .overlay.is-card-only .toolbar,
            .overlay.is-card-only .caption-box,
            .overlay.is-card-only .transcript-panel,
            .overlay.is-card-only .resize-handle {
              display: none;
            }

            .overlay.is-transcript .caption-box {
              display: none;
            }

            .overlay.is-transcript .resize-handle[data-edge="top"],
            .overlay.is-transcript .resize-handle[data-edge="bottom"],
            .overlay.is-transcript .resize-handle.corner {
              display: none;
            }

            .overlay.is-transcript .word-card {
              inset-block-start: 8px;
              inset-block-end: auto;
              max-block-size: calc(100% - 16px);
            }

            .overlay.is-card-only .word-card {
              pointer-events: auto;
            }

            .overlay.is-custom-pos {
              inset-block-end: auto;
              transform: none;
            }

            .toolbar {
              display: flex;
              flex-wrap: wrap;
              align-items: center;
              justify-content: center;
              max-inline-size: 100%;
              gap: 6px;
              padding-block: 4px;
              padding-inline: 10px;
              border-radius: 999px;
              background: rgba(15, 23, 42, 0.88);
              border: 1px solid rgba(255, 255, 255, 0.16);
              color: #e2e8f0;
              font-size: 12px;
              line-height: 1;
              opacity: 0;
              transform: translateY(4px);
              transition: opacity 150ms ease, transform 150ms ease;
              cursor: grab;
              backdrop-filter: blur(8px);
            }

            .overlay:hover .toolbar,
            .overlay:focus-within .toolbar,
            .overlay.show-toolbar .toolbar {
              opacity: 1;
              transform: translateY(0);
            }

            .toolbar:active {
              cursor: grabbing;
            }

            .dot {
              inline-size: 7px;
              block-size: 7px;
              border-radius: 50%;
              background: #2dd4bf;
              flex-shrink: 0;
            }

            .dot.is-warn {
              background: #f59e0b;
            }

            .dot.is-error {
              background: #f87171;
            }

            .status-text {
              font-weight: 600;
              white-space: nowrap;
            }

            .latency {
              color: #94a3b8;
              font-variant-numeric: tabular-nums;
              white-space: nowrap;
            }

            .tool-btn {
              appearance: none;
              border: 0;
              background: rgba(255, 255, 255, 0.1);
              color: #f8fafc;
              border-radius: 6px;
              min-inline-size: 24px;
              min-block-size: 24px;
              padding-inline: 6px;
              font-size: 12px;
              font-weight: 600;
              cursor: pointer;
              display: inline-flex;
              align-items: center;
              justify-content: center;
            }

            .tool-btn:hover {
              background: rgba(255, 255, 255, 0.22);
            }

            .tool-btn:focus-visible {
              outline: 2px solid #5eead4;
              outline-offset: 2px;
            }

            .tool-btn[hidden] {
              display: none;
            }

            .tool-btn-text {
              padding-inline: 8px;
              white-space: nowrap;
            }

            .tool-btn[aria-pressed="true"] {
              background: rgba(45, 212, 191, 0.28);
              color: #5eead4;
            }

            .transcript-panel {
              position: relative;
              inline-size: var(--subdat-caption-width);
              max-inline-size: 100%;
              block-size: min(46vh, 420px);
              min-block-size: 180px;
              box-sizing: border-box;
              border-radius: 12px;
              background: rgba(8, 12, 20, max(0.78, var(--subdat-bg-alpha)));
              box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
              border: 1px solid rgba(255, 255, 255, 0.12);
              color: #f8fafc;
              display: flex;
              flex-direction: column;
              overflow: hidden;
            }

            .transcript-panel[hidden] {
              display: none;
            }

            .transcript-list {
              flex: 1 1 auto;
              overflow-y: auto;
              overscroll-behavior: contain;
              padding-block: 10px;
              padding-inline: 14px;
              display: flex;
              flex-direction: column;
              gap: 4px;
              font-size: calc(var(--subdat-font-size) * 0.78);
              line-height: 1.48;
              font-weight: 450;
              text-align: start;
              user-select: text;
              scrollbar-width: thin;
              scrollbar-color: rgba(148, 163, 184, 0.4) transparent;
            }

            .transcript-row {
              display: flex;
              align-items: baseline;
              justify-content: space-between;
              gap: 14px;
              padding-block: 6px;
              padding-inline: 10px;
              border-radius: 8px;
              border-inline-start: 2px solid transparent;
              transition: background 140ms ease, border-color 140ms ease;
            }

            .transcript-row:hover {
              background: rgba(255, 255, 255, 0.05);
            }

            .transcript-row.is-active {
              background: rgba(45, 212, 191, 0.16);
              border-inline-start-color: #2dd4bf;
            }

            .transcript-body {
              flex: 1 1 auto;
              min-inline-size: 0;
              display: flex;
              flex-direction: column;
              gap: 2px;
            }

            .transcript-text {
              overflow-wrap: break-word;
            }

            .transcript-speaker {
              font-size: 0.78em;
              font-weight: 700;
              opacity: 0.85;
              user-select: none;
            }

            .transcript-time {
              appearance: none;
              border: 0;
              background: transparent;
              padding: 2px 6px;
              border-radius: 6px;
              flex-shrink: 0;
              font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
              font-size: 0.78em;
              font-variant-numeric: tabular-nums;
              color: #94a3b8;
              cursor: pointer;
              user-select: none;
            }

            .transcript-time:hover {
              background: rgba(255, 255, 255, 0.14);
              color: #e2e8f0;
            }

            .transcript-time:focus-visible,
            .transcript-follow:focus-visible {
              outline: 2px solid #5eead4;
              outline-offset: 2px;
            }

            .transcript-row.is-active .transcript-time {
              color: #5eead4;
            }

            .transcript-follow {
              position: absolute;
              inset-block-end: 10px;
              inset-inline-end: 16px;
              appearance: none;
              border: 1px solid rgba(94, 234, 212, 0.35);
              background: rgba(15, 23, 42, 0.92);
              color: #5eead4;
              border-radius: 999px;
              padding: 4px 12px;
              font-size: 12px;
              font-weight: 600;
              cursor: pointer;
              box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
            }

            .transcript-follow:hover {
              background: rgba(45, 212, 191, 0.22);
            }

            .transcript-follow[hidden] {
              display: none;
            }

            .caption-wrap {
              position: relative;
              max-inline-size: 100%;
            }

            .resize-handle {
              position: absolute;
              touch-action: none;
            }

            .resize-handle[data-edge="left"],
            .resize-handle[data-edge="right"] {
              inset-block: 0;
              inline-size: 10px;
              cursor: ew-resize;
            }

            .resize-handle[data-edge="top"],
            .resize-handle[data-edge="bottom"] {
              inset-inline: 0;
              block-size: 10px;
              cursor: ns-resize;
            }

            .resize-handle[data-edge="left"] {
              inset-inline-start: -5px;
            }

            .resize-handle[data-edge="right"] {
              inset-inline-end: -5px;
            }

            .resize-handle[data-edge="top"] {
              inset-block-start: -5px;
            }

            .resize-handle[data-edge="bottom"] {
              inset-block-end: -5px;
            }

            .resize-handle.corner {
              inline-size: 14px;
              block-size: 14px;
              z-index: 1;
            }

            .resize-handle[data-edge="top-left"] { inset-block-start: -7px; inset-inline-start: -7px; cursor: nwse-resize; }
            .resize-handle[data-edge="bottom-right"] { inset-block-end: -7px; inset-inline-end: -7px; cursor: nwse-resize; }
            .resize-handle[data-edge="top-right"] { inset-block-start: -7px; inset-inline-end: -7px; cursor: nesw-resize; }
            .resize-handle[data-edge="bottom-left"] { inset-block-end: -7px; inset-inline-start: -7px; cursor: nesw-resize; }

            .caption-box {
              inline-size: var(--subdat-caption-width);
              max-inline-size: 100%;
              box-sizing: border-box;
              padding-block: 10px;
              padding-inline: 18px;
              border-radius: 12px;
              background: rgba(8, 12, 20, var(--subdat-bg-alpha));
              box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
              border: 1px solid rgba(255, 255, 255, 0.12);
              color: #ffffff;
              text-align: start;
              line-height: 1.36;
              font-size: var(--subdat-font-size);
              font-weight: 500;
              text-shadow: 0 1px 3px rgba(0, 0, 0, 0.92);
              transition: opacity 200ms ease;
              user-select: text;
              display: flex;
              flex-direction: column;
              align-items: stretch;
              gap: 2px;
            }

            .caption-box.is-centered {
              text-align: center;
            }

            .caption-box.has-captions,
            .caption-box.is-holding {
              min-block-size: calc(var(--subdat-font-size) * 1.36 * var(--subdat-min-lines, 2) + 24px);
            }

            .caption-box.is-no-box {
              background: transparent;
              border-color: transparent;
              box-shadow: none;
              text-shadow:
                0 1px 2px rgba(0, 0, 0, 0.98),
                0 0 8px rgba(0, 0, 0, 0.92),
                1px 1px 0 rgba(0, 0, 0, 0.9),
                -1px -1px 0 rgba(0, 0, 0, 0.9),
                1px -1px 0 rgba(0, 0, 0, 0.9),
                -1px 1px 0 rgba(0, 0, 0, 0.9);
            }

            .overlay.is-drm .caption-box {
              user-select: none;
              -webkit-user-select: none;
            }

            .caption-box:empty:not(.is-holding) {
              display: none;
            }

            .caption-line {
              display: block;
              inline-size: 100%;
              max-inline-size: 100%;
              white-space: nowrap; /* layout already wrapped it: maxLines lines, never more */
            }

            .dialogue-dash {
              opacity: 1;
            }

            .part-confirmed {
              opacity: 1;
            }

            .word-active {
              background: rgba(45, 212, 191, 0.28);
              box-shadow: 0 0 0 2px rgba(45, 212, 191, 0.28);
              border-radius: 2px;
              color: #ccfbf1;
            }

            .part-live {
              opacity: 0.78;
            }

            .line-status {
              font-size: 0.72em;
              color: #94a3b8;
              font-weight: 400;
            }

            .line-status.is-error {
              color: #fca5a5;
            }

            /* Word card: double-clicked caption word, sits above the caption box. */
            .word-card {
              position: absolute;
              inset-block-end: calc(100% + 8px);
              inset-inline-start: 50%;
              transform: translateX(-50%);
              z-index: 2;
              inline-size: max(260px, min(100%, 28em));
              max-block-size: 50vh;
              overflow-y: auto;
              box-sizing: border-box;
              padding-block: 10px;
              padding-inline: 14px;
              border-radius: 12px;
              background: rgba(8, 12, 20, max(var(--subdat-bg-alpha), 0.9));
              box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
              border: 1px solid rgba(255, 255, 255, 0.12);
              color: #ffffff;
              font-size: max(13px, calc(var(--subdat-font-size) * 0.68));
              line-height: 1.4;
              text-align: start;
              user-select: text;
              -webkit-user-select: text;
              outline: none;
            }

            .word-card[hidden],
            .word-card [hidden] {
              display: none;
            }

            .word-card.is-below {
              inset-block-end: auto;
              inset-block-start: calc(100% + 8px);
            }

            .word-card p,
            .word-card ul,
            .word-card ol {
              margin-block: 4px;
            }

            .word-card ul,
            .word-card ol {
              padding-inline-start: 1.3em;
            }

            .wc-head {
              display: flex;
              align-items: center;
              justify-content: space-between;
              gap: 8px;
            }

            .wc-word {
              font-size: 1.2em;
              font-weight: 700;
            }

            .wc-entry + .wc-entry {
              margin-block-start: 8px;
              padding-block-start: 8px;
              border-block-start: 1px solid rgba(255, 255, 255, 0.12);
            }

            .wc-tr {
              font-size: 1.08em;
              font-weight: 600;
            }

            .wc-muted,
            .wc-label,
            .wc-defs {
              color: #94a3b8;
              font-weight: 400;
            }

            .wc-label {
              margin-block-start: 6px;
              font-size: 0.85em;
              text-transform: uppercase;
              letter-spacing: 0.04em;
            }

            .wc-error {
              color: #fca5a5;
            }

            .wc-picked {
              color: #fde68a;
            }

            .wc-small {
              font-size: 0.85em;
            }

            .wc-fits {
              margin-inline-start: 6px;
              font-size: 0.8em;
              color: #fde68a;
            }

            /* The AI-picked entry moving to the top of the card. */
            .wc-flash {
              animation: wc-flash 0.9s ease-out;
            }

            @keyframes wc-flash {
              from {
                transform: translateY(14px);
                background: rgba(253, 230, 138, 0.22);
              }
              to {
                transform: none;
                background: transparent;
              }
            }

            .word-ai {
              margin-block-start: 8px;
              padding-block-start: 6px;
              border-block-start: 1px solid rgba(255, 255, 255, 0.12);
            }

            .wc-alt {
              margin-inline-end: 4px;
              font-weight: 400;
            }

            .wc-save,
            .wc-explain {
              margin-block-start: 8px;
              font-size: 0.95em;
            }

            .sr-only {
              position: absolute;
              width: 1px;
              height: 1px;
              overflow: hidden;
              clip-path: inset(50%);
              white-space: nowrap;
            }

            @media (prefers-reduced-motion: reduce) {
              .overlay,
              .toolbar,
              .caption-box,
              .transcript-row {
                transition: none;
              }

              .wc-flash {
                animation: none;
              }
            }
          }
        </style>
        <div class="overlay is-hidden show-toolbar" part="overlay">
          <div class="toolbar" part="toolbar" data-i18n-title="overlay_drag_move">
            <span class="dot" aria-hidden="true"></span>
            <span class="status-text">SubDat</span>
            <span class="latency"></span>
            <button type="button" class="tool-btn tool-btn-text" data-action="transcript" data-i18n="overlay_transcript_mode" data-i18n-aria-label="overlay_transcript_mode" aria-pressed="false" hidden>Transcript mode</button>
            <button type="button" class="tool-btn tool-btn-text" data-action="wordHighlight" data-i18n="overlay_word_highlight" data-i18n-aria-label="overlay_word_highlight" aria-pressed="false" hidden>Word highlight</button>
            <button type="button" class="tool-btn" data-action="smaller" data-i18n-aria-label="overlay_font_smaller">A-</button>
            <button type="button" class="tool-btn" data-action="larger" data-i18n-aria-label="overlay_font_larger">A+</button>
            <button type="button" class="tool-btn" data-action="stop" data-i18n-aria-label="overlay_stop">&times;</button>
          </div>
          <div class="caption-wrap">
            <div class="caption-box" part="captions"></div>
            <div class="transcript-panel" part="transcript" hidden>
              <div class="transcript-list" role="region" data-i18n-aria-label="overlay_transcript_mode"></div>
              <button type="button" class="transcript-follow" data-action="transcriptFollow" data-i18n="overlay_transcript_follow" hidden>Follow</button>
            </div>
            <div class="resize-handle" data-edge="left" data-i18n-title="overlay_drag_resize"></div>
            <div class="resize-handle" data-edge="right" data-i18n-title="overlay_drag_resize"></div>
            <div class="resize-handle" data-edge="top" data-i18n-title="overlay_drag_lines"></div>
            <div class="resize-handle" data-edge="bottom" data-i18n-title="overlay_drag_lines"></div>
            <div class="resize-handle corner" data-edge="top-left" data-i18n-title="overlay_drag_resize"></div>
            <div class="resize-handle corner" data-edge="top-right" data-i18n-title="overlay_drag_resize"></div>
            <div class="resize-handle corner" data-edge="bottom-left" data-i18n-title="overlay_drag_resize"></div>
            <div class="resize-handle corner" data-edge="bottom-right" data-i18n-title="overlay_drag_resize"></div>
            <div class="word-card" role="dialog" tabindex="-1" hidden></div>
          </div>
          <div class="sr-only" aria-live="polite" aria-atomic="false"></div>
        </div>
      `;

      const mountTarget = overlayMountTarget();
      mountTarget.appendChild(hostEl);

      containerEl = shadowRoot.querySelector('.overlay');
      linesEl = shadowRoot.querySelector('.caption-box');
      transcriptPanelEl = shadowRoot.querySelector('.transcript-panel');
      transcriptListEl = shadowRoot.querySelector('.transcript-list');
      transcriptFollowEl = shadowRoot.querySelector('.transcript-follow');
      transcriptBtnEl = shadowRoot.querySelector('button[data-action="transcript"]');
      wordHighlightBtnEl = shadowRoot.querySelector('button[data-action="wordHighlight"]');
      transcriptRenderKey = '';
      transcriptRowEls = [];
      transcriptRowTexts = [];
      transcriptActiveIdx = -1;
      transcriptActiveWordKey = '';
      transcriptHighlightedRow = -1;
      transcriptWordSpans = [];
      transcriptActiveWordSpanIdx = -1;
      transcriptUserScrolled = false;
      liveRegionEl = shadowRoot.querySelector('.sr-only');
      statusBadgeEl = shadowRoot.querySelector('.status-text');
      latencyEl = shadowRoot.querySelector('.latency');
      cardEl = shadowRoot.querySelector('.word-card');
      cardKey = '';
      labelsLang = '';

      wireToolbarEvents();
      wireWordLookup();
      wireTranscriptEvents();
      promoteToTopLayer();
    }

    // Children of replaced elements (<iframe>, <video>, ...) are never rendered, so when one
    // of them is fullscreen (embedded player iframes, bare-<video> players) mount on the
    // root and rely on the popover top layer to sit above the fullscreen element.
    function overlayMountTarget() {
      const fs = document.fullscreenElement;
      return fs && !/^(IFRAME|VIDEO|EMBED|OBJECT|CANVAS|IMG)$/.test(fs.tagName) ? fs : document.documentElement;
    }

    function promoteToTopLayer() {
      if (!hostEl) return;
      const mountTarget = overlayMountTarget();
      if (hostEl.parentElement !== mountTarget) {
        mountTarget.appendChild(hostEl);
      }
      if (typeof hostEl.showPopover === 'function') {
        try {
          if (hostEl.matches(':popover-open')) {
            hostEl.hidePopover();
          }
          hostEl.showPopover();
        } catch {
          // Fallback to high z-index fixed positioning
        }
      }
    }

    function wireToolbarEvents() {
      const toolbar = shadowRoot.querySelector('.toolbar');
      let dragging = false;
      let offsetX = 0;
      let offsetY = 0;

      toolbar.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        dragging = true;
        toolbar.setPointerCapture(e.pointerId);
        const rect = containerEl.getBoundingClientRect();
        offsetX = e.clientX - rect.left;
        offsetY = e.clientY - rect.top;
        position = { x: rect.left, y: rect.top };
        containerEl.classList.add('is-custom-pos');
        containerEl.style.left = `${rect.left}px`;
        containerEl.style.top = `${rect.top}px`;
        e.preventDefault();
      });

      toolbar.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const rect = containerEl.getBoundingClientRect();
        const maxX = Math.max(0, window.innerWidth - rect.width);
        const maxY = Math.max(0, window.innerHeight - rect.height);
        const x = Math.max(0, Math.min(maxX, e.clientX - offsetX));
        const y = Math.max(0, Math.min(maxY, e.clientY - offsetY));
        position = { x, y };
        containerEl.style.left = `${x}px`;
        containerEl.style.top = `${y}px`;
      });

      const endDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        try {
          toolbar.releasePointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
      };
      toolbar.addEventListener('pointerup', endDrag);
      toolbar.addEventListener('pointercancel', endDrag);

      toolbar.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;
        const action = btn.dataset.action;
        if (action === 'transcript') {
          onAction({ type: 'toggleTranscript' });
        } else if (action === 'wordHighlight') {
          onAction({ type: 'toggleWordHighlight' });
        } else if (action === 'smaller') {
          onAction({ type: 'setFontSize', value: clampFontSize((model.settings.fontSize || 22) - 2) });
        } else if (action === 'larger') {
          onAction({ type: 'setFontSize', value: clampFontSize((model.settings.fontSize || 22) + 2) });
        } else if (action === 'stop') {
          onAction({ type: 'stop' });
        }
      });

      wireResizeHandles();
    }

    // Side edges widen/narrow the caption box around its center; top/bottom edges
    // change how many lines it shows.
    function wireResizeHandles() {
      for (const handle of shadowRoot.querySelectorAll('.resize-handle')) {
        // Edges: left/right → width, top/bottom → lines, corners (e.g. "top-left") → both.
        const parts = handle.dataset.edge.split('-');
        const xEdge = parts.find((p) => p === 'left' || p === 'right');
        const yEdge = parts.find((p) => p === 'top' || p === 'bottom');
        let start = null;

        handle.addEventListener('pointerdown', (e) => {
          handle.setPointerCapture(e.pointerId);
          start = {
            x: e.clientX,
            y: e.clientY,
            width: (model.transcriptMode ? transcriptPanelEl : linesEl).getBoundingClientRect().width,
            lines: clampMaxLines(model.settings.maxLines),
            widthValue: model.settings.captionWidth,
            linesValue: clampMaxLines(model.settings.maxLines),
            rect: containerEl.getBoundingClientRect(),
            custom: containerEl.classList.contains('is-custom-pos') && position != null
          };
          e.preventDefault();
          e.stopPropagation();
        });

        handle.addEventListener('pointermove', (e) => {
          if (!start) return;
          if (xEdge) {
            const dx = (e.clientX - start.x) * (xEdge === 'left' ? -1 : 1);
            start.widthValue = clampCaptionWidth(start.width + 2 * dx);
            onAction({ type: 'setCaptionWidth', value: start.widthValue, persist: false });
          }
          if (yEdge) {
            const dy = (e.clientY - start.y) * (yEdge === 'top' ? -1 : 1);
            const lineHeight = clampFontSize(model.settings.fontSize) * 1.36;
            start.linesValue = clampMaxLines(start.lines + Math.round(dy / lineHeight));
            onAction({ type: 'setMaxLines', value: start.linesValue, persist: false });
          }
          // A dragged (top-left anchored) overlay keeps its center / its bottom edge while it grows.
          const keepCenter = Boolean(xEdge);
          const keepBottom = yEdge === 'top';
          if (start.custom && (keepCenter || keepBottom)) {
            const startRect = start.rect; // start is null if pointerup lands before the frame
            requestAnimationFrame(() => {
              if (!containerEl) return;
              const rect = containerEl.getBoundingClientRect();
              const pos = { ...position };
              if (keepCenter) pos.x = Math.max(0, startRect.left - (rect.width - startRect.width) / 2);
              if (keepBottom) pos.y = Math.max(0, startRect.top - (rect.height - startRect.height));
              position = pos;
              containerEl.style.left = `${pos.x}px`;
              containerEl.style.top = `${pos.y}px`;
            });
          }
        });

        const endResize = (e) => {
          if (!start) return;
          const { widthValue, linesValue } = start;
          start = null;
          try {
            handle.releasePointerCapture(e.pointerId);
          } catch {
            // Ignore
          }
          if (xEdge) onAction({ type: 'setCaptionWidth', value: widthValue, persist: true });
          if (yEdge) onAction({ type: 'setMaxLines', value: linesValue, persist: true });
        };
        handle.addEventListener('pointerup', endResize);
        handle.addEventListener('pointercancel', endResize);
        handle.addEventListener('dblclick', () => {
          if (xEdge) onAction({ type: 'setCaptionWidth', value: null, persist: true });
          if (yEdge) onAction({ type: 'setMaxLines', value: MIN_LINES, persist: true });
        });
      }
    }

    // Double-click a caption word → { type: 'wordLookup' }. The word comes from the text
    // geometry under the pointer, not the selection, so DRM (non-selectable) captions work too.
    function wireWordLookup() {
      linesEl.addEventListener('dblclick', (e) => {
        if (!model.wordLookup || !e.target.closest('.caption-line')) return;
        // The player must not see it (most toggle fullscreen on dblclick).
        e.preventDefault();
        e.stopPropagation();
        const hit = captionTextAt(e.clientX, e.clientY);
        const picked = hit && pickWord(hit.text, hit.offset);
        if (picked) onAction({ type: 'wordLookup', word: picked.word, sentence: picked.sentence });
      });

      // Clicks, keys and wheel inside the card stay out of the player (play/pause, shortcuts).
      for (const type of ['pointerdown', 'mousedown', 'mouseup', 'dblclick', 'keyup', 'keypress', 'wheel']) {
        cardEl.addEventListener(type, (e) => e.stopPropagation());
      }
      cardEl.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          onAction({ type: 'wordCardClose' });
        }
      });
      cardEl.addEventListener('click', (e) => {
        e.stopPropagation();
        const action = e.target.closest('button[data-action]')?.dataset.action;
        if (action === 'close') onAction({ type: 'wordCardClose' });
        else if (action === 'save') onAction({ type: 'wordSave' });
        else if (action === 'explain') onAction({ type: 'wordExplain' });
        else if (action === 'unit') onAction({ type: 'wordUnit', headword: e.target.closest('button').dataset.headword });
        else if (action === 'lang') onAction({ type: 'wordLang', lang: e.target.closest('button').dataset.lang });
      });
    }

    // All caption lines as one text and the offset of the character under (x, y), or null.
    // Lines are joined by a space; a new speaker's line (dialogue dash) by a newline, so
    // each turn is its own sentence.
    function elementTextAt(el, x, y) {
      let text = '';
      let offset = -1;
      const range = document.createRange();
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (let i = 0; offset < 0 && i < node.data.length; i++) {
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const r = range.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) offset = text.length + i;
        }
        text += node.data;
      }
      return offset < 0 ? null : { text, offset };
    }

    function wireTranscriptEvents() {
      // Keep scrolling, clicking and keys inside the transcript out of the host page/player.
      for (const type of ['click', 'pointerdown', 'mousedown', 'mouseup', 'dblclick', 'keydown', 'keyup', 'keypress', 'wheel']) {
        transcriptPanelEl.addEventListener(type, (e) => e.stopPropagation());
      }

      const markUserScroll = () => {
        transcriptProgrammaticUntil = 0;
      };
      transcriptListEl.addEventListener('wheel', markUserScroll, { passive: true });
      transcriptListEl.addEventListener('touchstart', markUserScroll, { passive: true });
      transcriptListEl.addEventListener('pointerdown', markUserScroll, { passive: true });

      transcriptListEl.addEventListener('scroll', () => {
        if (performance.now() < transcriptProgrammaticUntil) return;
        const activeRow = transcriptActiveIdx >= 0 ? transcriptRowEls[transcriptActiveIdx] : null;
        if (!activeRow) return;
        const listRect = transcriptListEl.getBoundingClientRect();
        const rowRect = activeRow.getBoundingClientRect();
        const inView = rowRect.bottom >= listRect.top + 8 && rowRect.top <= listRect.bottom - 8;
        transcriptUserScrolled = !inView;
        transcriptFollowEl.hidden = !transcriptUserScrolled;
      });

      transcriptFollowEl.addEventListener('click', (e) => {
        e.stopPropagation();
        transcriptUserScrolled = false;
        transcriptFollowEl.hidden = true;
        scrollActiveTranscriptRow(true);
      });

      const seekTranscriptRow = (row, start) => {
        transcriptUserScrolled = false;
        transcriptFollowEl.hidden = true;
        onAction({ type: 'seekTo', time: start });
        if (row && Number(row.dataset.index) === transcriptActiveIdx) {
          scrollActiveTranscriptRow(true);
        }
      };

      // Modifier + click (Alt/Cmd/Ctrl) anywhere on a row seeks playback.
      transcriptListEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!(e.altKey || e.metaKey || e.ctrlKey)) return;
        const row = e.target.closest('.transcript-row');
        if (!row) return;
        const start = Number(row.dataset.start);
        if (!Number.isFinite(start)) return;
        e.preventDefault();
        seekTranscriptRow(row, start);
      });

      // Keyboard activation (Enter/Space) on a timestamp button seeks playback.
      transcriptListEl.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const timeBtn = e.target.closest('.transcript-time');
        if (!timeBtn) return;
        const start = Number(timeBtn.dataset.start);
        if (!Number.isFinite(start)) return;
        e.preventDefault();
        e.stopPropagation();
        seekTranscriptRow(timeBtn.closest('.transcript-row'), start);
      });

      // Double-click on timestamp seeks; double-click on text opens Word Lookup (never seeks).
      transcriptListEl.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        const timeBtn = e.target.closest('.transcript-time');
        if (timeBtn) {
          e.preventDefault();
          const start = Number(timeBtn.dataset.start);
          if (Number.isFinite(start)) {
            seekTranscriptRow(timeBtn.closest('.transcript-row'), start);
          }
          return;
        }
        const textEl = e.target.closest('.transcript-text');
        if (textEl && model.wordLookup) {
          e.preventDefault();
          const hit = elementTextAt(textEl, e.clientX, e.clientY);
          const picked = hit && pickWord(hit.text, hit.offset);
          const row = textEl.closest('.transcript-row');
          const rowTime = row ? Number(row.dataset.start) : null;
          if (picked) {
            onAction({
              type: 'wordLookup',
              word: picked.word,
              sentence: picked.sentence,
              time: Number.isFinite(rowTime) ? rowTime : null
            });
          }
        }
      });
    }

    function scrollActiveTranscriptRow(smooth = true) {
      const row = transcriptActiveIdx >= 0 ? transcriptRowEls[transcriptActiveIdx] : null;
      if (!row || !transcriptListEl) return;
      const reduced = Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
      const useSmooth = smooth && !reduced;
      transcriptProgrammaticUntil = performance.now() + (useSmooth ? 700 : 100);
      const listRect = transcriptListEl.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const rowTopInList = rowRect.top - listRect.top + transcriptListEl.scrollTop;
      const targetTop = Math.max(
        0,
        rowTopInList - transcriptListEl.clientHeight / 2 + rowRect.height / 2
      );
      transcriptListEl.scrollTo({
        top: targetTop,
        behavior: useSmooth ? 'smooth' : 'auto'
      });
    }

    function clearTranscriptWordHighlight() {
      if (transcriptHighlightedRow >= 0 && transcriptRowEls[transcriptHighlightedRow]) {
        const prevTextEl = transcriptRowEls[transcriptHighlightedRow].querySelector('.transcript-text');
        if (prevTextEl) prevTextEl.textContent = transcriptRowTexts[transcriptHighlightedRow] || '';
      }
      transcriptHighlightedRow = -1;
      transcriptWordSpans = [];
      transcriptActiveWordSpanIdx = -1;
      transcriptActiveWordKey = '';
    }

    function renderTranscriptWordHighlight(cues, activeIdx, wordHighlightTime) {
      const highlightOn = Number.isFinite(wordHighlightTime) && activeIdx >= 0 && activeIdx < cues.length;
      let activeWordIdx = -1;
      let tokens = null;
      if (highlightOn) {
        const cue = cues[activeIdx];
        const isSrt = typeof cue?.id === 'string' && cue.id.startsWith('srt-');
        const rawText = transcriptRowTexts[activeIdx] || '';
        const toks = isSrt ? null : timedTokens(rawText, cue?.words);
        if (toks && cue.words.every((w) => typeof w?.start === 'number' && Number.isFinite(w.start))) {
          activeWordIdx = findActiveWordIndex(cue.words, wordHighlightTime);
          if (activeWordIdx >= 0) tokens = toks;
        }
      }

      const nextKey = `${activeIdx}:${activeWordIdx}`;
      if (nextKey === transcriptActiveWordKey && (activeWordIdx < 0 ? transcriptHighlightedRow < 0 : transcriptHighlightedRow === activeIdx)) {
        return;
      }

      if (transcriptHighlightedRow >= 0 && transcriptHighlightedRow !== activeIdx) {
        clearTranscriptWordHighlight();
      }

      if (!tokens || activeWordIdx < 0 || !transcriptRowEls[activeIdx]) {
        if (transcriptHighlightedRow >= 0) clearTranscriptWordHighlight();
        transcriptActiveWordKey = nextKey;
        return;
      }

      // Wrap the row's words into spans once per active row, then toggle only classList on word ticks.
      if (transcriptHighlightedRow !== activeIdx) {
        const textEl = transcriptRowEls[activeIdx].querySelector('.transcript-text');
        if (!textEl) return;
        const frag = document.createDocumentFragment();
        const spans = [];
        for (let i = 0; i < tokens.length; i += 1) {
          if (i > 0 && !tokens[i].glue) frag.appendChild(document.createTextNode(' '));
          const span = document.createElement('span');
          span.textContent = tokens[i].text;
          frag.appendChild(span);
          spans.push(span);
        }
        textEl.textContent = '';
        textEl.appendChild(frag);
        transcriptHighlightedRow = activeIdx;
        transcriptWordSpans = spans;
        transcriptActiveWordSpanIdx = -1;
      }

      if (transcriptActiveWordSpanIdx >= 0 && transcriptWordSpans[transcriptActiveWordSpanIdx]) {
        transcriptWordSpans[transcriptActiveWordSpanIdx].classList.remove('word-active');
      }
      if (transcriptWordSpans[activeWordIdx]) {
        transcriptWordSpans[activeWordIdx].classList.add('word-active');
      }
      transcriptActiveWordSpanIdx = activeWordIdx;
      transcriptActiveWordKey = nextKey;
    }

    function renderTranscript(cues, activeIndex, version, instant = false, wordHighlightTime = null) {
      const list = Array.isArray(cues) ? cues : [];
      const speakers = [...new Set(list.map((c) => (Number.isInteger(c?.speakerId) ? c.speakerId : 0)))];
      const multiSpeaker = speakers.length > 1;
      const key = `${version ?? list.length}:${i18n.lang()}`;

      if (key !== transcriptRenderKey) {
        transcriptRenderKey = key;
        transcriptListEl.textContent = '';
        transcriptRowEls = [];
        transcriptRowTexts = [];
        transcriptActiveIdx = -1;
        transcriptActiveWordKey = '';
        transcriptHighlightedRow = -1;
        transcriptWordSpans = [];
        transcriptActiveWordSpanIdx = -1;
        const seekTip = i18n.t('overlay_transcript_seek_tip');
        const frag = document.createDocumentFragment();
        let prevSpeaker = null;

        for (let i = 0; i < list.length; i += 1) {
          const cue = list[i];
          const row = document.createElement('div');
          row.className = 'transcript-row';
          row.dataset.index = String(i);
          row.dataset.start = String(cue.startSec);

          const bodyEl = document.createElement('div');
          bodyEl.className = 'transcript-body';

          const spk = Number.isInteger(cue.speakerId) ? cue.speakerId : 0;
          if (multiSpeaker && spk !== prevSpeaker) {
            const spkEl = document.createElement('div');
            spkEl.className = 'transcript-speaker';
            spkEl.style.color = speakerColor(spk);
            spkEl.textContent = i18n.t('popup_md_speaker', speakers.indexOf(spk) + 1);
            bodyEl.appendChild(spkEl);
          }
          prevSpeaker = spk;

          const cleanedText = cleanText(cue.text || '');
          const textEl = document.createElement('div');
          textEl.className = 'transcript-text';
          textEl.setAttribute('dir', 'auto');
          if (multiSpeaker) textEl.style.color = speakerColor(spk);
          textEl.textContent = cleanedText;
          bodyEl.appendChild(textEl);

          const formattedTime = formatTranscriptTime(cue.startSec);
          const timeBtn = document.createElement('button');
          timeBtn.type = 'button';
          timeBtn.className = 'transcript-time';
          timeBtn.dataset.start = String(cue.startSec);
          timeBtn.title = seekTip;
          timeBtn.setAttribute('aria-label', `${formattedTime} — ${seekTip}`);
          timeBtn.textContent = formattedTime;

          row.appendChild(bodyEl);
          row.appendChild(timeBtn);
          frag.appendChild(row);
          transcriptRowEls.push(row);
          transcriptRowTexts.push(cleanedText);
        }
        transcriptListEl.appendChild(frag);
      }

      const nextIdx = activeIndex >= 0 && activeIndex < transcriptRowEls.length ? activeIndex : -1;
      if (nextIdx !== transcriptActiveIdx) {
        if (transcriptActiveIdx >= 0 && transcriptRowEls[transcriptActiveIdx]) {
          transcriptRowEls[transcriptActiveIdx].classList.remove('is-active');
          transcriptRowEls[transcriptActiveIdx].removeAttribute('aria-current');
        }
        transcriptActiveIdx = nextIdx;
        if (transcriptActiveIdx >= 0 && transcriptRowEls[transcriptActiveIdx]) {
          transcriptRowEls[transcriptActiveIdx].classList.add('is-active');
          transcriptRowEls[transcriptActiveIdx].setAttribute('aria-current', 'true');
          if (!transcriptUserScrolled) {
            scrollActiveTranscriptRow(!instant);
          }
        }
      } else if (instant) {
        if (transcriptActiveIdx >= 0) {
          scrollActiveTranscriptRow(false);
        } else if (transcriptListEl) {
          transcriptListEl.scrollTop = 0;
        }
      }

      renderTranscriptWordHighlight(list, transcriptActiveIdx, wordHighlightTime);
    }

    function captionTextAt(x, y) {
      let text = '';
      let offset = -1;
      const range = document.createRange();
      for (const line of linesEl.querySelectorAll('.caption-line')) {
        if (text) text += line.querySelector('.dialogue-dash') ? '\n' : ' ';
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          for (let i = 0; offset < 0 && i < node.data.length; i++) {
            range.setStart(node, i);
            range.setEnd(node, i + 1);
            const r = range.getBoundingClientRect();
            if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) offset = text.length + i;
          }
          text += node.data;
        }
      }
      return offset < 0 ? null : { text, offset };
    }

    function addEl(parent, tag, className, text) {
      const el = document.createElement(tag);
      if (className) el.className = className;
      if (text != null) el.textContent = text;
      parent.appendChild(el);
      return el;
    }

    // Draws model.wordCard; redrawn only when it changed. Data goes in via textContent only.
    function renderWordCard(card) {
      const key = card ? JSON.stringify(card) + i18n.lang() : '';
      if (key === cardKey) return;
      const takeFocus = !cardKey || cardEl.contains(shadowRoot.activeElement);
      cardKey = key;
      cardEl.textContent = '';
      cardEl.hidden = !card;
      if (!card) return;

      cardEl.setAttribute('aria-label', i18n.t('card_aria', card.word));
      const head = addEl(cardEl, 'div', 'wc-head');
      addEl(head, 'span', 'wc-word', card.word);
      const closeBtn = addEl(head, 'button', 'tool-btn', '✕');
      closeBtn.type = 'button';
      closeBtn.dataset.action = 'close';
      closeBtn.setAttribute('aria-label', i18n.t('card_close'));

      const result = card.result;
      const entries = result?.entries || [];
      if (card.status === 'loading') {
        addEl(cardEl, 'p', 'wc-muted', i18n.t('card_looking_up'));
      } else if (card.status === 'error') {
        addEl(cardEl, 'p', 'wc-error', card.error || i18n.t('card_lookup_failed'));
      } else if (entries.length === 0) {
        const p = addEl(cardEl, 'p', 'wc-muted', i18n.t('card_no_entry', i18n.langName(result?.lang || 'en')));
        if (result?.suggestedLang) {
          p.append(' ');
          const btn = addEl(p, 'button', 'tool-btn wc-alt', i18n.t('card_try_lang', i18n.langName(result.suggestedLang)));
          btn.type = 'button';
          btn.dataset.action = 'lang';
          btn.dataset.lang = result.suggestedLang;
        }
      }
      if (card.saved) {
        const n = card.saved.times;
        addEl(cardEl, 'p', 'wc-muted wc-small', [i18n.t('card_saved_before'), card.saved.film, i18n.tn('card_saved_times', n)].filter(Boolean).join(' · '));
      }
      if (card.picking) addEl(cardEl, 'p', 'wc-muted wc-small', card.picking);
      const unit = result?.unit;
      if (unit?.kind && entries.length) addEl(cardEl, 'p', 'wc-muted wc-small', i18n.t('card_part_of', unit.headword, UNIT_KINDS[unit.kind] ? i18n.t(UNIT_KINDS[unit.kind]) : unit.kind));
      if (result?.alternatives?.length && entries.length) {
        const also = addEl(cardEl, 'p', 'wc-muted wc-small', `${i18n.t('card_also')} `);
        for (const alt of result.alternatives) {
          const btn = addEl(also, 'button', 'tool-btn wc-alt', alt.headword);
          btn.type = 'button';
          btn.dataset.action = 'unit';
          btn.dataset.headword = alt.headword;
        }
      }
      for (const entry of entries) {
        const box = addEl(cardEl, 'div', 'wc-entry');
        if (entry.fits && flashedFor !== `${card.word}|${card.time}`) {
          box.classList.add('wc-flash');
          flashedFor = `${card.word}|${card.time}`;
        }
        const lemma = addEl(box, 'div');
        addEl(lemma, 'b', '', entry.lemma || card.word);
        if (entry.pos) addEl(lemma, 'span', 'wc-muted', ` ${[entry.pos, ...(entry.grammar?.gender || [])].join(' ')}`);
        if (entry.fits) addEl(lemma, 'span', 'wc-fits', i18n.t('card_fits_line'));
        if (entry.formNote) addEl(box, 'div', 'wc-muted', entry.formNote);
        if (entry.translations?.length) {
          const list = addEl(box, 'ul', 'wc-tr');
          for (const t of entry.translations) {
            const li = addEl(list, 'li', t.picked ? 'wc-picked' : '', t.text);
            if (t.sense) addEl(li, 'span', 'wc-muted', ` — ${t.sense}`);
          }
        }
        if (entry.definitions?.length) {
          addEl(box, 'div', 'wc-label', i18n.t('card_definition', result.lang || '?'));
          const list = addEl(box, 'ol', 'wc-defs');
          for (const d of entry.definitions) addEl(list, 'li', d.picked ? 'wc-picked' : '', d.text);
        }
      }
      // fallbackNote (dictionary.js) only flags it: the text is the interface language's.
      if (result?.fallbackNote) addEl(cardEl, 'p', 'wc-muted', i18n.t('card_fallback_english', i18n.langName(result.target)));

      const aiEl = addEl(cardEl, 'section', 'word-ai');
      aiEl.hidden = !card.ai;
      if (card.ai) renderWordAi(aiEl, card.ai);

      const ready = card.status === 'ready';
      if (ready && card.canExplain && !card.ai) {
        const explainBtn = addEl(cardEl, 'button', 'tool-btn wc-explain', i18n.t('card_explain_ai'));
        explainBtn.type = 'button';
        explainBtn.dataset.action = 'explain';
      }
      if (ready) {
        const saveKey = { saving: 'card_saving', saved: 'card_saved', error: 'card_save_failed' }[card.saveState];
        const saveBtn = addEl(cardEl, 'button', 'tool-btn wc-save', i18n.t(saveKey || (card.saved ? 'card_add_example' : 'card_save')));
        saveBtn.type = 'button';
        saveBtn.dataset.action = 'save';
        saveBtn.disabled = card.saveState === 'saving' || card.saveState === 'saved';
      }

      // Above the caption box; below it when the box sits too close to the top.
      cardEl.classList.remove('is-below');
      if (cardEl.getBoundingClientRect().top < 0) cardEl.classList.add('is-below');
      if (takeFocus) cardEl.focus({ preventScroll: true });
    }

    const UNIT_KINDS = { separable: 'card_unit_separable', phrasal: 'card_unit_phrasal', pronominal: 'card_unit_pronominal' }; // message keys

    // "AI in context" section of the word card (on-device model, word-ai.js).
    function renderWordAi(section, ai) {
      const label = [i18n.t('card_ai'), ai.fromSaved && i18n.t('card_ai_saved_notes'), i18n.t('card_ai_may_be_wrong'), ai.experimental && i18n.t('card_ai_experimental')];
      addEl(section, 'div', 'wc-label', label.filter(Boolean).join(' · '));
      if (ai.status === 'loading') {
        addEl(section, 'p', 'wc-muted', ai.note || i18n.t('card_ai_thinking'));
        return;
      }
      if (ai.status !== 'ready') {
        addEl(section, 'p', 'wc-muted', i18n.t('card_ai_unavailable'));
        return;
      }
      const pair = (x, b) => (typeof x === 'string' ? x : [x?.text, x?.[b]].filter(Boolean).join(' — ')).replace(/\*\*/g, ''); // examples mark the word **bold**
      const list = (label, items, b) => {
        if (!items?.length) return;
        addEl(section, 'div', 'wc-label', label);
        const ul = addEl(section, 'ul');
        for (const item of items) addEl(ul, 'li', '', pair(item, b));
      };
      if (!ai.fromSaved) { // saved notes were written for another line
        if (ai.lineTranslation) addEl(section, 'p', '', ai.lineTranslation);
        list(i18n.t('card_ai_better_wording'), ai.lineVariations);
      }
      if (ai.meaning) addEl(section, 'p', '', ai.frequency ? i18n.t(FREQUENCIES[ai.frequency] || 'card_ai_meaning_usage', ai.meaning, ai.frequency) : ai.meaning);
      if (ai.explanation) addEl(section, 'p', '', ai.explanation);
      if (ai.usageNote) addEl(section, 'p', 'wc-muted', ai.usageNote);
      list(i18n.t('card_ai_other_meanings'), ai.otherMeanings?.map((m) => [m.translation, m.note, m.example].filter(Boolean).join(' — ')));
      list(i18n.t('card_ai_examples'), ai.examples, 'translation');
      list(i18n.t('card_ai_common_meaning'), ai.commonExamples, 'translation');
      list(i18n.t('card_ai_related'), ai.related, 'gloss');
      list(i18n.t('card_ai_pitfalls'), ai.pitfalls);
    }
    // ai.frequency (word-ai.js schema values) -> message key; another value shows as itself.
    const FREQUENCIES = { common: 'card_ai_meaning_common', 'less common': 'card_ai_meaning_less_common', rare: 'card_ai_meaning_rare' };

    // A click outside the overlay closes the card, and is swallowed so it doesn't also
    // play/pause the player. (Inside a closed shadow root, window sees the host as target.)
    function onOutsideClick(e) {
      if (!cardEl || cardEl.hidden || e.target === hostEl) return;
      e.preventDefault();
      e.stopPropagation();
      onAction({ type: 'wordCardClose' });
    }
    window.addEventListener('click', onOutsideClick, true);

    function flushAnnouncements(announcements) {
      if (!liveRegionEl || !announcements || announcements.length === 0) return;
      liveRegionEl.textContent = announcements.join(' ');
    }

    function render(next) {
      const wasVisible = model.visible;
      model = next.visible ? next : { ...model, visible: false };
      if (next.speakerEpoch !== undefined && next.speakerEpoch !== speakerEpoch) {
        speakerEpoch = next.speakerEpoch;
        lastRenderedSpeakerId = null;
        prevCueSpeakerId = null;
        lastCueKey = '';
      }

      if (!model.visible) {
        boxHold.clear();
        if (cardEl) renderWordCard(null);
        if (containerEl) containerEl.classList.add('is-hidden');
        if (hostEl && typeof hostEl.hidePopover === 'function') {
          try {
            if (hostEl.matches(':popover-open')) hostEl.hidePopover();
          } catch {
            // Ignore
          }
        }
        return;
      }

      const { settings } = model;
      ensureOverlay();
      // Hiding closed the popover; reopen it (and remount on the current fullscreen element).
      if (!wasVisible) promoteToTopLayer();
      containerEl.classList.remove('is-hidden');
      containerEl.classList.toggle('is-drm', Boolean(model.drm));
      containerEl.classList.toggle('is-card-only', Boolean(model.cardOnly));
      const wasInTranscript = containerEl.classList.contains('is-transcript');
      const inTranscript = Boolean(model.transcriptMode && !model.cardOnly);
      containerEl.classList.toggle('is-transcript', inTranscript);
      if (transcriptBtnEl) {
        transcriptBtnEl.hidden = !model.transcriptAvailable || Boolean(model.cardOnly);
        transcriptBtnEl.setAttribute('aria-pressed', inTranscript ? 'true' : 'false');
      }
      if (wordHighlightBtnEl) {
        wordHighlightBtnEl.hidden = !model.wordHighlightAvailable || Boolean(model.cardOnly);
        wordHighlightBtnEl.setAttribute('aria-pressed', model.wordHighlight ? 'true' : 'false');
      }
      if (transcriptPanelEl) {
        transcriptPanelEl.hidden = !inTranscript;
      }
      hostEl.style.setProperty('--subdat-font-size', `${clampFontSize(settings.fontSize)}px`);
      const captionWidth = clampCaptionWidth(settings.captionWidth);
      if (captionWidth) {
        hostEl.style.setProperty('--subdat-caption-width', `${captionWidth}px`);
      } else {
        hostEl.style.removeProperty('--subdat-caption-width');
      }
      const alpha = clampOpacity(settings.overlayOpacity);
      hostEl.style.setProperty('--subdat-bg-alpha', String(alpha));
      hostEl.style.setProperty('--subdat-min-lines', String(clampMaxLines(settings.maxLines)));

      const dot = shadowRoot.querySelector('.dot');
      dot.classList.remove('is-warn', 'is-error');
      if (model.dot === 'error') {
        dot.classList.add('is-error');
      } else if (model.dot === 'warn') {
        dot.classList.add('is-warn');
      }

      if (labelsLang !== i18n.lang()) {
        labelsLang = i18n.lang();
        i18n.apply(shadowRoot); // toolbar and handle labels
      }
      statusBadgeEl.textContent = model.statusLabel;
      latencyEl.textContent = model.latencyText;
      renderWordCard(model.wordCard || null);

      flushAnnouncements(model.announcements);

      if (!model.wordHighlight && transcriptHighlightedRow >= 0) {
        clearTranscriptWordHighlight();
      }

      if (inTranscript) {
        boxHold.clear();
        containerEl.classList.toggle('show-toolbar', true);
        if (!wasInTranscript) {
          transcriptUserScrolled = false;
          if (transcriptFollowEl) transcriptFollowEl.hidden = true;
        }
        renderTranscript(
          model.transcriptCues,
          model.transcriptActiveIndex ?? -1,
          model.transcriptVersion,
          !wasInTranscript,
          model.wordHighlight ? model.wordHighlightTime : null
        );
        return;
      }

      // Keep speaker-switch dash stable across word-highlight re-renders of the same cue.
      const cueKey = (model.segments || [])
        .map((s) => `${s.id}:${s.speakerId}:${s.confirmedText}:${s.liveText}`)
        .join('|');
      if (cueKey !== lastCueKey) {
        prevCueSpeakerId = lastRenderedSpeakerId;
        lastCueKey = cueKey;
      }

      const layoutSettings = model.wordHighlight
        ? { ...settings, wordHighlightTime: model.wordHighlightTime }
        : settings;
      const { visibleLines } = computeDisplayLines(model.segments, layoutSettings, prevCueSpeakerId);
      const hasSubtitles = visibleLines.length > 0;
      const showInitialWaitingState = !hasSubtitles && model.idleText != null;

      containerEl.classList.toggle('show-toolbar', Boolean(model.forceToolbar) || showInitialWaitingState);

      linesEl.textContent = '';
      linesEl.classList.toggle('has-captions', hasSubtitles && !model.message);
      linesEl.classList.toggle('is-no-box', alpha === 0);
      // Cached cues never change under the reader, so they sit centered; live text grows.
      linesEl.classList.toggle('is-centered', Boolean(settings.balanced));

      if (model.message) {
        boxHold.clear();
        const span = document.createElement('span');
        span.className = model.message.kind === 'error' ? 'line-status is-error' : 'line-status';
        span.textContent = model.message.text;
        linesEl.appendChild(span);
        return;
      }

      if (!hasSubtitles) {
        if (showInitialWaitingState) {
          boxHold.clear();
          const span = document.createElement('span');
          span.className = 'line-status';
          span.textContent = model.idleText;
          linesEl.appendChild(span);
        } else {
          boxHold.update({ hasCaptions: false, canHold: !model.cardOnly });
        }
        return;
      }
      boxHold.update({ hasCaptions: true, canHold: false });

      const fragment = document.createDocumentFragment();
      for (const line of visibleLines) {
        const lineDiv = document.createElement('div');
        lineDiv.className = 'caption-line';
        lineDiv.setAttribute('dir', 'auto');
        lineDiv.style.color = speakerColor(line.speakerId);

        if (line.showDash) {
          const dashSpan = document.createElement('span');
          dashSpan.className = 'dialogue-dash';
          dashSpan.textContent = '- ';
          lineDiv.appendChild(dashSpan);
        }

        if (line.confirmedPart) {
          const confirmedSpan = document.createElement('span');
          confirmedSpan.className = 'part-confirmed';
          if (line.activeConfirmedTokens) {
            for (let ti = 0; ti < line.activeConfirmedTokens.length; ti += 1) {
              const tok = line.activeConfirmedTokens[ti];
              if (ti > 0 && !tok.glue) confirmedSpan.appendChild(document.createTextNode(' '));
              if (tok.isActive) {
                const wSpan = document.createElement('span');
                wSpan.className = 'word-active';
                wSpan.textContent = tok.text;
                confirmedSpan.appendChild(wSpan);
              } else {
                confirmedSpan.appendChild(document.createTextNode(tok.text));
              }
            }
          } else {
            confirmedSpan.textContent = line.confirmedPart;
          }
          lineDiv.appendChild(confirmedSpan);
        }

        if (line.confirmedPart && line.livePart) {
          const needsSpace = !line.liveGlue && !/^[,.;:!?]/.test(line.livePart);
          if (needsSpace) {
            lineDiv.appendChild(document.createTextNode(' '));
          }
        }

        if (line.livePart) {
          const liveSpan = document.createElement('span');
          liveSpan.className = 'part-live';
          liveSpan.textContent = line.livePart;
          lineDiv.appendChild(liveSpan);
        }

        fragment.appendChild(lineDiv);
      }

      linesEl.appendChild(fragment);
      lastRenderedSpeakerId = visibleLines[visibleLines.length - 1].speakerId;
    }

    function onFullscreenChange() {
      if (model.visible && hostEl) {
        promoteToTopLayer();
      }
    }
    document.addEventListener('fullscreenchange', onFullscreenChange);

    function destroy() {
      boxHold.clear();
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('click', onOutsideClick, true);
      if (hostEl) hostEl.remove();
      hostEl = shadowRoot = containerEl = linesEl = transcriptPanelEl = transcriptListEl = transcriptFollowEl = transcriptBtnEl = wordHighlightBtnEl = liveRegionEl = statusBadgeEl = latencyEl = cardEl = null;
      transcriptRowEls = [];
      transcriptRowTexts = [];
      transcriptRenderKey = '';
      transcriptActiveIdx = -1;
      transcriptActiveWordKey = '';
      transcriptHighlightedRow = -1;
      transcriptWordSpans = [];
      transcriptActiveWordSpanIdx = -1;
      prevCueSpeakerId = null;
      lastCueKey = '';
    }

    return { render, destroy };
  };
})();
