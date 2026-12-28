/**
 * SubDat floating real-time subtitle overlay (content script) — the engine.
 * Owns state, video sync, cached cues and MSE decoding, picks the segments on
 * screen, and once per animation frame hands a render model to the renderer
 * (overlay-renderer.js, injected first), which draws it in a closed Shadow DOM
 * with Popover API top-layer support and does the line layout below.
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
  if (window.__subdatOverlayInstalled) return;
  window.__subdatOverlayInstalled = true;

  const HOST_ID = 'subdat-overlay-host';
  const MAX_FINAL_ITEMS = 4;
  const FINAL_MAX_AGE_MS = 4000; // a finished utterance leaves the screen this long after it lands
  const AUTO_CLEAR_MS = 4000;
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

  const state = {
    visible: false,
    status: 'idle', // 'listening' | 'ready' | 'connecting' | 'reconnecting' | 'error'
    statusMessage: '',
    backendLabel: '',
    latencyMs: null,
    hasReceivedSubtitle: false,
    finals: [], // [{ id, speakerId, confirmedText, liveText, words, isFinal, updatedAt }]
    live: null, // { id, speakerId, confirmedText, liveText, words, isFinal, updatedAt } | null
    speakerEpoch: 0, // bumped to make the renderer forget the last rendered speaker
    announcedFinalIds: new Set(),
    pendingAnnouncements: [],
    settings: {
      fontSize: 22,
      maxLines: 2,
      maxCharsPerLine: 42,
      overlayOpacity: 0.82,
      captionWidth: null, // px once the user drags a side edge of the caption box
      // Fullscreen keeps its own sizes (null: auto; font size null: use fontSize).
      fullscreenFontSize: null,
      fullscreenCaptionWidth: null,
      wordLookupEnabled: true,
      wordHighlightEnabled: false,
      wordAiEnabled: true,
      wordAiWarmUp: false,
      wordAiBackgroundNotes: false
    },
    wordCard: null, // the renderer's word card (see overlay-renderer.js), null when closed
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
    cachedCuesVersion: 0,
    hasCachedTimedWords: false,
    visibleCueSince: new Map(), // cueKey -> first media time when cue became visible
    coveredRanges: [],
    replayableRanges: [],
    cachedDisplaySegments: [],
    cachedRenderKey: '',
    transcriptMode: false
  };

  // Pure helpers shared with the renderer (overlay-renderer.js is injected first).
  const {
    clampMaxLines,
    clampMaxCharsPerLine,
    clampFontSize,
    clampOpacity,
    normalizeSpeakerId,
    cleanText,
    tokenizeText,
    segmentFullText,
    cuePageAt,
    findActiveTranscriptIndex,
    findActiveWordIndex,
    pickWord,
    sentenceInCues,
    contextAround,
    frameLooksOk
  } = globalThis.__subdatOverlayLayout;
  const renderer = globalThis.__subdatCreateRenderer({ onAction: handleRendererAction, mode: 'windowed' });
  const wordAi = globalThis.__subdatWordAi; // on-device "AI in context" (word-ai.js, injected before this file)
  const i18n = globalThis.__subdatI18n; // interface strings (i18n.js, injected first)
  const aiOn = () => state.settings.wordAiEnabled && Boolean(wordAi?.hasApi());

  // True while a renderer inside the fullscreen player frame (overlay-frame-host.js)
  // draws the captions; the engine then relays its render models through the service worker.
  let remoteFullscreen = false;
  let lastRelayedModel = '';
  let orphaned = false;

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
  let mseForwardChain = Promise.resolve();
  let mseProbeSeq = 0;
  const mseProbePending = new Map();
  const mseProcessedKeys = new Set();
  let mediaGen = 0; // bumped when the page swaps its media in place (MSE_MEDIA_CHANGED)
  let syncedMediaGen = 0; // the last ones MEDIA_SYNC told the service worker about
  let syncedMediaKey = null;
  let audioLangProbeSeq = 0;
  const audioLangProbePending = new Map();

  // Stand-in for a <video> inside a cross-origin player iframe, fed by REMOTE_VIDEO
  // messages from mse-hook.js in that frame. Read-only (play()/pause() do nothing):
  // embedded non-DRM players are buffered via MSE, which never drives playback.
  function remoteRank(m) {
    if (!m) return -1;
    if (!m.paused) return m.readyState >= 2 ? 3 : 2;
    if (m.readyState >= 1 || m.plainFile) return 1;
    return 0;
  }

  class RemoteVideo extends EventTarget {
    constructor() {
      super();
      this.reportedTime = 0;
      this.reportedAt = -Infinity;
      this.paused = true;
      this.playbackRate = 1;
      this.duration = NaN;
      this.readyState = 0;
      this.mediaKeys = null;
      this.isAudioOnly = false;
      this.plainFile = false;
      this.mediaSrc = '';
      this.lastSeen = -Infinity;
      this.sourceWindow = null;
      this.seekGuardUntil = 0;
    }
    get isConnected() {
      return performance.now() - this.lastSeen < 5000;
    }
    // Reports arrive ~4x/s: extrapolate while playing so cue timing stays smooth.
    get currentTime() {
      const now = performance.now();
      if (this.paused || now < this.seekGuardUntil || !Number.isFinite(this.reportedAt)) {
        return this.reportedTime;
      }
      return this.reportedTime + ((now - this.reportedAt) / 1000) * this.playbackRate;
    }
    getBoundingClientRect() {
      return { width: 0, height: 0 };
    }
    play() {
      return Promise.resolve();
    }
    pause() {}
    update(msg, sourceWindow) {
      // Follow one player frame, but let a higher-ranked or newly playing frame take over.
      const switching = Boolean(this.sourceWindow && this.sourceWindow !== sourceWindow);
      if (switching && this.isConnected) {
        const incoming = remoteRank({
          paused: Boolean(msg.paused),
          readyState: Number(msg.readyState) || 0,
          plainFile: Boolean(msg.plainFile)
        });
        const current = remoteRank(this);
        if (!(incoming > current || (msg.event === 'play' && !msg.paused))) return;
      }
      if (switching) this.seekGuardUntil = 0;
      this.sourceWindow = sourceWindow;
      const now = performance.now();
      this.lastSeen = now;
      const incomingTime = Number(msg.currentTime) || 0;
      if (msg.event === 'seeked' || now >= this.seekGuardUntil) {
        this.reportedTime = incomingTime;
        this.reportedAt = now;
        if (msg.event === 'seeked') this.seekGuardUntil = 0;
      }
      this.paused = Boolean(msg.paused);
      this.playbackRate = Number(msg.playbackRate) || 1;
      this.duration = Number(msg.duration);
      this.readyState = Number(msg.readyState) || 0;
      this.mediaKeys = msg.drm ? {} : null;
      this.isAudioOnly = Boolean(msg.isAudioOnly);
      this.plainFile = Boolean(msg.plainFile);
      this.mediaSrc = typeof msg.mediaSrc === 'string' ? msg.mediaSrc : '';
      if (msg.event && msg.event !== 'heartbeat') this.dispatchEvent(new Event(msg.event));
    }
  }
  const remoteVideo = new RemoteVideo();

  // Every frame window in this page (cross-origin frames allow frames/length access).
  function forEachPageFrame(fn, win = window, depth = 0) {
    if (depth > 3) return;
    for (let i = 0; i < win.frames.length; i += 1) {
      fn(win.frames[i]);
      forEachPageFrame(fn, win.frames[i], depth + 1);
    }
  }

  function isPageFrame(source) {
    let found = false;
    forEachPageFrame((f) => {
      if (f === source) found = true;
    });
    return found;
  }

  // MSE hook commands go to this frame and to hooks inside embedded player frames.
  function postToMseHooks(msg) {
    window.postMessage(msg, '*');
    forEachPageFrame((f) => f.postMessage(msg, '*'));
  }

  function hasDrmOnPage() {
    if (remoteVideo.isConnected && remoteVideo.mediaKeys != null) return true;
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
      const port = chrome.runtime.connect({ name: 'subdat-drm-keepalive' });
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

  function probeMseStatus(timeoutMs = 250, pickSource = null) {
    return new Promise((resolve) => {
      mseProbeSeq += 1;
      const requestId = mseProbeSeq;
      const defaultStatus = () => ({
        hookInstalled: false,
        available: false,
        audioOnly: false,
        encrypted: hasDrmOnPage(),
        bufferedCount: 0,
        mimeType: ''
      });
      // Several hooks may answer (top frame + embedded player frames): keep each reply
      // keyed by source window so multi-frame probes can pick the active player's frame.
      const bySource = new Map();
      let fallback = null;
      const timer = setTimeout(() => {
        mseProbePending.delete(requestId);
        const preferred = typeof pickSource === 'function' ? pickSource() : null;
        if (preferred) {
          resolve(bySource.get(preferred) || defaultStatus());
          return;
        }
        resolve(fallback || defaultStatus());
      }, timeoutMs);

      mseProbePending.set(requestId, (status, source) => {
        if (source) bySource.set(source, status);
        if (window.frames.length === 0 && status.available) {
          clearTimeout(timer);
          mseProbePending.delete(requestId);
          resolve(status);
        } else if (
          !fallback ||
          (status.available && !fallback.available) ||
          (!fallback.available && status.hookInstalled && !fallback.hookInstalled)
        ) {
          fallback = status;
        }
      });

      try {
        postToMseHooks({ source: 'subdat-ext', type: 'MSE_PROBE', requestId });
      } catch {
        clearTimeout(timer);
        mseProbePending.delete(requestId);
        resolve(defaultStatus());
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
          { source: 'subdat-ext', type: 'AUDIO_LANG_PROBE', requestId },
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
      postToMseHooks({ source: 'subdat-ext', type: 'MSE_START', fromTime: safeFrom });
    } catch {
      // Ignore postMessage failures
    }
  }

  async function stopMseStream() {
    mseProcessedKeys.clear();
    try {
      postToMseHooks({ source: 'subdat-ext', type: 'MSE_STOP' });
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

  // The MSE_DECODED_SEGMENT message for one hooked segment, or null to skip it.
  async function decodeMseSegment(msg) {
    if (!state.msePreload || !state.visible) return;
    const rawBuffer = msg.initAndMediaBuffer;
    const startSec = Number(msg.startSec);
    const gen = mediaGen;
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
      if (!state.msePreload || !state.visible || gen !== mediaGen) return; // gen: the previous media's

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

      return {
        type: 'MSE_DECODED_SEGMENT',
        startSec: Math.max(0, startSec),
        durationSec,
        pcmBase64: bytesToBase64(pcmBytes)
      };
    } catch {
      return null; // corrupt or unsupported partial segment
    }
  }

  window.addEventListener('message', (event) => {
    if (!event.data) return;
    const fromPlayerFrame =
      event.source !== window &&
      (event.data.source === 'subdat-mse' || event.data.source === 'subdat-volume') &&
      isPageFrame(event.source);
    if (event.source !== window && !fromPlayerFrame) return;
    const msg = event.data;

    if (msg.source === 'subdat-volume' && msg.type === 'VOLUME_CHANGED') {
      const gain = Number(msg.gain);
      if (Number.isFinite(gain)) {
        sendRuntimeMessage({
          type: 'AUDIO_VOLUME_CHANGE',
          gain: Math.max(0, Math.min(1, gain))
        });
      }
      return;
    }

    if (msg.source === 'subdat-audio-lang') {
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

    if (msg.source !== 'subdat-mse') return;

    if (msg.type === 'REMOTE_VIDEO') {
      if (fromPlayerFrame) {
        const wasReady = isTranscriptReady();
        remoteVideo.update(msg, event.source);
        if (state.visible && wasReady !== isTranscriptReady()) {
          scheduleRender();
        }
      }
      return;
    }

    if (msg.type === 'MSE_STATUS') {
      const resolver = mseProbePending.get(msg.requestId);
      if (resolver) {
        resolver({
          hookInstalled: Boolean(msg.hookInstalled),
          available: Boolean(msg.available) && !msg.encrypted && !hasDrmOnPage(),
          audioOnly: Boolean(msg.audioOnly) && !msg.encrypted && !hasDrmOnPage(),
          encrypted: Boolean(msg.encrypted) || hasDrmOnPage(),
          bufferedCount: Number.isFinite(Number(msg.bufferedCount)) ? Number(msg.bufferedCount) : 0,
          mimeType: typeof msg.mimeType === 'string' ? msg.mimeType : '',
          audioLanguage: typeof msg.audioLanguage === 'string' ? msg.audioLanguage.slice(0, 16) : null,
          live: Boolean(msg.live),
          liveBehindSec: Number.isFinite(msg.liveBehindSec) ? msg.liveBehindSec : null
        }, event.source);
      }
      return;
    }

    if (msg.type === 'MSE_MEDIA_CHANGED') {
      // A new media in the same page (a pre-roll ad ended, the video starts from 0): like a
      // navigation, on the same mediaKey (checkVideoAttachment; MEDIA_SYNC says mediaChanged).
      if (state.visible && !state.lookaheadViewer) {
        mediaGen += 1;
        state.mediaKey = null;
        checkVideoAttachment();
      }
      return;
    }

    if (msg.type === 'MSE_SEGMENT') {
      if (state.msePreload && state.visible) {
        // Decoded in parallel, forwarded in append order: decodes of a replayed ring finish out
        // of order, and every out-of-order segment cuts the server window (flush + seek).
        const gen = mediaGen;
        const decoded = decodeMseSegment(msg);
        mseForwardChain = mseForwardChain
          .then(() => decoded)
          .then((m) => m && gen === mediaGen && state.msePreload && state.visible && sendRuntimeMessage(m))
          .catch(() => {});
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
      const directVideos = root.querySelectorAll('video, audio');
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
    if (videos.length === 0) return remoteVideo.isConnected ? remoteVideo : null;

    let bestPlaying = null;
    let bestPlayingArea = -1;
    let bestVisible = null;
    let bestVisibleArea = 0;
    let bestAudio = null;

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

      const isAudioEl = v.tagName === 'AUDIO';
      const isAudioOnlyVideo = v.tagName === 'VIDEO' && v.readyState >= 1 && v.videoWidth === 0 && v.videoHeight === 0;
      if ((isAudioEl && (v.readyState >= 1 || v.currentSrc || v.getAttribute('src'))) || isAudioOnlyVideo) {
        if (!bestAudio || v.readyState > bestAudio.readyState) {
          bestAudio = v;
        }
      }
    }

    const remote = remoteVideo.isConnected ? remoteVideo : null;
    if (bestPlaying) return bestPlaying;
    if (remote && !remote.paused && remote.readyState >= 2) return remote;
    if (bestVisible && (bestVisible.readyState >= 1 || isPlainFileMedia(bestVisible))) return bestVisible;
    if (bestAudio) return bestAudio;
    if (remote && (remote.readyState >= 1 || remote.plainFile)) return remote;
    return bestVisible || remote;
  }

  function isAudioOnlyMedia(media, mseStatus) {
    if (mseStatus?.available && mseStatus?.audioOnly) return true;
    if (!media) return false;
    if (media === remoteVideo) return Boolean(remoteVideo.isAudioOnly);
    if (media.tagName === 'AUDIO') return true;
    return media.tagName === 'VIDEO' && media.readyState >= 1 && media.videoWidth === 0 && media.videoHeight === 0;
  }

  // Played straight from a file URL (podcast <audio src="….mp3">): no MediaSource, can be fetched directly.
  function plainFileMediaSrc(media) {
    if (!media) return '';
    if (media === remoteVideo) return remoteVideo.mediaSrc || '';
    if (media.srcObject) return '';
    const src = media.currentSrc || media.src || media.querySelector?.('source[src]')?.src || '';
    return /^https?:/i.test(src) ? src : '';
  }

  function isPlainFileMedia(media) {
    return Boolean(plainFileMediaSrc(media));
  }

  // YouTube plays its ads in the video's own <video>, under the video's URL, and marks them with
  // #movie_player.ad-showing: an ad gets its own key (session-only cache, never under the video).
  function deriveMediaKey(urlString = window.location.href, hasVideo = Boolean(boundVideo || findActiveVideo())) {
    const key = deriveUrlMediaKey(urlString, hasVideo);
    return key && document.querySelector('#movie_player.ad-showing') ? `${key}#ad` : key;
  }

  function deriveUrlMediaKey(urlString, hasVideo) {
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

  function cueHasTimedWords(cue) {
    if (!cue || (typeof cue.id === 'string' && cue.id.startsWith('srt-'))) return false;
    if (
      !Array.isArray(cue.words) ||
      cue.words.length === 0 ||
      !cue.words.every((w) => typeof w?.start === 'number' && Number.isFinite(w.start))
    ) {
      return false;
    }
    const textTokens = tokenizeText(cleanText(cue.text || ''));
    return textTokens.length === 0 || cue.words.length === textTokens.length;
  }

  function setCachedCues(cues) {
    state.cachedCues = Array.isArray(cues) ? cues : [];
    state.cachedCueTimings = computeCachedCueTimings(state.cachedCues);
    state.cachedCuesVersion += 1;
    state.hasCachedTimedWords = state.cachedCues.some(cueHasTimedWords);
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

    // Long cues show the page being spoken, not just their last lines. No history before it:
    // it shares the page's speaker run, so the page wrapped past maxLines and lost its first words.
    const settings = { ...state.settings, ...sizeSettings() };
    return active.slice(-2).map((cue) => cuePageAt(cue, t, settings));
  }

  function isYoutubeAdPlaying(video) {
    const player =
      (video && typeof video.closest === 'function' && video.closest('.html5-video-player')) ||
      document.querySelector('.html5-video-player');
    if (!player) return false;
    return player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting');
  }

  let adObserver = null;
  let lastObservedAdPlaying = false;

  function sendMediaSync(video, force = false) {
    if (!video || !video.isConnected || state.lookaheadViewer) return;
    const now = performance.now();
    if (!force && now - lastMediaSyncAt < MEDIA_SYNC_THROTTLE_MS) return;
    lastMediaSyncAt = now;

    const mediaKey = deriveMediaKey(window.location.href, true);
    state.mediaKey = mediaKey;
    const duration = Number.isFinite(video.duration) ? video.duration : null;
    const mediaChanged = mediaGen !== syncedMediaGen;
    const newMedia = mediaChanged || mediaKey !== syncedMediaKey;
    syncedMediaGen = mediaGen;
    syncedMediaKey = mediaKey;
    const adPlaying = isYoutubeAdPlaying(video);
    lastObservedAdPlaying = adPlaying;

    const synced = sendRuntimeMessage({
      type: 'MEDIA_SYNC',
      mediaKey,
      mediaChanged,
      currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
      paused: Boolean(video.paused),
      playbackRate: Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1,
      duration,
      adPlaying,
      hasDrm: hasDrmOnPage(),
      audioLanguage: state.audioLanguage || null,
      audioLanguageLabel: state.audioLanguageLabel || ''
    });
    // A new media resets the transcriber (OFFSCREEN_RESET): forward its audio only after that.
    if (newMedia) mseForwardChain = mseForwardChain.then(() => synced);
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
      state.speakerEpoch += 1;
      clearAutoClearTimer();
      sendRuntimeMessage({ type: 'CACHE_PLAYBACK_STATE', usingCache: true });
    } else {
      state.cachedDisplaySegments = [];
      state.cachedRenderKey = '';
      state.speakerEpoch += 1;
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
      const activeTranscriptIdx = state.transcriptMode && Number.isFinite(t)
        ? findActiveTranscriptIndex(state.cachedCues, t)
        : -1;
      let activeWordKey = '';
      if (state.settings.wordHighlightEnabled && state.hasCachedTimedWords && Number.isFinite(t)) {
        if (state.transcriptMode) {
          const cue = activeTranscriptIdx >= 0 ? state.cachedCues[activeTranscriptIdx] : null;
          activeWordKey = `#wh:${cue ? findActiveWordIndex(cue.words, t) : -1}`;
        } else {
          activeWordKey = `#wh:${matchedCues.map((c) => findActiveWordIndex(c.words, t)).join(',')}`;
        }
      }
      const renderKey =
        matchedCues
          .map((c) => `${c.startSec.toFixed(2)}:${c.endSec.toFixed(2)}:${c.speakerId ?? 0}:${c.text}`)
          .join('|') +
        (state.transcriptMode ? `#tr:${activeTranscriptIdx}` : '') +
        activeWordKey;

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
    const activeTranscriptIdx = state.transcriptMode
      ? findActiveTranscriptIndex(state.cachedCues, t)
      : -1;
    let activeWordKey = '';
    if (state.settings.wordHighlightEnabled && state.hasCachedTimedWords && Number.isFinite(t)) {
      if (state.transcriptMode) {
        const cue = activeTranscriptIdx >= 0 ? state.cachedCues[activeTranscriptIdx] : null;
        activeWordKey = `#wh:${cue ? findActiveWordIndex(cue.words, t) : -1}`;
      } else {
        activeWordKey = `#wh:${matchedCues.map((c) => findActiveWordIndex(c.words, t)).join(',')}`;
      }
    }
    const renderKey =
      matchedCues
        .map((c) => `${c.startSec.toFixed(2)}:${c.endSec.toFixed(2)}:${c.speakerId ?? 0}:${c.text}`)
        .join('|') +
      (state.transcriptMode ? `#tr:${activeTranscriptIdx}` : '') +
      activeWordKey;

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
    state.hasCachedTimedWords = false;
    state.visibleCueSince.clear();
    state.coveredRanges = [];
    state.replayableRanges = [];
    state.cachedDisplaySegments = [];
    state.cachedRenderKey = '';
    state.transcriptMode = false;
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
    if (adObserver) {
      adObserver.disconnect();
      adObserver = null;
    }
    lastObservedAdPlaying = false;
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
          sendMediaSync(video, true); // while paused nothing else reports the new position
          evaluateCachePlayback(video, true);
          scheduleRender();
          return;
        }
        state.finals = [];
        state.live = null;
        state.speakerEpoch += 1;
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
        if (state.cachedCues.length > 0) {
          evaluateCachePlayback(video, true);
          scheduleRender();
        }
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
      const ytPlayer =
        (typeof video.closest === 'function' && video.closest('.html5-video-player')) ||
        document.querySelector('.html5-video-player');
      if (ytPlayer && typeof MutationObserver === 'function') {
        adObserver = new MutationObserver(() => {
          if (!state.visible || boundVideo !== video) return;
          const adNow = isYoutubeAdPlaying(video);
          if (adNow !== lastObservedAdPlaying) {
            lastObservedAdPlaying = adNow;
            sendMediaSync(video, true);
          }
        });
        adObserver.observe(ytPlayer, { attributes: true, attributeFilter: ['class'] });
      }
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
        state.speakerEpoch += 1;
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
      state.speakerEpoch += 1;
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
        if (teardownIfOrphaned()) return;
        checkVideoAttachment();
        readPlayerTitle();
        backgroundNotesTick();
        sampleFrame();
        ringFrame();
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
    if (incoming.captionWidth !== undefined) {
      state.settings.captionWidth = normalizeCaptionWidth(incoming.captionWidth);
    }
    if (incoming.fullscreenFontSize !== undefined) {
      state.settings.fullscreenFontSize = incoming.fullscreenFontSize == null ? null : clampFontSize(incoming.fullscreenFontSize);
    }
    if (incoming.fullscreenCaptionWidth !== undefined) {
      state.settings.fullscreenCaptionWidth = normalizeCaptionWidth(incoming.fullscreenCaptionWidth);
    }
    if (incoming.wordLookupEnabled !== undefined) {
      state.settings.wordLookupEnabled = incoming.wordLookupEnabled !== false;
    }
    if (incoming.wordHighlightEnabled !== undefined) {
      state.settings.wordHighlightEnabled = incoming.wordHighlightEnabled === true;
    }
    if (incoming.wordAiEnabled !== undefined) {
      state.settings.wordAiEnabled = incoming.wordAiEnabled !== false;
    }
    if (incoming.wordAiBackgroundNotes !== undefined) {
      state.settings.wordAiBackgroundNotes = incoming.wordAiBackgroundNotes === true;
    }
    if (incoming.wordAiWarmUp !== undefined) {
      state.settings.wordAiWarmUp = incoming.wordAiWarmUp === true;
    }
  }

  // No viewport clamp here: each renderer clamps the width to its own viewport.
  function normalizeCaptionWidth(value) {
    const num = Number(value);
    return value == null || !Number.isFinite(num) ? null : Math.max(240, Math.round(num));
  }

  // Fullscreen here (local renderer) or in the player frame (frame renderer).
  function isFullscreenMode() {
    return remoteFullscreen || Boolean(document.fullscreenElement);
  }

  // The size settings in effect: windowed or fullscreen.
  function sizeSettings() {
    const s = state.settings;
    return isFullscreenMode()
      ? { fontSize: s.fullscreenFontSize ?? s.fontSize, captionWidth: s.fullscreenCaptionWidth }
      : { fontSize: s.fontSize, captionWidth: s.captionWidth };
  }

  // Chinese and Japanese words are pieces of a text without spaces, and the renderer puts a space between
  // words: join each speaker's run into one, as it is in the text. Other languages: unchanged.
  function joinUnspacedWords(words, text, confirmedLength) {
    if (tokenizeText(text).length >= words.length) return words;
    const out = [];
    let pos = 0;
    for (const w of words) {
      const at = text.indexOf(w.text, pos);
      if (at < 0) return words;
      const isLive = at >= confirmedLength;
      const last = out[out.length - 1];
      if (last && last.speakerId === w.speakerId && last.isLive === isLive) {
        last.text += text.slice(pos, at) + w.text;
        if (w.end != null) last.end = w.end;
      } else {
        out.push({ ...w, isLive });
      }
      pos = at + w.text.length;
    }
    return out;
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
        const hasStart = typeof w.start === 'number' && Number.isFinite(w.start);
        const hasEnd = typeof w.end === 'number' && Number.isFinite(w.end);
        parsed.push({
          text: wordText,
          speakerId: wordSpeaker,
          isLive: isLiveWord,
          ...(hasStart ? { start: w.start } : {}),
          ...(hasEnd ? { end: w.end } : {})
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
          normalizedWords = joinUnspacedWords(parsed, rawFallbackText, isFinal ? Infinity : confirmedText.length);
        }
      }
    }

    let timedWords = null;
    const isSrtCue = typeof sub.id === 'string' && sub.id.startsWith('srt-');
    if (isFinal && !isSrtCue && Array.isArray(sub.words) && sub.words.length > 0) {
      const valid = sub.words
        .map((w) => {
          const text = cleanText(String(w?.text ?? w?.word ?? ''));
          const hasStart = typeof w?.start === 'number' && Number.isFinite(w.start);
          const hasEnd = typeof w?.end === 'number' && Number.isFinite(w.end);
          return text && hasStart
            ? { text, start: w.start, ...(hasEnd ? { end: w.end } : {}) }
            : null;
        })
        .filter(Boolean);
      if (valid.length > 0 && valid.length === sub.words.length) {
        timedWords = valid;
      }
    }

    return {
      id: sub.id ?? `seg-${Date.now()}`,
      speakerId: defaultSpeaker,
      confirmedText,
      liveText,
      words: normalizedWords,
      timedWords,
      isFinal,
      updatedAt: Date.now()
    };
  }

  // Which segments are on screen; the renderer lays them out.
  function computeDisplaySegments() {
    let segments;

    if (state.cacheOnly || state.lookaheadViewer || state.msePreload || state.usingCache) {
      segments = state.cachedDisplaySegments;
    } else {
      const now = Date.now();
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

    return segments;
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
        state.speakerEpoch += 1;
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

  function scheduleRender() {
    if (state.rafPending) return;
    state.rafPending = true;
    requestAnimationFrame(() => {
      state.rafPending = false;
      renderNow();
    });
  }
  i18n.onChange(scheduleRender); // interface language changed in Settings
  // An extension reload/update orphans this copy (chrome.runtime.id is gone) but the page
  // keeps running it next to the freshly injected overlay: both would keep replacing each
  // other's host element and the stale copy would flash its own captions. Stop drawing.
  // (No MSE_STOP: the MAIN-world hook is shared with the new copy.)
  function teardownIfOrphaned() {
    if (orphaned) return true;
    if (chrome.runtime?.id) return false;
    orphaned = true;
    stopVideoMonitoring();
    renderer.destroy();
    return true;
  }

  function renderNow() {
    if (teardownIfOrphaned()) return;
    const model = buildRenderModel();
    // Opt-in: otherwise the model loads on the first double-click.
    if (model.wordLookup && aiOn() && state.settings.wordAiWarmUp && model.segments?.length) wordAi.warmUp();
    if (!remoteFullscreen) {
      renderer.render(model);
      return;
    }
    renderer.render({ visible: false });
    const json = JSON.stringify(model);
    if (json === lastRelayedModel) return;
    lastRelayedModel = json;
    sendRuntimeMessage({ type: 'RENDER_MODEL_RELAY', model });
  }

  // Same-document fullscreen switches the size settings, and during live tabCapture
  // Chromium confines requestFullscreen() to the tab; notify the worker to mirror it.
  document.addEventListener('fullscreenchange', () => {
    scheduleRender();
    if (!orphaned) {
      sendRuntimeMessage({ type: 'TAB_FULLSCREEN_CHANGE', active: Boolean(document.fullscreenElement) });
    }
  });

  function isTranscriptReady() {
    if (remoteFullscreen || state.drmMode || hasDrmOnPage()) return false;
    if (state.cachedCues.length === 0) return false;
    const video = boundVideo || findActiveVideo();
    if (!isAudioOnlyMedia(video, null)) return false;
    const dur = Number(video?.duration);
    if (!Number.isFinite(dur) || dur <= 0) return false;
    let covered = 0;
    let maxEnd = 0;
    for (const pair of state.coveredRanges) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const s = Math.max(0, Math.min(dur, Number(pair[0])));
      const e = Math.max(s, Math.min(dur, Number(pair[1])));
      if (Number.isFinite(s) && Number.isFinite(e)) {
        covered += e - s;
        if (e > maxEnd) maxEnd = e;
      }
    }
    if (dur <= 3) return covered >= dur * 0.8;
    // Match popup "Done" during active buffer transcription, and isWholeVideoCached() in cache replay.
    if (state.msePreload) return covered >= dur - 3;
    return (covered >= dur - 12 || covered / dur >= 0.92) && maxEnd >= dur - 15;
  }

  function seekMedia(targetSec) {
    const video = boundVideo || findActiveVideo();
    if (!video || !video.isConnected || !Number.isFinite(targetSec)) return;
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
    const clamped = Math.max(0, Math.min(dur, targetSec));
    if (video === remoteVideo) {
      if (!remoteVideo.sourceWindow || state.drmMode || hasDrmOnPage()) return;
      try {
        remoteVideo.sourceWindow.postMessage(
          { source: 'subdat-ext', type: 'REMOTE_SEEK', time: clamped },
          '*'
        );
        const now = performance.now();
        remoteVideo.reportedTime = clamped;
        remoteVideo.reportedAt = now;
        remoteVideo.seekGuardUntil = now + 600;
      } catch {
        return;
      }
    } else {
      try {
        video.currentTime = clamped;
      } catch {
        return;
      }
    }
    state.cachedRenderKey = '';
    evaluateCachePlayback(video, true);
    scheduleRender();
  }

  function hasTimedWords() {
    if (!(state.usingCache || state.cacheOnly || state.lookaheadViewer || state.msePreload)) {
      return false;
    }
    return state.hasCachedTimedWords;
  }

  // Everything the renderer needs to draw one frame; see overlay-renderer.js for the shape.
  function buildRenderModel() {
    if (!state.visible && state.wordCard) {
      // A web page's word card (PAGE_WORD_LOOKUP) with no captions running: the card alone.
      const s = state.settings;
      return { visible: true, cardOnly: true, segments: [], wordCard: state.wordCard, settings: { maxLines: s.maxLines, overlayOpacity: s.overlayOpacity, ...sizeSettings() } };
    }
    if (!state.visible) return { visible: false, speakerEpoch: state.speakerEpoch };

    let dot = 'ok';
    if (state.status === 'error') {
      dot = 'error';
    } else if (
      state.status === 'connecting' ||
      state.status === 'reconnecting' ||
      (state.lookaheadViewer && state.lookaheadBuffering)
    ) {
      dot = 'warn';
    }

    const labelParts = ['SubDat'];
    if (state.msePreload) {
      labelParts.push(i18n.t('overlay_badge_preloaded'));
    } else if (state.lookaheadViewer) {
      labelParts.push(i18n.t('overlay_badge_lookahead'));
    } else if (state.cacheOnly) {
      labelParts.push(i18n.t('overlay_badge_cached'));
    } else {
      if (state.backendLabel) labelParts.push(state.backendLabel);
      if (state.usingCache) labelParts.push(i18n.t('overlay_badge_cached'));
    }
    const latencyText =
      !state.cacheOnly && !state.lookaheadViewer && !state.msePreload && !state.usingCache && state.latencyMs != null
        ? `${Math.round(state.latencyMs)} ms`
        : '';

    const announcements = state.pendingAnnouncements;
    state.pendingAnnouncements = [];

    const isLookaheadBuffering = state.lookaheadViewer && state.lookaheadBuffering;
    const segments = computeDisplaySegments();

    // Shown when no caption line is visible (the renderer knows after layout).
    let idleText = null;
    if (
      (state.msePreload && state.cachedCues.length === 0) ||
      (!state.cacheOnly &&
        !state.lookaheadViewer &&
        !state.msePreload &&
        !state.usingCache &&
        (!state.hasReceivedSubtitle ||
          state.status === 'connecting' ||
          state.status === 'reconnecting'))
    ) {
      if (state.status === 'connecting' || state.status === 'reconnecting') {
        idleText = i18n.t('overlay_connecting');
      } else if (state.msePreload) {
        idleText = i18n.t('overlay_preloading');
      } else {
        idleText = i18n.t('overlay_listening');
      }
    }

    let message = null;
    if (state.status === 'error' && state.statusMessage) {
      message = { kind: 'error', text: state.statusMessage };
    } else if (isLookaheadBuffering) {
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
      message = { kind: 'status', text: i18n.t('overlay_lookahead_buffering', shownAhead, delaySec) };
    }

    const transcriptAvailable = isTranscriptReady();
    if (!transcriptAvailable && state.transcriptMode) {
      state.transcriptMode = false;
    }
    const transcriptMode = Boolean(state.transcriptMode && transcriptAvailable);
    const activeVideo = boundVideo || findActiveVideo();
    const currentMediaTime =
      activeVideo && Number.isFinite(activeVideo.currentTime) ? activeVideo.currentTime : null;
    const wordHighlightAvailable = hasTimedWords();
    const wordHighlight = Boolean(wordHighlightAvailable && state.settings.wordHighlightEnabled);
    const transcriptActiveIndex =
      transcriptMode && currentMediaTime !== null
        ? findActiveTranscriptIndex(state.cachedCues, currentMediaTime)
        : -1;

    return {
      visible: true,
      drm: Boolean(state.drmMode || hasDrmOnPage()),
      dot,
      statusLabel: labelParts.join(' · '),
      latencyText,
      forceToolbar: state.status === 'error' || isLookaheadBuffering || transcriptAvailable,
      transcriptAvailable,
      transcriptMode,
      transcriptCues: transcriptMode ? state.cachedCues : null,
      transcriptVersion: transcriptMode ? state.cachedCuesVersion : 0,
      transcriptActiveIndex,
      wordHighlightAvailable,
      wordHighlight,
      wordHighlightTime: wordHighlight && currentMediaTime !== null ? Math.round(currentMediaTime * 50) / 50 : null,
      message,
      idleText,
      segments,
      announcements,
      speakerEpoch: state.speakerEpoch,
      wordLookup: state.settings.wordLookupEnabled,
      wordCard: state.wordCard,
      settings: {
        maxLines: state.settings.maxLines,
        maxCharsPerLine: state.settings.maxCharsPerLine,
        overlayOpacity: state.settings.overlayOpacity,
        balanced: Boolean(state.cacheOnly || state.lookaheadViewer || state.msePreload || state.usingCache),
        ...sizeSettings()
      }
    };
  }

  // From the local renderer, or relayed from the frame renderer (RENDERER_ACTION).
  // Sizes changed in fullscreen persist to the fullscreen* keys.
  // The service worker's UPDATE_SETTINGS is read-modify-write: merge updates that arrive
  // together (a corner drag sets width and lines) into one message so neither is lost.
  let pendingSettings = null;
  function persistSettings(partial) {
    if (!pendingSettings) {
      pendingSettings = {};
      setTimeout(() => {
        const settings = pendingSettings;
        pendingSettings = null;
        sendRuntimeMessage({ type: 'UPDATE_SETTINGS', settings });
      }, 50);
    }
    Object.assign(pendingSettings, partial);
  }

  function handleRendererAction(action) {
    const fs = isFullscreenMode();
    if (action.type === 'setFontSize') {
      const settingKey = fs ? 'fullscreenFontSize' : 'fontSize';
      state.settings[settingKey] = clampFontSize(action.value);
      persistSettings({ [settingKey]: state.settings[settingKey] });
      scheduleRender();
    } else if (action.type === 'setCaptionWidth' || action.type === 'setMaxLines') {
      // Line count is one setting (the popup slider), the same windowed and fullscreen.
      const isWidth = action.type === 'setCaptionWidth';
      const settingKey = isWidth ? (fs ? 'fullscreenCaptionWidth' : 'captionWidth') : 'maxLines';
      state.settings[settingKey] = isWidth ? normalizeCaptionWidth(action.value) : clampMaxLines(action.value);
      scheduleRender();
      if (action.persist) {
        persistSettings({ [settingKey]: state.settings[settingKey] });
      }
    } else if (action.type === 'toggleTranscript') {
      state.transcriptMode = !state.transcriptMode && isTranscriptReady();
      state.cachedRenderKey = '';
      scheduleRender();
    } else if (action.type === 'toggleWordHighlight') {
      state.settings.wordHighlightEnabled = !state.settings.wordHighlightEnabled;
      persistSettings({ wordHighlightEnabled: state.settings.wordHighlightEnabled });
      state.cachedRenderKey = '';
      scheduleRender();
    } else if (action.type === 'seekTo') {
      seekMedia(action.time);
    } else if (action.type === 'stop') {
      chrome.runtime.sendMessage({ type: 'OVERLAY_CLOSE_REQUESTED' });
    } else if (action.type === 'wordLookup') {
      openWordCard(action.word, action.sentence, null, action.time);
    } else if (action.type === 'wordCardClose') {
      closeWordCard();
    } else if (action.type === 'wordSave') {
      saveWordCard();
    } else if (action.type === 'wordExplain') {
      explainWordCard();
    } else if (action.type === 'wordUnit') {
      switchWordUnit(wordCardSeq, action.headword, 'user');
    } else if (action.type === 'wordLang') {
      switchWordLang(wordCardSeq, action.lang);
    }
  }

  // Word card: a double-clicked caption word, looked up by the service worker (WORD_LOOKUP).
  // The video pauses while it is open and resumes on close if the card paused it.
  // state.wordCard.ai is the on-device "AI in context" result (word-ai.js; shape in overlay-renderer.js).
  let wordCardSeq = 0; // drops lookup and AI replies for a card that was closed or replaced
  let pausedForWordCard = null;
  let wordAiAbort = null;
  let cardContext = { before: '', after: '' }; // subtitles around the open card's sentence (not in state: rendered)
  let savedWord = null; // { seq, entry, sent }: the WORD_SAVE payload, re-sent once "Explain with AI" answers

  // ponytail: Netflix tab titles are just "Netflix", so the name comes from the player DOM, only
  // present while the controls/pause overlay show: the last one seen is kept. Site-specific selector,
  // unverified on live Netflix; upgrade path: the Netflix metadata API.
  let playerTitle = { key: null, text: '' };
  function readPlayerTitle() {
    if (!/(^|\.)netflix\.com$/.test(location.hostname)) return;
    const el = document.querySelector('[data-uia="video-title"]'); // h4 show name + spans "S1:E3", episode title
    const text = el ? Array.from(el.children, (c) => c.textContent.trim()).filter(Boolean).join(' ') || el.textContent.trim() : '';
    if (text) playerTitle = { key: state.mediaKey, text };
  }
  function rawFilmTitle() {
    readPlayerTitle();
    return (playerTitle.key === state.mediaKey && playerTitle.text) || document.title;
  }

  // Image candidates for the title on the Words page: frames taken at random moments while it plays
  // (about every tenth of its length, 30 s..5 min apart) and at each save, kept by reservoir sampling:
  // up to 5 for videos over 20 min, else 3. Frames that fail frameLooksOk (black, flat, DRM) never count.
  // They stay in this page and travel with WORD_SAVE, so titles without saved words leave nothing behind.
  const FRAME_W = 320;
  const framePools = new Map(); // mediaKey -> { list, seen, lastT } (an ad has its own key)
  const frameCap = (video) => (Number.isFinite(video?.duration) && video.duration < 1200 ? 3 : 5);
  // src: a video or a canvas, sw x sh its size. A JPEG data URL width px wide, or null (see frameLooksOk).
  function encodeFrame(src, sw, sh, width, quality) {
    try {
      if (!sw || !sh) return null;
      const probe = document.createElement('canvas');
      probe.width = 32;
      probe.height = 18;
      const pctx = probe.getContext('2d', { willReadFrequently: true });
      pctx.drawImage(src, 0, 0, 32, 18);
      if (!frameLooksOk(pctx.getImageData(0, 0, 32, 18).data)) return null; // throws on a cross-origin video
      const c = document.createElement('canvas');
      c.width = width;
      c.height = Math.round((width * sh) / sw);
      c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', quality);
    } catch {
      return null;
    }
  }
  function grabFrame(video) {
    if (!video?.videoWidth || video.readyState < 2) return null;
    return encodeFrame(video, video.videoWidth, video.videoHeight, FRAME_W, 0.7);
  }

  // Frames of a looked-up word, a memory aid the Words page offers to pick from: every watchdog tick
  // (1 s) the playing video is drawn into a ring of small canvases (no encoding); at lookup, up to 3
  // from the last seconds before the pause are encoded, the paused frame last.
  // ponytail: "around the word" = the SHOT_SPAN s before the pause, not the cue's own timing; use the
  // cue's start if lookups from older lines (not on screen) come.
  const SHOT_W = 480; // medium: readable on the page and in notes, ~30 KB as JPEG 0.6
  const SHOT_SPAN = 4;
  const shotRing = []; // { t, canvas }, oldest first
  function ringFrame(force = false) {
    const v = boundVideo;
    if (!state.settings.wordLookupEnabled || !v || (v.paused && !force) || !v.videoWidth || v.readyState < 2) return;
    const slot = shotRing.length >= SHOT_SPAN + 2 ? shotRing.shift() : { canvas: document.createElement('canvas') };
    slot.canvas.width = SHOT_W;
    slot.canvas.height = Math.round((SHOT_W * v.videoHeight) / v.videoWidth);
    try {
      slot.canvas.getContext('2d').drawImage(v, 0, 0, slot.canvas.width, slot.canvas.height);
    } catch {
      return;
    }
    slot.t = v.currentTime;
    shotRing.push(slot);
  }
  function wordShots(time) {
    if (!Number.isFinite(time)) return [];
    ringFrame(true);
    const near = shotRing.filter((s) => s.t <= time + 0.5 && s.t >= time - SHOT_SPAN - 0.5).sort((a, b) => a.t - b.t);
    const pick = near.length <= 3 ? near : [near[0], near[Math.floor(near.length / 2)], near.at(-1)];
    return pick.map((s) => encodeFrame(s.canvas, s.canvas.width, s.canvas.height, SHOT_W, 0.6)).filter(Boolean);
  }
  let lookupShots = { seq: 0, list: [] }; // the open card's frames, sent with WORD_SAVE (not kept in state: rendered)
  function sampleFrame(force = false) {
    const video = boundVideo;
    const key = state.mediaKey;
    if (!video || !key) return null;
    let pool = framePools.get(key);
    if (!pool) {
      if (framePools.size >= 4) framePools.delete(framePools.keys().next().value);
      framePools.set(key, (pool = { list: [], seen: 0, lastT: -Infinity }));
    }
    const d = video.duration;
    const gap = Number.isFinite(d) ? Math.min(300, Math.max(30, d / 10)) : 180;
    if (!force && (video.paused || Math.abs(video.currentTime - pool.lastT) < gap)) return pool;
    pool.lastT = video.currentTime; // a rejected frame: tried again one gap later
    const frame = grabFrame(video);
    if (!frame) return pool;
    const cap = frameCap(video);
    pool.seen += 1;
    if (pool.list.length < cap) pool.list.push(frame);
    else {
      const j = Math.floor(Math.random() * pool.seen);
      if (j < cap) pool.list[j] = frame;
    }
    return pool;
  }
  // The page's own preview image: YouTube's thumbnail, else og:image / twitter:image (may be absent).
  function pageImage(mediaKey) {
    const yt = /^youtube:([\w-]{6,})/.exec(mediaKey || '');
    if (yt) return `https://i.ytimg.com/vi/${yt[1]}/mqdefault.jpg`;
    const url = document.querySelector('meta[property="og:image"], meta[name="og:image"], meta[name="twitter:image"]')?.content;
    try {
      return url ? new URL(url, location.href).href : '';
    } catch {
      return '';
    }
  }
  function filmImages(mediaKey) {
    const pool = sampleFrame(true);
    return { frames: pool?.list.slice() || [], frameCap: frameCap(boundVideo), pageImage: pageImage(mediaKey) };
  }

  function stopWordAi() {
    wordAiAbort?.abort();
    wordAiAbort = null;
  }

  // Patches the card if it is still the one seq opened.
  function patchWordCard(seq, patch) {
    if (seq !== wordCardSeq || !state.wordCard) return;
    state.wordCard = { ...state.wordCard, ...patch };
    scheduleRender();
  }

  // A word saved before: matched on its clicked forms at once, on lemma + languages once looked up.
  // Reads the store directly (entries may predate forms/contexts). Its AI notes show even with AI off.
  async function markSavedWord(seq, { word, lemma = '', lang = '', target = '' }) {
    let list = [];
    try {
      list = (await chrome.storage.local.get('savedWords')).savedWords || [];
    } catch {
      // Extension reloaded
    }
    const k = (v) => String(v || '').toLowerCase();
    const e = list.find((x) => (!lang || (x.lang === lang && x.target === target)) &&
      ((lemma && k(x.lemma) === k(lemma)) || (x.forms || [x.word]).some((f) => k(f) === k(word))));
    const card = state.wordCard;
    if (seq !== wordCardSeq || !card || (!lang && card.result)) return; // the lookup's precise match wins
    const contexts = e ? e.contexts || [e] : [];
    const ai = card.ai && !card.ai.fromSaved ? card.ai : e?.ai?.status === 'ready' ? { ...e.ai, fromSaved: true } : null;
    patchWordCard(seq, { saved: e ? { id: e.id, film: contexts.at(-1)?.filmTitle || '', times: contexts.length } : null, ai });
  }

  // Automatic prompt: which meaning fits the line (it may take ~25 s while the model loads).
  async function pickWordMeaning(seq) {
    const card = state.wordCard;
    if (seq !== wordCardSeq || !card?.result?.entries?.length) return;
    const result = await wordAi.pick({ word: card.word, sentence: card.sentence, result: card.result, signal: wordAiAbort.signal },
      (note) => patchWordCard(seq, { picking: note ? i18n.t('card_choosing_meaning_note', note) : i18n.t('card_choosing_meaning') }));
    if (state.wordCard?.result !== card.result) return; // switched to another headword meanwhile
    patchWordCard(seq, result ? { picking: '', result } : { picking: '' });
  }

  // Automatic prompt, only when the rules weren't sure: which headword ("rufen" or "anrufen") the word belongs to.
  async function chooseWordUnit(seq) {
    const card = state.wordCard;
    const headword = await wordAi.chooseUnit({ word: card.word, sentence: card.sentence, result: card.result, signal: wordAiAbort.signal },
      (note) => patchWordCard(seq, { picking: note ? i18n.t('card_choosing_word_note', note) : i18n.t('card_choosing_word') }));
    patchWordCard(seq, { picking: '' });
    if (headword && headword !== card.result.unit.headword && state.wordCard?.result === card.result) await switchWordUnit(seq, headword, 'ai');
  }

  // WORD_LOOKUP for the open card (choose: a headword of result.alternatives); null on failure or when the card changed.
  async function requestWordLookup(seq, choose = '', from = '', lang = '') {
    const { word, sentence, page, lang: cardLang } = state.wordCard;
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({
        type: 'WORD_LOOKUP', word, sentence, choose, from, lang: lang || cardLang || '',
        page: Boolean(page), pageLang: page?.lang || ''
      });
    } catch {
      // Service worker unavailable
    }
    return seq === wordCardSeq && state.wordCard && res?.ok ? res.result : null;
  }

  // "Try <Lang>?" on an empty card: re-look up the word in the suggested language.
  async function switchWordLang(seq, lang) {
    if (seq !== wordCardSeq || state.wordCard?.status !== 'ready' || !lang) return;
    patchWordCard(seq, { picking: i18n.t('card_looking_up') });
    const result = await requestWordLookup(seq, '', '', lang);
    if (!result) return patchWordCard(seq, { picking: '' });
    const { saveState } = state.wordCard;
    patchWordCard(seq, { lang, result, picking: '', saveState: saveState === 'saving' ? saveState : 'idle' });
    markSavedWord(seq, { word: state.wordCard.word, lemma: result.entries?.[0]?.lemma, lang: result.lang, target: result.target });
    if (!aiOn()) return;
    wordAi.usable(result.lang, result.target).then((ok) => patchWordCard(seq, { canExplain: ok }));
    if (result.ambiguous) await chooseWordUnit(seq);
    pickWordMeaning(seq);
  }

  // "Also: …" (from 'user') or the AI's choice: the card shows that headword's entries instead.
  async function switchWordUnit(seq, headword, from) {
    if (seq !== wordCardSeq || state.wordCard?.status !== 'ready') return;
    patchWordCard(seq, { picking: i18n.t('card_looking_up') });
    const result = await requestWordLookup(seq, headword, from);
    if (!result) return patchWordCard(seq, { picking: '' });
    const { saveState } = state.wordCard;
    patchWordCard(seq, { result, picking: '', saveState: saveState === 'saving' ? saveState : 'idle' });
    markSavedWord(seq, { word: state.wordCard.word, lemma: result.entries?.[0]?.lemma, lang: result.lang, target: result.target });
    if (from === 'user' && aiOn()) pickWordMeaning(seq);
  }

  // The clicked sentence over the whole cues on screen and, when they stop mid-sentence, the next cue.
  function wordSentence(word, sentence) {
    const cues = state.cachedCues;
    const shown = computeDisplaySegments();
    const indexOf = (s) => (s?.id == null ? -1 : cues.findIndex((c) => c.id === s.id));
    const last = indexOf(shown.at(-1));
    return sentenceInCues(shown.map((s) => cues[indexOf(s)]?.text || s.confirmedText || ''), last >= 0 ? cues[last + 1]?.text : '', sentence, word);
  }

  // The subtitles around the clicked sentence, for "Explain with AI". rowTime: the start of the transcript
  // row it was clicked in (any line of the video), else null: the cues on screen.
  function wordContext(sentence, rowTime) {
    const cues = state.cachedCues;
    if (Number.isFinite(rowTime)) {
      const row = cues.findIndex((c) => c.startSec === rowTime);
      return contextAround(cues, row, row, sentence);
    }
    const shown = computeDisplaySegments();
    const indexOf = (s) => (s?.id == null ? -1 : cues.findIndex((c) => c.id === s.id));
    return contextAround(cues, indexOf(shown[0]), indexOf(shown.at(-1)), sentence);
  }

  // "Explain with AI" (on demand: the video is already paused).
  async function explainWordCard() {
    const card = state.wordCard;
    if (!aiOn() || card?.status !== 'ready' || card.ai) return;
    const seq = wordCardSeq;
    const { lang, target, entries } = card.result;
    const { before, after } = cardContext;
    const experimental = wordAi.isExperimental(lang, target);
    patchWordCard(seq, { ai: { status: 'loading', experimental, note: '' } });
    const ai = await wordAi.explain({ word: card.word, lemma: entries[0]?.lemma || '', sentence: card.sentence, before, after, lang, target, dict: entries[0], signal: wordAiAbort?.signal },
      (note) => patchWordCard(seq, { ai: { status: 'loading', experimental, note } }));
    const done = ai || { status: 'unavailable', experimental };
    // Saved before the AI finished (card maybe closed since): re-save, the store fills an empty ai.
    const w = savedWord;
    if (done.status === 'ready' && w?.seq === seq && !w.entry.ai) {
      w.entry = { ...w.entry, ai: done };
      w.sent.then((res) => res?.ok && sendRuntimeMessage({ type: 'WORD_SAVE', entry: w.entry }));
    } else if (done.status === 'ready' && w?.seq !== seq && card.saved?.id) {
      // Saved on an earlier card, without notes: attach these to that entry.
      sendRuntimeMessage({ type: 'WORD_AI_NOTES', id: card.saved.id, ai: done, sentence: card.sentence });
    }
    patchWordCard(seq, { ai: done });
  }

  // Background AI notes (setting wordAiBackgroundNotes, experimental): words saved on this page without
  // notes get them one at a time, only while transcription is comfortably ahead; a note in progress is
  // aborted (and retried later) when it falls behind or a word card opens. Timings: "[SubDat AI]" logs.
  // ponytail: the "healthy" thresholds are guesses until benchmarked (popup "Test AI on this machine"
  // measures the real slowdown): lookahead lead >= 70 % of its delay, buffer >= 30 s transcribed past the
  // playhead, live chunks >= 2x real time; replaying a cache needs no transcription. Upgrade: SW speedStats trend.
  const AI_MIN_LOOKAHEAD_LEAD = 0.7;
  const AI_MIN_BUFFER_LEAD_SEC = 30;
  const AI_MIN_LIVE_SPEED = 2; // SLOW_CHUNK_SPEED in the service worker
  let bgNote = null; // AbortController of the note being written
  let bgNotesIdleUntil = 0; // nothing to do: look again after this, or when the saved words change
  const bgNotesFailed = new Set();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.savedWords) bgNotesIdleUntil = 0;
  });

  function transcriptionHealthy() {
    const t = boundVideo?.currentTime;
    if (!Number.isFinite(t)) return false;
    if (state.lookaheadViewer) {
      return !state.lookaheadBuffering && state.lookaheadLeadTime - t >= AI_MIN_LOOKAHEAD_LEAD * (state.lookaheadDelaySec || 10);
    }
    if (state.msePreload) return state.coveredRanges.some(([a, b]) => t >= a - RANGE_TOLERANCE_SEC && b - t >= AI_MIN_BUFFER_LEAD_SEC);
    if (state.cacheOnly || state.usingCache) return true;
    return state.chunkSpeed >= AI_MIN_LIVE_SPEED;
  }

  async function backgroundNotesTick() {
    const ok = aiOn() && state.settings.wordAiBackgroundNotes && state.visible && !state.wordCard && transcriptionHealthy();
    if (bgNote) {
      if (!ok) bgNote.abort();
      return;
    }
    if (!ok || Date.now() < bgNotesIdleUntil) return;
    bgNote = new AbortController(); // claims the slot during the storage read
    const ctrl = bgNote;
    let list = [];
    try {
      list = (await chrome.storage.local.get('savedWords')).savedWords || [];
    } catch {
      // Extension reloaded
    }
    const here = (e) => (e.contexts || [e]).filter((c) => c.filmKey && c.filmKey === state.mediaKey);
    const w = list.find((e) => e.ai?.status !== 'ready' && !bgNotesFailed.has(e.id) && here(e).length);
    if (!w || ctrl.signal.aborted) {
      if (!w) bgNotesIdleUntil = Date.now() + 60000;
      bgNote = null;
      return;
    }
    const c = here(w).at(-1);
    const t0 = performance.now();
    const ai = await wordAi.explain({
      word: c.word || w.lemma, lemma: w.lemmaSource === 'none' ? '' : w.lemma, sentence: c.sentence,
      lang: w.lang, target: w.target, dict: w, signal: ctrl.signal
    });
    bgNote = null;
    wordAi.log('background note', w.lemma, Math.round(performance.now() - t0), 'ms', ctrl.signal.aborted ? 'paused (retried later)' : ai?.status ?? 'model unavailable');
    if (ctrl.signal.aborted) return;
    if (ai?.status === 'ready') sendRuntimeMessage({ type: 'WORD_AI_NOTES', id: w.id, ai, sentence: c.sentence });
    else bgNotesFailed.add(w.id);
    if (!ai) bgNotesIdleUntil = Date.now() + 600000; // model not usable here
  }

  // page: { key, title, lang } for a word of the web page's text (no video, no frames), else null.
  async function openWordCard(word, sentence, page = null, overrideTime = null) {
    if (!state.settings.wordLookupEnabled || typeof word !== 'string' || !word) return;
    stopWordAi();
    wordAiAbort = new AbortController();
    const seq = ++wordCardSeq;
    const video = page ? null : boundVideo || findActiveVideo();
    if (!pausedForWordCard && video && !video.paused) {
      video.pause();
      pausedForWordCard = video;
    }
    const time = Number.isFinite(overrideTime)
      ? overrideTime
      : (video && Number.isFinite(video.currentTime) ? video.currentTime : null);
    lookupShots = { seq, list: video && video === boundVideo ? wordShots(time) : [] };
    state.wordCard = {
      word, sentence: (page || Number.isFinite(overrideTime)) ? sentence : wordSentence(word, sentence || ''), time, status: 'loading', error: null, result: null, saveState: 'idle',
      canExplain: false, picking: '', saved: null, ai: null, page
    };
    // A web page's own text has nothing to do with the subtitles that may be running on it.
    cardContext = page ? { before: '', after: '' } : wordContext(state.wordCard.sentence, overrideTime);
    scheduleRender();
    markSavedWord(seq, { word });
    const result = await requestWordLookup(seq);
    if (seq !== wordCardSeq || !state.wordCard) return;
    state.wordCard = result
      ? { ...state.wordCard, status: 'ready', result }
      : { ...state.wordCard, status: 'error', error: i18n.t('card_lookup_failed') };
    scheduleRender();
    if (!result) return;
    markSavedWord(seq, { word, lemma: result.entries?.[0]?.lemma, lang: result.lang, target: result.target });
    if (!aiOn()) return;
    wordAi.usable(result.lang, result.target).then((ok) => patchWordCard(seq, { canExplain: ok }));
    if (result.ambiguous) await chooseWordUnit(seq);
    pickWordMeaning(seq);
  }

  function closeWordCard() {
    if (state.wordCard?.saveState !== 'saved') stopWordAi(); // a saved card's AI still lands in the store
    wordCardSeq++;
    state.wordCard = null;
    scheduleRender();
    const video = pausedForWordCard;
    pausedForWordCard = null;
    if (video?.paused) safePlayVideo(video);
  }

  // Saves the first (primary) entry of the lookup, picked by the AI when it answered in time (a word
  // saved before gets this line as a new context). No dictionary entry: the clicked word is the lemma.
  async function saveWordCard() {
    const card = state.wordCard;
    const entry = card?.result?.entries?.[0];
    if (card?.status !== 'ready' || card.saveState === 'saving' || card.saveState === 'saved') return;
    const seq = wordCardSeq;
    state.wordCard = { ...card, saveState: 'saving' };
    scheduleRender();
    savedWord = {
      seq,
      entry: {
        word: card.result.word || card.word,
        lang: card.result.lang,
        target: card.result.target,
        lemma: entry?.lemma || card.word,
        ...(entry ? {} : { lemmaSource: 'none' }), // the Words page's "Add AI notes" asks the model for the lemma
        pos: entry?.pos || '',
        formNote: entry?.formNote || '',
        ...(entry ? { grammar: entry.grammar || null } : {}), // no entry: looked up at export, after the AI lemma
        ...(card.result.unit?.kind ? { kind: card.result.unit.kind } : {}), // separable / phrasal / pronominal
        translations: (entry?.translations || []).map((t) => t.text),
        definitions: (entry?.definitions || []).map((d) => d.text),
        sentence: card.sentence,
        time: card.time,
        mediaKey: card.page ? card.page.key : deriveMediaKey(),
        filmTitle: card.page ? card.page.title : rawFilmTitle(), // cleaned by the service worker; the Words page's "Add AI notes" refines it
        ai: state.wordCard?.ai?.status === 'ready' && !state.wordCard.ai.fromSaved ? state.wordCard.ai : null
      }
    };
    const images = card.page ? {} : filmImages(savedWord.entry.mediaKey); // not kept in savedWord (re-sent on its own)
    if (!card.page) images.wordFrames = lookupShots.seq === seq ? lookupShots.list : [];
    savedWord.sent = chrome.runtime.sendMessage({ type: 'WORD_SAVE', entry: { ...savedWord.entry, ...images } }).catch(() => null);
    const res = await savedWord.sent;
    if (seq !== wordCardSeq || !state.wordCard) return;
    state.wordCard = { ...state.wordCard, saveState: res?.ok ? 'saved' : 'error' };
    scheduleRender();
  }


  // The selected word (or short phrase) of the page, or the word at a collapsed selection (a caret),
  // and the sentence it is in, from the text of the block around it; null without a selection.
  // Long "sentences" (no punctuation) are cut around the word.
  const SENTENCE_MAX = 300;
  function selectionLookup() {
    const sel = window.getSelection();
    let picked = sel?.toString().replace(/\s+/g, ' ').trim() || '';
    if (!sel?.rangeCount || (!picked && !sel.isCollapsed) || picked.length > 60) return null;
    const range = sel.getRangeAt(0);
    let block = range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement : range.startContainer;
    while (block?.parentElement && block !== document.body && getComputedStyle(block).display.startsWith('inline')) block = block.parentElement;
    if (!block) return null;
    const before = document.createRange();
    before.setStart(block, 0);
    before.setEnd(range.startContainer, range.startOffset);
    const text = block.textContent;
    let offset = before.toString().length;
    while (offset < text.length && /\s/.test(text[offset])) offset++; // a double-click may take the space before
    if (!picked) picked = pickWord(text, offset)?.word || '';
    if (!picked) return null;
    // "l'amour" selected whole: the lookup wants "amour" (pickWord's elision rule, on its last letter).
    const word = picked.includes(' ') ? picked : pickWord(picked, picked.length - 1)?.word || picked;
    const sentence = (pickWord(text, offset)?.sentence || picked).replace(/\s+/g, ' ');
    if (sentence.length <= SENTENCE_MAX) return { word, sentence };
    const from = Math.max(0, Math.min(sentence.indexOf(word) - SENTENCE_MAX / 2, sentence.length - SENTENCE_MAX));
    const end = from + SENTENCE_MAX;
    let cut = sentence.slice(from, end);
    if (from) cut = `…${cut.replace(/^\S*\s/, '')}`;
    if (end < sentence.length) cut = `${cut.replace(/\s\S*$/, '')}…`;
    return { word, sentence: cut };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) return;

    if (message.type === 'PAGE_WORD_LOOKUP') {
      if (!state.visible) normalizeSettings(message.settings); // captions running: they have the settings
      const hit = selectionLookup();
      const page = { key: `page:${location.hostname}${location.pathname}`, title: document.title || location.hostname, lang: (document.documentElement.lang || '').slice(0, 2).toLowerCase() };
      if (hit) openWordCard(hit.word, hit.sentence, page);
      sendResponse({ ok: Boolean(hit) });
      return;
    }

    if (message.type === 'FULLSCREEN_RENDERER_STATE') {
      remoteFullscreen = Boolean(message.active);
      lastRelayedModel = '';
      renderNow();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'RENDERER_ACTION' && message.action) {
      handleRendererAction(message.action);
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'PROBE_MEDIA_INFO') {
      (async () => {
        const pickMseSource = () => {
          const active = (boundVideo && boundVideo.isConnected ? boundVideo : null) || findActiveVideo();
          if (!active) return null;
          if (active === remoteVideo) {
            return remoteRank(remoteVideo) >= 1 ? remoteVideo.sourceWindow : null;
          }
          return active.ownerDocument?.defaultView || window;
        };
        const [mseStatus, audioStatus] = await Promise.all([
          probeMseStatus(250, pickMseSource),
          probeAudioLanguage(200)
        ]);
        const video = (boundVideo && boundVideo.isConnected ? boundVideo : null) || findActiveVideo();
        const hasVideo = Boolean(video);
        const mediaKey = deriveMediaKey(window.location.href, hasVideo);
        const currentTime = video && Number.isFinite(video.currentTime) ? video.currentTime : null;
        const duration = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
        const hasDrm = hasDrmOnPage() || Boolean(mseStatus.encrypted);
        const isAudioOnly = isAudioOnlyMedia(video, mseStatus);
        const audioLanguage = audioStatus.language || (!hasDrm ? mseStatus.audioLanguage : null) || null;
        const audioLanguageLabel = audioStatus.label || (audioLanguage ? String(audioLanguage) : '');
        if (audioLanguage) {
          state.audioLanguage = audioLanguage;
          state.audioLanguageLabel = audioLanguageLabel;
          state.audioLanguageSource = audioStatus.sourceName || '';
          state.audioLanguageTrackId = audioStatus.trackId || '';
        }
        const plainFileSrc = !mseStatus.available && !hasDrm ? plainFileMediaSrc(video) : '';
        sendResponse({
          ok: true,
          mediaKey,
          currentTime,
          duration,
          hasVideo,
          isAudioOnly,
          isPlainFile: Boolean(plainFileSrc),
          plainFileSrc,
          hasDrm,
          mseHookInstalled: Boolean(mseStatus.hookInstalled),
          mseAvailable: Boolean(mseStatus.available) && !hasDrm,
          mseBufferedCount: mseStatus.bufferedCount || 0,
          isLive: Boolean(mseStatus.live),
          liveBehindSec: mseStatus.liveBehindSec ?? null,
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
        if (state.mediaKey && message.mediaKey !== state.mediaKey) {
          state.transcriptMode = false;
        }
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
      const wasTranscriptReady = isTranscriptReady();
      const wasTimedWords = state.hasCachedTimedWords;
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
      if ((!wasDrm && state.drmMode) || wasTranscriptReady !== isTranscriptReady() || wasTimedWords !== state.hasCachedTimedWords || state.transcriptMode) {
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
      if (sub.latencyMs > 0 && sub.audioSec > 0) state.chunkSpeed = (sub.audioSec * 1000) / sub.latencyMs; // x real time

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
      state.speakerEpoch += 1;
      state.announcedFinalIds.clear();
      state.pendingAnnouncements = [];
      clearAutoClearTimer();
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'OVERLAY_HIDE') {
      state.visible = false;
      state.wordCard = null;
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
      state.speakerEpoch += 1;
      state.announcedFinalIds.clear();
      state.pendingAnnouncements = [];
      clearAutoClearTimer();
      stopVideoMonitoring();
      scheduleRender();
      sendResponse({ ok: true });
    }
  });
})();
