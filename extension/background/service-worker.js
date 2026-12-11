/**
 * RTSubs Manifest V3 Service Worker.
 * Stateless across restarts: all ephemeral session state is stored in
 * chrome.storage.session and user preferences in chrome.storage.local.
 */

import {
  getTitleCache,
  upsertCue,
  markCoveredSpan,
  replaceTitleCache,
  parseSrtToCues,
  clearTitleCache,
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
const DRM_PURGE_ALARM_NAME = 'rtsubs-drm-purge';
const DRM_TAB_MAP_KEY = 'rtsubsDrmTabMap';
const DRM_WINDOW_REFRESH_DELTA_SEC = 6;
const DYNAMIC_MSE_SCRIPT_ID = 'rtsubs-dynamic-mse-hook';

const DEFAULT_SETTINGS = {
  serverUrl: 'http://127.0.0.1:8765',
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
  maxWindowSec: 22,
  silenceThreshold: 0.008,
  scriptFilter: true,
  fontSize: 22,
  maxLines: 2,
  maxCharsPerLine: 42,
  overlayOpacity: 0.82
};

const DEFAULT_SESSION = {
  captureState: 'idle', // 'idle' | 'starting' | 'capturing' | 'stopping'
  captureMode: 'live', // 'live' | 'cache-only' | 'lookahead' | 'mse-preload' | 'buffer-subs'
  activeTabId: null,
  activeTabTitle: '',
  activeMediaKey: null,
  activeMediaTime: null,
  activeMediaDuration: null,
  activeIsDrm: false,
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
  cachedCueCount: 0,
  wsState: 'disconnected',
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
      } else if (captureMode === 'buffer-subs') {
        await chrome.action.setBadgeText({ text: 'BUF' });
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

async function closeOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // Ignore if already closed
    }
  }
}

async function sendToTab(tabId, message) {
  if (tabId == null) return false;
  try {
    await chrome.tabs.sendMessage(tabId, message);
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

function buildOffscreenConfig(settings, forceStudio = false, isDrm = false) {
  const studioChunkSec = clampLookaheadDelay(settings?.lookaheadDelaySec);
  return {
    ...settings,
    studioMode: forceStudio ? true : Boolean(settings?.studioMode),
    studioChunkSec,
    drm: Boolean(isDrm)
  };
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
    const origins = Array.isArray(perms?.origins) ? perms.origins : [];
    const matches = Array.from(
      new Set(origins.filter((pattern) => !isStaticOrExcludedMseOrigin(pattern)))
    );

    const existing = await chrome.scripting.getRegisteredContentScripts({
      ids: [DYNAMIC_MSE_SCRIPT_ID]
    });
    const isRegistered = Array.isArray(existing) && existing.length > 0;

    if (matches.length === 0) {
      if (isRegistered) {
        await chrome.scripting.unregisterContentScripts({ ids: [DYNAMIC_MSE_SCRIPT_ID] });
      }
      return;
    }

    const scriptDef = {
      id: DYNAMIC_MSE_SCRIPT_ID,
      js: ['content/mse-hook.js'],
      matches,
      runAt: 'document_start',
      world: 'MAIN',
      persistAcrossSessions: true
    };

    if (isRegistered) {
      await chrome.scripting.updateContentScripts([scriptDef]);
    } else {
      await chrome.scripting.registerContentScripts([scriptDef]);
    }
  } catch {
    // Ignore registration errors if permissions are restricted or changing
  }
}

async function readDrmTabMap() {
  const stored = await chrome.storage.session.get(DRM_TAB_MAP_KEY);
  const map = stored?.[DRM_TAB_MAP_KEY];
  return map && typeof map === 'object' ? { ...map } : {};
}

async function writeDrmTabMap(map) {
  await chrome.storage.session.set({ [DRM_TAB_MAP_KEY]: map });
}

async function scheduleDrmGracePurge(mediaKey, language) {
  if (!mediaKey) return;
  const res = await scheduleSessionGraceExpiry(mediaKey, language, DRM_GRACE_TTL_MS);
  if (res?.scheduled && chrome.alarms?.create) {
    try {
      await chrome.alarms.create(DRM_PURGE_ALARM_NAME, {
        delayInMinutes: Math.max(1, DRM_GRACE_TTL_MS / 60000)
      });
    } catch {
      // Ignore alarm scheduling errors
    }
  }
}

async function trackDrmTab(tabId, mediaKey, language) {
  if (tabId == null || !mediaKey) return;
  const map = await readDrmTabMap();
  const key = String(tabId);
  const prev = map[key];
  map[key] = { mediaKey, language: language || 'auto' };
  await writeDrmTabMap(map);

  // Cancel any pending 5-min grace expiry if reopening/recovering this title
  await cancelSessionGraceExpiry(mediaKey, language);

  // If the same tab navigated away from a previous DRM title, give the old title a 5-min grace period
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
  const cache = await getTitleCache(resolvedMediaKey, settings.language, { ephemeral: true });
  await pushCacheToTab(tabId, {
    type: 'CACHE_UPDATED',
    mediaKey: resolvedMediaKey,
    language: settings.language,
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

async function startCapture({ tabId, tabTitle, tabUrl, isDrm = false, streamId }) {
  const session = await getSession();
  if (session.captureState === 'starting' || session.captureState === 'stopping') {
    return { ok: false, error: 'Capture transition already in progress.' };
  }

  // If already capturing another tab, cleanly stop first
  if (session.captureState === 'capturing') {
    await stopCapture();
  }

  const initialIsDrm = Boolean(isDrm || isDrmUrl(tabUrl));

  await chrome.storage.session.set({
    captureState: 'starting',
    captureMode: 'live',
    activeTabId: tabId,
    activeTabTitle: tabTitle || '',
    activeMediaKey: null,
    activeMediaTime: null,
    activeMediaDuration: null,
    activeIsDrm: initialIsDrm,
    usingCache: false,
    cachedCueCount: 0,
    lastError: '',
    wsState: 'connecting',
    lastSubtitle: null
  });
  await updateBadge('starting', 'connecting', 'live');

  try {
    const settings = await getSettings();
    await ensureOffscreenDocument();

    const offscreenResp = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START',
      streamId,
      tabId,
      passthroughAudio: true,
      config: buildOffscreenConfig(settings, false, initialIsDrm)
    });

    if (!offscreenResp?.ok) {
      throw new Error(offscreenResp?.error || 'Offscreen audio capture failed to start.');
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
      wsState: 'disconnected',
      lastError: message
    });
    await updateBadge('idle', 'disconnected', 'live');
    return { ok: false, error: message };
  }
}

async function startLookahead({ tabId, tabTitle, tabUrl, initialTime, mediaKey, isDrm = false, streamId }) {
  const session = await getSession();
  if (session.captureState === 'starting' || session.captureState === 'stopping') {
    return { ok: false, error: 'Capture transition already in progress.' };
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
    lastError: '',
    wsState: 'connecting',
    lastSubtitle: null
  });
  await updateBadge('starting', 'connecting', 'lookahead');

  let createdViewerTabId = null;

  try {
    // Hide any previously attached overlay on the lead tab so it doesn't compete with lead sync
    await sendToTab(tabId, { type: 'OVERLAY_HIDE' });

    await ensureOffscreenDocument();

    const offscreenResp = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START',
      streamId,
      tabId,
      passthroughAudio: false,
      captureSpeed: lookaheadSpeed,
      config: buildOffscreenConfig(settings, true, initialIsDrm)
    });

    if (!offscreenResp?.ok) {
      throw new Error(offscreenResp?.error || 'Offscreen audio capture failed to start.');
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/lookahead-lead.js']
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
      throw new Error('Could not determine the tab URL for the Lookahead viewer tab.');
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
      lookaheadUrl: targetUrl
    });

    const loadResult = await waitForTabComplete(createdViewerTabId, 12000);
    if (loadResult.removed) {
      throw new Error('Lookahead viewer tab was closed before it finished loading.');
    }

    const latestSession = await getSession();
    if (
      latestSession.captureState !== 'starting' ||
      latestSession.leadTabId !== tabId ||
      latestSession.viewerTabId !== createdViewerTabId
    ) {
      return { ok: false, error: 'Lookahead startup was cancelled.' };
    }

    await chrome.scripting.executeScript({
      target: { tabId: createdViewerTabId },
      files: ['content/overlay.js']
    });

    const latestAfterInject = await getSession();
    const resolvedMediaKey = latestAfterInject.activeMediaKey || normalizedMediaKey;
    const resolvedIsDrm = resolveIsDrm(latestAfterInject, {
      mediaKey: resolvedMediaKey,
      url: targetUrl,
      hasDrm: initialIsDrm
    });
    const initialCache = resolvedMediaKey
      ? await getTitleCache(resolvedMediaKey, settings.language, { ephemeral: resolvedIsDrm })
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
      await trackDrmTab(tabId, resolvedMediaKey, settings.language);
      await trackDrmTab(createdViewerTabId, resolvedMediaKey, settings.language);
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
        language: settings.language,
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
      const cache = session.activeMediaKey
        ? await getTitleCache(session.activeMediaKey, settings.language, { ephemeral: isDrm })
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
    return { ok: false, error: 'Lookahead mode is not currently active.' };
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
  await sendToOffscreen({ type: 'OFFSCREEN_RESET' });
  await sendToOffscreen({ type: 'OFFSCREEN_SEEK', currentTime: targetTime });

  await chrome.tabs.reload(leadTabId);
  const loadResult = await waitForTabComplete(leadTabId, 12000);
  if (loadResult.removed) {
    return { ok: false, error: 'Lead tab was closed during re-sync.' };
  }

  const latestSession = await getSession();
  if (
    latestSession.captureState !== 'capturing' ||
    latestSession.captureMode !== 'lookahead' ||
    latestSession.leadTabId !== leadTabId
  ) {
    return { ok: false, error: 'Lookahead session ended during re-sync.' };
  }

  await chrome.scripting.executeScript({
    target: { tabId: leadTabId },
    files: ['content/lookahead-lead.js']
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

async function startCacheOnly({ tabId, tabTitle, tabUrl = '', mediaKey, isDrm = false }) {
  const session = await getSession();
  if (session.captureState === 'starting' || session.captureState === 'stopping') {
    return { ok: false, error: 'Capture transition already in progress.' };
  }

  const normalizedMediaKey = typeof mediaKey === 'string' ? mediaKey.trim() : '';
  if (!normalizedMediaKey) {
    return { ok: false, error: 'No video detected for cached subtitle playback.' };
  }

  const resolvedIsDrm = Boolean(isDrm || isDrmMediaKey(normalizedMediaKey) || isDrmUrl(tabUrl));
  const settings = await getSettings();
  const cache = await getTitleCache(normalizedMediaKey, settings.language, {
    ephemeral: resolvedIsDrm
  });
  if (!Array.isArray(cache.cues) || cache.cues.length === 0) {
    return { ok: false, error: 'No cached subtitles found for this video and language.' };
  }

  if (session.captureState === 'capturing') {
    await stopCapture();
  }

  if (resolvedIsDrm) {
    await trackDrmTab(tabId, normalizedMediaKey, settings.language);
  }

  await chrome.storage.session.set({
    captureState: 'capturing',
    captureMode: 'cache-only',
    activeTabId: tabId,
    activeTabTitle: tabTitle || '',
    activeMediaKey: normalizedMediaKey,
    activeMediaTime: null,
    activeMediaDuration: null,
    activeIsDrm: resolvedIsDrm,
    lastDrmWindowCenter: resolvedIsDrm ? 0 : null,
    usingCache: true,
    cachedCueCount: cache.cues.length,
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
    language: settings.language,
    cache,
    centerTime: 0,
    isDrm: resolvedIsDrm,
    extra: { cacheOnly: true }
  });

  return { ok: true, cueCount: cache.cues.length };
}

async function startMseLookahead({ tabId, tabTitle, mediaKey }) {
  const session = await getSession();
  if (session.captureState === 'starting' || session.captureState === 'stopping') {
    return { ok: false, error: 'Capture transition already in progress.' };
  }

  if (session.captureState === 'capturing') {
    await stopCapture();
  }

  const settings = await getSettings();
  const normalizedMediaKey =
    typeof mediaKey === 'string' && mediaKey.trim() ? mediaKey.trim() : null;

  await chrome.storage.session.set({
    captureState: 'starting',
    captureMode: 'mse-preload',
    activeTabId: tabId,
    activeTabTitle: tabTitle || '',
    activeMediaKey: normalizedMediaKey,
    activeMediaTime: null,
    activeMediaDuration: null,
    activeIsDrm: false,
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
    lastError: '',
    wsState: 'connecting',
    lastSubtitle: null,
    audioRms: 0
  });
  await updateBadge('starting', 'connecting', 'mse-preload');

  try {
    const initialCache = normalizedMediaKey
      ? await getTitleCache(normalizedMediaKey, settings.language)
      : { cues: [], coveredRanges: [] };

    await ensureOffscreenDocument();

    const offscreenResp = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START_MSE',
      tabId,
      config: buildOffscreenConfig(settings, true)
    });

    if (!offscreenResp?.ok) {
      throw new Error(offscreenResp?.error || 'Offscreen MSE pre-loading failed to start.');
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
      language: settings.language,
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
      wsState: 'disconnected',
      lastError: message
    });
    await updateBadge('idle', 'disconnected', 'live');
    return { ok: false, error: message };
  }
}

async function startBufferSubs({ tabId, tabTitle, tabUrl, initialTime, mediaKey, isDrm = false, streamId }) {
  const session = await getSession();
  if (session.captureState === 'starting' || session.captureState === 'stopping') {
    return { ok: false, error: 'Capture transition already in progress.' };
  }

  if (session.captureState === 'capturing') {
    await stopCapture();
  }

  const settings = await getSettings();
  const lookaheadSpeed = clampLookaheadSpeed(settings.lookaheadSpeed);
  const startTime = Number.isFinite(Number(initialTime)) ? Math.max(0, Number(initialTime)) : 0;
  const normalizedMediaKey =
    typeof mediaKey === 'string' && mediaKey.trim() ? mediaKey.trim() : null;
  const resolvedIsDrm = Boolean(isDrm || isDrmMediaKey(normalizedMediaKey) || isDrmUrl(tabUrl));

  await chrome.storage.session.set({
    captureState: 'starting',
    captureMode: 'buffer-subs',
    activeTabId: tabId,
    activeTabTitle: tabTitle || '',
    activeMediaKey: normalizedMediaKey,
    activeMediaTime: startTime,
    activeMediaDuration: null,
    activeIsDrm: resolvedIsDrm,
    leadTabId: tabId,
    viewerTabId: null,
    leadTime: startTime,
    viewerTime: null,
    leadPaused: false,
    viewerPaused: false,
    leadCaptureSpeed: lookaheadSpeed,
    leadZeroAudioSince: null,
    lookaheadBuffering: false,
    lookaheadUrl: tabUrl || '',
    usingCache: false,
    cachedCueCount: 0,
    lastError: '',
    wsState: 'connecting',
    lastSubtitle: null,
    audioRms: 0
  });
  await updateBadge('starting', 'connecting', 'buffer-subs');

  try {
    await sendToTab(tabId, { type: 'OVERLAY_HIDE' });
    await ensureOffscreenDocument();

    const offscreenResp = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START',
      streamId,
      tabId,
      passthroughAudio: false,
      captureSpeed: lookaheadSpeed,
      config: buildOffscreenConfig(settings, true, resolvedIsDrm)
    });

    if (!offscreenResp?.ok) {
      throw new Error(offscreenResp?.error || 'Offscreen audio capture failed to start.');
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/lookahead-lead.js']
    });

    await sendToTab(tabId, {
      type: 'LEAD_CONTROL',
      action: 'init',
      bufferOnly: true,
      drmMode: resolvedIsDrm,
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

    const initialCache = normalizedMediaKey
      ? await getTitleCache(normalizedMediaKey, settings.language, { ephemeral: resolvedIsDrm })
      : { cues: [], coveredRanges: [] };

    if (resolvedIsDrm && normalizedMediaKey) {
      await trackDrmTab(tabId, normalizedMediaKey, settings.language);
    }

    await chrome.storage.session.set({
      captureState: 'capturing',
      captureMode: 'buffer-subs',
      activeTabId: tabId,
      activeTabTitle: tabTitle || '',
      activeMediaKey: normalizedMediaKey,
      activeIsDrm: resolvedIsDrm,
      lastDrmWindowCenter: null,
      leadTabId: tabId,
      viewerTabId: null,
      cachedCueCount: initialCache.cues.length,
      transcript: resolvedIsDrm ? [] : initialCache.cues.slice(-MAX_TRANSCRIPT_ITEMS),
      lastError: ''
    });
    await updateBadge('capturing', 'connecting', 'buffer-subs');

    return { ok: true, cueCount: initialCache.cues.length };
  } catch (err) {
    const message = err?.message || String(err);
    await sendToTab(tabId, { type: 'LEAD_CONTROL', action: 'restore' });
    await closeOffscreenDocument();
    await chrome.storage.session.set({
      captureState: 'idle',
      captureMode: 'live',
      activeTabId: null,
      activeTabTitle: '',
      activeMediaKey: null,
      activeMediaTime: null,
      activeMediaDuration: null,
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

  const prevTabId = session.activeTabId;
  const leadTabId = session.leadTabId;
  const viewerTabId = session.viewerTabId;
  const wasCacheOnly = session.captureMode === 'cache-only';
  const wasLookahead = session.captureMode === 'lookahead';
  const wasBufferSubs = session.captureMode === 'buffer-subs';
  await chrome.storage.session.set({ captureState: 'stopping' });

  try {
    if (!wasCacheOnly && (await hasOffscreenDocument())) {
      try {
        await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_STOP' });
      } catch {
        // Offscreen may already be gone
      }
      await closeOffscreenDocument();
    }

    if (wasBufferSubs) {
      if (prevTabId != null && prevTabId !== closedTabId) {
        await sendToTab(prevTabId, { type: 'LEAD_CONTROL', action: 'restore' });
      }
    } else if (wasLookahead) {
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
      wsState: 'disconnected',
      audioRms: 0
    });
    await updateBadge('idle', 'disconnected', 'live');
    await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
  }

  return { ok: true };
}

async function handleAsrEvent(tabId, payload) {
  const session = await getSession();
  const isLookahead = session.captureMode === 'lookahead';
  const isMsePreload = session.captureMode === 'mse-preload';
  const isBufferSubs = session.captureMode === 'buffer-subs';
  const isStudioCachedMode = isLookahead || isMsePreload || isBufferSubs;
  const isActive =
    session.captureState === 'capturing' ||
    session.captureState === 'stopping' ||
    ((isLookahead || isBufferSubs) && session.captureState === 'starting');
  const matchesTab = (isLookahead || isBufferSubs)
    ? session.leadTabId === tabId
    : session.activeTabId === tabId;
  if (!isActive || !matchesTab) return;

  const overlayTabId = isLookahead
    ? session.viewerTabId
    : isBufferSubs
      ? null
      : session.activeTabId;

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
    const errText = payload.message || 'ASR backend error';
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

    const isDrm = resolveIsDrm(session);
    const nextState = isDrm
      ? { lastSubtitle: null, transcript: [], lastError: '' }
      : { lastSubtitle: subtitle, lastError: '' };
    let updatedCache = null;

    if (subtitle.isFinal) {
      if (session.activeMediaKey && (isStudioCachedMode || !session.usingCache)) {
        const settings = await getSettings();
        updatedCache = await upsertCue(
          session.activeMediaKey,
          settings.language,
          session.activeTabTitle,
          subtitle,
          { ephemeral: isDrm }
        );
        if (!isDrm) {
          nextState.transcript = updatedCache.cues.slice(-MAX_TRANSCRIPT_ITEMS);
        }
        nextState.cachedCueCount = updatedCache.cues.length;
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

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  }
  await chrome.storage.session.set(DEFAULT_SESSION);
  try {
    await purgeDrmRecordsFromIndexedDb();
  } catch {
    // Ignore IndexedDB cleanup errors
  }
  await syncDynamicMseContentScript();
  await updateBadge('idle', 'disconnected');
});

if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener(async () => {
    await syncDynamicMseContentScript();
  });
}

if (chrome.permissions?.onRemoved) {
  chrome.permissions.onRemoved.addListener(async () => {
    await syncDynamicMseContentScript();
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port?.name === 'rtsubs-drm-keepalive') {
    port.onMessage.addListener(() => {
      // Lightweight heartbeat keeps volatile in-RAM DRM key alive while tab is open
    });
  }
});

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm?.name === DRM_PURGE_ALARM_NAME) {
      await purgeExpiredSessionCaches();
      await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
    }
  });
}

chrome.runtime.onStartup.addListener(async () => {
  try {
    await purgeDrmRecordsFromIndexedDb();
    await purgeExpiredSessionCaches();
    await syncDynamicMseContentScript();
  } catch {
    // Ignore cleanup errors
  }
});

chrome.tabs.onUpdated.addListener(async (updatedTabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  const session = await getSession();
  if (session.captureState !== 'capturing') return;

  const isLeadTabReload =
    (session.captureMode === 'lookahead' && session.leadTabId === updatedTabId) ||
    (session.captureMode === 'buffer-subs' && session.activeTabId === updatedTabId);
  if (!isLeadTabReload) return;

  try {
    const settings = await getSettings();
    const isBufferOnly = session.captureMode === 'buffer-subs';
    const targetSpeed = clampLookaheadSpeed(session.leadCaptureSpeed || settings.lookaheadSpeed);
    const resumeTime = Number.isFinite(session.leadTime) ? Math.max(0, session.leadTime) : 0;

    if (tab?.url && isDrmUrl(tab.url) && !session.activeIsDrm) {
      await chrome.storage.session.set({ activeIsDrm: true });
    }

    await chrome.scripting.executeScript({
      target: { tabId: updatedTabId },
      files: ['content/lookahead-lead.js']
    });

    await sendToTab(updatedTabId, {
      type: 'LEAD_CONTROL',
      action: 'init',
      bufferOnly: isBufferOnly,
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return;

  (async () => {
    try {
      switch (message.type) {
        case 'GET_STATE': {
          const [settings, session] = await Promise.all([getSettings(), getSession()]);
          sendResponse({ ok: true, settings, session });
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

        case 'START_BUFFER_SUBS': {
          const result = await startBufferSubs(message);
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse(result);
          break;
        }

        case 'LEAD_MEDIA_ENDED': {
          const session = await getSession();
          if (
            session.captureMode === 'buffer-subs' &&
            session.captureState === 'capturing' &&
            sender.tab &&
            sender.tab.id === session.activeTabId
          ) {
            await stopCapture();
          }
          sendResponse({ ok: true });
          break;
        }

        case 'START_MSE_LOOKAHEAD': {
          const result = await startMseLookahead(message);
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse(result);
          break;
        }

        case 'SYNC_MSE_CONTENT_SCRIPTS': {
          await syncDynamicMseContentScript();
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
              const updatedCache = await markCoveredSpan(
                session.activeMediaKey,
                settings.language,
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

        case 'PROBE_TAB_CACHE': {
          const settings = await getSettings();
          const language = message.language || settings.language;
          const mediaKey =
            typeof message.mediaKey === 'string' && message.mediaKey.trim()
              ? message.mediaKey.trim()
              : null;
          const isDrm = Boolean(message.isDrm || isDrmMediaKey(mediaKey) || isDrmUrl(message.url));
          if (!mediaKey) {
            sendResponse({
              ok: true,
              mediaKey: null,
              language,
              cueCount: 0,
              title: '',
              updatedAt: 0,
              sessionOnly: isDrm
            });
            break;
          }
          const cache = await getTitleCache(mediaKey, language, { ephemeral: isDrm });
          if (isDrm && cache.cues.length > 0 && message.tabId != null) {
            await trackDrmTab(message.tabId, mediaKey, language);
          }
          sendResponse({
            ok: true,
            mediaKey,
            language: cache.language,
            cueCount: cache.cues.length,
            title: isDrm ? '' : cache.title,
            updatedAt: cache.updatedAt,
            sessionOnly: isDrm
          });
          break;
        }

        case 'IMPORT_SRT': {
          const mediaKey =
            typeof message.mediaKey === 'string' && message.mediaKey.trim()
              ? message.mediaKey.trim()
              : null;
          if (!mediaKey) {
            sendResponse({ ok: false, error: 'Could not determine a video key for this tab.' });
            break;
          }
          const parsedCues = parseSrtToCues(message.srtText || '');
          if (parsedCues.length === 0) {
            sendResponse({ ok: false, error: 'No valid subtitle cues found in the .srt file.' });
            break;
          }

          const [settings, session] = await Promise.all([getSettings(), getSession()]);
          const isDrm = resolveIsDrm(session, {
            mediaKey,
            url: message.url || '',
            hasDrm: Boolean(message.isDrm)
          });
          const language = message.language || settings.language;
          const record = await replaceTitleCache(
            mediaKey,
            language,
            message.title || session.activeTabTitle || '',
            parsedCues,
            { ephemeral: isDrm }
          );

          const sessionPatch = {
            transcript: isDrm ? [] : record.cues.slice(-MAX_TRANSCRIPT_ITEMS),
            cachedCueCount: record.cues.length,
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

        case 'STOP_CAPTURE': {
          const result = await stopCapture();
          sendResponse(result);
          break;
        }

        case 'UPDATE_SETTINGS': {
          const current = await getSettings();
          const updated = { ...current, ...(message.settings || {}) };
          const languageChanged =
            (current.language || 'auto').toLowerCase() !==
            (updated.language || 'auto').toLowerCase();
          await chrome.storage.local.set({ settings: updated });

          const session = await getSession();
          if (session.captureState === 'capturing') {
            const isCacheOnly = session.captureMode === 'cache-only';
            const isLookahead = session.captureMode === 'lookahead';
            const isMsePreload = session.captureMode === 'mse-preload';
            const isBufferSubs = session.captureMode === 'buffer-subs';
            const overlayTabId = isLookahead
              ? session.viewerTabId
              : isBufferSubs
                ? null
                : session.activeTabId;

            const isDrm = resolveIsDrm(session);

            if (!isCacheOnly) {
              await sendToOffscreen({
                type: 'OFFSCREEN_UPDATE_CONFIG',
                config: buildOffscreenConfig(updated, isLookahead || isMsePreload || isBufferSubs, isDrm)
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

            if (languageChanged && session.activeMediaKey) {
              const cache = await getTitleCache(session.activeMediaKey, updated.language, {
                ephemeral: isDrm
              });
              if (isDrm && overlayTabId != null) {
                await trackDrmTab(overlayTabId, session.activeMediaKey, updated.language);
              }
              await chrome.storage.session.set({
                transcript: isDrm ? [] : cache.cues.slice(-MAX_TRANSCRIPT_ITEMS),
                cachedCueCount: cache.cues.length,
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
                  language: updated.language,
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
                await sendToOffscreen({ type: 'OFFSCREEN_RESET' });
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
          const isLeadMode =
            session.captureMode === 'lookahead' || session.captureMode === 'buffer-subs';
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

          if (incomingMediaKey && !session.activeMediaKey) {
            sessionPatch.activeMediaKey = incomingMediaKey;
            const settings = await getSettings();
            if (isDrm) {
              await trackDrmTab(sender.tab.id, incomingMediaKey, settings.language);
              if (session.viewerTabId != null) {
                await trackDrmTab(session.viewerTabId, incomingMediaKey, settings.language);
              }
            }
            const cache = await getTitleCache(incomingMediaKey, settings.language, {
              ephemeral: isDrm
            });
            sessionPatch.cachedCueCount = cache.cues.length;
            sessionPatch.transcript = isDrm ? [] : cache.cues.slice(-MAX_TRANSCRIPT_ITEMS);
            if (session.viewerTabId != null) {
              await pushCacheToTab(session.viewerTabId, {
                type: 'CACHE_LOADED',
                mediaKey: incomingMediaKey,
                language: settings.language,
                cache,
                centerTime: Number.isFinite(session.viewerTime) ? session.viewerTime : 0,
                isDrm,
                extra: { lookaheadViewer: true }
              });
            }
          }

          await chrome.storage.session.set(sessionPatch);

          if (
            resolvedMediaKey &&
            !leadPaused &&
            session.wsState === 'connected' &&
            typeof prevLeadTime === 'number' &&
            leadTime !== null
          ) {
            const dt = leadTime - prevLeadTime;
            const maxSpanDt = Math.max(3.5, 3.5 * actualRate);
            if (dt >= 0.25 && dt <= maxSpanDt) {
              const settings = await getSettings();
              const updatedCache = await markCoveredSpan(
                resolvedMediaKey,
                settings.language,
                session.activeTabTitle,
                prevLeadTime,
                leadTime,
                { ephemeral: isDrm }
              );
              if (session.viewerTabId != null && session.captureState === 'capturing') {
                await pushCacheToTab(session.viewerTabId, {
                  type: 'CACHE_UPDATED',
                  mediaKey: resolvedMediaKey,
                  cache: updatedCache,
                  centerTime: Number.isFinite(session.viewerTime) ? session.viewerTime : 0,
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

          if (session.captureState === 'capturing' && session.captureMode === 'lookahead') {
            await coordinateLookahead({ ...session, ...sessionPatch });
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

          if (incomingMediaKey && !session.activeMediaKey) {
            const settings = await getSettings();
            if (isDrm) {
              await trackDrmTab(session.viewerTabId, incomingMediaKey, settings.language);
            }
            const cache = await getTitleCache(incomingMediaKey, settings.language, {
              ephemeral: isDrm
            });
            await chrome.storage.session.set({
              activeMediaKey: incomingMediaKey,
              cachedCueCount: cache.cues.length,
              transcript: isDrm ? [] : cache.cues.slice(-MAX_TRANSCRIPT_ITEMS)
            });
            await pushCacheToTab(session.viewerTabId, {
              type: 'CACHE_LOADED',
              mediaKey: incomingMediaKey,
              language: settings.language,
              cache,
              centerTime: viewerTime ?? 0,
              isDrm,
              extra: { lookaheadViewer: true }
            });
          }

          if (seeked && viewerTime !== null) {
            const settings = await getSettings();
            const cache = resolvedMediaKey
              ? await getTitleCache(resolvedMediaKey, settings.language, { ephemeral: isDrm })
              : null;
            if (isDrm && cache) {
              await pushCacheToTab(session.viewerTabId, {
                type: 'CACHE_UPDATED',
                mediaKey: resolvedMediaKey,
                language: settings.language,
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
            const currentLeadTime = Number.isFinite(session.leadTime) ? session.leadTime : 0;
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
              if (currentLeadTime < viewerTime && session.leadTabId != null) {
                await sendToOffscreen({ type: 'OFFSCREEN_SEEK', currentTime: viewerTime });
                await sendToTab(session.leadTabId, {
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
                await coordinateLookahead({ ...session, ...patch });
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
              if (session.leadTabId != null) {
                await sendToTab(session.leadTabId, {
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
            await maybeRefreshDrmWindow(session.viewerTabId, session, viewerTime, {
              isDrm: true,
              mediaKey: resolvedMediaKey
            });
          }
          await coordinateLookahead({ ...session, ...patch });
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

          if (mediaKey !== session.activeMediaKey) {
            if (mediaKey) {
              const settings = await getSettings();
              if (isDrm) {
                await trackDrmTab(session.activeTabId, mediaKey, settings.language);
              }
              const cache = await getTitleCache(mediaKey, settings.language, { ephemeral: isDrm });
              await chrome.storage.session.set({
                activeMediaKey: mediaKey,
                activeMediaTime: currentTime,
                activeIsDrm: isDrm,
                usingCache: isCacheOnly || isMsePreload,
                cachedCueCount: cache.cues.length,
                transcript: isDrm ? [] : cache.cues.slice(-MAX_TRANSCRIPT_ITEMS),
                lastSubtitle: null
              });

              if (!isCacheOnly && session.activeMediaKey) {
                await sendToOffscreen({ type: 'OFFSCREEN_RESET' });
                if (!isMsePreload) {
                  await sendToOffscreen({ type: 'OFFSCREEN_MUTE_ASR', muted: false });
                }
              }

              await pushCacheToTab(session.activeTabId, {
                type: 'CACHE_LOADED',
                mediaKey,
                language: settings.language,
                cache,
                centerTime: currentTime ?? 0,
                isDrm,
                extra: {
                  ...(isCacheOnly ? { cacheOnly: true } : {}),
                  ...(isMsePreload ? { msePreload: true } : {})
                }
              });
            } else {
              await chrome.storage.session.set({
                activeMediaKey: null,
                activeMediaTime: null,
                usingCache: isMsePreload,
                cachedCueCount: 0
              });
              if (!isCacheOnly && !isMsePreload && session.usingCache) {
                await sendToOffscreen({ type: 'OFFSCREEN_MUTE_ASR', muted: false });
              }
            }
            await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          } else {
            await chrome.storage.session.set({
              activeMediaTime: currentTime,
              ...(isDrm && !session.activeIsDrm ? { activeIsDrm: true, transcript: [], lastSubtitle: null } : {})
            });

            if (isDrm && mediaKey && currentTime !== null && (isCacheOnly || session.usingCache)) {
              await maybeRefreshDrmWindow(session.activeTabId, session, currentTime, {
                isDrm: true,
                mediaKey
              });
            }

            if (
              !isCacheOnly &&
              !isMsePreload &&
              mediaKey &&
              !paused &&
              !session.usingCache &&
              session.wsState === 'connected' &&
              typeof session.activeMediaTime === 'number' &&
              currentTime !== null
            ) {
              const dt = currentTime - session.activeMediaTime;
              if (dt >= 0.25 && dt <= 3.5) {
                const settings = await getSettings();
                const updatedCache = await markCoveredSpan(
                  mediaKey,
                  settings.language,
                  session.activeTabTitle,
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

          if (!isCacheOnly && !isMsePreload && currentTime !== null) {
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
              muted: usingCache
            });
          }
          await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
          sendResponse({ ok: true });
          break;
        }

        case 'CLEAR_TITLE_CACHE': {
          const [settings, session] = await Promise.all([getSettings(), getSession()]);
          const targetMediaKey =
            session.activeMediaKey ||
            (typeof message.mediaKey === 'string' && message.mediaKey.trim()
              ? message.mediaKey.trim()
              : null);
          const isDrm = resolveIsDrm(session, {
            mediaKey: targetMediaKey,
            hasDrm: Boolean(message.isDrm)
          });
          if (targetMediaKey) {
            await clearTitleCache(targetMediaKey, settings.language, { ephemeral: isDrm });
          }
          const isCacheOnly = session.captureState === 'capturing' && session.captureMode === 'cache-only';
          const isLookahead = session.captureState === 'capturing' && session.captureMode === 'lookahead';
          const isMsePreload = session.captureState === 'capturing' && session.captureMode === 'mse-preload';
          const isBufferSubs = session.captureState === 'capturing' && session.captureMode === 'buffer-subs';
          const overlayTabId = isLookahead
            ? session.viewerTabId
            : isBufferSubs
              ? null
              : session.activeTabId;
          await chrome.storage.session.set({
            transcript: [],
            lastSubtitle: null,
            cachedCueCount: 0,
            usingCache: isCacheOnly || isLookahead || isMsePreload
          });
          if (overlayTabId != null) {
            await sendToTab(overlayTabId, {
              type: 'CACHE_LOADED',
              mediaKey: targetMediaKey,
              language: settings.language,
              cues: [],
              coveredRanges: [],
              ...(isCacheOnly ? { cacheOnly: true } : {}),
              ...(isLookahead ? { lookaheadViewer: true } : {}),
              ...(isMsePreload ? { msePreload: true, resetMse: true } : {})
            });
            await sendToTab(overlayTabId, { type: 'OVERLAY_CLEAR' });
          }
          if (session.captureState === 'capturing' && !isCacheOnly) {
            if (isMsePreload) {
              await sendToOffscreen({ type: 'OFFSCREEN_RESET' });
            } else {
              await sendToOffscreen({ type: 'OFFSCREEN_MUTE_ASR', muted: false });
            }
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
              await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_RESET' });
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
          const isBufferSubs = session.captureMode === 'buffer-subs';
          const matchesTab = (isLookahead || isBufferSubs)
            ? session.leadTabId === message.tabId
            : session.activeTabId === message.tabId;
          if (!matchesTab) {
            sendResponse({ ok: true });
            break;
          }
          const patch = { wsState: message.state };
          if (message.error) patch.lastError = message.error;
          else if (message.state === 'connected') patch.lastError = '';
          await chrome.storage.session.set(patch);
          await updateBadge(session.captureState, message.state, session.captureMode);
          const overlayTabId = isLookahead
            ? session.viewerTabId
            : isBufferSubs
              ? null
              : session.activeTabId;
          if (overlayTabId != null) {
            await sendToTab(overlayTabId, {
              type: 'OVERLAY_STATUS',
              status: message.state,
              message: message.error || ''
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
          const isHighSpeedLead =
            session.captureMode === 'lookahead' || session.captureMode === 'buffer-subs';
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
