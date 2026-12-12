/**
 * RTSubs floating real-time subtitle overlay (content script).
 * Runs inside an isolated Shadow DOM with Popover API top-layer support so
 * subtitles stay visible even over fullscreen videos, and batches visual DOM
 * updates via requestAnimationFrame.
 *
 * Broadcast-style rolling caption renderer:
 * - Enforces a strict visible line budget (maxLines) by taking the LAST N
 *   wrapped lines so old text rolls off the top and newest words are never clipped.
 * - Splits runs on speaker changes, applies high-contrast speaker colors, and
 *   prefixes multi-speaker turns with standard dialogue dashes ("- ").
 * - Renders confirmed words at full opacity and fast-edge live words at 0.78.
 * - Auto-clears the on-screen caption box after 4000 ms of quiet scenes without
 *   affecting the saved session transcript.
 */
(() => {
  if (window.__rtsubsOverlayInstalled) return;
  window.__rtsubsOverlayInstalled = true;

  const HOST_ID = 'rtsubs-overlay-host';
  const MAX_FINAL_ITEMS = 4;
  const FINAL_MAX_AGE_MS = 10000;
  const AUTO_CLEAR_MS = 4000;
  const MIN_SENTENCE_BREAK_CHARS = 26;
  const MAX_ANNOUNCED_IDS = 120;
  const MEDIA_SYNC_THROTTLE_MS = 1000;
  const VIEWER_SYNC_THROTTLE_MS = 500;
  const CACHE_EVAL_THROTTLE_MS = 40;
  const CACHE_SYNC_INTERVAL_MS = 50;
  const VIDEO_WATCHDOG_MS = 1000;
  const MUTATION_DEBOUNCE_MS = 250;
  const RANGE_TOLERANCE_SEC = 0.35;
  const CUE_LEAD_IN_SEC = 0.30;
  const CUE_TAIL_HOLD_SEC = 0.65;
  const MIN_CUE_DURATION_SEC = 2.00;
  const MIN_PREV_PROTECT_SEC = 1.40;
  const MIN_LATE_VISIBLE_SEC = 1.80;
  const CUE_MIN_GAP_SEC = 0.04;
  const DRM_KEEPALIVE_INTERVAL_MS = 20000;

  const SPEAKER_PALETTE = [
    '#FFFFFF',
    '#FDE047',
    '#67E8F9',
    '#FDA4AF',
    '#86EFAC',
    '#C4B5FD'
  ];

  const state = {
    visible: false,
    status: 'idle', // 'listening' | 'ready' | 'connecting' | 'reconnecting' | 'error'
    statusMessage: '',
    backendLabel: '',
    latencyMs: null,
    hasReceivedSubtitle: false,
    finals: [], // [{ id, speakerId, confirmedText, liveText, words, isFinal, updatedAt }]
    live: null, // { id, speakerId, confirmedText, liveText, words, isFinal, updatedAt } | null
    lastRenderedSpeakerId: null,
    announcedFinalIds: new Set(),
    pendingAnnouncements: [],
    settings: {
      fontSize: 22,
      maxLines: 2,
      maxCharsPerLine: 42,
      overlayOpacity: 0.82
    },
    position: null, // { x, y } once user drags
    rafPending: false,
    autoClearTimer: null,
    // Video time sync & cached replay state
    mediaKey: null,
    lastUrl: window.location.href,
    audioLanguage: null,
    audioLanguageLabel: '',
    audioLanguageSource: '',
    audioLanguageTrackId: '',
    cacheOnly: false,
    drmMode: false,
    lookaheadViewer: false,
    msePreload: false,
    lookaheadBuffering: false,
    lookaheadLeadTime: null,
    lookaheadDelaySec: 10,
    lookaheadTargetTime: null,
    lookaheadInitialSeekDone: false,
    usingCache: false,
    cachedCues: [],
    cachedCueTimings: [],
    visibleCueSince: new Map(), // cueKey -> first media time when cue became visible
    coveredRanges: [],
    replayableRanges: [],
    cachedDisplaySegments: [],
    cachedRenderKey: ''
  };

  let hostEl = null;
  let shadowRoot = null;
  let containerEl = null;
  let linesEl = null;
  let liveRegionEl = null;
  let statusBadgeEl = null;
  let latencyEl = null;

  let boundVideo = null;
  let videoEventHandlers = null;
  let domObserver = null;
  let mutationTimer = null;
  let watchdogTimer = null;
  let cacheSyncTimer = null;
  let drmKeepalivePort = null;
  let drmKeepaliveTimer = null;
  let lastMediaSyncAt = 0;
  let lastViewerSyncAt = 0;
  let lastCacheEvalAt = 0;
  let suppressSeekUntil = 0;
  let suppressSeekTarget = null;
  let lastSentViewerTime = null;
  let mseDecodeCtx = null;
  let mseProbeSeq = 0;
  const mseProbePending = new Map();
  const mseProcessedKeys = new Set();
  let audioLangProbeSeq = 0;
  const audioLangProbePending = new Map();

  function hasDrmOnPage() {
    const videos = collectVideos(document);
    for (let i = 0; i < videos.length; i += 1) {
      if (videos[i] && videos[i].mediaKeys != null) {
        return true;
      }
    }
    return false;
  }

  function startDrmKeepalive() {
    if (drmKeepalivePort) return;
    if (!state.visible || !(state.drmMode || hasDrmOnPage())) return;
    try {
      const port = chrome.runtime.connect({ name: 'rtsubs-drm-keepalive' });
      drmKeepalivePort = port;
      port.onDisconnect.addListener(() => {
        if (drmKeepalivePort === port) {
          drmKeepalivePort = null;
        }
        if (drmKeepaliveTimer) {
          clearInterval(drmKeepaliveTimer);
          drmKeepaliveTimer = null;
        }
      });
      if (drmKeepaliveTimer) {
        clearInterval(drmKeepaliveTimer);
      }
      drmKeepaliveTimer = setInterval(() => {
        if (!drmKeepalivePort) return;
        try {
          drmKeepalivePort.postMessage({ type: 'PING' });
        } catch {
          stopDrmKeepalive();
        }
      }, DRM_KEEPALIVE_INTERVAL_MS);
    } catch {
      drmKeepalivePort = null;
      if (drmKeepaliveTimer) {
        clearInterval(drmKeepaliveTimer);
        drmKeepaliveTimer = null;
      }
    }
  }

  function stopDrmKeepalive() {
    if (drmKeepaliveTimer) {
      clearInterval(drmKeepaliveTimer);
      drmKeepaliveTimer = null;
    }
    if (drmKeepalivePort) {
      const port = drmKeepalivePort;
      drmKeepalivePort = null;
      try {
        port.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
  }

  function probeMseStatus(timeoutMs = 250) {
    return new Promise((resolve) => {
      mseProbeSeq += 1;
      const requestId = mseProbeSeq;
      const timer = setTimeout(() => {
        mseProbePending.delete(requestId);
        resolve({
          hookInstalled: false,
          available: false,
          encrypted: hasDrmOnPage(),
          bufferedCount: 0,
          mimeType: ''
        });
      }, timeoutMs);

      mseProbePending.set(requestId, (status) => {
        clearTimeout(timer);
        resolve(status);
      });

      try {
        window.postMessage(
          { source: 'rtsubs-ext', type: 'MSE_PROBE', requestId },
          '*'
        );
      } catch {
        clearTimeout(timer);
        mseProbePending.delete(requestId);
        resolve({
          hookInstalled: false,
          available: false,
          encrypted: hasDrmOnPage(),
          bufferedCount: 0,
          mimeType: ''
        });
      }
    });
  }

  function probeAudioLanguage(timeoutMs = 200) {
    return new Promise((resolve) => {
      audioLangProbeSeq += 1;
      const requestId = audioLangProbeSeq;
      const timer = setTimeout(() => {
        audioLangProbePending.delete(requestId);
        resolve({
          language: null,
          label: '',
          sourceName: '',
          trackId: ''
        });
      }, timeoutMs);

      audioLangProbePending.set(requestId, (status) => {
        clearTimeout(timer);
        resolve(status);
      });

      try {
        window.postMessage(
          { source: 'rtsubs-ext', type: 'AUDIO_LANG_PROBE', requestId },
          '*'
        );
      } catch {
        clearTimeout(timer);
        audioLangProbePending.delete(requestId);
        resolve({
          language: null,
          label: '',
          sourceName: '',
          trackId: ''
        });
      }
    });
  }

  function resetAudioLanguageState() {
    state.audioLanguage = null;
    state.audioLanguageLabel = '';
    state.audioLanguageSource = '';
    state.audioLanguageTrackId = '';
  }

  function refreshAudioLanguageAndSync() {
    probeAudioLanguage(200).then((res) => {
      if (!res || !res.language) return;
      const changed =
        res.language !== state.audioLanguage ||
        (res.trackId || '') !== state.audioLanguageTrackId;
      state.audioLanguage = res.language;
      state.audioLanguageLabel = res.label || '';
      state.audioLanguageSource = res.sourceName || '';
      state.audioLanguageTrackId = res.trackId || '';
      if (changed && state.visible && boundVideo && boundVideo.isConnected) {
        if (state.lookaheadViewer) {
          sendViewerSync(boundVideo, { force: true, seeked: false });
        } else {
          sendMediaSync(boundVideo, true);
        }
      }
    });
  }

  function startMseStream(fromTime = 0, { clearProcessed = false } = {}) {
    if (clearProcessed) {
      mseProcessedKeys.clear();
    }
    const safeFrom = Number.isFinite(Number(fromTime)) ? Math.max(0, Number(fromTime)) : 0;
    try {
      window.postMessage(
        { source: 'rtsubs-ext', type: 'MSE_START', fromTime: safeFrom },
        '*'
      );
    } catch {
      // Ignore postMessage failures
    }
  }

  async function stopMseStream() {
    mseProcessedKeys.clear();
    try {
      window.postMessage({ source: 'rtsubs-ext', type: 'MSE_STOP' }, '*');
    } catch {
      // Ignore postMessage failures
    }
    if (mseDecodeCtx) {
      const ctxToClose = mseDecodeCtx;
      mseDecodeCtx = null;
      try {
        await ctxToClose.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  function bytesToBase64(uint8) {
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < uint8.length; i += CHUNK) {
      parts.push(String.fromCharCode.apply(null, uint8.subarray(i, i + CHUNK)));
    }
    return btoa(parts.join(''));
  }

  function downsampleAudioBufferToPcm16(audioBuffer, targetRate = 16000) {
    const srcRate = audioBuffer.sampleRate;
    const srcLen = audioBuffer.length;
    const numChannels = audioBuffer.numberOfChannels;
    if (!srcLen || !numChannels || !Number.isFinite(srcRate) || srcRate <= 0) {
      return new Uint8Array(0);
    }

    const mono = new Float32Array(srcLen);
    const invCh = 1 / numChannels;
    for (let ch = 0; ch < numChannels; ch += 1) {
      const data = audioBuffer.getChannelData(ch);
      for (let i = 0; i < srcLen; i += 1) {
        mono[i] += data[i] * invCh;
      }
    }

    const ratio = srcRate / targetRate;
    const outLen = Math.max(1, Math.floor(srcLen / ratio));
    const pcm16 = new Int16Array(outLen);

    if (ratio >= 1) {
      for (let i = 0; i < outLen; i += 1) {
        const start = Math.floor(i * ratio);
        const end = Math.min(srcLen, Math.max(start + 1, Math.floor((i + 1) * ratio)));
        let sum = 0;
        for (let j = start; j < end; j += 1) {
          sum += mono[j];
        }
        const s = Math.max(-1, Math.min(1, sum / (end - start)));
        pcm16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
      }
    } else {
      for (let i = 0; i < outLen; i += 1) {
        const pos = i * ratio;
        const idx = Math.min(srcLen - 1, Math.floor(pos));
        const nextIdx = Math.min(srcLen - 1, idx + 1);
        const frac = pos - idx;
        const val = mono[idx] + (mono[nextIdx] - mono[idx]) * frac;
        const s = Math.max(-1, Math.min(1, val));
        pcm16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
      }
    }

    return new Uint8Array(pcm16.buffer);
  }

  async function decodeAndForwardMseSegment(msg) {
    if (!state.msePreload || !state.visible) return;
    const rawBuffer = msg.initAndMediaBuffer;
    const startSec = Number(msg.startSec);
    if (!(rawBuffer instanceof ArrayBuffer) || rawBuffer.byteLength < 16 || !Number.isFinite(startSec)) {
      return;
    }

    const dedupKey = `${Math.round(startSec * 4)}`;
    if (mseProcessedKeys.has(dedupKey)) return;

    try {
      if (!mseDecodeCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        mseDecodeCtx = new AudioCtx();
      }

      const decoded = await mseDecodeCtx.decodeAudioData(rawBuffer.slice(0));
      if (!state.msePreload || !state.visible) return;

      const durationSec = Number.isFinite(decoded.duration) ? decoded.duration : 0;
      if (durationSec < 0.05) return;

      mseProcessedKeys.add(dedupKey);
      if (mseProcessedKeys.size > 400) {
        const oldest = mseProcessedKeys.values().next().value;
        mseProcessedKeys.delete(oldest);
      }

      // Skip segments whose audio span is already fully transcribed in IndexedDB
      if (
        state.coveredRanges.length > 0 &&
        durationSec > 1.0 &&
        isTimeInRanges(startSec + 0.4, state.coveredRanges, 0) &&
        isTimeInRanges(startSec + durationSec - 0.4, state.coveredRanges, 0)
      ) {
        return;
      }

      const pcmBytes = downsampleAudioBufferToPcm16(decoded, 16000);
      if (pcmBytes.byteLength < 640) return;

      await sendRuntimeMessage({
        type: 'MSE_DECODED_SEGMENT',
        startSec: Math.max(0, startSec),
        durationSec,
        pcmBase64: bytesToBase64(pcmBytes)
      });
    } catch {
      // Ignore corrupt or unsupported partial segments
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;
    const msg = event.data;

    if (msg.source === 'rtsubs-audio-lang') {
      if (msg.type === 'AUDIO_LANG_STATUS') {
        const resolver = audioLangProbePending.get(msg.requestId);
        if (resolver) {
          audioLangProbePending.delete(msg.requestId);
          resolver({
            language: msg.language || null,
            label: typeof msg.label === 'string' ? msg.label : '',
            sourceName: typeof msg.sourceName === 'string' ? msg.sourceName : '',
            trackId: typeof msg.trackId === 'string' ? msg.trackId : ''
          });
        }
        return;
      }

      if (msg.type === 'AUDIO_LANG_CHANGED') {
        const nextLang = msg.language || null;
        const nextTrackId = typeof msg.trackId === 'string' ? msg.trackId : '';
        if (nextLang !== state.audioLanguage || nextTrackId !== state.audioLanguageTrackId) {
          state.audioLanguage = nextLang;
          state.audioLanguageLabel = typeof msg.label === 'string' ? msg.label : '';
          state.audioLanguageSource = typeof msg.sourceName === 'string' ? msg.sourceName : '';
          state.audioLanguageTrackId = nextTrackId;
          if (state.visible && boundVideo && boundVideo.isConnected) {
            if (state.lookaheadViewer) {
              sendViewerSync(boundVideo, { force: true, seeked: false });
            } else {
              sendMediaSync(boundVideo, true);
            }
          }
        }
        return;
      }
      return;
    }

    if (msg.source !== 'rtsubs-mse') return;

    if (msg.type === 'MSE_STATUS') {
      const resolver = mseProbePending.get(msg.requestId);
      if (resolver) {
        mseProbePending.delete(msg.requestId);
        resolver({
          hookInstalled: Boolean(msg.hookInstalled),
          available: Boolean(msg.available) && !msg.encrypted && !hasDrmOnPage(),
          encrypted: Boolean(msg.encrypted) || hasDrmOnPage(),
          bufferedCount: Number.isFinite(Number(msg.bufferedCount)) ? Number(msg.bufferedCount) : 0,
          mimeType: typeof msg.mimeType === 'string' ? msg.mimeType : ''
        });
      }
      return;
    }

    if (msg.type === 'MSE_SEGMENT') {
      if (state.msePreload && state.visible) {
        decodeAndForwardMseSegment(msg);
      }
    }
  });

  async function sendRuntimeMessage(message) {
    try {
      await chrome.runtime.sendMessage(message);
    } catch {
      // Ignore when service worker is unavailable or restarting
    }
  }

  async function safePlayVideo(video) {
    if (!video || !video.isConnected) return;
    try {
      await video.play();
    } catch {
      // Ignore autoplay restrictions or interrupted play calls
    }
  }

  function cloneRanges(ranges) {
    if (!Array.isArray(ranges)) return [];
    const out = [];
    for (const r of ranges) {
      if (Array.isArray(r) && r.length >= 2 && Number.isFinite(r[0]) && Number.isFinite(r[1])) {
        out.push([r[0], r[1]]);
      }
    }
    return out;
  }

  function isTimeInRanges(t, ranges, tolerance = RANGE_TOLERANCE_SEC) {
    if (!Number.isFinite(t) || !Array.isArray(ranges) || ranges.length === 0) return false;
    for (let i = 0; i < ranges.length; i += 1) {
      const start = ranges[i][0];
      const end = ranges[i][1];
      if (t >= start - tolerance && t <= end + tolerance) {
        return true;
      }
    }
    return false;
  }

  function collectVideos(root, results = [], depth = 0) {
    if (!root || depth > 8) return results;

    if (typeof root.querySelectorAll === 'function') {
      const directVideos = root.querySelectorAll('video');
      for (let i = 0; i < directVideos.length; i += 1) {
        const v = directVideos[i];
        if (v && v.isConnected) results.push(v);
      }

      // Pierce open Shadow DOM trees (e.g. Disney+ Web Component players)
      const elements = root.querySelectorAll('*');
      for (let i = 0; i < elements.length; i += 1) {
        const el = elements[i];
        if (!el || el.id === HOST_ID) continue;
        if (el.shadowRoot) {
          collectVideos(el.shadowRoot, results, depth + 1);
        }
        if (el.tagName === 'IFRAME') {
          try {
            if (el.contentDocument) {
              collectVideos(el.contentDocument, results, depth + 1);
            }
          } catch {
            // Ignore cross-origin iframes
          }
        }
      }
    }

    return results;
  }

  function querySelectorDeep(root, selector, depth = 0) {
    if (!root || depth > 6) return null;
    if (typeof root.querySelector === 'function') {
      const found = root.querySelector(selector);
      if (found) return found;
      const elements = root.querySelectorAll('*');
      for (let i = 0; i < elements.length; i += 1) {
        const el = elements[i];
        if (!el || el.id === HOST_ID || !el.shadowRoot) continue;
        const nested = querySelectorDeep(el.shadowRoot, selector, depth + 1);
        if (nested) return nested;
      }
    }
    return null;
  }

  function slugifyPart(raw) {
    if (typeof raw !== 'string') return '';
    return raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64);
  }

  function findActiveVideo() {
    const videos = collectVideos(document);
    if (videos.length === 0) return null;

    let bestPlaying = null;
    let bestPlayingArea = -1;
    let bestVisible = null;
    let bestVisibleArea = 0;

    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      const isPlaying = !v.paused && v.readyState >= 2;

      if (isPlaying) {
        if (!bestPlaying || area > bestPlayingArea) {
          bestPlaying = v;
          bestPlayingArea = area;
        }
      }

      if (rect.width > 0 && rect.height > 0 && area > bestVisibleArea) {
        bestVisible = v;
        bestVisibleArea = area;
      }
    }

    return bestPlaying || bestVisible;
  }

  function deriveMediaKey(urlString = window.location.href, hasVideo = Boolean(boundVideo || findActiveVideo())) {
    if (!hasVideo) return null;
    let url;
    try {
      url = new URL(urlString);
    } catch {
      return null;
    }

    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = url.pathname || '/';

    if (host === 'netflix.com' || host.endsWith('.netflix.com')) {
      const match = pathname.match(/\/watch\/(\d+)/);
      if (match) return `netflix:${match[1]}`;
    }

    if (host === 'disneyplus.com' || host.endsWith('.disneyplus.com')) {
      const match = pathname.match(/\/(?:play|video)\/([^/?#]+)/i);
      if (match) return `disneyplus:${match[1]}`;
    }

    const isPrimeHost =
      host === 'primevideo.com' ||
      host.endsWith('.primevideo.com') ||
      ((host === 'amazon.com' || /^amazon\.[a-z.]+$/.test(host)) &&
        (/\/(?:gp\/video|detail|watch)\b/i.test(pathname) || url.searchParams.has('gti')));

    if (isPrimeHost) {
      const gti = url.searchParams.get('gti');
      if (gti) return `primevideo:${gti}`;

      const idMatch = pathname.match(/\/(?:gp\/video\/detail|detail|watch|dp)\/([^/?#]+)/i);
      const baseId = idMatch ? idMatch[1] : slugifyPart(pathname) || 'video';
      const epEl = querySelectorDeep(document, '.atvwebplayersdk-subtitle-text');
      const epSlug = slugifyPart(epEl?.textContent || '');
      if (epSlug) return `primevideo:${baseId}:${epSlug}`;
      return `primevideo:${baseId}`;
    }

    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      if (pathname === '/watch' || pathname.startsWith('/watch/')) {
        const videoId = url.searchParams.get('v');
        if (videoId) return `youtube:${videoId}`;
      }
      const shortsMatch = pathname.match(/^\/shorts\/([^/?#]+)/);
      if (shortsMatch) return `youtube:${shortsMatch[1]}`;
    }

    if (host === 'youtu.be') {
      const idMatch = pathname.match(/^\/([^/?#]+)/);
      if (idMatch) return `youtube:${idMatch[1]}`;
    }

    return `web:${url.hostname}${pathname}`;
  }

  function computeCachedCueTimings(cues) {
    if (!Array.isArray(cues) || cues.length === 0) return [];

    const items = [];
    for (let i = 0; i < cues.length; i += 1) {
      const cue = cues[i];
      if (!cue || !Number.isFinite(cue.startSec) || !Number.isFinite(cue.endSec)) continue;
      if (!cleanText(cue.text || '')) continue;
      const speechStart = Math.max(0, cue.startSec);
      const speechEnd = Math.max(speechStart, cue.endSec);
      const isImportedSrt = typeof cue.id === 'string' && cue.id.startsWith('srt-');
      items.push({
        cue,
        cueKey: `${speechStart.toFixed(2)}:${speechEnd.toFixed(2)}:${cue.text}`,
        speechStart,
        speechEnd,
        isImportedSrt,
        displayStart: speechStart,
        displayEnd: speechEnd
      });
    }

    // Pass 1: pull start slightly early (anticipation) on ASR-transcribed cues
    // without stomping on the previous cue's natural speech or protected reading window.
    for (let i = 0; i < items.length; i += 1) {
      const cur = items[i];
      const leadIn = cur.isImportedSrt ? 0 : CUE_LEAD_IN_SEC;
      let start = Math.max(0, cur.speechStart - leadIn);

      if (i > 0) {
        const prev = items[i - 1];
        const floorFromPrevSpeech = Math.min(cur.speechStart, prev.speechEnd);
        const prevProtectEnd = prev.speechStart + MIN_PREV_PROTECT_SEC + CUE_MIN_GAP_SEC;
        const floorFromPrevMin = Math.min(cur.speechStart, prevProtectEnd);
        start = Math.max(start, floorFromPrevSpeech, floorFromPrevMin);
      }

      cur.displayStart = start;
    }

    // Pass 2: enforce minimum readable duration (measured from speechStart so lead-in
    // doesn't steal post-speech reading time) + comfortable tail hold into silence,
    // clamped cleanly before the next cue's displayStart.
    for (let i = 0; i < items.length; i += 1) {
      const cur = items[i];
      const tailHold = cur.isImportedSrt ? 0 : CUE_TAIL_HOLD_SEC;
      const desiredEnd = Math.max(
        cur.speechEnd + tailHold,
        cur.speechStart + MIN_CUE_DURATION_SEC,
        cur.displayStart + MIN_CUE_DURATION_SEC
      );
      let end = desiredEnd;

      if (i + 1 < items.length) {
        const nextStart = items[i + 1].displayStart;
        if (end > nextStart - CUE_MIN_GAP_SEC) {
          end = Math.max(
            Math.min(desiredEnd, nextStart - CUE_MIN_GAP_SEC),
            Math.min(nextStart, Math.max(cur.speechEnd, cur.displayStart + 0.5))
          );
        }
      }

      cur.displayEnd = Math.max(cur.displayStart + 0.1, end);
    }

    return items;
  }

  function setCachedCues(cues) {
    state.cachedCues = Array.isArray(cues) ? cues : [];
    state.cachedCueTimings = computeCachedCueTimings(state.cachedCues);
  }

  function findActiveCachedCues(t) {
    if (!Number.isFinite(t) || state.cachedCueTimings.length === 0) return [];
    const active = [];

    for (let i = 0; i < state.cachedCueTimings.length; i += 1) {
      const entry = state.cachedCueTimings[i];
      if (entry.displayStart > t) break;

      let effectiveEnd = entry.displayEnd;
      const firstSeenAt = state.visibleCueSince.get(entry.cueKey);
      if (firstSeenAt !== undefined && firstSeenAt <= t) {
        // If a cue first appeared on screen late (e.g. MSE segment finished transcribing
        // near the playhead), hold it on screen for at least MIN_LATE_VISIBLE_SEC unless
        // the next cue starts sooner.
        let lateHoldEnd = firstSeenAt + MIN_LATE_VISIBLE_SEC;
        if (i + 1 < state.cachedCueTimings.length) {
          const nextStart = state.cachedCueTimings[i + 1].displayStart;
          lateHoldEnd = Math.min(lateHoldEnd, Math.max(entry.displayEnd, nextStart - CUE_MIN_GAP_SEC));
        }
        if (lateHoldEnd > effectiveEnd) {
          effectiveEnd = lateHoldEnd;
        }
      }

      if (effectiveEnd >= t) {
        if (firstSeenAt === undefined || t < firstSeenAt - 0.5) {
          state.visibleCueSince.set(entry.cueKey, t);
          if (state.visibleCueSince.size > 60) {
            const oldestKey = state.visibleCueSince.keys().next().value;
            state.visibleCueSince.delete(oldestKey);
          }
        }
        active.push(entry.cue);
      }
    }

    if (active.length > 0) {
      return active.slice(-2);
    }
    return [];
  }

  function sendMediaSync(video, force = false) {
    if (!video || !video.isConnected || state.lookaheadViewer) return;
    const now = performance.now();
    if (!force && now - lastMediaSyncAt < MEDIA_SYNC_THROTTLE_MS) return;
    lastMediaSyncAt = now;

    const mediaKey = deriveMediaKey(window.location.href, true);
    state.mediaKey = mediaKey;
    const duration = Number.isFinite(video.duration) ? video.duration : null;

    sendRuntimeMessage({
      type: 'MEDIA_SYNC',
      mediaKey,
      currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
      paused: Boolean(video.paused),
      playbackRate: Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1,
      duration,
      hasDrm: hasDrmOnPage(),
      audioLanguage: state.audioLanguage || null,
      audioLanguageLabel: state.audioLanguageLabel || ''
    });
  }

  function sendViewerSync(video, { force = false, seeked = false } = {}) {
    if (!video || !video.isConnected || !state.lookaheadViewer) return;
    const now = performance.now();
    const currentTime = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;

    let effectiveSeeked = Boolean(seeked);
    const isSuppressed =
      suppressSeekUntil > now &&
      suppressSeekTarget !== null &&
      Math.abs(currentTime - suppressSeekTarget) <= 2.5;
    if (!effectiveSeeked && !isSuppressed && lastSentViewerTime !== null) {
      if (Math.abs(currentTime - lastSentViewerTime) > 3.5) {
        effectiveSeeked = true;
      }
    }

    if (!force && !effectiveSeeked && now - lastViewerSyncAt < VIEWER_SYNC_THROTTLE_MS) return;
    lastViewerSyncAt = now;
    lastSentViewerTime = currentTime;

    const mediaKey = deriveMediaKey(window.location.href, true);
    state.mediaKey = mediaKey;
    const duration = Number.isFinite(video.duration) ? video.duration : null;

    sendRuntimeMessage({
      type: 'VIEWER_SYNC',
      mediaKey,
      currentTime,
      paused: Boolean(video.paused),
      playbackRate: Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1,
      duration,
      seeked: effectiveSeeked,
      hasDrm: hasDrmOnPage(),
      audioLanguage: state.audioLanguage || null,
      audioLanguageLabel: state.audioLanguageLabel || ''
    });
  }

  function applyLookaheadPlaybackControl(video, readyToPlay = false) {
    if (!state.lookaheadViewer || !video || !video.isConnected) return;

    if (
      state.lookaheadTargetTime !== null &&
      !state.lookaheadInitialSeekDone &&
      video.readyState >= 1
    ) {
      const target = Math.max(0, state.lookaheadTargetTime);
      state.lookaheadInitialSeekDone = true;
      if (Math.abs((video.currentTime || 0) - target) > 1.0) {
        suppressSeekUntil = performance.now() + 2000;
        suppressSeekTarget = target;
        lastSentViewerTime = target;
        try {
          video.currentTime = target;
        } catch {
          suppressSeekUntil = 0;
          suppressSeekTarget = null;
        }
      }
    }

    if (state.lookaheadBuffering) {
      if (!video.paused) {
        video.pause();
      }
    } else if (readyToPlay && video.paused) {
      safePlayVideo(video);
    }
  }

  function setUsingCache(nextUsingCache, video) {
    const normalized = Boolean(nextUsingCache);
    if (state.usingCache === normalized) return;

    state.usingCache = normalized;
    if (normalized) {
      state.finals = [];
      state.live = null;
      state.lastRenderedSpeakerId = null;
      clearAutoClearTimer();
      sendRuntimeMessage({ type: 'CACHE_PLAYBACK_STATE', usingCache: true });
    } else {
      state.cachedDisplaySegments = [];
      state.cachedRenderKey = '';
      state.lastRenderedSpeakerId = null;
      sendRuntimeMessage({ type: 'CACHE_PLAYBACK_STATE', usingCache: false });
      if (video && video.isConnected) {
        sendMediaSync(video, true);
      }
    }
    scheduleRender();
  }

  function evaluateCachePlayback(video, force = false) {
    if (state.cacheOnly || state.lookaheadViewer || state.msePreload) {
      if (!video || !video.isConnected) {
        if (state.cachedDisplaySegments.length > 0 || state.cachedRenderKey) {
          state.cachedDisplaySegments = [];
          state.cachedRenderKey = '';
          scheduleRender();
        }
        return;
      }

      const now = performance.now();
      if (!force && now - lastCacheEvalAt < CACHE_EVAL_THROTTLE_MS) return;
      lastCacheEvalAt = now;

      state.usingCache = true;
      const t = video.currentTime;
      const matchedCues = Number.isFinite(t) ? findActiveCachedCues(t) : [];
      const renderKey = matchedCues
        .map((c) => `${c.startSec.toFixed(2)}:${c.endSec.toFixed(2)}:${c.speakerId ?? 0}:${c.text}`)
        .join('|');

      if (renderKey !== state.cachedRenderKey) {
        state.cachedRenderKey = renderKey;
        state.cachedDisplaySegments = matchedCues.map((c) => normalizeSegment({ ...c, isFinal: true }));
        if (state.cachedDisplaySegments.length > 0) {
          state.hasReceivedSubtitle = true;
        }
        scheduleRender();
      }
      return;
    }

    if (!video || !video.isConnected) {
      if (state.usingCache) {
        setUsingCache(false, null);
      }
      return;
    }

    const now = performance.now();
    if (!force && now - lastCacheEvalAt < CACHE_EVAL_THROTTLE_MS) return;
    lastCacheEvalAt = now;

    const t = video.currentTime;
    const shouldUseCache =
      state.cachedCues.length > 0 &&
      Number.isFinite(t) &&
      isTimeInRanges(t, state.replayableRanges, RANGE_TOLERANCE_SEC);

    if (!shouldUseCache) {
      if (state.usingCache) {
        setUsingCache(false, video);
      }
      return;
    }

    const wasUsingCache = state.usingCache;
    if (!wasUsingCache) {
      setUsingCache(true, video);
    }

    const matchedCues = findActiveCachedCues(t);
    const renderKey = matchedCues
      .map((c) => `${c.startSec.toFixed(2)}:${c.endSec.toFixed(2)}:${c.speakerId ?? 0}:${c.text}`)
      .join('|');

    if (renderKey !== state.cachedRenderKey || !wasUsingCache) {
      state.cachedRenderKey = renderKey;
      state.cachedDisplaySegments = matchedCues.map((c) => normalizeSegment({ ...c, isFinal: true }));
      if (state.cachedDisplaySegments.length > 0) {
        state.hasReceivedSubtitle = true;
      }
      scheduleRender();
    }
  }

  function resetMediaCacheState() {
    state.cachedCues = [];
    state.cachedCueTimings = [];
    state.visibleCueSince.clear();
    state.coveredRanges = [];
    state.replayableRanges = [];
    state.cachedDisplaySegments = [];
    state.cachedRenderKey = '';
    if (state.usingCache && !state.cacheOnly && !state.lookaheadViewer && !state.msePreload) {
      state.usingCache = false;
      sendRuntimeMessage({ type: 'CACHE_PLAYBACK_STATE', usingCache: false });
    }
  }

  function detachVideo() {
    if (boundVideo && videoEventHandlers) {
      boundVideo.removeEventListener('play', videoEventHandlers.onPlay);
      boundVideo.removeEventListener('pause', videoEventHandlers.onPause);
      boundVideo.removeEventListener('seeked', videoEventHandlers.onSeeked);
      boundVideo.removeEventListener('ratechange', videoEventHandlers.onRateChange);
      boundVideo.removeEventListener('timeupdate', videoEventHandlers.onTimeUpdate);
      boundVideo.removeEventListener('loadedmetadata', videoEventHandlers.onLoadedMetadata);
      boundVideo.removeEventListener('canplay', videoEventHandlers.onCanPlay);
    }
    boundVideo = null;
    videoEventHandlers = null;
  }

  function attachVideo(video) {
    if (boundVideo === video) return;
    detachVideo();
    if (!video) return;

    boundVideo = video;
    const handlers = {
      onPlay: () => {
        if (!state.visible || boundVideo !== video) return;
        if (state.lookaheadViewer) {
          if (state.lookaheadBuffering && !video.paused) {
            video.pause();
          }
          sendViewerSync(video, { force: true, seeked: false });
          evaluateCachePlayback(video, true);
          return;
        }
        sendMediaSync(video, true);
        if (state.cacheOnly || state.msePreload || state.usingCache) {
          evaluateCachePlayback(video, true);
        } else if (state.finals.length > 0 || state.live !== null) {
          resetAutoClearTimer();
        }
      },
      onPause: () => {
        if (!state.visible || boundVideo !== video) return;
        if (state.lookaheadViewer) {
          sendViewerSync(video, { force: true, seeked: false });
          clearAutoClearTimer();
          return;
        }
        sendMediaSync(video, true);
        clearAutoClearTimer();
      },
      onRateChange: () => {
        if (!state.visible || boundVideo !== video) return;
        if (state.lookaheadViewer) {
          sendViewerSync(video, { force: true, seeked: false });
          return;
        }
        sendMediaSync(video, true);
      },
      onSeeked: () => {
        if (!state.visible || boundVideo !== video) return;
        state.visibleCueSince.clear();
        if (state.lookaheadViewer) {
          state.cachedRenderKey = '';
          const curTime = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
          const isProgrammatic =
            suppressSeekUntil > performance.now() &&
            suppressSeekTarget !== null &&
            Math.abs(curTime - suppressSeekTarget) <= 2.5;
          if (isProgrammatic) {
            suppressSeekUntil = 0;
            suppressSeekTarget = null;
          }
          sendViewerSync(video, { force: true, seeked: !isProgrammatic });
          evaluateCachePlayback(video, true);
          scheduleRender();
          return;
        }
        if (state.msePreload) {
          state.cachedRenderKey = '';
          const seekTime = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
          startMseStream(seekTime, { clearProcessed: true });
          evaluateCachePlayback(video, true);
          scheduleRender();
          return;
        }
        state.finals = [];
        state.live = null;
        state.lastRenderedSpeakerId = null;
        clearAutoClearTimer();
        state.replayableRanges = cloneRanges(state.coveredRanges);

        const mediaKey = deriveMediaKey(window.location.href, true);
        state.mediaKey = mediaKey;
        sendRuntimeMessage({
          type: 'MEDIA_SEEK',
          mediaKey,
          currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0
        });

        evaluateCachePlayback(video, true);
        scheduleRender();
      },
      onTimeUpdate: () => {
        if (!state.visible || boundVideo !== video) return;
        if (state.lookaheadViewer) {
          if (state.lookaheadBuffering && !video.paused) {
            video.pause();
          }
          sendViewerSync(video, { force: false, seeked: false });
          evaluateCachePlayback(video, false);
          return;
        }
        if (!video.paused) {
          sendMediaSync(video, false);
        }
        evaluateCachePlayback(video, false);
      },
      onLoadedMetadata: () => {
        if (!state.visible || boundVideo !== video) return;
        if (state.lookaheadViewer) {
          applyLookaheadPlaybackControl(video, false);
          sendViewerSync(video, { force: true, seeked: false });
          evaluateCachePlayback(video, true);
          return;
        }
        checkVideoAttachment();
      },
      onCanPlay: () => {
        if (!state.visible || boundVideo !== video) return;
        if (state.lookaheadViewer) {
          applyLookaheadPlaybackControl(video, false);
          sendViewerSync(video, { force: true, seeked: false });
          evaluateCachePlayback(video, true);
        }
      }
    };

    videoEventHandlers = handlers;
    video.addEventListener('play', handlers.onPlay);
    video.addEventListener('pause', handlers.onPause);
    video.addEventListener('seeked', handlers.onSeeked);
    video.addEventListener('ratechange', handlers.onRateChange);
    video.addEventListener('timeupdate', handlers.onTimeUpdate);
    video.addEventListener('loadedmetadata', handlers.onLoadedMetadata);
    video.addEventListener('canplay', handlers.onCanPlay);

    if (hasDrmOnPage()) {
      state.drmMode = true;
    }
    if (state.visible && (state.drmMode || hasDrmOnPage())) {
      startDrmKeepalive();
    }

    if (state.lookaheadViewer) {
      applyLookaheadPlaybackControl(video, false);
      sendViewerSync(video, { force: true, seeked: false });
    } else {
      sendMediaSync(video, true);
    }
    refreshAudioLanguageAndSync();
    evaluateCachePlayback(video, true);
  }

  function checkVideoAttachment() {
    if (!state.visible) return;

    const currentUrl = window.location.href;
    const urlChanged = currentUrl !== state.lastUrl;
    state.lastUrl = currentUrl;

    const activeVideo = findActiveVideo();
    if (!activeVideo) {
      if (boundVideo || state.mediaKey) {
        detachVideo();
        resetMediaCacheState();
        resetAudioLanguageState();
        state.mediaKey = null;
        if (!state.lookaheadViewer) {
          sendRuntimeMessage({
            type: 'MEDIA_SYNC',
            mediaKey: null,
            currentTime: null,
            paused: true,
            playbackRate: 1,
            duration: null,
            audioLanguage: null,
            audioLanguageLabel: ''
          });
        }
      }
      return;
    }

    const nextMediaKey = deriveMediaKey(currentUrl, true);
    const mediaKeyChanged = nextMediaKey !== state.mediaKey;

    if (boundVideo !== activeVideo) {
      if (mediaKeyChanged || urlChanged) {
        resetMediaCacheState();
        resetAudioLanguageState();
        state.finals = [];
        state.live = null;
        state.lastRenderedSpeakerId = null;
        clearAutoClearTimer();
      }
      state.mediaKey = nextMediaKey;
      attachVideo(activeVideo);
      return;
    }

    if (urlChanged || mediaKeyChanged) {
      resetMediaCacheState();
      resetAudioLanguageState();
      state.finals = [];
      state.live = null;
      state.lastRenderedSpeakerId = null;
      clearAutoClearTimer();
      state.mediaKey = nextMediaKey;
      if (state.lookaheadViewer) {
        sendViewerSync(activeVideo, { force: true, seeked: false });
      } else {
        sendMediaSync(activeVideo, true);
        if (state.msePreload) {
          startMseStream(
            Number.isFinite(activeVideo.currentTime) ? Math.max(0, activeVideo.currentTime) : 0,
            { clearProcessed: true }
          );
        }
      }
      refreshAudioLanguageAndSync();
      scheduleRender();
    } else if (state.lookaheadViewer) {
      applyLookaheadPlaybackControl(activeVideo, false);
    }

    if (hasDrmOnPage()) {
      const wasDrm = state.drmMode;
      state.drmMode = true;
      startDrmKeepalive();
      if (!wasDrm) {
        scheduleRender();
      }
    }
  }

  function startVideoMonitoring() {
    if (!domObserver && typeof MutationObserver === 'function' && document.documentElement) {
      domObserver = new MutationObserver(() => {
        if (!state.visible || mutationTimer) return;
        mutationTimer = setTimeout(() => {
          mutationTimer = null;
          checkVideoAttachment();
        }, MUTATION_DEBOUNCE_MS);
      });
      domObserver.observe(document.documentElement, { childList: true, subtree: true });
    }

    if (!watchdogTimer) {
      watchdogTimer = setInterval(() => {
        checkVideoAttachment();
      }, VIDEO_WATCHDOG_MS);
    }

    if (!cacheSyncTimer) {
      cacheSyncTimer = setInterval(() => {
        if (!state.visible || !boundVideo || !boundVideo.isConnected || boundVideo.paused) return;
        if (state.cacheOnly || state.lookaheadViewer || state.msePreload || state.cachedCueTimings.length > 0) {
          evaluateCachePlayback(boundVideo, false);
        }
      }, CACHE_SYNC_INTERVAL_MS);
    }

    checkVideoAttachment();
  }

  function stopVideoMonitoring() {
    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
    if (mutationTimer) {
      clearTimeout(mutationTimer);
      mutationTimer = null;
    }
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    if (cacheSyncTimer) {
      clearInterval(cacheSyncTimer);
      cacheSyncTimer = null;
    }
    stopDrmKeepalive();
    detachVideo();
    resetMediaCacheState();
    resetAudioLanguageState();
    state.mediaKey = null;
  }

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

  function normalizeSettings(incoming) {
    if (!incoming || typeof incoming !== 'object') return;
    if (incoming.fontSize !== undefined) {
      state.settings.fontSize = clampFontSize(incoming.fontSize);
    }
    if (incoming.maxLines !== undefined) {
      state.settings.maxLines = clampMaxLines(incoming.maxLines);
    }
    if (incoming.maxCharsPerLine !== undefined) {
      state.settings.maxCharsPerLine = clampMaxCharsPerLine(incoming.maxCharsPerLine);
    }
    if (incoming.overlayOpacity !== undefined) {
      state.settings.overlayOpacity = clampOpacity(incoming.overlayOpacity);
    }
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

  function normalizeSegment(sub) {
    const isFinal = Boolean(sub.isFinal);
    const hasExplicitSplit = sub.confirmedText != null || sub.liveText != null;
    const rawFallbackText = cleanText(sub.text || '');

    let confirmedText = '';
    let liveText = '';

    if (isFinal) {
      const combined = cleanText(
        rawFallbackText || [sub.confirmedText, sub.liveText].filter(Boolean).join(' ')
      );
      confirmedText = combined;
      liveText = '';
    } else if (hasExplicitSplit) {
      confirmedText = cleanText(sub.confirmedText || '');
      liveText = cleanText(sub.liveText || '');
      if (!confirmedText && !liveText && rawFallbackText) {
        liveText = rawFallbackText;
      }
    } else {
      confirmedText = '';
      liveText = rawFallbackText;
    }

    let defaultSpeaker = normalizeSpeakerId(
      sub.speakerId ?? sub.speaker_id ?? sub.speaker,
      0
    );

    let normalizedWords = null;
    if (Array.isArray(sub.words) && sub.words.length > 0) {
      const confirmedWordCount = tokenizeText(confirmedText).length;
      const parsed = [];
      for (let i = 0; i < sub.words.length; i += 1) {
        const w = sub.words[i];
        if (!w || typeof w !== 'object') continue;
        const wordText = cleanText(String(w.text ?? w.word ?? ''));
        if (!wordText) continue;
        const rawWordSpeaker = w.speakerId ?? w.speaker_id ?? w.speaker;
        const wordSpeaker = normalizeSpeakerId(rawWordSpeaker, defaultSpeaker);
        let isLiveWord;
        if (isFinal) {
          isLiveWord = false;
        } else if (typeof w.isLive === 'boolean') {
          isLiveWord = w.isLive;
        } else if (typeof w.confirmed === 'boolean') {
          isLiveWord = !w.confirmed;
        } else if (typeof w.isConfirmed === 'boolean') {
          isLiveWord = !w.isConfirmed;
        } else if (typeof w.isFinal === 'boolean') {
          isLiveWord = !w.isFinal;
        } else {
          isLiveWord = parsed.length >= confirmedWordCount;
        }
        parsed.push({
          text: wordText,
          speakerId: wordSpeaker,
          isLive: isLiveWord
        });
      }

      if (parsed.length > 0) {
        if (sub.speakerId == null && sub.speaker_id == null && sub.speaker == null) {
          defaultSpeaker = parsed[0].speakerId;
        }
        const hasMultipleSpeakersInWords = parsed.some(
          (w) => w.speakerId !== parsed[0].speakerId
        );
        // Preserve exact confirmedText/liveText punctuation unless word-level speaker switches exist
        if (hasMultipleSpeakersInWords || (!confirmedText && !liveText)) {
          normalizedWords = parsed;
        }
      }
    }

    return {
      id: sub.id ?? `seg-${Date.now()}`,
      speakerId: defaultSpeaker,
      confirmedText,
      liveText,
      words: normalizedWords,
      isFinal,
      updatedAt: Date.now()
    };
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

      // Greedy forward word wrapping: words fill the current line up to budget
      // and stay put as later words append onto the next line. If a sentence
      // ends (. ? !) after >= MIN_SENTENCE_BREAK_CHARS, start the next sentence
      // cleanly on a new line without reshuffling earlier words.
      let end = cursor;
      let lineLen = 0;

      while (end < tokens.length) {
        const nextLen =
          end === cursor ? tokens[end].text.length : lineLen + 1 + tokens[end].text.length;
        if (nextLen > budget && end > cursor) break;
        lineLen = nextLen;
        end += 1;
        if (
          lineLen >= MIN_SENTENCE_BREAK_CHARS &&
          isSentenceEnd(tokens[end - 1].text)
        ) {
          break;
        }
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

  function layoutCaptionLines(runs, maxLines, maxCharsPerLine, reserveDashOnFirstLine) {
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
      (state.lastRenderedSpeakerId != null &&
        visibleLines[0].speakerId !== state.lastRenderedSpeakerId &&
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

  function computeDisplayLines() {
    let segments;

    if (state.cacheOnly || state.lookaheadViewer || state.msePreload || state.usingCache) {
      segments = state.cachedDisplaySegments;
    } else {
      const now = Date.now();
      // Prune stale finalized utterances while keeping the most recent window
      state.finals = state.finals
        .filter((seg) => now - seg.updatedAt <= FINAL_MAX_AGE_MS)
        .slice(-MAX_FINAL_ITEMS);

      segments = [];
      for (const seg of state.finals) {
        if (state.live && seg.id === state.live.id) continue;
        segments.push(seg);
      }
      if (state.live) {
        segments.push(state.live);
      }
    }

    if (segments.length === 0) {
      return { visibleLines: [], showDialogueDashes: false };
    }

    const runs = buildSpeakerRuns(segments);
    if (runs.length === 0) {
      return { visibleLines: [], showDialogueDashes: false };
    }

    const maxLines = clampMaxLines(state.settings.maxLines);
    const maxCharsPerLine = clampMaxCharsPerLine(state.settings.maxCharsPerLine);

    let result = layoutCaptionLines(runs, maxLines, maxCharsPerLine, false);

    // If dialogue dashes push any visible dashed line past maxCharsPerLine, re-wrap with 2-char dash budget
    if (
      result.showDialogueDashes &&
      result.visibleLines.some((l) => l.showDash && l.charCount + 2 > maxCharsPerLine)
    ) {
      result = layoutCaptionLines(runs, maxLines, maxCharsPerLine, true);
    }

    return result;
  }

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
            --rtsubs-font-size: 22px;
            --rtsubs-bg-alpha: 0.82;
            --rtsubs-min-lines: 2;
          }
        }

        @layer components {
          .overlay {
            position: fixed;
            inset-block-end: 7vh;
            inset-inline-start: 50%;
            transform: translateX(-50%);
            inline-size: min(92vw, 960px);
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

          .caption-box {
            inline-size: min(86vw, 680px);
            max-inline-size: 100%;
            box-sizing: border-box;
            padding-block: 10px;
            padding-inline: 18px;
            border-radius: 12px;
            background: rgba(8, 12, 20, var(--rtsubs-bg-alpha));
            box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
            border: 1px solid rgba(255, 255, 255, 0.12);
            color: #ffffff;
            text-align: start;
            line-height: 1.36;
            font-size: var(--rtsubs-font-size);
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
            min-block-size: calc(var(--rtsubs-font-size) * 1.36 * var(--rtsubs-min-lines, 2) + 24px);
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
          <span class="status-text">RTSubs</span>
          <span class="latency"></span>
          <button type="button" class="tool-btn" data-action="smaller" aria-label="Decrease subtitle font size">A-</button>
          <button type="button" class="tool-btn" data-action="larger" aria-label="Increase subtitle font size">A+</button>
          <button type="button" class="tool-btn" data-action="stop" aria-label="Stop live subtitles">&times;</button>
        </div>
        <div class="caption-box" part="captions"></div>
        <div class="sr-only" aria-live="polite" aria-atomic="false"></div>
      </div>
    `;

    const mountTarget = document.fullscreenElement || document.documentElement;
    mountTarget.appendChild(hostEl);

    containerEl = shadowRoot.querySelector('.overlay');
    linesEl = shadowRoot.querySelector('.caption-box');
    liveRegionEl = shadowRoot.querySelector('.sr-only');
    statusBadgeEl = shadowRoot.querySelector('.status-text');
    latencyEl = shadowRoot.querySelector('.latency');

    wireToolbarEvents();
    promoteToTopLayer();
  }

  function promoteToTopLayer() {
    if (!hostEl) return;
    const mountTarget = document.fullscreenElement || document.documentElement;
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
      state.position = { x: rect.left, y: rect.top };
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
      state.position = { x, y };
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
        const next = clampFontSize((state.settings.fontSize || 22) - 2);
        state.settings.fontSize = next;
        chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { fontSize: next } });
        scheduleRender();
      } else if (action === 'larger') {
        const next = clampFontSize((state.settings.fontSize || 22) + 2);
        state.settings.fontSize = next;
        chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { fontSize: next } });
        scheduleRender();
      } else if (action === 'stop') {
        chrome.runtime.sendMessage({ type: 'OVERLAY_CLOSE_REQUESTED' });
      }
    });
  }

  function clearAutoClearTimer() {
    if (state.autoClearTimer) {
      clearTimeout(state.autoClearTimer);
      state.autoClearTimer = null;
    }
  }

  function resetAutoClearTimer() {
    clearAutoClearTimer();
    if (
      state.cacheOnly ||
      state.lookaheadViewer ||
      state.msePreload ||
      state.usingCache ||
      (boundVideo && boundVideo.paused)
    ) {
      return;
    }
    state.autoClearTimer = setTimeout(() => {
      state.autoClearTimer = null;
      if (
        state.cacheOnly ||
        state.lookaheadViewer ||
        state.msePreload ||
        state.usingCache ||
        (boundVideo && boundVideo.paused)
      ) {
        return;
      }
      if (state.finals.length > 0 || state.live !== null) {
        state.finals = [];
        state.live = null;
        state.lastRenderedSpeakerId = null;
        scheduleRender();
      }
    }, AUTO_CLEAR_MS);
  }

  function queueAnnouncement(id, text) {
    const cleaned = cleanText(text);
    if (!cleaned) return;
    const key = String(id);
    if (state.announcedFinalIds.has(key)) return;
    state.announcedFinalIds.add(key);
    if (state.announcedFinalIds.size > MAX_ANNOUNCED_IDS) {
      const oldestKey = state.announcedFinalIds.values().next().value;
      state.announcedFinalIds.delete(oldestKey);
    }
    state.pendingAnnouncements.push(cleaned);
  }

  function flushAnnouncements() {
    if (!liveRegionEl || state.pendingAnnouncements.length === 0) return;
    liveRegionEl.textContent = state.pendingAnnouncements.join(' ');
    state.pendingAnnouncements = [];
  }

  function scheduleRender() {
    if (state.rafPending) return;
    state.rafPending = true;
    requestAnimationFrame(() => {
      state.rafPending = false;
      renderNow();
    });
  }

  function renderNow() {
    if (!state.visible) {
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

    ensureOverlay();
    containerEl.classList.remove('is-hidden');
    containerEl.classList.toggle('is-drm', Boolean(state.drmMode || hasDrmOnPage()));
    hostEl.style.setProperty('--rtsubs-font-size', `${clampFontSize(state.settings.fontSize)}px`);
    hostEl.style.setProperty('--rtsubs-bg-alpha', String(clampOpacity(state.settings.overlayOpacity)));
    hostEl.style.setProperty('--rtsubs-min-lines', String(Math.min(2, clampMaxLines(state.settings.maxLines))));

    const dot = shadowRoot.querySelector('.dot');
    dot.classList.remove('is-warn', 'is-error');
    if (state.status === 'error') {
      dot.classList.add('is-error');
    } else if (
      state.status === 'connecting' ||
      state.status === 'reconnecting' ||
      (state.lookaheadViewer && state.lookaheadBuffering)
    ) {
      dot.classList.add('is-warn');
    }

    const labelParts = ['RTSubs'];
    if (state.msePreload) {
      labelParts.push('Pre-loaded');
    } else if (state.lookaheadViewer) {
      labelParts.push('Studio Lookahead');
    } else if (state.cacheOnly) {
      labelParts.push('Cached');
    } else {
      if (state.backendLabel) labelParts.push(state.backendLabel);
      if (state.usingCache) labelParts.push('Cached');
    }
    statusBadgeEl.textContent = labelParts.join(' · ');
    latencyEl.textContent =
      !state.cacheOnly && !state.lookaheadViewer && !state.msePreload && !state.usingCache && state.latencyMs != null
        ? `${Math.round(state.latencyMs)} ms`
        : '';

    flushAnnouncements();

    const isLookaheadBuffering = state.lookaheadViewer && state.lookaheadBuffering;
    const { visibleLines } = computeDisplayLines();
    const hasSubtitles = visibleLines.length > 0;

    const showMsePreloadingState =
      state.msePreload &&
      !hasSubtitles &&
      state.cachedCues.length === 0;

    const showInitialWaitingState =
      showMsePreloadingState ||
      (!state.cacheOnly &&
        !state.lookaheadViewer &&
        !state.msePreload &&
        !state.usingCache &&
        !hasSubtitles &&
        (!state.hasReceivedSubtitle ||
          state.status === 'connecting' ||
          state.status === 'reconnecting'));

    containerEl.classList.toggle(
      'show-toolbar',
      state.status === 'error' || isLookaheadBuffering || showInitialWaitingState
    );

    linesEl.textContent = '';
    linesEl.classList.toggle(
      'has-captions',
      hasSubtitles && !isLookaheadBuffering && !(state.status === 'error' && state.statusMessage)
    );

    if (state.status === 'error' && state.statusMessage) {
      const span = document.createElement('span');
      span.className = 'line-status is-error';
      span.textContent = state.statusMessage;
      linesEl.appendChild(span);
      return;
    }

    if (isLookaheadBuffering) {
      const delaySec = Math.max(1, Math.round(state.lookaheadDelaySec || 10));
      const viewerTime =
        boundVideo && Number.isFinite(boundVideo.currentTime)
          ? boundVideo.currentTime
          : (Number.isFinite(state.lookaheadTargetTime) ? state.lookaheadTargetTime : 0);
      const rawAhead =
        state.lookaheadLeadTime != null && Number.isFinite(state.lookaheadLeadTime)
          ? Math.max(0, Math.min(delaySec, state.lookaheadLeadTime - viewerTime))
          : 0;
      const shownAhead = Math.min(delaySec, Math.floor(rawAhead));
      const span = document.createElement('span');
      span.className = 'line-status';
      span.textContent = `Buffering studio lookahead (${shownAhead} / ${delaySec} s)...`;
      linesEl.appendChild(span);
      return;
    }

    if (!hasSubtitles) {
      if (showInitialWaitingState) {
        const span = document.createElement('span');
        span.className = 'line-status';
        if (state.status === 'connecting' || state.status === 'reconnecting') {
          span.textContent = 'Connecting to local Cohere ASR server...';
        } else if (state.msePreload) {
          span.textContent = 'Pre-loading audio segments...';
        } else {
          span.textContent = 'Listening to tab audio...';
        }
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
    state.lastRenderedSpeakerId = visibleLines[visibleLines.length - 1].speakerId;
  }

  document.addEventListener('fullscreenchange', () => {
    if (state.visible && hostEl) {
      promoteToTopLayer();
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) return;

    if (message.type === 'PROBE_MEDIA_INFO') {
      (async () => {
        const video = boundVideo || findActiveVideo();
        const hasVideo = Boolean(video);
        const mediaKey = deriveMediaKey(window.location.href, hasVideo);
        const currentTime = video && Number.isFinite(video.currentTime) ? video.currentTime : null;
        const duration = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
        const [mseStatus, audioStatus] = await Promise.all([
          probeMseStatus(250),
          probeAudioLanguage(200)
        ]);
        const hasDrm = hasDrmOnPage() || Boolean(mseStatus.encrypted);
        const audioLanguage = audioStatus.language || (!hasDrm ? mseStatus.audioLanguage : null) || null;
        const audioLanguageLabel = audioStatus.label || (audioLanguage ? String(audioLanguage) : '');
        if (audioLanguage) {
          state.audioLanguage = audioLanguage;
          state.audioLanguageLabel = audioLanguageLabel;
          state.audioLanguageSource = audioStatus.sourceName || '';
          state.audioLanguageTrackId = audioStatus.trackId || '';
        }
        sendResponse({
          ok: true,
          mediaKey,
          currentTime,
          duration,
          hasVideo,
          hasDrm,
          mseHookInstalled: Boolean(mseStatus.hookInstalled),
          mseAvailable: Boolean(mseStatus.available) && !hasDrm,
          mseBufferedCount: mseStatus.bufferedCount || 0,
          audioLanguage,
          audioLanguageLabel
        });
      })();
      return true;
    }

    if (message.type === 'OVERLAY_CONFIG') {
      state.visible = true;
      if (message.drmMode === true || hasDrmOnPage()) {
        state.drmMode = true;
      } else if (message.drmMode === false) {
        state.drmMode = false;
      }
      if (message.settings) {
        normalizeSettings(message.settings);
      }
      if (typeof message.msePreload === 'boolean') {
        state.msePreload = message.msePreload;
      } else if (message.status === 'listening' || message.lookaheadViewer || message.cacheOnly) {
        state.msePreload = false;
      }
      if (typeof message.lookaheadViewer === 'boolean') {
        state.lookaheadViewer = message.lookaheadViewer;
      } else if (message.status === 'listening' || state.msePreload) {
        state.lookaheadViewer = false;
      }
      if (typeof message.cacheOnly === 'boolean') {
        state.cacheOnly = message.cacheOnly;
      } else if (message.status === 'listening' || state.lookaheadViewer || state.msePreload) {
        state.cacheOnly = false;
      }
      if (state.msePreload) {
        state.usingCache = true;
        state.backendLabel = '';
        state.hasReceivedSubtitle = true;
        state.finals = [];
        state.live = null;
        clearAutoClearTimer();
      } else if (state.lookaheadViewer) {
        state.usingCache = true;
        state.backendLabel = '';
        state.hasReceivedSubtitle = true;
        state.finals = [];
        state.live = null;
        clearAutoClearTimer();
        if (Number.isFinite(Number(message.lookaheadDelaySec))) {
          state.lookaheadDelaySec = Math.max(5, Math.min(20, Number(message.lookaheadDelaySec)));
        }
        if (typeof message.buffering === 'boolean') {
          state.lookaheadBuffering = message.buffering;
        }
        if (Number.isFinite(Number(message.initialTime)) && !state.lookaheadInitialSeekDone) {
          state.lookaheadTargetTime = Math.max(0, Number(message.initialTime));
        }
      } else if (state.cacheOnly) {
        state.usingCache = true;
        state.backendLabel = '';
        state.hasReceivedSubtitle = true;
        state.finals = [];
        state.live = null;
        clearAutoClearTimer();
      }
      if (message.status) {
        state.status = message.status;
        if (message.status === 'listening' && !state.cacheOnly && !state.lookaheadViewer && !state.msePreload) {
          state.hasReceivedSubtitle = false;
        }
      }
      startVideoMonitoring();
      if (state.visible && (state.drmMode || hasDrmOnPage())) {
        startDrmKeepalive();
      }
      if (state.msePreload) {
        const currentPos =
          boundVideo && Number.isFinite(boundVideo.currentTime)
            ? Math.max(0, boundVideo.currentTime)
            : 0;
        startMseStream(currentPos, { clearProcessed: Boolean(message.resetMse) });
      } else if (state.lookaheadViewer && boundVideo && boundVideo.isConnected) {
        applyLookaheadPlaybackControl(boundVideo, !state.lookaheadBuffering);
      }
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'LOOKAHEAD_PROGRESS') {
      state.visible = true;
      state.lookaheadViewer = true;
      state.cacheOnly = false;
      state.usingCache = true;
      state.hasReceivedSubtitle = true;
      if (typeof message.buffering === 'boolean') {
        state.lookaheadBuffering = message.buffering;
      }
      if (Number.isFinite(Number(message.leadTime))) {
        state.lookaheadLeadTime = Math.max(0, Number(message.leadTime));
      }
      if (Number.isFinite(Number(message.delaySec))) {
        state.lookaheadDelaySec = Math.max(5, Math.min(20, Number(message.delaySec)));
      }
      if (Number.isFinite(Number(message.seekTo))) {
        state.lookaheadTargetTime = Math.max(0, Number(message.seekTo));
        state.lookaheadInitialSeekDone = false;
      }
      startVideoMonitoring();
      if (boundVideo && boundVideo.isConnected) {
        applyLookaheadPlaybackControl(boundVideo, Boolean(message.readyToPlay));
        evaluateCachePlayback(boundVideo, true);
      }
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'OVERLAY_STATUS') {
      state.visible = true;
      state.status = message.status || state.status;
      state.statusMessage = message.message || '';
      if (!state.lookaheadViewer && !state.msePreload && message.backendInfo?.backend) {
        state.backendLabel = `${message.backendInfo.backend} (${message.backendInfo.engine || 'local'})`;
      }
      startVideoMonitoring();
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'CACHE_LOADED') {
      if (message.drmMode === true || hasDrmOnPage()) {
        state.drmMode = true;
      }
      if (typeof message.cacheOnly === 'boolean') {
        state.cacheOnly = message.cacheOnly;
      }
      if (typeof message.lookaheadViewer === 'boolean') {
        state.lookaheadViewer = message.lookaheadViewer;
      }
      if (typeof message.msePreload === 'boolean') {
        state.msePreload = message.msePreload;
      }
      const isStaticCacheMode = state.cacheOnly || state.lookaheadViewer || state.msePreload;
      if (!isStaticCacheMode && message.mediaKey && state.mediaKey && message.mediaKey !== state.mediaKey) {
        sendResponse({ ok: true });
        return;
      }
      if (message.mediaKey && (!state.mediaKey || isStaticCacheMode)) {
        state.mediaKey = message.mediaKey;
      }
      if (isStaticCacheMode) {
        state.visible = true;
        state.usingCache = true;
        state.backendLabel = '';
        state.hasReceivedSubtitle = true;
        state.finals = [];
        state.live = null;
        clearAutoClearTimer();
        startVideoMonitoring();
      }
      setCachedCues(message.cues);
      state.coveredRanges = cloneRanges(message.coveredRanges);
      state.replayableRanges = cloneRanges(message.coveredRanges);
      state.cachedRenderKey = '';
      if (state.msePreload && message.resetMse) {
        const currentPos =
          boundVideo && Number.isFinite(boundVideo.currentTime)
            ? Math.max(0, boundVideo.currentTime)
            : 0;
        startMseStream(currentPos, { clearProcessed: true });
      }
      if (boundVideo && boundVideo.isConnected) {
        evaluateCachePlayback(boundVideo, true);
      } else if (!isStaticCacheMode && state.usingCache) {
        setUsingCache(false, null);
      }
      if (state.visible && (state.drmMode || hasDrmOnPage())) {
        startDrmKeepalive();
      }
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'CACHE_UPDATED') {
      const wasDrm = state.drmMode;
      if (message.drmMode === true || hasDrmOnPage()) {
        state.drmMode = true;
      }
      setCachedCues(message.cues);
      state.coveredRanges = cloneRanges(message.coveredRanges);
      if (state.visible && (state.drmMode || hasDrmOnPage())) {
        startDrmKeepalive();
      }
      if (
        (message.drmWindowed === true || state.cacheOnly || state.lookaheadViewer || state.msePreload || state.usingCache) &&
        boundVideo &&
        boundVideo.isConnected
      ) {
        evaluateCachePlayback(boundVideo, true);
      }
      if (!wasDrm && state.drmMode) {
        scheduleRender();
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'SUBTITLE_UPDATE' && message.subtitle) {
      if (state.cacheOnly || state.lookaheadViewer || state.msePreload || state.usingCache) {
        sendResponse({ ok: true });
        return;
      }
      const sub = message.subtitle;
      const seg = normalizeSegment(sub);
      const fullText = segmentFullText(seg);

      state.visible = true;
      state.status = 'ready';
      state.statusMessage = '';
      if (sub.latencyMs != null) state.latencyMs = sub.latencyMs;

      if (!fullText) {
        if (!seg.isFinal && state.live && state.live.id === seg.id) {
          state.live = null;
          scheduleRender();
        }
        sendResponse({ ok: true });
        return;
      }

      state.hasReceivedSubtitle = true;

      if (seg.isFinal) {
        const idx = state.finals.findIndex((f) => f.id === seg.id);
        if (idx >= 0) {
          state.finals[idx] = seg;
        } else {
          state.finals.push(seg);
        }
        if (state.finals.length > MAX_FINAL_ITEMS) {
          state.finals.splice(0, state.finals.length - MAX_FINAL_ITEMS);
        }
        if (state.live && state.live.id === seg.id) {
          state.live = null;
        }
        queueAnnouncement(seg.id, fullText);
      } else {
        state.live = seg;
      }

      resetAutoClearTimer();
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'OVERLAY_CLEAR') {
      state.finals = [];
      state.live = null;
      state.cachedDisplaySegments = [];
      state.cachedRenderKey = '';
      state.visibleCueSince.clear();
      state.lastRenderedSpeakerId = null;
      state.announcedFinalIds.clear();
      state.pendingAnnouncements = [];
      clearAutoClearTimer();
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'OVERLAY_HIDE') {
      state.visible = false;
      state.cacheOnly = false;
      state.drmMode = false;
      state.lookaheadViewer = false;
      state.msePreload = false;
      stopMseStream();
      stopDrmKeepalive();
      state.lookaheadBuffering = false;
      state.lookaheadLeadTime = null;
      state.lookaheadTargetTime = null;
      state.lookaheadInitialSeekDone = false;
      suppressSeekUntil = 0;
      suppressSeekTarget = null;
      lastSentViewerTime = null;
      state.usingCache = false;
      state.backendLabel = '';
      state.hasReceivedSubtitle = false;
      state.finals = [];
      state.live = null;
      state.lastRenderedSpeakerId = null;
      state.announcedFinalIds.clear();
      state.pendingAnnouncements = [];
      clearAutoClearTimer();
      stopVideoMonitoring();
      scheduleRender();
      sendResponse({ ok: true });
    }
  });
})();
