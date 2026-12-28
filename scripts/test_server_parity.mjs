// The Swift server (server/mac) and the C server (server/other) must behave the same: same cuts,
// same words, same word times. Sends the same audio and messages to both and compares (macOS).
// Start both on free ports (never the user's 8765), e.g.:
//   server/mac/.build/release/subdat-mac --port 18765 --nano-only --no-diarization
//   server/other/subdat-server-metal -d <nano weights> --port 18766 --nano-only --no-diarization
// Run: node scripts/test_server_parity.mjs [swiftPort=18765] [cPort=18766]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ports = [process.argv[2] || '18765', process.argv[3] || '18766'];
const SEC = 32000; // bytes per second of 16 kHz PCM16
const FRAME = 3200;

function speak(text, voice) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subdat-parity-'));
  execFileSync('say', [...(voice ? ['-v', voice] : []), '-r', '175', '-o', path.join(dir, 'a.aiff'), text]);
  execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', path.join(dir, 'a.aiff'), path.join(dir, 'a.wav')]);
  const wav = fs.readFileSync(path.join(dir, 'a.wav'));
  fs.rmSync(dir, { recursive: true });
  const at = wav.indexOf('data');
  return wav.subarray(at + 8, at + 8 + wav.readUInt32LE(at + 4));
}

const story = 'Yesterday morning my brother called me from the train station because he had missed the early connection to Milan, and he wanted to know whether I could drive him to the airport before lunch. I told him that the traffic around the ring road is usually terrible on Fridays, but he insisted that a taxi would cost far too much money for such a short distance. So I grabbed my keys, checked the fuel gauge, and left the house without even finishing my coffee. When I finally arrived at the station he was sitting on a bench reading a newspaper, completely relaxed, as if nothing had happened at all. We loaded his heavy suitcase into the trunk and drove slowly through the narrow streets of the old town.';
const nonstop = speak(story);
// No full stops, so no pauses either: longer than the live window, which must slide.
const runOn = speak(story.replaceAll('. ', ' and ').replaceAll(',', ''));
const pauses = speak('The meeting starts at nine. [[slnc 900]] Please bring the green folder and your notes. [[slnc 1500]] We will talk about the budget first, then about the new office, and after lunch about the plan for next year. [[slnc 2600]] Nobody has to stay longer than five. [[slnc 900]] See you all tomorrow.');

// Written without spaces, with characters the C engine has no time for (馆, 讨, 塔).
const zh = '今天早上，我和朋友一起去了北京大学的图书馆。我们借了三本关于历史的书，然后在附近的咖啡馆讨论了两个小时。下午天气突然变了，开始下起大雨，我们只好坐地铁回家。';
const ja = '今日は朝から雨が降っていたので、家で本を読みながらコーヒーを飲みました。東京スカイツリーは、とても高い電波塔です。毎年たくさんの観光客が訪れます。';
const unspaced = {
  zh: { said: zh, pcm: speak(zh, 'Tingting') },
  ja: { said: ja, pcm: speak(ja, 'Kyoko') }
};
const studio = (pcm) => async ({ send, audio }) => { send({ type: 'config', studioMode: true, studioChunkSec: 10 }); audio(pcm); };

// Each scenario drives one connection: audio(bytes) sends 100 ms frames, sync() a mediaSync.
const scenarios = {
  'buffer mode after a seek': async ({ send, audio }) => {
    send({ type: 'config', studioMode: true, studioChunkSec: 10 });
    send({ type: 'mediaSync', playheadSec: 100 });
    send({ type: 'seek', currentTime: 100 });
    audio(nonstop);
  },
  'live, speech with pauses': async ({ audio }) => audio(pauses),
  'live, no pauses': async ({ audio }) => audio(runOn),
  // The video element's clock wobbles against the audio: it must not move the word times.
  'live, wobbling video clock': async ({ sync, audio }) => {
    sync(0);
    for (let o = 0, i = 0; o < pauses.length; o += SEC, i++) {
      if (i) sync(o / SEC + 0.25 * Math.sin(i * 17));
      audio(pauses.subarray(o, o + SEC));
    }
  },
  'live, viewer pauses mid-speech': async ({ sync, audio }) => {
    sync(0);
    audio(nonstop.subarray(0, 6.3 * SEC));
    sync(6.3, { paused: true });
    audio(new Uint8Array(4 * FRAME)); // a paused tab may still send a little silence: not part of the video
    sync(6.3);
    audio(nonstop.subarray(6.3 * SEC, 16 * SEC));
  }
};

for (const [lang, { pcm }] of Object.entries(unspaced)) {
  for (const language of [lang, 'auto']) {
    scenarios[`${lang} (${language}), live`] = Object.assign(async ({ audio }) => audio(pcm), { language, said: lang });
    scenarios[`${lang} (${language}), buffer mode`] = Object.assign(studio(pcm), { language, said: lang });
  }
}

async function run(port, scenario) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const out = { finals: [], partials: 0, errors: [] };
  let flushed;
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === 'flushed') flushed();
    else if (m.type === 'error') out.errors.push(m.message);
    else if (m.type === 'subtitle') m.isFinal ? out.finals.push(m) : out.partials++;
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error(`no server on ${port}`)); });
  const send = (m) => ws.send(JSON.stringify(m));
  // the settings the extension sends (extension/offscreen/offscreen.js)
  send({ type: 'config', language: scenario.language || 'en', mode: 'clean', qualityMode: 'nano', studioMode: false, stepMs: 250, longStepMs: 1200, tailWindowSec: 3.5, silenceCommitMs: 650, maxWindowSec: 30, silenceThreshold: 0.008, scriptFilter: true });
  send({ type: 'reset' });
  await scenario({
    send,
    sync: (t, extra = {}) => send({ type: 'mediaSync', currentTime: t, playbackRate: 1, paused: false, ...extra }),
    audio: (pcm) => { for (let o = 0; o < pcm.length; o += FRAME) ws.send(pcm.subarray(o, Math.min(o + FRAME, pcm.length))); }
  });
  await new Promise((r) => { flushed = r; send({ type: 'flush' }); });
  ws.close();
  return out;
}

const norm = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
const wordsOf = (r) => r.finals.flatMap((f) => f.words).map((w) => ({ ...w, norm: norm(w.text) })).filter((w) => w.norm);
// Chinese and Japanese: the servers may group characters differently, so compare character by character.
const charsOf = (r) => wordsOf(r).flatMap((w) => [...w.norm].map((c, i, all) => ({ norm: c, start: w.start + ((w.end - w.start) * i) / all.length })));
// Longest common subsequence of two word lists, as pairs.
function align(a, b) {
  const L = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i][j] = a[i].norm === b[j].norm ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const pairs = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i].norm === b[j].norm) pairs.push([a[i++], b[j++]]);
    else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
  }
  return pairs;
}
function compare(a, b, units = wordsOf) {
  const wa = units(a), wb = units(b), pairs = align(wa, wb);
  const shifts = pairs.map(([x, y]) => Math.abs(x.start - y.start)).sort((x, y) => x - y);
  return {
    differ: Math.max(wa.length, wb.length) - pairs.length,
    words: wa.length,
    median: shifts[shifts.length >> 1] ?? Infinity,
    p95: shifts[Math.floor(shifts.length * 0.95)] ?? Infinity
  };
}

const cuts = (r) => r.finals.map((f) => `${f.startSec.toFixed(1)}-${f.endSec.toFixed(1)}`).join(' ');
let failed = 0;
const plain = {};
for (const [name, scenario] of Object.entries(scenarios)) {
  const [s, c] = [await run(ports[0], scenario), await run(ports[1], scenario)];
  const d = compare(s, c, scenario.said ? charsOf : wordsOf), problems = [];
  if (scenario.said) {
    const { said } = unspaced[scenario.said], count = (t, re) => (t.match(re) || []).length;
    for (const [server, r] of [['swift', s], ['c', c]]) {
      const heard = r.finals.map((f) => f.text).join('');
      const lost = [...'馆讨塔'].filter((x) => count(heard, new RegExp(x, 'g')) < count(said, new RegExp(x, 'g')));
      if (lost.length) problems.push(`${server} lost ${lost.join(' ')}`);
      if (count(heard, /。/g) < count(said, /。/g) - 1) problems.push(`${server} lost punctuation`);
      if (/[\u3040-\u9fff] [\u3040-\u9fff]/.test(heard)) problems.push(`${server} put spaces between words`);
    }
  }
  if (s.errors.length || c.errors.length) problems.push(`errors: ${[...s.errors, ...c.errors].join('; ')}`);
  if (s.finals.length !== c.finals.length || s.finals.some((f, i) => Math.abs(f.endSec - c.finals[i].endSec) > 0.3)) problems.push('different cuts');
  if (d.differ > Math.max(1, d.words * 0.03)) problems.push(`${d.differ} of ${d.words} words differ`);
  // The C engine has no times for some Chinese and Japanese characters: the server estimates them.
  if (d.median > 0.03 || d.p95 > (scenario.said ? 0.25 : 0.15)) problems.push(`word times differ: median ${d.median.toFixed(2)} s, p95 ${d.p95.toFixed(2)} s`);
  if (Math.abs(s.partials - c.partials) > 3 + 0.5 * c.partials) problems.push('one server does far more live passes');
  if (name === 'live, speech with pauses') Object.assign(plain, { s, c });
  if (name === 'live, wobbling video clock') {
    for (const [server, r, p] of [['swift', s, plain.s], ['c', c, plain.c]]) {
      const w = compare(p, r);
      if (w.p95 > 0.05) problems.push(`${server}: the wobble moved word times (median ${w.median.toFixed(2)} s, p95 ${w.p95.toFixed(2)} s)`);
    }
  }
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${name}${problems.map((p) => `\n       ${p}`).join('')}`);
  if (problems.length || process.env.VERBOSE) console.log(`       swift: ${cuts(s)} (${s.partials} live updates)\n       c:     ${cuts(c)} (${c.partials} live updates)`);
  failed += problems.length > 0;
}
console.log(failed ? `SERVER-PARITY-FAILED (${failed} of ${Object.keys(scenarios).length})` : 'SERVER-PARITY-OK');
process.exit(failed ? 1 : 0);
