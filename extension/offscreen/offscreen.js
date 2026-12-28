/**
 * Offscreen document: captures tab audio via getUserMedia(tabCapture),
 * keeps playback routed to speakers so the tab is never muted, resamples to
 * 16 kHz mono Int16 PCM in an AudioWorklet, and streams binary frames to the
 * local Cohere ASR WebSocket server.
 *
 * Uses ONLY chrome.runtime messaging and Web APIs (offscreen document constraint).
 * Without the native server, a BrowserEngine (in-browser model) stands in for the WebSocket.
 */

import { addRange, downsampleAudioBufferSliceToPcm16, indexAudio, mp4IndexOffset, nextSlice, nextStreamSlice, padSlice, RUN_GAP_SEC, RunEdges } from './plain-file.js';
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
let mseUnackedSec = 0; // plain file: audio streamed since the server last acked
let mseTailOnly = false; // the run's head is committed, only its last <= 3 s are open
let msePlayhead = null; // { sec, paused, rate, at }: the video position (OFFSCREEN_MEDIA_SYNC)
let plainFileAbort = null;
let plainFileEof = false;
let plainFileUrl = ''; // the file this session transcribes ('' = the player's MSE segments)
let mseEdges = new RunEdges();
// Plain file: how much audio may wait on the server before the next slice is chosen. The server queues
// whatever it gets, so what was already sent is what a seek has to wait for.
const PLAIN_MAX_UNACKED_SEC = 16;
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

// Resolves true only when the server acked the flush (it acks after transcribing everything sent so
// far); false on timeout, send failure or a closed socket. timeoutMs 0 = wait for the ack for as long
// as the socket lives: transcribing a slice can take minutes on a slow machine.
function waitForFlushed(timeoutMs = 8000, message = { type: 'flush' }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (acked) => {
      if (settled) return;
      settled = true;
      flushResolver = null;
      clearTimeout(timer);
      resolve(acked === true);
    };
    const timer = timeoutMs > 0 ? setTimeout(finish, timeoutMs) : null;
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
  mseUnackedSec = 0;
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
  const acked = await waitForFlushed(0);
  console.debug('[subdat] mse flush took', Math.round(performance.now() - flushStart), 'ms for', items.length, 'segments');
  if (acked) await markMseDone(items); // not acked: its text is not in yet, so it is not "covered"
}

// Commits the run but its last words (<= 3 s), which stay in the server window: a contiguous
// next top-up continues them instead of starting mid-word (a full flush there lost or doubled
// the word cut at the end of every burst). An old server commits it all, as a plain flush.
async function commitMseRunHead() {
  mseTailOnly = true;
  mseUnackedSec = 0;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (!(await waitForFlushed(0, { type: 'flush', keepTail: true }))) return;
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
      let item = mseQueue.shift();
      if (!item || item.gen !== mseGeneration) continue;
      if (!item.pcmBytes || item.pcmBytes.byteLength < 640) continue;
      // Next to a cut left by a jump: some audio from the other side too (plain files: padSlice).
      if (!plainFileUrl) item = mseEdges.widen(item);

      const contiguous = mseRunEndSec !== null && Math.abs(item.startSec - mseRunEndSec) <= RUN_GAP_SEC;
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
      mseUnackedSec += item.durationSec;
      if (plainFileUrl && mseUnackedSec >= PLAIN_MAX_UNACKED_SEC) await commitMseRunHead();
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
    // The longest live block. The browser model shows a block only once it is closed: keep it shorter.
    maxWindowSec: ws instanceof BrowserEngine ? 22 : 30,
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
          flushResolver(true);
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

  flushResolver?.(); // release processMseQueue if it waits for an ack, or the next session never sends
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
  mseEdges = new RunEdges();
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


// Where the viewer is now (media time), extrapolated from the last OFFSCREEN_MEDIA_SYNC.
function currentPlayheadSec() {
  if (!msePlayhead) return 0;
  const elapsed = msePlayhead.paused ? 0 : ((performance.now() - msePlayhead.at) / 1000) * msePlayhead.rate;
  return msePlayhead.sec + elapsed;
}

// Downloads url into one growing buffer: { buf, received, complete, error }, updated as bytes arrive.
// tailStart: buf is also filled from there to its end (see fetchTail).
async function downloadPlainFile(url, signal) {
  const resp = await fetch(url, { signal });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const file = { buf: new ArrayBuffer(Number(resp.headers.get('content-length')) || 1 << 20), received: 0, tailStart: Infinity, complete: false, error: null };
  (async () => {
    const reader = resp.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (file.received + value.length > file.buf.byteLength) { // no (or a compressed) content-length
        const bigger = new ArrayBuffer(Math.max(file.buf.byteLength * 2, file.received + value.length));
        new Uint8Array(bigger).set(new Uint8Array(file.buf));
        file.buf = bigger;
        file.tailStart = Infinity;
      }
      new Uint8Array(file.buf).set(value, file.received);
      file.received += value.length;
    }
    file.complete = true;
  })().catch((err) => { file.error = err; });
  return file;
}

// An MP4 with its index at the end cannot be cut until that arrives: fetch it ahead, as players do.
// Best effort: without Range support the file is transcribed once it is complete.
async function fetchTail(file, url, offset, signal) {
  const size = file.buf.byteLength;
  const resp = await fetch(url, { signal, headers: { Range: `bytes=${offset}-` } });
  if (resp.status !== 206 || !resp.headers.get('content-length') || offset + Number(resp.headers.get('content-length')) !== size) {
    await resp.body?.cancel();
    return;
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  if (!file.buf || file.buf.byteLength !== size || offset + bytes.length !== size) return;
  new Uint8Array(file.buf).set(bytes, offset);
  file.tailStart = offset;
}

async function preloadPlainFile(url, gen, coveredRanges = []) {
  const abort = new AbortController();
  plainFileAbort = abort;
  plainFileEof = false;
  let ctx = null;
  try {
    const stopped = () => abort.signal.aborted || gen !== mseGeneration || intentionalStop;
    const file = await downloadPlainFile(url, abort.signal);
    if (stopped()) return;

    const decode = (bytes) => {
      ctx ??= new AudioContext({ sampleRate: 16000 });
      return ctx.decodeAudioData(bytes);
    };
    // Exact slices, decoded one at a time (a 1 h episode decoded whole is >1 GB), from whatever has
    // been downloaded so far.
    let index = null;
    let indexedBytes = 0;
    let tailRequested = false;
    let decodeSlice = async (startSec, endSec) => {
      const piece = index.slice(file.buf, startSec, endSec);
      const ab = await decode(piece.bytes.slice().buffer);
      return { startSec: piece.startSec, durationSec: piece.durationSec, pcm: downsampleAudioBufferSliceToPcm16(ab, 0, ab.length, 16000) };
    };
    let totalDuration = null; // known once the download is complete
    const finishDownload = async () => {
      index = indexAudio(file.buf, file.received);
      if (index) {
        totalDuration = index.duration;
      } else {
        // ponytail: formats indexAudio cannot cut (WebM, FLAC, ALAC, raw AAC, fragmented MP4) wait for the
        // whole file and are decoded whole; add an index if long ones matter.
        const audioBuffer = await decode(file.buf.slice(0, file.received));
        file.buf = null;
        totalDuration = audioBuffer.duration;
        decodeSlice = async (startSec, endSec) => ({
          startSec,
          durationSec: endSec - startSec,
          pcm: downsampleAudioBufferSliceToPcm16(
            audioBuffer,
            Math.floor(startSec * audioBuffer.sampleRate),
            Math.min(audioBuffer.length, Math.ceil(endSec * audioBuffer.sampleRate)),
            16000
          )
        });
      }
      if (totalDuration > 0 && !stopped()) {
        notifyServiceWorker({ type: 'OFFSCREEN_MEDIA_DURATION', tabId: currentTabId, duration: totalDuration });
      }
    };
    // The next slice that can be decoded now; null = wait for the download, or (complete) all done.
    const pickSlice = async () => {
      if (file.error) throw file.error;
      if (file.complete && totalDuration === null) await finishDownload();
      const playheadSec = currentPlayheadSec();
      if (totalDuration !== null) return nextSlice({ playheadSec, durationSec: totalDuration, done });
      if (!tailRequested && !index) {
        const offset = mp4IndexOffset(file.buf, file.received);
        if (offset !== null && offset < file.buf.byteLength) {
          tailRequested = true;
          fetchTail(file, url, offset, abort.signal).catch(() => {}).finally(() => { indexedBytes = 0; });
        }
      }
      // Nothing usable in the first 4 MB: another format (or huge cover art), stop looking until complete.
      if (file.received > indexedBytes && (index || indexedBytes < 4 << 20)) {
        indexedBytes = file.received;
        index = indexAudio(file.buf, indexedBytes, file.tailStart);
      }
      return index && nextStreamSlice({ playheadSec, availableSec: index.duration, done });
    };

    // Cached ranges count as done (nothing to decode); the rest is taken from the playhead forward,
    // then the part before the playhead (a skipped intro), so the whole file ends up transcribed.
    let done = [];
    let runEndSec = null;
    for (const r of coveredRanges) if (Array.isArray(r) && r.length >= 2 && r[1] > r[0]) done = addRange(done, r[0], r[1]);
    for (;;) {
      if (stopped()) return;
      // Wait until the server has caught up (processMseQueue awaits its ack), so that the next slice is
      // chosen from where the playhead is by then: a seek waits for at most what is in flight.
      while ((mseQueue.length >= 1 || mseProcessing) && !stopped()) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (stopped()) return;
      const next = await pickSlice();
      if (stopped()) return;
      if (!next) {
        if (totalDuration !== null) break;
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }

      console.debug('[subdat] plain file: playhead', currentPlayheadSec().toFixed(1), 'next', next.startSec.toFixed(1), '-', next.endSec.toFixed(1), 'gen', gen, 'done', JSON.stringify(done));
      let slice = null;
      try {
        const padded = padSlice(next, { done, runEndSec });
        slice = await decodeSlice(padded.startSec, padded.endSec);
      } catch {
        // one undecodable slice (e.g. a corrupt frame) must not stop the episode: count it as done
      }
      const doneEnd = slice ? slice.startSec + slice.durationSec : next.endSec;
      done = addRange(done, slice ? slice.startSec : next.startSec, doneEnd);
      if (!slice || slice.pcm.byteLength < 640 || stopped()) continue;

      runEndSec = doneEnd;
      mseQueue.push({ startSec: slice.startSec, durationSec: slice.durationSec, pcmBytes: slice.pcm, gen });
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
    ctx?.close().catch(() => {});
    if (plainFileAbort === abort) plainFileAbort = null;
  }
}

async function startMseSession({ tabId, config, plainFileUrl: fileUrl = '', coveredRanges = [], startSec = 0 }) {
  await stopCaptureInternal(false);

  intentionalStop = false;
  mseMode = true;
  mseQueue = [];
  mseGeneration += 1;
  plainFileEof = false;
  // Until the first OFFSCREEN_MEDIA_SYNC: the position the user pressed the button at (paused: no drift).
  msePlayhead = Number.isFinite(startSec) && startSec > 0 ? { sec: startSec, paused: true, rate: 1, at: performance.now() } : null;
  resetMseRun();
  currentTabId = tabId;
  currentConfig = { ...config, studioMode: true };
  connectWebSocket();
  plainFileUrl = typeof fileUrl === 'string' && /^https?:/i.test(fileUrl) ? fileUrl : '';
  if (plainFileUrl) {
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
        if (!mseMode || intentionalStop || plainFileUrl) {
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
        mseEdges = new RunEdges();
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
        // Same file, transcript cleared or language changed: nothing replays a plain file, so start it
        // over. Without restartRanges the page moved on to other media: this file is no longer wanted.
        if (mseMode && !intentionalStop && plainFileUrl) {
          if (Array.isArray(message.restartRanges)) preloadPlainFile(plainFileUrl, mseGeneration, message.restartRanges);
          else plainFileUrl = '';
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
