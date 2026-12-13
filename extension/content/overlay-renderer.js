/**
 * SubDat subtitle overlay renderer (content script, isolated world).
 * Display only: draws whatever render model the engine (overlay.js) hands it,
 * and reports user actions back through onAction. Never calls chrome.* APIs.
 *
 *   const renderer = globalThis.__subdatCreateRenderer({ onAction, mode: 'windowed' });
 *   renderer.render(model); renderer.destroy();
 *
 * Render model (plain JSON, structured-clone safe):
 *   {
 *     visible: boolean,            // false: hide; no other field is read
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
 *     settings: { fontSize, maxLines, maxCharsPerLine, overlayOpacity, captionWidth, captionLines }
 *   }
 *
 * onAction(action), action is one of:
 *   { type: 'setFontSize', value }                 // persist
 *   { type: 'setCaptionWidth', value, persist }    // value px | null; persist=false while dragging
 *   { type: 'setCaptionLines', value, persist }    // value lines | null
 *   { type: 'stop' }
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

  function clampMaxLines(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 2;
    return Math.max(1, Math.min(4, Math.round(num)));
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
    return Math.max(0.1, Math.min(1, num));
  }

  function clampCaptionLines(value) {
    const num = Number(value);
    if (value == null || !Number.isFinite(num)) return null;
    return Math.max(1, Math.min(12, Math.round(num)));
  }

  function effectiveMaxLines(settings) {
    return clampCaptionLines(settings.captionLines) ?? clampMaxLines(settings.maxLines);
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

  // A user-resized box holds as many characters per line as fit its width,
  // measured with the caption font on the text actually being shown.
  function effectiveMaxCharsPerLine(settings, sampleText, measure = measureTextWidth) {
    const width = clampCaptionWidth(settings.captionWidth);
    if (!width) return clampMaxCharsPerLine(settings.maxCharsPerLine);
    const sample = sampleText && sampleText.length >= 20 ? sampleText : 'The quick brown fox jumps over the lazy dog';
    const avgCharPx = measure(sample, clampFontSize(settings.fontSize)) / sample.length;
    // ponytail: average glyph width; 0.95 leaves room for lines heavy in wide glyphs.
    return Math.max(16, Math.floor(((width - 36) * 0.95) / avgCharPx));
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

  function isSentenceEnd(tokenText) {
    return /[.!?]["')\]]*$/.test(tokenText);
  }

  function segmentFullText(seg) {
    if (seg.confirmedText && seg.liveText) {
      return `${seg.confirmedText} ${seg.liveText}`;
    }
    if (seg.confirmedText) return seg.confirmedText;
    if (seg.liveText) return seg.liveText;
    if (seg.words && seg.words.length > 0) {
      return seg.words.map((w) => w.text).join(' ');
    }
    return '';
  }

  function buildSpeakerRuns(segments) {
    const runs = [];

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
        for (const w of seg.words) {
          appendToken(w.speakerId, { text: w.text, isLive: seg.isFinal ? false : w.isLive });
        }
      } else {
        const confirmedTokens = tokenizeText(seg.confirmedText);
        for (const text of confirmedTokens) {
          appendToken(seg.speakerId, { text, isLive: false });
        }
        if (!seg.isFinal) {
          const liveTokens = tokenizeText(seg.liveText);
          for (const text of liveTokens) {
            appendToken(seg.speakerId, { text, isLive: true });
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
      if (tok.text.length <= limit) {
        out.push(tok);
      } else {
        for (let i = 0; i < tok.text.length; i += limit) {
          out.push({
            text: tok.text.slice(i, i + limit),
            isLive: tok.isLive
          });
        }
      }
    }
    return out;
  }

  function tokensToLineObject(tokensSlice, speakerId, runIndex, isRunStart) {
    const confirmedTokens = [];
    const liveTokens = [];
    for (const tok of tokensSlice) {
      if (tok.isLive) {
        liveTokens.push(tok.text);
      } else {
        confirmedTokens.push(tok.text);
      }
    }
    const confirmedPart = confirmedTokens.join(' ');
    const livePart = liveTokens.join(' ');
    const fullText =
      confirmedPart && livePart
        ? `${confirmedPart} ${livePart}`
        : confirmedPart || livePart;

    return {
      speakerId,
      runIndex,
      isRunStart,
      confirmedPart,
      livePart,
      charCount: fullText.length,
      showDash: false
    };
  }

  function wrapSpeakerRun(run, runIndex, maxChars, firstLineMaxChars) {
    const tokens = splitOversizedTokens(run.tokens, Math.min(maxChars, firstLineMaxChars));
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
          end === cursor ? tokens[end].text.length : lineLen + 1 + tokens[end].text.length;
        if (nextLen > budget && end > cursor) {
          const balanced = (b) => b && b.len >= budget * 0.6;
          end = balanced(sentenceEnd) ? sentenceEnd.end : balanced(clauseEnd) ? clauseEnd.end : end;
          break;
        }
        lineLen = nextLen;
        end += 1;
        if (isSentenceEnd(tokens[end - 1].text)) sentenceEnd = clauseEnd = { end, len: lineLen };
        else if (/[,;:]["')\]]*$/.test(tokens[end - 1].text)) clauseEnd = { end, len: lineLen };
      }

      const chosenEnd = Math.max(cursor + 1, end);
      lines.push(
        tokensToLineObject(
          tokens.slice(cursor, chosenEnd),
          run.speakerId,
          runIndex,
          isFirstLine
        )
      );
      cursor = chosenEnd;
    }

    return lines;
  }

  function layoutCaptionLines(runs, maxLines, maxCharsPerLine, reserveDashOnFirstLine, lastRenderedSpeakerId = null) {
    const firstBudget = reserveDashOnFirstLine
      ? Math.max(12, maxCharsPerLine - 2)
      : maxCharsPerLine;

    const allLines = [];
    for (let i = 0; i < runs.length; i += 1) {
      const wrapped = wrapSpeakerRun(runs[i], i, maxCharsPerLine, firstBudget);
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

    const runs = buildSpeakerRuns(segments);
    if (runs.length === 0) {
      return { visibleLines: [], showDialogueDashes: false };
    }

    const maxLines = effectiveMaxLines(settings);
    const maxCharsPerLine = effectiveMaxCharsPerLine(settings, segments.map(segmentFullText).join(' '), measure);

    let result = layoutCaptionLines(runs, maxLines, maxCharsPerLine, false, lastRenderedSpeakerId);

    // If dialogue dashes push any visible dashed line past maxCharsPerLine, re-wrap with 2-char dash budget
    if (
      result.showDialogueDashes &&
      result.visibleLines.some((l) => l.showDash && l.charCount + 2 > maxCharsPerLine)
    ) {
      result = layoutCaptionLines(runs, maxLines, maxCharsPerLine, true, lastRenderedSpeakerId);
    }

    return result;
  }

  // A cached cue is shown whole, and layout keeps only its last maxLines lines, so the
  // opening words of a long cue would never be on screen. Returns the page (maxLines
  // wrapped lines) being spoken at media time t, from the cue's word timestamps; the
  // cue itself when it fits or has no usable timings.
  function cuePageAt(cue, t, settings, measure = measureTextWidth) {
    const tokens = tokenizeText(cue.text);
    const words = cue.words;
    if (!Array.isArray(words) || words.length !== tokens.length || !words.every((w) => Number.isFinite(w.start))) {
      return cue;
    }
    const maxLines = effectiveMaxLines(settings);
    // 2 chars of slack: the renderer measures on the page text and may add dialogue dashes.
    const maxChars = Math.max(16, effectiveMaxCharsPerLine(settings, cue.text, measure) - 2);
    const run = { speakerId: 0, tokens: tokens.map((text) => ({ text, isLive: false })) };
    const lineCounts = wrapSpeakerRun(run, 0, maxChars, maxChars).map((l) => tokenizeText(l.confirmedPart).length);
    if (lineCounts.length <= maxLines || lineCounts.reduce((a, b) => a + b, 0) !== tokens.length) return cue;

    let from = 0;
    let to = 0;
    for (let i = 0, next = 0; i < lineCounts.length; i += maxLines) {
      const pageStart = next;
      next += lineCounts.slice(i, i + maxLines).reduce((a, b) => a + b, 0);
      if (pageStart > 0 && words[pageStart].start > t) break;
      from = pageStart;
      to = next;
    }
    const text = tokens.slice(from, to).join(' ');
    return { ...cue, text, confirmedText: text, words: words.slice(from, to) };
  }

  globalThis.__subdatOverlayLayout = {
    clampMaxLines,
    clampMaxCharsPerLine,
    clampFontSize,
    clampOpacity,
    clampCaptionLines,
    clampCaptionWidth,
    effectiveMaxLines,
    effectiveMaxCharsPerLine,
    measureTextWidth,
    normalizeSpeakerId,
    speakerColor,
    cleanText,
    tokenizeText,
    isSentenceEnd,
    segmentFullText,
    buildSpeakerRuns,
    splitOversizedTokens,
    tokensToLineObject,
    wrapSpeakerRun,
    layoutCaptionLines,
    computeDisplayLines,
    cuePageAt
  };

  // mode: 'windowed' (the engine's instance in the top frame) or 'fullscreen' (the
  // instance overlay-frame-host.js creates inside a fullscreen player frame). Informational.
  globalThis.__subdatCreateRenderer = function ({ onAction, mode }) {
    let hostEl = null;
    let shadowRoot = null;
    let containerEl = null;
    let linesEl = null;
    let liveRegionEl = null;
    let statusBadgeEl = null;
    let latencyEl = null;
    let model = { visible: false }; // last model rendered (a hidden one keeps the last settings)
    let position = null; // { x, y } once user drags; renderer-local, not persisted
    let lastRenderedSpeakerId = null;
    let speakerEpoch = 0;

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

            .overlay.is-custom-pos {
              inset-block-end: auto;
              transform: none;
            }

            .toolbar {
              display: flex;
              align-items: center;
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

            .caption-box.has-captions {
              min-block-size: calc(var(--subdat-font-size) * 1.36 * var(--subdat-min-lines, 2) + 24px);
            }

            .overlay.is-drm .caption-box {
              user-select: none;
              -webkit-user-select: none;
            }

            .caption-box:empty {
              display: none;
            }

            .caption-line {
              display: block;
              inline-size: 100%;
              max-inline-size: 100%;
              overflow-wrap: break-word;
            }

            .dialogue-dash {
              opacity: 1;
            }

            .part-confirmed {
              opacity: 1;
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
              .caption-box {
                transition: none;
              }
            }
          }
        </style>
        <div class="overlay is-hidden show-toolbar" part="overlay">
          <div class="toolbar" part="toolbar" title="Drag to reposition subtitles">
            <span class="dot" aria-hidden="true"></span>
            <span class="status-text">SubDat</span>
            <span class="latency"></span>
            <button type="button" class="tool-btn" data-action="smaller" aria-label="Decrease subtitle font size">A-</button>
            <button type="button" class="tool-btn" data-action="larger" aria-label="Increase subtitle font size">A+</button>
            <button type="button" class="tool-btn" data-action="stop" aria-label="Stop live subtitles">&times;</button>
          </div>
          <div class="caption-wrap">
            <div class="caption-box" part="captions"></div>
            <div class="resize-handle" data-edge="left" title="Drag to resize subtitles (double-click to reset)"></div>
            <div class="resize-handle" data-edge="right" title="Drag to resize subtitles (double-click to reset)"></div>
            <div class="resize-handle" data-edge="top" title="Drag to show more or fewer lines (double-click to reset)"></div>
            <div class="resize-handle" data-edge="bottom" title="Drag to show more or fewer lines (double-click to reset)"></div>
            <div class="resize-handle corner" data-edge="top-left" title="Drag to resize subtitles (double-click to reset)"></div>
            <div class="resize-handle corner" data-edge="top-right" title="Drag to resize subtitles (double-click to reset)"></div>
            <div class="resize-handle corner" data-edge="bottom-left" title="Drag to resize subtitles (double-click to reset)"></div>
            <div class="resize-handle corner" data-edge="bottom-right" title="Drag to resize subtitles (double-click to reset)"></div>
          </div>
          <div class="sr-only" aria-live="polite" aria-atomic="false"></div>
        </div>
      `;

      const mountTarget = overlayMountTarget();
      mountTarget.appendChild(hostEl);

      containerEl = shadowRoot.querySelector('.overlay');
      linesEl = shadowRoot.querySelector('.caption-box');
      liveRegionEl = shadowRoot.querySelector('.sr-only');
      statusBadgeEl = shadowRoot.querySelector('.status-text');
      latencyEl = shadowRoot.querySelector('.latency');

      wireToolbarEvents();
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
        if (action === 'smaller') {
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
            width: linesEl.getBoundingClientRect().width,
            lines: effectiveMaxLines(model.settings),
            widthValue: model.settings.captionWidth,
            linesValue: model.settings.captionLines,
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
            start.linesValue = clampCaptionLines(start.lines + Math.round(dy / lineHeight));
            onAction({ type: 'setCaptionLines', value: start.linesValue, persist: false });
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
          if (yEdge) onAction({ type: 'setCaptionLines', value: linesValue, persist: true });
        };
        handle.addEventListener('pointerup', endResize);
        handle.addEventListener('pointercancel', endResize);
        handle.addEventListener('dblclick', () => {
          if (xEdge) onAction({ type: 'setCaptionWidth', value: null, persist: true });
          if (yEdge) onAction({ type: 'setCaptionLines', value: null, persist: true });
        });
      }
    }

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
      }

      if (!model.visible) {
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
      hostEl.style.setProperty('--subdat-font-size', `${clampFontSize(settings.fontSize)}px`);
      const captionWidth = clampCaptionWidth(settings.captionWidth);
      if (captionWidth) {
        hostEl.style.setProperty('--subdat-caption-width', `${captionWidth}px`);
      } else {
        hostEl.style.removeProperty('--subdat-caption-width');
      }
      hostEl.style.setProperty('--subdat-bg-alpha', String(clampOpacity(settings.overlayOpacity)));
      const captionLines = clampCaptionLines(settings.captionLines);
      hostEl.style.setProperty('--subdat-min-lines', String(captionLines ?? Math.min(2, clampMaxLines(settings.maxLines))));

      const dot = shadowRoot.querySelector('.dot');
      dot.classList.remove('is-warn', 'is-error');
      if (model.dot === 'error') {
        dot.classList.add('is-error');
      } else if (model.dot === 'warn') {
        dot.classList.add('is-warn');
      }

      statusBadgeEl.textContent = model.statusLabel;
      latencyEl.textContent = model.latencyText;

      flushAnnouncements(model.announcements);

      const { visibleLines } = computeDisplayLines(model.segments, settings, lastRenderedSpeakerId);
      const hasSubtitles = visibleLines.length > 0;
      const showInitialWaitingState = !hasSubtitles && model.idleText != null;

      containerEl.classList.toggle('show-toolbar', Boolean(model.forceToolbar) || showInitialWaitingState);

      linesEl.textContent = '';
      linesEl.classList.toggle('has-captions', hasSubtitles && !model.message);

      if (model.message) {
        const span = document.createElement('span');
        span.className = model.message.kind === 'error' ? 'line-status is-error' : 'line-status';
        span.textContent = model.message.text;
        linesEl.appendChild(span);
        return;
      }

      if (!hasSubtitles) {
        if (showInitialWaitingState) {
          const span = document.createElement('span');
          span.className = 'line-status';
          span.textContent = model.idleText;
          linesEl.appendChild(span);
        }
        return;
      }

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
          confirmedSpan.textContent = line.confirmedPart;
          lineDiv.appendChild(confirmedSpan);
        }

        if (line.confirmedPart && line.livePart) {
          const needsSpace = !/^[,.;:!?]/.test(line.livePart);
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
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      if (hostEl) hostEl.remove();
      hostEl = shadowRoot = containerEl = linesEl = liveRegionEl = statusBadgeEl = latencyEl = null;
    }

    return { render, destroy };
  };
})();
