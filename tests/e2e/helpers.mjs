// Shared harness: mock site server, Chrome for Testing with the extension loaded,
// popup opening via chrome.action.openPopup() from the service worker.
import http from 'node:http';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { WebSocketServer } from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
export const EXTENSION_DIR = path.resolve(here, '../../extension');
const FIXTURES = path.join(here, 'fixtures');

// Hostnames the manifest does NOT pre-grant (it grants only localhost / 127.0.0.1 / DRM sites),
// resolved to the local mock server by --host-resolver-rules.
export const SITE_HOST = 'mock-mediathek.test';
export const PLAYER_HOST = 'mock-player.test';
export const AUDIO_HOST = 'mock-cdn.test'; // podcast CDN: a third origin the audio file redirects to

// A player like hls.js / dash.js: separate fMP4 video and audio SourceBuffers, init segment
// then 2 s media segments appended one at a time, then play.
// window.__playerTracks / __playerOffset override the tracks and SourceBuffer.timestampOffset
// (an HLS live/DVR stream whose media time does not start at 0). window.__playerAhead (s):
// play after the first segment and keep only that much buffered ahead, like hls.js's
// maxBufferLength (segments keep arriving during playback). window.__playerLive: a live
// stream ('growing' or 'infinity', see liveSetup and playLive); otherwise a VOD whose MediaSource
// duration is known upfront from the playlist/manifest, as hls.js, dash.js and YouTube set it.
// A track's segSec (default 2) is its segment length; a webm track fetches init.webm/seg<N>.webm.
// window.__playerChunk: append each media segment in pieces like YouTube (captured live: a
// 16-128 KiB first piece, window.__playerFirstChunk, then 16 KiB pieces, then the rest).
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
    else if (!live) ms.duration = offset + Math.max(...tracks.map((t) => (t.segSec || 2) * t.segs));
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
    const appendMedia = async (sb, buf) => {
      const n = window.__playerChunk;
      if (!n) return append(sb, buf);
      for (let o = 0, end = window.__playerFirstChunk || n; o < buf.byteLength; o = end, end += n) {
        await append(sb, buf.slice(o, end));
      }
    };
    const get = async (url) => (await fetch(url)).arrayBuffer();
    // Live with a DVR window from 0 (ardmediathek.de): one 2 s segment published every 2 s
    // (live edge = 2 s x published, starting at the offset), the fixture looping every
    // 2 s x segs (timestampOffset; beeps: 11 segments = 22 s, without the 23 ms seg11). Starts 2 segments behind the edge, so only what exists is
    // buffered (0-4 s ahead); seeking back re-fetches from there up to __playerAhead ahead and,
    // once full, tops up __playerBurst segments at a time (hls.js on a slow link).
    const playLive = async (t) => {
      const sb = ms.addSourceBuffer(t.mime);
      const t0 = performance.now();
      const first = Math.round(offset / 2);
      const published = () => first + Math.floor((performance.now() - t0) / 2000);
      const burst = window.__playerBurst || 1;
      await append(sb, await get('/fixtures/' + t.dir + '/init.mp4'));
      let next = first - 2;
      let full = false;
      let seekTo = null;
      video.addEventListener('seeking', () => { seekTo = Math.floor(video.currentTime / 2); });
      for (;;) {
        if (seekTo !== null) [next, seekTo, full] = [seekTo, null, false];
        const edge = 2 * published();
        // MSE turns a NaN duration into Infinity on the first init segment.
        if (live === 'infinity') ms.setLiveSeekableRange(0, edge);
        else if (!(ms.duration >= edge) || ms.duration === Infinity) ms.duration = edge;
        const b = sb.buffered;
        let end = video.currentTime;
        for (let i = 0; i < b.length; i += 1) if (b.start(i) <= video.currentTime + 0.5 && b.end(i) > end) end = b.end(i);
        if (end > Math.max(video.currentTime, 2 * next) + 0.5) next = Math.round(end / 2);
        const aheadSec = end - video.currentTime;
        if (aheadSec >= ahead) full = true;
        if (next < published() && aheadSec < (full ? ahead - 2 * burst : ahead)) {
          full = false;
          sb.timestampOffset = 2 * t.segs * Math.floor(next / t.segs);
          await append(sb, await get('/fixtures/' + t.dir + '/seg' + (next % t.segs) + '.m4s'));
          next += 1;
          state.appended += 1;
          if (state.appended === 1) {
            video.currentTime = 2 * (next - 1);
            video.play().catch(() => {});
          }
        } else {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    };
    if (live) return await playLive(tracks[0]);
    await Promise.all(tracks.map(async (t) => {
      const sb = ms.addSourceBuffer(t.mime);
      sb.timestampOffset = offset;
      const webm = t.mime.includes('webm');
      await append(sb, await get('/fixtures/' + t.dir + (webm ? '/init.webm' : '/init.mp4')));
      for (let i = 0; i < t.segs; i += 1) {
        if (ahead) await room(sb);
        await appendMedia(sb, await get('/fixtures/' + t.dir + '/seg' + i + (webm ? '.webm' : '.m4s')));
        state.appended += 1;
        if (ahead && i === 0) {
          if (offset) video.currentTime = offset;
          video.play().catch(() => {});
        }
      }
    }));
    ms.endOfStream();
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

// A paused video whose player appends only the 2 s segments (fixtures/edges) the test asks for: __append(4, 5).
const manualPage = () => `<!doctype html><html><head><meta charset="utf-8"><title>Mock manual video</title></head>
<body style="margin:0;background:#111"><video muted width="960" height="540"></video><script>
(async () => {
  const video = document.querySelector('video');
  const ms = new MediaSource();
  video.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  const sb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  ms.duration = 22;
  const add = async (name) => {
    const buf = await (await fetch('/fixtures/edges/' + name)).arrayBuffer();
    await new Promise((r) => { sb.addEventListener('updateend', r, { once: true }); sb.appendBuffer(buf); });
  };
  await add('init.mp4');
  window.__append = async (...segs) => { for (const i of segs) await add('seg' + i + '.m4s'); };
})();
</script></body></html>`;

// Media segments appended in pieces, like YouTube (mse-chunked.test.mjs): ?fixture=webm (YouTube's
// WebM/Opus, 10 s Clusters) or beeps (fMP4), ?first=<bytes>&chunk=<bytes>.
const chunkedSetup = (url) =>
  `window.__playerTracks = [${url.searchParams.get('fixture') === 'webm'
    ? `{ dir: 'webm', mime: 'audio/webm; codecs="opus"', segs: 3, segSec: 10 }`
    : `{ dir: 'beeps', mime: 'audio/mp4; codecs="mp4a.40.2"', segs: 12 }`}];` +
  `window.__playerChunk = ${Number(url.searchParams.get('chunk')) || 16384};` +
  `window.__playerFirstChunk = ${Number(url.searchParams.get('first')) || 16384};`;

// YouTube with a pre-roll ad: the ad (fixtures/preroll, 8 s, its own MediaSource and timeline
// from 0) plays in the page's <video> under #movie_player.ad-showing; when it ends the player
// drops the class and plays the video (beeps, 22 s) in the same <video>, new MediaSource, from 0.
const prerollSetup = () =>
  `document.body.insertAdjacentHTML('afterbegin', '<div id="movie_player" class="ad-showing"></div>');` +
  `window.__playerTracks = [{ dir: 'preroll', mime: 'audio/mp4; codecs="mp4a.40.2"', segs: 5 }];` +
  `document.querySelector('video').addEventListener('ended', () => {
    document.getElementById('movie_player').classList.remove('ad-showing');
    window.__playerTracks = [{ dir: 'beeps', mime: 'audio/mp4; codecs="mp4a.40.2"', segs: 12 }];
    window.__main = true;
    __startPlayer();
  }, { once: true });`;

// Live stream like ardmediathek.de/live and its live sport events (checked 2026-12-13):
// hls.js-style fMP4, playhead ~2 h into a DVR window from 0, 1-3 s buffered ahead at the edge,
// segments arriving in real time. Seeked back 5 min, ARD's player buffered 40-80 s ahead.
// ?mode=growing (ARD): finite MediaSource duration = live edge, growing with every segment;
// ?mode=infinity: duration = Infinity, live seekable range (hls.js liveDurationInfinity).
const liveSetup = (url) =>
  `window.__playerTracks = [{ dir: 'beeps', mime: 'audio/mp4; codecs="mp4a.40.2"', segs: 11 }];` +
  'window.__playerAhead = 45; window.__playerBurst = 3; window.__playerOffset = 7200;' +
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

// Visible unstarted video iframe (no src, paused, readyState 0), like an unclicked YouTube embed.
const idleEmbedPage = () => `<!doctype html><html><head><meta charset="utf-8"><title>Mock idle embed</title></head>
<body style="margin:0;background:#111"><video width="615" height="345" style="width:615px;height:345px"></video></body></html>`;

// Like a podcast page embedding a hosted podcast player (cross-origin iframe, checked 2026-12-15):
// a plain <audio preload="metadata" src="…mp3"> fed straight from a file URL, no MediaSource.
// withvideo: idle video embed placed first (heartbeats first, like YouTube + Podigee on derStandard.at).
// withmse: buffered MSE video iframe alongside the podcast player.
const podcastPage = (port, cdn, { withvideo = false, withmse = false } = {}) => `<!doctype html><html><head><meta charset="utf-8"><title>Mock podcast episode</title></head>
<body>${withvideo ? `<iframe src="http://${PLAYER_HOST}:${port}/idle-embed" width="615" height="345" allow="autoplay; fullscreen" allowfullscreen style="border:0"></iframe>\n` : ''}${withmse ? `<iframe src="http://${PLAYER_HOST}:${port}/player" width="615" height="345" allow="autoplay; fullscreen" allowfullscreen style="border:0"></iframe>\n` : ''}<iframe src="http://${PLAYER_HOST}:${port}/podcast-player${cdn ? `?${cdn}` : ''}" width="700" height="250" allow="autoplay; fullscreen" allowfullscreen style="border:0"></iframe>
</body></html>`;
const podcastPlayerPage = (cdnPort, mp3, { lazy = false } = {}) => {
  const src = cdnPort ? '/episode-redirect' : mp3?.startsWith('slow.') ? `/episode-${mp3}` : mp3 === 'long' ? '/episode-long.mp3' : mp3 ? '/episode.mp3' : '/episode.wav';
  return lazy
    ? `<!doctype html><html><head><meta charset="utf-8"><title>Mock podcast player</title></head>
<body><audio controls preload="metadata"></audio>
<script>window.__loadAudio = () => { const a = document.querySelector('audio'); a.src = ${JSON.stringify(src)}; };</script></body></html>`
    : `<!doctype html><html><head><meta charset="utf-8"><title>Mock podcast player</title></head>
<body><audio controls preload="metadata" src="${src}"></audio></body></html>`;
};

// 20 s of a 440 Hz tone, 16 kHz mono 16-bit WAV: the plain audio file behind /podcast-player.
function toneWav(sec = 20, rate = 16000) {
  const n = sec * rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) buf.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  return buf;
}

const AUDIO_TYPES = { mp3: 'audio/mpeg', m4a: 'audio/mp4', opus: 'audio/ogg', ogg: 'audio/ogg', wav: 'audio/wav' };

// The same beeps as podcast-long.mp3 (1 s at 5 s, 15 s ... 145 s), uncompressed.
function beepsWav() {
  const buf = toneWav(150);
  for (let i = 0; i < 150 * 16000; i += 1) if (Math.floor(i / 16000) % 10 !== 5) buf.writeInt16LE(0, 44 + i * 2);
  return buf;
}

// Mock site + fake ASR server /health (README "WebSocket / HTTP protocol").
export async function startMockServer() {
  const slow = Object.assign(new EventEmitter(), {
    downloads: 0,
    fraction: 1,
    upTo(fraction) { slow.fraction = fraction; slow.emit('more'); }
  });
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
    if (url.pathname === '/manual') return send(200, 'text/html', manualPage());
    if (url.pathname === '/chunked') return send(200, 'text/html', playerPage('Mock chunked video', chunkedSetup(url)));
    if (url.pathname === '/preroll') return send(200, 'text/html', playerPage('Mock video with a pre-roll ad', prerollSetup()));
    if (url.pathname === '/live') return send(200, 'text/html', playerPage('Mock Mediathek live', liveSetup(url)));
    if (url.pathname === '/lazy') return send(200, 'text/html', lazyPlayerPage());
    if (url.pathname === '/embed') return send(200, 'text/html', embedPage(server.address().port));
    if (url.pathname === '/idle-embed') return send(200, 'text/html', idleEmbedPage());
    if (url.pathname === '/podcast') {
      const p = [];
      if (url.searchParams.has('cdn')) p.push('cdn');
      else if (url.searchParams.has('mp3')) p.push('mp3');
      else if (url.searchParams.has('mp3long')) p.push('mp3long');
      else if (url.searchParams.has('slow')) p.push(`slow=${url.searchParams.get('slow')}`);
      if (url.searchParams.has('lazy')) p.push('lazy');
      return send(200, 'text/html', podcastPage(server.address().port, p.join('&'), {
        withvideo: url.searchParams.has('withvideo'),
        withmse: url.searchParams.has('withmse')
      }));
    }
    if (url.pathname === '/podcast-player') return send(200, 'text/html', podcastPlayerPage(url.searchParams.has('cdn') ? server.address().port : 0, url.searchParams.has('mp3') ? 'short' : url.searchParams.has('mp3long') ? 'long' : url.searchParams.has('slow') ? `slow.${url.searchParams.get('slow')}` : '', { lazy: url.searchParams.has('lazy') }));
    if (url.pathname === '/episode-redirect') {
      res.writeHead(302, { location: `http://${AUDIO_HOST}:${server.address().port}/episode-nocors.wav` });
      return res.end();
    }
    if (url.pathname === '/episode-nocors.wav') { // like most podcast CDNs: no CORS headers
      res.writeHead(200, { 'content-type': 'audio/wav' });
      return res.end(toneWav());
    }
    // Like a real podcast host: honours Range, so the <audio> element is seekable.
    const sendRanged = (file, type = 'audio/mpeg') => {
      const body = Buffer.isBuffer(file) ? file : fs.readFileSync(path.join(FIXTURES, file));
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (!m) {
        res.writeHead(200, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': body.length, 'access-control-allow-origin': '*' });
        return res.end(body);
      }
      const start = m[1] ? Number(m[1]) : Math.max(0, body.length - Number(m[2]));
      const end = m[1] && m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
      res.writeHead(206, { 'content-type': type, 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${body.length}`, 'content-length': end - start + 1, 'access-control-allow-origin': '*' });
      return res.end(body.subarray(start, end + 1));
    };
    // podcast-long in any format. The extension's full download (no Range) only gets the first
    // `slow.upTo(fraction)` of the file; Range requests (the player's) are served at once.
    if (url.pathname.startsWith('/episode-slow.')) {
      const ext = url.pathname.split('.').pop();
      const body = ext === 'wav' ? beepsWav() : fs.readFileSync(path.join(FIXTURES, `podcast-long.${ext}`));
      if (req.headers.range) return sendRanged(body, AUDIO_TYPES[ext]);
      slow.downloads += 1;
      res.writeHead(200, { 'content-type': AUDIO_TYPES[ext], 'content-length': body.length, 'access-control-allow-origin': '*' });
      let sent = 0;
      const pump = () => {
        const to = Math.floor(body.length * slow.fraction);
        if (to > sent) res.write(body.subarray(sent, to));
        sent = Math.max(sent, to);
        if (sent < body.length) return;
        slow.off('more', pump);
        res.end();
      };
      slow.on('more', pump);
      res.on('close', () => slow.off('more', pump));
      return pump();
    }
    if (url.pathname === '/episode-long.mp3') return sendRanged('podcast-long.mp3');
    if (url.pathname === '/episode.mp3') return sendRanged('podcast.mp3');
    if (url.pathname === '/episode.wav') return send(200, 'audio/wav', toneWav());
    if (url.pathname.startsWith('/fixtures/')) {
      const file = path.join(FIXTURES, path.normalize(url.pathname.slice('/fixtures/'.length)));
      if (file.startsWith(FIXTURES) && fs.existsSync(file)) {
        return send(200, file.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment', fs.readFileSync(file));
      }
    }
    send(404, 'text/plain', 'not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, slow, port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}

// Copy of extension/ whose manifest pre-grants `hosts` (stands in for an accepted
// "Enable Buffer for this site" prompt). The real manifest is never touched.
export function extensionCopyGranting(hosts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-ext-'));
  fs.cpSync(EXTENSION_DIR, dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions.push(...hosts.map((h) => `http://${h}/*`));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return dir;
}

export async function launchWithExtension(extDir, { extraArgs = [], ignoreDefaultArgs = [] } = {}) {
  const browser = await puppeteer.launch({
    headless: true, // new headless: extensions supported
    pipe: true,
    enableExtensions: [extDir],
    defaultViewport: { width: 1280, height: 800 },
    ...(ignoreDefaultArgs.length ? { ignoreDefaultArgs } : {}),
    args: [
      `--host-resolver-rules=MAP ${SITE_HOST} 127.0.0.1, MAP ${PLAYER_HOST} 127.0.0.1, MAP ${AUDIO_HOST} 127.0.0.1`,
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1280,800',
      ...extraArgs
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
  // The tests read English text; both defaults otherwise follow this machine's language.
  await patchSettings(worker, { uiLang: 'en', wordTargetLang: 'en' });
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

export const BEEPS = [
  { n: 1, sec: 3.0, hz: 500 },
  { n: 2, sec: 7.5, hz: 900 },
  { n: 3, sec: 12.5, hz: 1300 },
  { n: 4, sec: 18.5, hz: 1700 }
];
// The pre-roll ad's tones (fixtures/preroll), heard as "ad 1" / "ad 2".
export const AD_TONES = [
  { n: 1, sec: 1.5, hz: 2100 },
  { n: 2, sec: 4.5, hz: 2500 }
];
// The overlay shows ASR cues CUE_LEAD_IN_SEC (0.30 s) before speech on purpose; the
// sampler polls every ~50 ms. Anything earlier than this is a timing bug.
export const EARLIEST = -0.4;
export const LATEST = 1.0;
const RATE = 16000;

// Fake ASR server on the mock site's /ws (README "WebSocket / HTTP protocol"): hears each beep
// in the streamed PCM, names it by its pitch and stamps it with the native servers' timeline
// math (TranscriberSession.swift sampleToTimeSec + mediaSync/seek/reset rules).

export function attachFakeAsr(httpServer) {
  const log = [];
  const heard = new Set(); // 100 ms bins of media time the received audio covers
  const asr = { log, heard, say: null, close: () => wss.close() }; // say(startSec): another text for the cue there
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  wss.on('connection', (ws) => {
    const s = { total: 0, base: null, baseSample: 0, rate: 1, paused: false, tone: null, quiet: 0, frame: [], id: 0 };
    const send = (o) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(o));
    // TranscriberSession.swift sampleToTimeSec / subdat_server.c session_sample_to_sec
    const toSec = (sample) =>
      s.base === null ? sample / RATE : Math.max(0, s.base + ((sample - s.baseSample) / RATE) * s.rate);
    const finishTone = () => {
      const t = s.tone;
      s.tone = null;
      if (!t || t.n < RATE * 0.1) return;
      const hz = t.zc / 2 / (t.n / RATE);
      const rms = Math.round(Math.sqrt(t.sq / t.n) * 10000) / 10000;
      const beep = [...BEEPS, ...AD_TONES].reduce((a, b) => (Math.abs(b.hz - hz) < Math.abs(a.hz - hz) ? b : a));
      const startSec = Math.round(t.startSec * 1000) / 1000;
      const endSec = Math.round(toSec(t.endSample) * 1000) / 1000;
      const text = asr.say?.(startSec) || `${AD_TONES.includes(beep) ? 'ad' : 'beep'} ${beep.n}`;
      log.push({ heard: text, hz: Math.round(hz), rms, startSec, endSec });
      send({
        type: 'subtitle', id: ++s.id, text, confirmedText: text, liveText: '', tier: 'studio', modelTier: 'mock',
        isFinal: true, startSec, endSec, speakerId: 0, latencyMs: 1, audioSec: t.n / RATE,
        words: [
          { text: text.split(' ')[0], start: startSec, end: startSec + 0.2, speakerId: 0 },
          { text: String(beep.n), start: startSec + 0.2, end: endSec, speakerId: 0 }
        ]
      });
    };
    const onFrame = (samples, startSample) => {
      heard.add(Math.floor(toSec(startSample) * 10));
      let sq = 0;
      for (const v of samples) sq += v * v;
      const loud = Math.sqrt(sq / samples.length) > 0.05;
      if (loud) {
        if (!s.tone) s.tone = { startSec: toSec(startSample), endSample: 0, n: 0, zc: 0, prev: 0, sq: 0 };
        for (const v of samples) {
          if ((v >= 0) !== (s.tone.prev >= 0)) s.tone.zc += 1;
          s.tone.prev = v;
        }
        s.tone.sq += sq;
        s.tone.n += samples.length;
        s.tone.endSample = startSample + samples.length;
        s.quiet = 0;
      } else if (s.tone && ++s.quiet >= 5) {
        finishTone();
      }
    };
    send({ type: 'ready', backend: 'mock', engine: 'mock', model: 'mock', qualityMode: 'nano' });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        for (let i = 0; i + 1 < data.length; i += 2) {
          s.frame.push(data.readInt16LE(i) / 32768);
          if (s.frame.length === 160) {
            onFrame(s.frame, s.total + 1 - 160);
            s.frame = [];
          }
          s.total += 1;
        }
        return;
      }
      const msg = JSON.parse(String(data));
      msg.receivedSec = +(s.total / RATE).toFixed(2); // audio received so far
      if (msg.type !== 'config') log.push(msg);
      if (msg.type === 'flush') {
        finishTone();
        send({ type: 'flushed' });
      } else if (msg.type === 'seek') {
        s.tone = null; // the window is dropped, not committed
        s.base = Math.max(0, msg.currentTime);
        s.baseSample = s.total;
      } else if (msg.type === 'reset') {
        Object.assign(s, { total: 0, base: null, baseSample: 0, rate: 1, paused: false, tone: null, frame: [] });
      } else if (msg.type === 'mediaSync' && !Number.isFinite(msg.playheadSec)) {
        const rate = Number.isFinite(msg.playbackRate) ? Math.max(0.25, Math.min(4, msg.playbackRate)) : s.rate;
        const t = Number.isFinite(msg.currentTime) ? Math.max(0, msg.currentTime) : null;
        if (t !== null && s.base !== null) msg.driftSec = +(toSec(s.total) - t).toFixed(4);
        const reanchor = msg.paused || s.base === null || s.paused || Math.abs(rate - s.rate) > 0.01 ||
          (t !== null && Math.abs(toSec(s.total) - t) > 0.6);
        s.paused = Boolean(msg.paused);
        s.rate = rate;
        if (t !== null && reanchor) {
          s.base = t;
          s.baseSample = s.total;
        }
      }
    });
  });
  return asr;
}

export const session = (worker) =>
  worker.evaluate(() => chrome.storage.session.get(['captureState', 'captureMode', 'transcript', 'lastError']));

// Clicks the popup's main button once it reads `label`, then waits for `mode` to be capturing.
export async function clickPopup(ctx, label, mode) {
  await ctx.page.bringToFront();
  const popup = await openPopup(ctx.browser, ctx.worker);
  try {
    const text = () => popup.$eval('#toggle-btn', (b) => b.textContent.trim());
    await waitFor(async () => (await text()) === label, `popup "${label}"`, 15000).catch(async (err) => {
      throw new Error(`${err.message}; toggle="${await text()}"`);
    });
    await popup.click('#toggle-btn');
    await waitFor(async () => {
      const s = await session(ctx.worker);
      return mode ? s.captureState === 'capturing' && s.captureMode === mode : s.captureState === 'idle';
    }, `session ${mode || 'idle'}`);
  } finally {
    await popup.close();
  }
}

// Plays from where the video is and records, for each beep, the video time at which its
// cue first shows in any overlay caption box (closed shadow roots, read through CDP pierce).
// period (s): the beeps repeat (looping live fixture); keys are then "<beep>@<loop>".
// A pre-roll ad's cue ("ad <n>") is recorded as "ad<n>".
export async function measure(page, untilSec, { period = 0 } = {}) {
  const cdp = await page.createCDPSession();
  const firstSeen = {};
  let roots = [];
  let rootsAt = 0;
  const findRoots = async () => {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const found = [];
    const walk = (node) => {
      if (node.nodeName === '#document-fragment' && node.shadowRootType === 'closed') found.push(node);
      for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) walk(child);
    };
    walk(root);
    roots = await Promise.all(
      found.map(async (n) => (await cdp.send('DOM.resolveNode', { backendNodeId: n.backendNodeId })).object.objectId)
    );
    rootsAt = Date.now();
  };
  try {
    await page.evaluate(() => document.querySelector('video').play());
    const deadline = Date.now() + (untilSec + 20) * 1000;
    while (Date.now() < deadline) {
      if (Date.now() - rootsAt > 500) await findRoots();
      let t = null;
      const texts = [];
      for (const objectId of roots) {
        const { result } = await cdp
          .send('Runtime.callFunctionOn', {
            objectId,
            returnByValue: true,
            functionDeclaration: `function () {
              const box = this.querySelector('.caption-box');
              const connected = this.host.isConnected;
              return { t: document.querySelector('video').currentTime, connected, text: box && connected ? box.textContent : '' };
            }`
          })
          .catch(() => ({ result: { value: null } }));
        if (result.value) {
          t = result.value.t;
          texts.push(result.value.text);
        }
        if (!result.value?.connected) {
          rootsAt = 0; // the overlay host was replaced: look again next round
          firstSeen.hostSwaps = (firstSeen.hostSwaps || 0) + 1;
        }
      }
      if (t === null) t = await page.evaluate(() => document.querySelector('video').currentTime);
      for (const m of texts.join(' ').matchAll(/\b(beep|ad) (\d)/g)) {
        const n = m[2];
        const key = m[1] === 'ad' ? `ad${n}` : period ? `${n}@${Math.round((t - BEEPS[n - 1].sec) / period)}` : n;
        if (!(key in firstSeen)) firstSeen[key] = +t.toFixed(2);
      }
      if (t >= untilSec) break;
      await new Promise((r) => setTimeout(r, 40));
    }
  } finally {
    await cdp.detach();
  }
  return firstSeen;
}
