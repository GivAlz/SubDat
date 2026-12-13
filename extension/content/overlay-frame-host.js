/**
 * SubDat fullscreen renderer host (content script, isolated world, all frames).
 * Only acts in subframes: when this frame's document goes fullscreen (an embedded
 * player in a cross-origin iframe), it tells the service worker, which then relays
 * the top-frame engine's render models here (RENDER_MODEL) and this frame's renderer
 * actions back to the engine. In the top frame the engine's own renderer is used.
 * Injected after overlay-renderer.js.
 */
(() => {
  if (window.top === window || window.__subdatFrameHostInstalled) return;
  window.__subdatFrameHostInstalled = true;

  let renderer = null;
  let active = false;

  // An <iframe> as fullscreen element means a nested frame owns the fullscreen; it reports itself.
  function ownsFullscreen() {
    const fs = document.fullscreenElement;
    return Boolean(fs) && fs.tagName !== 'IFRAME';
  }

  function send(message) {
    chrome.runtime.sendMessage(message).catch(() => {
      // Service worker restarting or extension reloaded
    });
  }

  document.addEventListener('fullscreenchange', () => {
    const next = ownsFullscreen();
    if (next === active) return;
    active = next;
    if (!active && renderer) renderer.render({ visible: false });
    send({ type: 'FRAME_RENDERER_FULLSCREEN', active });
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== 'RENDER_MODEL' || !active || !message.model) return;
    renderer ??= globalThis.__subdatCreateRenderer({
      onAction: (action) => send({ type: 'FRAME_RENDERER_ACTION', action }),
      mode: 'fullscreen'
    });
    renderer.render(message.model);
  });
})();
