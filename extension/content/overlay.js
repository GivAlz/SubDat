/**
 * RTSubs floating real-time subtitle overlay (content script).
 * Runs inside an isolated Shadow DOM with Popover API top-layer support so
 * subtitles stay visible even over fullscreen videos, and batches visual DOM
 * updates via requestAnimationFrame.
 */
(() => {
  if (window.__rtsubsOverlayInstalled) return;
  window.__rtsubsOverlayInstalled = true;

  const HOST_ID = 'rtsubs-overlay-host';
  const MAX_FINAL_ITEMS = 6;

  const state = {
    visible: false,
    status: 'idle', // 'listening' | 'ready' | 'connecting' | 'reconnecting' | 'error'
    statusMessage: '',
    backendLabel: '',
    latencyMs: null,
    finals: [], // [{ id, text }]
    partial: null, // { id, text } | null
    settings: {
      fontSize: 22,
      maxLines: 3,
      overlayOpacity: 0.82
    },
    position: null, // { x, y } once user drags
    rafPending: false,
    idleFadeTimer: null
  };

  let hostEl = null;
  let shadowRoot = null;
  let containerEl = null;
  let linesEl = null;
  let liveRegionEl = null;
  let statusBadgeEl = null;
  let latencyEl = null;

  function ensureOverlay() {
    if (hostEl && document.contains(hostEl)) return;

    const existing = document.getElementById(HOST_ID);
    if (existing) existing.remove();

    hostEl = document.createElement('div');
    hostEl.id = HOST_ID;
    hostEl.setAttribute('popover', 'manual');
    // Reset host popover default UA styles cleanly on the host element
    Object.assign(hostEl.style, {
      position: 'fixed',
      inset: 'auto',
      margin: '0',
      padding: '0',
      border: '0',
      background: 'transparent',
      overflow: 'visible',
      pointerEvents: 'none',
      zIndex: '2147483647'
    });

    shadowRoot = hostEl.attachShadow({ mode: 'open' });
    shadowRoot.innerHTML = `
      <style>
        @layer base, components;

        @layer base {
          :host {
            all: initial;
            color-scheme: dark;
            font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            --rtsubs-font-size: 22px;
            --rtsubs-bg-alpha: 0.82;
            --rtsubs-max-lines: 3;
          }
        }

        @layer components {
          .overlay {
            position: fixed;
            inset-block-end: 7vh;
            inset-inline-start: 50%;
            transform: translateX(-50%);
            inline-size: min(86vw, 820px);
            pointer-events: auto;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 6px;
            opacity: 1;
            transition: opacity 220ms ease;
            user-select: none;
          }

          .overlay.is-hidden {
            display: none;
          }

          .overlay.is-custom-pos {
            inset-block-end: auto;
            transform: none;
          }

          .overlay.is-dimmed .caption-box {
            opacity: 0.45;
          }

          .toolbar {
            display: flex;
            align-items: center;
            gap: 6px;
            padding-block: 4px;
            padding-inline: 10px;
            border-radius: 999px;
            background: rgba(15, 23, 42, 0.88);
            border: 1px solid rgba(255, 255, 255, 0.16);
            color: #e2e8f0;
            font-size: 12px;
            line-height: 1;
            opacity: 0;
            transform: translateY(4px);
            transition: opacity 150ms ease, transform 150ms ease;
            cursor: grab;
            backdrop-filter: blur(8px);
          }

          .overlay:hover .toolbar,
          .overlay:focus-within .toolbar,
          .overlay.show-toolbar .toolbar {
            opacity: 1;
            transform: translateY(0);
          }

          .toolbar:active {
            cursor: grabbing;
          }

          .dot {
            inline-size: 7px;
            block-size: 7px;
            border-radius: 50%;
            background: #2dd4bf;
            flex-shrink: 0;
          }

          .dot.is-warn {
            background: #f59e0b;
          }

          .dot.is-error {
            background: #f87171;
          }

          .status-text {
            font-weight: 600;
            white-space: nowrap;
          }

          .latency {
            color: #94a3b8;
            font-variant-numeric: tabular-nums;
            white-space: nowrap;
          }

          .tool-btn {
            appearance: none;
            border: 0;
            background: rgba(255, 255, 255, 0.1);
            color: #f8fafc;
            border-radius: 6px;
            min-inline-size: 24px;
            min-block-size: 24px;
            padding-inline: 6px;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            justify-content: center;
          }

          .tool-btn:hover {
            background: rgba(255, 255, 255, 0.22);
          }

          .tool-btn:focus-visible {
            outline: 2px solid #5eead4;
            outline-offset: 2px;
          }

          .caption-box {
            max-inline-size: 100%;
            padding-block: 10px;
            padding-inline: 18px;
            border-radius: 12px;
            background: rgba(8, 12, 20, var(--rtsubs-bg-alpha));
            box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
            border: 1px solid rgba(255, 255, 255, 0.12);
            color: #ffffff;
            text-align: center;
            line-height: 1.38;
            font-size: var(--rtsubs-font-size);
            font-weight: 500;
            text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
            transition: opacity 260ms ease;
            user-select: text;
            overflow: hidden;
            display: -webkit-box;
            -webkit-box-orient: vertical;
            -webkit-line-clamp: var(--rtsubs-max-lines);
          }

          .caption-box:empty {
            display: none;
          }

          .line-final {
            color: #ffffff;
          }

          .line-partial {
            color: #cbd5e1;
          }

          .line-status {
            font-size: 0.72em;
            color: #94a3b8;
            font-weight: 400;
          }

          .line-status.is-error {
            color: #fca5a5;
          }

          .sr-only {
            position: absolute;
            width: 1px;
            height: 1px;
            overflow: hidden;
            clip-path: inset(50%);
            white-space: nowrap;
          }

          @media (prefers-reduced-motion: reduce) {
            .overlay,
            .toolbar,
            .caption-box {
              transition: none;
            }
          }
        }
      </style>
      <div class="overlay is-hidden show-toolbar" part="overlay">
        <div class="toolbar" part="toolbar" title="Drag to reposition subtitles">
          <span class="dot" aria-hidden="true"></span>
          <span class="status-text">RTSubs</span>
          <span class="latency"></span>
          <button type="button" class="tool-btn" data-action="smaller" aria-label="Decrease subtitle font size">A-</button>
          <button type="button" class="tool-btn" data-action="larger" aria-label="Increase subtitle font size">A+</button>
          <button type="button" class="tool-btn" data-action="stop" aria-label="Stop live subtitles">&times;</button>
        </div>
        <div class="caption-box" part="captions"></div>
        <div class="sr-only" aria-live="polite" aria-atomic="false"></div>
      </div>
    `;

    const mountTarget = document.fullscreenElement || document.documentElement;
    mountTarget.appendChild(hostEl);

    containerEl = shadowRoot.querySelector('.overlay');
    linesEl = shadowRoot.querySelector('.caption-box');
    liveRegionEl = shadowRoot.querySelector('.sr-only');
    statusBadgeEl = shadowRoot.querySelector('.status-text');
    latencyEl = shadowRoot.querySelector('.latency');

    wireToolbarEvents();
    promoteToTopLayer();
  }

  function promoteToTopLayer() {
    if (!hostEl) return;
    const mountTarget = document.fullscreenElement || document.documentElement;
    if (hostEl.parentElement !== mountTarget) {
      mountTarget.appendChild(hostEl);
    }
    if (typeof hostEl.showPopover === 'function') {
      try {
        if (hostEl.matches(':popover-open')) {
          hostEl.hidePopover();
        }
        hostEl.showPopover();
      } catch {
        // Fallback to high z-index fixed positioning
      }
    }
  }

  function wireToolbarEvents() {
    const toolbar = shadowRoot.querySelector('.toolbar');
    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    toolbar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      toolbar.setPointerCapture(e.pointerId);
      const rect = containerEl.getBoundingClientRect();
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      state.position = { x: rect.left, y: rect.top };
      containerEl.classList.add('is-custom-pos');
      containerEl.style.left = `${rect.left}px`;
      containerEl.style.top = `${rect.top}px`;
      e.preventDefault();
    });

    toolbar.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = containerEl.getBoundingClientRect();
      const maxX = Math.max(0, window.innerWidth - rect.width);
      const maxY = Math.max(0, window.innerHeight - rect.height);
      const x = Math.max(0, Math.min(maxX, e.clientX - offsetX));
      const y = Math.max(0, Math.min(maxY, e.clientY - offsetY));
      state.position = { x, y };
      containerEl.style.left = `${x}px`;
      containerEl.style.top = `${y}px`;
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      try {
        toolbar.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
    };
    toolbar.addEventListener('pointerup', endDrag);
    toolbar.addEventListener('pointercancel', endDrag);

    toolbar.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === 'smaller') {
        const next = Math.max(14, (state.settings.fontSize || 22) - 2);
        state.settings.fontSize = next;
        chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { fontSize: next } });
        scheduleRender();
      } else if (action === 'larger') {
        const next = Math.min(44, (state.settings.fontSize || 22) + 2);
        state.settings.fontSize = next;
        chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { fontSize: next } });
        scheduleRender();
      } else if (action === 'stop') {
        chrome.runtime.sendMessage({ type: 'OVERLAY_CLOSE_REQUESTED' });
      }
    });
  }

  function resetIdleFade() {
    if (state.idleFadeTimer) {
      clearTimeout(state.idleFadeTimer);
      state.idleFadeTimer = null;
    }
    if (containerEl) containerEl.classList.remove('is-dimmed');
    state.idleFadeTimer = setTimeout(() => {
      if (containerEl && state.visible) {
        containerEl.classList.add('is-dimmed');
      }
    }, 10000);
  }

  function scheduleRender() {
    if (state.rafPending) return;
    state.rafPending = true;
    requestAnimationFrame(() => {
      state.rafPending = false;
      renderNow();
    });
  }

  function renderNow() {
    if (!state.visible) {
      if (containerEl) containerEl.classList.add('is-hidden');
      if (hostEl && typeof hostEl.hidePopover === 'function') {
        try {
          if (hostEl.matches(':popover-open')) hostEl.hidePopover();
        } catch {
          // Ignore
        }
      }
      return;
    }

    ensureOverlay();
    containerEl.classList.remove('is-hidden');
    hostEl.style.setProperty('--rtsubs-font-size', `${state.settings.fontSize || 22}px`);
    hostEl.style.setProperty('--rtsubs-bg-alpha', String(state.settings.overlayOpacity ?? 0.82));
    hostEl.style.setProperty('--rtsubs-max-lines', String(state.settings.maxLines || 3));

    const dot = shadowRoot.querySelector('.dot');
    dot.classList.remove('is-warn', 'is-error');
    if (state.status === 'error') {
      dot.classList.add('is-error');
    } else if (state.status === 'connecting' || state.status === 'reconnecting') {
      dot.classList.add('is-warn');
    }

    const label = state.backendLabel ? `RTSubs · ${state.backendLabel}` : 'RTSubs';
    statusBadgeEl.textContent = label;
    latencyEl.textContent = state.latencyMs != null ? `${Math.round(state.latencyMs)} ms` : '';

    const hasSubtitles = state.finals.length > 0 || (state.partial && state.partial.text);
    containerEl.classList.toggle('show-toolbar', !hasSubtitles || state.status === 'error');

    linesEl.textContent = '';

    if (state.status === 'error' && state.statusMessage) {
      const span = document.createElement('span');
      span.className = 'line-status is-error';
      span.textContent = state.statusMessage;
      linesEl.appendChild(span);
      return;
    }

    if (!hasSubtitles) {
      const span = document.createElement('span');
      span.className = 'line-status';
      if (state.status === 'connecting' || state.status === 'reconnecting') {
        span.textContent = 'Connecting to local Cohere ASR server...';
      } else {
        span.textContent = 'Listening to tab audio...';
      }
      linesEl.appendChild(span);
      return;
    }

    // Show the most recent 2 finalized utterances + current live partial
    const recentFinals = state.finals.slice(-2);
    recentFinals.forEach((item, idx) => {
      if (idx > 0) linesEl.appendChild(document.createTextNode(' '));
      const span = document.createElement('span');
      span.className = 'line-final';
      span.textContent = item.text;
      linesEl.appendChild(span);
    });

    if (state.partial && state.partial.text) {
      if (recentFinals.length > 0) linesEl.appendChild(document.createTextNode(' '));
      const span = document.createElement('span');
      span.className = 'line-partial';
      span.textContent = state.partial.text;
      linesEl.appendChild(span);
    }
  }

  document.addEventListener('fullscreenchange', () => {
    if (state.visible && hostEl) {
      promoteToTopLayer();
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) return;

    if (message.type === 'OVERLAY_CONFIG') {
      state.visible = true;
      if (message.settings) {
        state.settings = { ...state.settings, ...message.settings };
      }
      if (message.status) {
        state.status = message.status;
      }
      resetIdleFade();
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'OVERLAY_STATUS') {
      state.visible = true;
      state.status = message.status || state.status;
      state.statusMessage = message.message || '';
      if (message.backendInfo?.backend) {
        state.backendLabel = `${message.backendInfo.backend} (${message.backendInfo.engine || 'local'})`;
      }
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'SUBTITLE_UPDATE' && message.subtitle) {
      const sub = message.subtitle;
      state.visible = true;
      state.status = 'ready';
      state.statusMessage = '';
      if (sub.latencyMs != null) state.latencyMs = sub.latencyMs;

      if (sub.isFinal) {
        const idx = state.finals.findIndex((f) => f.id === sub.id);
        if (idx >= 0) {
          state.finals[idx] = { id: sub.id, text: sub.text };
        } else {
          state.finals.push({ id: sub.id, text: sub.text });
        }
        if (state.finals.length > MAX_FINAL_ITEMS) {
          state.finals.splice(0, state.finals.length - MAX_FINAL_ITEMS);
        }
        if (state.partial && state.partial.id === sub.id) {
          state.partial = null;
        }
        // Announce finalized utterance once to screen readers
        if (liveRegionEl) {
          liveRegionEl.textContent = sub.text;
        }
      } else {
        state.partial = { id: sub.id, text: sub.text };
      }

      resetIdleFade();
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'OVERLAY_CLEAR') {
      state.finals = [];
      state.partial = null;
      scheduleRender();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'OVERLAY_HIDE') {
      state.visible = false;
      state.finals = [];
      state.partial = null;
      if (state.idleFadeTimer) {
        clearTimeout(state.idleFadeTimer);
        state.idleFadeTimer = null;
      }
      scheduleRender();
      sendResponse({ ok: true });
    }
  });
})();
