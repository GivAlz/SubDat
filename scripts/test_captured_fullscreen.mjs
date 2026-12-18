// Self-check for mirroring tab fullscreen to the browser window during live tabCapture.
// Run: node scripts/test_captured_fullscreen.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

// 1. Wiring checks on overlay.js and service-worker.js.
const overlaySrc = fs.readFileSync(path.join(ROOT, 'extension/content/overlay.js'), 'utf8');
assert.ok(
  /TAB_FULLSCREEN_CHANGE/.test(overlaySrc),
  'overlay.js must notify the service worker when fullscreenchange fires'
);

const swSrc = fs.readFileSync(path.join(ROOT, 'extension/background/service-worker.js'), 'utf8');
assert.ok(/case 'TAB_FULLSCREEN_CHANGE':/.test(swSrc), 'service-worker.js must handle TAB_FULLSCREEN_CHANGE');
assert.ok(/tabCapture\??\.onStatusChanged/.test(swSrc), 'service-worker.js must listen to tabCapture.onStatusChanged');

// 2. Behavioral checks on the controller in extension/background/captured-fullscreen.js.
const { createCapturedFullscreenController, CAPTURED_FULLSCREEN_KEY } = await import(
  '../extension/background/captured-fullscreen.js'
);

function makeHarness({ session, tabs, windows, updateImpl } = {}) {
  const store = {};
  const updates = [];
  const winMap = new Map(Object.entries(windows || {}).map(([k, v]) => [Number(k), { id: Number(k), ...v }]));
  const tabMap = new Map(Object.entries(tabs || {}).map(([k, v]) => [Number(k), { id: Number(k), ...v }]));
  let curSession = session || { captureState: 'capturing', captureMode: 'live', activeTabId: 10 };

  const ctrl = createCapturedFullscreenController({
    getSession: async () => curSession,
    storage: {
      get: async (key) => ({ [key]: store[key] }),
      set: async (obj) => Object.assign(store, obj),
      remove: async (key) => {
        delete store[key];
      }
    },
    tabs: {
      get: async (id) => {
        const t = tabMap.get(id);
        if (!t) throw new Error(`no tab ${id}`);
        return { ...t };
      }
    },
    windows: {
      get: async (id) => {
        const w = winMap.get(id);
        if (!w) throw new Error(`no window ${id}`);
        return { ...w };
      },
      update: async (id, info) => {
        updates.push({ id, ...info });
        if (updateImpl) return updateImpl(id, info, winMap);
        const w = winMap.get(id);
        if (!w) throw new Error(`no window ${id}`);
        Object.assign(w, info);
        return { ...w };
      }
    }
  });

  return {
    ctrl,
    store,
    updates,
    winMap,
    tabMap,
    setSession: (s) => {
      curSession = s;
    }
  };
}

// Live capture in a normal window: enter promotes to fullscreen, exit restores normal.
{
  const h = makeHarness({
    tabs: { 10: { windowId: 1, active: true } },
    windows: { 1: { state: 'normal' } }
  });
  await h.ctrl.sync(10, true);
  assert.equal(h.winMap.get(1).state, 'fullscreen');
  assert.deepEqual(h.store[CAPTURED_FULLSCREEN_KEY], { tabId: 10, windowId: 1, prevState: 'normal' });

  await h.ctrl.sync(10, false);
  assert.equal(h.winMap.get(1).state, 'normal');
  assert.equal(h.store[CAPTURED_FULLSCREEN_KEY], undefined);
  assert.deepEqual(h.updates, [
    { id: 1, state: 'fullscreen' },
    { id: 1, state: 'normal' }
  ]);
}

// Live capture in a maximized window: exit restores maximized.
{
  const h = makeHarness({
    tabs: { 10: { windowId: 1, active: true } },
    windows: { 1: { state: 'maximized' } }
  });
  await h.ctrl.sync(10, true);
  assert.equal(h.winMap.get(1).state, 'fullscreen');
  await h.ctrl.sync(10, false);
  assert.equal(h.winMap.get(1).state, 'maximized');
}

// Window already in browser fullscreen: do not record or exit on tab fullscreen leave.
{
  const h = makeHarness({
    tabs: { 10: { windowId: 1, active: true } },
    windows: { 1: { state: 'fullscreen' } }
  });
  await h.ctrl.sync(10, true);
  assert.equal(h.store[CAPTURED_FULLSCREEN_KEY], undefined);
  await h.ctrl.sync(10, false);
  assert.equal(h.winMap.get(1).state, 'fullscreen');
  assert.deepEqual(h.updates, []);
}

// Non-live modes and idle sessions are untouched.
for (const session of [
  { captureState: 'idle', captureMode: 'live', activeTabId: 10 },
  { captureState: 'capturing', captureMode: 'mse-preload', activeTabId: 10 },
  { captureState: 'capturing', captureMode: 'lookahead', activeTabId: 10 },
  { captureState: 'capturing', captureMode: 'cache-only', activeTabId: 10 }
]) {
  const h = makeHarness({
    session,
    tabs: { 10: { windowId: 1, active: true } },
    windows: { 1: { state: 'normal' } }
  });
  await h.ctrl.sync(10, true);
  assert.deepEqual(h.updates, [], `should ignore ${JSON.stringify(session)}`);
}

// Different tab or inactive tab is untouched.
{
  const h = makeHarness({
    tabs: { 10: { windowId: 1, active: false }, 11: { windowId: 1, active: true } },
    windows: { 1: { state: 'normal' } }
  });
  await h.ctrl.sync(10, true);
  await h.ctrl.sync(11, true);
  assert.deepEqual(h.updates, []);
}

// User manually exits browser fullscreen before exiting video fullscreen: no redundant update.
{
  const h = makeHarness({
    tabs: { 10: { windowId: 1, active: true } },
    windows: { 1: { state: 'normal' } }
  });
  await h.ctrl.sync(10, true);
  h.winMap.get(1).state = 'normal';
  await h.ctrl.sync(10, false);
  assert.equal(h.store[CAPTURED_FULLSCREEN_KEY], undefined);
  assert.deepEqual(h.updates, [{ id: 1, state: 'fullscreen' }]);
}

// Concurrent enter events (e.g. overlay fullscreenchange + tabCapture.onStatusChanged) only update once.
{
  const h = makeHarness({
    tabs: { 10: { windowId: 1, active: true } },
    windows: { 1: { state: 'normal' } }
  });
  await Promise.all([h.ctrl.sync(10, true), h.ctrl.sync(10, true)]);
  assert.deepEqual(h.updates, [{ id: 1, state: 'fullscreen' }]);
  assert.deepEqual(h.store[CAPTURED_FULLSCREEN_KEY], { tabId: 10, windowId: 1, prevState: 'normal' });
}

// clear() forgets saved state without modifying the window.
{
  const h = makeHarness({
    tabs: { 10: { windowId: 1, active: true } },
    windows: { 1: { state: 'normal' } }
  });
  await h.ctrl.sync(10, true);
  await h.ctrl.clear(99); // other tab: keep
  assert.ok(h.store[CAPTURED_FULLSCREEN_KEY]);
  await h.ctrl.clear(10); // matching tab: drop
  assert.equal(h.store[CAPTURED_FULLSCREEN_KEY], undefined);
  await h.ctrl.sync(10, false);
  assert.equal(h.winMap.get(1).state, 'fullscreen');
}

// Failed windows.update on enter does not leave stale state behind.
{
  const h = makeHarness({
    tabs: { 10: { windowId: 1, active: true } },
    windows: { 1: { state: 'normal' } },
    updateImpl: async () => {
      throw new Error('denied');
    }
  });
  await h.ctrl.sync(10, true);
  assert.equal(h.store[CAPTURED_FULLSCREEN_KEY], undefined);
}

console.log('captured-fullscreen: all checks passed');
