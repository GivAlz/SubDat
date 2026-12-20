/**
 * Offscreen document: captures tab audio via getUserMedia(tabCapture),
 * keeps playback routed to speakers so the tab is never muted, resamples to
 * 16 kHz mono Int16 PCM in an AudioWorklet, and streams binary frames to the
 * local Cohere ASR WebSocket server.
 *
 * Uses ONLY chrome.runtime messaging and Web APIs (offscreen document constraint).
 * Without the native server, a BrowserEngine (in-browser model) stands in for the WebSocket.
 */

import { BrowserEngine, deleteModel, downloadModel } from './browser-engine.js';

let activeStream = null;
let audioContext = null;
let sourceNode = null;
let passthroughGainNode = null;
let currentPassthroughGain = 1.0;
let silentSinkNode = null;
let workletNode = null;
let ws = null;
let reconnectTimer = null;
let connectAttempt = 0;
let currentTabId = null;
let currentConfig = null;
let intentionalStop = false;
let lastLevelSentAt = 0;
let flushResolver = null;
let lastMediaSync = null;
let asrMuted = false;
let currentCaptureSpeed = 1.0;
let mseMode = false;
let mseQueue = [];
let mseProcessing = false;
let mseGeneration = 0;
// Contiguous MSE segments stream into one server window and are flushed together:
// a seek + flush per segment cut every word that straddled a segment boundary.
let mseRun = []; // items streamed since the last flush
let mseRunEndSec = null; // media time where the streamed run ends
let mseIdleTimer = null;
let mseTailOnly = false; // the run's head is committed, only its last <= 3 s are open
let msePlayhead = null; // { sec, paused, rate, at }: the video position (OFFSCREEN_MEDIA_SYNC)
let plainFileAbort = null;
let plainFileEof = false;
const PLAIN_FILE_CHUNK_SEC = 15;
const MSE_CONTIGUOUS_SEC = 0.3;
// Longest studio chunk (28 s) + the server's 3 s margin + time to transcribe it.
const MSE_IDLE_FLUSH_LEAD_SEC = 34;
// The open tail a keepTail flush leaves (<= 3 s) + time to transcribe it.
const MSE_TAIL_FLUSH_LEAD_SEC = 6;
const pendingAsrEvents = new Set();

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function waitForFlushed(timeoutMs = 8000, message = { type: 'flush' }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      flushResolver = null;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    flushResolver = finish;
    try {
      ws.send(JSON.stringify(message));
    } catch {
      finish();
    }
  });
}

function resetMseRun() {
  mseRun = [];
  mseRunEndSec = null;
  mseTailOnly = false;
  clearTimeout(mseIdleTimer);
  mseIdleTimer = null;
}

// Commits the streamed run on the server, then marks its segments covered.
async function flushMseRun() {
  const items = mseRun;
  resetMseRun();
  if (items.length === 0 || !ws || ws.readyState !== WebSocket.OPEN) return;

  const flushStart = performance.now();
  await waitForFlushed(30000);
  console.debug('[subdat] mse flush took', Math.round(performance.now() - flushStart), 'ms for', items.length, 'segments');
  await markMseDone(items);
}

// Commits the run but its last words (<= 3 s), which stay in the server window: a contiguous
// next top-up continues them instead of starting mid-word (a full flush there lost or doubled
// the word cut at the end of every burst). An old server commits it all, as a plain flush.
async function commitMseRunHead() {
  mseTailOnly = true;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  await waitForFlushed(30000, { type: 'flush', keepTail: true });
  const openFrom = mseRunEndSec - 3;
  const done = mseRun.filter((item) => item.startSec + item.durationSec <= openFrom);
  mseRun = mseRun.slice(done.length);
  await markMseDone(done);
}

async function markMseDone(items) {
  if (pendingAsrEvents.size > 0) {
    await Promise.allSettled([...pendingAsrEvents]);
  }
  for (const item of items) {
    if (intentionalStop || item.gen !== mseGeneration || currentTabId == null) break;
    await notifyServiceWorker({
      type: 'OFFSCREEN_MSE_SEGMENT_DONE',
      tabId: currentTabId,
      startSec: item.startSec,
      durationSec: item.durationSec
    });
  }
}

// Seconds of streamed audio ahead of the (extrapolated) video position; 0 if unknown.
function mseLeadSec() {
  if (!msePlayhead || mseRunEndSec === null) return 0;
  const elapsed = msePlayhead.paused ? 0 : ((performance.now() - msePlayhead.at) / 1000) * msePlayhead.rate;
  return mseRunEndSec - (msePlayhead.sec + elapsed);
}

// ponytail: a player that stops appending (paused with a full buffer, end of stream, a
// delayed live stream between top-ups) goes quiet for longer than one segment. Far ahead of
// playback (a player buffering a minute ahead) the gap is usually just the next top-up: keep
// the window open. Once playback nears it, commit all but the last words, which the next
// top-up continues; commit those too only when playback is about to reach them.
function armMseIdleFlush(lastDurationSec, delayMs = (lastDurationSec + 2) * 1000) {
  clearTimeout(mseIdleTimer);
  mseIdleTimer = setTimeout(async () => {
    mseIdleTimer = null;
    if (mseProcessing) return; // the running loop re-arms when it finishes
    const lead = mseLeadSec();
    if (lead > MSE_IDLE_FLUSH_LEAD_SEC || (mseTailOnly && lead > MSE_TAIL_FLUSH_LEAD_SEC)) {
      armMseIdleFlush(lastDurationSec, 1000);
      return;
    }
    mseProcessing = true;
    try {
      await (lead > MSE_TAIL_FLUSH_LEAD_SEC ? commitMseRunHead() : flushMseRun());
    } finally {
      mseProcessing = false;
      processMseQueue();
    }
  }, delayMs);
}

async function processMseQueue() {
  if (mseProcessing || intentionalStop || !mseMode) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;

  clearTimeout(mseIdleTimer);
  mseIdleTimer = null;
  mseProcessing = true;
  try {
    while (!intentionalStop && mseMode && ws && ws.readyState === WebSocket.OPEN && mseQueue.length > 0) {
      const item = mseQueue.shift();
      if (!item || item.gen !== mseGeneration) continue;
      if (!item.pcmBytes || item.pcmBytes.byteLength < 640) continue;

      const contiguous = mseRunEndSec !== null && Math.abs(item.startSec - mseRunEndSec) <= MSE_CONTIGUOUS_SEC;
      if (!contiguous) {
        await flushMseRun();
        if (intentionalStop || item.gen !== mseGeneration || !ws || ws.readyState !== WebSocket.OPEN) {
          break;
        }
      }
      // Contiguous: mediaSync only re-anchors the server timeline if decoded segment
      // lengths have drifted more than 0.6 s from the player's timestamps.
      ws.send(JSON.stringify(contiguous
        ? { type: 'mediaSync', currentTime: item.startSec, paused: false, playbackRate: 1 }
        : { type: 'seek', currentTime: item.startSec }));

      const bytes = item.pcmBytes;
      const chunkSize = 3200; // 100 ms @ 16 kHz Int16
      for (let off = 0; off < bytes.byteLength; off += chunkSize) {
        if (intentionalStop || item.gen !== mseGeneration || !ws || ws.readyState !== WebSocket.OPEN) {
          break;
        }
        while (ws.bufferedAmount > 131072 && ws.readyState === WebSocket.OPEN && !intentionalStop) {
          await new Promise((r) => setTimeout(r, 15));
        }
        const slice = bytes.subarray(off, Math.min(off + chunkSize, bytes.byteLength));
        ws.send(slice);
      }

      if (intentionalStop || item.gen !== mseGeneration || !ws || ws.readyState !== WebSocket.OPEN) {
        break;
      }

      item.pcmBytes = null; // streamed; the run only tracks the covered range
      mseRun.push(item);
      mseRunEndSec = item.startSec + item.durationSec;
      mseTailOnly = false;
    }
  } finally {
    mseProcessing = false;
    if (!intentionalStop && mseMode && ws && ws.readyState === WebSocket.OPEN && mseQueue.length > 0) {
      processMseQueue();
    } else if (!intentionalStop && mseMode && ws && ws.readyState === WebSocket.OPEN && mseRun.length > 0 && plainFileEof) {
      mseProcessing = true;
      try {
        await flushMseRun();
      } finally {
        mseProcessing = false;
        if (!intentionalStop && mseMode && ws && ws.readyState === WebSocket.OPEN && mseQueue.length > 0) {
          processMseQueue();
        }
      }
    } else if (!intentionalStop && mseMode && mseRun.length > 0) {
      // Still quiet after a head commit: watch for playback nearing the tail every second.
      armMseIdleFlush(mseRun[mseRun.length - 1].durationSec, mseTailOnly ? 1000 : undefined);
    }
  }
}

function clampCaptureSpeed(speed) {
  const parsed = Number(speed);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1.0;
  return Math.max(0.5, Math.min(4.0, parsed));
}

function toWebSocketUrl(httpOrWsUrl) {
  const trimmed = (httpOrWsUrl || 'http://127.0.0.1:8765').trim().replace(/\/+$/, '');
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    return trimmed.endsWith('/ws') ? trimmed : `${trimmed}/ws`;
  }
  const wsBase = trimmed.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://');
  return wsBase.endsWith('/ws') ? wsBase : `${wsBase}/ws`;
}

function toHealthUrl(httpOrWsUrl) {
  return toWebSocketUrl(httpOrWsUrl).replace(/^ws/i, 'http').replace(/\/ws$/, '/health');
}

// Errors for the user travel as { key, subs } (_locales messages): this document has no chrome.i18n,
// the service worker words them (localize).
const NO_ENGINE_ERROR = { key: 'err_no_engine' };

// settings.engine: 'native' | 'browser' | 'auto' (native if /health answers, else the
// downloaded browser model). null: auto found neither.
async function pickEngine() {
  const choice = currentConfig.engine || 'auto';
  if (choice === 'native' || choice === 'browser') return choice;
  const healthy = await fetch(toHealthUrl(currentConfig.serverUrl), { signal: AbortSignal.timeout(800) })
    .then((r) => (r.ok ? r.json().then((d) => typeof d?.backend === 'string' && d.backend.startsWith('cohere'), () => false) : false), () => false);
  if (healthy) return 'native';
  return currentConfig.browserModelState === 'ready' ? 'browser' : null;
}

async function notifyServiceWorker(message) {
  try {
    await chrome.runtime.sendMessage(message);
  } catch {
    // Ignore when SW is waking up or closed
  }
}

async function dispatchAsrEvent(tabId, payload) {
  const task = notifyServiceWorker({
    type: 'OFFSCREEN_ASR_EVENT',
    tabId,
    payload
  });
  pendingAsrEvents.add(task);
  try {
    await task;
  } finally {
    pendingAsrEvents.delete(task);
  }
}

function sendConfigToServer() {
  if (!ws || ws.readyState !== WebSocket.OPEN || !currentConfig) return;
  ws.send(JSON.stringify({
    type: 'config',
    language: currentConfig.language || 'auto',
    mode: currentConfig.mode || 'clean',
    qualityMode: currentConfig.qualityMode || 'nano',
    stepMs: Number(currentConfig.stepMs) || 250,
    longStepMs: Number(currentConfig.longStepMs) || 1200,
    tailWindowSec: Number(currentConfig.tailWindowSec) || 3.5,
    silenceCommitMs: Number(currentConfig.silenceCommitMs) || 650,
    maxWindowSec: Number(currentConfig.maxWindowSec) || 22,
    silenceThreshold: Number(currentConfig.silenceThreshold) || 0.008,
    scriptFilter: currentConfig.scriptFilter !== false,
    studioMode: Boolean(currentConfig.studioMode),
    studioChunkSec: Number(currentConfig.studioChunkSec) || 10,
    drm: Boolean(currentConfig.drm)
  }));
}

async function connectWebSocket() {
  if (intentionalStop || !currentConfig) return;
  const attempt = ++connectAttempt;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch {
      // Ignore close errors
    }
    ws = null;
  }

  const wsUrl = toWebSocketUrl(currentConfig.serverUrl);
  notifyServiceWorker({
    type: 'OFFSCREEN_WS_STATE',
    tabId: currentTabId,
    state: 'connecting',
    wsUrl
  });

  const picked = await pickEngine();
  if (attempt !== connectAttempt || intentionalStop || !currentConfig) return;
  const engine = picked || 'native';
  console.info(`[subdat] transcription engine: ${engine} (setting: ${currentConfig.engine || 'auto'})`);

  try {
    const connectUrl = currentConfig.serverToken
      ? `${wsUrl}${wsUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(currentConfig.serverToken)}`
      : wsUrl;
    ws = engine === 'browser' ? new BrowserEngine() : new WebSocket(connectUrl);
  } catch (err) {
    notifyServiceWorker({
      type: 'OFFSCREEN_WS_STATE',
      tabId: currentTabId,
      state: 'error',
      error: { key: 'err_invalid_server_url', subs: [err.message] }
    });
    return;
  }

  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    sendConfigToServer();
    if (lastMediaSync) {
      let currentTime = lastMediaSync.currentTime;
      if (!lastMediaSync.paused) {
        const elapsedSec = Math.max(0, (performance.now() - lastMediaSync.receivedAt) / 1000);
        currentTime += elapsedSec * lastMediaSync.playbackRate;
      }
      ws.send(JSON.stringify({
        type: 'mediaSync',
        currentTime,
        paused: lastMediaSync.paused,
        playbackRate: lastMediaSync.playbackRate
      }));
    }
    if (asrMuted) {
      ws.send(JSON.stringify({
        type: 'muteAsr',
        muted: true
      }));
    }
    notifyServiceWorker({
      type: 'OFFSCREEN_WS_STATE',
      tabId: currentTabId,
      state: 'connected',
      wsUrl,
      engine
    });
    resetMseRun(); // a new server session: the old run's window is gone
    if (mseMode && mseQueue.length > 0) {
      processMseQueue();
    }
  };

  ws.onmessage = (event) => {
    if (typeof event.data !== 'string') return;
    try {
      const payload = JSON.parse(event.data);
      if (payload && payload.type === 'flushed') {
        if (flushResolver) {
          flushResolver();
        }
        return;
      }
      dispatchAsrEvent(currentTabId, payload);
    } catch {
      // Ignore malformed JSON frames
    }
  };

  ws.onerror = () => {
    notifyServiceWorker({
      type: 'OFFSCREEN_WS_STATE',
      tabId: currentTabId,
      state: 'error',
      error: ws?.lastError ||
        (picked ? { key: 'err_server_unreachable', subs: [wsUrl] } : NO_ENGINE_ERROR)
    });
  };

  ws.onclose = () => {
    if (flushResolver) {
      flushResolver();
    }
    // A browser model that failed to load fails again: keep its error instead of retrying.
    if (intentionalStop || ws?.lastError) return;
    notifyServiceWorker({
      type: 'OFFSCREEN_WS_STATE',
      tabId: currentTabId,
      state: 'reconnecting'
    });
    reconnectTimer = setTimeout(() => {
      connectWebSocket();
    }, 1500);
  };
}

async function stopCaptureInternal(notifyEnded = false) {
  intentionalStop = true;
  const endedTabId = currentTabId;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (ws) {
    if (ws.readyState === WebSocket.OPEN) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          flushResolver = null;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 400);
        flushResolver = finish;
        try {
          ws.send(JSON.stringify({ type: 'flush' }));
        } catch {
          finish();
        }
      });
      if (pendingAsrEvents.size > 0) {
        await Promise.allSettled([...pendingAsrEvents]);
      }
    }
    flushResolver = null;
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch {
      // Ignore close errors
    }
    ws = null;
  }

  if (workletNode) {
    try {
      workletNode.port.onmessage = null;
      workletNode.disconnect();
    } catch {
      // Ignore
    }
    workletNode = null;
  }

  if (passthroughGainNode) {
    try {
      passthroughGainNode.disconnect();
    } catch {
      // Ignore
    }
    passthroughGainNode = null;
  }
  currentPassthroughGain = 1.0;

  if (silentSinkNode) {
    try {
      silentSinkNode.disconnect();
    } catch {
      // Ignore
    }
    silentSinkNode = null;
  }

  if (sourceNode) {
    try {
      sourceNode.disconnect();
    } catch {
      // Ignore
    }
    sourceNode = null;
  }

  if (audioContext) {
    try {
      await audioContext.close();
    } catch {
      // Ignore
    }
    audioContext = null;
  }

  if (activeStream) {
    for (const track of activeStream.getTracks()) {
      track.onended = null;
      track.stop();
    }
    activeStream = null;
  }

  currentTabId = null;
  lastMediaSync = null;
  msePlayhead = null;
  asrMuted = false;
  currentCaptureSpeed = 1.0;
  mseMode = false;
  mseQueue = [];
  mseGeneration += 1;
  plainFileAbort?.abort();
  plainFileAbort = null;
  plainFileEof = false;
  resetMseRun();

  if (notifyEnded && endedTabId != null) {
    await notifyServiceWorker({
      type: 'OFFSCREEN_CAPTURE_ENDED',
      tabId: endedTabId
    });
  }
}

function clampGain(raw) {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 1.0;
  return Math.max(0, Math.min(1, parsed));
}

function setPassthroughGain(rawGain, immediate = false) {
  currentPassthroughGain = clampGain(rawGain);
  if (!passthroughGainNode || !audioContext) return;
  const now = audioContext.currentTime;
  passthroughGainNode.gain.cancelScheduledValues(now);
  if (immediate) {
    passthroughGainNode.gain.setValueAtTime(currentPassthroughGain, now);
  } else {
    passthroughGainNode.gain.setValueAtTime(passthroughGainNode.gain.value, now);
    passthroughGainNode.gain.linearRampToValueAtTime(currentPassthroughGain, now + 0.015);
  }
}

async function startCapture({
  streamId,
  tabId,
  config,
  passthroughAudio = true,
  passthroughGain = 1.0,
  captureSpeed = 1.0
}) {
  await stopCaptureInternal(false);

  intentionalStop = false;
  currentTabId = tabId;
  currentConfig = { ...config };
  currentCaptureSpeed = clampCaptureSpeed(captureSpeed);
  const shouldPassthrough =
    passthroughAudio !== undefined
      ? Boolean(passthroughAudio)
      : config?.passthroughAudio !== false;

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId
      }
    },
    video: false
  });

  activeStream = stream;

  const [audioTrack] = stream.getAudioTracks();
  if (audioTrack) {
    audioTrack.onended = () => {
      stopCaptureInternal(true);
    };
  }

  audioContext = new AudioContext();
  if (audioContext.state === 'suspended') {
    await audioContext.resume();
  }

  sourceNode = audioContext.createMediaStreamSource(stream);
  if (shouldPassthrough) {
    // Keep tab audio audible to the user — tabCapture mutes the tab unless routed back!
    // Routing through a GainNode lets the tab play at a constant capture level (1.0)
    // for stable ASR/VAD while honoring the user's volume/mute on speaker output.
    passthroughGainNode = audioContext.createGain();
    currentPassthroughGain = clampGain(passthroughGain);
    passthroughGainNode.gain.value = currentPassthroughGain;
    sourceNode.connect(passthroughGainNode);
    passthroughGainNode.connect(audioContext.destination);
  } else {
    // Lookahead lead tab: mute to speakers while keeping the Web Audio graph actively pulled.
    silentSinkNode = audioContext.createGain();
    silentSinkNode.gain.value = 0;
    sourceNode.connect(silentSinkNode);
    silentSinkNode.connect(audioContext.destination);
  }

  await audioContext.audioWorklet.addModule(chrome.runtime.getURL('offscreen/pcm-worklet.js'));
  workletNode = new AudioWorkletNode(audioContext, 'pcm-downsampler-processor', {
    channelCount: 2,
    numberOfInputs: 1,
    numberOfOutputs: 0
  });

  workletNode.port.postMessage({ type: 'SET_SPEED', speed: currentCaptureSpeed });

  workletNode.port.onmessage = (event) => {
    if (intentionalStop) return;
    const { pcm, rms } = event.data;
    if (ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 131072) {
      ws.send(pcm);
    }

    const now = performance.now();
    if (now - lastLevelSentAt >= 200) {
      lastLevelSentAt = now;
      notifyServiceWorker({
        type: 'OFFSCREEN_AUDIO_LEVEL',
        tabId: currentTabId,
        rms
      });
    }
  };

  sourceNode.connect(workletNode);
  connectWebSocket();
}

function downsampleAudioBufferSliceToPcm16(audioBuffer, startSample, endSample, targetRate = 16000) {
  const srcRate = audioBuffer.sampleRate;
  const numChannels = audioBuffer.numberOfChannels;
  const srcLen = Math.max(0, endSample - startSample);
  if (!srcLen || !numChannels || !Number.isFinite(srcRate) || srcRate <= 0) {
    return new Uint8Array(0);
  }

  const mono = new Float32Array(srcLen);
  const invCh = 1 / numChannels;
  for (let ch = 0; ch < numChannels; ch += 1) {
    const data = audioBuffer.getChannelData(ch);
    for (let i = 0; i < srcLen; i += 1) {
      mono[i] += data[startSample + i] * invCh;
    }
  }

  const ratio = srcRate / targetRate;
  const outLen = Math.max(1, Math.floor(srcLen / ratio));
  const pcm16 = new Int16Array(outLen);

  if (ratio >= 1) {
    for (let i = 0; i < outLen; i += 1) {
      const s0 = Math.floor(i * ratio);
      const s1 = Math.min(srcLen, Math.max(s0 + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = s0; j < s1; j += 1) sum += mono[j];
      const v = Math.max(-1, Math.min(1, sum / (s1 - s0)));
      pcm16[i] = v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
    }
  } else {
    for (let i = 0; i < outLen; i += 1) {
      const pos = i * ratio;
      const idx = Math.min(srcLen - 1, Math.floor(pos));
      const nextIdx = Math.min(srcLen - 1, idx + 1);
      const frac = pos - idx;
      const v = Math.max(-1, Math.min(1, mono[idx] + (mono[nextIdx] - mono[idx]) * frac));
      pcm16[i] = v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff);
    }
  }

  return new Uint8Array(pcm16.buffer);
}

// MP3 -> whole-frame groups of ~chunkSec with exact start times (frame headers give each frame's
// length and duration), so each group decodes alone. Null if the file is not MPEG Layer III.
function splitMp3(buf, chunkSec) {
  const u8 = new Uint8Array(buf);
  const BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  let pos = 0;
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
    pos = 10 + (((u8[6] & 0x7f) << 21) | ((u8[7] & 0x7f) << 14) | ((u8[8] & 0x7f) << 7) | (u8[9] & 0x7f));
  }
  const pieces = [];
  let groupStart = -1;
  let groupBeginSec = 0;
  let t = 0;
  let frames = 0;
  while (pos + 4 <= u8.length) {
    const ver = (u8[pos + 1] >> 3) & 3;
    const bri = u8[pos + 2] >> 4;
    const sri = (u8[pos + 2] >> 2) & 3;
    if (u8[pos] !== 0xff || (u8[pos + 1] & 0xe0) !== 0xe0 || ver === 1 || ((u8[pos + 1] >> 1) & 3) !== 1 || bri === 0 || bri === 15 || sri === 3) {
      pos += 1; // not a Layer III frame header: resync (skips tags, junk)
      continue;
    }
    const rate = SR[ver][sri];
    const kbps = (ver === 3 ? BR1 : BR2)[bri];
    const samples = ver === 3 ? 1152 : 576;
    const size = Math.floor(((ver === 3 ? 144 : 72) * kbps * 1000) / rate) + ((u8[pos + 2] >> 1) & 1);
    if (pos + size > u8.length) break;
    if (groupStart < 0) {
      groupStart = pos;
      groupBeginSec = t;
    }
    t += samples / rate;
    pos += size;
    frames += 1;
    if (t - groupBeginSec >= chunkSec) {
      pieces.push({ startSec: groupBeginSec, durationSec: t - groupBeginSec, bytes: u8.subarray(groupStart, pos) });
      groupStart = -1;
    }
  }
  if (groupStart >= 0) pieces.push({ startSec: groupBeginSec, durationSec: t - groupBeginSec, bytes: u8.subarray(groupStart, pos) });
  return frames > 10 ? pieces : null;
}

function isPlainRangeCovered(startSec, durationSec, coveredRanges) {
  if (!Array.isArray(coveredRanges) || coveredRanges.length === 0 || durationSec <= 1.0) return false;
  const a = startSec + 0.4;
  const b = startSec + durationSec - 0.4;
  return coveredRanges.some((r) => Array.isArray(r) && r.length >= 2 && a >= r[0] && b <= r[1]);
}

async function preloadPlainFile(url, gen, coveredRanges = []) {
  const abort = new AbortController();
  plainFileAbort = abort;
  plainFileEof = false;
  try {
    const resp = await fetch(url, { signal: abort.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const buf = await resp.arrayBuffer();
    if (abort.signal.aborted || gen !== mseGeneration || intentionalStop) return;

    // Each piece decodes on demand, so memory stays at one chunk (a 1 h podcast fully decoded is >1 GB).
    let pieces = splitMp3(buf, PLAIN_FILE_CHUNK_SEC);
    if (pieces) {
      const ctx = new AudioContext({ sampleRate: 16000 });
      abort.signal.addEventListener('abort', () => ctx.close().catch(() => {}), { once: true });
      pieces = pieces.map((p) => ({
        ...p,
        pcm: async () => {
          const ab = await ctx.decodeAudioData(p.bytes.slice().buffer);
          return downsampleAudioBufferSliceToPcm16(ab, 0, ab.length, 16000);
        }
      }));
    } else {
      // ponytail: non-MP3 (m4a, wav, ogg) is still decoded whole; split per container if long ones matter.
      const decodeCtx = new AudioContext({ sampleRate: 16000 });
      let audioBuffer;
      try {
        audioBuffer = await decodeCtx.decodeAudioData(buf);
      } finally {
        decodeCtx.close().catch(() => {});
      }
      pieces = [];
      for (let startSec = 0; startSec < audioBuffer.duration; startSec += PLAIN_FILE_CHUNK_SEC) {
        const endSec = Math.min(audioBuffer.duration, startSec + PLAIN_FILE_CHUNK_SEC);
        pieces.push({
          startSec,
          durationSec: endSec - startSec,
          pcm: async () =>
            downsampleAudioBufferSliceToPcm16(
              audioBuffer,
              Math.floor(startSec * audioBuffer.sampleRate),
              Math.min(audioBuffer.length, Math.ceil(endSec * audioBuffer.sampleRate)),
              16000
            )
        });
      }
    }
    if (abort.signal.aborted || gen !== mseGeneration || intentionalStop) return;

    const last = pieces[pieces.length - 1];
    const totalDuration = last ? last.startSec + last.durationSec : 0;
    if (totalDuration > 0) {
      notifyServiceWorker({ type: 'OFFSCREEN_MEDIA_DURATION', tabId: currentTabId, duration: totalDuration });
    }

    for (const piece of pieces) {
      if (abort.signal.aborted || gen !== mseGeneration || intentionalStop) return;
      const { startSec, durationSec } = piece;
      if (durationSec < 0.05) break;
      if (isPlainRangeCovered(startSec, durationSec, coveredRanges)) continue;

      while (mseQueue.length >= 8 && !abort.signal.aborted && gen === mseGeneration && !intentionalStop) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (abort.signal.aborted || gen !== mseGeneration || intentionalStop) return;

      let pcmBytes;
      try {
        pcmBytes = await piece.pcm();
      } catch {
        continue; // one undecodable chunk (e.g. a corrupt frame) must not stop the episode
      }
      if (pcmBytes.byteLength < 640) continue;

      mseQueue.push({ startSec, durationSec, pcmBytes, gen });
      processMseQueue();
    }

    if (!abort.signal.aborted && gen === mseGeneration && !intentionalStop) {
      plainFileEof = true;
      if (!mseProcessing && ws && ws.readyState === WebSocket.OPEN) {
        if (mseQueue.length > 0) {
          processMseQueue();
        } else if (mseRun.length > 0) {
          mseProcessing = true;
          try {
            await flushMseRun();
          } finally {
            mseProcessing = false;
          }
        }
      }
    }
  } catch (err) {
    if (abort.signal.aborted || gen !== mseGeneration || intentionalStop) return;
    notifyServiceWorker({
      type: 'OFFSCREEN_WS_STATE',
      tabId: currentTabId,
      state: 'error',
      error: { key: 'err_plain_file_fetch', subs: [err?.message || String(err)] }
    });
  } finally {
    if (plainFileAbort === abort) plainFileAbort = null;
  }
}

async function startMseSession({ tabId, config, plainFileUrl = '', coveredRanges = [] }) {
  await stopCaptureInternal(false);

  intentionalStop = false;
  mseMode = true;
  mseQueue = [];
  mseGeneration += 1;
  plainFileEof = false;
  resetMseRun();
  currentTabId = tabId;
  currentConfig = { ...config, studioMode: true };
  connectWebSocket();
  if (typeof plainFileUrl === 'string' && /^https?:/i.test(plainFileUrl)) {
    preloadPlainFile(plainFileUrl, mseGeneration, coveredRanges);
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return;

  (async () => {
    try {
      if (message.type === 'OFFSCREEN_START') {
        await startCapture(message);
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_START_MSE') {
        await startMseSession(message);
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_MSE_SEGMENT') {
        if (!mseMode || intentionalStop) {
          sendResponse({ ok: false, error: 'MSE pre-load session is not active.' });
        } else {
          const startSec = Number(message.startSec);
          const durationSec = Number(message.durationSec);
          const pcmBytes =
            typeof message.pcmBase64 === 'string' && message.pcmBase64.length > 0
              ? base64ToUint8Array(message.pcmBase64)
              : null;
          if (pcmBytes && Number.isFinite(startSec)) {
            if (mseQueue.length >= 64) { // a replayed ring (mse-hook MAX_RING_SEGMENTS) while connecting
              const dropped = mseQueue.shift();
              console.debug('[subdat] mse queue full: dropped segment at', dropped?.startSec);
            }
            mseQueue.push({
              startSec: Math.max(0, startSec),
              durationSec: Number.isFinite(durationSec) && durationSec > 0
                ? durationSec
                : pcmBytes.byteLength / 32000,
              pcmBytes,
              gen: mseGeneration
            });
            processMseQueue();
          }
          sendResponse({ ok: true });
        }
      } else if (message.type === 'OFFSCREEN_MODEL_DOWNLOAD') {
        const downloadId = message.downloadId;
        downloadModel((browserModel) =>
          notifyServiceWorker({ type: 'BROWSER_MODEL_PROGRESS', downloadId, browserModel })
        );
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_MODEL_DELETE') {
        await deleteModel();
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_STOP') {
        await stopCaptureInternal(false);
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_UPDATE_CONFIG') {
        const prevUrl = currentConfig?.serverUrl;
        const prevEngine = currentConfig?.engine;
        currentConfig = { ...currentConfig, ...message.config };
        if ((prevUrl && prevUrl !== currentConfig.serverUrl) || (prevEngine && prevEngine !== currentConfig.engine)) {
          connectWebSocket();
        } else {
          sendConfigToServer();
        }
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_RESET') {
        if (mseMode) console.debug('[subdat] mse reset: dropped', mseQueue.length, 'queued segments');
        mseQueue = [];
        mseGeneration += 1;
        plainFileAbort?.abort();
        plainFileAbort = null;
        plainFileEof = false;
        resetMseRun();
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'reset',
            ...(message.keepSpeakers ? { keepSpeakers: true } : {})
          }));
        }
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_MEDIA_SYNC' && mseMode) {
        // Buffer mode: the streamed audio runs ahead of the video, so this is only the
        // playback position the server measures its lead against, never a timeline anchor.
        const playheadSec = Number(message.currentTime);
        if (Number.isFinite(playheadSec)) {
          const rate = Number(message.playbackRate);
          msePlayhead = { sec: playheadSec, paused: Boolean(message.paused), rate: rate > 0 ? rate : 1, at: performance.now() };
        }
        if (Number.isFinite(playheadSec) && ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'mediaSync', playheadSec }));
        }
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_MEDIA_SYNC') {
        const rawTime = Number(message.currentTime);
        const rawRate = Number(message.playbackRate);
        const currentTime = Number.isFinite(rawTime) ? rawTime : 0;
        const paused = Boolean(message.paused);
        const playbackRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;
        lastMediaSync = {
          currentTime,
          paused,
          playbackRate,
          receivedAt: performance.now()
        };
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'mediaSync',
            currentTime,
            paused,
            playbackRate
          }));
        }
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_SEEK') {
        const rawTime = Number(message.currentTime);
        const currentTime = Number.isFinite(rawTime) ? rawTime : 0;
        lastMediaSync = {
          currentTime,
          paused: lastMediaSync ? lastMediaSync.paused : false,
          playbackRate: lastMediaSync ? lastMediaSync.playbackRate : 1,
          receivedAt: performance.now()
        };
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'seek',
            currentTime
          }));
        }
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_SET_SPEED') {
        currentCaptureSpeed = clampCaptureSpeed(message.speed);
        if (workletNode) {
          workletNode.port.postMessage({ type: 'SET_SPEED', speed: currentCaptureSpeed });
        }
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_SET_PASSTHROUGH_GAIN') {
        setPassthroughGain(message.gain, Boolean(message.immediate));
        sendResponse({ ok: true, gain: currentPassthroughGain });
      } else if (message.type === 'OFFSCREEN_GET_PASSTHROUGH_GAIN') {
        sendResponse({ ok: true, gain: currentPassthroughGain });
      } else if (message.type === 'OFFSCREEN_MUTE_ASR') {
        asrMuted = Boolean(message.muted);
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'muteAsr',
            muted: asrMuted
          }));
        }
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: `Unknown offscreen message: ${message.type}` });
      }
    } catch (err) {
      await stopCaptureInternal(false);
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
