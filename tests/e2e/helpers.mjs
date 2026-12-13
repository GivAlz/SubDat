// Shared harness: mock site server, Chrome for Testing with the extension loaded,
// popup opening via chrome.action.openPopup() from the service worker.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const here = path.dirname(fileURLToPath(import.meta.url));
export const EXTENSION_DIR = path.resolve(here, '../../extension');
const FIXTURES = path.join(here, 'fixtures');

// Hostnames the manifest does NOT pre-grant (it grants only localhost / 127.0.0.1 / DRM sites),
// resolved to the local mock server by --host-resolver-rules.
export const SITE_HOST = 'mock-mediathek.test';
export const PLAYER_HOST = 'mock-player.test';

// A player like hls.js / dash.js: separate fMP4 video and audio SourceBuffers, init segment
// then 2 s media segments appended one at a time, then play.
// window.__playerTracks / __playerOffset override the tracks and SourceBuffer.timestampOffset
// (an HLS live/DVR stream whose media time does not start at 0). window.__playerAhead (s):
// play after the first segment and keep only that much buffered ahead, like hls.js's
// maxBufferLength (segments keep arriving during playback). window.__playerLive: a live
// stream ('growing' or 'infinity', see liveSetup); otherwise a VOD whose MediaSource duration is
// known upfront from the playlist/manifest, as hls.js, dash.js and YouTube set it.
const PLAYER_SCRIPT = `
window.__startPlayer = async () => {
  const video = document.querySelector('video') || document.body.appendChild(Object.assign(document.createElement('video'), { width: 960, height: 540 }));
  const state = (window.__mock = { appended: 0, done: false, error: null });
  try {
    const ms = new MediaSource();
    video.src = URL.createObjectURL(ms);
    await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
    const tracks = window.__playerTracks || [
      { dir: 'video', mime: 'video/mp4; codecs="avc1.42c01e"', segs: 6 },
      { dir: 'audio', mime: 'audio/mp4; codecs="mp4a.40.2"', segs: 7 }
    ];
    const offset = window.__playerOffset || 0;
    const ahead = window.__playerAhead || 0;
    const live = window.__playerLive;
    if (live === 'infinity') ms.duration = Infinity;
    else if (!live) ms.duration = offset + 2 * Math.max(...tracks.map((t) => t.segs));
    const room = (sb) => new Promise((resolve) => {
      const check = () => {
        const b = sb.buffered;
        if (!b.length || b.end(b.length - 1) - video.currentTime < ahead) resolve();
        else setTimeout(check, 100);
      };
      check();
    });
    const append = (sb, buf) => new Promise((resolve, reject) => {
      sb.addEventListener('updateend', resolve, { once: true });
      sb.addEventListener('error', reject, { once: true });
      sb.appendBuffer(buf);
    });
    const get = async (url) => (await fetch(url)).arrayBuffer();
    await Promise.all(tracks.map(async (t) => {
      const sb = ms.addSourceBuffer(t.mime);
      sb.timestampOffset = offset;
      await append(sb, await get('/fixtures/' + t.dir + '/init.mp4'));
      for (let i = 0; i < t.segs; i += 1) {
        if (ahead) await room(sb);
        await append(sb, await get('/fixtures/' + t.dir + '/seg' + i + '.m4s'));
        state.appended += 1;
        // hls.js live: duration = playlist end, one segment past the buffered end (ardmediathek.de).
        if (live === 'growing') try { ms.duration = sb.buffered.end(sb.buffered.length - 1) + 2; } catch {}
        if (ahead && i === 0) {
          if (offset) video.currentTime = offset;
          video.play().catch(() => {});
        }
      }
    }));
    if (!live) ms.endOfStream();
    if (offset && !ahead) video.currentTime = offset;
    state.done = true;
    await video.play();
  } catch (err) {
    state.error = String(err && err.message || err);
  }
};`;

const playerPage = (title, setup = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body style="margin:0;background:#111">
<video width="960" height="540" playsinline></video>
<script>${setup}${PLAYER_SCRIPT}; __startPlayer();</script></body></html>`;

// Audio-only beeps (fixtures/beeps, 12 segments) buffered 10 s ahead, optional ?offset=<sec> timestampOffset.
const beepsSetup = (url) =>
  `window.__playerTracks = [{ dir: 'beeps', mime: 'audio/mp4; codecs="mp4a.40.2"', segs: 12 }];` +
  'window.__playerAhead = 10;' +
  `window.__playerOffset = ${Number(url.searchParams.get('offset')) || 0};`;

// Live stream like ardmediathek.de/live and its live sport events (checked 2026-12-13):
// hls.js-style fMP4, playhead ~2 h into the DVR window, 1-3 s buffered ahead, segments arriving
// in real time. ?mode=growing (ARD): finite MediaSource duration that grows with every segment;
// ?mode=infinity: duration = Infinity (hls.js liveDurationInfinity and other players).
const liveSetup = (url) =>
  `window.__playerTracks = [{ dir: 'beeps', mime: 'audio/mp4; codecs="mp4a.40.2"', segs: 12 }];` +
  'window.__playerAhead = 3; window.__playerOffset = 7200;' +
  `window.__playerLive = ${JSON.stringify(url.searchParams.get('mode') === 'infinity' ? 'infinity' : 'growing')};`;

// Like ardmediathek.de under Chrome's default autoplay policy: only a poster until the user
// clicks it; then the player bundle loads lazily and only then creates the <video> + MSE.
const lazyPlayerPage = () => `<!doctype html><html><head><meta charset="utf-8"><title>Mock Mediathek lazy player</title></head>
<body style="margin:0;background:#111">
<button id="poster" style="width:960px;height:540px">Play</button>
<script>${PLAYER_SCRIPT};
document.getElementById('poster').addEventListener('click', (e) => {
  e.currentTarget.remove();
  setTimeout(__startPlayer, 1500);
});</script></body></html>`;

// Like an embedding site (e.g. mediaset embedding its player from another domain).
const embedPage = (port) => `<!doctype html><html><head><meta charset="utf-8"><title>Mock Mediathek embed</title></head>
<body style="margin:0;background:#111">
<iframe src="http://${PLAYER_HOST}:${port}/player" width="960" height="540" allow="autoplay; fullscreen" allowfullscreen style="border:0"></iframe>
</body></html>`;

// Mock site + fake ASR server /health (README "WebSocket / HTTP protocol").
export async function startMockServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, type, body) => {
      res.writeHead(code, { 'content-type': type, 'access-control-allow-origin': '*' });
      res.end(body);
    };
    if (url.pathname === '/health') {
      return send(200, 'application/json', JSON.stringify({ status: 'ok', backend: 'cohere', engine: 'mock', models: { nano: true } }));
    }
    if (url.pathname === '/page' || url.pathname === '/player') return send(200, 'text/html', playerPage('Mock Mediathek video'));
    if (url.pathname === '/beeps') return send(200, 'text/html', playerPage('Mock beeps video', beepsSetup(url)));
    if (url.pathname === '/live') return send(200, 'text/html', playerPage('Mock Mediathek live', liveSetup(url)));
    if (url.pathname === '/lazy') return send(200, 'text/html', lazyPlayerPage());
    if (url.pathname === '/embed') return send(200, 'text/html', embedPage(server.address().port));
    if (url.pathname.startsWith('/fixtures/')) {
      const file = path.join(FIXTURES, path.normalize(url.pathname.slice('/fixtures/'.length)));
      if (file.startsWith(FIXTURES) && fs.existsSync(file)) {
        return send(200, file.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment', fs.readFileSync(file));
      }
    }
    send(404, 'text/plain', 'not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}

// Copy of extension/ whose manifest pre-grants `hosts` (stands in for an accepted
// "Enable Buffer for this site" prompt). The real manifest is never touched.
export function extensionCopyGranting(hosts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtsubs-ext-'));
  fs.cpSync(EXTENSION_DIR, dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions.push(...hosts.map((h) => `http://${h}/*`));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return dir;
}

export async function launchWithExtension(extDir) {
  const browser = await puppeteer.launch({
    headless: true, // new headless: extensions supported
    pipe: true,
    enableExtensions: [extDir],
    defaultViewport: { width: 1280, height: 800 },
    args: [
      `--host-resolver-rules=MAP ${SITE_HOST} 127.0.0.1, MAP ${PLAYER_HOST} 127.0.0.1`,
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1280,800'
    ]
  });
  const swTarget = await browser.waitForTarget(
    (t) => t.type() === 'service_worker' && t.url().endsWith('/background/service-worker.js'),
    { timeout: 15000 }
  );
  const worker = await swTarget.worker();
  // onInstalled writes the default settings and opens the welcome tab: wait for both.
  await waitFor(() => worker.evaluate(async () => Boolean((await chrome.storage.local.get('settings')).settings)), 'default settings');
  const welcome = await browser
    .waitForTarget((t) => t.url().includes('/welcome/welcome.html'), { timeout: 5000 })
    .catch(() => null);
  if (welcome) await (await welcome.asPage()).close();
  return { browser, worker };
}

export async function patchSettings(worker, patch) {
  await worker.evaluate(async (p) => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, ...p } });
  }, patch);
}

// The popup reads chrome.tabs.query({active, currentWindow}), so it must be opened as the
// real action popup over the tab under test (bring it to front first).
export async function openPopup(browser, worker) {
  const popupTarget = browser.waitForTarget((t) => t.url().endsWith('/popup/popup.html'), { timeout: 10000 });
  await worker.evaluate(() => chrome.action.openPopup());
  return (await popupTarget).asPage();
}

export async function waitFor(fn, label, timeoutMs = 15000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
}

// Waits until the mock player (in `frame`) appended every segment and is playing.
export async function waitForPlayerBuffered(frame) {
  return waitFor(
    () =>
      frame.evaluate(() => {
        const v = document.querySelector('video');
        if (window.__mock?.error) throw new Error(`mock player: ${window.__mock.error}`);
        return window.__mock?.done && v.buffered.length > 0 && !v.paused && v.currentTime > 0.3
          ? { appended: window.__mock.appended, buffered: v.buffered.end(0), t: v.currentTime }
          : null;
      }),
    'mock player to buffer and play',
    20000
  );
}
