/**
 * RTSubs Manifest V3 Service Worker.
 * Stateless across restarts: all ephemeral session state is stored in
 * chrome.storage.session and user preferences in chrome.storage.local.
 */

const OFFSCREEN_DOCUMENT_PATH = 'offscreen/offscreen.html';
const MAX_TRANSCRIPT_ITEMS = 2000;

const DEFAULT_SETTINGS = {
  serverUrl: 'http://127.0.0.1:8765',
  language: 'auto',
  mode: 'clean',
  stepMs: 250,
  longStepMs: 1200,
  tailWindowSec: 3.5,
  silenceCommitMs: 650,
  maxWindowSec: 22,
  silenceThreshold: 0.008,
  fontSize: 22,
  maxLines: 2,
  maxCharsPerLine: 42,
  overlayOpacity: 0.82
};

const DEFAULT_SESSION = {
  captureState: 'idle', // 'idle' | 'starting' | 'capturing' | 'stopping'
  activeTabId: null,
  activeTabTitle: '',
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

async function updateBadge(captureState, wsState) {
  try {
    if (captureState === 'capturing') {
      if (wsState === 'error' || wsState === 'reconnecting') {
        await chrome.action.setBadgeText({ text: '!' });
        await chrome.action.setBadgeBackgroundColor({ color: '#D97706' });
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

async function broadcastToExtensionViews(message) {
  try {
    await chrome.runtime.sendMessage(message);
  } catch {
    // No popup open; expected
  }
}

async function startCapture({ tabId, tabTitle, streamId }) {
  const session = await getSession();
  if (session.captureState === 'starting' || session.captureState === 'stopping') {
    return { ok: false, error: 'Capture transition already in progress.' };
  }

  // If already capturing another tab, cleanly stop first
  if (session.captureState === 'capturing') {
    await stopCapture();
  }

  await chrome.storage.session.set({
    captureState: 'starting',
    activeTabId: tabId,
    activeTabTitle: tabTitle || '',
    lastError: '',
    wsState: 'connecting',
    lastSubtitle: null
  });
  await updateBadge('starting', 'connecting');

  try {
    const settings = await getSettings();
    await ensureOffscreenDocument();

    const offscreenResp = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'OFFSCREEN_START',
      streamId,
      tabId,
      config: settings
    });

    if (!offscreenResp?.ok) {
      throw new Error(offscreenResp?.error || 'Offscreen audio capture failed to start.');
    }

    await chrome.storage.session.set({
      captureState: 'capturing',
      activeTabId: tabId,
      activeTabTitle: tabTitle || '',
      lastError: ''
    });
    await updateBadge('capturing', 'connecting');

    await sendToTab(tabId, {
      type: 'OVERLAY_CONFIG',
      settings,
      status: 'listening'
    });

    return { ok: true };
  } catch (err) {
    const message = err?.message || String(err);
    await closeOffscreenDocument();
    await chrome.storage.session.set({
      captureState: 'idle',
      activeTabId: null,
      activeTabTitle: '',
      wsState: 'disconnected',
      lastError: message
    });
    await updateBadge('idle', 'disconnected');
    return { ok: false, error: message };
  }
}

async function stopCapture() {
  const session = await getSession();
  if (session.captureState === 'idle' || session.captureState === 'stopping') {
    return { ok: true };
  }

  const prevTabId = session.activeTabId;
  await chrome.storage.session.set({ captureState: 'stopping' });

  try {
    if (await hasOffscreenDocument()) {
      try {
        await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_STOP' });
      } catch {
        // Offscreen may already be gone
      }
      await closeOffscreenDocument();
    }
    if (prevTabId != null) {
      await sendToTab(prevTabId, { type: 'OVERLAY_HIDE' });
    }
  } finally {
    await chrome.storage.session.set({
      captureState: 'idle',
      activeTabId: null,
      activeTabTitle: '',
      wsState: 'disconnected',
      audioRms: 0
    });
    await updateBadge('idle', 'disconnected');
    await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
  }

  return { ok: true };
}

async function handleAsrEvent(tabId, payload) {
  const session = await getSession();
  const isActive = session.captureState === 'capturing' || session.captureState === 'stopping';
  if (!isActive || session.activeTabId !== tabId) return;

  if (payload.type === 'ready') {
    const backendInfo = {
      backend: payload.backend,
      engine: payload.engine,
      model: payload.model,
      platform: payload.platform
    };
    await chrome.storage.session.set({ backendInfo, lastError: '' });
    if (session.captureState === 'capturing') {
      await sendToTab(tabId, { type: 'OVERLAY_STATUS', status: 'ready', backendInfo });
    }
    await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
    return;
  }

  if (payload.type === 'error') {
    const errText = payload.message || 'ASR backend error';
    await chrome.storage.session.set({ lastError: errText });
    if (session.captureState === 'capturing') {
      await sendToTab(tabId, { type: 'OVERLAY_STATUS', status: 'error', message: errText });
    }
    await broadcastToExtensionViews({ type: 'SESSION_CHANGED' });
    return;
  }

  if (payload.type === 'subtitle') {
    const isFinal = Boolean(payload.isFinal);
    if (session.captureState === 'stopping' && !isFinal) return;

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

    const nextState = { lastSubtitle: subtitle, lastError: '' };
    if (subtitle.isFinal) {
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

    await chrome.storage.session.set(nextState);
    if (session.captureState === 'capturing') {
      await sendToTab(tabId, { type: 'SUBTITLE_UPDATE', subtitle });
    }
    await broadcastToExtensionViews({ type: 'SUBTITLE_UPDATE', subtitle });
  }
}

// Top-level synchronous listener registrations (MV3 requirement)

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  }
  await chrome.storage.session.set(DEFAULT_SESSION);
  await updateBadge('idle', 'disconnected');
});

chrome.tabs.onRemoved.addListener(async (closedTabId) => {
  const session = await getSession();
  if (session.activeTabId === closedTabId && session.captureState !== 'idle') {
    await stopCapture();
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

        case 'STOP_CAPTURE': {
          const result = await stopCapture();
          sendResponse(result);
          break;
        }

        case 'UPDATE_SETTINGS': {
          const current = await getSettings();
          const updated = { ...current, ...(message.settings || {}) };
          await chrome.storage.local.set({ settings: updated });

          const session = await getSession();
          if (session.captureState === 'capturing') {
            if (await hasOffscreenDocument()) {
              try {
                await chrome.runtime.sendMessage({
                  target: 'offscreen',
                  type: 'OFFSCREEN_UPDATE_CONFIG',
                  config: updated
                });
              } catch {
                // Ignore if offscreen restarting
              }
            }
            if (session.activeTabId != null) {
              await sendToTab(session.activeTabId, {
                type: 'OVERLAY_CONFIG',
                settings: updated
              });
            }
          }
          sendResponse({ ok: true, settings: updated });
          break;
        }

        case 'CLEAR_TRANSCRIPT': {
          await chrome.storage.session.set({ transcript: [], lastSubtitle: null });
          const session = await getSession();
          if (session.activeTabId != null) {
            await sendToTab(session.activeTabId, { type: 'OVERLAY_CLEAR' });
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
          if (session.activeTabId !== message.tabId) {
            sendResponse({ ok: true });
            break;
          }
          const patch = { wsState: message.state };
          if (message.error) patch.lastError = message.error;
          else if (message.state === 'connected') patch.lastError = '';
          await chrome.storage.session.set(patch);
          await updateBadge(session.captureState, message.state);
          await sendToTab(message.tabId, {
            type: 'OVERLAY_STATUS',
            status: message.state,
            message: message.error || ''
          });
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
          await chrome.storage.session.set({ audioRms: message.rms || 0 });
          await broadcastToExtensionViews({ type: 'AUDIO_LEVEL', rms: message.rms || 0 });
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
          if (sender.tab && sender.tab.id === session.activeTabId) {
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
