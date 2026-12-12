/**
 * RTSubs Lookahead Lead-Tab Controller (content script).
 * Runs inside the muted lead tab during Lookahead (Studio Delay) mode:
 * - Shrinks <video> elements to 12x12 (opacity: 0.01, never display: none) so
 *   ABR streaming players drop to the lowest video bitrate while keeping audio.
 * - Runs playback at 2x speed with preservesPitch = false so the AudioWorklet
 *   can resample cleanly back to 1x 16 kHz PCM and build the buffer in ~5 s.
 * - Renders a full-page white Shadow DOM service cover so the tab is clearly
 *   identified as an RTSubs service tab.
 * - Streams LEAD_MEDIA_SYNC updates (~500 ms + playback events) to align ASR
 *   timestamps cleanly to the lead tab's video.currentTime.
 * - Executes LEAD_CONTROL commands (init, seek, pause, play, restore).
 */
(() => {
  if (window.__rtsubsLeadInstalled) return;
  window.__rtsubsLeadInstalled = true;

  const STYLE_ID = 'rtsubs-lead-style';
  const BANNER_HOST_ID = 'rtsubs-lead-banner-host';
  const SYNC_THROTTLE_MS = 500;
  const WATCHDOG_MS = 500;
  const MUTATION_DEBOUNCE_MS = 250;
  const MAX_RATE_RETRIES_PER_SEC = 3;
  const DRM_KEEPALIVE_INTERVAL_MS = 20000;

  const SHRINK_CSS = `
    video {
      position: fixed !important;
      inset-block-end: 8px !important;
      inset-inline-end: 8px !important;
      width: 12px !important;
      height: 12px !important;
      min-width: 12px !important;
      min-height: 12px !important;
      max-width: 12px !important;
      max-height: 12px !important;
      opacity: 0.01 !important;
      pointer-events: none !important;
      z-index: 0 !important;
    }
  `;

  const injectedStyles = new Set();
  let bannerHostEl = null;
  let coverTitleEl = null;
  let coverSubtitleEl = null;
  let coverStatusEl = null;
  let statusRafId = null;
  let leadDelaySec = 10;
  let targetPlaybackRate = 3.0;
  let didFallbackSpeed = false;
  let bufferOnlyMode = false;
  let pausedByThrottle = false;
  let endedNotified = false;
  let rateRetryWindowStart = 0;
  let rateRetryCount = 0;
  let stallTimer = null;
  let boundVideo = null;
  let videoHandlers = null;
  let domObserver = null;
  let mutationTimer = null;
  let watchdogTimer = null;
  let lastSyncAt = 0;
  let pendingSeek = null; // { time, attempts, lastAttemptAt, maxAttempts }
  let pendingPlay = false;
  let restored = false;
  let drmMode = false;
  let drmKeepalivePort = null;
  let drmKeepaliveTimer = null;
  let detectedAudioLanguage = null;
  let detectedAudioLanguageLabel = '';
  let detectedAudioTrackId = '';
  let audioLangProbeSeq = 0;
  const audioLangProbePending = new Map();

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

  function refreshAudioLanguageAndSync() {
    probeAudioLanguage(200).then((res) => {
      if (restored || !res || !res.language) return;
      const changed =
        res.language !== detectedAudioLanguage ||
        (res.trackId || '') !== detectedAudioTrackId;
      detectedAudioLanguage = res.language;
      detectedAudioLanguageLabel = res.label || '';
      detectedAudioTrackId = res.trackId || '';
      if (changed && boundVideo && boundVideo.isConnected) {
        sendLeadSync(boundVideo, true);
      }
    });
  }

  function onWindowAudioLangMessage(event) {
    if (event.source !== window || !event.data || event.data.source !== 'rtsubs-audio-lang') return;
    const msg = event.data;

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
      if (nextLang !== detectedAudioLanguage || nextTrackId !== detectedAudioTrackId) {
        detectedAudioLanguage = nextLang;
        detectedAudioLanguageLabel = typeof msg.label === 'string' ? msg.label : '';
        detectedAudioTrackId = nextTrackId;
        if (boundVideo && boundVideo.isConnected && !restored) {
          sendLeadSync(boundVideo, true);
        }
      }
    }
  }

  window.addEventListener('message', onWindowAudioLangMessage);

  function hasDrmVideo(video = boundVideo) {
    return Boolean(video && video.mediaKeys != null);
  }

  function startDrmKeepalive() {
    if (restored || drmKeepalivePort) return;
    if (!drmMode && !hasDrmVideo()) return;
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
        if (restored || !drmKeepalivePort) return;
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

  async function sendRuntimeMessage(message) {
    try {
      await chrome.runtime.sendMessage(message);
    } catch {
      // Ignore when service worker is unavailable or restarting
    }
  }

  async function safePlay(video) {
    if (!video || !video.isConnected) return;
    try {
      await video.play();
    } catch {
      // Ignore autoplay restriction or transient play interruption
    }
  }

  function injectShrinkStyleIntoRoot(root) {
    if (!root || restored) return;
    const container =
      root === document
        ? (document.head || document.documentElement)
        : root;
    if (!container || typeof container.querySelector !== 'function') return;

    const existing = container.querySelector(`#${STYLE_ID}`);
    if (existing) {
      injectedStyles.add(existing);
      return;
    }

    const styleEl = document.createElement('style');
    styleEl.id = STYLE_ID;
    styleEl.textContent = SHRINK_CSS;
    container.appendChild(styleEl);
    injectedStyles.add(styleEl);
  }

  function clampPlaybackRate(rate) {
    const parsed = Number(rate);
    if (!Number.isFinite(parsed) || parsed <= 0) return 3.0;
    return Math.max(0.5, Math.min(3.0, parsed));
  }

  function clearStallTimer() {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  }

  function fallbackTo2x(video) {
    if (targetPlaybackRate <= 2.0 || restored) return;
    targetPlaybackRate = 2.0;
    didFallbackSpeed = true;
    rateRetryCount = 0;
    clearStallTimer();
    updateBannerText();
    if (video && video.isConnected) {
      applyLeadPlaybackSettings(video);
      sendLeadSync(video, true);
    }
  }

  function scheduleStallCheck(video) {
    if (restored || targetPlaybackRate <= 2.0 || stallTimer) return;
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (restored || boundVideo !== video || !video || !video.isConnected) return;
      if (!video.paused && targetPlaybackRate > 2.0) {
        fallbackTo2x(video);
      }
    }, 2500);
  }

  function formatSpeedLabel(rate) {
    const rounded = Math.round(rate * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}` : rounded.toFixed(1);
  }

  function formatClockTime(sec) {
    const total = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    const mm = String(minutes).padStart(2, '0');
    const ss = String(seconds).padStart(2, '0');
    return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function applyLeadPlaybackSettings(video) {
    if (!video || !video.isConnected || restored) return;
    try {
      if ('preservesPitch' in video) video.preservesPitch = false;
      if ('webkitPreservesPitch' in video) video.webkitPreservesPitch = false;
      if ('mozPreservesPitch' in video) video.mozPreservesPitch = false;
      if (Math.abs(video.playbackRate - targetPlaybackRate) > 0.01) {
        video.playbackRate = targetPlaybackRate;
      }
      // If the browser/player immediately clamped 3x below 2.6x, step down cleanly to 2x
      if (targetPlaybackRate > 2.0 && video.playbackRate < 2.6) {
        targetPlaybackRate = 2.0;
        didFallbackSpeed = true;
        if (Math.abs(video.playbackRate - 2.0) > 0.01) {
          video.playbackRate = 2.0;
        }
        updateBannerText();
      }
    } catch {
      if (targetPlaybackRate > 2.0) {
        targetPlaybackRate = 2.0;
        didFallbackSpeed = true;
        try {
          video.playbackRate = 2.0;
        } catch {
          // Ignore further restrictions
        }
        updateBannerText();
      }
    }
  }

  function guardedReapplyPlaybackSettings(video) {
    if (!video || !video.isConnected || restored) return;
    const pitchPreserved =
      ('preservesPitch' in video && video.preservesPitch !== false) ||
      ('webkitPreservesPitch' in video && video.webkitPreservesPitch !== false) ||
      ('mozPreservesPitch' in video && video.mozPreservesPitch !== false);
    const rateMismatch = Math.abs(video.playbackRate - targetPlaybackRate) > 0.01;
    if (!pitchPreserved && !rateMismatch) return;

    const now = performance.now();
    if (now - rateRetryWindowStart >= 1000) {
      rateRetryWindowStart = now;
      rateRetryCount = 0;
    }
    if (rateRetryCount >= MAX_RATE_RETRIES_PER_SEC) {
      // Player repeatedly fought 3x: cleanly fall back to 2x
      if (targetPlaybackRate > 2.0) {
        fallbackTo2x(video);
      }
      return;
    }
    rateRetryCount += 1;
    applyLeadPlaybackSettings(video);
  }

  function ensureBanner() {
    if (restored) return;
    if (bannerHostEl && document.contains(bannerHostEl)) {
      updateBannerText();
      return;
    }

    const existing = document.getElementById(BANNER_HOST_ID);
    if (existing) existing.remove();

    bannerHostEl = document.createElement('div');
    bannerHostEl.id = BANNER_HOST_ID;
    Object.assign(bannerHostEl.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483647'
    });

    const shadow = bannerHostEl.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          font-family: system-ui, -apple-system, sans-serif;
        }
        .cover {
          position: fixed;
          inset: 0;
          background: #ffffff;
          color: #0f172a;
          z-index: 2147483647;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 10px;
          font-family: system-ui, -apple-system, sans-serif;
          text-align: center;
          padding: 24px;
          box-sizing: border-box;
        }
        .title {
          margin: 0;
          font-size: 22px;
          font-weight: 600;
          line-height: 1.3;
          letter-spacing: -0.01em;
          color: #0f172a;
        }
        .subtitle {
          margin: 0;
          max-width: 520px;
          font-size: 14px;
          font-weight: 400;
          line-height: 1.5;
          color: #475569;
        }
        .status-line {
          margin: 6px 0 0;
          padding: 6px 14px;
          border-radius: 999px;
          background: #f1f5f9;
          color: #0f766e;
          font-size: 13px;
          font-weight: 500;
          font-variant-numeric: tabular-nums;
          line-height: 1.4;
        }
      </style>
      <div class="cover" role="status" aria-live="polite">
        <h1 class="title">This is a service tab for RTSubs</h1>
        <p class="subtitle"></p>
        <p class="status-line"></p>
      </div>
    `;

    coverTitleEl = shadow.querySelector('.title');
    coverSubtitleEl = shadow.querySelector('.subtitle');
    coverStatusEl = shadow.querySelector('.status-line');
    updateBannerText();
    (document.documentElement || document.body)?.appendChild(bannerHostEl);
    startStatusLoop();
  }

  function updateBannerText() {
    if (coverTitleEl) {
      coverTitleEl.textContent = bufferOnlyMode
        ? 'RTSubs — Buffering subtitles'
        : 'This is a service tab for RTSubs';
    }
    if (coverSubtitleEl) {
      const speedText = formatSpeedLabel(targetPlaybackRate);
      coverSubtitleEl.textContent = bufferOnlyMode
        ? `Pre-transcribing audio at ${speedText}× speed for session replay. Leave this tab open — audio is muted here and restores automatically when done.`
        : `Transcribing audio ahead at ${speedText}× speed for your main viewing tab. Keep this tab open — audio is muted here.`;
    }
    if (!coverStatusEl) return;

    const video = boundVideo && boundVideo.isConnected ? boundVideo : null;
    if (!video) {
      coverStatusEl.textContent = 'Waiting for video...';
      return;
    }

    const clock = formatClockTime(video.currentTime);
    const hasDuration = Number.isFinite(video.duration) && video.duration > 0;
    const progressSuffix = hasDuration
      ? ` / ${formatClockTime(video.duration)} (${Math.min(100, Math.round((video.currentTime / video.duration) * 100))}%)`
      : '';

    if (endedNotified) {
      coverStatusEl.textContent = `Completed · ${clock}${progressSuffix}`;
    } else if (video.paused) {
      coverStatusEl.textContent = pausedByThrottle && !bufferOnlyMode
        ? `Paused (buffer full) · ${clock}`
        : `Paused · ${clock}${progressSuffix}`;
    } else {
      const rate =
        Number.isFinite(video.playbackRate) && video.playbackRate > 0
          ? video.playbackRate
          : targetPlaybackRate;
      const prefix = didFallbackSpeed
        ? 'Fallback'
        : bufferOnlyMode
          ? 'Buffering'
          : 'Active';
      coverStatusEl.textContent = `${prefix} · ${rate.toFixed(1)}× · ${clock}${progressSuffix}`;
    }
  }

  function startStatusLoop() {
    if (restored || statusRafId !== null || typeof requestAnimationFrame !== 'function') return;
    const tick = () => {
      statusRafId = null;
      if (restored) return;
      updateBannerText();
      statusRafId = requestAnimationFrame(tick);
    };
    statusRafId = requestAnimationFrame(tick);
  }

  function collectVideos(root, results = [], depth = 0) {
    if (!root || depth > 8) return results;

    if (typeof root.querySelectorAll === 'function') {
      const directVideos = root.querySelectorAll('video');
      for (let i = 0; i < directVideos.length; i += 1) {
        const v = directVideos[i];
        if (v && v.isConnected) results.push(v);
      }

      const elements = root.querySelectorAll('*');
      for (let i = 0; i < elements.length; i += 1) {
        const el = elements[i];
        if (!el || el.id === BANNER_HOST_ID || el.id === 'rtsubs-overlay-host') continue;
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
        if (!el || el.id === BANNER_HOST_ID || !el.shadowRoot) continue;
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
    let bestReady = null;
    let bestFallback = null;

    for (const v of videos) {
      if (!v.paused && v.readyState >= 2) {
        if (!bestPlaying || (v.currentTime || 0) >= (bestPlaying.currentTime || 0)) {
          bestPlaying = v;
        }
      }
      if (v.readyState >= 1) {
        if (!bestReady || (v.duration || 0) >= (bestReady.duration || 0)) {
          bestReady = v;
        }
      }
      if (!bestFallback) {
        bestFallback = v;
      }
    }

    return bestPlaying || bestReady || bestFallback;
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

  function clampToSeekable(video, targetTime) {
    let clamped = Math.max(0, Number.isFinite(targetTime) ? targetTime : 0);
    try {
      const seekable = video.seekable;
      if (seekable && seekable.length > 0) {
        const minT = seekable.start(0);
        const maxT = seekable.end(seekable.length - 1);
        if (Number.isFinite(minT) && clamped < minT) clamped = minT;
        if (Number.isFinite(maxT) && maxT > minT && clamped > maxT) clamped = Math.max(minT, maxT - 0.5);
      } else if (Number.isFinite(video.duration) && video.duration > 1 && clamped > video.duration) {
        clamped = Math.max(0, video.duration - 0.5);
      }
    } catch {
      // Ignore seekable read errors
    }
    return clamped;
  }

  function startPendingSeek(video, targetTime, maxAttempts = 10) {
    if (!Number.isFinite(targetTime) || targetTime < 0) return;
    pendingSeek = {
      time: Math.max(0, targetTime),
      attempts: 0,
      lastAttemptAt: 0,
      maxAttempts
    };
    if (video && video.isConnected && video.readyState >= 1) {
      drivePendingSeek(video);
    }
  }

  function drivePendingSeek(video) {
    if (!pendingSeek || !video || !video.isConnected || restored || video.readyState < 1) {
      return false;
    }

    const target = clampToSeekable(video, pendingSeek.time);
    const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    if (Math.abs(cur - target) <= 2.5) {
      pendingSeek = null;
      applyLeadPlaybackSettings(video);
      if (pendingPlay && video.paused) {
        safePlay(video);
      }
      return true;
    }

    if (video.seeking) {
      return false;
    }

    const now = performance.now();
    if (pendingSeek.attempts >= pendingSeek.maxAttempts) {
      pendingSeek = null;
      return false;
    }
    if (pendingSeek.attempts > 0 && now - pendingSeek.lastAttemptAt < 450) {
      return false;
    }

    pendingSeek.attempts += 1;
    pendingSeek.lastAttemptAt = now;
    try {
      if (pendingSeek.attempts % 2 === 0 && typeof video.fastSeek === 'function') {
        video.fastSeek(target);
      } else {
        video.currentTime = target;
      }
    } catch {
      // Will retry on next watchdog tick
    }
    return false;
  }

  function applyPendingControls(video) {
    if (!video || !video.isConnected || restored) return;

    if (pendingSeek !== null && video.readyState >= 1) {
      drivePendingSeek(video);
    }

    if (pendingPlay && video.readyState >= 1) {
      if (video.paused) {
        safePlay(video);
      } else {
        pendingPlay = false;
      }
    }
  }

  function sendLeadSync(video, force = false) {
    if (!video || !video.isConnected || restored) return;
    const now = performance.now();
    if (!force && now - lastSyncAt < SYNC_THROTTLE_MS) return;

    const currentTime = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
    // Do not report stale pre-seek timestamps while a programmatic seek is still in flight
    if (
      video.seeking ||
      (pendingSeek !== null && Math.abs(currentTime - clampToSeekable(video, pendingSeek.time)) > 2.5)
    ) {
      updateBannerText();
      return;
    }
    lastSyncAt = now;

    const mediaKey = deriveMediaKey(window.location.href, true);
    const actualPlaybackRate =
      Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1;
    const preservesPitch = Boolean(video.preservesPitch ?? video.webkitPreservesPitch ?? true);
    const captureSpeed =
      (video.preservesPitch === false || video.webkitPreservesPitch === false)
        ? actualPlaybackRate
        : 1.0;
    const duration = Number.isFinite(video.duration) ? video.duration : null;
    const hasDrm = Boolean(video.mediaKeys != null);
    if (hasDrm) {
      drmMode = true;
      startDrmKeepalive();
    }

    updateBannerText();

    sendRuntimeMessage({
      type: 'LEAD_MEDIA_SYNC',
      mediaKey,
      currentTime,
      paused: Boolean(video.paused),
      playbackRate: actualPlaybackRate,
      actualPlaybackRate,
      preservesPitch,
      captureSpeed,
      duration,
      hasDrm,
      audioLanguage: detectedAudioLanguage || null,
      audioLanguageLabel: detectedAudioLanguageLabel || ''
    });

    if (
      bufferOnlyMode &&
      !endedNotified &&
      duration !== null &&
      duration > 10 &&
      currentTime >= duration - 2.0
    ) {
      notifyLeadEnded(video);
    }
  }

  function notifyLeadEnded(video) {
    if (endedNotified || restored) return;
    endedNotified = true;
    updateBannerText();
    if (video && !video.paused) {
      try {
        video.pause();
      } catch {
        // Ignore
      }
    }
    const mediaKey = deriveMediaKey(window.location.href, true);
    const currentTime = video && Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
    const duration = video && Number.isFinite(video.duration) ? video.duration : null;
    sendRuntimeMessage({
      type: 'LEAD_MEDIA_ENDED',
      mediaKey,
      currentTime,
      duration,
      hasDrm: Boolean(video && video.mediaKeys != null)
    });
  }

  function detachVideo() {
    if (boundVideo && videoHandlers) {
      boundVideo.removeEventListener('play', videoHandlers.onPlay);
      boundVideo.removeEventListener('pause', videoHandlers.onPause);
      boundVideo.removeEventListener('seeked', videoHandlers.onSeeked);
      boundVideo.removeEventListener('ratechange', videoHandlers.onRateChange);
      boundVideo.removeEventListener('timeupdate', videoHandlers.onTimeUpdate);
      boundVideo.removeEventListener('loadedmetadata', videoHandlers.onReady);
      boundVideo.removeEventListener('canplay', videoHandlers.onReady);
      boundVideo.removeEventListener('waiting', videoHandlers.onWaiting);
      boundVideo.removeEventListener('stalled', videoHandlers.onWaiting);
      boundVideo.removeEventListener('playing', videoHandlers.onPlaying);
      boundVideo.removeEventListener('ended', videoHandlers.onEnded);
    }
    clearStallTimer();
    boundVideo = null;
    videoHandlers = null;
  }

  function attachVideo(video) {
    if (boundVideo === video) return;
    detachVideo();
    if (!video || restored) return;

    boundVideo = video;
    const rootNode = typeof video.getRootNode === 'function' ? video.getRootNode() : null;
    if (rootNode && rootNode !== document) {
      injectShrinkStyleIntoRoot(rootNode);
    }

    const handlers = {
      onPlay: () => {
        if (boundVideo !== video || restored) return;
        pendingPlay = false;
        applyLeadPlaybackSettings(video);
        sendLeadSync(video, true);
      },
      onPause: () => {
        if (boundVideo !== video || restored) return;
        sendLeadSync(video, true);
      },
      onSeeked: () => {
        if (boundVideo !== video || restored) return;
        drivePendingSeek(video);
        applyLeadPlaybackSettings(video);
        sendLeadSync(video, true);
      },
      onRateChange: () => {
        if (boundVideo !== video || restored) return;
        guardedReapplyPlaybackSettings(video);
        sendLeadSync(video, true);
      },
      onTimeUpdate: () => {
        if (boundVideo !== video || restored) return;
        sendLeadSync(video, false);
      },
      onReady: () => {
        if (boundVideo !== video || restored) return;
        applyLeadPlaybackSettings(video);
        applyPendingControls(video);
        sendLeadSync(video, true);
      },
      onWaiting: () => {
        if (boundVideo !== video || restored) return;
        scheduleStallCheck(video);
      },
      onPlaying: () => {
        if (boundVideo !== video || restored) return;
        clearStallTimer();
      },
      onEnded: () => {
        if (boundVideo !== video || restored) return;
        if (bufferOnlyMode) {
          notifyLeadEnded(video);
        } else {
          sendLeadSync(video, true);
        }
      }
    };

    videoHandlers = handlers;
    video.addEventListener('play', handlers.onPlay);
    video.addEventListener('pause', handlers.onPause);
    video.addEventListener('seeked', handlers.onSeeked);
    video.addEventListener('ratechange', handlers.onRateChange);
    video.addEventListener('timeupdate', handlers.onTimeUpdate);
    video.addEventListener('loadedmetadata', handlers.onReady);
    video.addEventListener('canplay', handlers.onReady);
    video.addEventListener('waiting', handlers.onWaiting);
    video.addEventListener('stalled', handlers.onWaiting);
    video.addEventListener('playing', handlers.onPlaying);
    video.addEventListener('ended', handlers.onEnded);

    if (drmMode || hasDrmVideo(video)) {
      drmMode = true;
      startDrmKeepalive();
    }

    applyLeadPlaybackSettings(video);
    applyPendingControls(video);
    sendLeadSync(video, true);
    refreshAudioLanguageAndSync();
  }

  function checkVideo() {
    if (restored) return;
    injectShrinkStyleIntoRoot(document);
    ensureBanner();

    const active = findActiveVideo();
    if (active && active !== boundVideo) {
      attachVideo(active);
    } else if (boundVideo && !boundVideo.isConnected) {
      detachVideo();
      if (active) attachVideo(active);
    } else if (boundVideo) {
      applyPendingControls(boundVideo);
      sendLeadSync(boundVideo, false);
    }
  }

  function restoreLeadTab() {
    if (restored) return;
    restored = true;
    drmMode = false;
    pendingSeek = null;
    pendingPlay = false;
    stopDrmKeepalive();

    if (statusRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(statusRafId);
      statusRafId = null;
    }
    clearStallTimer();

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

    const videoToRestore = boundVideo || findActiveVideo();
    detachVideo();
    if (videoToRestore && videoToRestore.isConnected) {
      try {
        if ('preservesPitch' in videoToRestore) videoToRestore.preservesPitch = true;
        if ('webkitPreservesPitch' in videoToRestore) videoToRestore.webkitPreservesPitch = true;
        if ('mozPreservesPitch' in videoToRestore) videoToRestore.mozPreservesPitch = true;
        videoToRestore.playbackRate = 1.0;
      } catch {
        // Ignore playback restore errors
      }
    }

    for (const styleEl of injectedStyles) {
      try {
        styleEl.remove();
      } catch {
        // Ignore
      }
    }
    injectedStyles.clear();

    const leftoverStyle = document.getElementById(STYLE_ID);
    if (leftoverStyle) leftoverStyle.remove();

    if (bannerHostEl) {
      bannerHostEl.remove();
      bannerHostEl = null;
      coverTitleEl = null;
      coverSubtitleEl = null;
      coverStatusEl = null;
    }

    chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    window.removeEventListener('message', onWindowAudioLangMessage);
    window.__rtsubsLeadInstalled = false;
  }

  function onRuntimeMessage(message, _sender, sendResponse) {
    if (!message || message.type !== 'LEAD_CONTROL') return;

    const action = message.action;
    if (action === 'restore') {
      restoreLeadTab();
      sendResponse({ ok: true });
      return;
    }

    if (restored) {
      sendResponse({ ok: false, error: 'Lead controller already restored.' });
      return;
    }

    if (message.drmMode === true) {
      drmMode = true;
    }
    if (typeof message.bufferOnly === 'boolean') {
      bufferOnlyMode = message.bufferOnly;
      updateBannerText();
    }
    if (Number.isFinite(Number(message.leadDelaySec))) {
      leadDelaySec = Math.max(5, Math.min(20, Number(message.leadDelaySec)));
      updateBannerText();
    }
    if (Number.isFinite(Number(message.playbackRate))) {
      targetPlaybackRate = clampPlaybackRate(message.playbackRate);
      updateBannerText();
    }

    const video = boundVideo && boundVideo.isConnected ? boundVideo : findActiveVideo();
    if (video && video !== boundVideo) {
      attachVideo(video);
    }
    if (drmMode || hasDrmVideo(video)) {
      drmMode = true;
      startDrmKeepalive();
    }

    if (action === 'init') {
      endedNotified = false;
      pausedByThrottle = false;
      const targetTime = Number(message.initialTime);
      const wantsPlay = message.autoPlay !== false;
      if (video) {
        applyLeadPlaybackSettings(video);
      }
      if (Number.isFinite(targetTime) && targetTime >= 0) {
        if (!video || video.readyState < 1 || Math.abs((video.currentTime || 0) - targetTime) > 1.2) {
          startPendingSeek(video, targetTime);
        }
      }
      if (wantsPlay) {
        pendingPlay = true;
        if (video && video.readyState >= 1 && video.paused) {
          safePlay(video);
        }
      }
      if (video) {
        sendLeadSync(video, true);
      }
      sendResponse({ ok: true });
      return;
    }

    if (action === 'seek') {
      const targetTime = Number(message.time);
      const wantsPlay = message.autoPlay !== false;
      if (video) {
        applyLeadPlaybackSettings(video);
      }
      if (Number.isFinite(targetTime) && targetTime >= 0) {
        startPendingSeek(video, targetTime);
      }
      if (wantsPlay) {
        pendingPlay = true;
        if (video && video.readyState >= 1) {
          safePlay(video);
        }
      }
      if (video) {
        sendLeadSync(video, true);
      }
      sendResponse({ ok: true });
      return;
    }

    if (action === 'pause') {
      pendingPlay = false;
      pausedByThrottle = !bufferOnlyMode;
      if (video && !video.paused) {
        video.pause();
      }
      if (video) {
        sendLeadSync(video, true);
      }
      sendResponse({ ok: true });
      return;
    }

    if (action === 'setSpeed') {
      if (Number.isFinite(Number(message.playbackRate))) {
        const nextRate = clampPlaybackRate(message.playbackRate);
        if (nextRate < targetPlaybackRate) didFallbackSpeed = true;
        targetPlaybackRate = nextRate;
        clearStallTimer();
        updateBannerText();
        if (video) {
          applyLeadPlaybackSettings(video);
          sendLeadSync(video, true);
        }
      }
      sendResponse({ ok: true });
      return;
    }

    if (action === 'play') {
      pendingPlay = true;
      pausedByThrottle = false;
      if (video) {
        applyLeadPlaybackSettings(video);
        if (video.readyState >= 1) {
          safePlay(video);
        }
        sendLeadSync(video, true);
      }
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: true });
  }

  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  injectShrinkStyleIntoRoot(document);
  ensureBanner();

  if (typeof MutationObserver === 'function' && document.documentElement) {
    domObserver = new MutationObserver(() => {
      if (restored || mutationTimer) return;
      mutationTimer = setTimeout(() => {
        mutationTimer = null;
        checkVideo();
      }, MUTATION_DEBOUNCE_MS);
    });
    domObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  watchdogTimer = setInterval(() => {
    checkVideo();
  }, WATCHDOG_MS);

  checkVideo();
})();
