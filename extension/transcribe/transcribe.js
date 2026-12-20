/**
 * SubDat File Transcription page.
 * Works identically as a Chrome extension page (chrome-extension://.../transcribe/transcribe.html)
 * and as a standalone localhost page served by `subdat-mac --transcribe` / `subdat-server --transcribe`.
 *
 * Reuses:
 *  - ../offscreen/plain-file.js (MP3 frame slicing + 16 kHz PCM16 downsampling)
 *  - ../shared/srt.js (SRT formatting)
 *  - ../background/subtitle-cache.js (Markdown transcript export)
 *  - ../offscreen/browser-engine.js (optional in-browser fallback when running in Chrome)
 */

import { downsampleAudioBufferSliceToPcm16, indexMp3, sliceMp3 } from '../offscreen/plain-file.js';
import { buildSrt } from '../shared/srt.js';
import { buildTranscriptFilename, buildTranscriptMarkdown } from '../background/subtitle-cache.js';

const i18n = globalThis.__subdatI18n;
const isExtension = typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id);

const SPEAKER_COLORS = ['#0f766e', '#ca8a04', '#0284c7', '#e11d48', '#16a34a', '#7c3aed'];
const SLICE_SEC = 20;
const PCM_FRAME_BYTES = 3200; // 100 ms @ 16 kHz Int16 mono
const PREFS_KEY = 'subdat.transcribe.prefs';

const els = {
  serverBadge: document.getElementById('server-badge'),
  uiLangSelect: document.getElementById('ui-lang-select'),
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('file-input'),
  fileInfo: document.getElementById('file-info'),
  fileName: document.getElementById('file-name'),
  fileDetails: document.getElementById('file-details'),
  clearFileBtn: document.getElementById('clear-file-btn'),
  languageSelect: document.getElementById('language-select'),
  qualitySelect: document.getElementById('quality-select'),
  modeSelect: document.getElementById('mode-select'),
  engineField: document.getElementById('engine-field'),
  engineSelect: document.getElementById('engine-select'),
  diarizationToggle: document.getElementById('diarization-toggle'),
  diarizationNote: document.getElementById('diarization-note'),
  scriptFilterToggle: document.getElementById('script-filter-toggle'),
  startBtn: document.getElementById('start-btn'),
  stopBtn: document.getElementById('stop-btn'),
  statusText: document.getElementById('status-text'),
  progressWrap: document.getElementById('progress-wrap'),
  progress: document.getElementById('progress'),
  progressPct: document.getElementById('progress-pct'),
  progressDetail: document.getElementById('progress-detail'),
  errorBanner: document.getElementById('error-banner'),
  downloadSrtBtn: document.getElementById('download-srt-btn'),
  downloadMdBtn: document.getElementById('download-md-btn'),
  downloadTxtBtn: document.getElementById('download-txt-btn'),
  copySrtBtn: document.getElementById('copy-srt-btn'),
  transcriptBox: document.getElementById('transcript-box')
};

const state = {
  serverUrl: isExtension ? 'http://127.0.0.1:8765' : window.location.origin,
  serverToken: '',
  browserModelState: 'none',
  health: null,
  file: null,
  running: false,
  cancelled: false,
  ws: null,
  transcript: [],
  speakerSet: new Set()
};

function toWsUrl(httpUrl, token = '') {
  const base = (httpUrl || 'http://127.0.0.1:8765').trim().replace(/\/+$/, '');
  const wsBase = base.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
  const url = wsBase.endsWith('/ws') ? wsBase : `${wsBase}/ws`;
  return token ? `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : url;
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`;
  return `${n} B`;
}

function baseFilename(name) {
  return String(name || 'transcript').replace(/\.[^.]+$/, '') || 'transcript';
}

function setError(msg) {
  if (msg) {
    els.errorBanner.textContent = msg;
    els.errorBanner.hidden = false;
  } else {
    els.errorBanner.textContent = '';
    els.errorBanner.hidden = true;
  }
}

function setStatus(msg) {
  els.statusText.textContent = msg || '';
}

function updateButtons() {
  const hasOutput = state.transcript.length > 0;
  const canUseBrowser = isExtension && state.browserModelState === 'ready' && els.engineSelect.value !== 'native';
  const engineReady = Boolean(state.health?.ok) || canUseBrowser;
  els.startBtn.disabled = state.running || !state.file || !engineReady;
  els.stopBtn.hidden = !state.running;
  els.clearFileBtn.disabled = state.running;
  els.downloadSrtBtn.disabled = !hasOutput;
  els.downloadMdBtn.disabled = !hasOutput;
  els.downloadTxtBtn.disabled = !hasOutput;
  els.copySrtBtn.disabled = !hasOutput;
}

function savePrefs() {
  const prefs = {
    language: els.languageSelect.value,
    qualityMode: els.qualitySelect.value,
    mode: els.modeSelect.value,
    diarization: els.diarizationToggle.checked,
    scriptFilter: els.scriptFilterToggle.checked
  };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {}
}

async function loadPrefs() {
  if (isExtension) {
    try {
      const { settings = {} } = await chrome.storage.local.get('settings');
      if (settings.serverUrl) state.serverUrl = settings.serverUrl;
      if (settings.serverToken) state.serverToken = settings.serverToken;
      state.browserModelState = settings.browserModelState || 'none';
      if (settings.language) els.languageSelect.value = settings.language;
      if (settings.qualityMode) els.qualitySelect.value = settings.qualityMode === 'nano' ? 'nano' : '2b';
      if (settings.mode) els.modeSelect.value = settings.mode;
      els.scriptFilterToggle.checked = settings.scriptFilter !== false;
      if (state.browserModelState === 'ready') {
        els.engineField.hidden = false;
        els.engineSelect.value = settings.engine || 'auto';
      }
    } catch {}
  }
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || 'null');
    if (saved) {
      if (saved.language) els.languageSelect.value = saved.language;
      if (saved.qualityMode) els.qualitySelect.value = saved.qualityMode === 'nano' ? 'nano' : '2b';
      if (saved.mode) els.modeSelect.value = saved.mode;
      if (typeof saved.diarization === 'boolean') els.diarizationToggle.checked = saved.diarization;
      if (typeof saved.scriptFilter === 'boolean') els.scriptFilterToggle.checked = saved.scriptFilter;
    }
  } catch {}
}

async function checkServerHealth() {
  els.serverBadge.className = 'badge neutral';
  els.serverBadge.textContent = i18n.t('popup_server_checking');
  try {
    const healthUrl = `${state.serverUrl.replace(/\/+$/, '')}/health`;
    const resp = await fetch(healthUrl, { signal: AbortSignal.timeout(2500) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data?.ok) throw new Error('unhealthy');
    state.health = data;

    const label = data.device || data.backend || 'native';
    els.serverBadge.className = 'badge';
    els.serverBadge.textContent = `${i18n.t('transcribe_server_online')} · ${label}`;

    const has2b = Boolean(data.models?.['2bAvailable']);
    for (const opt of els.qualitySelect.options) {
      if (opt.value === '2b') {
        opt.disabled = !has2b;
      }
    }
    if (!has2b && els.qualitySelect.value === '2b') {
      els.qualitySelect.value = 'nano';
    }

    const diarAvailable = Boolean(data.diarization) && data.diarization !== 'disabled';
    els.diarizationToggle.disabled = !diarAvailable;
    if (!diarAvailable) {
      els.diarizationToggle.checked = false;
      els.diarizationNote.textContent = `(${i18n.t('transcribe_diarization_unavailable')})`;
    } else {
      els.diarizationNote.textContent = '';
    }
  } catch {
    state.health = null;
    if (isExtension && state.browserModelState === 'ready') {
      els.serverBadge.className = 'badge neutral';
      els.serverBadge.textContent = i18n.t('welcome_engine_browser');
    } else {
      els.serverBadge.className = 'badge off';
      els.serverBadge.textContent = i18n.t('transcribe_server_offline');
    }
  }
  updateButtons();
}

function selectFile(file) {
  if (!file || state.running) return;
  state.file = file;
  setError('');
  els.dropzone.hidden = true;
  els.fileInfo.hidden = false;
  els.fileName.textContent = file.name;
  els.fileDetails.textContent = `${formatBytes(file.size)}${file.type ? ` · ${file.type}` : ''}`;
  updateButtons();
  startNativeServer();
}

// Dropping a file launches the native server (via the service worker) if it is down.
async function startNativeServer() {
  if (!isExtension || state.health?.ok || els.engineSelect.value === 'browser') return;
  els.serverBadge.className = 'badge neutral';
  els.serverBadge.textContent = i18n.t('popup_pill_starting_server');
  const res = await chrome.runtime.sendMessage({ type: 'ENSURE_SERVER' }).catch(() => null);
  if (res?.ok && res.url) state.serverUrl = res.url; // ephemeral-port fallback
  await checkServerHealth();
}

function clearFile() {
  if (state.running) return;
  state.file = null;
  els.fileInput.value = '';
  els.fileInfo.hidden = true;
  els.dropzone.hidden = false;
  updateButtons();
}

function resetOutput() {
  state.transcript = [];
  state.speakerSet.clear();
  els.transcriptBox.textContent = '';
  const empty = document.createElement('p');
  empty.className = 'muted empty';
  empty.textContent = i18n.t('transcribe_output_empty');
  els.transcriptBox.append(empty);
  updateButtons();
}

function renderTranscriptLine(item) {
  if (els.transcriptBox.querySelector('.empty')) {
    els.transcriptBox.textContent = '';
  }
  const spk = Number.isInteger(item.speakerId) ? item.speakerId : 0;
  const prevCount = state.speakerSet.size;
  state.speakerSet.add(spk);
  if (prevCount <= 1 && state.speakerSet.size > 1) {
    // Backfill speaker dots on earlier rows once a second speaker appears.
    for (const row of els.transcriptBox.querySelectorAll('.seg-line')) {
      if (!row.querySelector('.spk-dot')) {
        const dot = document.createElement('span');
        dot.className = 'spk-dot';
        dot.style.background = SPEAKER_COLORS[Number(row.dataset.spk || 0) % SPEAKER_COLORS.length];
        row.insertBefore(dot, row.querySelector('.seg-text'));
      }
    }
  }

  const nearBottom =
    els.transcriptBox.scrollHeight - els.transcriptBox.scrollTop - els.transcriptBox.clientHeight < 60;

  const p = document.createElement('p');
  p.className = 'seg-line';
  p.dataset.spk = String(spk);

  const timeSpan = document.createElement('span');
  timeSpan.className = 'seg-time';
  timeSpan.textContent = formatClock(item.startSec);
  p.append(timeSpan);

  if (state.speakerSet.size > 1) {
    const dot = document.createElement('span');
    dot.className = 'spk-dot';
    dot.style.background = SPEAKER_COLORS[spk % SPEAKER_COLORS.length];
    p.append(dot);
  }

  const textSpan = document.createElement('span');
  textSpan.className = 'seg-text';
  textSpan.textContent = item.text;
  p.append(textSpan);

  els.transcriptBox.append(p);
  if (nearBottom) {
    els.transcriptBox.scrollTop = els.transcriptBox.scrollHeight;
  }
}

async function prepareDecoder(file) {
  const buf = await file.arrayBuffer();
  const mp3Index = indexMp3(buf);
  if (mp3Index) {
    const ctx = new AudioContext({ sampleRate: 16000 });
    return {
      durationSec: mp3Index.duration,
      async decodeSlice(startSec, endSec) {
        const piece = sliceMp3(buf, mp3Index, startSec, endSec);
        const ab = await ctx.decodeAudioData(piece.bytes.slice().buffer);
        return {
          startSec: piece.startSec,
          durationSec: piece.durationSec,
          pcm: downsampleAudioBufferSliceToPcm16(ab, 0, ab.length, 16000)
        };
      },
      close: () => ctx.close().catch(() => {})
    };
  }

  const decodeCtx = new AudioContext({ sampleRate: 16000 });
  let audioBuffer;
  try {
    audioBuffer = await decodeCtx.decodeAudioData(buf);
  } finally {
    decodeCtx.close().catch(() => {});
  }
  return {
    durationSec: audioBuffer.duration,
    async decodeSlice(startSec, endSec) {
      const clampedEnd = Math.min(audioBuffer.duration, endSec);
      const s0 = Math.floor(startSec * audioBuffer.sampleRate);
      const s1 = Math.min(audioBuffer.length, Math.ceil(clampedEnd * audioBuffer.sampleRate));
      return {
        startSec,
        durationSec: Math.max(0, clampedEnd - startSec),
        pcm: downsampleAudioBufferSliceToPcm16(audioBuffer, s0, s1, 16000)
      };
    },
    close: () => {}
  };
}

async function openEngine() {
  const choice = isExtension ? els.engineSelect.value : 'native';
  const useBrowser = choice === 'browser' || (choice === 'auto' && !state.health?.ok && state.browserModelState === 'ready');
  if (useBrowser) {
    const { BrowserEngine } = await import('../offscreen/browser-engine.js');
    return new BrowserEngine();
  }
  const ws = new WebSocket(toWsUrl(state.serverUrl, state.serverToken));
  ws.binaryType = 'arraybuffer';
  return ws;
}

async function startTranscription() {
  if (state.running || !state.file) return;
  state.running = true;
  state.cancelled = false;
  setError('');
  resetOutput();
  els.progressWrap.hidden = false;
  els.progress.value = 0;
  els.progressPct.textContent = '0%';
  els.progressDetail.textContent = '';
  setStatus(i18n.t('transcribe_status_decoding'));
  updateButtons();

  let decoder = null;
  let ws = null;
  const startedAt = performance.now();

  try {
    decoder = await prepareDecoder(state.file);
    if (state.cancelled) return;
    const totalSec = decoder.durationSec;
    if (!Number.isFinite(totalSec) || totalSec <= 0) {
      throw new Error(i18n.t('transcribe_err_empty_audio'));
    }

    els.fileDetails.textContent = `${formatBytes(state.file.size)} · ${formatClock(totalSec)}`;
    setStatus(i18n.t('transcribe_status_connecting'));

    ws = await openEngine();
    state.ws = ws;

    let flushResolve = null;
    let wsError = null;

    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        err ? reject(err) : resolve();
      };
      const timer = setTimeout(() => done(new Error(i18n.t('transcribe_err_connect'))), 10000);
      ws.onopen = () => {
        clearTimeout(timer);
        done();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        done(new Error(i18n.t('transcribe_err_connect')));
      };
      ws.onclose = () => {
        clearTimeout(timer);
        done(new Error(i18n.t('transcribe_err_connect')));
      };
    });

    if (state.cancelled) return;

    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'flushed') {
        flushResolve?.();
      } else if (msg.type === 'error') {
        wsError = msg.message || 'Server error';
        setError(wsError);
      } else if (msg.type === 'subtitle' && msg.isFinal && msg.text) {
        state.transcript.push(msg);
        renderTranscriptLine(msg);
        updateButtons();
      }
    };

    ws.onclose = () => {
      flushResolve?.();
    };

    ws.send(JSON.stringify({
      type: 'config',
      language: els.languageSelect.value,
      mode: els.modeSelect.value,
      qualityMode: els.qualitySelect.value,
      scriptFilter: els.scriptFilterToggle.checked,
      diarization: !els.diarizationToggle.disabled && els.diarizationToggle.checked,
      studioMode: true,
      studioChunkSec: 15
    }));
    ws.send(JSON.stringify({ type: 'seek', currentTime: 0 }));
    ws.send(JSON.stringify({ type: 'mediaSync', currentTime: 0, paused: false, playbackRate: 1 }));

    setStatus(i18n.t('transcribe_status_running'));

    let cursorSec = 0;
    while (cursorSec < totalSec - 0.05 && !state.cancelled && ws.readyState === WebSocket.OPEN) {
      const nextEnd = Math.min(totalSec, cursorSec + SLICE_SEC);
      let slice = null;
      try {
        slice = await decoder.decodeSlice(cursorSec, nextEnd);
      } catch {
        cursorSec = nextEnd;
        continue;
      }
      if (state.cancelled || ws.readyState !== WebSocket.OPEN) break;

      cursorSec = slice.startSec + slice.durationSec;
      if (slice.pcm.byteLength >= 640) {
        const bytes = slice.pcm;
        for (let off = 0; off < bytes.byteLength; off += PCM_FRAME_BYTES) {
          if (state.cancelled || ws.readyState !== WebSocket.OPEN) break;
          while (ws.bufferedAmount > 131072 && ws.readyState === WebSocket.OPEN && !state.cancelled) {
            await new Promise((r) => setTimeout(r, 15));
          }
          ws.send(bytes.subarray(off, Math.min(off + PCM_FRAME_BYTES, bytes.byteLength)));
        }
      }

      const frac = Math.min(0.98, cursorSec / totalSec);
      const elapsedSec = Math.max(0.1, (performance.now() - startedAt) / 1000);
      const speed = cursorSec / elapsedSec;
      els.progress.value = frac;
      els.progressPct.textContent = `${Math.round(frac * 100)}%`;
      els.progressDetail.textContent = `${formatClock(cursorSec)} / ${formatClock(totalSec)} · ${speed.toFixed(1)}×`;
      // Yield to paint progress smoothly.
      await new Promise((r) => setTimeout(r, 0));
    }

    if (!state.cancelled && ws.readyState === WebSocket.OPEN) {
      setStatus(i18n.t('transcribe_status_finalizing'));
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 60000);
        flushResolve = () => {
          clearTimeout(timer);
          flushResolve = null;
          resolve();
        };
        ws.send(JSON.stringify({ type: 'flush' }));
      });
    }

    if (!state.cancelled) {
      const elapsedSec = Math.max(0.1, (performance.now() - startedAt) / 1000);
      const speed = totalSec / elapsedSec;
      els.progress.value = 1;
      els.progressPct.textContent = '100%';
      els.progressDetail.textContent = `${formatClock(totalSec)} · ${speed.toFixed(1)}×`;
      setStatus(i18n.tn('transcribe_status_done', state.transcript.length));
    } else {
      setStatus(i18n.t('transcribe_status_cancelled'));
    }
  } catch (err) {
    setError(err?.message || String(err));
    setStatus('');
  } finally {
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      } catch {}
    }
    state.ws = null;
    decoder?.close();
    state.running = false;
    updateButtons();
  }
}

function stopTranscription() {
  state.cancelled = true;
  if (state.ws) {
    try { state.ws.close(); } catch {}
  }
}

function downloadBlob(text, mime, filename) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function wireEvents() {
  els.dropzone.addEventListener('click', () => els.fileInput.click());
  els.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      els.fileInput.click();
    }
  });
  els.fileInput.addEventListener('change', () => {
    if (els.fileInput.files?.[0]) selectFile(els.fileInput.files[0]);
  });

  for (const ev of ['dragenter', 'dragover']) {
    els.dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      els.dropzone.classList.add('is-dragover');
    });
  }
  for (const ev of ['dragleave', 'drop']) {
    els.dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      els.dropzone.classList.remove('is-dragover');
    });
  }
  els.dropzone.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) selectFile(file);
  });

  els.clearFileBtn.addEventListener('click', clearFile);
  els.startBtn.addEventListener('click', startTranscription);
  els.stopBtn.addEventListener('click', stopTranscription);

  for (const el of [els.languageSelect, els.qualitySelect, els.modeSelect, els.diarizationToggle, els.scriptFilterToggle]) {
    el.addEventListener('change', savePrefs);
  }
  els.engineSelect.addEventListener('change', updateButtons);

  els.downloadSrtBtn.addEventListener('click', () => {
    const srt = buildSrt(state.transcript);
    if (!srt) return;
    downloadBlob(srt, 'text/plain;charset=utf-8', `${baseFilename(state.file?.name)}.srt`);
  });

  els.downloadMdBtn.addEventListener('click', () => {
    const title = baseFilename(state.file?.name);
    const md = buildTranscriptMarkdown(title, state.transcript, (n) => i18n.t('popup_md_speaker', n));
    if (!md) return;
    downloadBlob(md, 'text/markdown;charset=utf-8', buildTranscriptFilename(title));
  });

  els.downloadTxtBtn.addEventListener('click', () => {
    const txt = state.transcript.map((item) => item.text).join('\n');
    if (!txt) return;
    downloadBlob(txt, 'text/plain;charset=utf-8', `${baseFilename(state.file?.name)}.txt`);
  });

  els.copySrtBtn.addEventListener('click', async () => {
    const srt = buildSrt(state.transcript);
    if (!srt) return;
    try {
      await navigator.clipboard.writeText(srt);
      const prev = els.copySrtBtn.textContent;
      els.copySrtBtn.textContent = i18n.t('transcribe_copied');
      setTimeout(() => { els.copySrtBtn.textContent = prev; }, 1400);
    } catch {}
  });

  els.uiLangSelect.addEventListener('change', async () => {
    const next = els.uiLangSelect.value;
    if (isExtension) {
      const { settings = {} } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, uiLang: next } });
    } else {
      await i18n.setLang(next);
    }
  });

  i18n.onChange(() => {
    i18n.apply();
    document.title = `SubDat — ${i18n.t('transcribe_page_title')}`;
    els.uiLangSelect.value = i18n.lang();
    if (!state.transcript.length) resetOutput();
    checkServerHealth();
  });
}

async function init() {
  await i18n.ready;
  i18n.apply();
  document.title = `SubDat — ${i18n.t('transcribe_page_title')}`;
  els.uiLangSelect.value = i18n.lang();
  await loadPrefs();
  wireEvents();
  await checkServerHealth();
}

init();
