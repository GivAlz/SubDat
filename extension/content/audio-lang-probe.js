/**
 * SubDat Audio Track Language Probe (MAIN world, strictly read-only).
 * Reads active audio track metadata from streaming players, HTML5 <video>,
 * or non-DRM MSE init headers and bridges updates to ISOLATED world scripts.
 * Never intercepts or modifies MSE, EME, network requests, or DRM streams.
 */
(() => {
  if (typeof window === 'undefined') return;
  if (window.__subdatAudioLangProbeInstalled) return;
  window.__subdatAudioLangProbeInstalled = true;

  const POLL_INTERVAL_MS = 1200;
  const CLICK_DEBOUNCE_MS = 350;

  const REJECTED_PLACEHOLDERS = new Set([
    '',
    'auto',
    'und',
    'zxx',
    'mul',
    'mis',
    'qaa',
    'default',
    'unknown',
    'original',
    'none',
    'off'
  ]);

  const BCP47_PRIMARY_MAP = {
    iw: 'he',
    in: 'id',
    nb: 'no',
    nn: 'no',
    cmn: 'zh',
    yue: 'zh',
    fil: 'tl'
  };

  const ISO639_2_MAP = {
    deu: 'de',
    ger: 'de',
    fra: 'fr',
    fre: 'fr',
    eng: 'en',
    spa: 'es',
    ita: 'it',
    por: 'pt',
    nld: 'nl',
    dut: 'nl',
    pol: 'pl',
    ell: 'el',
    gre: 'el',
    ara: 'ar',
    jpn: 'ja',
    kor: 'ko',
    zho: 'zh',
    chi: 'zh',
    cmn: 'zh',
    yue: 'zh',
    vie: 'vi',
    rus: 'ru',
    swe: 'sv',
    tur: 'tr',
    dan: 'da',
    nor: 'no',
    nob: 'no',
    nno: 'no',
    fin: 'fi',
    ces: 'cs',
    cze: 'cs',
    hun: 'hu',
    ron: 'ro',
    rum: 'ro',
    ukr: 'uk',
    hin: 'hi',
    ind: 'id',
    tha: 'th',
    heb: 'he',
    cat: 'ca',
    hrv: 'hr',
    slk: 'sk',
    slo: 'sk',
    bul: 'bg',
    fil: 'tl',
    tgl: 'tl'
  };

  const DISPLAY_NAME_MAP = {
    german: 'de',
    deutsch: 'de',
    allemand: 'de',
    tedesco: 'de',
    alemán: 'de',
    aleman: 'de',
    french: 'fr',
    'français': 'fr',
    francais: 'fr',
    französisch: 'fr',
    francese: 'fr',
    francés: 'fr',
    frances: 'fr',
    english: 'en',
    anglais: 'en',
    englisch: 'en',
    inglese: 'en',
    inglés: 'en',
    ingles: 'en',
    spanish: 'es',
    'español': 'es',
    espanol: 'es',
    castilian: 'es',
    castellano: 'es',
    espagnol: 'es',
    spanisch: 'es',
    spagnolo: 'es',
    italian: 'it',
    italiano: 'it',
    italien: 'it',
    italienisch: 'it',
    portuguese: 'pt',
    'português': 'pt',
    portugues: 'pt',
    portugais: 'pt',
    portugiesisch: 'pt',
    portoghese: 'pt',
    dutch: 'nl',
    nederlands: 'nl',
    flemish: 'nl',
    vlaams: 'nl',
    néerlandais: 'nl',
    niederländisch: 'nl',
    olandese: 'nl',
    polish: 'pl',
    polski: 'pl',
    polonais: 'pl',
    polnisch: 'pl',
    polacco: 'pl',
    greek: 'el',
    'ελληνικά': 'el',
    grec: 'el',
    griechisch: 'el',
    greco: 'el',
    arabic: 'ar',
    'العربية': 'ar',
    arabe: 'ar',
    arabisch: 'ar',
    arabo: 'ar',
    japanese: 'ja',
    '日本語': 'ja',
    japonais: 'ja',
    japanisch: 'ja',
    giapponese: 'ja',
    korean: 'ko',
    '한국어': 'ko',
    coréen: 'ko',
    koreanisch: 'ko',
    coreano: 'ko',
    chinese: 'zh',
    mandarin: 'zh',
    cantonese: 'zh',
    '中文': 'zh',
    '普通话': 'zh',
    '國語': 'zh',
    '漢語': 'zh',
    chinois: 'zh',
    chinesisch: 'zh',
    cinese: 'zh',
    vietnamese: 'vi',
    'tiếng việt': 'vi',
    'tieng viet': 'vi',
    vietnamien: 'vi',
    vietnamesisch: 'vi',
    vietnamita: 'vi',
    swedish: 'sv',
    svenska: 'sv',
    russian: 'ru',
    'русский': 'ru',
    turkish: 'tr',
    'türkçe': 'tr',
    turkce: 'tr',
    danish: 'da',
    dansk: 'da',
    norwegian: 'no',
    norsk: 'no',
    finnish: 'fi',
    suomi: 'fi',
    czech: 'cs',
    'čeština': 'cs',
    cestina: 'cs',
    hungarian: 'hu',
    magyar: 'hu',
    romanian: 'ro',
    'română': 'ro',
    romana: 'ro',
    ukrainian: 'uk',
    'українська': 'uk',
    hindi: 'hi',
    'हिन्दी': 'hi',
    indonesian: 'id',
    bahasa: 'id',
    thai: 'th',
    hebrew: 'he',
    catalan: 'ca',
    'català': 'ca',
    croatian: 'hr',
    hrvatski: 'hr',
    slovak: 'sk',
    slovenčina: 'sk',
    bulgarian: 'bg',
    'български': 'bg'
  };

  function stripAudioTrackDecorations(raw) {
    let s = raw.trim();
    s = s.replace(/\s*\([^)]*\)/g, ' ').replace(/\s*\[[^\]]*\]/g, ' ');
    s = s.replace(/\s+[-–—]\s+.*$/g, ' ');
    s = s.replace(/\s+(?:audio\s+description|descriptive\s+audio|original\s+audio|original|stereo|mono|dolby(?:\s+atmos)?|atmos|surround|dubbed|dub|cc|sdh|ad)\b.*$/i, '');
    s = s.replace(/\s+(?:5\.1|2\.0|7\.1)\b.*$/i, '');
    return s.replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function normalizeAudioLanguage(raw) {
    if (typeof raw !== 'string') return null;
    const cleaned = stripAudioTrackDecorations(raw);
    if (!cleaned || REJECTED_PLACEHOLDERS.has(cleaned)) {
      return null;
    }

    if (DISPLAY_NAME_MAP[cleaned]) {
      return DISPLAY_NAME_MAP[cleaned];
    }

    if (ISO639_2_MAP[cleaned]) {
      return ISO639_2_MAP[cleaned];
    }

    if (/^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/.test(cleaned)) {
      const primary = cleaned.split(/[-_]/)[0];
      if (REJECTED_PLACEHOLDERS.has(primary)) {
        return null;
      }
      const mapped = BCP47_PRIMARY_MAP[primary] || ISO639_2_MAP[primary] || primary;
      if (REJECTED_PLACEHOLDERS.has(mapped)) {
        return null;
      }
      if (/^[a-z]{2}$/.test(mapped)) {
        return mapped;
      }
    }

    return null;
  }

  let cachedWatchKey = '';
  let domFallbackCache = null; // { watchKey, language, label, sourceName, trackId }
  let lastEmittedLang = null;
  let lastEmittedTrackId = '';
  let clickDebounceTimer = null;

  function getCurrentWatchKey() {
    try {
      const loc = window.location;
      const host = (loc.hostname || '').toLowerCase().replace(/^www\./, '');
      const pathname = loc.pathname || '/';
      if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
        const params = new URLSearchParams(loc.search || '');
        const v = params.get('v');
        if (v) return `${host}:${pathname}?v=${v}`;
      }
      return `${host}:${pathname}${loc.search || ''}`;
    } catch {
      return '';
    }
  }

  function ensureWatchKeyFresh() {
    const key = getCurrentWatchKey();
    if (key !== cachedWatchKey) {
      cachedWatchKey = key;
      domFallbackCache = null;
    }
    return key;
  }

  function hasDrmVideo() {
    try {
      if (typeof document === 'undefined' || !document.querySelectorAll) return false;
      const videos = document.querySelectorAll('video');
      for (let i = 0; i < videos.length; i += 1) {
        if (videos[i] && videos[i].mediaKeys != null) {
          return true;
        }
      }
    } catch {
      // Ignore DOM access errors
    }
    return false;
  }

  function hasAnyVideo() {
    try {
      return typeof document !== 'undefined' && Boolean(document.querySelector('video'));
    } catch {
      return false;
    }
  }

  function makeResult(language, label, sourceName, trackId) {
    if (!language) return null;
    return {
      language,
      label: typeof label === 'string' && label.trim() ? label.trim() : language,
      sourceName: sourceName || '',
      trackId: trackId != null ? String(trackId) : ''
    };
  }

  function detectNetflix() {
    try {
      const host = (window.location?.hostname || '').toLowerCase();
      if (!host.endsWith('netflix.com')) return null;

      // Primary: Netflix player API
      const videoPlayer = window.netflix?.appContext?.state?.playerApp?.getAPI?.()?.videoPlayer;
      if (videoPlayer && typeof videoPlayer.getAllPlayerSessionIds === 'function') {
        const sessionIds = videoPlayer.getAllPlayerSessionIds();
        if (Array.isArray(sessionIds) && sessionIds.length > 0) {
          const watchId = sessionIds.find((id) => typeof id === 'string' && id.startsWith('watch-'));
          const nonEmptyIds = sessionIds.filter((id) => typeof id === 'string' && id.length > 0);
          const chosenId = watchId || nonEmptyIds[nonEmptyIds.length - 1];
          if (chosenId && typeof videoPlayer.getVideoPlayerBySessionId === 'function') {
            const player = videoPlayer.getVideoPlayerBySessionId(chosenId);
            const track = player?.getAudioTrack?.();
            if (track && typeof track === 'object') {
              const candidates = [track.bcp47, track.language, track.displayName, track.label];
              let lang = null;
              for (const cand of candidates) {
                lang = normalizeAudioLanguage(cand);
                if (lang) break;
              }
              if (!lang && typeof track.trackId === 'string') {
                lang = normalizeAudioLanguage(track.trackId);
                if (!lang && track.trackId.includes(';')) {
                  for (const part of track.trackId.split(';')) {
                    const parsed = normalizeAudioLanguage(part);
                    if (parsed) {
                      lang = parsed;
                      break;
                    }
                  }
                }
              }
              if (lang) {
                const label = track.displayName || track.label || track.bcp47 || track.language || lang;
                const trackId = track.trackId || track.id || track.bcp47 || lang;
                return makeResult(lang, label, 'netflix-api', trackId);
              }
            }
          }
        }
      }

      // Fallback: Read-only DOM inspection of Netflix audio menu
      const watchKey = ensureWatchKeyFresh();
      if (typeof document !== 'undefined' && document.querySelectorAll) {
        const panel = document.querySelector('[data-uia="audio-panel"]');
        const root = panel || document;
        const items = root.querySelectorAll('[data-uia*="audio-item"]');
        for (let i = 0; i < items.length; i += 1) {
          const el = items[i];
          if (!el) continue;
          const isChecked =
            el.getAttribute('aria-checked') === 'true' ||
            el.classList?.contains('selected') ||
            (el.getAttribute('data-uia') || '').includes('selected') ||
            Boolean(el.querySelector?.('[aria-checked="true"], .selected, [data-uia*="selected"]'));
          if (!isChecked) continue;
          const rawLabel = (el.textContent || el.getAttribute('aria-label') || '').trim();
          const lang = normalizeAudioLanguage(rawLabel);
          if (lang) {
            const res = makeResult(lang, rawLabel, 'netflix-dom', rawLabel);
            domFallbackCache = { watchKey, ...res };
            return res;
          }
        }
      }

      if (domFallbackCache && domFallbackCache.watchKey === watchKey && domFallbackCache.sourceName === 'netflix-dom') {
        return makeResult(domFallbackCache.language, domFallbackCache.label, domFallbackCache.sourceName, domFallbackCache.trackId);
      }
    } catch {
      // Ignore Netflix probe errors
    }
    return null;
  }

  function extractYoutubeTrackLanguage(track) {
    if (!track) return null;
    if (typeof track === 'string') {
      const lang = normalizeAudioLanguage(track);
      return lang ? { lang, label: track, trackId: track } : null;
    }
    if (typeof track !== 'object') return null;
    const idPrefix = typeof track.id === 'string' && track.id.includes('.')
      ? track.id.split('.')[0]
      : track.id;
    const candidates = [
      track.languageCode,
      track.lang,
      idPrefix,
      track.displayName,
      track.name
    ];
    for (const cand of candidates) {
      const lang = normalizeAudioLanguage(cand);
      if (lang) {
        const label = track.displayName || track.name || track.languageCode || track.lang || lang;
        const trackId = track.id || track.languageCode || track.lang || lang;
        return { lang, label, trackId };
      }
    }
    return null;
  }

  function detectYouTube() {
    try {
      const host = (window.location?.hostname || '').toLowerCase().replace(/^www\./, '');
      if (host !== 'youtube.com' && !host.endsWith('.youtube.com') && host !== 'youtu.be') {
        return null;
      }

      const player =
        (typeof document !== 'undefined' &&
          (document.querySelector('#movie_player') || document.querySelector('.html5-video-player'))) ||
        null;

      if (player) {
        // Primary: active player audio track
        if (typeof player.getAudioTrack === 'function') {
          const track = player.getAudioTrack();
          const extracted = extractYoutubeTrackLanguage(track);
          if (extracted) {
            return makeResult(extracted.lang, extracted.label, 'youtube-player', extracted.trackId);
          }
        }

        // Secondary: streamingData adaptiveFormats audioTrack metadata (never captionTracks)
        if (typeof player.getPlayerResponse === 'function') {
          const response = player.getPlayerResponse();
          const formats = response?.streamingData?.adaptiveFormats;
          if (Array.isArray(formats)) {
            const audioTracks = [];
            for (let i = 0; i < formats.length; i += 1) {
              const fmt = formats[i];
              if (!fmt || typeof fmt.mimeType !== 'string' || !/^audio\//i.test(fmt.mimeType)) continue;
              if (!fmt.audioTrack || typeof fmt.audioTrack !== 'object') continue;
              const at = fmt.audioTrack;
              const idPrefix = typeof at.id === 'string' && at.id.includes('.')
                ? at.id.split('.')[0]
                : at.id;
              const lang = normalizeAudioLanguage(idPrefix) || normalizeAudioLanguage(at.displayName);
              if (!lang) continue;
              const entry = {
                lang,
                label: at.displayName || lang,
                trackId: at.id || lang,
                isDefault: at.audioIsDefault === true
              };
              if (entry.isDefault) {
                return makeResult(entry.lang, entry.label, 'youtube-formats', entry.trackId);
              }
              audioTracks.push(entry);
            }

            if (audioTracks.length > 0) {
              const uniqueLangs = new Set(audioTracks.map((t) => t.lang));
              if (uniqueLangs.size === 1) {
                const first = audioTracks[0];
                return makeResult(first.lang, first.label, 'youtube-formats', first.trackId);
              }
            }
          }
        }
      }

      // Tertiary: non-DRM MSE init segment language
      if (!hasDrmVideo() && typeof window.__subdatMseAudioLang === 'string') {
        const lang = normalizeAudioLanguage(window.__subdatMseAudioLang);
        if (lang) {
          return makeResult(lang, window.__subdatMseAudioLang, 'mse-mdhd', lang);
        }
      }
    } catch {
      // Ignore YouTube probe errors
    }
    return null;
  }

  function detectDisneyPlus() {
    try {
      const host = (window.location?.hostname || '').toLowerCase();
      if (!host.endsWith('disneyplus.com')) return null;

      const watchKey = ensureWatchKeyFresh();
      if (typeof document !== 'undefined' && document.documentElement) {
        const MAX_DEPTH = 8;
        const MAX_NODES = 1500;
        let visited = 0;
        const stack = [{ node: document.documentElement, depth: 0 }];

        while (stack.length > 0 && visited < MAX_NODES) {
          const { node, depth } = stack.pop();
          if (!node) continue;
          visited += 1;

          // Check custom element audio track properties
          const propTrack = node.activeAudioTrack || node.currentAudioTrack || node.audioTrack;
          if (propTrack) {
            if (typeof propTrack === 'string') {
              const lang = normalizeAudioLanguage(propTrack);
              if (lang) {
                return makeResult(lang, propTrack, 'disney-prop', propTrack);
              }
            } else if (typeof propTrack === 'object') {
              const cand = propTrack.language || propTrack.bcp47 || propTrack.lang || propTrack.label || propTrack.name;
              const lang = normalizeAudioLanguage(cand);
              if (lang) {
                const label = propTrack.label || propTrack.name || cand || lang;
                const trackId = propTrack.id || propTrack.trackId || cand || lang;
                return makeResult(lang, label, 'disney-prop', trackId);
              }
            }
          }

          // Check checked audio radio/menu controls inside audio containers
          if (typeof node.getAttribute === 'function') {
            const isChecked =
              node.getAttribute('aria-checked') === 'true' ||
              (node.tagName === 'INPUT' && node.type === 'radio' && node.checked);
            if (isChecked) {
              const container =
                node.closest?.('[data-testid*="audio"], [class*="audio" i], [aria-label*="audio" i]') || null;
              if (container) {
                const rawLabel = (
                  node.getAttribute('aria-label') ||
                  node.textContent ||
                  node.value ||
                  ''
                ).trim();
                const lang = normalizeAudioLanguage(rawLabel);
                if (lang) {
                  const res = makeResult(lang, rawLabel, 'disney-dom', rawLabel);
                  domFallbackCache = { watchKey, ...res };
                  return res;
                }
              }
            }
          }

          if (depth < MAX_DEPTH) {
            if (node.shadowRoot) {
              stack.push({ node: node.shadowRoot, depth: depth + 1 });
            }
            const children = node.children;
            if (children) {
              for (let i = children.length - 1; i >= 0; i -= 1) {
                stack.push({ node: children[i], depth: depth + 1 });
              }
            }
          }
        }
      }

      if (domFallbackCache && domFallbackCache.watchKey === watchKey && domFallbackCache.sourceName === 'disney-dom') {
        return makeResult(domFallbackCache.language, domFallbackCache.label, domFallbackCache.sourceName, domFallbackCache.trackId);
      }
    } catch {
      // Ignore Disney+ probe errors
    }
    return null;
  }

  function detectPrimeVideo() {
    try {
      const host = (window.location?.hostname || '').toLowerCase().replace(/^www\./, '');
      const isPrime =
        host === 'primevideo.com' ||
        host.endsWith('.primevideo.com') ||
        host === 'amazon.com' ||
        /^amazon\.[a-z.]+$/.test(host);
      if (!isPrime) return null;

      const watchKey = ensureWatchKeyFresh();
      if (typeof document !== 'undefined' && document.querySelectorAll) {
        const containers = document.querySelectorAll('.atvwebplayersdk-audio-container');
        for (let c = 0; c < containers.length; c += 1) {
          const container = containers[c];
          if (!container) continue;
          const items = container.querySelectorAll('[aria-checked="true"], input[type="radio"]:checked, [role="menuitemradio"][aria-checked="true"]');
          for (let i = 0; i < items.length; i += 1) {
            const item = items[i];
            const rawLabel = (
              item.getAttribute?.('aria-label') ||
              item.textContent ||
              item.value ||
              ''
            ).trim();
            const lang = normalizeAudioLanguage(rawLabel);
            if (lang) {
              const res = makeResult(lang, rawLabel, 'prime-dom', rawLabel);
              domFallbackCache = { watchKey, ...res };
              return res;
            }
          }
        }
      }

      if (domFallbackCache && domFallbackCache.watchKey === watchKey && domFallbackCache.sourceName === 'prime-dom') {
        return makeResult(domFallbackCache.language, domFallbackCache.label, domFallbackCache.sourceName, domFallbackCache.trackId);
      }
    } catch {
      // Ignore Prime Video probe errors
    }
    return null;
  }

  function detectGenericHtml5() {
    try {
      // 1. Standard HTML5 video.audioTracks
      if (typeof document !== 'undefined' && document.querySelectorAll) {
        const videos = document.querySelectorAll('video');
        for (let i = 0; i < videos.length; i += 1) {
          const v = videos[i];
          const tracks = v?.audioTracks;
          if (!tracks || typeof tracks.length !== 'number') continue;
          for (let j = 0; j < tracks.length; j += 1) {
            const track = tracks[j];
            if (!track || !track.enabled) continue;
            const lang = normalizeAudioLanguage(track.language) || normalizeAudioLanguage(track.label);
            if (lang) {
              const label = track.label || track.language || lang;
              const trackId = track.id || track.language || track.label || lang;
              return makeResult(lang, label, 'html5-audioTracks', trackId);
            }
          }
        }
      }

      // 2. Video.js players
      if (window.videojs && typeof window.videojs.getAllPlayers === 'function') {
        const players = window.videojs.getAllPlayers();
        if (Array.isArray(players)) {
          for (let i = 0; i < players.length; i += 1) {
            const p = players[i];
            const tracks = p?.audioTracks?.();
            if (!tracks || typeof tracks.length !== 'number') continue;
            for (let j = 0; j < tracks.length; j += 1) {
              const track = tracks[j];
              if (!track || !track.enabled) continue;
              const lang = normalizeAudioLanguage(track.language) || normalizeAudioLanguage(track.label);
              if (lang) {
                const label = track.label || track.language || lang;
                const trackId = track.id || track.language || track.label || lang;
                return makeResult(lang, label, 'videojs', trackId);
              }
            }
          }
        }
      }

      // 3. Non-DRM MSE audio track language
      if (!hasDrmVideo() && typeof window.__subdatMseAudioLang === 'string') {
        const lang = normalizeAudioLanguage(window.__subdatMseAudioLang);
        if (lang) {
          return makeResult(lang, window.__subdatMseAudioLang, 'mse-mdhd', lang);
        }
      }
    } catch {
      // Ignore generic probe errors
    }
    return null;
  }

  function detectAudioLanguage() {
    ensureWatchKeyFresh();
    return (
      detectNetflix() ||
      detectYouTube() ||
      detectDisneyPlus() ||
      detectPrimeVideo() ||
      detectGenericHtml5() ||
      { language: null, label: '', sourceName: '', trackId: '' }
    );
  }

  function checkAndEmitChange() {
    const res = detectAudioLanguage();
    const nextLang = res.language || null;
    const nextTrackId = res.trackId || '';
    if (nextLang !== lastEmittedLang || nextTrackId !== lastEmittedTrackId) {
      lastEmittedLang = nextLang;
      lastEmittedTrackId = nextTrackId;
      window.postMessage(
        {
          source: 'subdat-audio-lang',
          type: 'AUDIO_LANG_CHANGED',
          language: nextLang,
          label: res.label || '',
          sourceName: res.sourceName || '',
          trackId: nextTrackId
        },
        '*'
      );
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== 'subdat-ext') return;
    if (event.data.type !== 'AUDIO_LANG_PROBE') return;

    const res = detectAudioLanguage();
    lastEmittedLang = res.language || null;
    lastEmittedTrackId = res.trackId || '';
    window.postMessage(
      {
        source: 'subdat-audio-lang',
        type: 'AUDIO_LANG_STATUS',
        requestId: event.data.requestId ?? null,
        language: res.language || null,
        label: res.label || '',
        sourceName: res.sourceName || '',
        trackId: res.trackId || ''
      },
      '*'
    );
  });

  window.addEventListener('popstate', () => {
    ensureWatchKeyFresh();
    checkAndEmitChange();
  });

  window.addEventListener('yt-navigate-finish', () => {
    ensureWatchKeyFresh();
    checkAndEmitChange();
  });

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener(
      'click',
      () => {
        if (clickDebounceTimer) clearTimeout(clickDebounceTimer);
        clickDebounceTimer = setTimeout(() => {
          clickDebounceTimer = null;
          checkAndEmitChange();
        }, CLICK_DEBOUNCE_MS);
      },
      true
    );
  }

  setInterval(() => {
    const isVisible = typeof document !== 'undefined' && document.visibilityState === 'visible';
    if (!isVisible && !hasAnyVideo()) return;
    checkAndEmitChange();
  }, POLL_INTERVAL_MS);
})();
