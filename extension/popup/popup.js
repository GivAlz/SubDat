/**
 * RTSubs Popup UI controller.
 * All event handlers are registered cleanly via addEventListener (MV3 CSP).
 * Initiates tabCapture and overlay injection directly inside the button click
 * gesture so activeTab permissions apply cleanly.
 */

const els = {
  serverPill: document.getElementById('server-pill'),
  toggleBtn: document.getElementById('toggle-btn'),
  liveMeterRow: document.getElementById('live-meter-row'),
  meterFill: document.getElementById('meter-fill'),
  latencyChip: document.getElementById('latency-chip'),
  statusBanner: document.getElementById('status-banner'),
  errorBanner: document.getElementById('error-banner'),
  languageSelect: document.getElementById('language-select'),
  modeSelect: document.getElementById('mode-select'),
  stepSelect: document.getElementById('step-select'),
  fontRange: document.getElementById('font-range'),
  fontValue: document.getElementById('font-value'),
  serverUrl: document.getElementById('server-url'),
  recheckBtn: document.getElementById('recheck-btn'),
  transcriptBox: document.getElementById('transcript-box'),
  copyBtn: document.getElementById('copy-btn'),
  downloadBtn: document.getElementById('download-btn'),
  clearBtn: document.getElementById('clear-btn'),
  backendMeta: document.getElementById('backend-meta')
};

let currentState = {
  settings: null,
  session: null,
  serverHealth: null
};

function toHealthUrl(url) {
  const base = (url || 'http://127.0.0.1:8765')
    .trim()
    .replace(/^ws:\/\//i, 'http://')
    .replace(/^wss:\/\//i, 'https://')
    .replace(/\/ws\/?$/i, '')
    .replace(/\/+$/, '');
  return `${base}/health`;
}

async function checkServerHealth(serverUrl) {
  els.serverPill.textContent = 'Checking...';
  els.serverPill.className = 'pill pill-checking';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const resp = await fetch(toHealthUrl(serverUrl), { signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    currentState.serverHealth = data;

    const backendName = data.backend || 'cohere';
    const engineName = data.engine ? ` (${data.engine})` : '';
    els.serverPill.textContent = `${backendName}${engineName}`;
    els.serverPill.className = 'pill pill-ok';
    els.backendMeta.textContent = `Connected: ${backendName} · ${data.model || 'Cohere Transcribe 2.0'}`;
    return true;
  } catch {
    currentState.serverHealth = null;
    els.serverPill.textContent = 'Server offline';
    els.serverPill.className = 'pill pill-error';
    els.backendMeta.textContent = 'Run ./start-server.sh (Mac: cohere-metal · Other: cohere-asr.c)';
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function renderSession() {
  const session = currentState.session;
  if (!session) return;

  const isCapturing = session.captureState === 'capturing';
  const isBusy = session.captureState === 'starting' || session.captureState === 'stopping';

  els.toggleBtn.disabled = isBusy;
  els.toggleBtn.classList.toggle('is-stop', isCapturing);
  if (session.captureState === 'starting') {
    els.toggleBtn.textContent = 'Starting...';
  } else if (session.captureState === 'stopping') {
    els.toggleBtn.textContent = 'Stopping...';
  } else if (isCapturing) {
    els.toggleBtn.textContent = 'Stop Live Subtitles';
  } else {
    els.toggleBtn.textContent = 'Start Live Subtitles';
  }

  els.liveMeterRow.hidden = !isCapturing;
  if (isCapturing) {
    const pct = Math.min(100, Math.round((session.audioRms || 0) * 650));
    els.meterFill.style.inlineSize = `${pct}%`;
    if (session.lastSubtitle?.latencyMs != null) {
      els.latencyChip.textContent = `${Math.round(session.lastSubtitle.latencyMs)} ms`;
    } else {
      els.latencyChip.textContent = '';
    }
  }

  if (isCapturing) {
    const tabLabel = session.activeTabTitle ? ` "${session.activeTabTitle}"` : ' active tab';
    if (session.wsState === 'connected') {
      els.statusBanner.textContent = `Subtitling${tabLabel}`;
    } else if (session.wsState === 'reconnecting') {
      els.statusBanner.textContent = 'Reconnecting to local ASR server...';
    } else {
      els.statusBanner.textContent = `Connecting for${tabLabel}...`;
    }
  } else {
    els.statusBanner.textContent = '';
  }

  if (session.lastError) {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = session.lastError;
  } else {
    els.errorBanner.hidden = true;
    els.errorBanner.textContent = '';
  }

  renderTranscript();
}

function renderTranscript() {
  const session = currentState.session;
  const items = Array.isArray(session?.transcript) ? session.transcript : [];
  const livePartial = session?.lastSubtitle && !session.lastSubtitle.isFinal
    ? session.lastSubtitle
    : null;

  els.transcriptBox.textContent = '';

  if (items.length === 0 && !livePartial) {
    const empty = document.createElement('p');
    empty.className = 'transcript-empty';
    empty.textContent = 'Subtitles from the current session will appear here.';
    els.transcriptBox.appendChild(empty);
    return;
  }

  for (const item of items) {
    const p = document.createElement('p');
    p.textContent = item.text;
    els.transcriptBox.appendChild(p);
  }

  if (livePartial) {
    const p = document.createElement('p');
    p.className = 'transcript-partial';
    p.textContent = livePartial.text;
    els.transcriptBox.appendChild(p);
  }

  els.transcriptBox.scrollTop = els.transcriptBox.scrollHeight;
}

function applySettingsToForm(settings) {
  if (!settings) return;
  els.languageSelect.value = settings.language || 'auto';
  els.modeSelect.value = settings.mode || 'clean';
  els.stepSelect.value = String(settings.stepMs || 400);
  els.fontRange.value = String(settings.fontSize || 22);
  els.fontValue.textContent = `${settings.fontSize || 22} px`;
  els.serverUrl.value = settings.serverUrl || 'http://127.0.0.1:8765';
}

async function refreshState() {
  const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  if (!resp?.ok) return;
  currentState.settings = resp.settings;
  currentState.session = resp.session;
  applySettingsToForm(resp.settings);
  renderSession();
}

async function saveSetting(patch) {
  const resp = await chrome.runtime.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: patch
  });
  if (resp?.ok) {
    currentState.settings = resp.settings;
  }
}

async function handleToggleCapture() {
  const session = currentState.session;
  if (session?.captureState === 'capturing') {
    els.toggleBtn.disabled = true;
    await chrome.runtime.sendMessage({ type: 'STOP_CAPTURE' });
    await refreshState();
    return;
  }

  els.errorBanner.hidden = true;
  els.toggleBtn.disabled = true;
  els.toggleBtn.textContent = 'Starting...';

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      throw new Error('No active browser tab found.');
    }
    if (tab.url && /^(chrome|chrome-extension|edge|about):/i.test(tab.url)) {
      throw new Error('Cannot capture browser internal pages. Open a normal web page with audio.');
    }

    // Acquire tabCapture streamId directly inside the user gesture
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });

    // Inject the floating subtitle overlay into the active tab
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/overlay.js']
    });

    const resp = await chrome.runtime.sendMessage({
      type: 'START_CAPTURE',
      tabId: tab.id,
      tabTitle: tab.title || '',
      streamId
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || 'Failed to start subtitle capture.');
    }
  } catch (err) {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = err?.message || String(err);
  } finally {
    await refreshState();
  }
}

function getPlainTranscript() {
  const items = currentState.session?.transcript || [];
  return items.map((item) => item.text).join('\n');
}

function wireEvents() {
  els.toggleBtn.addEventListener('click', () => {
    handleToggleCapture();
  });

  els.languageSelect.addEventListener('change', () => {
    saveSetting({ language: els.languageSelect.value });
  });

  els.modeSelect.addEventListener('change', () => {
    saveSetting({ mode: els.modeSelect.value });
  });

  els.stepSelect.addEventListener('change', () => {
    saveSetting({ stepMs: Number(els.stepSelect.value) });
  });

  els.fontRange.addEventListener('input', () => {
    const size = Number(els.fontRange.value);
    els.fontValue.textContent = `${size} px`;
    saveSetting({ fontSize: size });
  });

  els.serverUrl.addEventListener('change', async () => {
    const url = els.serverUrl.value.trim() || 'http://127.0.0.1:8765';
    els.serverUrl.value = url;
    await saveSetting({ serverUrl: url });
    await checkServerHealth(url);
  });

  els.recheckBtn.addEventListener('click', () => {
    checkServerHealth(els.serverUrl.value);
  });

  els.copyBtn.addEventListener('click', async () => {
    const text = getPlainTranscript();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      const prev = els.copyBtn.textContent;
      els.copyBtn.textContent = 'Copied!';
      setTimeout(() => {
        els.copyBtn.textContent = prev;
      }, 1200);
    } catch {
      // Ignore clipboard permission errors
    }
  });

  els.downloadBtn.addEventListener('click', () => {
    const text = getPlainTranscript();
    if (!text) return;
    const blob = new Blob([`${text}\n`], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rtsubs-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  });

  els.clearBtn.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_TRANSCRIPT' });
    await refreshState();
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message) return;
    if (message.type === 'SESSION_CHANGED') {
      refreshState();
    } else if (message.type === 'SUBTITLE_UPDATE' && currentState.session) {
      currentState.session.lastSubtitle = message.subtitle;
      if (message.subtitle.isFinal) {
        const list = currentState.session.transcript || [];
        const idx = list.findIndex((i) => i.id === message.subtitle.id);
        if (idx >= 0) list[idx] = message.subtitle;
        else list.push(message.subtitle);
        currentState.session.transcript = list;
      }
      renderSession();
    } else if (message.type === 'AUDIO_LEVEL') {
      const pct = Math.min(100, Math.round((message.rms || 0) * 650));
      els.meterFill.style.inlineSize = `${pct}%`;
    }
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  wireEvents();
  await refreshState();
  await checkServerHealth(currentState.settings?.serverUrl || 'http://127.0.0.1:8765');
});
