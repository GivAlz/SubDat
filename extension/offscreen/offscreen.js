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
let workletNode = null;
let ws = null;
let reconnectTimer = null;
let currentTabId = null;
let currentConfig = null;
let intentionalStop = false;
let lastLevelSentAt = 0;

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

function sendConfigToServer() {
  if (!ws || ws.readyState !== WebSocket.OPEN || !currentConfig) return;
  ws.send(JSON.stringify({
    type: 'config',
    language: currentConfig.language || 'auto',
    mode: currentConfig.mode || 'clean',
    stepMs: Number(currentConfig.stepMs) || 400,
    silenceCommitMs: Number(currentConfig.silenceCommitMs) || 650,
    maxWindowSec: Number(currentConfig.maxWindowSec) || 12,
    silenceThreshold: Number(currentConfig.silenceThreshold) || 0.008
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
      notifyServiceWorker({
        type: 'OFFSCREEN_ASR_EVENT',
        tabId: currentTabId,
        payload
      });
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
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'flush' }));
      }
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

  if (notifyEnded && endedTabId != null) {
    await notifyServiceWorker({
      type: 'OFFSCREEN_CAPTURE_ENDED',
      tabId: endedTabId
    });
  }
}

async function startCapture({ streamId, tabId, config }) {
  await stopCaptureInternal(false);

  intentionalStop = false;
  currentTabId = tabId;
  currentConfig = { ...config };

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
  // Keep tab audio audible to the user — tabCapture mutes the tab unless routed back!
  sourceNode.connect(audioContext.destination);

  await audioContext.audioWorklet.addModule(chrome.runtime.getURL('offscreen/pcm-worklet.js'));
  workletNode = new AudioWorkletNode(audioContext, 'pcm-downsampler-processor', {
    channelCount: 2,
    numberOfInputs: 1,
    numberOfOutputs: 0
  });

  workletNode.port.onmessage = (event) => {
    const { pcm, rms } = event.data;
    if (ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 65536) {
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
