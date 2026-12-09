/**
 * RTSubs Lookahead Lead-Tab Controller (content script).
 * Runs inside the muted lead tab during Lookahead (Studio Delay) mode:
 * - Shrinks <video> elements to 160x90 (opacity: 0.01, never display: none) so
 *   ABR streaming players drop to the lowest video bitrate while keeping audio.
 * - Shows a minimal Shadow DOM info banner so the user knows not to close it.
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

  const SHRINK_CSS = `
    video {
      position: fixed !important;
      inset-block-end: 8px !important;
      inset-inline-end: 8px !important;
      inline-size: 160px !important;
      block-size: 90px !important;
      min-inline-size: 0 !important;
      min-block-size: 0 !important;
      max-inline-size: 160px !important;
      max-block-size: 90px !important;
      opacity: 0.01 !important;
      pointer-events: none !important;
      z-index: 0 !important;
    }
  `;

  const injectedStyles = new Set();
  let bannerHostEl = null;
  let bannerTextEl = null;
  let leadDelaySec = 10;
  let boundVideo = null;
  let videoHandlers = null;
  let domObserver = null;
  let mutationTimer = null;
  let watchdogTimer = null;
  let lastSyncAt = 0;
  let pendingSeekTime = null;
  let pendingPlay = false;
  let restored = false;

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
      insetBlockStart: '0',
      insetInline: '0',
      zIndex: '2147483647',
      pointerEvents: 'none'
    });

    const shadow = bannerHostEl.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }
        .banner {
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 10px;
          padding-block: 10px;
          padding-inline: 16px;
          background: rgba(15, 23, 42, 0.94);
          color: #f1f5f9;
          border-block-end: 1px solid rgba(45, 212, 191, 0.45);
          font-size: 13px;
          font-weight: 500;
          line-height: 1.4;
          box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
        }
        .dot {
          inline-size: 8px;
          block-size: 8px;
          border-radius: 50%;
          background: #2dd4bf;
          flex-shrink: 0;
        }
      </style>
      <div class="banner" role="status" aria-live="polite">
        <span class="dot" aria-hidden="true"></span>
        <span class="banner-text"></span>
      </div>
    `;

    bannerTextEl = shadow.querySelector('.banner-text');
    updateBannerText();
    (document.documentElement || document.body)?.appendChild(bannerHostEl);
  }

  function updateBannerText() {
    if (!bannerTextEl) return;
    const sec = Math.max(1, Math.round(leadDelaySec || 10));
    bannerTextEl.textContent =
      `RTSubs Lookahead — transcribing ${sec}s ahead for your main viewing tab. Do not close.`;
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

  function applyPendingControls(video) {
    if (!video || !video.isConnected || restored) return;

    if (pendingSeekTime !== null && video.readyState >= 1) {
      const target = Math.max(0, pendingSeekTime);
      pendingSeekTime = null;
      if (Math.abs((video.currentTime || 0) - target) > 1.0) {
        try {
          video.currentTime = target;
        } catch {
          // Ignore seek errors on transient media state
        }
      }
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
    lastSyncAt = now;

    const mediaKey = deriveMediaKey(window.location.href, true);
    const currentTime = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
    const playbackRate =
      Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1;
    const duration = Number.isFinite(video.duration) ? video.duration : null;

    sendRuntimeMessage({
      type: 'LEAD_MEDIA_SYNC',
      mediaKey,
      currentTime,
      paused: Boolean(video.paused),
      playbackRate,
      duration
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
    }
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
        sendLeadSync(video, true);
      },
      onPause: () => {
        if (boundVideo !== video || restored) return;
        sendLeadSync(video, true);
      },
      onSeeked: () => {
        if (boundVideo !== video || restored) return;
        sendLeadSync(video, true);
      },
      onRateChange: () => {
        if (boundVideo !== video || restored) return;
        sendLeadSync(video, true);
      },
      onTimeUpdate: () => {
        if (boundVideo !== video || restored) return;
        sendLeadSync(video, false);
      },
      onReady: () => {
        if (boundVideo !== video || restored) return;
        applyPendingControls(video);
        sendLeadSync(video, true);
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

    applyPendingControls(video);
    sendLeadSync(video, true);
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
    pendingSeekTime = null;
    pendingPlay = false;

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
    detachVideo();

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
      bannerTextEl = null;
    }

    chrome.runtime.onMessage.removeListener(onRuntimeMessage);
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

    if (Number.isFinite(Number(message.leadDelaySec))) {
      leadDelaySec = Math.max(5, Math.min(20, Number(message.leadDelaySec)));
      updateBannerText();
    }

    const video = boundVideo && boundVideo.isConnected ? boundVideo : findActiveVideo();
    if (video && video !== boundVideo) {
      attachVideo(video);
    }

    if (action === 'init') {
      const targetTime = Number(message.initialTime);
      const wantsPlay = message.autoPlay !== false;
      if (Number.isFinite(targetTime) && targetTime >= 0) {
        if (video && video.readyState >= 1) {
          if (Math.abs((video.currentTime || 0) - targetTime) > 1.2) {
            try {
              video.currentTime = targetTime;
            } catch {
              pendingSeekTime = targetTime;
            }
          }
        } else {
          pendingSeekTime = targetTime;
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
      if (Number.isFinite(targetTime) && targetTime >= 0) {
        if (video && video.readyState >= 1) {
          try {
            video.currentTime = targetTime;
          } catch {
            pendingSeekTime = targetTime;
          }
        } else {
          pendingSeekTime = targetTime;
        }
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
      if (video && !video.paused) {
        video.pause();
      }
      if (video) {
        sendLeadSync(video, true);
      }
      sendResponse({ ok: true });
      return;
    }

    if (action === 'play') {
      pendingPlay = true;
      if (video && video.readyState >= 1) {
        safePlay(video);
      }
      if (video) {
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
