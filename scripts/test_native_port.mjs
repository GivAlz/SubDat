// Self-check: native-host.sh port handshake (free, foreign-occupied, subdat-occupied,
// early exit) and service-worker.js ensureNativeServer / effectiveServerUrl.
// Run: node scripts/test_native_port.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const NATIVE_HOST = path.join(ROOT, 'scripts/native-host.sh');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function startHttp(handler, port = 0) {
  return new Promise((resolve, reject) => {
    const s = http.createServer(handler);
    s.on('error', reject);
    s.listen(port, '127.0.0.1', () => {
      resolve({ port: s.address().port, close: () => new Promise((r) => s.close(r)) });
    });
  });
}

function readNativeFrame(stream, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for native frame (got ${buf.length} bytes)`));
    }, timeoutMs);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length >= 4 + len) {
          cleanup();
          resolve(JSON.parse(buf.subarray(4, 4 + len).toString('utf8')));
        }
      }
    };
    const onEnd = () => {
      cleanup();
      resolve(null);
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('end', onEnd);
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
  });
}

function waitExit(child, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(child.exitCode);
    const timer = setTimeout(() => reject(new Error('child did not exit in time')), timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

// Stub server mimicking subdat's preferred-port + fallback-to-0 + SUBDAT_PORT_FILE contract.
function makeStubServer(dir, opts = {}) {
  const script = path.join(dir, 'stub-server.mjs');
  const marker = path.join(dir, 'spawned');
  const tokenInfo = path.join(dir, 'token-info.json');
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
if (process.env.SUBDAT_TOKEN_FILE) {
  const st = fs.statSync(process.env.SUBDAT_TOKEN_FILE);
  fs.writeFileSync(${JSON.stringify(tokenInfo)}, JSON.stringify({
    path: process.env.SUBDAT_TOKEN_FILE,
    mode: st.mode & 0o777,
    value: fs.readFileSync(process.env.SUBDAT_TOKEN_FILE, 'utf8').trim()
  }));
}
if (${Boolean(opts.failEarly)}) process.exit(1);
const args = process.argv.slice(2);
const idx = args.indexOf('--port');
const preferred = idx >= 0 ? Number(args[idx + 1]) : 8765;
const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, backend: 'cohere-stub' }));
});
const onListen = () => {
  const port = srv.address().port;
  const pf = process.env.SUBDAT_PORT_FILE;
  if (pf) {
    fs.writeFileSync(pf + '.tmp', port + '\\n');
    fs.renameSync(pf + '.tmp', pf);
  }
};
srv.once('error', (err) => {
  if (err.code === 'EADDRINUSE' && process.env.SUBDAT_PORT_FILE && preferred !== 0) {
    srv.listen(0, '127.0.0.1', onListen);
  } else {
    process.exit(1);
  }
});
srv.listen(preferred, '127.0.0.1', onListen);
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`,
    { mode: 0o755 }
  );
  return { script, marker, tokenInfo };
}

function runHost(port, startServer, tmpDir) {
  return spawn(NATIVE_HOST, [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, TMPDIR: tmpDir, SUBDAT_PORT: String(port), SUBDAT_START_SERVER: startServer }
  });
}

// 1. Free preferred port -> binds preferred port, sends framed {"port": P, "token": "..."},
//    passes 0600 SUBDAT_TOKEN_FILE matching token, stops child and deletes token file on EOF.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-test-'));
  try {
    const p = await freePort();
    const { script, marker, tokenInfo } = makeStubServer(dir);
    const host = runHost(p, script, dir);
    const msg = await readNativeFrame(host.stdout);
    assert.equal(msg.port, p);
    assert.match(msg.token, /^[0-9a-f]{32}$/);
    assert.ok(fs.existsSync(marker));
    const ti = JSON.parse(fs.readFileSync(tokenInfo, 'utf8'));
    assert.equal(ti.mode, 0o600);
    assert.equal(ti.value, msg.token);
    const stubPid = Number(fs.readFileSync(marker, 'utf8'));
    host.stdin.end();
    await waitExit(host);
    // Give SIGTERM a moment to reap the stub.
    await new Promise((r) => setTimeout(r, 150));
    assert.throws(() => process.kill(stubPid, 0));
    assert.ok(!fs.existsSync(ti.path));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 2. Foreign HTTP server on preferred port (even returning 200 JSON) -> falls back to ephemeral port.
for (const status of [200, 404]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-test-'));
  const foreign = await startHttp((req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(status === 200 ? '{"status":"ok"}' : '{"error":"nope"}');
  });
  try {
    const { script, marker } = makeStubServer(dir);
    const host = runHost(foreign.port, script, dir);
    const msg = await readNativeFrame(host.stdout);
    assert.ok(msg && Number.isInteger(msg.port) && msg.port !== foreign.port && msg.port >= 1 && msg.port <= 65535);
    assert.match(msg.token, /^[0-9a-f]{32}$/);
    assert.ok(fs.existsSync(marker));
    const r = await fetch(`http://127.0.0.1:${msg.port}/health`).then((x) => x.json());
    assert.equal(r.backend, 'cohere-stub');
    host.stdin.end();
    await waitExit(host);
  } finally {
    await foreign.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 3. Existing subdat server on preferred port -> reuses it without spawning stub or killing it.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-test-'));
  const existing = await startHttp((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, backend: 'cohere-metal' }));
  });
  try {
    const { script, marker } = makeStubServer(dir);
    const host = runHost(existing.port, script, dir);
    const msg = await readNativeFrame(host.stdout);
    assert.deepEqual(msg, { port: existing.port });
    assert.ok(!fs.existsSync(marker));
    host.stdin.end();
    await waitExit(host);
    // Existing server must still be alive.
    const r = await fetch(`http://127.0.0.1:${existing.port}/health`).then((x) => x.json());
    assert.equal(r.backend, 'cohere-metal');
  } finally {
    await existing.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 4. Server exits before writing port file -> host exits without emitting a frame.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-test-'));
  try {
    const p = await freePort();
    const { script } = makeStubServer(dir, { failEarly: true });
    const host = runHost(p, script, dir);
    const [msg] = await Promise.all([readNativeFrame(host.stdout), waitExit(host)]);
    assert.equal(msg, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 5. service-worker.js: ensureNativeServer + effectiveServerUrl handshake & disconnect.
{
  const src = fs.readFileSync(path.join(ROOT, 'extension/background/service-worker.js'), 'utf8');
  const start = src.indexOf('let nativeServerPort = null;');
  const end = src.indexOf('async function hasOffscreenDocument()');
  assert.ok(start > 0 && end > start, 'could not slice native server block');
  const snippet = src.slice(start, end);

  const ports = [];
  const ctx = vm.createContext({
    setTimeout,
    clearTimeout,
    DEFAULT_SETTINGS: { serverUrl: 'http://127.0.0.1:8765' },
    NATIVE_HOST_NAME: 'com.subdat.server',
    SERVER_IDLE_ALARM_NAME: 'idle',
    SERVER_IDLE_MINUTES: 15,
    i18n: { t: (k) => k },
    getSession: async () => ({ captureState: 'idle' }),
    chrome: {
      alarms: { create: async () => {} },
      runtime: {
        lastError: null,
        connectNative: () => {
          const msgListeners = [];
          const discListeners = [];
          const port = {
            onMessage: { addListener: (fn) => msgListeners.push(fn) },
            onDisconnect: { addListener: (fn) => discListeners.push(fn) },
            disconnect: () => { port.disconnected = true; },
            emitMessage: (m) => msgListeners.forEach((fn) => fn(m)),
            emitDisconnect: () => discListeners.forEach((fn) => fn())
          };
          ports.push(port);
          return port;
        }
      }
    }
  });
  vm.runInContext(
    snippet + ';this.ensureNativeServer=ensureNativeServer;this.effectiveServerUrl=effectiveServerUrl;this.usesNativeServerUrl=usesNativeServerUrl;this.getToken=()=>nativeServerToken;this.handleServerIdleAlarm=handleServerIdleAlarm;',
    ctx
  );

  // Concurrent calls share one connectNative and resolve when {"port": 54321, "token": ...} arrives.
  const p1 = ctx.ensureNativeServer();
  const p2 = ctx.ensureNativeServer();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ports.length, 1);
  ports[0].emitMessage({ port: 54321, token: 'deadbeef' });
  assert.deepEqual({ ...(await p1) }, { ok: true, url: 'http://127.0.0.1:54321' });
  assert.deepEqual({ ...(await p2) }, { ok: true, url: 'http://127.0.0.1:54321' });
  assert.equal(ctx.effectiveServerUrl('http://127.0.0.1:8765'), 'http://127.0.0.1:54321');
  assert.equal(ctx.effectiveServerUrl(''), 'http://127.0.0.1:54321');
  assert.equal(ctx.effectiveServerUrl('http://127.0.0.1:9999'), 'http://127.0.0.1:9999');
  assert.equal(ctx.usesNativeServerUrl('http://127.0.0.1:8765'), true);
  assert.equal(ctx.usesNativeServerUrl('http://127.0.0.1:9999'), false);
  assert.equal(ctx.getToken(), 'deadbeef');

  // Disconnect clears nativeServerUrl and token back to default.
  ports[0].emitDisconnect();
  assert.equal(ctx.effectiveServerUrl('http://127.0.0.1:8765'), 'http://127.0.0.1:8765');
  assert.equal(ctx.getToken(), null);

  // Disconnect before ready fails cleanly.
  const p3 = ctx.ensureNativeServer();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ports.length, 2);
  ctx.chrome.runtime.lastError = { message: 'Specified native messaging host not found.' };
  ports[1].emitDisconnect();
  assert.deepEqual({ ...(await p3) }, { ok: false, error: 'Specified native messaging host not found.' });
}

console.log('ok');
