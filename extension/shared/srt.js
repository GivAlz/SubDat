/**
 * Shared SRT subtitle formatting utilities reused by the extension popup
 * and the standalone/extension file transcription page.
 */

const SRT_MAX_LINES = 2;
const SRT_MAX_CHARS_PER_LINE = 42;
const SRT_MAX_CUE_DURATION_SEC = 6.0;
const SRT_MIN_CUE_DURATION_SEC = 2.0;
const SRT_LEAD_IN_SEC = 0.25;
const SRT_TAIL_HOLD_SEC = 0.55;
const SRT_MIN_GAP_SEC = 0.04;
const SRT_PAUSE_BREAK_SEC = 1.0;
const SRT_MIN_SENTENCE_BREAK_CHARS = 18;
const SRT_SPEAKER_SWITCH_DASH_SEC = 2.0;

export function isCjkChar(ch) {
  return Boolean(ch) && /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(ch);
}

export function appendTokenText(current, tokenText) {
  if (!current) return tokenText;
  if (!tokenText) return current;
  const prevLast = current[current.length - 1];
  const nextFirst = tokenText[0];
  if (isCjkChar(prevLast) && isCjkChar(nextFirst)) {
    return current + tokenText;
  }
  return `${current} ${tokenText}`;
}

export function formatSrtTimestamp(sec) {
  const clampedMs = Math.max(0, Math.round((Number.isFinite(sec) ? sec : 0) * 1000));
  const hours = Math.floor(clampedMs / 3_600_000);
  const minutes = Math.floor((clampedMs % 3_600_000) / 60_000);
  const seconds = Math.floor((clampedMs % 60_000) / 1000);
  const millis = clampedMs % 1000;
  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')},` +
    `${String(millis).padStart(3, '0')}`
  );
}

export function collectTimedWords(transcript) {
  const ordered = (transcript || [])
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const aStart = typeof a.item?.startSec === 'number' && Number.isFinite(a.item.startSec)
        ? a.item.startSec
        : null;
      const bStart = typeof b.item?.startSec === 'number' && Number.isFinite(b.item.startSec)
        ? b.item.startSec
        : null;
      if (aStart !== null && bStart !== null && aStart !== bStart) {
        return aStart - bStart;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.item);

  const timedWords = [];
  let cursorSec = 0;

  for (const item of ordered) {
    if (!item || item.isFinal === false) continue;
    const defaultSpeakerId = Number.isInteger(item.speakerId) ? item.speakerId : 0;

    if (Array.isArray(item.words) && item.words.length > 0) {
      for (const word of item.words) {
        const text = String(word?.text || '').trim();
        if (!text) continue;
        const start = typeof word.start === 'number' && Number.isFinite(word.start)
          ? Math.max(0, word.start)
          : cursorSec;
        const end = typeof word.end === 'number' && Number.isFinite(word.end)
          ? Math.max(start, word.end)
          : start + 0.3;
        const speakerId = Number.isInteger(word.speakerId) ? word.speakerId : defaultSpeakerId;
        timedWords.push({ text, start, end, speakerId });
        cursorSec = Math.max(cursorSec, end);
      }
      continue;
    }

    const tokens = String(item.text || '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;

    const segStart = typeof item.startSec === 'number' && Number.isFinite(item.startSec)
      ? Math.max(0, item.startSec)
      : cursorSec;
    let segEnd;
    if (typeof item.endSec === 'number' && Number.isFinite(item.endSec) && item.endSec > segStart) {
      segEnd = item.endSec;
    } else if (typeof item.audioSec === 'number' && Number.isFinite(item.audioSec) && item.audioSec > 0) {
      segEnd = segStart + item.audioSec;
    } else {
      segEnd = segStart + Math.max(0.5, tokens.length * 0.35);
    }

    const duration = Math.max(SRT_MIN_CUE_DURATION_SEC, segEnd - segStart);
    const totalWeight = tokens.reduce((sum, tok) => sum + Math.max(1, tok.length), 0);
    let pos = segStart;

    for (const token of tokens) {
      const share = duration * (Math.max(1, token.length) / totalWeight);
      const end = pos + share;
      timedWords.push({ text: token, start: pos, end, speakerId: defaultSpeakerId });
      pos = end;
    }
    cursorSec = Math.max(cursorSec, segEnd);
  }

  return timedWords;
}

function joinWordTexts(words) {
  let out = '';
  for (const w of words) {
    out = appendTokenText(out, w.text);
  }
  return out;
}

function wrapBalancedLines(text, maxCharsPerLine, maxLines = SRT_MAX_LINES) {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxCharsPerLine) return [clean];
  if (maxLines <= 1) return null;

  const midpoint = clean.length / 2;
  let bestSplit = -1;
  let bestScore = Infinity;

  for (let i = 1; i < clean.length; i++) {
    let left;
    let right;
    if (clean[i] === ' ') {
      left = clean.slice(0, i).trimEnd();
      right = clean.slice(i + 1).trimStart();
    } else if (isCjkChar(clean[i - 1]) && isCjkChar(clean[i])) {
      left = clean.slice(0, i);
      right = clean.slice(i);
    } else {
      continue;
    }

    if (!left || !right) continue;
    if (left.length > maxCharsPerLine || right.length > maxCharsPerLine) continue;

    // Prefer balanced lines (slightly bottom-heavy on ties)
    const dist = Math.abs(left.length - midpoint) + (left.length > right.length ? 0.25 : 0);
    if (dist < bestScore) {
      bestScore = dist;
      bestSplit = i;
    }
  }

  if (bestSplit < 0) return null;
  if (clean[bestSplit] === ' ') {
    return [clean.slice(0, bestSplit).trimEnd(), clean.slice(bestSplit + 1).trimStart()];
  }
  return [clean.slice(0, bestSplit), clean.slice(bestSplit)];
}

function cueNeedsLeadingDash(cue, prevCueEndSec, prevCueLastSpeakerId) {
  if (cue.turns.length > 1) return true;
  if (
    prevCueLastSpeakerId !== null &&
    cue.turns[0].speakerId !== prevCueLastSpeakerId &&
    prevCueEndSec !== null &&
    cue.start - prevCueEndSec <= SRT_SPEAKER_SWITCH_DASH_SEC
  ) {
    return true;
  }
  return false;
}

function formatCueLines(cue, prevCueEndSec, prevCueLastSpeakerId, allowSingleWordOverflow = false) {
  const useDash = cueNeedsLeadingDash(cue, prevCueEndSec, prevCueLastSpeakerId);

  if (cue.turns.length === 1) {
    const raw = joinWordTexts(cue.turns[0].words);
    const prefixed = useDash ? `- ${raw}` : raw;
    const wrapped = wrapBalancedLines(prefixed, SRT_MAX_CHARS_PER_LINE, SRT_MAX_LINES);
    if (wrapped) return wrapped;
    if (allowSingleWordOverflow && cue.turns[0].words.length === 1) {
      return [prefixed];
    }
    return null;
  }

  if (cue.turns.length === 2) {
    const line1 = `- ${joinWordTexts(cue.turns[0].words)}`;
    const line2 = `- ${joinWordTexts(cue.turns[1].words)}`;
    if (line1.length <= SRT_MAX_CHARS_PER_LINE && line2.length <= SRT_MAX_CHARS_PER_LINE) {
      return [line1, line2];
    }
    return null;
  }

  return null;
}

export function buildSrt(transcript) {
  const words = collectTimedWords(transcript);
  if (words.length === 0) return '';

  const cues = [];
  let currentCue = null;
  let prevCueEndSec = null;
  let prevCueLastSpeakerId = null;

  const flushCurrentCue = () => {
    if (!currentCue) return;
    const lines = formatCueLines(currentCue, prevCueEndSec, prevCueLastSpeakerId, true);
    if (lines && lines.length > 0) {
      const lastTurn = currentCue.turns[currentCue.turns.length - 1];
      cues.push({
        start: currentCue.start,
        end: currentCue.end,
        lines
      });
      prevCueEndSec = currentCue.end;
      prevCueLastSpeakerId = lastTurn.speakerId;
    }
    currentCue = null;
  };

  const startNewCue = (word) => {
    currentCue = {
      start: word.start,
      end: word.end,
      turns: [{ speakerId: word.speakerId, words: [word] }]
    };
  };

  const cueTextLength = (cue) =>
    cue.turns.reduce((sum, turn) => sum + joinWordTexts(turn.words).length, 0);

  for (const word of words) {
    if (!currentCue) {
      startNewCue(word);
    } else {
      const pauseSec = word.start - currentCue.end;
      const nextEnd = Math.max(currentCue.end, word.end);
      const exceedsDuration = nextEnd - currentCue.start > SRT_MAX_CUE_DURATION_SEC;

      if (pauseSec > SRT_PAUSE_BREAK_SEC || exceedsDuration) {
        flushCurrentCue();
        startNewCue(word);
      } else {
        const lastTurn = currentCue.turns[currentCue.turns.length - 1];
        let candidate;
        if (word.speakerId !== lastTurn.speakerId) {
          candidate = {
            start: currentCue.start,
            end: nextEnd,
            turns: [...currentCue.turns, { speakerId: word.speakerId, words: [word] }]
          };
        } else {
          candidate = {
            start: currentCue.start,
            end: nextEnd,
            turns: [
              ...currentCue.turns.slice(0, -1),
              { speakerId: lastTurn.speakerId, words: [...lastTurn.words, word] }
            ]
          };
        }

        if (formatCueLines(candidate, prevCueEndSec, prevCueLastSpeakerId, false)) {
          currentCue = candidate;
        } else {
          flushCurrentCue();
          startNewCue(word);
        }
      }
    }

    if (
      /[.?!]["')\u201d\u2019\]]*$/.test(word.text) &&
      cueTextLength(currentCue) >= SRT_MIN_SENTENCE_BREAK_CHARS
    ) {
      flushCurrentCue();
    }
  }

  flushCurrentCue();

  const allImportedSrt =
    Array.isArray(transcript) &&
    transcript.length > 0 &&
    transcript.every((item) => typeof item?.id === 'string' && item.id.startsWith('srt-'));
  const leadInSec = allImportedSrt ? 0 : SRT_LEAD_IN_SEC;
  const tailHoldSec = allImportedSrt ? 0 : SRT_TAIL_HOLD_SEC;

  // Preserve raw speech bounds before applying anticipation & minimum duration
  const timed = cues.map((cue) => {
    const speechStart = Math.max(0, cue.start);
    const speechEnd = Math.max(speechStart, cue.end);
    return {
      ...cue,
      speechStart,
      speechEnd,
      start: speechStart,
      end: speechEnd
    };
  });

  // Pass 1: anticipate start slightly without stealing the previous cue's minimum reading time
  for (let i = 0; i < timed.length; i++) {
    const cue = timed[i];
    let start = Math.max(0, cue.speechStart - leadInSec);
    if (i > 0) {
      const prev = timed[i - 1];
      const floorFromPrevSpeech = Math.min(cue.speechStart, prev.speechEnd);
      const prevMinEnd = prev.start + SRT_MIN_CUE_DURATION_SEC + SRT_MIN_GAP_SEC;
      const floorFromPrevMin = Math.min(cue.speechStart, prevMinEnd);
      start = Math.max(start, floorFromPrevSpeech, floorFromPrevMin);
    }
    cue.start = start;
  }

  // Pass 2: enforce minimum readable duration + tail hold, clamped cleanly before next cue
  for (let i = 0; i < timed.length; i++) {
    const cue = timed[i];
    const desiredEnd = Math.max(
      cue.speechEnd + tailHoldSec,
      cue.speechStart + SRT_MIN_CUE_DURATION_SEC,
      cue.start + SRT_MIN_CUE_DURATION_SEC
    );
    let end = desiredEnd;
    if (i + 1 < timed.length) {
      const nextStart = timed[i + 1].start;
      if (end > nextStart - SRT_MIN_GAP_SEC) {
        end = Math.max(
          Math.min(desiredEnd, nextStart - SRT_MIN_GAP_SEC),
          Math.min(nextStart, Math.max(cue.speechEnd, cue.start + 0.35))
        );
      }
      if (end > nextStart) {
        timed[i + 1].start = end;
      }
    }
    cue.end = Math.max(cue.start + 0.1, end);
  }

  return timed
    .map((cue, index) => {
      const startTs = formatSrtTimestamp(cue.start);
      const endTs = formatSrtTimestamp(cue.end);
      return `${index + 1}\n${startTs} --> ${endTs}\n${cue.lines.join('\n')}`;
    })
    .join('\n\n');
}

export function buildSrtFilename(mediaKey, language) {
  if (typeof mediaKey === 'string' && mediaKey.trim()) {
    const safeKey = mediaKey
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80);
    const safeLang = (language || 'auto')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-|-$/g, '') || 'auto';
    if (safeKey) {
      return `subdat-${safeKey}-${safeLang}.srt`;
    }
  }
  return `subdat-${new Date().toISOString().replace(/[:.]/g, '-')}.srt`;
}
