/**
 * SubDat Manifest V3 Service Worker.
 * Stateless across restarts: all ephemeral session state is stored in
 * chrome.storage.session and user preferences in chrome.storage.local.
 */

import {
  normalizeAudioLanguage,
  resolveEffectiveLanguages,
  detectTextLanguage,
  detectLookupLanguage,
  COHERE_EXPLICIT_LANGUAGES
} from './lang-detect.js';
import '../i18n.js'; // globalThis.__subdatI18n
import { mediaPageChanged } from './media-nav.js';
import { createCapturedFullscreenController } from './captured-fullscreen.js';
import { saveWord, applyAiNotes, cleanFilmTitle, noteFilm, filmIdOf, WORDS_UPDATE_OPS } from './word-store.js';
import { lookupInContext } from './dictionary.js';
import { askLLM, listModels, GEMINI_MODEL } from './llm.js';

import {
  getTitleCache,
  upsertCue,
  markCoveredSpan,
  replaceTitleCache,
  parseSrtToCues,
  clearCaches,
  isDrmMediaKey,
  isDrmUrl,
  purgeDrmRecordsFromIndexedDb,
  DRM_GRACE_TTL_MS,
  DRM_WINDOW_RADIUS_SEC,
  scheduleSessionGraceExpiry,
  cancelSessionGraceExpiry,
  purgeExpiredSessionCaches,
  sliceCuesForWindow
} from './subtitle-cache.js';

const OFFSCREEN_DOCUMENT_PATH = 'offscreen/offscreen.html';
const MAX_TRANSCRIPT_ITEMS = 5000;
const DRM_PURGE_ALARM_NAME = 'subdat-drm-purge';
const NATIVE_HOST_NAME = 'com.subdat.server';
const SERVER_IDLE_ALARM_NAME = 'subdat-server-idle';
const SERVER_IDLE_MINUTES = 5;
const DRM_TAB_MAP_KEY = 'subdatDrmTabMap';
const DRM_WINDOW_REFRESH_DELTA_SEC = 6;
const DYNAMIC_MSE_SCRIPT_ID = 'subdat-dynamic-mse-hook';
const PAGE_DBLCLICK_SCRIPT_ID = 'subdat-page-dblclick';
const ALL_SITES = ['https://*/*', 'http://*/*']; // optional grant behind Option + double-click lookups
const DYNAMIC_FRAME_RENDERER_ID = 'subdat-frame-renderer';
const FULLSCREEN_FRAMES_KEY = 'subdatFullscreenFrames'; // { [tabId]: frameId } of a fullscreen frame renderer
const capturedFullscreen = createCapturedFullscreenController({
  getSession,
  storage: chrome.storage.session,
  tabs: chrome.tabs,
  windows: chrome.windows
});

const DEFAULT_SETTINGS = {
  serverUrl: 'http://127.0.0.1:8765',
  engine: 'auto', // 'auto' | 'native' | 'browser' (in-browser model, offscreen/browser-engine.js)
  language: 'auto',
  mode: 'clean',
  qualityMode: 'nano',
  studioMode: false,
  lookaheadEnabled: false,
  lookaheadDelaySec: 10,
  lookaheadSpeed: 3,
  stepMs: 250,
  longStepMs: 1200,
  tailWindowSec: 3.5,
  silenceCommitMs: 650,
  silenceThreshold: 0.008,
  scriptFilter: true,
  mdSpeakers: true, // "Download transcript": label speakers (off when music splits one voice into many)
  fontSize: 22,
  maxLines: 2,
  maxCharsPerLine: 42,
  overlayOpacity: 0.82,
  // Fullscreen sizes, kept apart from the windowed ones (null: auto / use fontSize).
  fullscreenFontSize: null,
  fullscreenCaptionWidth: null,
  wordLookupEnabled: true,
  wordHighlightEnabled: false,
  pageDblclickLookup: false, // Option/Alt + double-click on any web page (popup asks for access to all websites)
  wordAiEnabled: true, // meaning pick, "Explain with AI", popup "Add AI notes"
  wordAiEngine: 'builtin', // 'builtin' (Chrome's Prompt API) | 'local' | 'gemini' (llm.js; the Gemini key is storage geminiKey)
  wordAiLocalApi: 'ollama', // 'ollama' | 'openai' (OpenAI-compatible: llama.cpp, LM Studio...)
  wordAiLocalUrl: 'http://127.0.0.1:11434', // may be another machine on the LAN
  wordAiLocalModel: 'ministral-3:8b',
  wordAiGeminiModel: GEMINI_MODEL,
  wordAiWarmUp: false, // pre-load it when subtitles start (extra RAM); ignored when wordAiEnabled is off
  wordAiBackgroundNotes: false, // experimental: notes for saved words while watching, only while transcription keeps up
  // Translations default to the browser's language when it is one of the transcribed ones.
  wordTargetLang: COHERE_EXPLICIT_LANGUAGES.has(chrome.i18n.getUILanguage().slice(0, 2)) ? chrome.i18n.getUILanguage().slice(0, 2) : 'en',
  uiLang: 'auto' // interface language: 'auto' (the browser's) or one of __subdatI18n.UI_LANGS
};

const i18n = globalThis.__subdatI18n;
// The offscreen document has no chrome.i18n: its errors arrive as { key, subs } and are worded here.
const localize = (e) => (e && typeof e === 'object' && e.key ? i18n.t(e.key, e.subs || []) : e);

// A live stream watched at least this far behind its edge gets Buffer Transcribe (popup.js has the same).
const DELAYED_LIVE_MIN_SEC = 60;

const DEFAULT_SESSION = {
  captureState: 'idle', // 'idle' | 'starting' | 'capturing' | 'stopping'
  captureMode: 'live', // 'live' | 'cache-only' | 'lookahead' | 'mse-preload'
  activeTabId: null,
  activeTabTitle: '',
  activeTabUrl: '', // page the session started on: navigating away from it stops the session
  activeMediaKey: null,
  activeMediaTime: null,
  activeMediaDuration: null,
  activeIsDrm: false,
  activeIsAudioOnly: false,
  lastDrmWindowCenter: null,
  leadTabId: null,
  viewerTabId: null,
  leadTime: null,
  viewerTime: null,
  leadPaused: false,
  viewerPaused: false,
  leadCaptureSpeed: 1,
  leadZeroAudioSince: null,
  leadSeekSentAt: 0,
  lookaheadBuffering: false,
  lookaheadDelaySec: 10,
  lookaheadUrl: '',
  usingCache: false,
  adPlaying: false,
  cachedCueCount: 0,
  transcribedSec: 0,
  liveDelayed: false, // mse-preload on a live stream watched behind its edge: runs until stopped
  detectedAudioLanguage: null,
  detectedAudioLabel: '',
  detectedAudioSource: null, // 'player' | 'text' | null
  effectiveCacheLanguage: 'auto',
  effectiveAsrLanguage: 'auto',
  textLidCandidateLang: null,
  textLidCandidateHits: 0,
  textLidCandidateWords: 0,
  sessionAutoCueIds: [],
  wsState: 'disconnected',
  activeEngine: null, // 'native' | 'browser' | null: transport the offscreen document connected with
  backendInfo: null,
  lastError: '',
  lastSubtitle: null,
  audioRms: 0,
  transcript: [] // array of finalized subtitle records (with timed words & speakerId)
};

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
}

// Settings for llm.js: the key lives apart so it never travels with the settings (GET_STATE, OVERLAY_CONFIG).
async function llmSettings() {
  const [settings, { geminiKey = '' }] = await Promise.all([getSettings(), chrome.storage.local.get('geminiKey')]);
  return { ...settings, geminiKey };
}
const llmRequests = new Map(); // LLM_ASK id -> AbortController

async function getSession() {
  const stored = await chrome.storage.session.get(Object.keys(DEFAULT_SESSION));
  return { ...DEFAULT_SESSION, ...stored };
}

async function updateBadge(captureState, wsState, captureMode = 'live') {
  try {
    if (captureState === 'capturing') {
      if (captureMode === 'cache-only') {
        await chrome.action.setBadgeText({ text: 'SRT' });
        await chrome.action.setBadgeBackgroundColor({ color: '#2563EB' });
      } else if (wsState === 'error' || wsState === 'reconnecting') {
        await chrome.action.setBadgeText({ text: '!' });
        await chrome.action.setBadgeBackgroundColor({ color: '#D97706' });
      } else if (captureMode === 'lookahead') {
        await chrome.action.setBadgeText({ text: '10S' });
        await chrome.action.setBadgeBackgroundColor({ color: '#0F766E' });
      } else if (captureMode === 'mse-preload') {
        await chrome.action.setBadgeText({ text: 'PRE' });
        await chrome.action.setBadgeBackgroundColor({ color: '#0F766E' });
      } else {
        await chrome.action.setBadgeText({ text: 'LIVE' });
        await chrome.action.setBadgeBackgroundColor({ color: '#0F766E' });
      }
    } else if (captureState === 'starting') {
      await chrome.action.setBadgeText({ text: '...' });
      await chrome.action.setBadgeBackgroundColor({ color: '#2563EB' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch {
    // Ignore badge errors
  }
}

// Transcription speed stats: the server reports, per final chunk, its wall time
// (latencyMs) and audio length (audioSec). The running session lives in
// storage.session; on stop it is summarised into a short history in storage.local.
const SPEED_STATS_KEY = 'speedStats';
const SPEED_HISTORY_KEY = 'speedHistory';
const SPEED_HISTORY_MAX = 20;
const SPEED_RECENT_MAX = 20;
// Absolute limits (x real time). Under 1x subtitles fall behind; the popup also compares
// against this machine's usual speed per model, computed from the history.
const SLOW_CHUNK_SPEED = 2;
const VERY_SLOW_CHUNK_SPEED = 1.25;
let speedStatsChain = Promise.resolve(); // serialises the read-modify-writes below

function recordSpeedSample(mode, sample) {
  speedStatsChain = speedStatsChain.then(async () => {
    const { [SPEED_STATS_KEY]: current } = await chrome.storage.session.get(SPEED_STATS_KEY);
    const stats = current || {
      startedAt: Date.now(), mode, chunks: 0, audioSec: 0, wallMs: 0, maxMs: 0,
      slowChunks: 0, verySlowChunks: 0, models: {}, recent: []
    };
    stats.chunks += 1;
    stats.engine = sample.engine; // last seen; archived with the summary
    stats.audioSec += sample.audioSec;
    stats.wallMs += sample.ms;
    stats.maxMs = Math.max(stats.maxMs, sample.ms);
    if (sample.ms * SLOW_CHUNK_SPEED > sample.audioSec * 1000) stats.slowChunks += 1;
    if (sample.ms * VERY_SLOW_CHUNK_SPEED > sample.audioSec * 1000) stats.verySlowChunks += 1;
    const perModel = stats.models[sample.model] || { chunks: 0, audioSec: 0, wallMs: 0 };
    perModel.chunks += 1;
    perModel.audioSec += sample.audioSec;
    perModel.wallMs += sample.ms;
    stats.models[sample.model] = perModel;
    stats.recent = [...stats.recent, sample].slice(-SPEED_RECENT_MAX);
    stats.updatedAt = Date.now();
    await chrome.storage.session.set({ [SPEED_STATS_KEY]: stats });
  }).catch(() => {});
}

function archiveSpeedStats() {
  speedStatsChain = speedStatsChain.then(async () => {
    const { [SPEED_STATS_KEY]: current } = await chrome.storage.session.get(SPEED_STATS_KEY);
    await chrome.storage.session.remove(SPEED_STATS_KEY);
    if (!current?.chunks) return;
    const { recent, ...summary } = current;
    const { [SPEED_HISTORY_KEY]: history = [] } = await chrome.storage.local.get(SPEED_HISTORY_KEY);
    await chrome.storage.local.set({ [SPEED_HISTORY_KEY]: [...history, summary].slice(-SPEED_HISTORY_MAX) });
  }).catch(() => {});
  return speedStatsChain;
}

// Seconds of the active video already transcribed (or processed as silence), for the
// popup's "x% transcribed" line.
function coveredSec(ranges) {
  return (Array.isArray(ranges) ? ranges : []).reduce((sum, [start, end]) => sum + Math.max(0, end - start), 0);
}

async function markCoveredAndTrack(...args) {
  const cache = await markCoveredSpan(...args);
  await chrome.storage.session.set({ transcribedSec: coveredSec(cache.coveredRanges) });
  return cache;
}

// Chrome launches scripts/native-host.sh on connectNative; the host runs the ASR
// server and stops it when this port closes. An open native port also keeps the
// service worker alive, so this variable survives until we disconnect.
let nativeServerPort = null;
let nativeServerUrl = null;
let nativeServerToken = null;
let nativeServerReady = null;
const NATIVE_READY_TIMEOUT_MS = 90000;

function usesNativeServerUrl(url) {
  return Boolean(nativeServerUrl && (!url || url === DEFAULT_SETTINGS.serverUrl));
}

function effectiveServerUrl(url) {
  return usesNativeServerUrl(url) ? nativeServerUrl : url || DEFAULT_SETTINGS.serverUrl;
}

async function ensureNativeServer() {
  await chrome.alarms.create(SERVER_IDLE_ALARM_NAME, { delayInMinutes: SERVER_IDLE_MINUTES });
  if (nativeServerPort && nativeServerUrl) return { ok: true, url: nativeServerUrl };
  if (nativeServerReady) return nativeServerReady;
  const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  nativeServerPort = port;
  // The host announces {"port": N} once the server is listening (preferred or ephemeral);
  // a missing/unregistered host or startup failure surfaces via onDisconnect.
  nativeServerReady = new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (nativeServerPort === port) nativeServerReady = null;
      resolve(res);
    };
    const timer = setTimeout(() => {
      if (nativeServerPort === port) {
        port.disconnect();
        nativeServerPort = null;
        nativeServerUrl = null;
        nativeServerToken = null;
      }
      finish({ ok: false, error: i18n.t('err_native_host_exited') });
    }, NATIVE_READY_TIMEOUT_MS);
    port.onMessage.addListener((msg) => {
      const p = msg?.port;
      if (nativeServerPort === port && Number.isInteger(p) && p >= 1 && p <= 65535) {
        nativeServerUrl = `http://127.0.0.1:${p}`;
        nativeServerToken = typeof msg.token === 'string' && msg.token ? msg.token : null;
        finish({ ok: true, url: nativeServerUrl });
      }
    });
    port.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message || i18n.t('err_native_host_exited');
      if (nativeServerPort === port) {
        nativeServerPort = null;
        nativeServerUrl = null;
        nativeServerToken = null;
      }
      finish({ ok: false, error });
    });
  });
  return nativeServerReady;
}

async function handleServerIdleAlarm() {
  const session = await getSession();
  if (session.captureState !== 'idle') {
    await chrome.alarms.create(SERVER_IDLE_ALARM_NAME, { delayInMinutes: SERVER_IDLE_MINUTES });
    return;
  }
  nativeServerPort?.disconnect();
  nativeServerPort = null;
  nativeServerUrl = null;
  nativeServerToken = null;
  nativeServerReady = null;
}

async function hasOffscreenDocument() {
  const url = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  if (typeof chrome.runtime.getContexts === 'function') {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [url]
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Capture active tab audio for real-time local speech-to-text subtitles while keeping tab audio audible.'
  });
}

const EMPTY_BROWSER_MODEL = {
  state: 'none',
  progress: 0,
  loadedBytes: 0,
  totalBytes: 0,
  modelId: '',
  sizeLabel: '',
  error: ''
};
let browserModelOpGen = 0;

async function clearBrowserModelCaches() {
  if (typeof caches === 'undefined') return;
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.includes('transformers'))
        .map((k) => caches.delete(k).catch(() => false))
    );
  } catch {
    // Ignore Cache API errors
  }
}

async function closeOffscreenDocument() {
  // The offscreen document also runs the browser-model download; closing it would kill it.
  const { browserModel } = await chrome.storage.local.get('browserModel');
  if (browserModel?.state === 'downloading') return;
  if (await hasOffscreenDocument()) {
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // Ignore if already closed
    }
  }
}

async function sendToTab(tabId, message, options = {}) {
  if (tabId == null) return false;
  try {
    await chrome.tabs.sendMessage(tabId, message, options);
    return true;
  } catch {
    return false;
  }
}

async function sendToOffscreen(message) {
  if (!(await hasOffscreenDocument())) return false;
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', ...message });
    return true;
  } catch {
    return false;
  }
}

async function broadcastToExtensionViews(message) {
  try {
    await chrome.runtime.sendMessage(message);
  } catch {
    // No popup open; expected
  }
}

function clampLookaheadDelay(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 10;
  return Math.max(5, Math.min(20, Math.round(num)));
}

function clampLookaheadSpeed(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 3;
  return Math.max(0.5, Math.min(3, num));
}

async function buildOffscreenConfig(settings, forceStudio = false, isDrm = false, asrLanguage = null) {
  const studioChunkSec = clampLookaheadDelay(settings?.lookaheadDelaySec);
  const { browserModel } = await chrome.storage.local.get('browserModel');
  return {
    ...settings,
    serverUrl: effectiveServerUrl(settings?.serverUrl),
    serverToken: usesNativeServerUrl(settings?.serverUrl) ? nativeServerToken : null,
    browserModelState: browserModel?.state || 'none',
    language: asrLanguage || settings?.language || 'auto',
    studioMode: forceStudio ? true : Boolean(settings?.studioMode),
    studioChunkSec,
    drm: Boolean(isDrm)
  };
}

const RESET_AUDIO_LANG_STATE = {
  detectedAudioLanguage: null,
  detectedAudioLabel: '',
  detectedAudioSource: null,
  effectiveCacheLanguage: 'auto',
  effectiveAsrLanguage: 'auto',
  textLidCandidateLang: null,
  textLidCandidateHits: 0,
  textLidCandidateWords: 0,
  sessionAutoCueIds: []
};

function getSessionEffectiveLanguages(settings, session) {
  return resolveEffectiveLanguages(settings?.language, session?.detectedAudioLanguage || null);
}

function buildInitialAudioLanguageState(settings, audioLanguage = null, audioLanguageLabel = '') {
  const det = normalizeAudioLanguage(audioLanguage);
  const eff = resolveEffectiveLanguages(settings?.language, det);
  return {
    detectedAudioLanguage: det,
    detectedAudioLabel: det && typeof audioLanguageLabel === 'string' ? audioLanguageLabel : '',
    detectedAudioSource: det ? 'player' : null,
    effectiveCacheLanguage: eff.cacheLanguage,
    effectiveAsrLanguage: eff.asrLanguage,
    textLidCandidateLang: null,
    textLidCandidateHits: 0,
    textLidCandidateWords: 0,
    sessionAutoCueIds: []
  };
}

async function ensureAudioLangProbe(tabId) {
  if (tabId == null) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['content/audio-lang-probe.js']
    });
  } catch {
    // Ignore unscriptable or closed tabs
  }
}

async function execVolumeHook(tabId, action) {
  if (tabId == null) return [];
  const run = (target) =>
    chrome.scripting.executeScript({
      target,
      world: 'MAIN',
      func: (act) => window.__subdatVolumeHook?.[act]?.(),
      args: [action]
    });
  try {
    return await run({ tabId, allFrames: true });
  } catch {
    try {
      return await run({ tabId });
    } catch {
      return [];
    }
  }
}

async function injectVolumeHook(tabId) {
  if (tabId == null) return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      files: ['content/volume-hook.js']
    });
    return true;
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        files: ['content/volume-hook.js']
      });
      return true;
    } catch {
      return false;
    }
  }
}

async function prepareVolumeHook(tabId) {
  const results = await execVolumeHook(tabId, 'prepare');
  let best = null;
  for (const r of results || []) {
    const val = r?.result;
    if (!val || !val.hasMedia) continue;
    if (!best || (val.playing && !best.playing)) {
      best = val;
    }
  }
  const gain = Number(best?.gain);
  return Number.isFinite(gain) ? Math.max(0, Math.min(1, gain)) : 1.0;
}

async function activateVolumeHook(tabId) {
  await execVolumeHook(tabId, 'activate');
}

async function disableVolumeHook(tabId) {
  await execVolumeHook(tabId, 'disable');
}

async function handleAudioLanguageUpdate(
  session,
  settings,
  {
    audioLanguage = null,
    audioLanguageLabel = '',
    source = 'player',
    overlayTabId = null,
    isDrm = false,
    isCacheOnly = false,
    isLookahead = false,
    isMsePreload = false
  } = {}
) {
  const normLang = normalizeAudioLanguage(audioLanguage);
  const incomingSource = source === 'text' ? 'text' : 'player';

  if (!normLang) {
    return { changed: false, session };
  }

  if (session.detectedAudioSource === 'player' && incomingSource === 'text') {
    return { changed: false, session };
  }

  const cleanLabel =
    typeof audioLanguageLabel === 'string' && audioLanguageLabel.trim()
      ? audioLanguageLabel.trim()
      : (session.detectedAudioLabel || normLang);

  if (normLang === session.detectedAudioLanguage) {
    const patch = {};
    if (incomingSource === 'player' && session.detectedAudioSource !== 'player') {
      patch.detectedAudioSource = 'player';
    }
    if (typeof audioLanguageLabel === 'string' && audioLanguageLabel.trim() && cleanLabel !== session.detectedAudioLabel) {
      patch.detectedAudioLabel = cleanLabel;
    }
    if (Object.keys(patch).length > 0) {
      await chrome.storage.session.set(patch);
      await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
      return { changed: false, session: { ...session, ...patch } };
    }
    return { changed: false, session };
  }

  const prevEff = resolveEffectiveLanguages(settings?.language, session.detectedAudioLanguage);
  const nextEff = resolveEffectiveLanguages(settings?.language, normLang);
  const langPatch = {
    detectedAudioLanguage: normLang,
    detectedAudioLabel: typeof audioLanguageLabel === 'string' && audioLanguageLabel.trim() ? audioLanguageLabel.trim() : normLang,
    detectedAudioSource: incomingSource,
    effectiveCacheLanguage: nextEff.cacheLanguage,
    effectiveAsrLanguage: nextEff.asrLanguage,
    textLidCandidateLang: null,
    textLidCandidateHits: 0,
    textLidCandidateWords: 0,
    sessionAutoCueIds: []
  };

  const isAutoSetting = ((settings?.language || 'auto').trim().toLowerCase() === 'auto');
  const effectiveChanged =
    nextEff.cacheLanguage !== prevEff.cacheLanguage ||
    nextEff.asrLanguage !== prevEff.asrLanguage;

  if (isAutoSetting && effectiveChanged) {
    // Buffer mode goes on where it is (no reset below), and a plain file is not gone over again: what is
    // done under "auto" has to count under the language too, silence included, or it never gets to 100%.
    if (isMsePreload && !isDrm && session.activeMediaKey && prevEff.cacheLanguage === 'auto') {
      const done = await getTitleCache(session.activeMediaKey, 'auto');
      for (const cue of done.cues) await upsertCue(session.activeMediaKey, nextEff.cacheLanguage, session.activeTabTitle, cue);
      for (const [start, end] of done.coveredRanges) {
        await markCoveredSpan(session.activeMediaKey, nextEff.cacheLanguage, session.activeTabTitle, start, end);
      }
    }
    const cache = session.activeMediaKey
      ? await getTitleCache(session.activeMediaKey, nextEff.cacheLanguage, { ephemeral: isDrm })
      : { cues: [], coveredRanges: [] };

    if (isDrm && session.activeMediaKey) {
      if (overlayTabId != null) {
        await trackDrmTab(overlayTabId, session.activeMediaKey, nextEff.cacheLanguage);
      }
      if (isLookahead && session.leadTabId != null && session.leadTabId !== overlayTabId) {
        await trackDrmTab(session.leadTabId, session.activeMediaKey, nextEff.cacheLanguage);
      }
      if (overlayTabId == null && !isLookahead && session.activeTabId != null) {
        await trackDrmTab(session.activeTabId, session.activeMediaKey, nextEff.cacheLanguage);
      }
    }

    const sessionUpdate = {
      ...langPatch,
      cachedCueCount: cache.cues.length,
      transcribedSec: coveredSec(cache.coveredRanges),
      transcript: isDrm ? [] : cache.cues.slice(-MAX_TRANSCRIPT_ITEMS),
      lastSubtitle: null,
      usingCache: isCacheOnly || isLookahead || isMsePreload
    };
    await chrome.storage.session.set(sessionUpdate);

    if (overlayTabId != null) {
      await sendToTab(overlayTabId, { type: 'OVERLAY_CLEAR' });
      const centerTime = isLookahead
        ? (Number.isFinite(session.viewerTime) ? session.viewerTime : 0)
        : (Number.isFinite(session.activeMediaTime) ? session.activeMediaTime : 0);
      await pushCacheToTab(overlayTabId, {
        type: 'CACHE_LOADED',
        mediaKey: session.activeMediaKey,
        language: nextEff.cacheLanguage,
        cache,
        centerTime,
        isDrm,
        extra: {
          ...(isCacheOnly ? { cacheOnly: true } : {}),
          ...(isLookahead ? { lookaheadViewer: true } : {}),
          ...(isMsePreload ? { msePreload: true } : {})
        }
      });
    }

    if (!isCacheOnly) {
      await sendToOffscreen({
        type: 'OFFSCREEN_UPDATE_CONFIG',
        config: await buildOffscreenConfig(settings, isLookahead || isMsePreload, isDrm, nextEff.asrLanguage)
      });
    }
    // Buffer mode keeps its queue and server window: they hold audio the player appended
    // once and will not append again, and the MSE hook can only replay its last 8 segments.
    // Resetting here (text-LID fires after ~2 sentences on auto) left a gap up to the
    // player's buffer-ahead. The new ASR language applies from the next commit.
    if (!isCacheOnly && !isMsePreload) {
      await sendToOffscreen({ type: 'OFFSCREEN_RESET', keepSpeakers: true });
      if (!isLookahead) {
        await sendToOffscreen({ type: 'OFFSCREEN_MUTE_ASR', muted: false });
      }
    }

    await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
    return { changed: true, session: { ...session, ...sessionUpdate }, cache };
  }

  await chrome.storage.session.set(langPatch);
  await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
  return { changed: false, session: { ...session, ...langPatch } };
}

function resolveIsDrm(session, { mediaKey = null, url = '', hasDrm = false } = {}) {
  return Boolean(
    hasDrm ||
    session?.activeIsDrm ||
    isDrmMediaKey(mediaKey || session?.activeMediaKey) ||
    isDrmUrl(url || session?.lookaheadUrl)
  );
}

function isStaticOrExcludedMseOrigin(originPattern) {
  if (typeof originPattern !== 'string' || !/^https?:\/\//i.test(originPattern)) return true;
  if (ALL_SITES.includes(originPattern)) return true; // the page lookup's grant: the buffer stays per site
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(originPattern)) return true;
  // Already statically registered in manifest.json
  if (/^https?:\/\/(?:\*\.|www\.)?(?:youtube\.com|youtu\.be)\//i.test(originPattern)) return true;
  // Never inject MSE pre-loader hook onto DRM streaming services
  const probeUrl = originPattern.replace(/\/\*$/, '/').replace('://*.', '://');
  if (isDrmUrl(probeUrl)) return true;
  return false;
}

async function syncDynamicMseContentScript() {
  if (!chrome.permissions?.getAll || !chrome.scripting?.registerContentScripts) return;
  try {
    const perms = await chrome.permissions.getAll();
    // Sites enabled one by one; under the all-sites grant Chrome doesn't list them, the popup records them.
    const { bufferSites = [] } = await chrome.storage.local.get('bufferSites');
    const recorded = [];
    for (const p of bufferSites) if (await chrome.permissions.contains({ origins: [p] }).catch(() => false)) recorded.push(p);
    const origins = [...(Array.isArray(perms?.origins) ? perms.origins : []), ...recorded];
    const matches = Array.from(
      new Set(origins.filter((pattern) => !isStaticOrExcludedMseOrigin(pattern)))
    );

    const ids = [DYNAMIC_MSE_SCRIPT_ID, DYNAMIC_FRAME_RENDERER_ID];
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids });
    const registeredIds = (existing || []).map((script) => script.id);

    if (matches.length === 0) {
      if (registeredIds.length > 0) {
        await chrome.scripting.unregisterContentScripts({ ids: registeredIds });
      }
      return;
    }

    const scriptDefs = [
      {
        id: DYNAMIC_MSE_SCRIPT_ID,
        js: ['content/mse-hook.js'],
        matches,
        runAt: 'document_start',
        world: 'MAIN',
        allFrames: true, // embedded players (cross-origin iframes) buffer audio in their own frame
        persistAcrossSessions: true
      },
      {
        // Draws the captions inside a fullscreen player frame (overlay-frame-host.js)
        id: DYNAMIC_FRAME_RENDERER_ID,
        js: ['i18n.js', 'content/overlay-renderer.js', 'content/overlay-frame-host.js'],
        matches,
        runAt: 'document_idle',
        world: 'ISOLATED',
        allFrames: true,
        persistAcrossSessions: true
      }
    ];

    const toUpdate = scriptDefs.filter((def) => registeredIds.includes(def.id));
    const toRegister = scriptDefs.filter((def) => !registeredIds.includes(def.id));
    if (toUpdate.length > 0) await chrome.scripting.updateContentScripts(toUpdate);
    if (toRegister.length > 0) await chrome.scripting.registerContentScripts(toRegister);
  } catch {
    // Ignore registration errors if permissions are restricted or changing
  }
}

// The Option + double-click listener on every site, while the setting is on and all sites are granted.
// Turned on: also added to the pages already open (registered scripts only reach pages loaded later).
async function syncPageDblclickScript() {
  try {
    const { pageDblclickLookup } = await getSettings();
    const on = pageDblclickLookup === true && (await chrome.permissions.contains({ origins: ALL_SITES }));
    const registered = (await chrome.scripting.getRegisteredContentScripts({ ids: [PAGE_DBLCLICK_SCRIPT_ID] })).length > 0;
    if (on === registered) return;
    if (!on) return chrome.scripting.unregisterContentScripts({ ids: [PAGE_DBLCLICK_SCRIPT_ID] });
    await chrome.scripting.registerContentScripts([{
      id: PAGE_DBLCLICK_SCRIPT_ID, js: ['content/page-dblclick.js'], matches: ALL_SITES, allFrames: true, runAt: 'document_idle', persistAcrossSessions: true
    }]);
    for (const tab of await chrome.tabs.query({ url: ALL_SITES })) {
      chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['content/page-dblclick.js'] }).catch(() => {});
    }
  } catch {
    // Ignore registration errors if permissions are changing
  }
}

async function readFullscreenFrames() {
  const stored = await chrome.storage.session.get(FULLSCREEN_FRAMES_KEY);
  return { ...(stored?.[FULLSCREEN_FRAMES_KEY] || {}) };
}

// Forget a tab's fullscreen frame renderer: hide it and hand rendering back to the engine.
async function forgetFullscreenFrame(tabId) {
  const frames = await readFullscreenFrames();
  if (frames[tabId] == null) return;
  const frameId = frames[tabId];
  delete frames[tabId];
  await chrome.storage.session.set({ [FULLSCREEN_FRAMES_KEY]: frames });
  await sendToTab(tabId, { type: 'RENDER_MODEL', model: { visible: false } }, { frameId });
  await sendToTab(tabId, { type: 'FULLSCREEN_RENDERER_STATE', active: false }, { frameId: 0 });
}

async function readDrmTabMap() {
  const stored = await chrome.storage.session.get(DRM_TAB_MAP_KEY);
  const map = stored?.[DRM_TAB_MAP_KEY];
  return map && typeof map === 'object' ? { ...map } : {};
}

async function writeDrmTabMap(map) {
  await chrome.storage.session.set({ [DRM_TAB_MAP_KEY]: map });
}

async function syncDrmPurgeAlarm(nextExpiresAt) {
  if (!chrome.alarms?.create) return;
  try {
    if (Number.isFinite(nextExpiresAt)) {
      await chrome.alarms.create(DRM_PURGE_ALARM_NAME, {
        when: Math.max(Date.now() + 60_000, nextExpiresAt)
      });
    } else if (chrome.alarms.clear) {
      await chrome.alarms.clear(DRM_PURGE_ALARM_NAME);
    }
  } catch {
    // Ignore alarm scheduling errors
  }
}

async function scheduleDrmGracePurge(mediaKey, language) {
  if (!mediaKey) return;
  const res = await scheduleSessionGraceExpiry(mediaKey, language, DRM_GRACE_TTL_MS);
  if (res?.scheduled) {
    await syncDrmPurgeAlarm(res.nextExpiresAt ?? res.expiresAt);
  }
}

async function trackDrmTab(tabId, mediaKey, language) {
  if (tabId == null || !mediaKey) return;
  const map = await readDrmTabMap();
  const key = String(tabId);
  const prev = map[key];
  map[key] = { mediaKey, language: language || 'auto' };
  await writeDrmTabMap(map);

  // Refresh the 10-day TTL when reopening/recovering this DRM title
  await cancelSessionGraceExpiry(mediaKey, language);

  // If the same tab navigated away from a previous DRM title, refresh its 10-day TTL & purge alarm
  if (prev && (prev.mediaKey !== mediaKey || prev.language !== (language || 'auto'))) {
    const stillUsedElsewhere = Object.values(map).some(
      (entry) => entry && entry.mediaKey === prev.mediaKey && entry.language === prev.language
    );
    if (!stillUsedElsewhere) {
      await scheduleDrmGracePurge(prev.mediaKey, prev.language);
    }
  }
}

async function handleDrmTabClosed(closedTabId) {
  const map = await readDrmTabMap();
  const key = String(closedTabId);
  const entry = map[key];
  if (!entry) return;
  delete map[key];
  await writeDrmTabMap(map);

  const stillUsedElsewhere = Object.values(map).some(
    (other) => other && other.mediaKey === entry.mediaKey && other.language === entry.language
  );
  if (!stillUsedElsewhere) {
    await scheduleDrmGracePurge(entry.mediaKey, entry.language);
  }
}

async function pushCacheToTab(
  tabId,
  {
    type = 'CACHE_UPDATED',
    mediaKey = null,
    language = 'auto',
    cache = { cues: [], coveredRanges: [] },
    centerTime = 0,
    isDrm = false,
    extra = {}
  }
) {
  if (tabId == null) return;
  const safeCenter = Number.isFinite(Number(centerTime)) ? Math.max(0, Number(centerTime)) : 0;
  const rawCues = Array.isArray(cache?.cues) ? cache.cues : [];
  const cuesToSend = isDrm
    ? sliceCuesForWindow(rawCues, safeCenter, DRM_WINDOW_RADIUS_SEC)
    : rawCues;

  if (isDrm) {
    await chrome.storage.session.set({ lastDrmWindowCenter: safeCenter });
  }

  await sendToTab(tabId, {
    type,
    ...(mediaKey ? { mediaKey } : {}),
    ...(type === 'CACHE_LOADED' ? { language } : {}),
    cues: cuesToSend,
    coveredRanges: Array.isArray(cache?.coveredRanges) ? cache.coveredRanges : [],
    ...(isDrm ? { drmMode: true, drmWindowed: true } : {}),
    ...extra
  });
}

async function maybeRefreshDrmWindow(tabId, session, currentTime, { force = false, isDrm = false, mediaKey = null } = {}) {
  if (!isDrm || tabId == null || !Number.isFinite(currentTime)) return;
  const resolvedMediaKey = mediaKey || session?.activeMediaKey;
  if (!resolvedMediaKey) return;

  const prevCenter = session?.lastDrmWindowCenter;
  if (!force && prevCenter != null && Math.abs(currentTime - prevCenter) < DRM_WINDOW_REFRESH_DELTA_SEC) {
    return;
  }

  const settings = await getSettings();
  const { cacheLanguage } = getSessionEffectiveLanguages(settings, session);
  const cache = await getTitleCache(resolvedMediaKey, cacheLanguage, { ephemeral: true });
  await pushCacheToTab(tabId, {
    type: 'CACHE_UPDATED',
    mediaKey: resolvedMediaKey,
    language: cacheLanguage,
    cache,
    centerTime: currentTime,
    isDrm: true
  });
}

function isTimeCoveredInRanges(t, ranges, tolerance = 0.25) {
  if (!Number.isFinite(t) || !Array.isArray(ranges) || ranges.length === 0) return false;
  for (let i = 0; i < ranges.length; i += 1) {
    const r = ranges[i];
    if (!Array.isArray(r) || r.length < 2) continue;
    if (t >= r[0] - tolerance && t <= r[1] + tolerance) {
      return true;
    }
  }
  return false;
}

async function waitForTabComplete(tabId, timeoutMs = 12000) {
  try {
    const existing = await chrome.tabs.get(tabId);
    if (existing?.status === 'complete') {
      return { ok: true, removed: false };
    }
  } catch {
    return { ok: false, removed: true };
  }

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(result);
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        finish({ ok: true, removed: false });
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId) {
        finish({ ok: false, removed: true });
      }
    };

    const timer = setTimeout(() => {
      finish({ ok: true, removed: false, timedOut: true });
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
}

async function startCapture({
  tabId,
  tabTitle,
  tabUrl,
  isDrm = false,
  isAudioOnly = false,
  streamId,
  audioLanguage = null,
  audioLanguageLabel = ''
}) {
  const session = await getSession();
  if (session.captureState === 'starting' || session.captureState === 'stopping') {
    return { ok: false, error: i18n.t('err_capture_busy') };
  }

  // If already capturing another tab, cleanly stop first
  if (session.captureState === 'capturing') {
    await stopCapture();
  }

  const settings = await getSettings();
  const initialIsDrm = Boolean(isDrm || isDrmUrl(tabUrl));
  const initialLangState = buildInitialAudioLanguageState(settings, audioLanguage, audioLanguageLabel);

  await chrome.storage.session.set({
    captureState: 'starting',
    captureMode: 'live',
    activeTabId: tabId,
    activeTabTitle: tabTitle || '',
    activeTabUrl: tabUrl || '',
    activeMediaKey: null,
    activeMediaTime: null,
    activeMediaDuration: null,
    activeIsDrm: initialIsDrm,
    activeIsAudioOnly: Boolean(isAudioOnly),
    usingCache: false,
    cachedCueCount: 0,
    transcribedSec: 0,
    ...initialLangState,
    lastError: '',
    wsState: 'connecting',
    lastSubtitle: null
  });
  await updateBadge('starting', 'connecting', 'live');

  try {
    await ensureAudioLangProbe(tabId);
    const volumeHookInjected = await injectVolumeHook(tabId);
    const initialPassthroughGain = volumeHookInjected ? await prepareVolumeHook(tabId) : 1.0;
    await ensureOffscreenDocument();

    const offscreenResp = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START',
      streamId,
      tabId,
      passthroughAudio: true,
      passthroughGain: initialPassthroughGain,
      config: await buildOffscreenConfig(settings, false, initialIsDrm, initialLangState.effectiveAsrLanguage)
    });

    if (!offscreenResp?.ok) {
      throw new Error(offscreenResp?.error || i18n.t('err_offscreen_capture_failed'));
    }

    if (volumeHookInjected) {
      await activateVolumeHook(tabId);
    }

    await chrome.storage.session.set({
      captureState: 'capturing',
      captureMode: 'live',
      activeTabId: tabId,
      activeTabTitle: tabTitle || '',
      lastDrmWindowCenter: null,
      ...(initialIsDrm ? { transcript: [], lastSubtitle: null } : {}),
      lastError: ''
    });
    await updateBadge('capturing', 'connecting', 'live');

    await sendToTab(tabId, {
      type: 'OVERLAY_CONFIG',
      settings,
      status: 'listening',
      cacheOnly: false,
      lookaheadViewer: false,
      drmMode: initialIsDrm
    });

    return { ok: true };
  } catch (err) {
    const message = err?.message || String(err);
    await disableVolumeHook(tabId);
    await closeOffscreenDocument();
    await chrome.storage.session.set({
      captureState: 'idle',
      captureMode: 'live',
      activeTabId: null,
      activeTabTitle: '',
      activeMediaKey: null,
      activeMediaTime: null,
      leadTabId: null,
      viewerTabId: null,
      leadTime: null,
      viewerTime: null,
      leadPaused: false,
      viewerPaused: false,
      leadCaptureSpeed: 1,
  leadZeroAudioSince: null,
      lookaheadBuffering: false,
      lookaheadUrl: '',
      usingCache: false,
      cachedCueCount: 0,
      transcribedSec: 0,
      ...RESET_AUDIO_LANG_STATE,
      wsState: 'disconnected',
      lastError: message
    });
    await updateBadge('idle', 'disconnected', 'live');
    return { ok: false, error: message };
  }
}

async function startLookahead({
  tabId,
  tabTitle,
  tabUrl,
  initialTime,
  mediaKey,
  isDrm = false,
  streamId,
  audioLanguage = null,
  audioLanguageLabel = ''
}) {
  const session = await getSession();
  if (session.captureState === 'starting' || session.captureState === 'stopping') {
    return { ok: false, error: i18n.t('err_capture_busy') };
  }

  if (session.captureState === 'capturing') {
    await stopCapture();
  }

  const settings = await getSettings();
  const delaySec = clampLookaheadDelay(settings.lookaheadDelaySec);
  const lookaheadSpeed = clampLookaheadSpeed(settings.lookaheadSpeed);
  const startTime = Number.isFinite(Number(initialTime)) ? Math.max(0, Number(initialTime)) : 0;
  const normalizedMediaKey =
    typeof mediaKey === 'string' && mediaKey.trim() ? mediaKey.trim() : null;
  const initialIsDrm = Boolean(isDrm || isDrmMediaKey(normalizedMediaKey) || isDrmUrl(tabUrl));
  const initialLangState = buildInitialAudioLanguageState(settings, audioLanguage, audioLanguageLabel);

  await chrome.storage.session.set({
    captureState: 'starting',
    captureMode: 'lookahead',
    activeTabId: tabId,
    activeTabTitle: tabTitle || '',
    activeMediaKey: normalizedMediaKey,
    activeMediaTime: startTime,
    activeMediaDuration: null,
    activeIsDrm: initialIsDrm,
    leadTabId: tabId,
    viewerTabId: null,
    leadTime: startTime,
    viewerTime: startTime,
    leadPaused: false,
    viewerPaused: true,
    leadCaptureSpeed: lookaheadSpeed,
    lookaheadBuffering: true,
    lookaheadDelaySec: delaySec,
    lookaheadUrl: tabUrl || '',
    usingCache: true,
    cachedCueCount: 0,
    transcribedSec: 0,
    ...initialLangState,
    lastError: '',
    wsState: 'connecting',
    lastSubtitle: null
  });
  await updateBadge('starting', 'connecting', 'lookahead');

  let createdViewerTabId = null;

  try {
    // Hide any previously attached overlay on the lead tab so it doesn't compete with lead sync
    await sendToTab(tabId, { type: 'OVERLAY_HIDE' });
    await ensureAudioLangProbe(tabId);

    await ensureOffscreenDocument();

    const offscreenResp = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START',
      streamId,
      tabId,
      passthroughAudio: false,
      captureSpeed: lookaheadSpeed,
      config: await buildOffscreenConfig(settings, true, initialIsDrm, initialLangState.effectiveAsrLanguage)
    });

    if (!offscreenResp?.ok) {
      throw new Error(offscreenResp?.error || i18n.t('err_offscreen_capture_failed'));
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['i18n.js', 'content/lookahead-lead.js']
    });

    await sendToTab(tabId, {
      type: 'LEAD_CONTROL',
      action: 'init',
      drmMode: initialIsDrm,
      leadDelaySec: delaySec,
      playbackRate: lookaheadSpeed,
      initialTime: startTime,
      autoPlay: true
    });

    await sendToOffscreen({
      type: 'OFFSCREEN_MEDIA_SYNC',
      currentTime: startTime,
      paused: false,
      playbackRate: 1,
      duration: null
    });

    const leadTab = await chrome.tabs.get(tabId);
    const targetUrl = tabUrl || leadTab.url;
    if (!targetUrl) {
      throw new Error(i18n.t('err_lookahead_no_url'));
    }

    const viewerTab = await chrome.tabs.create({
      url: targetUrl,
      windowId: leadTab.windowId,
      index: leadTab.index + 1,
      active: true
    });
    createdViewerTabId = viewerTab.id;

    await chrome.storage.session.set({
      activeTabId: createdViewerTabId,
      viewerTabId: createdViewerTabId,
      activeTabUrl: targetUrl,
      lookaheadUrl: targetUrl
    });

    const loadResult = await waitForTabComplete(createdViewerTabId, 12000);
    if (loadResult.removed) {
      throw new Error(i18n.t('err_lookahead_viewer_closed'));
    }

    const latestSession = await getSession();
    if (
      latestSession.captureState !== 'starting' ||
      latestSession.leadTabId !== tabId ||
      latestSession.viewerTabId !== createdViewerTabId
    ) {
      return { ok: false, error: i18n.t('err_lookahead_cancelled') };
    }

    await ensureAudioLangProbe(createdViewerTabId);
    await chrome.scripting.executeScript({
      target: { tabId: createdViewerTabId },
      files: ['i18n.js', 'content/overlay-renderer.js', 'content/word-ai.js', 'content/overlay.js']
    });

    const latestAfterInject = await getSession();
    const resolvedMediaKey = latestAfterInject.activeMediaKey || normalizedMediaKey;
    const resolvedIsDrm = resolveIsDrm(latestAfterInject, {
      mediaKey: resolvedMediaKey,
      url: targetUrl,
      hasDrm: initialIsDrm
    });
    const effLang = getSessionEffectiveLanguages(settings, latestAfterInject);
    const initialCache = resolvedMediaKey
      ? await getTitleCache(resolvedMediaKey, effLang.cacheLanguage, { ephemeral: resolvedIsDrm })
      : null;
    const alreadyCovered = Boolean(
      initialCache &&
      initialCache.cues.length > 0 &&
      isTimeCoveredInRanges(startTime, initialCache.coveredRanges, 0.25)
    );
    const currentLeadTime = Number.isFinite(latestAfterInject.leadTime)
      ? latestAfterInject.leadTime
      : startTime;
    const cushionReady = alreadyCovered || currentLeadTime - startTime >= delaySec;

    if (resolvedIsDrm && resolvedMediaKey) {
      await trackDrmTab(tabId, resolvedMediaKey, effLang.cacheLanguage);
      await trackDrmTab(createdViewerTabId, resolvedMediaKey, effLang.cacheLanguage);
    }

    await chrome.storage.session.set({
      captureState: 'capturing',
      captureMode: 'lookahead',
      activeTabId: createdViewerTabId,
      activeTabTitle: tabTitle || viewerTab.title || '',
      activeMediaKey: resolvedMediaKey,
      activeMediaTime: currentLeadTime,
      activeIsDrm: resolvedIsDrm,
      lastDrmWindowCenter: resolvedIsDrm ? startTime : null,
      leadTabId: tabId,
      viewerTabId: createdViewerTabId,
      leadTime: currentLeadTime,
      viewerTime: startTime,
      viewerPaused: !cushionReady,
      lookaheadBuffering: !cushionReady,
      lookaheadDelaySec: delaySec,
      lookaheadUrl: targetUrl,
      usingCache: true,
      cachedCueCount: initialCache ? initialCache.cues.length : 0,
      transcribedSec: initialCache ? coveredSec(initialCache.coveredRanges) : 0,
      effectiveCacheLanguage: effLang.cacheLanguage,
      effectiveAsrLanguage: effLang.asrLanguage,
      transcript: resolvedIsDrm ? [] : (initialCache ? initialCache.cues.slice(-MAX_TRANSCRIPT_ITEMS) : []),
      lastError: ''
    });

    await updateBadge('capturing', latestAfterInject.wsState || 'connecting', 'lookahead');

    await sendToTab(createdViewerTabId, {
      type: 'OVERLAY_CONFIG',
      settings,
      status: latestAfterInject.wsState === 'error' ? 'error' : 'ready',
      cacheOnly: false,
      lookaheadViewer: true,
      drmMode: resolvedIsDrm,
      lookaheadDelaySec: delaySec,
      buffering: !cushionReady,
      initialTime: startTime
    });

    if (initialCache) {
      await pushCacheToTab(createdViewerTabId, {
        type: 'CACHE_LOADED',
        mediaKey: resolvedMediaKey,
        language: effLang.cacheLanguage,
        cache: initialCache,
        centerTime: startTime,
        isDrm: resolvedIsDrm,
        extra: { cacheOnly: false, lookaheadViewer: true }
      });
    }

    await sendToTab(createdViewerTabId, {
      type: 'LOOKAHEAD_PROGRESS',
      buffering: !cushionReady,
      leadTime: currentLeadTime,
      viewerTime: startTime,
      delaySec,
      readyToPlay: cushionReady,
      seekTo: startTime
    });

    return { ok: true, leadTabId: tabId, viewerTabId: createdViewerTabId };
  } catch (err) {
    const message = err?.message || String(err);
    await sendToTab(tabId, { type: 'LEAD_CONTROL', action: 'restore' });
    if (createdViewerTabId != null) {
      await sendToTab(createdViewerTabId, { type: 'OVERLAY_HIDE' });
    }
    await closeOffscreenDocument();
    await chrome.storage.session.set({
      captureState: 'idle',
      captureMode: 'live',
      activeTabId: null,
      activeTabTitle: '',
      activeMediaKey: null,
      activeMediaTime: null,
      leadTabId: null,
      viewerTabId: null,
      leadTime: null,
      viewerTime: null,
      leadPaused: false,
      viewerPaused: false,
      leadCaptureSpeed: 1,
  leadZeroAudioSince: null,
      lookaheadBuffering: false,
      lookaheadUrl: '',
      usingCache: false,
      cachedCueCount: 0,
      transcribedSec: 0,
      ...RESET_AUDIO_LANG_STATE,
      wsState: 'disconnected',
      lastError: message
    });
    await updateBadge('idle', 'disconnected', 'live');
    return { ok: false, error: message };
  }
}

async function coordinateLookahead(session) {
  if (
    !session ||
    session.captureMode !== 'lookahead' ||
    session.captureState !== 'capturing' ||
    session.leadTabId == null ||
    session.viewerTabId == null
  ) {
    return;
  }

  const delaySec = clampLookaheadDelay(session.lookaheadDelaySec);
  const leadTime = Number.isFinite(session.leadTime) ? session.leadTime : null;
  const viewerTime = Number.isFinite(session.viewerTime) ? session.viewerTime : null;
  if (leadTime === null || viewerTime === null) return;

  const cushion = leadTime - viewerTime;

  // Self-healing catch-up: if the lead tab fell behind the viewer (e.g. player reverted
  // an earlier seek or reloaded), pull the lead tab forward cleanly.
  if (cushion < -3.5) {
    const now = Date.now();
    if (now - (session.leadSeekSentAt || 0) >= 3000) {
      await chrome.storage.session.set({
        leadSeekSentAt: now,
        leadPaused: false
      });
      await sendToOffscreen({ type: 'OFFSCREEN_SEEK', currentTime: viewerTime });
      await sendToTab(session.leadTabId, {
        type: 'LEAD_CONTROL',
        action: 'seek',
        time: viewerTime,
        autoPlay: true
      });
    }
    if (!session.lookaheadBuffering) {
      const settings = await getSettings();
      const isDrm = resolveIsDrm(session);
      const { cacheLanguage } = getSessionEffectiveLanguages(settings, session);
      const cache = session.activeMediaKey
        ? await getTitleCache(session.activeMediaKey, cacheLanguage, { ephemeral: isDrm })
        : null;
      const isCovered = Boolean(
        cache &&
        cache.cues.length > 0 &&
        isTimeCoveredInRanges(viewerTime, cache.coveredRanges, 0.25)
      );
      if (!isCovered) {
        await chrome.storage.session.set({
          lookaheadBuffering: true,
          viewerPaused: true
        });
        await sendToTab(session.viewerTabId, {
          type: 'LOOKAHEAD_PROGRESS',
          buffering: true,
          leadTime: viewerTime,
          viewerTime,
          delaySec,
          readyToPlay: false
        });
        await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
        return;
      }
    }
  }

  if (session.lookaheadBuffering) {
    if (cushion >= delaySec) {
      await chrome.storage.session.set({
        lookaheadBuffering: false,
        viewerPaused: false
      });
      await sendToTab(session.viewerTabId, {
        type: 'LOOKAHEAD_PROGRESS',
        buffering: false,
        leadTime,
        viewerTime,
        delaySec,
        readyToPlay: true
      });
      await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
    } else {
      if (session.leadPaused) {
        await sendToTab(session.leadTabId, { type: 'LEAD_CONTROL', action: 'play' });
        await chrome.storage.session.set({ leadPaused: false });
      }
      await sendToTab(session.viewerTabId, {
        type: 'LOOKAHEAD_PROGRESS',
        buffering: true,
        leadTime,
        viewerTime,
        delaySec,
        readyToPlay: false
      });
    }
    return;
  }

  if (session.viewerPaused) {
    if (cushion >= delaySec + 4 && !session.leadPaused) {
      await sendToTab(session.leadTabId, { type: 'LEAD_CONTROL', action: 'pause' });
      await chrome.storage.session.set({ leadPaused: true });
    }
    return;
  }

  // Viewer is actively playing: throttle lead tab so it stays inside a healthy cushion band
  if (cushion > delaySec + 12 && !session.leadPaused) {
    await sendToTab(session.leadTabId, { type: 'LEAD_CONTROL', action: 'pause' });
    await chrome.storage.session.set({ leadPaused: true });
  } else if (cushion < delaySec + 4 && session.leadPaused) {
    await sendToTab(session.leadTabId, { type: 'LEAD_CONTROL', action: 'play' });
    await chrome.storage.session.set({ leadPaused: false });
  }
}

async function resyncLeadTab() {
  const session = await getSession();
  if (
    session.captureState !== 'capturing' ||
    session.captureMode !== 'lookahead' ||
    session.leadTabId == null
  ) {
    return { ok: false, error: i18n.t('err_lookahead_inactive') };
  }

  const leadTabId = session.leadTabId;
  const viewerTabId = session.viewerTabId;
  const settings = await getSettings();
  const delaySec = clampLookaheadDelay(session.lookaheadDelaySec);
  const lookaheadSpeed = clampLookaheadSpeed(settings.lookaheadSpeed);
  const targetTime = Number.isFinite(session.viewerTime) ? Math.max(0, session.viewerTime) : 0;

  await chrome.storage.session.set({
    lookaheadBuffering: true,
    leadTime: targetTime,
    leadPaused: false,
    leadCaptureSpeed: lookaheadSpeed,
    viewerPaused: true,
    lastSubtitle: null,
    lastError: ''
  });

  if (viewerTabId != null) {
    await sendToTab(viewerTabId, {
      type: 'LOOKAHEAD_PROGRESS',
      buffering: true,
      leadTime: targetTime,
      viewerTime: targetTime,
      delaySec,
      readyToPlay: false
    });
  }
  await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });

  await sendToOffscreen({ type: 'OFFSCREEN_SET_SPEED', speed: lookaheadSpeed });
  await sendToOffscreen({ type: 'OFFSCREEN_RESET', keepSpeakers: true });
  await sendToOffscreen({ type: 'OFFSCREEN_SEEK', currentTime: targetTime });

  await chrome.tabs.reload(leadTabId);
  const loadResult = await waitForTabComplete(leadTabId, 12000);
  if (loadResult.removed) {
    return { ok: false, error: i18n.t('err_resync_lead_closed') };
  }

  const latestSession = await getSession();
  if (
    latestSession.captureState !== 'capturing' ||
    latestSession.captureMode !== 'lookahead' ||
    latestSession.leadTabId !== leadTabId
  ) {
    return { ok: false, error: i18n.t('err_resync_session_ended') };
  }

  await ensureAudioLangProbe(leadTabId);
  await chrome.scripting.executeScript({
    target: { tabId: leadTabId },
    files: ['i18n.js', 'content/lookahead-lead.js']
  });

  await sendToTab(leadTabId, {
    type: 'LEAD_CONTROL',
    action: 'init',
    drmMode: resolveIsDrm(latestSession),
    leadDelaySec: delaySec,
    playbackRate: lookaheadSpeed,
    initialTime: targetTime,
    autoPlay: true
  });

  await sendToOffscreen({
    type: 'OFFSCREEN_MEDIA_SYNC',
    currentTime: targetTime,
    paused: false,
    playbackRate: 1,
    duration: null
  });

  await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
  return { ok: true };
}

async function startCacheOnly({
  tabId,
  tabTitle,
  tabUrl = '',
  mediaKey,
  isDrm = false,
  isAudioOnly = false,
  audioLanguage = null,
  audioLanguageLabel = ''
}) {
  const session = await getSession();
  if (session.captureState === 'starting' || session.captureState === 'stopping') {
    return { ok: false, error: i18n.t('err_capture_busy') };
  }

  const normalizedMediaKey = typeof mediaKey === 'string' ? mediaKey.trim() : '';
  if (!normalizedMediaKey) {
    return { ok: false, error: i18n.t('err_cache_no_video') };
  }

  const resolvedIsDrm = Boolean(isDrm || isDrmMediaKey(normalizedMediaKey) || isDrmUrl(tabUrl));
  const settings = await getSettings();
  const initialLangState = buildInitialAudioLanguageState(settings, audioLanguage, audioLanguageLabel);
  const cache = await getTitleCache(normalizedMediaKey, initialLangState.effectiveCacheLanguage, {
    ephemeral: resolvedIsDrm
  });
  if (!Array.isArray(cache.cues) || cache.cues.length === 0) {
    return { ok: false, error: i18n.t('err_cache_none') };
  }

  if (session.captureState === 'capturing') {
    await stopCapture();
  }

  await ensureAudioLangProbe(tabId);

  if (resolvedIsDrm) {
    await trackDrmTab(tabId, normalizedMediaKey, initialLangState.effectiveCacheLanguage);
  }

  await chrome.storage.session.set({
    captureState: 'capturing',
    captureMode: 'cache-only',
    activeTabId: tabId,
    activeTabTitle: tabTitle || '',
    activeTabUrl: tabUrl,
    activeMediaKey: normalizedMediaKey,
    activeMediaTime: null,
    activeMediaDuration: null,
    activeIsDrm: resolvedIsDrm,
    activeIsAudioOnly: Boolean(isAudioOnly),
    lastDrmWindowCenter: resolvedIsDrm ? 0 : null,
    usingCache: true,
    cachedCueCount: cache.cues.length,
    transcribedSec: coveredSec(cache.coveredRanges),
    ...initialLangState,
    wsState: 'disconnected',
    lastError: '',
    lastSubtitle: null,
    audioRms: 0,
    transcript: resolvedIsDrm ? [] : cache.cues.slice(-MAX_TRANSCRIPT_ITEMS)
  });
  await updateBadge('capturing', 'disconnected', 'cache-only');

  await sendToTab(tabId, {
    type: 'OVERLAY_CONFIG',
    settings,
    status: 'ready',
    cacheOnly: true,
    drmMode: resolvedIsDrm
  });

  await pushCacheToTab(tabId, {
    type: 'CACHE_LOADED',
    mediaKey: normalizedMediaKey,
    language: initialLangState.effectiveCacheLanguage,
    cache,
    centerTime: 0,
    isDrm: resolvedIsDrm,
    extra: { cacheOnly: true }
  });

  return { ok: true, cueCount: cache.cues.length };
}

async function startMseLookahead({
  tabId,
  tabTitle,
  mediaKey,
  isAudioOnly = false,
  plainFileUrl = '',
  audioLanguage = null,
  audioLanguageLabel = ''
}) {
  const session = await getSession();
  if (session.captureState === 'starting' || session.captureState === 'stopping') {
    return { ok: false, error: i18n.t('err_capture_busy') };
  }

  // The popup offers Live Transcribe at the edge of a live stream; this catches a stream
  // recognised as live only after the popup rendered (detection needs a few seconds of playback).
  // Behind the edge (delayed live) the player buffers well ahead again: Buffer can run.
  const probe = await chrome.tabs.sendMessage(tabId, { type: 'PROBE_MEDIA_INFO' }).catch(() => null);
  const liveDelayed = Boolean(probe?.isLive) && Number(probe.liveBehindSec) >= DELAYED_LIVE_MIN_SEC;
  if (probe?.isLive && !liveDelayed) {
    return {
      ok: false,
      error: i18n.t('err_live_edge_no_buffer')
    };
  }

  if (session.captureState === 'capturing') {
    await stopCapture();
  }

  const settings = await getSettings();
  const normalizedMediaKey =
    typeof mediaKey === 'string' && mediaKey.trim() ? mediaKey.trim() : null;
  const initialLangState = buildInitialAudioLanguageState(settings, audioLanguage, audioLanguageLabel);

  await chrome.storage.session.set({
    captureState: 'starting',
    captureMode: 'mse-preload',
    liveDelayed,
    activeTabId: tabId,
    activeTabTitle: tabTitle || '',
    activeTabUrl: (await chrome.tabs.get(tabId).catch(() => null))?.url || '',
    activeMediaKey: normalizedMediaKey,
    activeMediaTime: null,
    activeMediaDuration: Number.isFinite(probe?.duration) && probe.duration > 0 ? probe.duration : null,
    activeIsDrm: false,
    activeIsAudioOnly: Boolean(isAudioOnly || probe?.isAudioOnly),
    lastDrmWindowCenter: null,
    leadTabId: null,
    viewerTabId: null,
    leadTime: null,
    viewerTime: null,
    leadPaused: false,
    viewerPaused: false,
    leadCaptureSpeed: 1,
    leadZeroAudioSince: null,
    lookaheadBuffering: false,
    lookaheadUrl: '',
    usingCache: true,
    cachedCueCount: 0,
    transcribedSec: 0,
    ...initialLangState,
    lastError: '',
    wsState: 'connecting',
    lastSubtitle: null,
    audioRms: 0
  });
  await updateBadge('starting', 'connecting', 'mse-preload');

  try {
    await ensureAudioLangProbe(tabId);
    const initialCache = normalizedMediaKey
      ? await getTitleCache(normalizedMediaKey, initialLangState.effectiveCacheLanguage)
      : { cues: [], coveredRanges: [] };

    await ensureOffscreenDocument();

    const resolvedPlainFileUrl =
      (typeof plainFileUrl === 'string' && /^https?:/i.test(plainFileUrl) ? plainFileUrl : '') ||
      (typeof probe?.plainFileSrc === 'string' && /^https?:/i.test(probe.plainFileSrc) ? probe.plainFileSrc : '');

    const offscreenResp = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START_MSE',
      tabId,
      plainFileUrl: resolvedPlainFileUrl,
      coveredRanges: initialCache.coveredRanges,
      startSec: Number.isFinite(probe?.currentTime) ? probe.currentTime : 0,
      config: await buildOffscreenConfig(settings, true, false, initialLangState.effectiveAsrLanguage)
    });

    if (!offscreenResp?.ok) {
      throw new Error(offscreenResp?.error || i18n.t('err_offscreen_mse_failed'));
    }

    await chrome.storage.session.set({
      captureState: 'capturing',
      captureMode: 'mse-preload',
      activeTabId: tabId,
      activeTabTitle: tabTitle || '',
      activeMediaKey: normalizedMediaKey,
      activeIsDrm: false,
      lastDrmWindowCenter: null,
      usingCache: true,
      cachedCueCount: initialCache.cues.length,
      transcribedSec: coveredSec(initialCache.coveredRanges),
      transcript: initialCache.cues.slice(-MAX_TRANSCRIPT_ITEMS),
      lastError: ''
    });
    await updateBadge('capturing', 'connecting', 'mse-preload');

    await sendToTab(tabId, {
      type: 'OVERLAY_CONFIG',
      settings,
      status: 'ready',
      cacheOnly: false,
      lookaheadViewer: false,
      msePreload: true,
      drmMode: false,
      resetMse: true
    });

    await sendToTab(tabId, {
      type: 'CACHE_LOADED',
      mediaKey: normalizedMediaKey,
      language: initialLangState.effectiveCacheLanguage,
      cues: initialCache.cues,
      coveredRanges: initialCache.coveredRanges,
      cacheOnly: false,
      lookaheadViewer: false,
      msePreload: true
    });

    return { ok: true, cueCount: initialCache.cues.length };
  } catch (err) {
    const message = err?.message || String(err);
    await closeOffscreenDocument();
    await chrome.storage.session.set({
      captureState: 'idle',
      captureMode: 'live',
      activeTabId: null,
      activeTabTitle: '',
      activeMediaKey: null,
      activeMediaTime: null,
      usingCache: false,
      cachedCueCount: 0,
      transcribedSec: 0,
      liveDelayed: false,
      ...RESET_AUDIO_LANG_STATE,
      wsState: 'disconnected',
      lastError: message
    });
    await updateBadge('idle', 'disconnected', 'live');
    return { ok: false, error: message };
  }
}

async function stopCapture({ closedTabId = null } = {}) {
  const session = await getSession();
  if (session.captureState === 'idle' || session.captureState === 'stopping') {
    return { ok: true };
  }

  // Restart the idle countdown so the server stops SERVER_IDLE_MINUTES after the last use.
  if (nativeServerPort) await chrome.alarms.create(SERVER_IDLE_ALARM_NAME, { delayInMinutes: SERVER_IDLE_MINUTES });

  const prevTabId = session.activeTabId;
  const leadTabId = session.leadTabId;
  const viewerTabId = session.viewerTabId;
  const wasCacheOnly = session.captureMode === 'cache-only';
  const wasLookahead = session.captureMode === 'lookahead';
  const wasLive = session.captureMode === 'live';
  await chrome.storage.session.set({ captureState: 'stopping' });
  await capturedFullscreen.clear(prevTabId);

  try {
    if (wasLive && prevTabId != null && prevTabId !== closedTabId) {
      // Restore the page's native volume/muted before tabCapture unmutes the tab.
      await disableVolumeHook(prevTabId);
    }

    if (!wasCacheOnly && (await hasOffscreenDocument())) {
      try {
        await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_STOP' });
      } catch {
        // Offscreen may already be gone
      }
      await closeOffscreenDocument();
    }

    if (wasLookahead) {
      if (viewerTabId != null && viewerTabId !== closedTabId) {
        await sendToTab(viewerTabId, { type: 'OVERLAY_HIDE' });
      }
      if (leadTabId != null && leadTabId !== closedTabId) {
        await sendToTab(leadTabId, { type: 'LEAD_CONTROL', action: 'restore' });
      }

      // If user clicked Stop while watching on viewerTabId, close the background lead tab
      // so they are not left with duplicate tabs; otherwise keep leadTabId restored.
      if (
        closedTabId == null &&
        leadTabId != null &&
        viewerTabId != null &&
        leadTabId !== viewerTabId
      ) {
        try {
          const viewerTab = await chrome.tabs.get(viewerTabId);
          if (viewerTab?.active) {
            await chrome.tabs.remove(leadTabId);
          }
        } catch {
          // Viewer tab may already be gone; leave lead tab restored
        }
      }
    } else if (prevTabId != null && prevTabId !== closedTabId) {
      await sendToTab(prevTabId, { type: 'OVERLAY_HIDE' });
    }
  } finally {
    await chrome.storage.session.set({
      captureState: 'idle',
      captureMode: 'live',
      activeTabId: null,
      activeTabTitle: '',
      activeTabUrl: '',
      // The stopped page's media must not linger: the popup falls back to the active tab's.
      activeMediaKey: null,
      activeMediaTime: null,
      activeMediaDuration: null,
      activeIsDrm: false,
      activeIsAudioOnly: false,
      lastDrmWindowCenter: null,
      cachedCueCount: 0,
      transcribedSec: 0,
      liveDelayed: false,
      leadTabId: null,
      viewerTabId: null,
      leadTime: null,
      viewerTime: null,
      leadPaused: false,
      viewerPaused: false,
      leadCaptureSpeed: 1,
      leadZeroAudioSince: null,
      lookaheadBuffering: false,
      lookaheadUrl: '',
      usingCache: false,
      ...RESET_AUDIO_LANG_STATE,
      wsState: 'disconnected',
      activeEngine: null,
      audioRms: 0
    });
    await archiveSpeedStats();
    await updateBadge('idle', 'disconnected', 'live');
    await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
  }

  return { ok: true };
}

async function handleAsrEvent(tabId, payload) {
  const session = await getSession();
  const isLookahead = session.captureMode === 'lookahead';
  const isMsePreload = session.captureMode === 'mse-preload';
  const isStudioCachedMode = isLookahead || isMsePreload;
  const isActive =
    session.captureState === 'capturing' ||
    session.captureState === 'stopping' ||
    (isLookahead && session.captureState === 'starting');
  const matchesTab = isLookahead
    ? session.leadTabId === tabId
    : session.activeTabId === tabId;
  if (!isActive || !matchesTab) return;

  const overlayTabId = isLookahead ? session.viewerTabId : session.activeTabId;

  if (payload.type === 'ready') {
    const backendInfo = {
      backend: payload.backend,
      engine: payload.engine,
      model: payload.model,
      platform: payload.platform,
      models: payload.models || null,
      qualityMode: payload.qualityMode || null
    };
    await chrome.storage.session.set({ backendInfo, lastError: '' });
    if (session.captureState === 'capturing' && overlayTabId != null) {
      await sendToTab(overlayTabId, { type: 'OVERLAY_STATUS', status: 'ready', backendInfo });
    }
    await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
    return;
  }

  if (payload.type === 'error') {
    const errText = localize(payload.message) || i18n.t('err_asr_backend');
    await chrome.storage.session.set({ lastError: errText });
    if (session.captureState === 'capturing' && overlayTabId != null) {
      await sendToTab(overlayTabId, { type: 'OVERLAY_STATUS', status: 'error', message: errText });
    }
    await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
    return;
  }

  if (payload.type === 'subtitle') {
    if (!isStudioCachedMode && session.usingCache) return;

    const isFinal = Boolean(payload.isFinal);
    if ((session.captureState === 'stopping' || isStudioCachedMode) && !isFinal) return;

    const rawConfirmed = typeof payload.confirmedText === 'string' ? payload.confirmedText : null;
    const rawLive = typeof payload.liveText === 'string' ? payload.liveText : null;
    const fallbackText = [rawConfirmed, rawLive]
      .filter((part) => typeof part === 'string' && part.trim().length > 0)
      .join(' ');
    const text = (payload.text || fallbackText || '').trim();
    if (!text) return;

    const startSec =
      typeof payload.startSec === 'number' && Number.isFinite(payload.startSec)
        ? payload.startSec
        : null;
    const endSec =
      typeof payload.endSec === 'number' && Number.isFinite(payload.endSec)
        ? payload.endSec
        : null;

    const subtitle = {
      id: payload.id,
      text,
      confirmedText: rawConfirmed !== null ? rawConfirmed : (isFinal ? text : ''),
      liveText: rawLive !== null ? rawLive : (isFinal ? '' : text),
      tier: payload.tier ?? null,
      isFinal,
      startSec,
      endSec,
      speakerId: Number.isInteger(payload.speakerId) ? payload.speakerId : 0,
      words: Array.isArray(payload.words) ? payload.words : [],
      latencyMs: payload.latencyMs ?? null,
      audioSec: payload.audioSec ?? null,
      timestamp: Date.now()
    };

    if (isFinal && payload.latencyMs > 0 && payload.audioSec > 0) {
      recordSpeedSample(session.captureMode, {
        audioSec: payload.audioSec,
        ms: payload.latencyMs,
        model: payload.modelTier || 'unknown',
        engine: payload.engine === 'browser' ? 'browser' : 'native',
        at: Date.now()
      });
    }
    // Buffer mode diagnostics (DevTools "Verbose" level): leadSec < 0 means the server is
    // committing audio the viewer already watched, i.e. transcription fell behind playback.
    if (isMsePreload && isFinal && endSec !== null && Number.isFinite(session.activeMediaTime)) {
      console.debug('[subdat] buffer final', {
        endSec, playheadSec: session.activeMediaTime, leadSec: +(endSec - session.activeMediaTime).toFixed(1),
        model: payload.modelTier, chunkSec: payload.audioSec, wallMs: payload.latencyMs
      });
    }

    const isDrm = resolveIsDrm(session);
    const nextState = isDrm
      ? { lastSubtitle: null, transcript: [], lastError: '' }
      : { lastSubtitle: subtitle, lastError: '' };
    let updatedCache = null;

    if (subtitle.isFinal) {
      const settings = await getSettings();
      const effLang = getSessionEffectiveLanguages(settings, session);
      const isAutoSetting = (settings.language || 'auto').trim().toLowerCase() === 'auto';
      let nextAutoCueIds = Array.isArray(session.sessionAutoCueIds) ? [...session.sessionAutoCueIds] : [];

      if (session.activeMediaKey && (isStudioCachedMode || !session.usingCache)) {
        updatedCache = await upsertCue(
          session.activeMediaKey,
          effLang.cacheLanguage,
          session.activeTabTitle,
          subtitle,
          { ephemeral: isDrm }
        );
        if (effLang.cacheLanguage === 'auto' && isAutoSetting && session.detectedAudioSource !== 'player') {
          const fallbackStart = Math.round(Math.max(0, subtitle.startSec ?? 0) * 1000);
          const fallbackEnd = Math.round(Math.max(0, subtitle.endSec ?? subtitle.startSec ?? 0) * 1000);
          const cueId = subtitle.id ?? `cue-${fallbackStart}-${fallbackEnd}`;
          nextAutoCueIds = [...nextAutoCueIds.filter((id) => id !== cueId), cueId].slice(-10);
          nextState.sessionAutoCueIds = nextAutoCueIds;
        }
        if (!isDrm) {
          nextState.transcript = updatedCache.cues.slice(-MAX_TRANSCRIPT_ITEMS);
        }
        nextState.cachedCueCount = updatedCache.cues.length;
        nextState.transcribedSec = coveredSec(updatedCache.coveredRanges);
      } else if (!isDrm) {
        const history = Array.isArray(session.transcript) ? [...session.transcript] : [];
        const existingIdx = history.findIndex((item) => item.id === subtitle.id);
        if (existingIdx >= 0) {
          history[existingIdx] = subtitle;
        } else {
          history.push(subtitle);
        }
        if (history.length > MAX_TRANSCRIPT_ITEMS) {
          history.splice(0, history.length - MAX_TRANSCRIPT_ITEMS);
        }
        nextState.transcript = history;
      }

      // Tier-2 text-LID fallback (ONLY when settings.language === 'auto' and no player audio language detected)
      if (isAutoSetting && session.detectedAudioSource !== 'player' && !session.detectedAudioLanguage) {
        const det = detectTextLanguage(subtitle.text);
        if (!det) {
          nextState.textLidCandidateLang = null;
          nextState.textLidCandidateHits = 0;
          nextState.textLidCandidateWords = 0;
        } else {
          const hits = det.language === session.textLidCandidateLang
            ? (session.textLidCandidateHits || 0) + 1
            : 1;
          const words = det.language === session.textLidCandidateLang
            ? (session.textLidCandidateWords || 0) + (det.wordCount || 0)
            : (det.wordCount || 0);
          nextState.textLidCandidateLang = det.language;
          nextState.textLidCandidateHits = hits;
          nextState.textLidCandidateWords = words;

          const meetsThreshold = hits >= 2 && (det.isNonLatin ? words >= 4 : words >= 8);
          if (meetsThreshold) {
            if (session.activeMediaKey && nextAutoCueIds.length > 0) {
              const autoCache = await getTitleCache(session.activeMediaKey, 'auto', { ephemeral: isDrm });
              const idSet = new Set(nextAutoCueIds);
              const cuesToCopy = (autoCache.cues || []).filter((c) => c && idSet.has(c.id));
              for (const cue of cuesToCopy) {
                await upsertCue(
                  session.activeMediaKey,
                  det.language,
                  session.activeTabTitle,
                  cue,
                  { ephemeral: isDrm }
                );
              }
            }
            await handleAudioLanguageUpdate(session, settings, {
              audioLanguage: det.language,
              audioLanguageLabel: '',
              source: 'text',
              overlayTabId,
              isDrm,
              isCacheOnly: false,
              isLookahead,
              isMsePreload
            });
            return;
          }
        }
      }
    }

    await chrome.storage.session.set(nextState);
    if (session.captureState === 'capturing' && overlayTabId != null) {
      if (!isStudioCachedMode) {
        await sendToTab(overlayTabId, { type: 'SUBTITLE_UPDATE', subtitle });
      }
      if (updatedCache) {
        const centerTime = isLookahead
          ? (Number.isFinite(session.viewerTime) ? session.viewerTime : 0)
          : (Number.isFinite(session.activeMediaTime) ? session.activeMediaTime : 0);
        await pushCacheToTab(overlayTabId, {
          type: 'CACHE_UPDATED',
          mediaKey: session.activeMediaKey,
          cache: updatedCache,
          centerTime,
          isDrm
        });
      }
    }
    if (updatedCache || isDrm) {
      await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
    } else {
      await broadcastToExtensionViews({ type: 'SUBTITLE_UPDATE', subtitle });
    }
  }
}

// Top-level synchronous listener registrations (MV3 requirement)

// A browser restart kills an in-flight model download (it lives in the offscreen document).
chrome.runtime.onStartup.addListener(async () => {
  const { browserModel } = await chrome.storage.local.get('browserModel');
  if (browserModel?.state === 'downloading') {
    await chrome.storage.local.set({ browserModel: { ...browserModel, state: 'error', error: i18n.t('err_model_download_interrupted') } });
  }
});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') }).catch(() => {});
  }
  // An extension reload/update kills the offscreen document mid-download.
  const { browserModel } = await chrome.storage.local.get('browserModel');
  if (browserModel?.state === 'downloading') {
    await chrome.storage.local.set({ browserModel: { ...browserModel, state: 'error', error: i18n.t('err_model_download_interrupted') } });
  }
  await chrome.storage.session.set(DEFAULT_SESSION);
  try {
    await purgeDrmRecordsFromIndexedDb();
    const purgeRes = await purgeExpiredSessionCaches();
    await syncDrmPurgeAlarm(purgeRes?.nextExpiresAt ?? null);
  } catch {
    // Ignore IndexedDB cleanup errors
  }
  await syncDynamicMseContentScript();
  await syncPageDblclickScript();
  await updateBadge('idle', 'disconnected');
  chrome.contextMenus.create({ id: 'look-up-word', title: i18n.t('menu_look_up'), contexts: ['selection'] }, () => void chrome.runtime.lastError);
});

// Word lookup on any web page (right-click a selection, or the Alt+L shortcut): both grant activeTab,
// so the overlay (card only, no captions) is injected into that frame on demand; it reads the selection.
async function lookUpSelection(tabId, frameId = 0) {
  if (tabId == null || tabId < 0) return;
  try {
    const target = { tabId, frameIds: [frameId] };
    await chrome.scripting.executeScript({ target, files: ['i18n.js', 'content/overlay-renderer.js', 'content/word-ai.js', 'content/overlay.js'] });
    await chrome.tabs.sendMessage(tabId, { type: 'PAGE_WORD_LOOKUP', settings: await getSettings() }, { frameId });
  } catch {
    // A page the extension can't script (chrome://, the Web Store, a PDF)
  }
}
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'look-up-word') lookUpSelection(tab?.id, info.frameId || 0);
});
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'look-up-word') lookUpSelection(tab?.id);
});

if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener(async () => {
    await syncDynamicMseContentScript();
    await syncPageDblclickScript();
  });
}

if (chrome.permissions?.onRemoved) {
  chrome.permissions.onRemoved.addListener(async () => {
    await syncDynamicMseContentScript();
    await syncPageDblclickScript();
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port?.name === 'subdat-drm-keepalive') {
    port.onMessage.addListener(() => {
      // Lightweight heartbeat keeps volatile in-RAM DRM key alive while tab is open
    });
  }
});

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm?.name === DRM_PURGE_ALARM_NAME) {
      const purgeRes = await purgeExpiredSessionCaches();
      await syncDrmPurgeAlarm(purgeRes?.nextExpiresAt ?? null);
      await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
    } else if (alarm?.name === SERVER_IDLE_ALARM_NAME) {
      await handleServerIdleAlarm();
    }
  });
}

chrome.runtime.onStartup.addListener(async () => {
  try {
    await purgeDrmRecordsFromIndexedDb();
    const purgeRes = await purgeExpiredSessionCaches();
    await syncDrmPurgeAlarm(purgeRes?.nextExpiresAt ?? null);
    await syncDynamicMseContentScript();
  } catch {
    // Ignore cleanup errors
  }
});

chrome.tabs.onUpdated.addListener(async (updatedTabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') {
    await forgetFullscreenFrame(updatedTabId);
    await capturedFullscreen.clear(updatedTabId);
  }
  if (changeInfo.url) {
    // The captured tab went to another page or video (also YouTube SPA navigation): the
    // overlay, MSE hook and media timeline of the old page are gone, so end the session.
    const session = await getSession();
    if (session.captureState === 'capturing' && updatedTabId === session.activeTabId) {
      if (mediaPageChanged(session.activeTabUrl, changeInfo.url)) {
        await stopCapture();
        return;
      }
      await chrome.storage.session.set({ activeTabUrl: changeInfo.url });
    }
  }
  if (changeInfo.status !== 'complete') return;
  const session = await getSession();
  if (session.captureState !== 'capturing') return;

  const isLeadTabReload = session.captureMode === 'lookahead' && session.leadTabId === updatedTabId;
  if (!isLeadTabReload) return;

  try {
    const settings = await getSettings();
    const targetSpeed = clampLookaheadSpeed(session.leadCaptureSpeed || settings.lookaheadSpeed);
    const resumeTime = Number.isFinite(session.leadTime) ? Math.max(0, session.leadTime) : 0;

    if (tab?.url && isDrmUrl(tab.url) && !session.activeIsDrm) {
      await chrome.storage.session.set({ activeIsDrm: true });
    }

    await ensureAudioLangProbe(updatedTabId);
    await chrome.scripting.executeScript({
      target: { tabId: updatedTabId },
      files: ['i18n.js', 'content/lookahead-lead.js']
    });

    await sendToTab(updatedTabId, {
      type: 'LEAD_CONTROL',
      action: 'init',
      drmMode: resolveIsDrm(session, { url: tab?.url || '' }),
      leadDelaySec: clampLookaheadDelay(session.lookaheadDelaySec),
      playbackRate: targetSpeed,
      initialTime: resumeTime,
      autoPlay: !session.leadPaused
    });
  } catch {
    // Tab may have navigated to an unscriptable page or closed
  }
});

chrome.tabs.onRemoved.addListener(async (closedTabId) => {
  await handleDrmTabClosed(closedTabId);
  await forgetFullscreenFrame(closedTabId);
  await capturedFullscreen.clear(closedTabId);
  const session = await getSession();
  if (session.captureState === 'idle') return;
  const isTrackedTab =
    session.activeTabId === closedTabId ||
    session.leadTabId === closedTabId ||
    session.viewerTabId === closedTabId;
  if (isTrackedTab) {
    await stopCapture({ closedTabId });
  }
});

chrome.tabCapture?.onStatusChanged?.addListener((info) => {
  if (!info || info.tabId == null) return;
  if (info.status === 'active' && typeof info.fullscreen === 'boolean') {
    capturedFullscreen.sync(info.tabId, info.fullscreen);
  } else if (info.status === 'stopped' || info.status === 'error') {
    capturedFullscreen.clear(info.tabId);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return;

  (async () => {
    try {
      switch (message.type) {
        case 'GET_STATE': {
          const [settings, session] = await Promise.all([getSettings(), getSession()]);
          sendResponse({ ok: true, settings, session, nativeServerUrl });
          break;
        }

        case 'START_CAPTURE': {
          const result = await startCapture(message);
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse(result);
          break;
        }

        case 'START_LOOKAHEAD': {
          const result = await startLookahead(message);
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse(result);
          break;
        }

        case 'START_MSE_LOOKAHEAD': {
          const result = await startMseLookahead(message);
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse(result);
          break;
        }

        case 'PAGE_LOOKUP_REQUEST': {
          // Option + double-click (page-dblclick.js); a page still running it after the setting went off is ignored.
          if ((await getSettings()).pageDblclickLookup === true) await lookUpSelection(sender.tab?.id, sender.frameId || 0);
          sendResponse({ ok: true });
          break;
        }

        case 'SYNC_MSE_CONTENT_SCRIPTS': {
          await syncDynamicMseContentScript();
          sendResponse({ ok: true });
          break;
        }

        case 'TAB_FULLSCREEN_CHANGE': {
          if (sender.tab?.id != null && sender.frameId === 0) {
            await capturedFullscreen.sync(sender.tab.id, Boolean(message.active));
          }
          sendResponse({ ok: true });
          break;
        }

        // Fullscreen frame renderer <-> top-frame engine (frame 0), see overlay-frame-host.js.
        case 'FRAME_RENDERER_FULLSCREEN': {
          const tabId = sender.tab?.id;
          if (tabId == null || sender.frameId == null) {
            sendResponse({ ok: false });
            break;
          }
          const frames = await readFullscreenFrames();
          if (message.active) {
            frames[tabId] = sender.frameId;
          } else if (frames[tabId] === sender.frameId) {
            delete frames[tabId];
          } else {
            sendResponse({ ok: true }); // a frame we no longer track left fullscreen
            break;
          }
          await chrome.storage.session.set({ [FULLSCREEN_FRAMES_KEY]: frames });
          await sendToTab(tabId, { type: 'FULLSCREEN_RENDERER_STATE', active: Boolean(message.active) }, { frameId: 0 });
          await capturedFullscreen.sync(tabId, Boolean(message.active));
          sendResponse({ ok: true });
          break;
        }

        case 'RENDER_MODEL_RELAY': {
          const tabId = sender.tab?.id;
          const frameId = tabId != null && sender.frameId === 0 ? (await readFullscreenFrames())[tabId] : null;
          if (frameId != null) {
            await sendToTab(tabId, { type: 'RENDER_MODEL', model: message.model }, { frameId });
          }
          sendResponse({ ok: true });
          break;
        }

        case 'FRAME_RENDERER_ACTION': {
          if (sender.tab?.id != null && message.action) {
            await sendToTab(sender.tab.id, { type: 'RENDERER_ACTION', action: message.action }, { frameId: 0 });
          }
          sendResponse({ ok: true });
          break;
        }

        case 'MSE_DECODED_SEGMENT': {
          const session = await getSession();
          if (
            session.captureMode !== 'mse-preload' ||
            session.captureState !== 'capturing' ||
            !sender.tab ||
            sender.tab.id !== session.activeTabId
          ) {
            sendResponse({ ok: false });
            break;
          }
          await sendToOffscreen({
            type: 'OFFSCREEN_MSE_SEGMENT',
            startSec: message.startSec,
            durationSec: message.durationSec,
            pcmBase64: message.pcmBase64
          });
          sendResponse({ ok: true });
          break;
        }

        case 'OFFSCREEN_MEDIA_DURATION': {
          const session = await getSession();
          const duration = Number(message.duration);
          if (
            session.captureState === 'capturing' &&
            session.activeTabId === message.tabId &&
            Number.isFinite(duration) &&
            duration > 0 &&
            !(Number.isFinite(session.activeMediaDuration) && session.activeMediaDuration > 0)
          ) {
            await chrome.storage.session.set({ activeMediaDuration: duration });
          }
          sendResponse({ ok: true });
          break;
        }

        case 'OFFSCREEN_MSE_SEGMENT_DONE': {
          const session = await getSession();
          if (
            session.captureMode === 'mse-preload' &&
            session.captureState === 'capturing' &&
            session.activeTabId === message.tabId &&
            session.activeMediaKey
          ) {
            const startSec = Number(message.startSec);
            const durationSec = Number(message.durationSec);
            if (Number.isFinite(startSec) && Number.isFinite(durationSec) && durationSec > 0) {
              const settings = await getSettings();
              const { cacheLanguage } = getSessionEffectiveLanguages(settings, session);
              const updatedCache = await markCoveredAndTrack(
                session.activeMediaKey,
                cacheLanguage,
                session.activeTabTitle,
                startSec,
                startSec + durationSec
              );
              await sendToTab(session.activeTabId, {
                type: 'CACHE_UPDATED',
                cues: updatedCache.cues,
                coveredRanges: updatedCache.coveredRanges
              });
            }
          }
          sendResponse({ ok: true });
          break;
        }

        case 'RESYNC_LEAD_TAB': {
          const result = await resyncLeadTab();
          sendResponse(result);
          break;
        }

        case 'START_CACHE_ONLY': {
          const result = await startCacheOnly(message);
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse(result);
          break;
        }

        case 'WORD_SAVE': {
          // Saved words keep sentence/film/time even on DRM sites (explicit user choice): no DRM blanking here.
          const e = message.entry || {};
          const session = await getSession();
          // The overlay sends the player title (Netflix) or the page title; the tab title otherwise.
          const filmTitle = cleanFilmTitle(String(e.filmTitle || '').trim() || sender.tab?.title || session.activeTabTitle, e.mediaKey);
          const { mediaKey, ai, frames, frameCap, pageImage, wordFrames, ...rest } = e;
          let id = await saveWord({ ...rest, filmTitle, filmKey: mediaKey || '', frames: wordFrames });
          if (ai?.status === 'ready') id = await applyAiNotes(id, ai, e.sentence); // "Explain with AI" on this line
          if (String(mediaKey).startsWith('page:')) { // a web page: no images, nothing to review
            sendResponse({ ok: true, id });
            break;
          }
          // The title's record for the Words page (image candidates, to review there).
          const pageImg = typeof pageImage === 'string' && /^https?:\/\//.test(pageImage) ? pageImage : '';
          await noteFilm(filmIdOf({ filmKey: mediaKey, filmTitle }), { frames: Array.isArray(frames) ? frames : [], pageImage: pageImg, cap: frameCap === 5 ? 5 : 3 });
          sendResponse({ ok: true, id });
          break;
        }

        case 'WORDS_UPDATE': {
          // The popup's saved-word writes (the service worker is the only writer of savedWords).
          const op = Object.hasOwn(WORDS_UPDATE_OPS, message.op) ? WORDS_UPDATE_OPS[message.op] : null;
          sendResponse(op ? { ok: true, result: await op(...(Array.isArray(message.args) ? message.args : [])) } : { ok: false, error: 'unknown op' });
          break;
        }

        case 'WORD_AI_NOTES': {
          // Background notes while watching (overlay.js backgroundNotesTick).
          sendResponse({ ok: true, id: await applyAiNotes(message.id, message.ai, message.sentence || '') });
          break;
        }

        case 'LLM_ASK': {
          // word-ai.js on a local or Gemini engine. id: LLM_ABORT cancels it (card closed, background note paused).
          const ctrl = new AbortController();
          if (message.id) llmRequests.set(message.id, ctrl);
          // A model may load for longer than the 30 s Chrome lets an idle worker live: an API call keeps it up.
          const awake = setInterval(chrome.runtime.getPlatformInfo, 20000);
          try {
            const { system, prompt, schema } = message;
            sendResponse({ ok: true, json: await askLLM({ system, prompt, schema, signal: ctrl.signal }, await llmSettings()) });
          } finally {
            clearInterval(awake);
            llmRequests.delete(message.id);
          }
          break;
        }

        case 'LLM_ABORT': {
          llmRequests.get(message.id)?.abort();
          sendResponse({ ok: true });
          break;
        }

        case 'LLM_MODELS': {
          sendResponse({ ok: true, models: await listModels(await llmSettings()) });
          break;
        }

        case 'WORD_LOOKUP': {
          const [settings, session] = await Promise.all([getSettings(), getSession()]);
          let { cacheLanguage: sourceLang } = getSessionEffectiveLanguages(settings, session);
          const explicitLang = normalizeAudioLanguage(message.lang);
          if (explicitLang) sourceLang = explicitLang;
          // A web page's word: its own language (the sentence, else the page's lang attribute), not the subtitles'.
          else if (message.page) sourceLang = detectTextLanguage(message.sentence || message.word)?.language || message.pageLang || 'en';
          if (sourceLang === 'auto') sourceLang = detectTextLanguage(message.sentence || message.word)?.language || 'en';
          const result = await lookupInContext({
            word: message.word, sentence: message.sentence || '', sourceLang, targetLang: settings.wordTargetLang || 'en',
            choose: message.choose || '', from: message.from || ''
          });
          if (!result.entries.length && !explicitLang) {
            const cld = typeof chrome?.i18n?.detectLanguage === 'function' ? (t) => chrome.i18n.detectLanguage(t) : null;
            const suggestedLang = await detectLookupLanguage(message.sentence || message.word, result.lang, cld);
            if (suggestedLang) return sendResponse({ ok: true, result: { ...result, suggestedLang } });
          }
          sendResponse({ ok: true, result });
          break;
        }

        case 'PROBE_TAB_CACHE': {
          const settings = await getSettings();
          const { cacheLanguage } = resolveEffectiveLanguages(
            message.language || settings.language,
            message.audioLanguage || null
          );
          const mediaKey =
            typeof message.mediaKey === 'string' && message.mediaKey.trim()
              ? message.mediaKey.trim()
              : null;
          const isDrm = Boolean(message.isDrm || isDrmMediaKey(mediaKey) || isDrmUrl(message.url));
          if (!mediaKey) {
            sendResponse({
              ok: true,
              mediaKey: null,
              language: cacheLanguage,
              cueCount: 0,
              coveredRanges: [],
              allImportedSrt: false,
              title: '',
              updatedAt: 0,
              sessionOnly: isDrm
            });
            break;
          }
          const cache = await getTitleCache(mediaKey, cacheLanguage, { ephemeral: isDrm });
          if (isDrm && cache.cues.length > 0 && message.tabId != null) {
            await trackDrmTab(message.tabId, mediaKey, cacheLanguage);
          }
          const allImportedSrt =
            cache.cues.length > 0 &&
            cache.cues.every((c) => typeof c?.id === 'string' && c.id.startsWith('srt-'));
          sendResponse({
            ok: true,
            mediaKey,
            language: cache.language,
            cueCount: cache.cues.length,
            coveredRanges: Array.isArray(cache.coveredRanges) ? cache.coveredRanges : [],
            allImportedSrt,
            title: isDrm ? '' : cache.title,
            updatedAt: cache.updatedAt,
            sessionOnly: isDrm
          });
          break;
        }

        case 'GET_CACHED_TRANSCRIPT': {
          const settings = await getSettings();
          const { cacheLanguage } = resolveEffectiveLanguages(
            message.language || settings.language,
            message.audioLanguage || null
          );
          const mediaKey =
            typeof message.mediaKey === 'string' && message.mediaKey.trim()
              ? message.mediaKey.trim()
              : null;
          const isDrm = Boolean(message.isDrm || isDrmMediaKey(mediaKey) || isDrmUrl(message.url));
          if (isDrm || !mediaKey) {
            sendResponse({ ok: false, cues: [], title: '' });
            break;
          }
          const cache = await getTitleCache(mediaKey, cacheLanguage, { ephemeral: false });
          sendResponse({
            ok: true,
            title: cache.title || '',
            language: cache.language,
            cues: Array.isArray(cache.cues) ? cache.cues : []
          });
          break;
        }

        case 'IMPORT_SRT': {
          const mediaKey =
            typeof message.mediaKey === 'string' && message.mediaKey.trim()
              ? message.mediaKey.trim()
              : null;
          if (!mediaKey) {
            sendResponse({ ok: false, error: i18n.t('err_no_video_key') });
            break;
          }
          const parsedCues = parseSrtToCues(message.srtText || '');
          if (parsedCues.length === 0) {
            sendResponse({ ok: false, error: i18n.t('err_srt_no_cues') });
            break;
          }

          const [settings, session] = await Promise.all([getSettings(), getSession()]);
          const isDrm = resolveIsDrm(session, {
            mediaKey,
            url: message.url || '',
            hasDrm: Boolean(message.isDrm)
          });
          const { cacheLanguage } = resolveEffectiveLanguages(
            message.language || settings.language,
            message.audioLanguage || session.detectedAudioLanguage || null
          );
          const record = await replaceTitleCache(
            mediaKey,
            cacheLanguage,
            message.title || session.activeTabTitle || '',
            parsedCues,
            { ephemeral: isDrm }
          );

          const sessionPatch = {
            transcript: isDrm ? [] : record.cues.slice(-MAX_TRANSCRIPT_ITEMS),
            cachedCueCount: record.cues.length,
            transcribedSec: coveredSec(record.coveredRanges),
            ...(isDrm ? { activeIsDrm: true, lastSubtitle: null } : {}),
            lastError: ''
          };
          if (!session.activeMediaKey || session.activeMediaKey === mediaKey) {
            sessionPatch.activeMediaKey = mediaKey;
          }
          await chrome.storage.session.set(sessionPatch);

          const targetTabId = message.tabId ?? session.activeTabId;
          if (isDrm && targetTabId != null) {
            await trackDrmTab(targetTabId, mediaKey, record.language);
          }
          if (targetTabId != null) {
            const isCacheOnly =
              session.captureState === 'capturing' &&
              session.captureMode === 'cache-only' &&
              session.activeTabId === targetTabId;
            const isLookaheadViewer =
              session.captureState === 'capturing' &&
              session.captureMode === 'lookahead' &&
              session.viewerTabId === targetTabId;
            const isMsePreload =
              session.captureState === 'capturing' &&
              session.captureMode === 'mse-preload' &&
              session.activeTabId === targetTabId;
            const centerTime = isLookaheadViewer
              ? (Number.isFinite(session.viewerTime) ? session.viewerTime : 0)
              : (Number.isFinite(session.activeMediaTime) ? session.activeMediaTime : 0);
            await pushCacheToTab(targetTabId, {
              type: 'CACHE_LOADED',
              mediaKey,
              language: record.language,
              cache: record,
              centerTime,
              isDrm,
              extra: {
                ...(isCacheOnly ? { cacheOnly: true } : {}),
                ...(isLookaheadViewer ? { lookaheadViewer: true } : {}),
                ...(isMsePreload ? { msePreload: true } : {})
              }
            });
          }

          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse({
            ok: true,
            mediaKey,
            language: record.language,
            cueCount: record.cues.length,
            coveredRangesCount: record.coveredRanges.length
          });
          break;
        }

        case 'ENSURE_SERVER': {
          const { engine } = await getSettings();
          sendResponse(engine === 'browser'
            ? { ok: false, skipped: true, engine, error: i18n.t('err_native_not_used') }
            : await ensureNativeServer());
          break;
        }

        case 'BROWSER_MODEL_DOWNLOAD': {
          const downloadId = ++browserModelOpGen;
          await chrome.storage.local.set({
            browserModel: { ...EMPTY_BROWSER_MODEL, state: 'downloading' }
          });
          await ensureOffscreenDocument();
          await sendToOffscreen({ type: 'OFFSCREEN_MODEL_DOWNLOAD', downloadId });
          sendResponse({ ok: true });
          break;
        }

        case 'BROWSER_MODEL_PROGRESS': { // from the offscreen document
          if (message.downloadId != null && message.downloadId !== browserModelOpGen) {
            sendResponse({ ok: true, ignored: true });
            break;
          }
          await chrome.storage.local.set({ browserModel: message.browserModel });
          const done = message.browserModel?.state !== 'downloading';
          if (done && (await getSession()).captureState === 'idle') await closeOffscreenDocument();
          sendResponse({ ok: true });
          break;
        }

        case 'BROWSER_MODEL_DELETE': {
          browserModelOpGen += 1;
          await chrome.storage.local.set({ browserModel: { ...EMPTY_BROWSER_MODEL } });
          if (await hasOffscreenDocument()) {
            if ((await getSession()).captureState === 'idle') {
              // Closing the idle offscreen document immediately aborts every in-flight fetch
              // and releases any loaded WASM/WebGPU memory before we wipe Cache Storage.
              await closeOffscreenDocument();
            } else {
              await sendToOffscreen({ type: 'OFFSCREEN_MODEL_DELETE' });
            }
          }
          await clearBrowserModelCaches();
          sendResponse({ ok: true });
          break;
        }

        case 'STOP_CAPTURE': {
          const result = await stopCapture();
          sendResponse(result);
          break;
        }

        case 'I18N_MESSAGES': {
          // For content scripts, which can't fetch extension files (i18n.js).
          const code = globalThis.__subdatI18n.UI_LANGS.includes(message.lang) ? message.lang : 'en';
          const res = await fetch(chrome.runtime.getURL(`_locales/${code}/messages.json`));
          sendResponse(await res.json());
          break;
        }

        case 'UPDATE_SETTINGS': {
          const current = await getSettings();
          const updated = { ...current, ...(message.settings || {}) };
          const languageChanged =
            (current.language || 'auto').toLowerCase() !==
            (updated.language || 'auto').toLowerCase();
          await chrome.storage.local.set({ settings: updated });
          if ('pageDblclickLookup' in (message.settings || {})) await syncPageDblclickScript();

          const session = await getSession();
          if (session.captureState === 'capturing') {
            const isCacheOnly = session.captureMode === 'cache-only';
            const isLookahead = session.captureMode === 'lookahead';
            const isMsePreload = session.captureMode === 'mse-preload';
            const overlayTabId = isLookahead ? session.viewerTabId : session.activeTabId;

            const isDrm = resolveIsDrm(session);
            const prevEff = resolveEffectiveLanguages(current.language, session.detectedAudioLanguage);
            const nextEff = resolveEffectiveLanguages(updated.language, session.detectedAudioLanguage);
            const effectiveCacheChanged = nextEff.cacheLanguage !== prevEff.cacheLanguage;

            await chrome.storage.session.set({
              effectiveCacheLanguage: nextEff.cacheLanguage,
              effectiveAsrLanguage: nextEff.asrLanguage
            });

            if (!isCacheOnly) {
              await sendToOffscreen({
                type: 'OFFSCREEN_UPDATE_CONFIG',
                config: await buildOffscreenConfig(updated, isLookahead || isMsePreload, isDrm, nextEff.asrLanguage)
              });
            }
            if (overlayTabId != null) {
              await sendToTab(overlayTabId, {
                type: 'OVERLAY_CONFIG',
                settings: updated,
                ...(isDrm ? { drmMode: true } : {}),
                ...(isCacheOnly ? { cacheOnly: true } : {}),
                ...(isLookahead ? { lookaheadViewer: true } : {}),
                ...(isMsePreload ? { msePreload: true } : {})
              });
            }

            if ((languageChanged || effectiveCacheChanged) && session.activeMediaKey) {
              const cache = await getTitleCache(session.activeMediaKey, nextEff.cacheLanguage, {
                ephemeral: isDrm
              });
              if (isDrm && overlayTabId != null) {
                await trackDrmTab(overlayTabId, session.activeMediaKey, nextEff.cacheLanguage);
              }
              await chrome.storage.session.set({
                transcript: isDrm ? [] : cache.cues.slice(-MAX_TRANSCRIPT_ITEMS),
                cachedCueCount: cache.cues.length,
                transcribedSec: coveredSec(cache.coveredRanges),
                usingCache: isCacheOnly || isLookahead || isMsePreload,
                lastSubtitle: null
              });
              if (overlayTabId != null) {
                await sendToTab(overlayTabId, { type: 'OVERLAY_CLEAR' });
                const centerTime = isLookahead
                  ? (Number.isFinite(session.viewerTime) ? session.viewerTime : 0)
                  : (Number.isFinite(session.activeMediaTime) ? session.activeMediaTime : 0);
                await pushCacheToTab(overlayTabId, {
                  type: 'CACHE_LOADED',
                  mediaKey: session.activeMediaKey,
                  language: nextEff.cacheLanguage,
                  cache,
                  centerTime,
                  isDrm,
                  extra: {
                    ...(isCacheOnly ? { cacheOnly: true } : {}),
                    ...(isLookahead ? { lookaheadViewer: true } : {}),
                    ...(isMsePreload ? { msePreload: true, resetMse: true } : {})
                  }
                });
              }
              if (!isCacheOnly) {
                await sendToOffscreen({ type: 'OFFSCREEN_RESET', keepSpeakers: true, restartRanges: cache.coveredRanges });
                if (!isMsePreload) {
                  await sendToOffscreen({ type: 'OFFSCREEN_MUTE_ASR', muted: false });
                }
              }
              await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
            }
          }
          sendResponse({ ok: true, settings: updated });
          break;
        }

        case 'LEAD_MEDIA_SYNC': {
          const session = await getSession();
          const isLeadMode = session.captureMode === 'lookahead';
          const isLeadActive =
            isLeadMode &&
            (session.captureState === 'capturing' || session.captureState === 'starting');
          if (!isLeadActive || !sender.tab || sender.tab.id !== session.leadTabId) {
            sendResponse({ ok: true });
            break;
          }

          const rawTime = Number(message.currentTime);
          const leadTime = Number.isFinite(rawTime) ? Math.max(0, rawTime) : null;
          const leadPaused = Boolean(message.paused);
          const rawDuration = Number(message.duration);
          const mediaDuration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
          const rawActualRate = Number(message.actualPlaybackRate ?? message.playbackRate);
          const actualRate = Number.isFinite(rawActualRate) && rawActualRate > 0 ? rawActualRate : 1;
          const rawCaptureSpeed = Number(message.captureSpeed);
          const captureSpeed =
            Number.isFinite(rawCaptureSpeed) && rawCaptureSpeed > 0 ? rawCaptureSpeed : 1;
          const serverPlaybackRate = actualRate / captureSpeed;
          const incomingMediaKey =
            typeof message.mediaKey === 'string' && message.mediaKey.trim()
              ? message.mediaKey.trim()
              : null;

          const prevLeadTime = session.leadTime;
          const prevCaptureSpeed = Number(session.leadCaptureSpeed) || 1;
          const resolvedMediaKey = session.activeMediaKey || incomingMediaKey;
          const isDrm = resolveIsDrm(session, {
            mediaKey: resolvedMediaKey,
            url: sender.tab?.url || '',
            hasDrm: Boolean(message.hasDrm)
          });
          const settings = await getSettings();
          const sessionPatch = {
            leadTime,
            leadPaused,
            activeMediaTime: leadTime,
            ...(mediaDuration !== null ? { activeMediaDuration: mediaDuration } : {}),
            ...(isDrm && !session.activeIsDrm ? { activeIsDrm: true } : {})
          };

          if (Math.abs(captureSpeed - prevCaptureSpeed) > 0.01) {
            sessionPatch.leadCaptureSpeed = captureSpeed;
            await sendToOffscreen({
              type: 'OFFSCREEN_SET_SPEED',
              speed: captureSpeed
            });
          }

          let activeSession = session;
          let langChangedThisSync = false;

          if (incomingMediaKey && !session.activeMediaKey) {
            sessionPatch.activeMediaKey = incomingMediaKey;
            const prevEff = getSessionEffectiveLanguages(settings, session);
            const initialLangState = message.audioLanguage
              ? buildInitialAudioLanguageState(settings, message.audioLanguage, message.audioLanguageLabel || '')
              : {
                  effectiveCacheLanguage: prevEff.cacheLanguage,
                  effectiveAsrLanguage: prevEff.asrLanguage
                };
            Object.assign(sessionPatch, initialLangState);
            const cacheLang = initialLangState.effectiveCacheLanguage;
            if (isDrm) {
              await trackDrmTab(sender.tab.id, incomingMediaKey, cacheLang);
              if (session.viewerTabId != null) {
                await trackDrmTab(session.viewerTabId, incomingMediaKey, cacheLang);
              }
            }
            const cache = await getTitleCache(incomingMediaKey, cacheLang, {
              ephemeral: isDrm
            });
            sessionPatch.cachedCueCount = cache.cues.length;
            sessionPatch.transcript = isDrm ? [] : cache.cues.slice(-MAX_TRANSCRIPT_ITEMS);
            if (initialLangState.effectiveAsrLanguage !== prevEff.asrLanguage) {
              await sendToOffscreen({
                type: 'OFFSCREEN_UPDATE_CONFIG',
                config: await buildOffscreenConfig(settings, true, isDrm, initialLangState.effectiveAsrLanguage)
              });
              await sendToOffscreen({ type: 'OFFSCREEN_RESET', keepSpeakers: true });
            }
            if (session.viewerTabId != null) {
              await pushCacheToTab(session.viewerTabId, {
                type: 'CACHE_LOADED',
                mediaKey: incomingMediaKey,
                language: cacheLang,
                cache,
                centerTime: Number.isFinite(session.viewerTime) ? session.viewerTime : 0,
                isDrm,
                extra: { lookaheadViewer: true }
              });
            }
          }

          await chrome.storage.session.set(sessionPatch);
          activeSession = { ...session, ...sessionPatch };

          if (message.audioLanguage && !(incomingMediaKey && !session.activeMediaKey)) {
            const langRes = await handleAudioLanguageUpdate(activeSession, settings, {
              audioLanguage: message.audioLanguage,
              audioLanguageLabel: message.audioLanguageLabel || '',
              source: 'player',
              overlayTabId: session.captureMode === 'lookahead' ? session.viewerTabId : null,
              isDrm,
              isCacheOnly: false,
              isLookahead: session.captureMode === 'lookahead',
              isMsePreload: false
            });
            activeSession = langRes.session;
            langChangedThisSync = langRes.changed;
          }

          if (
            !langChangedThisSync &&
            resolvedMediaKey &&
            !leadPaused &&
            activeSession.wsState === 'connected' &&
            typeof prevLeadTime === 'number' &&
            leadTime !== null
          ) {
            const dt = leadTime - prevLeadTime;
            const maxSpanDt = Math.max(3.5, 3.5 * actualRate);
            if (dt >= 0.25 && dt <= maxSpanDt) {
              const { cacheLanguage } = getSessionEffectiveLanguages(settings, activeSession);
              const updatedCache = await markCoveredAndTrack(
                resolvedMediaKey,
                cacheLanguage,
                activeSession.activeTabTitle,
                prevLeadTime,
                leadTime,
                { ephemeral: isDrm }
              );
              if (activeSession.viewerTabId != null && activeSession.captureState === 'capturing') {
                await pushCacheToTab(activeSession.viewerTabId, {
                  type: 'CACHE_UPDATED',
                  mediaKey: resolvedMediaKey,
                  cache: updatedCache,
                  centerTime: Number.isFinite(activeSession.viewerTime) ? activeSession.viewerTime : 0,
                  isDrm
                });
              }
            }
          }

          if (leadTime !== null) {
            await sendToOffscreen({
              type: 'OFFSCREEN_MEDIA_SYNC',
              currentTime: leadTime,
              paused: leadPaused,
              playbackRate: serverPlaybackRate,
              duration: mediaDuration
            });
          }

          if (activeSession.captureState === 'capturing' && activeSession.captureMode === 'lookahead') {
            await coordinateLookahead(activeSession);
          }

          sendResponse({ ok: true });
          break;
        }

        case 'VIEWER_SYNC': {
          const session = await getSession();
          if (
            session.captureMode !== 'lookahead' ||
            session.captureState !== 'capturing' ||
            !sender.tab ||
            sender.tab.id !== session.viewerTabId
          ) {
            sendResponse({ ok: true });
            break;
          }

          const rawTime = Number(message.currentTime);
          const viewerTime = Number.isFinite(rawTime) ? Math.max(0, rawTime) : null;
          const viewerPaused = Boolean(message.paused);
          const seeked = Boolean(message.seeked);
          const incomingMediaKey =
            typeof message.mediaKey === 'string' && message.mediaKey.trim()
              ? message.mediaKey.trim()
              : null;
          const resolvedMediaKey = session.activeMediaKey || incomingMediaKey;
          const delaySec = clampLookaheadDelay(session.lookaheadDelaySec);
          const isDrm = resolveIsDrm(session, {
            mediaKey: resolvedMediaKey,
            url: sender.tab?.url || '',
            hasDrm: Boolean(message.hasDrm)
          });
          if (isDrm && !session.activeIsDrm) {
            await chrome.storage.session.set({ activeIsDrm: true });
          }

          const settings = await getSettings();
          let activeSession = session;

          if (incomingMediaKey && !session.activeMediaKey) {
            const effLang = getSessionEffectiveLanguages(settings, activeSession);
            if (isDrm) {
              await trackDrmTab(session.viewerTabId, incomingMediaKey, effLang.cacheLanguage);
            }
            const cache = await getTitleCache(incomingMediaKey, effLang.cacheLanguage, {
              ephemeral: isDrm
            });
            const initPatch = {
              activeMediaKey: incomingMediaKey,
              cachedCueCount: cache.cues.length,
              transcribedSec: coveredSec(cache.coveredRanges),
              transcript: isDrm ? [] : cache.cues.slice(-MAX_TRANSCRIPT_ITEMS)
            };
            await chrome.storage.session.set(initPatch);
            activeSession = { ...activeSession, ...initPatch };
            await pushCacheToTab(session.viewerTabId, {
              type: 'CACHE_LOADED',
              mediaKey: incomingMediaKey,
              language: effLang.cacheLanguage,
              cache,
              centerTime: viewerTime ?? 0,
              isDrm,
              extra: { lookaheadViewer: true }
            });
          }

          if (!activeSession.detectedAudioLanguage && message.audioLanguage) {
            const langRes = await handleAudioLanguageUpdate(activeSession, settings, {
              audioLanguage: message.audioLanguage,
              audioLanguageLabel: message.audioLanguageLabel || '',
              source: 'player',
              overlayTabId: session.viewerTabId,
              isDrm,
              isCacheOnly: false,
              isLookahead: true,
              isMsePreload: false
            });
            activeSession = langRes.session;
          }

          if (seeked && viewerTime !== null) {
            const { cacheLanguage } = getSessionEffectiveLanguages(settings, activeSession);
            const cache = resolvedMediaKey
              ? await getTitleCache(resolvedMediaKey, cacheLanguage, { ephemeral: isDrm })
              : null;
            if (isDrm && cache) {
              await pushCacheToTab(session.viewerTabId, {
                type: 'CACHE_UPDATED',
                mediaKey: resolvedMediaKey,
                language: cacheLanguage,
                cache,
                centerTime: viewerTime,
                isDrm: true
              });
            }
            const isCovered = Boolean(
              cache &&
              cache.cues.length > 0 &&
              isTimeCoveredInRanges(viewerTime, cache.coveredRanges, 0.25)
            );
            const currentLeadTime = Number.isFinite(activeSession.leadTime) ? activeSession.leadTime : 0;
            const hasCushionAhead = currentLeadTime >= viewerTime + delaySec;

            if (isCovered || hasCushionAhead) {
              const patch = {
                viewerTime,
                viewerPaused,
                lookaheadBuffering: false
              };
              await chrome.storage.session.set(patch);
              await sendToTab(session.viewerTabId, {
                type: 'LOOKAHEAD_PROGRESS',
                buffering: false,
                leadTime: currentLeadTime,
                viewerTime,
                delaySec,
                readyToPlay: true
              });
              // If lead tab is behind the seeked position, advance it quietly in the background
              if (currentLeadTime < viewerTime && activeSession.leadTabId != null) {
                await sendToOffscreen({ type: 'OFFSCREEN_SEEK', currentTime: viewerTime });
                await sendToTab(activeSession.leadTabId, {
                  type: 'LEAD_CONTROL',
                  action: 'seek',
                  time: viewerTime,
                  autoPlay: true
                });
                await chrome.storage.session.set({
                  leadTime: viewerTime,
                  leadPaused: false,
                  leadSeekSentAt: Date.now()
                });
              } else {
                await coordinateLookahead({ ...activeSession, ...patch });
              }
            } else {
              // Uncached target: pause viewer, seek lead tab + ASR, wait for cushion
              await chrome.storage.session.set({
                viewerTime,
                viewerPaused: true,
                leadTime: viewerTime,
                leadPaused: false,
                leadSeekSentAt: Date.now(),
                lookaheadBuffering: true,
                lastSubtitle: null
              });
              await sendToTab(session.viewerTabId, {
                type: 'LOOKAHEAD_PROGRESS',
                buffering: true,
                leadTime: viewerTime,
                viewerTime,
                delaySec,
                readyToPlay: false
              });
              await sendToOffscreen({ type: 'OFFSCREEN_SEEK', currentTime: viewerTime });
              if (activeSession.leadTabId != null) {
                await sendToTab(activeSession.leadTabId, {
                  type: 'LEAD_CONTROL',
                  action: 'seek',
                  time: viewerTime,
                  autoPlay: true
                });
              }
              await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
            }

            sendResponse({ ok: true });
            break;
          }

          const patch = {
            viewerTime,
            viewerPaused
          };
          await chrome.storage.session.set(patch);
          if (isDrm && viewerTime !== null) {
            await maybeRefreshDrmWindow(session.viewerTabId, activeSession, viewerTime, {
              isDrm: true,
              mediaKey: resolvedMediaKey
            });
          }
          await coordinateLookahead({ ...activeSession, ...patch });
          sendResponse({ ok: true });
          break;
        }

        case 'AUDIO_VOLUME_CHANGE': {
          const session = await getSession();
          if (
            sender.tab &&
            sender.tab.id === session.activeTabId &&
            session.captureMode === 'live' &&
            (session.captureState === 'capturing' || session.captureState === 'starting')
          ) {
            const gain = Number(message.gain);
            if (Number.isFinite(gain)) {
              await sendToOffscreen({
                type: 'OFFSCREEN_SET_PASSTHROUGH_GAIN',
                gain: Math.max(0, Math.min(1, gain))
              });
            }
          }
          sendResponse({ ok: true });
          break;
        }

        case 'MEDIA_SYNC': {
          const session = await getSession();
          if (
            !sender.tab ||
            sender.tab.id !== session.activeTabId ||
            session.captureState !== 'capturing'
          ) {
            sendResponse({ ok: true });
            break;
          }

          const rawDuration = Number(message.duration);
          if (Number.isFinite(rawDuration) && rawDuration > 0 && rawDuration !== session.activeMediaDuration) {
            await chrome.storage.session.set({ activeMediaDuration: rawDuration });
          }

          const isCacheOnly = session.captureMode === 'cache-only';
          const isMsePreload = session.captureMode === 'mse-preload';
          const mediaKey =
            typeof message.mediaKey === 'string' && message.mediaKey.trim()
              ? message.mediaKey.trim()
              : null;
          const rawTime = Number(message.currentTime);
          const currentTime = Number.isFinite(rawTime) ? Math.max(0, rawTime) : null;
          const paused = Boolean(message.paused);
          const rawRate = Number(message.playbackRate);
          const playbackRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;
          const isDrm = resolveIsDrm(session, {
            mediaKey,
            url: sender.tab?.url || '',
            hasDrm: Boolean(message.hasDrm)
          });
          const settings = await getSettings();

          // mediaChanged: the page swapped its media in place (a pre-roll ad ended), same key.
          if (mediaKey !== session.activeMediaKey || message.mediaChanged) {
            const prevEff = getSessionEffectiveLanguages(settings, session);
            if (session.activeMediaKey?.endsWith('#ad')) await clearCaches(session.activeMediaKey);
            if (mediaKey) {
              const initialLangState = buildInitialAudioLanguageState(
                settings,
                message.audioLanguage || null,
                message.audioLanguageLabel || ''
              );
              const cacheLang = initialLangState.effectiveCacheLanguage;
              if (isDrm) {
                await trackDrmTab(session.activeTabId, mediaKey, cacheLang);
              }
              const cache = await getTitleCache(mediaKey, cacheLang, { ephemeral: isDrm });
              await chrome.storage.session.set({
                activeMediaKey: mediaKey,
                activeMediaTime: currentTime,
                activeIsDrm: isDrm,
                usingCache: isCacheOnly || isMsePreload,
                cachedCueCount: cache.cues.length,
                transcribedSec: coveredSec(cache.coveredRanges),
                transcript: isDrm ? [] : cache.cues.slice(-MAX_TRANSCRIPT_ITEMS),
                lastSubtitle: null,
                ...initialLangState
              });

              if (!isCacheOnly && (session.activeMediaKey || initialLangState.effectiveAsrLanguage !== prevEff.asrLanguage)) {
                if (initialLangState.effectiveAsrLanguage !== prevEff.asrLanguage) {
                  await sendToOffscreen({
                    type: 'OFFSCREEN_UPDATE_CONFIG',
                    config: await buildOffscreenConfig(settings, isMsePreload, isDrm, initialLangState.effectiveAsrLanguage)
                  });
                }
                await sendToOffscreen({ type: 'OFFSCREEN_RESET' });
                if (!isMsePreload) {
                  await sendToOffscreen({ type: 'OFFSCREEN_MUTE_ASR', muted: false });
                }
              }

              await pushCacheToTab(session.activeTabId, {
                type: 'CACHE_LOADED',
                mediaKey,
                language: cacheLang,
                cache,
                centerTime: currentTime ?? 0,
                isDrm,
                extra: {
                  ...(isCacheOnly ? { cacheOnly: true } : {}),
                  ...(isMsePreload ? { msePreload: true } : {})
                }
              });
            } else {
              const clearedLangState = buildInitialAudioLanguageState(settings, null, '');
              await chrome.storage.session.set({
                activeMediaKey: null,
                activeMediaTime: null,
                usingCache: isMsePreload,
                cachedCueCount: 0,
                transcribedSec: 0,
                ...clearedLangState
              });
              if (!isCacheOnly && prevEff.asrLanguage !== clearedLangState.effectiveAsrLanguage) {
                await sendToOffscreen({
                  type: 'OFFSCREEN_UPDATE_CONFIG',
                  config: await buildOffscreenConfig(settings, isMsePreload, isDrm, clearedLangState.effectiveAsrLanguage)
                });
                await sendToOffscreen({ type: 'OFFSCREEN_RESET' });
              }
              if (!isCacheOnly && !isMsePreload && session.usingCache) {
                await sendToOffscreen({ type: 'OFFSCREEN_MUTE_ASR', muted: false });
              }
            }
            await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          } else {
            let activeSession = session;
            let langChangedThisSync = false;

            await chrome.storage.session.set({
              activeMediaTime: currentTime,
              ...(isDrm && !session.activeIsDrm ? { activeIsDrm: true, transcript: [], lastSubtitle: null } : {})
            });
            activeSession = {
              ...activeSession,
              activeMediaTime: currentTime,
              ...(isDrm && !session.activeIsDrm ? { activeIsDrm: true, transcript: [], lastSubtitle: null } : {})
            };

            if (message.audioLanguage) {
              const langRes = await handleAudioLanguageUpdate(activeSession, settings, {
                audioLanguage: message.audioLanguage,
                audioLanguageLabel: message.audioLanguageLabel || '',
                source: 'player',
                overlayTabId: session.activeTabId,
                isDrm,
                isCacheOnly,
                isLookahead: false,
                isMsePreload
              });
              activeSession = langRes.session;
              langChangedThisSync = langRes.changed;
            }

            if (
              !langChangedThisSync &&
              isDrm &&
              mediaKey &&
              currentTime !== null &&
              (isCacheOnly || activeSession.usingCache)
            ) {
              await maybeRefreshDrmWindow(session.activeTabId, activeSession, currentTime, {
                isDrm: true,
                mediaKey
              });
            }

            if (
              !langChangedThisSync &&
              !isCacheOnly &&
              !isMsePreload &&
              !message.adPlaying &&
              mediaKey &&
              !paused &&
              !activeSession.usingCache &&
              activeSession.wsState === 'connected' &&
              typeof session.activeMediaTime === 'number' &&
              currentTime !== null
            ) {
              const dt = currentTime - session.activeMediaTime;
              if (dt >= 0.25 && dt <= 3.5) {
                const { cacheLanguage } = getSessionEffectiveLanguages(settings, activeSession);
                const updatedCache = await markCoveredAndTrack(
                  mediaKey,
                  cacheLanguage,
                  activeSession.activeTabTitle,
                  session.activeMediaTime,
                  currentTime,
                  { ephemeral: isDrm }
                );
                await pushCacheToTab(session.activeTabId, {
                  type: 'CACHE_UPDATED',
                  mediaKey,
                  cache: updatedCache,
                  centerTime: currentTime,
                  isDrm
                });
              }
            }
          }

          const adPlaying = Boolean(message.adPlaying);
          if (adPlaying !== Boolean(session.adPlaying)) {
            await chrome.storage.session.set({
              adPlaying,
              ...(adPlaying ? { lastSubtitle: null } : {})
            });
            if (!isCacheOnly) {
              await sendToOffscreen({
                type: 'OFFSCREEN_MUTE_ASR',
                muted: adPlaying || (!isMsePreload && Boolean(session.usingCache))
              });
            }
          }

          // Buffer mode forwards it too: the server sizes its chunks by how far ahead of playback it is.
          if (!isCacheOnly && currentTime !== null) {
            await sendToOffscreen({
              type: 'OFFSCREEN_MEDIA_SYNC',
              currentTime,
              paused,
              playbackRate,
              duration: message.duration ?? null
            });
          }

          sendResponse({ ok: true });
          break;
        }

        case 'MEDIA_SEEK': {
          const session = await getSession();
          if (
            !sender.tab ||
            sender.tab.id !== session.activeTabId ||
            session.captureState !== 'capturing'
          ) {
            sendResponse({ ok: true });
            break;
          }

          const rawTime = Number(message.currentTime);
          const currentTime = Number.isFinite(rawTime) ? Math.max(0, rawTime) : 0;
          await chrome.storage.session.set({
            activeMediaTime: currentTime,
            lastSubtitle: null
          });
          const isDrm = resolveIsDrm(session, {
            mediaKey: message.mediaKey || session.activeMediaKey,
            url: sender.tab?.url || ''
          });
          if (isDrm) {
            await maybeRefreshDrmWindow(session.activeTabId, session, currentTime, {
              force: true,
              isDrm: true,
              mediaKey: message.mediaKey || session.activeMediaKey
            });
          }
          if (session.captureMode !== 'cache-only' && session.captureMode !== 'mse-preload') {
            await sendToOffscreen({
              type: 'OFFSCREEN_SEEK',
              currentTime
            });
          }
          sendResponse({ ok: true });
          break;
        }

        case 'CACHE_PLAYBACK_STATE': {
          const session = await getSession();
          if (!sender.tab || sender.tab.id !== session.activeTabId) {
            sendResponse({ ok: true });
            break;
          }

          const isCacheOnly = session.captureMode === 'cache-only';
          const isMsePreload = session.captureMode === 'mse-preload';
          const usingCache = isCacheOnly || isMsePreload ? true : Boolean(message.usingCache);
          await chrome.storage.session.set({
            usingCache,
            ...(usingCache ? { lastSubtitle: null } : {})
          });
          if (!isCacheOnly && !isMsePreload) {
            await sendToOffscreen({
              type: 'OFFSCREEN_MUTE_ASR',
              muted: usingCache || Boolean(session.adPlaying)
            });
          }
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse({ ok: true });
          break;
        }

        // message.all: every title; otherwise the current one, in every language.
        case 'CLEAR_TITLE_CACHE': {
          const [settings, session] = await Promise.all([getSettings(), getSession()]);
          const targetMediaKey =
            session.activeMediaKey ||
            (typeof message.mediaKey === 'string' && message.mediaKey.trim()
              ? message.mediaKey.trim()
              : null);
          const { cacheLanguage } = resolveEffectiveLanguages(
            settings.language,
            message.audioLanguage || session.detectedAudioLanguage || null
          );
          if (message.all) {
            await clearCaches();
          } else if (targetMediaKey) {
            await clearCaches(targetMediaKey);
          }
          const isCacheOnly = session.captureState === 'capturing' && session.captureMode === 'cache-only';
          const isLookahead = session.captureState === 'capturing' && session.captureMode === 'lookahead';
          const isMsePreload = session.captureState === 'capturing' && session.captureMode === 'mse-preload';
          const overlayTabId = isLookahead ? session.viewerTabId : session.activeTabId;
          await chrome.storage.session.set({
            transcript: [],
            lastSubtitle: null,
            cachedCueCount: 0,
            transcribedSec: 0,
            usingCache: isCacheOnly || isLookahead || isMsePreload
          });
          // Reset the transcriber before the overlay replays the player's buffer (resetMse):
          // replayed segments that reached the offscreen queue before the reset were dropped
          // with it, and the overlay never sent them again (no subtitles for the buffer).
          if (session.captureState === 'capturing' && !isCacheOnly) {
            if (isMsePreload) {
              await sendToOffscreen({ type: 'OFFSCREEN_RESET', keepSpeakers: true, restartRanges: [] });
            } else {
              await sendToOffscreen({ type: 'OFFSCREEN_MUTE_ASR', muted: false });
            }
          }
          if (overlayTabId != null) {
            await sendToTab(overlayTabId, {
              type: 'CACHE_LOADED',
              mediaKey: targetMediaKey,
              language: cacheLanguage,
              cues: [],
              coveredRanges: [],
              ...(isCacheOnly ? { cacheOnly: true } : {}),
              ...(isLookahead ? { lookaheadViewer: true } : {}),
              ...(isMsePreload ? { msePreload: true, resetMse: true } : {})
            });
            await sendToTab(overlayTabId, { type: 'OVERLAY_CLEAR' });
          }
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse({ ok: true });
          break;
        }

        case 'CLEAR_TRANSCRIPT': {
          await chrome.storage.session.set({ transcript: [], lastSubtitle: null });
          const session = await getSession();
          const overlayTabId =
            session.captureMode === 'lookahead' ? session.viewerTabId : session.activeTabId;
          if (overlayTabId != null) {
            await sendToTab(overlayTabId, { type: 'OVERLAY_CLEAR' });
          }
          if (session.captureState === 'capturing' && (await hasOffscreenDocument())) {
            try {
              // A plain audio file restarts from what the title cache already covers.
              const cache = session.captureMode === 'mse-preload' && session.activeMediaKey
                ? await getTitleCache(session.activeMediaKey, getSessionEffectiveLanguages(await getSettings(), session).cacheLanguage)
                : null;
              await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_RESET', restartRanges: cache?.coveredRanges || [] });
            } catch {
              // Ignore
            }
          }
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse({ ok: true });
          break;
        }

        case 'OFFSCREEN_WS_STATE': {
          const session = await getSession();
          const isLookahead = session.captureMode === 'lookahead';
          const matchesTab = isLookahead
            ? session.leadTabId === message.tabId
            : session.activeTabId === message.tabId;
          if (!matchesTab) {
            sendResponse({ ok: true });
            break;
          }
          const patch = { wsState: message.state };
          if (message.engine) patch.activeEngine = message.engine;
          const error = localize(message.error);
          if (error) patch.lastError = error;
          else if (message.state === 'connected') patch.lastError = '';
          await chrome.storage.session.set(patch);
          await updateBadge(session.captureState, message.state, session.captureMode);
          const overlayTabId = isLookahead ? session.viewerTabId : session.activeTabId;
          if (overlayTabId != null) {
            await sendToTab(overlayTabId, {
              type: 'OVERLAY_STATUS',
              status: message.state,
              message: error || ''
            });
          }
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse({ ok: true });
          break;
        }

        case 'OFFSCREEN_ASR_EVENT': {
          await handleAsrEvent(message.tabId, message.payload);
          sendResponse({ ok: true });
          break;
        }

        case 'OFFSCREEN_AUDIO_LEVEL': {
          const rms = Number(message.rms) || 0;
          const patch = { audioRms: rms };
          const session = await getSession();
          const isHighSpeedLead = session.captureMode === 'lookahead';
          if (
            isHighSpeedLead &&
            session.captureState === 'capturing' &&
            !session.leadPaused &&
            (Number(session.leadCaptureSpeed) || 1) > 2.2
          ) {
            const now = Date.now();
            if (rms < 0.0001) {
              const since = session.leadZeroAudioSince || now;
              patch.leadZeroAudioSince = since;
              if (now - since >= 3000 && session.leadTabId != null) {
                // Sustained digital silence at 3x: automatically step down to 2x
                patch.leadCaptureSpeed = 2;
                patch.leadZeroAudioSince = null;
                await sendToOffscreen({ type: 'OFFSCREEN_SET_SPEED', speed: 2 });
                await sendToTab(session.leadTabId, {
                  type: 'LEAD_CONTROL',
                  action: 'setSpeed',
                  playbackRate: 2
                });
              }
            } else if (session.leadZeroAudioSince !== null) {
              patch.leadZeroAudioSince = null;
            }
          } else if (session.leadZeroAudioSince !== null) {
            patch.leadZeroAudioSince = null;
          }
          await chrome.storage.session.set(patch);
          await broadcastToExtensionViews({ type: 'AUDIO_LEVEL', rms });
          sendResponse({ ok: true });
          break;
        }

        case 'OFFSCREEN_CAPTURE_ENDED': {
          await stopCapture();
          sendResponse({ ok: true });
          break;
        }

        case 'OVERLAY_CLOSE_REQUESTED': {
          const session = await getSession();
          if (
            sender.tab &&
            (sender.tab.id === session.activeTabId || sender.tab.id === session.viewerTabId)
          ) {
            await stopCapture();
          }
          sendResponse({ ok: true });
          break;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
