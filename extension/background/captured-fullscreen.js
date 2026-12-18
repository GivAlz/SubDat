// Chromium confines Element.requestFullscreen() to the tab viewport ("fullscreen-within-tab")
// while a tab is captured with chrome.tabCapture. Mirror that transition onto the browser window
// during live capture, and restore the window's prior state when the tab leaves fullscreen.
// Tested by scripts/test_captured_fullscreen.mjs.

export const CAPTURED_FULLSCREEN_KEY = 'subdatCapturedFullscreenWindow';

export function createCapturedFullscreenController({ getSession, storage, tabs, windows }) {
  let queue = Promise.resolve();
  const serialize = (fn) => {
    queue = queue.then(fn, fn);
    return queue;
  };

  async function readSaved() {
    const stored = await storage.get(CAPTURED_FULLSCREEN_KEY);
    return stored?.[CAPTURED_FULLSCREEN_KEY] || null;
  }

  function sync(tabId, active) {
    return serialize(async () => {
      if (tabId == null) return;
      if (active) {
        const session = await getSession();
        if (session?.captureState !== 'capturing' || session.captureMode !== 'live' || session.activeTabId !== tabId) {
          return;
        }
        let tab;
        try {
          tab = await tabs.get(tabId);
        } catch {
          return;
        }
        if (!tab?.active || tab.windowId == null) return;
        const saved = await readSaved();
        if (saved && saved.tabId === tabId && saved.windowId === tab.windowId) return;
        let win;
        try {
          win = await windows.get(tab.windowId);
        } catch {
          return;
        }
        if (!win || win.state === 'fullscreen' || win.state === 'locked-fullscreen') return;
        try {
          await windows.update(tab.windowId, { state: 'fullscreen' });
        } catch {
          return;
        }
        await storage.set({
          [CAPTURED_FULLSCREEN_KEY]: { tabId, windowId: tab.windowId, prevState: win.state }
        });
        return;
      }

      const saved = await readSaved();
      if (!saved || saved.tabId !== tabId) return;
      await storage.remove(CAPTURED_FULLSCREEN_KEY);
      let win;
      try {
        win = await windows.get(saved.windowId);
      } catch {
        return;
      }
      if (win && win.state === 'fullscreen') {
        const targetState = saved.prevState === 'minimized' ? 'normal' : saved.prevState;
        try {
          await windows.update(saved.windowId, { state: targetState });
        } catch {
          // Window may have closed or changed state
        }
      }
    });
  }

  function clear(tabId = null) {
    return serialize(async () => {
      const saved = await readSaved();
      if (saved && (tabId == null || saved.tabId === tabId)) {
        await storage.remove(CAPTURED_FULLSCREEN_KEY);
      }
    });
  }

  return { sync, clear };
}
