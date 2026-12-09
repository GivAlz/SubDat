/**
 * Offscreen document: captures tab audio via getUserMedia(tabCapture),
 * keeps playback routed to speakers so the tab is never muted, resamples to
 * 16 kHz mono Int16 PCM in an AudioWorklet, and streams binary frames to the
 * local Cohere ASR WebSocket server.
 *
 * Uses ONLY chrome.runtime messaging and Web APIs (offscreen document constraint).
 */

let activeStream = null;
let audioContext = null;
let sourceNode = null;
let silentSinkNode = null;
let workletNode = null;
let ws = null;
let reconnectTimer = null;
let currentTabId = null;
let currentConfig = null;
let intentionalStop = false;
let lastLevelSentAt = 0;
let flushResolver = null;
let lastMediaSync = null;
let asrMuted = false;
let currentCaptureSpeed = 1.0;
const pendingAsrEvents = new Set();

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
    studioChunkSec: Number(currentConfig.studioChunkSec) || 10
  }));
}

function connectWebSocket() {
  if (intentionalStop || !currentConfig) return;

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

  try {
    ws = new WebSocket(wsUrl);
  } catch (err) {
    notifyServiceWorker({
      type: 'OFFSCREEN_WS_STATE',
      tabId: currentTabId,
      state: 'error',
      error: `Invalid server URL: ${err.message}`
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
      wsUrl
    });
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
      error: `Cannot reach local ASR server at ${wsUrl}. Make sure start-server.sh is running.`
    });
  };

  ws.onclose = () => {
    if (flushResolver) {
      flushResolver();
    }
    if (intentionalStop) return;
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
  asrMuted = false;
  currentCaptureSpeed = 1.0;

  if (notifyEnded && endedTabId != null) {
    await notifyServiceWorker({
      type: 'OFFSCREEN_CAPTURE_ENDED',
      tabId: endedTabId
    });
  }
}

async function startCapture({
  streamId,
  tabId,
  config,
  passthroughAudio = true,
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
    sourceNode.connect(audioContext.destination);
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return;

  (async () => {
    try {
      if (message.type === 'OFFSCREEN_START') {
        await startCapture(message);
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_STOP') {
        await stopCaptureInternal(false);
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_UPDATE_CONFIG') {
        const prevUrl = currentConfig?.serverUrl;
        currentConfig = { ...currentConfig, ...message.config };
        if (prevUrl && prevUrl !== currentConfig.serverUrl) {
          connectWebSocket();
        } else {
          sendConfigToServer();
        }
        sendResponse({ ok: true });
      } else if (message.type === 'OFFSCREEN_RESET') {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'reset' }));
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
