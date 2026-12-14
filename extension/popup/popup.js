/**
 * SubDat Popup UI controller.
 * All event handlers are registered cleanly via addEventListener (MV3 CSP).
 * Initiates tabCapture and overlay injection directly inside the button click
 * gesture so activeTab permissions apply cleanly.
 */

import { isDrmMediaKey, isDrmUrl } from '../background/subtitle-cache.js';
import { findPlayerFrameOrigins } from '../background/media-frame.js';
import { listWords, filterWords, filmsOf, toAnkiTsv, toMarkdown } from '../background/word-store.js';

const SPEAKER_COLORS = [
  '#FFFFFF',
  '#FDE047',
  '#67E8F9',
  '#FDA4AF',
  '#86EFAC',
  '#C4B5FD'
];

const MAX_TRANSCRIPT_ITEMS = 5000;
const SRT_MAX_LINES = 2;
const SRT_MAX_CHARS_PER_LINE = 42;
const SRT_MAX_CUE_DURATION_SEC = 6.0;
const SRT_MIN_CUE_DURATION_SEC = 2.0;
const SRT_LEAD_IN_SEC = 0.25;
const SRT_TAIL_HOLD_SEC = 0.55;
const SRT_MIN_GAP_SEC = 0.04;
const SRT_PAUSE_BREAK_SEC = 1.0;
const SRT_MIN_SENTENCE_BREAK_CHARS = 18;
const SRT_SPEAKER_SWITCH_DASH_SEC = 2.0;

const els = {
  serverPill: document.getElementById('server-pill'),
  tabs: Array.from(document.querySelectorAll('[role="tab"]')),
  tabPanels: Array.from(document.querySelectorAll('[role="tabpanel"]')),
  toggleBtn: document.getElementById('toggle-btn'),
  enableBufferBtn: document.getElementById('enable-buffer-btn'),
  lookaheadBtn: document.getElementById('lookahead-btn'),
  resyncLeadBtn: document.getElementById('resync-lead-btn'),
  cachePlayBtn: document.getElementById('cache-play-btn'),
  liveMeterRow: document.getElementById('live-meter-row'),
  meterLabel: document.getElementById('meter-label'),
  meterFill: document.getElementById('meter-fill'),
  latencyChip: document.getElementById('latency-chip'),
  mediaCacheStrip: document.getElementById('media-cache-strip'),
  mediaCacheInfo: document.getElementById('media-cache-info'),
  cachedReplayPill: document.getElementById('cached-replay-pill'),
  statusBanner: document.getElementById('status-banner'),
  errorBanner: document.getElementById('error-banner'),
  languageSelect: document.getElementById('language-select'),
  modeSelect: document.getElementById('mode-select'),
  qualitySelect: document.getElementById('quality-select'),
  qualityHint: document.getElementById('quality-hint'),
  stepSelect: document.getElementById('step-select'),
  linesRange: document.getElementById('lines-range'),
  linesValue: document.getElementById('lines-value'),
  fontRange: document.getElementById('font-range'),
  fontValue: document.getElementById('font-value'),
  opacityRange: document.getElementById('opacity-range'),
  opacityValue: document.getElementById('opacity-value'),
  scriptFilterToggle: document.getElementById('script-filter-toggle'),
  wordLookupToggle: document.getElementById('word-lookup-toggle'),
  wordAiToggle: document.getElementById('word-ai-toggle'),
  wordAiWarmUpToggle: document.getElementById('word-ai-warmup-toggle'),
  wordAiBackgroundToggle: document.getElementById('word-ai-background-toggle'),
  wordAiEngineSelect: document.getElementById('word-ai-engine-select'),
  wordAiLocalApi: document.getElementById('word-ai-local-api'),
  wordAiLocalUrl: document.getElementById('word-ai-local-url'),
  wordAiLocalModel: document.getElementById('word-ai-local-model'),
  wordAiGeminiKey: document.getElementById('word-ai-gemini-key'),
  wordAiGeminiModel: document.getElementById('word-ai-gemini-model'),
  wordAiTestStatus: document.getElementById('word-ai-test-status'),
  wordTargetSelect: document.getElementById('word-target-select'),
  serverUrl: document.getElementById('server-url'),
  recheckBtn: document.getElementById('recheck-btn'),
  drmExportNote: document.getElementById('drm-export-note'),
  transcriptBox: document.getElementById('transcript-box'),
  copyBtn: document.getElementById('copy-btn'),
  importSrtBtn: document.getElementById('import-srt-btn'),
  importSrtInput: document.getElementById('import-srt-input'),
  downloadSrtBtn: document.getElementById('download-srt-btn'),
  downloadBtn: document.getElementById('download-btn'),
  clearCacheBtn: document.getElementById('clear-cache-btn'),
  clearAllCacheBtn: document.getElementById('clear-all-cache-btn'),
  clearBtn: document.getElementById('clear-btn'),
  backendMeta: document.getElementById('backend-meta'),
  engineSelect: document.getElementById('engine-select'),
  engineChip: document.getElementById('engine-chip'),
  offlineSetupLink: document.getElementById('offline-setup-link')
};

let currentState = {
  settings: null,
  session: null,
  serverHealth: null,
  serverStatus: 'checking', // 'checking' | 'online' | 'offline'
  probedTab: {
    tabId: null,
    tabTitle: '',
    url: '',
    originPattern: null,
    hasHostPermission: false,
    mediaKey: null,
    duration: null,
    cachedCueCount: 0,
    coveredRanges: [],
    allImportedSrt: false,
    language: null,
    audioLanguage: null,
    audioLanguageLabel: '',
    sessionOnly: false,
    hasDrm: false,
    mseHookInstalled: false,
    mseAvailable: false,
    mseBufferedCount: 0
  }
};

function isWholeVideoCached(probed) {
  if (!probed || !probed.mediaKey || !(probed.cachedCueCount > 0)) return false;
  if (probed.allImportedSrt) return true;
  if (
    Number.isFinite(probed.duration) &&
    probed.duration > 0 &&
    Array.isArray(probed.coveredRanges) &&
    probed.coveredRanges.length > 0
  ) {
    let coveredSec = 0;
    let maxEnd = 0;
    for (let i = 0; i < probed.coveredRanges.length; i += 1) {
      const pair = probed.coveredRanges[i];
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const start = Math.max(0, Math.min(probed.duration, Number(pair[0])));
      const end = Math.max(start, Math.min(probed.duration, Number(pair[1])));
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      coveredSec += end - start;
      if (end > maxEnd) maxEnd = end;
    }
    return (
      (coveredSec >= Math.max(0, probed.duration - 12) || coveredSec / probed.duration >= 0.92) &&
      maxEnd >= probed.duration - 15
    );
  }
  return false;
}

function isNetflixUrl(urlString) {
  if (!urlString) return false;
  try {
    const host = new URL(urlString).hostname.toLowerCase().replace(/^www\./, '');
    return host === 'netflix.com' || host.endsWith('.netflix.com');
  } catch {
    return false;
  }
}

function isNetflixContext() {
  const session = currentState.session;
  const probed = currentState.probedTab;
  const isNetflixKey = (key) => typeof key === 'string' && key.toLowerCase().startsWith('netflix:');
  return Boolean(
    isNetflixUrl(probed?.url) ||
    isNetflixKey(probed?.mediaKey) ||
    isNetflixKey(session?.activeMediaKey) ||
    isNetflixUrl(session?.lookaheadUrl)
  );
}

function setActiveTab(tabId, moveFocus = false) {
  for (const tab of els.tabs) {
    const selected = tab.id === tabId;
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
    if (selected && moveFocus) {
      tab.focus();
    }
  }
  const activeTab = els.tabs.find((t) => t.id === tabId);
  const panelId = activeTab?.getAttribute('aria-controls');
  for (const panel of els.tabPanels) {
    panel.hidden = panel.id !== panelId;
  }
}

function initTabs() {
  for (let i = 0; i < els.tabs.length; i += 1) {
    const tab = els.tabs[i];
    tab.addEventListener('click', () => {
      setActiveTab(tab.id, false);
    });
    tab.addEventListener('keydown', (event) => {
      let nextIdx = -1;
      if (event.key === 'ArrowRight') nextIdx = (i + 1) % els.tabs.length;
      else if (event.key === 'ArrowLeft') nextIdx = (i - 1 + els.tabs.length) % els.tabs.length;
      else if (event.key === 'Home') nextIdx = 0;
      else if (event.key === 'End') nextIdx = els.tabs.length - 1;
      if (nextIdx >= 0) {
        event.preventDefault();
        setActiveTab(els.tabs[nextIdx].id, true);
      }
    });
  }
}

// Words tab: saved words list + export (Anki TSV / Markdown) + deferred AI notes (word-ai.js).
const wordsEl = (id) => document.getElementById(id);
const wordAi = globalThis.__subdatWordAi;
// Writes go through the service worker, the only writer of savedWords (word-store.js WORDS_UPDATE_OPS).
const wordsUpdate = async (op, ...args) => (await chrome.runtime.sendMessage({ type: 'WORDS_UPDATE', op, args }))?.result;
// AI on, and the model can run on this device: checked once, and only when on (AI off = no LanguageModel call).
// False until the check answers; aiCheck resolves with its answer (resumeJob waits for it).
let aiUsableHere = false;
let aiCheck = null;
function aiOn() {
  if (!currentState.settings || currentState.settings.wordAiEnabled === false || !wordAi?.hasApi()) return false;
  aiCheck ??= wordAi.usable('en', 'en').then((ok) => {
    aiUsableHere = ok;
    renderWords();
    return ok;
  });
  return aiUsableHere;
}
// Missing AI notes: no ready notes, or a context still without its line translation.
const needsNotes = (w) => w.ai?.status !== 'ready' || w.contexts.some((c) => c.sentence && !c.lineTranslation);
let aiRun = null; // AbortController while "Add AI notes" runs
const renamedFilms = new Map(); // old -> AI-cleaned film title, keeps the Film filter on the same film

// Film and language filters: they scope the list, "Add AI notes" and the export.
const wordsFilter = () => ({ film: wordsEl('words-film').value, lang: wordsEl('words-lang').value });

async function renderWords() {
  const all = await listWords();
  const sel = wordsEl('words-film');
  const keep = renamedFilms.get(sel.value) ?? sel.value;
  sel.length = 1;
  for (const f of new Set(all.flatMap(filmsOf))) sel.add(new Option(f, f));
  sel.value = [...sel.options].some((o) => o.value === keep) ? keep : '';
  const langSel = wordsEl('words-lang');
  const keepLang = langSel.value;
  langSel.length = 1;
  for (const l of [...new Set(all.map((w) => w.lang).filter(Boolean))].sort()) langSel.add(new Option(wordAi?.langName(l) || l, l));
  langSel.value = [...langSel.options].some((o) => o.value === keepLang) ? keepLang : '';

  const shown = filterWords(all, wordsFilter());
  wordsEl('words-count').textContent = String(shown.length);
  wordsEl('words-empty').hidden = all.length > 0;
  const ul = wordsEl('words-list');
  ul.textContent = '';
  for (const w of shown.slice().reverse()) {
    const li = document.createElement('li');
    const b = document.createElement('strong');
    b.textContent = w.lemma;
    const tr = document.createElement('span');
    tr.textContent = ` ${(w.translations || []).join('; ')}`;
    const film = document.createElement('span');
    film.className = 'server-meta';
    const n = w.contexts.length;
    film.textContent = ` ${w.contexts.at(-1)?.filmTitle || ''}${n > 1 ? ` · ${n}×` : ''}`;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ghost-btn word-del';
    del.textContent = '✕';
    del.setAttribute('aria-label', `Delete ${w.lemma}`);
    del.addEventListener('click', async () => {
      await wordsUpdate('deleteWord', w.id);
      renderWords();
    });
    li.append(b, tr, film);
    if (w.ai?.status === 'ready') {
      const mark = document.createElement('span');
      mark.className = 'word-ai-mark';
      mark.textContent = 'AI';
      mark.title = 'Has AI notes';
      li.append(mark);
    }
    li.append(del);
    if (w.ai?.explanation) {
      const note = document.createElement('p');
      note.className = 'server-meta word-ai-note';
      note.textContent = w.ai.explanation;
      li.append(note);
    }
    ul.append(li);
  }

  const on = aiOn();
  wordsEl('words-ai-tools').hidden = !on;
  wordsEl('words-export-ai-field').hidden = !on;
  const missing = shown.filter(needsNotes).length;
  const btn = wordsEl('words-ai-btn');
  btn.textContent = `Add AI notes (${missing})`;
  btn.disabled = !missing || Boolean(aiRun);
}

// The action popup closes when it loses focus: long AI jobs move to the popup page in a tab
// (#job=<json>), which resumes them there (resumeJob). Returns true when it moved.
async function moveToTab(job) {
  if (await chrome.tabs.getCurrent()) return false;
  await chrome.tabs.create({ url: chrome.runtime.getURL(`popup/popup.html#job=${encodeURIComponent(JSON.stringify(job))}`) });
  window.close();
  return true;
}
const wordsJob = (exportAfter) => ({
  words: true, ...wordsFilter(), which: wordsEl('words-which').value, format: wordsEl('words-format').value, exportAfter
});

// Notes for the given words, one at a time, each written as soon as it is ready (Stop or closing keeps
// what is done; a re-run continues): explain on the most recent context (also its line translation and,
// for words the dictionary didn't know, the lemma), a short translation for every other context, and
// each film's title cleaned once per filmKey.
async function addAiNotes(ids) {
  const ctrl = (aiRun = new AbortController());
  const { signal } = ctrl;
  const progress = wordsEl('words-ai-progress');
  const stop = wordsEl('words-ai-stop');
  stop.hidden = false;
  const todo = (await listWords()).filter((w) => ids.has(w.id) && needsNotes(w));
  await renderWords();
  const titled = new Set();
  let done = 0;
  let failedInRow = 0;
  let failure = ''; // the last note that failed, and why (e.g. the engine's HTTP error)
  const show = (note = '') => {
    progress.textContent = `${done}/${todo.length}${note || failure ? ` · ${note || failure}` : ''}`;
  };
  for (const w of todo) {
    if (signal.aborted) break;
    show();
    for (const c of w.contexts) {
      if (!c.filmKey || !c.filmTitle || titled.has(c.filmKey)) continue;
      titled.add(c.filmKey);
      const t = await wordAi.filmTitle(c.filmTitle);
      if (t && t !== c.filmTitle) {
        renamedFilms.set(c.filmTitle, t);
        await wordsUpdate('setFilmTitle', c.filmKey, t);
      }
    }
    let id = w.id;
    const recent = w.contexts.at(-1) || {};
    let explained = '';
    if (w.ai?.status !== 'ready') {
      const t0 = performance.now();
      const ai = await wordAi.explain(
        { word: recent.word || w.lemma, lemma: w.lemmaSource === 'none' ? '' : w.lemma, sentence: recent.sentence, lang: w.lang, target: w.target, dict: w, signal },
        show
      );
      wordAi.log('note', w.lemma, Math.round(performance.now() - t0), 'ms', ai?.status ?? 'model unavailable');
      if (signal.aborted) break;
      if (!ai) {
        progress.textContent = 'The AI engine is not available here (Settings → Word lookup).';
        break;
      }
      failedInRow = ai.status === 'ready' ? 0 : failedInRow + 1;
      if (ai.status !== 'ready') failure = `${w.lemma} failed: ${ai.error || 'no usable answer'}`;
      if (ai.status === 'ready') {
        id = (await wordsUpdate('applyAiNotes', w.id, ai, recent.sentence)) || w.id;
        explained = recent.sentence;
      }
    }
    for (const c of w.contexts) {
      if (signal.aborted || !c.sentence || c.lineTranslation || c.sentence === explained) continue;
      const text = await wordAi.translateLine({ sentence: c.sentence, lang: w.lang, target: w.target, signal });
      if (text) await wordsUpdate('setContextTranslation', id, c.sentence, text);
    }
    if (signal.aborted) break;
    done += 1;
    show();
    if (failedInRow >= 3) {
      progress.textContent = `AI failed ${failedInRow} times in a row, stopped at ${done}/${todo.length}. ${failure}`;
      break;
    }
  }
  if (signal.aborted) progress.textContent = `Stopped at ${done}/${todo.length}.`;
  aiRun = null;
  stop.hidden = true;
  await renderWords();
}

async function addAiNotesForFilter() {
  if (await moveToTab(wordsJob(false))) return;
  const ids = filterWords(await listWords(), wordsFilter()).filter(needsNotes).map((w) => w.id);
  await addAiNotes(new Set(ids));
}

async function exportWords() {
  const format = wordsEl('words-format').value;
  const { film } = wordsFilter();
  let rows = filterWords(await listWords(), { ...wordsFilter(), onlyNew: wordsEl('words-which').value === 'new', format });
  const hint = wordsEl('words-export-hint');
  if (!rows.length) {
    hint.textContent = 'Nothing to export.';
    return;
  }
  let shownFilm = film;
  if (aiOn() && wordsEl('words-export-ai').checked && rows.some(needsNotes)) {
    if (await moveToTab(wordsJob(true))) return;
    const ids = new Set(rows.map((r) => r.id));
    await addAiNotes(ids);
    rows = (await listWords()).filter((w) => ids.has(w.id)); // with the new notes (merged entries drop out)
    shownFilm = renamedFilms.get(film) ?? film;
  }
  const isAnki = format === 'anki';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(
    new Blob([isAnki ? toAnkiTsv(rows) : toMarkdown(rows, { film: shownFilm })], { type: 'text/plain;charset=utf-8' })
  );
  a.download = `subdat-words-${new Date().toISOString().slice(0, 10)}.${isAnki ? 'tsv' : 'md'}`;
  a.click();
  URL.revokeObjectURL(a.href);
  await wordsUpdate('markExported', rows.map((r) => r.id), format);
  hint.textContent = `Exported ${rows.length} word${rows.length === 1 ? '' : 's'}.`;
}

// "Test AI on this machine" (Settings): word-ai.js benchmark; the last result is kept in storage.
const BENCH_KEY = 'aiBenchmark';

async function renderBenchmark() {
  const has = Boolean(wordAi?.hasApi());
  wordsEl('ai-bench-btn').hidden = !has;
  wordsEl('ai-bench-missing').hidden = has;
  const { [BENCH_KEY]: r } = await chrome.storage.local.get(BENCH_KEY);
  const out = wordsEl('ai-bench-result');
  out.textContent = '';
  if (!r) return;
  const sec = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)} s`);
  const rows = [
    ['Tested', `${new Date(r.at).toLocaleString()} (${r.lang} → ${r.target})`],
    ['Engine', `${r.engine || 'Chrome built-in'} (${r.availability})`],
    ['Model load', sec(r.loadMs)],
    ['Meaning pick (median of 3)', sec(r.pickMs)],
    ['Explain (median of 2)', sec(r.explainMs)],
    ['Transcription speed', r.impact
      ? `${r.impact.baseline.toFixed(1)}× → ${r.impact.during.toFixed(1)}× with AI (−${Math.round(r.impact.slowdownPct)}%)`
      : 'not measured']
  ];
  const table = document.createElement('table');
  table.className = 'ai-bench-table';
  for (const [k, v] of rows) {
    const tr = table.insertRow();
    tr.insertCell().textContent = k;
    tr.insertCell().textContent = v;
  }
  out.append(table);
  for (const line of [...(r.verdicts || []), r.error ? `Error: ${r.error}` : '']) {
    if (!line) continue;
    const p = document.createElement('p');
    p.className = 'field-hint';
    p.textContent = line;
    out.append(p);
  }
}

async function runBenchmark() {
  if (await moveToTab({ bench: true })) return;
  const btn = wordsEl('ai-bench-btn');
  const progress = wordsEl('ai-bench-progress');
  btn.disabled = true;
  const session = currentState.session;
  const transcribing = session?.captureState === 'capturing' && session.captureMode !== 'cache-only';
  const settings = currentState.settings || {};
  const r = await wordAi.benchmark({
    lang: settings.language && settings.language !== 'auto' ? settings.language : 'en',
    target: settings.wordTargetLang || 'en',
    progress: (t) => {
      progress.textContent = t;
    },
    speedSamples: transcribing ? async () => (await chrome.storage.session.get('speedStats')).speedStats?.recent || [] : null
  });
  progress.textContent = transcribing ? '' : 'Start subtitles on a video to also measure the effect on transcription.';
  await chrome.storage.local.set({ [BENCH_KEY]: r });
  btn.disabled = false;
  renderBenchmark();
}

// AI engine (Settings → Word lookup): Chrome built-in, a local server or Gemini (background/llm.js).
const LOCAL_AI_URLS = { ollama: 'http://127.0.0.1:11434', openai: 'http://127.0.0.1:8080' };

function showAiEngineFields(engine) {
  wordsEl('word-ai-local-fields').hidden = engine !== 'local';
  wordsEl('word-ai-gemini-fields').hidden = engine !== 'gemini';
  wordsEl('word-ai-test-row').hidden = engine === 'builtin';
}

async function aiEngineChanged() {
  await wordAi?.reload();
  aiUsableHere = false;
  aiCheck = null; // re-checked for the new engine
  showAiEngineFields(currentState.settings?.wordAiEngine || 'builtin');
  els.wordAiTestStatus.textContent = '';
  renderWords();
  renderBenchmark();
}

// A server on another machine needs host access (the manifest grants 127.0.0.1 and localhost); asked from a user action.
async function ensureLocalAiAccess() {
  let origins;
  try {
    const u = new URL(els.wordAiLocalUrl.value.trim());
    origins = [`${u.protocol}//${u.hostname}/*`];
  } catch {
    return;
  }
  if (!(await chrome.permissions.contains({ origins }))) await chrome.permissions.request({ origins }).catch(() => false);
}

async function testAiEngine() {
  const status = els.wordAiTestStatus;
  status.textContent = 'Testing…';
  if (currentState.settings?.wordAiEngine === 'local') await ensureLocalAiAccess();
  await wordAi.reload();
  const t0 = performance.now();
  try {
    await wordAi.ping();
    status.textContent = `OK · ${wordAi.engine().label} · ${Math.round(performance.now() - t0)} ms`;
  } catch (err) {
    status.textContent = err.message === 'unconfigured' ? 'Fill in the fields above first.' : `Failed: ${err.message}`;
  }
}

async function loadLocalModels() {
  const status = els.wordAiTestStatus;
  await ensureLocalAiAccess();
  const res = await chrome.runtime.sendMessage({ type: 'LLM_MODELS' }).catch((e) => ({ error: e.message }));
  if (!res?.ok) {
    status.textContent = `Failed: ${res?.error || 'no answer'}`;
    return;
  }
  const list = wordsEl('word-ai-local-models');
  list.replaceChildren(...res.models.map((m) => Object.assign(document.createElement('option'), { value: m })));
  status.textContent = res.models.length ? `${res.models.length} models: ${res.models.join(', ')}` : 'The server has no models.';
}

function wireAiEngine() {
  els.wordAiEngineSelect.addEventListener('change', async () => {
    await saveSetting({ wordAiEngine: els.wordAiEngineSelect.value });
    aiEngineChanged();
  });
  els.wordAiLocalApi.addEventListener('change', async () => {
    const api = els.wordAiLocalApi.value;
    const url = els.wordAiLocalUrl.value.trim();
    // Still on the other style's default address: take this one's.
    if (!url || Object.values(LOCAL_AI_URLS).includes(url)) els.wordAiLocalUrl.value = LOCAL_AI_URLS[api];
    await saveSetting({ wordAiLocalApi: api, wordAiLocalUrl: els.wordAiLocalUrl.value });
    aiEngineChanged();
  });
  els.wordAiLocalUrl.addEventListener('change', async () => {
    els.wordAiLocalUrl.value = els.wordAiLocalUrl.value.trim() || LOCAL_AI_URLS[els.wordAiLocalApi.value];
    await saveSetting({ wordAiLocalUrl: els.wordAiLocalUrl.value });
    aiEngineChanged();
    ensureLocalAiAccess(); // last: the popup may close while Chrome asks
  });
  els.wordAiLocalModel.addEventListener('change', async () => {
    await saveSetting({ wordAiLocalModel: els.wordAiLocalModel.value.trim() });
    aiEngineChanged();
  });
  els.wordAiGeminiModel.addEventListener('change', async () => {
    await saveSetting({ wordAiGeminiModel: els.wordAiGeminiModel.value.trim() || 'gemini-3.5-flash-lite' });
    aiEngineChanged();
  });
  // The key stays in chrome.storage.local, apart from the settings; only the service worker sends it (to Google).
  chrome.storage.local.get('geminiKey').then(({ geminiKey = '' }) => {
    els.wordAiGeminiKey.value = geminiKey;
  });
  els.wordAiGeminiKey.addEventListener('change', async () => {
    const key = els.wordAiGeminiKey.value.trim();
    await (key ? chrome.storage.local.set({ geminiKey: key }) : chrome.storage.local.remove('geminiKey'));
    aiEngineChanged();
  });
  wordsEl('word-ai-test-btn').addEventListener('click', testAiEngine);
  wordsEl('word-ai-load-models').addEventListener('click', loadLocalModels);
}

// In the tab opened by moveToTab: restore the filters and run the job once (the hash is dropped).
async function resumeJob() {
  const m = location.hash.match(/^#job=(.*)$/);
  if (!m) return;
  history.replaceState(null, '', location.pathname);
  let job;
  try {
    job = JSON.parse(decodeURIComponent(m[1]));
  } catch {
    return;
  }
  if (job.bench) {
    setActiveTab('tab-settings');
    if (wordAi?.hasApi()) await runBenchmark();
    return;
  }
  setActiveTab('tab-words');
  await renderWords();
  wordsEl('words-film').value = job.film || '';
  wordsEl('words-lang').value = job.lang || '';
  wordsEl('words-which').value = job.which === 'new' ? 'new' : 'all';
  wordsEl('words-format').value = job.format === 'md' ? 'md' : 'anki';
  wordsEl('words-export-ai').checked = Boolean(job.exportAfter);
  if (!aiOn() && !(await aiCheck)) return; // the usable check may still be running in this fresh tab
  await (job.exportAfter ? exportWords() : addAiNotesForFilter());
}

function initWords() {
  renderWords();
  renderBenchmark();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.savedWords) renderWords();
  });
  wordsEl('words-film').addEventListener('change', renderWords);
  wordsEl('words-lang').addEventListener('change', renderWords);
  wordsEl('words-ai-btn').addEventListener('click', addAiNotesForFilter);
  wordsEl('words-ai-stop').addEventListener('click', () => aiRun?.abort());
  wordsEl('words-export-btn').addEventListener('click', exportWords);
  wordsEl('ai-bench-btn').addEventListener('click', runBenchmark);
}

function isCurrentContextDrm() {
  const session = currentState.session;
  const probed = currentState.probedTab;
  return Boolean(
    probed?.hasDrm ||
    isDrmUrl(probed?.url) ||
    isDrmMediaKey(probed?.mediaKey) ||
    session?.activeIsDrm ||
    isDrmMediaKey(session?.activeMediaKey) ||
    isDrmUrl(session?.lookaheadUrl)
  );
}

// Delayed live: a live stream watched at least this far behind its edge, where the player
// buffers well ahead again, so Buffer Transcribe can run (service-worker.js has the same).
const DELAYED_LIVE_MIN_SEC = 60;
const isDelayedLive = (probed) => Boolean(probed?.isLive) && Number(probed.liveBehindSec) >= DELAYED_LIVE_MIN_SEC;
const formatBehind = (sec) => (sec >= 60 ? `${Math.round(sec / 60)} min` : `${Math.round(sec)} s`);

// Delayed-live session: how far playback is behind the live edge (the growing duration);
// null if the stream has no finite edge (duration Infinity).
function sessionLiveBehindSec(session) {
  const behind = Number(session.activeMediaDuration) - Number(session.activeMediaTime);
  return session.liveDelayed && Number.isFinite(behind) ? Math.max(0, behind) : null;
}

// Buffered modes: progress of the transcription over the whole video. Streams with no
// known length (live broadcasts) only report the transcribed time; a delayed live stream
// never ends, so it reports how far behind live it is instead.
function transcribedProgress(session) {
  const done = Number(session.transcribedSec) || 0;
  const behind = sessionLiveBehindSec(session);
  if (behind !== null) return { pct: 0, label: `${formatBehind(behind)} behind live` };
  const total = Number(session.activeMediaDuration);
  if (session.liveDelayed) return { pct: 0, label: done > 0 ? formatClock(done) : '' };
  if (!(Number.isFinite(total) && total > 0)) return { pct: 0, label: done > 0 ? formatClock(done) : '' };
  if (done >= total - 3) return { pct: 100, label: 'Done' };
  const pct = Math.min(99, Math.floor((done / total) * 100));
  return { pct, label: `${pct}%` };
}

// "Watch Swapped S01:E01 - The Road Ahead - Free TV Shows | Tubi" → "Swapped S01:E01 - The Road Ahead"
function shortTitle(title) {
  let t = String(title || '').trim();
  t = t.replace(/^\(\d+\)\s+/, ''); // YouTube's "(3) " notification count
  t = t.split(/\s+[|•]\s+/)[0]; // " | Site"
  t = t.replace(/\s+[-–—]\s+(YouTube|Netflix|Prime Video|Disney\+|Tubi|Twitch|Vimeo|RaiPlay|Mediaset Infinity)$/i, '');
  t = t.replace(/\s+[-–—]\s+[^-–—]*\b(free|online|streaming|stream|watch|tv shows?|movies?|full episodes?)\b[^-–—]*$/i, '');
  t = t.replace(/^(watch|guarda)\s+/i, '');
  return t.trim() || String(title || '').trim();
}

function formatClock(sec) {
  const total = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function isYoutubeUrl(urlString) {
  if (!urlString) return false;
  try {
    const host = new URL(urlString).hostname.toLowerCase().replace(/^www\./, '');
    return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
  } catch {
    return false;
  }
}

function isInternalPageUrl(urlString) {
  return typeof urlString === 'string' && /^(chrome|chrome-extension|edge|about):/i.test(urlString);
}

function getOriginPattern(urlString) {
  if (!urlString || isInternalPageUrl(urlString)) return null;
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return `${parsed.origin}/*`;
  } catch {
    return null;
  }
}

function readActiveVideoSnapshotInPage() {
  const collect = (root, results = [], depth = 0) => {
    if (!root || depth > 8 || typeof root.querySelectorAll !== 'function') return results;
    const direct = root.querySelectorAll('video');
    for (let i = 0; i < direct.length; i += 1) {
      if (direct[i] && direct[i].isConnected) results.push(direct[i]);
    }
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (el?.shadowRoot) collect(el.shadowRoot, results, depth + 1);
      if (el?.tagName === 'IFRAME') {
        try {
          if (el.contentDocument) collect(el.contentDocument, results, depth + 1);
        } catch {
          // Ignore cross-origin iframes
        }
      }
    }
    return results;
  };

  const videos = collect(document);
  if (videos.length === 0) return { hasVideo: false, currentTime: 0 };

  let bestPlaying = null;
  let bestPlayingArea = -1;
  let bestVisible = null;
  let bestVisibleArea = 0;

  for (const v of videos) {
    const rect = v.getBoundingClientRect();
    const area = Math.max(0, rect.width) * Math.max(0, rect.height);
    if (!v.paused && v.readyState >= 2) {
      if (!bestPlaying || area > bestPlayingArea) {
        bestPlaying = v;
        bestPlayingArea = area;
      }
    }
    if (rect.width > 0 && rect.height > 0 && area > bestVisibleArea) {
      bestVisible = v;
      bestVisibleArea = area;
    }
  }

  const chosen = bestPlaying || bestVisible || videos[0];
  const currentTime = Number.isFinite(chosen?.currentTime) ? Math.max(0, chosen.currentTime) : 0;
  return { hasVideo: Boolean(chosen), currentTime };
}

function slugifyPart(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function deriveMediaKeyFromUrl(urlString) {
  if (!urlString || isInternalPageUrl(urlString)) return null;
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = url.pathname || '/';

  if (host === 'netflix.com' || host.endsWith('.netflix.com')) {
    const match = pathname.match(/\/watch\/(\d+)/);
    if (match) return `netflix:${match[1]}`;
  }

  if (host === 'disneyplus.com' || host.endsWith('.disneyplus.com')) {
    const match = pathname.match(/\/(?:play|video)\/([^/?#]+)/i);
    if (match) return `disneyplus:${match[1]}`;
  }

  const isPrimeHost =
    host === 'primevideo.com' ||
    host.endsWith('.primevideo.com') ||
    ((host === 'amazon.com' || /^amazon\.[a-z.]+$/.test(host)) &&
      (/\/(?:gp\/video|detail|watch)\b/i.test(pathname) || url.searchParams.has('gti')));

  if (isPrimeHost) {
    const gti = url.searchParams.get('gti');
    if (gti) return `primevideo:${gti}`;
    const idMatch = pathname.match(/\/(?:gp\/video\/detail|detail|watch|dp)\/([^/?#]+)/i);
    const baseId = idMatch ? idMatch[1] : slugifyPart(pathname) || 'video';
    return `primevideo:${baseId}`;
  }

  if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    if (pathname === '/watch' || pathname.startsWith('/watch/')) {
      const videoId = url.searchParams.get('v');
      if (videoId) return `youtube:${videoId}`;
    }
    const shortsMatch = pathname.match(/^\/shorts\/([^/?#]+)/);
    if (shortsMatch) return `youtube:${shortsMatch[1]}`;
  }

  if (host === 'youtu.be') {
    const idMatch = pathname.match(/^\/([^/?#]+)/);
    if (idMatch) return `youtube:${idMatch[1]}`;
  }

  return `web:${url.hostname}${pathname}`;
}

async function injectAudioLangProbe(tabId) {
  if (tabId == null) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['content/audio-lang-probe.js']
    });
  } catch {
    // Ignore MAIN-world probe injection errors
  }
}

async function probeTabMediaInfo(tabId) {
  if (tabId == null) return null;
  try {
    const resp = await chrome.tabs.sendMessage(tabId, { type: 'PROBE_MEDIA_INFO' });
    return resp?.ok ? resp : null;
  } catch {
    return null;
  }
}

async function probeActiveTabCache() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || isInternalPageUrl(tab.url)) {
      currentState.probedTab = {
        tabId: null,
        tabTitle: '',
        url: '',
        originPattern: null,
        hasHostPermission: false,
        playerFrameOrigins: [],
        mediaKey: null,
        duration: null,
        cachedCueCount: 0,
        coveredRanges: [],
        allImportedSrt: false,
        language: null,
        audioLanguage: null,
        audioLanguageLabel: '',
        sessionOnly: false,
        hasDrm: false,
        mseHookInstalled: false,
        mseAvailable: false,
        mseBufferedCount: 0,
        videoStarted: false
      };
      renderSession();
      return currentState.probedTab;
    }

    const originPattern = getOriginPattern(tab.url);
    let topPermission = false;
    if (originPattern) {
      try {
        topPermission = await chrome.permissions.contains({ origins: [originPattern] });
      } catch {
        topPermission = false;
      }
    }

    // Embedded players (cross-origin iframe holding the <video>) need access to the
    // player's site too, or the buffer hook and overlay cannot reach the video.
    let playerFrameOrigins = [];
    let hasHostPermission = topPermission;
    if (topPermission && !isYoutubeUrl(tab.url) && !isDrmUrl(tab.url)) {
      playerFrameOrigins = await findPlayerFrameOrigins(tab.id);
      if (playerFrameOrigins.length > 0) {
        hasHostPermission = await chrome.permissions.contains({ origins: playerFrameOrigins }).catch(() => false);
      }
    }

    if (topPermission || isYoutubeUrl(tab.url)) {
      await injectAudioLangProbe(tab.id);
    }
    let mediaInfo = await probeTabMediaInfo(tab.id);
    if (!mediaInfo && (topPermission || isYoutubeUrl(tab.url))) {
      try {
        await injectAudioLangProbe(tab.id);
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content/overlay-renderer.js', 'content/word-ai.js', 'content/overlay.js']
        });
        mediaInfo = await probeTabMediaInfo(tab.id);
      } catch {
        // Tab cannot be scripted yet; fall back to URL-derived key
      }
    }
    const mediaKey = mediaInfo?.mediaKey || deriveMediaKeyFromUrl(tab.url);
    const language = currentState.settings?.language || 'auto';
    const isAutoSetting = language.toLowerCase() === 'auto';
    const audioLanguage = mediaInfo?.audioLanguage || null;
    const audioLanguageLabel = mediaInfo?.audioLanguageLabel || '';
    const tabIsDrm = Boolean(mediaInfo?.hasDrm || isDrmUrl(tab.url) || isDrmMediaKey(mediaKey));

    let cachedCueCount = 0;
    let coveredRanges = [];
    let allImportedSrt = false;
    let resolvedLang = language;
    let sessionOnly = tabIsDrm;
    if (mediaKey) {
      const resp = await chrome.runtime.sendMessage({
        type: 'PROBE_TAB_CACHE',
        tabId: tab.id,
        mediaKey,
        language,
        ...(isAutoSetting && audioLanguage ? { audioLanguage, audioLanguageLabel } : {}),
        url: tab.url || '',
        isDrm: tabIsDrm
      });
      if (resp?.ok) {
        cachedCueCount = Number.isFinite(resp.cueCount) ? resp.cueCount : 0;
        coveredRanges = Array.isArray(resp.coveredRanges) ? resp.coveredRanges : [];
        allImportedSrt = Boolean(resp.allImportedSrt);
        resolvedLang = resp.language || language;
        sessionOnly = Boolean(resp.sessionOnly || tabIsDrm);
      }
    }

    currentState.probedTab = {
      tabId: tab.id,
      tabTitle: tab.title || '',
      url: tab.url || '',
      originPattern,
      hasHostPermission,
      playerFrameOrigins,
      mediaKey,
      duration: Number.isFinite(mediaInfo?.duration) && mediaInfo.duration > 0 ? mediaInfo.duration : null,
      cachedCueCount,
      coveredRanges,
      allImportedSrt,
      language: resolvedLang,
      audioLanguage,
      audioLanguageLabel,
      sessionOnly,
      hasDrm: tabIsDrm,
      mseHookInstalled: Boolean(mediaInfo?.mseHookInstalled),
      mseAvailable: Boolean(mediaInfo?.mseAvailable) && !tabIsDrm,
      mseBufferedCount: Number(mediaInfo?.mseBufferedCount) || 0,
      isLive: Boolean(mediaInfo?.isLive),
      liveBehindSec: Number.isFinite(mediaInfo?.liveBehindSec) ? mediaInfo.liveBehindSec : null,
      videoStarted: Boolean(mediaInfo?.hasVideo) && mediaInfo.currentTime > 0
    };
    renderSession();
    return currentState.probedTab;
  } catch {
    return currentState.probedTab;
  }
}

// Click-to-play players (e.g. ardmediathek.de) create their MSE audio only after the user starts
// the video, often while the popup is already open: re-read the cheap probe (no script injection)
// until buffered audio shows up, then run the full probe once to switch the offer to Buffer.
// A live stream is recognised only after a few seconds of playback, and the offer flips between
// Live and Buffer as the user seeks behind the live edge and back: keep polling on live streams.
let msePollGen = 0;
function pollUntilMseAvailable(ticksLeft = 120) {
  const gen = ++msePollGen;
  const tick = async () => {
    const probed = currentState.probedTab;
    const state = currentState.session?.captureState;
    if (
      gen !== msePollGen ||
      (!probed?.isLive && ticksLeft-- <= 0) ||
      (state && state !== 'idle') ||
      !probed?.tabId ||
      probed.hasDrm ||
      !(probed.hasHostPermission || probed.mseHookInstalled)
    ) {
      return;
    }
    const info = await probeTabMediaInfo(probed.tabId);
    if (
      info &&
      (Boolean(info.mseAvailable) !== probed.mseAvailable ||
        Boolean(info.isLive) !== probed.isLive ||
        isDelayedLive(info) !== isDelayedLive(probed) ||
        Boolean(info.mseHookInstalled) !== probed.mseHookInstalled ||
        (Boolean(info.hasVideo) && info.currentTime > 0) !== probed.videoStarted)
    ) {
      await probeActiveTabCache();
    } else if (info && probed.isLive) {
      probed.liveBehindSec = Number.isFinite(info.liveBehindSec) ? info.liveBehindSec : null; // "N min behind live"
      renderSession();
    }
    setTimeout(tick, 1000);
  };
  setTimeout(tick, 1000);
}

function toHealthUrl(url) {
  const base = (url || 'http://127.0.0.1:8765')
    .trim()
    .replace(/^ws:\/\//i, 'http://')
    .replace(/^wss:\/\//i, 'https://')
    .replace(/\/ws\/?$/i, '')
    .replace(/\/+$/, '');
  return `${base}/health`;
}

function normalizeQualityMode(value) {
  return value === 'hybrid' || value === '2b' ? value : 'nano';
}

function getActiveModels() {
  const session = currentState.session;
  if (session?.captureState === 'capturing' && session.backendInfo?.models) {
    return session.backendInfo.models;
  }
  if (currentState.serverHealth?.models) {
    return currentState.serverHealth.models;
  }
  if (session?.captureState === 'capturing') {
    return session.backendInfo?.models || null;
  }
  return null;
}

function renderBackendMeta() {
  const data = currentState.serverHealth;
  if (!data) return;

  const backendName = data.backend || 'cohere';
  const models = getActiveModels();
  const metaParts = [`Connected: ${backendName}`];
  if (data.diarization) {
    metaParts.push(`diarization: ${data.diarization}`);
  } else {
    metaParts.push(data.model || 'Cohere Transcribe 2.0');
  }
  if (models) {
    const twoBState = models['2bLoaded']
      ? 'loaded'
      : models['2bAvailable']
        ? 'available'
        : 'off';
    metaParts.push(`2B: ${twoBState}`);
  }
  els.backendMeta.textContent = metaParts.join(' · ');
}

const QUALITY_MODE_DESCRIPTIONS = {
  hybrid: 'Uses 2B for buffered & final subs; Nano for instant live preview.',
  nano: 'Uses Nano everywhere — lowest GPU load and fastest response.',
  '2b': 'Uses 2B for live words too (slower live updates; same as Balanced when buffering).'
};

function syncQualityAvailability() {
  const models = getActiveModels();
  const savedMode = normalizeQualityMode(currentState.settings?.qualityMode);
  const hybridOption = els.qualitySelect.querySelector('option[value="hybrid"]');
  const twoBOption = els.qualitySelect.querySelector('option[value="2b"]');

  let effectiveMode = savedMode;
  let suffix = '';

  if (!models) {
    if (hybridOption) hybridOption.disabled = false;
    if (twoBOption) twoBOption.disabled = false;
  } else {
    const has2b = Boolean(models['2bAvailable']);
    const loaded2b = Boolean(models['2bLoaded']);

    if (hybridOption) hybridOption.disabled = !has2b;
    if (twoBOption) twoBOption.disabled = !has2b;

    if (!has2b) {
      effectiveMode = savedMode === 'hybrid' || savedMode === '2b' ? 'nano' : savedMode;
      const onBrowserEngine = currentState.serverStatus === 'browser' || currentState.session?.activeEngine === 'browser';
      suffix = onBrowserEngine ? ' The browser engine runs Nano only.' : ' Run ./setup.sh --with-2b to enable 2B.';
    } else {
      suffix = loaded2b ? ' (2B loaded on GPU)' : ' (2B loads on demand)';
    }
  }

  els.qualitySelect.value = effectiveMode;
  const baseDesc = QUALITY_MODE_DESCRIPTIONS[effectiveMode] || QUALITY_MODE_DESCRIPTIONS.nano;
  els.qualityHint.textContent = `${baseDesc}${suffix}`;
}

// Browser engine (WebGPU) can take over when the native server is down.
async function browserEngineUsable() {
  const { browserModel } = await chrome.storage.local.get('browserModel');
  return currentState.settings?.engine !== 'native' && browserModel?.state === 'ready';
}

async function checkServerHealth(serverUrl) {
  currentState.serverStatus = 'checking';
  els.offlineSetupLink.hidden = true;
  els.serverPill.textContent = 'Checking...';
  els.serverPill.className = 'pill pill-checking';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const resp = await fetch(toHealthUrl(serverUrl), { signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    currentState.serverHealth = data;
    currentState.serverStatus = 'online';

    const backendName = data.backend || 'cohere';
    const engineName = data.engine ? ` (${data.engine})` : '';
    els.serverPill.textContent = `${backendName}${engineName}`;
    els.serverPill.className = 'pill pill-ok';
    renderBackendMeta();
    syncQualityAvailability();
    renderSession();
    return true;
  } catch {
    currentState.serverHealth = null;
    if (await browserEngineUsable()) {
      currentState.serverStatus = 'browser'; // not 'offline': Start stays allowed
      els.serverPill.textContent = 'Browser engine (WebGPU)';
      els.serverPill.className = 'pill pill-warn';
      els.backendMeta.textContent = 'Native server not running; using the in-browser model (slower).';
      els.offlineSetupLink.hidden = false;
      syncQualityAvailability();
      renderSession();
      return true;
    }
    currentState.serverStatus = 'offline';
    els.offlineSetupLink.hidden = false;
    els.serverPill.textContent = 'Server offline';
    els.serverPill.className = 'pill pill-error';
    els.backendMeta.textContent = 'Run ./start-server.sh, or scripts/install-native-host.sh once to auto-start it';
    syncQualityAvailability();
    renderSession();
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// If the server is down, ask the service worker to launch it through the native
// host, then wait for /health while the model loads.
async function ensureServer(serverUrl) {
  if (await checkServerHealth(serverUrl)) return true;
  const browserOk = currentState.serverStatus === 'browser';
  if (currentState.settings?.engine === 'browser' && browserOk) return true; // never auto-start native
  const res = await chrome.runtime.sendMessage({ type: 'ENSURE_SERVER' }).catch((err) => ({ ok: false, error: err.message }));
  if (!res?.ok) {
    if (browserOk) return true; // silent: the browser engine can be used
    els.backendMeta.textContent = `Auto-start unavailable (${res?.error || 'unknown error'}). Run scripts/install-native-host.sh once, or ./start-server.sh`;
    return false;
  }
  els.serverPill.textContent = 'Starting server...';
  els.serverPill.className = 'pill pill-checking';
  els.backendMeta.textContent = 'Loading model (log: $TMPDIR/subdat-server.log)';
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const resp = await fetch(toHealthUrl(serverUrl), { signal: AbortSignal.timeout(1000) });
      if (resp.ok) break;
    } catch {
      // still loading
    }
  }
  return checkServerHealth(serverUrl);
}

// Optional groups (lookahead, cachePlay); missing ones fall back to BUTTON_DEFAULTS: lookahead on, the only way to start on
// DRM sites other than Netflix. Contextual applicability wins; the user preference only narrows it.
const BUTTON_DEFAULTS = { lookahead: true };
const buttonGroupOn = (group) => currentState.settings?.visibleButtons?.[group] ?? BUTTON_DEFAULTS[group] ?? false;
function setVisible(el, group, applicable) {
  el.hidden = !(applicable && buttonGroupOn(group));
}

function renderSession() {
  const session = currentState.session;
  if (!session) return;
  for (const box of document.querySelectorAll('[data-btn-group]')) {
    box.checked = buttonGroupOn(box.dataset.btnGroup);
  }

  const isCapturing = session.captureState === 'capturing';
  const isCacheOnly = isCapturing && session.captureMode === 'cache-only';
  const isLookahead = isCapturing && session.captureMode === 'lookahead';
  const isMsePreload = isCapturing && session.captureMode === 'mse-preload';
  const isBusy = session.captureState === 'starting' || session.captureState === 'stopping';
  const probed = currentState.probedTab;
  const drmContext = isCurrentContextDrm();
  const serverOffline = currentState.serverStatus === 'offline';
  const wholeCached = isWholeVideoCached(probed);
  const showServerOff = !isCapturing && !isBusy && serverOffline && !wholeCached;
  const showOfflinePlayPrimary = !isCapturing && !isBusy && serverOffline && wholeCached;
  const canUseMseBuffer = !drmContext && Boolean(probed.mseAvailable) && (!probed.isLive || isDelayedLive(probed));
  const canShowDrmLookahead = !isCapturing && !isBusy && !serverOffline && drmContext && !isNetflixContext();
  const needsSiteBufferGrant =
    !isCapturing &&
    !isBusy &&
    !serverOffline &&
    !drmContext &&
    !probed.mseAvailable &&
    Boolean(probed.originPattern) &&
    !probed.hasHostPermission &&
    !isYoutubeUrl(probed.url);
  const needsSiteBufferReload =
    !isCapturing &&
    !isBusy &&
    !serverOffline &&
    !drmContext &&
    !probed.mseAvailable &&
    Boolean(probed.originPattern) &&
    probed.hasHostPermission &&
    !probed.mseHookInstalled;

  els.toggleBtn.disabled = isBusy;
  els.toggleBtn.classList.toggle('is-stop', isCapturing);
  els.toggleBtn.classList.toggle('is-offline', showServerOff);
  if (session.captureState === 'starting') {
    els.toggleBtn.textContent =
      session.captureMode === 'mse-preload'
        ? 'Starting Buffer...'
        : session.captureMode === 'lookahead'
          ? 'Starting Lookahead...'
            : 'Starting...';
    els.toggleBtn.title = '';
  } else if (session.captureState === 'stopping') {
    els.toggleBtn.textContent = 'Stopping...';
    els.toggleBtn.title = '';
  } else if (isCacheOnly) {
    els.toggleBtn.textContent = 'Stop Cached Subtitles';
    els.toggleBtn.title = '';
  } else if (isMsePreload) {
    els.toggleBtn.textContent = 'Stop Buffer Transcribe';
    els.toggleBtn.title = '';
  } else if (isLookahead) {
    els.toggleBtn.textContent = 'Stop Lookahead';
    els.toggleBtn.title = '';
  } else if (isCapturing) {
    els.toggleBtn.textContent = 'Stop Live Transcribe';
    els.toggleBtn.title = '';
  } else if (showServerOff) {
    els.toggleBtn.textContent = 'Server off';
    els.toggleBtn.title = 'Start the local ASR server (./start-server.sh) — click to re-check';
  } else if (showOfflinePlayPrimary) {
    els.toggleBtn.textContent = 'Play Cached Subtitles';
    els.toggleBtn.title = '';
  } else {
    els.toggleBtn.textContent = canUseMseBuffer ? 'Buffer Transcribe' : 'Live Transcribe';
    els.toggleBtn.title = '';
  }

  setVisible(els.lookaheadBtn, 'lookahead', canShowDrmLookahead);
  els.lookaheadBtn.disabled = isBusy;

  els.enableBufferBtn.hidden = !(needsSiteBufferGrant || needsSiteBufferReload);
  els.enableBufferBtn.disabled = isBusy;
  if (needsSiteBufferGrant) {
    els.enableBufferBtn.textContent = 'Enable Buffer for this site';
    els.enableBufferBtn.title = 'Grant site access so SubDat can pre-load unencrypted audio in 1 tab';
  } else if (needsSiteBufferReload) {
    els.enableBufferBtn.textContent = 'Reload tab for Buffer Transcribe';
    els.enableBufferBtn.title = 'Reload this tab once so the single-tab audio buffer hook attaches before playback';
  } else {
    els.enableBufferBtn.title = '';
  }

  setVisible(els.resyncLeadBtn, 'lookahead', isLookahead);
  els.resyncLeadBtn.disabled = isBusy;

  const canPlayCachedOffline =
    !isCapturing && !isBusy && !showOfflinePlayPrimary && Boolean(probed.mediaKey) && probed.cachedCueCount > 0;
  setVisible(els.cachePlayBtn, 'cachePlay', canPlayCachedOffline);
  els.cachePlayBtn.disabled = isBusy;
  if (canPlayCachedOffline) {
    const cueLabel = probed.cachedCueCount === 1 ? 'cue' : 'cues';
    const scopeLabel = probed.sessionOnly ? 'session' : 'offline';
    els.cachePlayBtn.textContent = `Play Cached Subtitles (${probed.cachedCueCount} ${cueLabel} · ${scopeLabel})`;
  }

  // Buffered modes show transcription progress in place of the tab-audio meter.
  const isBuffered = isMsePreload || isLookahead;
  els.liveMeterRow.hidden = !isCapturing || isCacheOnly;
  els.meterLabel.textContent = isBuffered ? 'Transcribed' : 'Tab audio';
  if (isBuffered) {
    const progress = transcribedProgress(session);
    els.meterFill.style.inlineSize = `${progress.pct}%`;
    els.latencyChip.textContent = progress.label;
  } else if (isCapturing && !isCacheOnly) {
    const pct = Math.min(100, Math.round((session.audioRms || 0) * 650));
    els.meterFill.style.inlineSize = `${pct}%`;
    if (session.usingCache) {
      els.latencyChip.textContent = '0 ms';
    } else if (session.lastSubtitle?.latencyMs != null) {
      els.latencyChip.textContent = `${Math.round(session.lastSubtitle.latencyMs)} ms`;
    } else {
      els.latencyChip.textContent = '';
    }
  }

  const displayMediaKey =
    session.activeMediaKey || (probed.cachedCueCount > 0 ? probed.mediaKey : null);
  const displayCueCount = session.activeMediaKey
    ? (Number.isFinite(session.cachedCueCount) ? session.cachedCueCount : 0)
    : (probed.cachedCueCount || 0);
  const hasMediaSync = Boolean(displayMediaKey);
  els.mediaCacheStrip.hidden = !hasMediaSync || isBuffered;
  if (hasMediaSync) {
    const lang = (currentState.settings?.language || 'auto').toLowerCase();
    const detectedLang = session.activeMediaKey
      ? (session.detectedAudioLanguage || null)
      : (probed.audioLanguage || null);
    const detectedLabel = session.activeMediaKey
      ? (session.detectedAudioLabel || '')
      : (probed.audioLanguageLabel || '');
    const langDisplay = lang === 'auto' && detectedLang
      ? `auto → ${detectedLang}`
      : lang;
    const storageLabel = drmContext ? 'session only' : 'cached';
    const label = `${displayMediaKey} · ${langDisplay} · ${displayCueCount} ${storageLabel}`;
    const titleLabel = lang === 'auto' && detectedLang && detectedLabel && detectedLabel.toLowerCase() !== detectedLang
      ? `${label} (${detectedLabel})`
      : label;
    els.mediaCacheInfo.textContent = label;
    els.mediaCacheInfo.title = titleLabel;
    els.cachedReplayPill.hidden = !(isCapturing && session.usingCache);
    els.cachedReplayPill.textContent = isCacheOnly
      ? (drmContext ? 'Session replay' : 'Offline SRT')
      : isMsePreload
          ? 'Pre-loaded'
          : isLookahead
            ? 'Studio Lookahead'
            : 'Cached replay';
  } else {
    els.mediaCacheInfo.textContent = '';
    els.mediaCacheInfo.title = '';
    els.cachedReplayPill.hidden = true;
  }

  // Block subtitle export (SRT/TXT download and clipboard copy) on DRM-protected websites
  els.downloadSrtBtn.hidden = drmContext;
  els.downloadSrtBtn.disabled = drmContext;
  els.downloadBtn.hidden = drmContext;
  els.downloadBtn.disabled = drmContext;
  els.copyBtn.hidden = drmContext;
  els.copyBtn.disabled = drmContext;
  els.drmExportNote.hidden = !drmContext;

  const canClearCache = Boolean(displayMediaKey && displayCueCount > 0);
  els.clearCacheBtn.hidden = !canClearCache;
  els.clearCacheBtn.disabled = !canClearCache;

  if (isCapturing) {
    const tabLabel = session.activeTabTitle ? ` "${session.activeTabTitle}"` : ' active tab';
    if (isCacheOnly) {
      els.statusBanner.textContent = drmContext
        ? `Playing buffered subtitles (session only) for${tabLabel}`
        : `Playing cached subtitles (offline) for${tabLabel}`;
    } else if (isMsePreload) {
      if (session.wsState === 'reconnecting') {
        els.statusBanner.textContent = 'Reconnecting to local ASR server...';
      } else if (session.wsState === 'connecting') {
        els.statusBanner.textContent = `Connecting pre-loader for${tabLabel}...`;
      } else if (sessionLiveBehindSec(session) !== null && sessionLiveBehindSec(session) < 15) {
        els.statusBanner.textContent =
          'At the live edge: subtitles may lag. Go back in the player, or stop and use Live Transcribe.';
      } else {
        els.statusBanner.textContent = shortTitle(session.activeTabTitle);
      }
    } else if (isLookahead) {
      const delaySec = Math.max(1, Math.round(session.lookaheadDelaySec || 10));
      const cushion =
        Number.isFinite(session.leadTime) && Number.isFinite(session.viewerTime)
          ? Math.max(0, Math.floor(session.leadTime - session.viewerTime))
          : 0;
      const speedLabel =
        Number.isFinite(session.leadCaptureSpeed) && session.leadCaptureSpeed > 1.05
          ? ` at ${Number(session.leadCaptureSpeed).toFixed(1)}×`
          : '';
      if (session.wsState === 'reconnecting') {
        els.statusBanner.textContent = 'Reconnecting to local ASR server...';
      } else if (session.lookaheadBuffering) {
        els.statusBanner.textContent =
          `Buffering studio lookahead${speedLabel} (${Math.min(delaySec, cushion)} / ${delaySec} s)...`;
      } else {
        els.statusBanner.textContent = shortTitle(session.activeTabTitle);
      }
    } else if (session.wsState === 'connected') {
      els.statusBanner.textContent = `Subtitling${tabLabel}`;
    } else if (session.wsState === 'reconnecting') {
      els.statusBanner.textContent = 'Reconnecting to local ASR server...';
    } else {
      els.statusBanner.textContent = `Connecting for${tabLabel}...`;
    }
  } else if (
    !isBusy &&
    !serverOffline &&
    !drmContext &&
    !probed.mseAvailable &&
    probed.mseHookInstalled &&
    probed.hasHostPermission &&
    !probed.videoStarted &&
    !isYoutubeUrl(probed.url)
  ) {
    els.statusBanner.textContent = 'Start the video to enable Buffer Transcribe';
  } else if (!isBusy && !drmContext && isDelayedLive(probed)) {
    els.statusBanner.textContent =
      `Delayed live: ${formatBehind(probed.liveBehindSec)} behind live; transcribes ahead of you and keeps running.`;
  } else if (!isBusy && !drmContext && probed.isLive) {
    els.statusBanner.textContent =
      'Live stream. Tip: go back 5–10 min in the player to use Buffer Transcribe (more accurate subtitles; it keeps up as the stream continues).';
  } else {
    els.statusBanner.textContent = '';
  }

  if (session.lastError) {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = session.lastError;
  } else {
    els.errorBanner.hidden = true;
    els.errorBanner.textContent = '';
  }

  syncQualityAvailability();
  renderBackendMeta();
  renderTranscript();
}

function createSpeakerDot(speakerId) {
  const idx = Math.abs(Number.isInteger(speakerId) ? speakerId : 0) % SPEAKER_COLORS.length;
  const dot = document.createElement('span');
  dot.className = 'speaker-dot';
  dot.style.backgroundColor = SPEAKER_COLORS[idx];
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

function isCjkChar(ch) {
  return Boolean(ch) && /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(ch);
}

function appendTokenText(current, tokenText) {
  if (!current) return tokenText;
  if (!tokenText) return current;
  const prevLast = current[current.length - 1];
  const nextFirst = tokenText[0];
  if (isCjkChar(prevLast) && isCjkChar(nextFirst)) {
    return current + tokenText;
  }
  return `${current} ${tokenText}`;
}

function renderTranscript() {
  const session = currentState.session;
  const probed = currentState.probedTab;
  const drmContext = isCurrentContextDrm();

  els.transcriptBox.classList.toggle('is-drm', drmContext);
  els.transcriptBox.textContent = '';

  if (drmContext) {
    const displayCueCount = session?.activeMediaKey
      ? (Number.isFinite(session.cachedCueCount) ? session.cachedCueCount : 0)
      : (probed?.cachedCueCount || 0);
    const empty = document.createElement('p');
    empty.className = 'transcript-empty';
    empty.textContent = displayCueCount > 0
      ? `${displayCueCount} buffered subtitle ${displayCueCount === 1 ? 'cue' : 'cues'} active for playback. Transcript view and export are disabled on DRM-protected sites (encrypted in RAM; cleared 5 min after tab close).`
      : 'Transcript view and export are disabled on DRM-protected sites. Subtitles are buffered encrypted in RAM and cleared 5 min after closing the tab.';
    els.transcriptBox.appendChild(empty);
    return;
  }

  const items = Array.isArray(session?.transcript) ? session.transcript : [];
  const livePartial = session?.lastSubtitle && !session.lastSubtitle.isFinal
    ? session.lastSubtitle
    : null;

  if (items.length === 0 && !livePartial) {
    const empty = document.createElement('p');
    empty.className = 'transcript-empty';
    empty.textContent = 'Subtitles from the current session will appear here.';
    els.transcriptBox.appendChild(empty);
    return;
  }

  const speakerIds = new Set();
  for (const item of items) {
    if (Number.isInteger(item?.speakerId)) {
      speakerIds.add(item.speakerId);
    }
    if (Array.isArray(item?.words)) {
      for (const word of item.words) {
        if (Number.isInteger(word?.speakerId)) {
          speakerIds.add(word.speakerId);
        }
      }
    }
  }
  if (livePartial && Number.isInteger(livePartial.speakerId)) {
    speakerIds.add(livePartial.speakerId);
  }
  const showSpeakerDots = speakerIds.size > 1;

  for (const item of items) {
    const p = document.createElement('p');
    p.className = 'transcript-line';
    if (showSpeakerDots) {
      p.appendChild(createSpeakerDot(item.speakerId ?? 0));
    }
    const textSpan = document.createElement('span');
    textSpan.className = 'transcript-text';
    textSpan.textContent = item.text;
    p.appendChild(textSpan);
    els.transcriptBox.appendChild(p);
  }

  if (livePartial) {
    const p = document.createElement('p');
    p.className = 'transcript-line';
    if (showSpeakerDots) {
      p.appendChild(createSpeakerDot(livePartial.speakerId ?? 0));
    }

    const textSpan = document.createElement('span');
    textSpan.className = 'transcript-text';

    const confirmedText = typeof livePartial.confirmedText === 'string'
      ? livePartial.confirmedText.trim()
      : '';
    const liveText = typeof livePartial.liveText === 'string'
      ? livePartial.liveText.trim()
      : '';

    if (confirmedText || liveText) {
      if (confirmedText) {
        const confirmedSpan = document.createElement('span');
        confirmedSpan.className = 'transcript-confirmed';
        confirmedSpan.textContent = confirmedText;
        textSpan.appendChild(confirmedSpan);
      }
      if (confirmedText && liveText) {
        const fullText = livePartial.text || '';
        const needsSpace =
          fullText.startsWith(`${confirmedText} `) ||
          !(isCjkChar(confirmedText[confirmedText.length - 1]) && isCjkChar(liveText[0]));
        if (needsSpace) {
          textSpan.appendChild(document.createTextNode(' '));
        }
      }
      if (liveText) {
        const liveSpan = document.createElement('span');
        liveSpan.className = 'transcript-live';
        liveSpan.textContent = liveText;
        textSpan.appendChild(liveSpan);
      }
    } else {
      const liveSpan = document.createElement('span');
      liveSpan.className = 'transcript-live';
      liveSpan.textContent = livePartial.text;
      textSpan.appendChild(liveSpan);
    }

    p.appendChild(textSpan);
    els.transcriptBox.appendChild(p);
  }

  els.transcriptBox.scrollTop = els.transcriptBox.scrollHeight;
}

// 2-5, as the overlay clamps it; also set by dragging the subtitle box's top/bottom edge.
function showMaxLines(value) {
  const lines = Math.max(2, Math.min(5, Math.round(Number(value)) || 2));
  els.linesRange.value = String(lines);
  els.linesValue.textContent = String(lines);
}

function applySettingsToForm(settings) {
  if (!settings) return;
  els.languageSelect.value = settings.language || 'auto';
  els.modeSelect.value = settings.mode || 'clean';
  els.qualitySelect.value = normalizeQualityMode(settings.qualityMode);
  syncQualityAvailability();

  const stepMs = Number(settings.stepMs) || 250;
  const validSteps = [250, 400, 750];
  const matchedStep = validSteps.includes(stepMs)
    ? stepMs
    : (stepMs <= 325 ? 250 : stepMs <= 575 ? 400 : 750);
  els.stepSelect.value = String(matchedStep);

  showMaxLines(settings.maxLines);
  els.fontRange.value = String(settings.fontSize || 22);
  els.fontValue.textContent = `${settings.fontSize || 22} px`;
  const opacityPct = Math.max(30, Math.min(100, Math.round((settings.overlayOpacity ?? 0.82) * 100)));
  els.opacityRange.value = String(opacityPct);
  els.opacityValue.textContent = `${opacityPct}%`;
  els.scriptFilterToggle.checked = settings.scriptFilter !== false;
  els.wordLookupToggle.checked = settings.wordLookupEnabled !== false;
  els.wordAiToggle.checked = settings.wordAiEnabled !== false;
  els.wordAiWarmUpToggle.checked = settings.wordAiWarmUp === true;
  els.wordAiWarmUpToggle.disabled = !els.wordAiToggle.checked;
  els.wordAiBackgroundToggle.checked = settings.wordAiBackgroundNotes === true;
  els.wordAiBackgroundToggle.disabled = !els.wordAiToggle.checked;
  if (wordsEl('words-ai-tools').hidden === aiOn()) renderWords(); // AI tools follow wordAiEnabled
  els.wordTargetSelect.value = settings.wordTargetLang || 'en';
  els.wordAiEngineSelect.value = settings.wordAiEngine || 'builtin';
  els.wordAiLocalApi.value = settings.wordAiLocalApi || 'ollama';
  els.wordAiLocalUrl.value = settings.wordAiLocalUrl || LOCAL_AI_URLS.ollama;
  els.wordAiLocalModel.value = settings.wordAiLocalModel || '';
  els.wordAiGeminiModel.value = settings.wordAiGeminiModel || '';
  showAiEngineFields(settings.wordAiEngine || 'builtin');
  els.engineSelect.value = settings.engine || 'auto';
  els.serverUrl.value = settings.serverUrl || 'http://127.0.0.1:8765';
}

async function refreshState() {
  const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  if (!resp?.ok) return;
  currentState.settings = resp.settings;
  currentState.session = resp.session;
  applySettingsToForm(resp.settings);
  renderEngineChip();
  renderSession();
}

async function renderEngineChip() {
  const { activeEngine } = await chrome.storage.session.get('activeEngine');
  const capturing = currentState.session?.captureState === 'capturing';
  els.engineChip.hidden = !(capturing && activeEngine);
  els.engineChip.textContent = activeEngine === 'browser' ? 'Browser engine' : 'Native engine';
}

async function saveSetting(patch) {
  const resp = await chrome.runtime.sendMessage({
    type: 'UPDATE_SETTINGS',
    settings: patch
  });
  if (resp?.ok) {
    currentState.settings = resp.settings;
    renderSession();
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'language')) {
      await probeActiveTabCache();
    }
  }
}

async function handleToggleCapture() {
  const session = currentState.session;
  const isCapturing = session?.captureState === 'capturing';

  if (isCapturing) {
    els.toggleBtn.disabled = true;
    await chrome.runtime.sendMessage({ type: 'STOP_CAPTURE' });
    await refreshState();
    await probeActiveTabCache();
    return;
  }

  if (currentState.serverStatus === 'offline') {
    if (isWholeVideoCached(currentState.probedTab)) {
      await handleStartCacheOnly();
      return;
    }
    els.toggleBtn.disabled = true;
    const ok = await ensureServer(currentState.settings?.serverUrl || 'http://127.0.0.1:8765');
    if (!ok) {
      els.errorBanner.hidden = false;
      els.errorBanner.textContent = 'Server is off — see the server status below';
      els.toggleBtn.disabled = false;
      return;
    }
  }

  const probed = currentState.probedTab;
  const useMseBuffer =
    !isCurrentContextDrm() && Boolean(probed?.mseAvailable) && (!probed?.isLive || isDelayedLive(probed));

  els.errorBanner.hidden = true;
  els.toggleBtn.disabled = true;
  els.toggleBtn.textContent = useMseBuffer ? 'Starting Buffer...' : 'Starting...';

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      throw new Error('No active browser tab found.');
    }
    if (isInternalPageUrl(tab.url)) {
      throw new Error('Cannot capture browser internal pages. Open a normal web page with audio.');
    }

    if (useMseBuffer) {
      let mediaInfo = await probeTabMediaInfo(tab.id);
      if (!mediaInfo) {
        try {
          await injectAudioLangProbe(tab.id);
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['content/overlay-renderer.js', 'content/word-ai.js', 'content/overlay.js']
          });
          mediaInfo = await probeTabMediaInfo(tab.id);
        } catch {
          mediaInfo = null;
        }
      }

      const mediaKey =
        mediaInfo?.mediaKey ||
        currentState.probedTab.mediaKey ||
        deriveMediaKeyFromUrl(tab.url);
      const isAutoSetting = (currentState.settings?.language || 'auto').toLowerCase() === 'auto';
      const audioLanguage =
        mediaInfo?.audioLanguage ||
        (currentState.probedTab?.tabId === tab.id ? currentState.probedTab.audioLanguage : null) ||
        null;
      const audioLanguageLabel =
        mediaInfo?.audioLanguageLabel ||
        (currentState.probedTab?.tabId === tab.id ? currentState.probedTab.audioLanguageLabel : '') ||
        '';

      const resp = await chrome.runtime.sendMessage({
        type: 'START_MSE_LOOKAHEAD',
        tabId: tab.id,
        tabTitle: tab.title || '',
        mediaKey,
        ...(isAutoSetting && audioLanguage ? { audioLanguage, audioLanguageLabel } : {})
      });
      if (!resp?.ok) {
        throw new Error(resp?.error || 'Failed to start buffer transcribe.');
      }
      return;
    }

    // Acquire tabCapture streamId directly inside the user gesture
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });

    // Inject the MAIN-world audio probe and floating subtitle overlay into the active tab
    await injectAudioLangProbe(tab.id);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/overlay-renderer.js', 'content/word-ai.js', 'content/overlay.js']
    });

    const isAutoSetting = (currentState.settings?.language || 'auto').toLowerCase() === 'auto';
    const mediaInfo = isAutoSetting ? await probeTabMediaInfo(tab.id) : null;
    const audioLanguage =
      mediaInfo?.audioLanguage ||
      (currentState.probedTab?.tabId === tab.id ? currentState.probedTab.audioLanguage : null) ||
      null;
    const audioLanguageLabel =
      mediaInfo?.audioLanguageLabel ||
      (currentState.probedTab?.tabId === tab.id ? currentState.probedTab.audioLanguageLabel : '') ||
      '';

    const resp = await chrome.runtime.sendMessage({
      type: 'START_CAPTURE',
      tabId: tab.id,
      tabTitle: tab.title || '',
      tabUrl: tab.url || '',
      isDrm: Boolean(currentState.probedTab?.hasDrm || isDrmUrl(tab.url)),
      ...(isAutoSetting && audioLanguage ? { audioLanguage, audioLanguageLabel } : {}),
      streamId
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || 'Failed to start subtitle capture.');
    }
  } catch (err) {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = err?.message || String(err);
  } finally {
    await refreshState();
    await probeActiveTabCache();
  }
}

async function handleStartLookahead() {
  const probedOrigin = currentState.probedTab?.originPattern;
  if (probedOrigin && !currentState.probedTab?.hasHostPermission) {
    try {
      const granted = await chrome.permissions.request({ origins: [probedOrigin] });
      if (!granted) {
        els.errorBanner.hidden = false;
        els.errorBanner.textContent =
          `Site permission for ${probedOrigin} is required to run Lookahead mode on this website.`;
        return;
      }
      currentState.probedTab.hasHostPermission = true;
    } catch (err) {
      els.errorBanner.hidden = false;
      els.errorBanner.textContent = err?.message || String(err);
      return;
    }
  }

  els.errorBanner.hidden = true;
  els.lookaheadBtn.disabled = true;
  els.toggleBtn.disabled = true;
  els.toggleBtn.textContent = 'Starting Lookahead...';

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      throw new Error('No active browser tab found.');
    }
    if (isInternalPageUrl(tab.url)) {
      throw new Error('Cannot capture browser internal pages. Open a normal web page with audio.');
    }

    const originPattern = getOriginPattern(tab.url);
    if (!originPattern) {
      throw new Error('Lookahead mode requires a standard http(s) web page.');
    }
    const hasPerm = await chrome.permissions.contains({ origins: [originPattern] });
    if (!hasPerm) {
      currentState.probedTab.originPattern = originPattern;
      currentState.probedTab.hasHostPermission = false;
      throw new Error(`Click Lookahead again to grant site access for ${originPattern}.`);
    }

    let mediaInfo = await probeTabMediaInfo(tab.id);
    if (!mediaInfo) {
      try {
        await injectAudioLangProbe(tab.id);
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content/overlay-renderer.js', 'content/word-ai.js', 'content/overlay.js']
        });
        mediaInfo = await probeTabMediaInfo(tab.id);
      } catch {
        mediaInfo = null;
      }
    }

    const mediaKey =
      mediaInfo?.mediaKey ||
      currentState.probedTab.mediaKey ||
      deriveMediaKeyFromUrl(tab.url);
    const isAutoSetting = (currentState.settings?.language || 'auto').toLowerCase() === 'auto';
    const audioLanguage =
      mediaInfo?.audioLanguage ||
      (currentState.probedTab?.tabId === tab.id ? currentState.probedTab.audioLanguage : null) ||
      null;
    const audioLanguageLabel =
      mediaInfo?.audioLanguageLabel ||
      (currentState.probedTab?.tabId === tab.id ? currentState.probedTab.audioLanguageLabel : '') ||
      '';

    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });

    let initialTime = 0;
    if (mediaInfo && Number.isFinite(mediaInfo.currentTime)) {
      initialTime = Math.max(0, mediaInfo.currentTime);
    } else {
      try {
        const [execResult] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: readActiveVideoSnapshotInPage
        });
        if (Number.isFinite(execResult?.result?.currentTime)) {
          initialTime = Math.max(0, execResult.result.currentTime);
        }
      } catch {
        initialTime = 0;
      }
    }

    const resp = await chrome.runtime.sendMessage({
      type: 'START_LOOKAHEAD',
      tabId: tab.id,
      tabTitle: tab.title || '',
      tabUrl: tab.url || '',
      initialTime,
      mediaKey,
      isDrm: Boolean(mediaInfo?.hasDrm || isDrmUrl(tab.url) || isDrmMediaKey(mediaKey)),
      ...(isAutoSetting && audioLanguage ? { audioLanguage, audioLanguageLabel } : {}),
      streamId
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || 'Failed to start Lookahead mode.');
    }
  } catch (err) {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = err?.message || String(err);
  } finally {
    await refreshState();
    await probeActiveTabCache();
  }
}

async function handleEnableSiteBuffer() {
  const probed = currentState.probedTab;
  const originPattern = probed?.originPattern;

  let justGranted = false;
  if (!probed?.hasHostPermission && originPattern) {
    const origins = [originPattern, ...(probed.playerFrameOrigins || [])];
    try {
      const granted = await chrome.permissions.request({ origins });
      if (!granted) {
        els.errorBanner.hidden = false;
        els.errorBanner.textContent =
          `Site permission for ${origins.join(', ')} is required to enable Buffer Transcribe on this website.`;
        return;
      }
      currentState.probedTab.hasHostPermission = true;
      await chrome.runtime.sendMessage({ type: 'SYNC_MSE_CONTENT_SCRIPTS' });
      justGranted = true; // the buffer hook only attaches on page load: reload now
    } catch (err) {
      els.errorBanner.hidden = false;
      els.errorBanner.textContent = err?.message || String(err);
      return;
    }
  }

  if (probed?.tabId != null && (justGranted || !probed?.mseHookInstalled)) {
    els.errorBanner.hidden = true;
    els.enableBufferBtn.disabled = true;
    els.statusBanner.textContent = 'Reloading tab to enable Buffer Transcribe...';
    try {
      await chrome.tabs.reload(probed.tabId);
      setTimeout(async () => {
        await probeActiveTabCache();
        pollUntilMseAvailable();
      }, 1500);
    } catch (err) {
      els.errorBanner.hidden = false;
      els.errorBanner.textContent = err?.message || String(err);
      els.enableBufferBtn.disabled = false;
    }
  }
}

async function handleResyncLeadTab() {
  els.errorBanner.hidden = true;
  els.resyncLeadBtn.disabled = true;
  const prevLabel = els.resyncLeadBtn.textContent;
  els.resyncLeadBtn.textContent = 'Re-syncing lead tab...';

  try {
    const resp = await chrome.runtime.sendMessage({ type: 'RESYNC_LEAD_TAB' });
    if (!resp?.ok) {
      throw new Error(resp?.error || 'Failed to re-sync lead tab.');
    }
  } catch (err) {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = err?.message || String(err);
  } finally {
    els.resyncLeadBtn.textContent = prevLabel;
    await refreshState();
  }
}

async function handleStartCacheOnly() {
  els.errorBanner.hidden = true;
  els.cachePlayBtn.disabled = true;
  els.toggleBtn.disabled = true;
  els.cachePlayBtn.textContent = 'Starting offline playback...';

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      throw new Error('No active browser tab found.');
    }
    if (isInternalPageUrl(tab.url)) {
      throw new Error('Cannot play subtitles on browser internal pages. Open a web page with video.');
    }

    await injectAudioLangProbe(tab.id);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/overlay-renderer.js', 'content/word-ai.js', 'content/overlay.js']
    });

    const language = currentState.settings?.language || 'auto';
    const isAutoSetting = language.toLowerCase() === 'auto';
    const mediaInfo = await probeTabMediaInfo(tab.id);
    const audioLanguage =
      mediaInfo?.audioLanguage ||
      (currentState.probedTab?.tabId === tab.id ? currentState.probedTab.audioLanguage : null) ||
      null;
    const audioLanguageLabel =
      mediaInfo?.audioLanguageLabel ||
      (currentState.probedTab?.tabId === tab.id ? currentState.probedTab.audioLanguageLabel : '') ||
      '';
    let mediaKey = currentState.probedTab.mediaKey || deriveMediaKeyFromUrl(tab.url);

    if (mediaInfo?.mediaKey && mediaInfo.mediaKey !== mediaKey) {
      const probeResp = await chrome.runtime.sendMessage({
        type: 'PROBE_TAB_CACHE',
        mediaKey: mediaInfo.mediaKey,
        language,
        ...(isAutoSetting && audioLanguage ? { audioLanguage, audioLanguageLabel } : {})
      });
      if (probeResp?.ok && probeResp.cueCount > 0) {
        mediaKey = mediaInfo.mediaKey;
      }
    } else if (!mediaKey && mediaInfo?.mediaKey) {
      mediaKey = mediaInfo.mediaKey;
    }

    if (!mediaKey) {
      throw new Error('Could not identify a video on the active tab.');
    }

    const resp = await chrome.runtime.sendMessage({
      type: 'START_CACHE_ONLY',
      tabId: tab.id,
      tabTitle: tab.title || '',
      tabUrl: tab.url || '',
      mediaKey,
      isDrm: Boolean(mediaInfo?.hasDrm || isDrmUrl(tab.url) || isDrmMediaKey(mediaKey)),
      ...(isAutoSetting && audioLanguage ? { audioLanguage, audioLanguageLabel } : {})
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || 'Failed to start cached subtitle playback.');
    }
  } catch (err) {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = err?.message || String(err);
  } finally {
    await refreshState();
    await probeActiveTabCache();
  }
}

async function handleImportSrt(file) {
  if (!file) return;
  els.errorBanner.hidden = true;
  els.importSrtBtn.disabled = true;

  try {
    const srtText = await file.text();
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || isInternalPageUrl(tab.url)) {
      throw new Error('Open a web page with a video before importing an .srt file.');
    }

    const mediaInfo = await probeTabMediaInfo(tab.id);
    const mediaKey =
      mediaInfo?.mediaKey ||
      currentState.session?.activeMediaKey ||
      currentState.probedTab.mediaKey ||
      deriveMediaKeyFromUrl(tab.url);

    if (!mediaKey) {
      throw new Error('Could not determine a video key for the active tab.');
    }

    const language = currentState.settings?.language || 'auto';
    const isAutoSetting = language.toLowerCase() === 'auto';
    const audioLanguage =
      mediaInfo?.audioLanguage ||
      (currentState.probedTab?.tabId === tab.id ? currentState.probedTab.audioLanguage : null) ||
      null;
    const audioLanguageLabel =
      mediaInfo?.audioLanguageLabel ||
      (currentState.probedTab?.tabId === tab.id ? currentState.probedTab.audioLanguageLabel : '') ||
      '';

    const resp = await chrome.runtime.sendMessage({
      type: 'IMPORT_SRT',
      mediaKey,
      language,
      ...(isAutoSetting && audioLanguage ? { audioLanguage, audioLanguageLabel } : {}),
      title: tab.title || '',
      url: tab.url || '',
      isDrm: Boolean(mediaInfo?.hasDrm || isDrmUrl(tab.url) || isDrmMediaKey(mediaKey)),
      srtText,
      tabId: tab.id
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || 'Failed to import .srt file.');
    }

    await refreshState();
    await probeActiveTabCache();

    const prevLabel = els.importSrtBtn.textContent;
    els.importSrtBtn.textContent = `Imported (${resp.cueCount})`;
    setTimeout(() => {
      els.importSrtBtn.textContent = prevLabel;
    }, 1600);
  } catch (err) {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = err?.message || String(err);
  } finally {
    els.importSrtBtn.disabled = false;
    els.importSrtInput.value = '';
  }
}

function getPlainTranscript() {
  const items = currentState.session?.transcript || [];
  return items.map((item) => item.text).join('\n');
}

function formatSrtTimestamp(sec) {
  const clampedMs = Math.max(0, Math.round((Number.isFinite(sec) ? sec : 0) * 1000));
  const hours = Math.floor(clampedMs / 3_600_000);
  const minutes = Math.floor((clampedMs % 3_600_000) / 60_000);
  const seconds = Math.floor((clampedMs % 60_000) / 1000);
  const millis = clampedMs % 1000;
  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')},` +
    `${String(millis).padStart(3, '0')}`
  );
}

function collectTimedWords(transcript) {
  const ordered = (transcript || [])
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const aStart = typeof a.item?.startSec === 'number' && Number.isFinite(a.item.startSec)
        ? a.item.startSec
        : null;
      const bStart = typeof b.item?.startSec === 'number' && Number.isFinite(b.item.startSec)
        ? b.item.startSec
        : null;
      if (aStart !== null && bStart !== null && aStart !== bStart) {
        return aStart - bStart;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.item);

  const timedWords = [];
  let cursorSec = 0;

  for (const item of ordered) {
    if (!item || item.isFinal === false) continue;
    const defaultSpeakerId = Number.isInteger(item.speakerId) ? item.speakerId : 0;

    if (Array.isArray(item.words) && item.words.length > 0) {
      for (const word of item.words) {
        const text = String(word?.text || '').trim();
        if (!text) continue;
        const start = typeof word.start === 'number' && Number.isFinite(word.start)
          ? Math.max(0, word.start)
          : cursorSec;
        const end = typeof word.end === 'number' && Number.isFinite(word.end)
          ? Math.max(start, word.end)
          : start + 0.3;
        const speakerId = Number.isInteger(word.speakerId) ? word.speakerId : defaultSpeakerId;
        timedWords.push({ text, start, end, speakerId });
        cursorSec = Math.max(cursorSec, end);
      }
      continue;
    }

    const tokens = String(item.text || '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;

    const segStart = typeof item.startSec === 'number' && Number.isFinite(item.startSec)
      ? Math.max(0, item.startSec)
      : cursorSec;
    let segEnd;
    if (typeof item.endSec === 'number' && Number.isFinite(item.endSec) && item.endSec > segStart) {
      segEnd = item.endSec;
    } else if (typeof item.audioSec === 'number' && Number.isFinite(item.audioSec) && item.audioSec > 0) {
      segEnd = segStart + item.audioSec;
    } else {
      segEnd = segStart + Math.max(0.5, tokens.length * 0.35);
    }

    const duration = Math.max(SRT_MIN_CUE_DURATION_SEC, segEnd - segStart);
    const totalWeight = tokens.reduce((sum, tok) => sum + Math.max(1, tok.length), 0);
    let pos = segStart;

    for (const token of tokens) {
      const share = duration * (Math.max(1, token.length) / totalWeight);
      const end = pos + share;
      timedWords.push({ text: token, start: pos, end, speakerId: defaultSpeakerId });
      pos = end;
    }
    cursorSec = Math.max(cursorSec, segEnd);
  }

  return timedWords;
}

function joinWordTexts(words) {
  let out = '';
  for (const w of words) {
    out = appendTokenText(out, w.text);
  }
  return out;
}

function wrapBalancedLines(text, maxCharsPerLine, maxLines = SRT_MAX_LINES) {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxCharsPerLine) return [clean];
  if (maxLines <= 1) return null;

  const midpoint = clean.length / 2;
  let bestSplit = -1;
  let bestScore = Infinity;

  for (let i = 1; i < clean.length; i++) {
    let left;
    let right;
    if (clean[i] === ' ') {
      left = clean.slice(0, i).trimEnd();
      right = clean.slice(i + 1).trimStart();
    } else if (isCjkChar(clean[i - 1]) && isCjkChar(clean[i])) {
      left = clean.slice(0, i);
      right = clean.slice(i);
    } else {
      continue;
    }

    if (!left || !right) continue;
    if (left.length > maxCharsPerLine || right.length > maxCharsPerLine) continue;

    // Prefer balanced lines (slightly bottom-heavy on ties)
    const dist = Math.abs(left.length - midpoint) + (left.length > right.length ? 0.25 : 0);
    if (dist < bestScore) {
      bestScore = dist;
      bestSplit = i;
    }
  }

  if (bestSplit < 0) return null;
  if (clean[bestSplit] === ' ') {
    return [clean.slice(0, bestSplit).trimEnd(), clean.slice(bestSplit + 1).trimStart()];
  }
  return [clean.slice(0, bestSplit), clean.slice(bestSplit)];
}

function cueNeedsLeadingDash(cue, prevCueEndSec, prevCueLastSpeakerId) {
  if (cue.turns.length > 1) return true;
  if (
    prevCueLastSpeakerId !== null &&
    cue.turns[0].speakerId !== prevCueLastSpeakerId &&
    prevCueEndSec !== null &&
    cue.start - prevCueEndSec <= SRT_SPEAKER_SWITCH_DASH_SEC
  ) {
    return true;
  }
  return false;
}

function formatCueLines(cue, prevCueEndSec, prevCueLastSpeakerId, allowSingleWordOverflow = false) {
  const useDash = cueNeedsLeadingDash(cue, prevCueEndSec, prevCueLastSpeakerId);

  if (cue.turns.length === 1) {
    const raw = joinWordTexts(cue.turns[0].words);
    const prefixed = useDash ? `- ${raw}` : raw;
    const wrapped = wrapBalancedLines(prefixed, SRT_MAX_CHARS_PER_LINE, SRT_MAX_LINES);
    if (wrapped) return wrapped;
    if (allowSingleWordOverflow && cue.turns[0].words.length === 1) {
      return [prefixed];
    }
    return null;
  }

  if (cue.turns.length === 2) {
    const line1 = `- ${joinWordTexts(cue.turns[0].words)}`;
    const line2 = `- ${joinWordTexts(cue.turns[1].words)}`;
    if (line1.length <= SRT_MAX_CHARS_PER_LINE && line2.length <= SRT_MAX_CHARS_PER_LINE) {
      return [line1, line2];
    }
    return null;
  }

  return null;
}

function buildSrt(transcript) {
  const words = collectTimedWords(transcript);
  if (words.length === 0) return '';

  const cues = [];
  let currentCue = null;
  let prevCueEndSec = null;
  let prevCueLastSpeakerId = null;

  const flushCurrentCue = () => {
    if (!currentCue) return;
    const lines = formatCueLines(currentCue, prevCueEndSec, prevCueLastSpeakerId, true);
    if (lines && lines.length > 0) {
      const lastTurn = currentCue.turns[currentCue.turns.length - 1];
      cues.push({
        start: currentCue.start,
        end: currentCue.end,
        lines
      });
      prevCueEndSec = currentCue.end;
      prevCueLastSpeakerId = lastTurn.speakerId;
    }
    currentCue = null;
  };

  const startNewCue = (word) => {
    currentCue = {
      start: word.start,
      end: word.end,
      turns: [{ speakerId: word.speakerId, words: [word] }]
    };
  };

  const cueTextLength = (cue) =>
    cue.turns.reduce((sum, turn) => sum + joinWordTexts(turn.words).length, 0);

  for (const word of words) {
    if (!currentCue) {
      startNewCue(word);
    } else {
      const pauseSec = word.start - currentCue.end;
      const nextEnd = Math.max(currentCue.end, word.end);
      const exceedsDuration = nextEnd - currentCue.start > SRT_MAX_CUE_DURATION_SEC;

      if (pauseSec > SRT_PAUSE_BREAK_SEC || exceedsDuration) {
        flushCurrentCue();
        startNewCue(word);
      } else {
        const lastTurn = currentCue.turns[currentCue.turns.length - 1];
        let candidate;
        if (word.speakerId !== lastTurn.speakerId) {
          candidate = {
            start: currentCue.start,
            end: nextEnd,
            turns: [...currentCue.turns, { speakerId: word.speakerId, words: [word] }]
          };
        } else {
          candidate = {
            start: currentCue.start,
            end: nextEnd,
            turns: [
              ...currentCue.turns.slice(0, -1),
              { speakerId: lastTurn.speakerId, words: [...lastTurn.words, word] }
            ]
          };
        }

        if (formatCueLines(candidate, prevCueEndSec, prevCueLastSpeakerId, false)) {
          currentCue = candidate;
        } else {
          flushCurrentCue();
          startNewCue(word);
        }
      }
    }

    if (
      /[.?!]["')\u201d\u2019\]]*$/.test(word.text) &&
      cueTextLength(currentCue) >= SRT_MIN_SENTENCE_BREAK_CHARS
    ) {
      flushCurrentCue();
    }
  }

  flushCurrentCue();

  const allImportedSrt =
    Array.isArray(transcript) &&
    transcript.length > 0 &&
    transcript.every((item) => typeof item?.id === 'string' && item.id.startsWith('srt-'));
  const leadInSec = allImportedSrt ? 0 : SRT_LEAD_IN_SEC;
  const tailHoldSec = allImportedSrt ? 0 : SRT_TAIL_HOLD_SEC;

  // Preserve raw speech bounds before applying anticipation & minimum duration
  const timed = cues.map((cue) => {
    const speechStart = Math.max(0, cue.start);
    const speechEnd = Math.max(speechStart, cue.end);
    return {
      ...cue,
      speechStart,
      speechEnd,
      start: speechStart,
      end: speechEnd
    };
  });

  // Pass 1: anticipate start slightly without stealing the previous cue's minimum reading time
  for (let i = 0; i < timed.length; i++) {
    const cue = timed[i];
    let start = Math.max(0, cue.speechStart - leadInSec);
    if (i > 0) {
      const prev = timed[i - 1];
      const floorFromPrevSpeech = Math.min(cue.speechStart, prev.speechEnd);
      const prevMinEnd = prev.start + SRT_MIN_CUE_DURATION_SEC + SRT_MIN_GAP_SEC;
      const floorFromPrevMin = Math.min(cue.speechStart, prevMinEnd);
      start = Math.max(start, floorFromPrevSpeech, floorFromPrevMin);
    }
    cue.start = start;
  }

  // Pass 2: enforce minimum readable duration + tail hold, clamped cleanly before next cue
  for (let i = 0; i < timed.length; i++) {
    const cue = timed[i];
    const desiredEnd = Math.max(
      cue.speechEnd + tailHoldSec,
      cue.speechStart + SRT_MIN_CUE_DURATION_SEC,
      cue.start + SRT_MIN_CUE_DURATION_SEC
    );
    let end = desiredEnd;
    if (i + 1 < timed.length) {
      const nextStart = timed[i + 1].start;
      if (end > nextStart - SRT_MIN_GAP_SEC) {
        end = Math.max(
          Math.min(desiredEnd, nextStart - SRT_MIN_GAP_SEC),
          Math.min(nextStart, Math.max(cue.speechEnd, cue.start + 0.35))
        );
      }
      if (end > nextStart) {
        timed[i + 1].start = end;
      }
    }
    cue.end = Math.max(cue.start + 0.1, end);
  }

  return timed
    .map((cue, index) => {
      const startTs = formatSrtTimestamp(cue.start);
      const endTs = formatSrtTimestamp(cue.end);
      return `${index + 1}\n${startTs} --> ${endTs}\n${cue.lines.join('\n')}`;
    })
    .join('\n\n');
}

function buildSrtFilename(mediaKey, language) {
  if (typeof mediaKey === 'string' && mediaKey.trim()) {
    const safeKey = mediaKey
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80);
    const safeLang = (language || 'auto')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-|-$/g, '') || 'auto';
    if (safeKey) {
      return `subdat-${safeKey}-${safeLang}.srt`;
    }
  }
  return `subdat-${new Date().toISOString().replace(/[:.]/g, '-')}.srt`;
}

function wireEvents() {
  initTabs();
  initWords();
  wireAiEngine();

  els.toggleBtn.addEventListener('click', () => {
    handleToggleCapture();
  });

  els.enableBufferBtn.addEventListener('click', () => {
    handleEnableSiteBuffer();
  });

  els.lookaheadBtn.addEventListener('click', () => {
    handleStartLookahead();
  });

  els.resyncLeadBtn.addEventListener('click', () => {
    handleResyncLeadTab();
  });

  els.cachePlayBtn.addEventListener('click', () => {
    handleStartCacheOnly();
  });

  for (const box of document.querySelectorAll('[data-btn-group]')) {
    box.addEventListener('change', () => {
      saveSetting({
        visibleButtons: { ...currentState.settings?.visibleButtons, [box.dataset.btnGroup]: box.checked }
      });
    });
  }

  els.languageSelect.addEventListener('change', () => {
    saveSetting({ language: els.languageSelect.value });
  });

  els.modeSelect.addEventListener('change', () => {
    saveSetting({ mode: els.modeSelect.value });
  });

  els.engineSelect.addEventListener('change', async () => {
    await saveSetting({ engine: els.engineSelect.value });
    await checkServerHealth(currentState.settings?.serverUrl || 'http://127.0.0.1:8765');
  });
  els.qualitySelect.addEventListener('change', async () => {
    await saveSetting({ qualityMode: els.qualitySelect.value });
    syncQualityAvailability();
  });

  els.stepSelect.addEventListener('change', () => {
    saveSetting({ stepMs: Number(els.stepSelect.value) });
  });

  els.linesRange.addEventListener('input', () => {
    showMaxLines(els.linesRange.value);
    saveSetting({ maxLines: Number(els.linesRange.value) });
  });

  els.fontRange.addEventListener('input', () => {
    const size = Number(els.fontRange.value);
    els.fontValue.textContent = `${size} px`;
    saveSetting({ fontSize: size });
  });

  els.opacityRange.addEventListener('input', () => {
    const pct = Number(els.opacityRange.value);
    els.opacityValue.textContent = `${pct}%`;
    saveSetting({ overlayOpacity: pct / 100 });
  });

  els.scriptFilterToggle.addEventListener('change', () => {
    saveSetting({ scriptFilter: els.scriptFilterToggle.checked });
  });

  els.wordLookupToggle.addEventListener('change', () => {
    saveSetting({ wordLookupEnabled: els.wordLookupToggle.checked });
  });
  els.wordAiToggle.addEventListener('change', async () => {
    els.wordAiWarmUpToggle.disabled = !els.wordAiToggle.checked;
    els.wordAiBackgroundToggle.disabled = !els.wordAiToggle.checked;
    await saveSetting({ wordAiEnabled: els.wordAiToggle.checked });
    renderWords();
  });
  els.wordAiBackgroundToggle.addEventListener('change', () => {
    saveSetting({ wordAiBackgroundNotes: els.wordAiBackgroundToggle.checked });
  });
  els.wordAiWarmUpToggle.addEventListener('change', () => {
    saveSetting({ wordAiWarmUp: els.wordAiWarmUpToggle.checked });
  });
  els.wordTargetSelect.addEventListener('change', () => {
    saveSetting({ wordTargetLang: els.wordTargetSelect.value });
  });

  els.serverUrl.addEventListener('change', async () => {
    const url = els.serverUrl.value.trim() || 'http://127.0.0.1:8765';
    els.serverUrl.value = url;
    await saveSetting({ serverUrl: url });
    await checkServerHealth(url);
  });

  els.recheckBtn.addEventListener('click', () => {
    checkServerHealth(els.serverUrl.value);
  });

  els.copyBtn.addEventListener('click', async () => {
    if (isCurrentContextDrm()) return;
    const text = getPlainTranscript();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      const prev = els.copyBtn.textContent;
      els.copyBtn.textContent = 'Copied!';
      setTimeout(() => {
        els.copyBtn.textContent = prev;
      }, 1200);
    } catch {
      // Ignore clipboard permission errors
    }
  });

  els.importSrtBtn.addEventListener('click', () => {
    els.importSrtInput.click();
  });

  els.importSrtInput.addEventListener('change', () => {
    const file = els.importSrtInput.files?.[0];
    if (file) {
      handleImportSrt(file);
    }
  });

  els.downloadSrtBtn.addEventListener('click', () => {
    if (isCurrentContextDrm()) return;
    const srt = buildSrt(currentState.session?.transcript || []);
    if (!srt) return;
    const blob = new Blob([`${srt}\n`], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = buildSrtFilename(
      currentState.session?.activeMediaKey,
      currentState.session?.effectiveCacheLanguage || currentState.settings?.language
    );
    a.click();
    URL.revokeObjectURL(url);
  });

  els.downloadBtn.addEventListener('click', () => {
    if (isCurrentContextDrm()) return;
    const text = getPlainTranscript();
    if (!text) return;
    const blob = new Blob([`${text}\n`], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `subdat-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  });

  const clearCache = async (all) => {
    const mediaKey = currentState.session?.activeMediaKey || currentState.probedTab.mediaKey || null;
    const isAutoSetting = (currentState.settings?.language || 'auto').toLowerCase() === 'auto';
    const audioLanguage = currentState.session?.activeMediaKey
      ? currentState.session?.detectedAudioLanguage
      : currentState.probedTab?.audioLanguage;
    await chrome.runtime.sendMessage({
      type: 'CLEAR_TITLE_CACHE',
      mediaKey,
      ...(all ? { all: true } : {}),
      ...(isAutoSetting && audioLanguage ? { audioLanguage } : {})
    });
    await refreshState();
    await probeActiveTabCache();
  };

  els.clearCacheBtn.addEventListener('click', async () => {
    els.clearCacheBtn.disabled = true;
    await clearCache(false);
  });

  // Hours of Buffer Transcribe work: the first click only arms it.
  let clearAllArmed = null;
  els.clearAllCacheBtn.addEventListener('click', async () => {
    if (!clearAllArmed) {
      els.clearAllCacheBtn.textContent = 'Click again to delete every film\'s subtitles';
      clearAllArmed = setTimeout(() => {
        clearAllArmed = null;
        els.clearAllCacheBtn.textContent = 'Clear all cached subtitles';
      }, 4000);
      return;
    }
    clearTimeout(clearAllArmed);
    clearAllArmed = null;
    els.clearAllCacheBtn.disabled = true;
    await clearCache(true);
    els.clearAllCacheBtn.textContent = 'All cached subtitles cleared';
    setTimeout(() => {
      els.clearAllCacheBtn.textContent = 'Clear all cached subtitles';
      els.clearAllCacheBtn.disabled = false;
    }, 2000);
  });

  els.clearBtn.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_TRANSCRIPT' });
    await refreshState();
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message) return;
    if (message.type === 'SESSION_CHANGED') {
      refreshState();
    } else if (message.type === 'SUBTITLE_UPDATE' && currentState.session) {
      if (isCurrentContextDrm()) {
        renderSession();
        return;
      }
      currentState.session.lastSubtitle = message.subtitle;
      if (message.subtitle.isFinal) {
        const list = currentState.session.transcript || [];
        const idx = list.findIndex((i) => i.id === message.subtitle.id);
        if (idx >= 0) list[idx] = message.subtitle;
        else list.push(message.subtitle);
        if (list.length > MAX_TRANSCRIPT_ITEMS) {
          list.splice(0, list.length - MAX_TRANSCRIPT_ITEMS);
        }
        currentState.session.transcript = list;
      }
      renderSession();
    } else if (message.type === 'AUDIO_LEVEL') {
      const pct = Math.min(100, Math.round((message.rms || 0) * 650));
      els.meterFill.style.inlineSize = `${pct}%`;
    }
  });
}

// --- Stats tab: transcription speed (see recordSpeedSample in the service worker) ---
const MODE_LABELS = { live: 'Live', 'mse-preload': 'Buffer', lookahead: 'Lookahead', 'cache-only': 'Cached' };
const VERY_SLOW_SPEED = 1.25; // red: barely keeping up with the audio
const SLOW_SPEED = 2; // yellow: little headroom
const MUCH_SLOWER_RATIO = 0.3; // yellow: under 30% of this machine's usual speed
const BASELINE_MIN_AUDIO_SEC = 60; // history needed before "usual" means anything

const speedOf = (audioSec, ms) => (ms > 0 ? (audioSec * 1000) / ms : null);
const speedText = (speed) => (speed == null ? '–' : `${speed < 10 ? speed.toFixed(1) : Math.round(speed)}×`);

// Usual speeds are keyed by engine + model: browser and native never mix. Old history has no engine (= native).
const usualKey = (engine, model) => `${engine === 'browser' ? 'browser' : 'native'}|${model}`;
const engineOf = (s) => (s?.engine === 'browser' ? 'browser' : 'native');
const modeModelLabel = (s) => `${MODE_LABELS[s.mode] || s.mode} · ${Object.keys(s.models || {}).join(', ')} · ${engineOf(s)}`;

// Usual speed per engine+model on this machine, from finished sessions.
function usualSpeeds(history) {
  const totals = {};
  for (const h of history) {
    for (const [model, m] of Object.entries(h.models || {})) {
      if (typeof m !== 'object') continue; // pre-per-model entries
      const t = (totals[usualKey(h.engine, model)] ??= { audioSec: 0, wallMs: 0 });
      t.audioSec += m.audioSec;
      t.wallMs += m.wallMs;
    }
  }
  const usual = {};
  for (const [model, t] of Object.entries(totals)) {
    if (t.audioSec >= BASELINE_MIN_AUDIO_SEC) usual[model] = speedOf(t.audioSec, t.wallMs);
  }
  return usual;
}

// Absolute limits always apply; the comparison with the usual speed only when one is known.
function speedLevel(speed, usual) {
  if (speed == null) return null;
  if (speed < VERY_SLOW_SPEED) return 'bad';
  if (speed < SLOW_SPEED || (usual && speed < usual * MUCH_SLOWER_RATIO)) return 'warn';
  return null;
}

function mainModel(models) {
  return Object.entries(models || {}).sort((x, y) => (y[1]?.chunks ?? y[1]) - (x[1]?.chunks ?? x[1]))[0]?.[0] || null;
}

function statsTable(headers, rows) {
  const table = document.createElement('table');
  table.className = 'stats-table';
  if (headers) {
    const head = table.createTHead().insertRow();
    for (const h of headers) {
      const th = document.createElement('th');
      th.textContent = h;
      head.appendChild(th);
    }
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const cell of row) {
      const td = tr.insertCell();
      td.textContent = typeof cell === 'object' ? cell.text : cell;
      if (cell?.level) td.className = `stats-${cell.level}`;
    }
  }
  return table;
}

const statsNote = (text, className = 'server-meta') => Object.assign(document.createElement('p'), { className, textContent: text });

const welcomeLink = () => Object.assign(document.createElement('a'), { href: '../welcome/welcome.html', target: '_blank', className: 'setup-link', textContent: 'Set up the native engine' });

function speedAlert(recentSpeed, usual, engine = 'native', nativeUsual = null) {
  const level = speedLevel(recentSpeed, usual);
  if (!level) return null;
  let text;
  if (engine === 'browser' && recentSpeed < SLOW_SPEED) {
    text = `Transcription in the browser is slow (${speedText(recentSpeed)} real time). The native engine is usually much faster${nativeUsual ? `; on this machine it ran at ${speedText(nativeUsual)}` : ''}.`;
    const p = statsNote(`${text} `, `stats-alert stats-alert-${level}`);
    p.append(welcomeLink());
    return p;
  }
  if (level === 'bad') {
    text = `Transcription is slow (${speedText(recentSpeed)} real time): it is barely keeping up with the audio, so subtitles may lag behind or be skipped. Try a smaller model or close other GPU-heavy apps.`;
  } else if (recentSpeed < SLOW_SPEED) {
    text = `Transcription is slow (${speedText(recentSpeed)} real time): subtitles may arrive late. Try a smaller model or close other GPU-heavy apps.`;
  } else {
    text = `Transcription is much slower than usual on this machine (${speedText(recentSpeed)}, usually ${speedText(usual)}). Something else may be using the GPU.`;
  }
  return statsNote(text, `stats-alert stats-alert-${level}`);
}

async function renderStats() {
  const [{ speedStats: cur }, { speedHistory: history = [] }] = await Promise.all([
    chrome.storage.session.get('speedStats'),
    chrome.storage.local.get('speedHistory')
  ]);
  const usual = usualSpeeds(history);

  const currentEl = document.getElementById('stats-current');
  if (!cur?.chunks) {
    currentEl.replaceChildren(statsNote('No transcription running.'));
  } else {
    const model = mainModel(cur.models);
    const engine = engineOf(cur);
    const key = usualKey(engine, model);
    const recent = cur.recent || [];
    const recentSpeed = speedOf(recent.reduce((t, c) => t + c.audioSec, 0), recent.reduce((t, c) => t + c.ms, 0));
    const sessionSpeed = speedOf(cur.audioSec, cur.wallMs);
    const summary = statsTable(null, [
      ['Mode · model', modeModelLabel(cur)],
      ['Chunks · audio', `${cur.chunks} · ${formatClock(cur.audioSec)}`],
      ['Speed: recent · session', { text: `${speedText(recentSpeed)} · ${speedText(sessionSpeed)}`, level: speedLevel(Math.min(recentSpeed, sessionSpeed), usual[key]) }],
      ['Usual on this machine', usual[key] ? speedText(usual[key]) : 'not enough history yet'],
      ['Avg / max per chunk', `${Math.round(cur.wallMs / cur.chunks)} / ${Math.round(cur.maxMs)} ms`],
      ['Chunks under 2× · 1.25×', { text: `${cur.slowChunks} · ${cur.verySlowChunks}`, level: cur.verySlowChunks ? 'bad' : cur.slowChunks ? 'warn' : null }]
    ]);
    const last = statsTable(['Last chunks', 'Time', 'Speed'], [...recent].reverse().slice(0, 8).map((c) => {
      const speed = speedOf(c.audioSec, c.ms);
      // Per chunk only the absolute limits: short chunks carry a fixed cost, so they always
      // look slower than the usual (whole-session) speed.
      return [`${c.audioSec.toFixed(1)} s · ${c.model}`, `${Math.round(c.ms)} ms`, { text: speedText(speed), level: speedLevel(speed, null) }];
    }));
    let browserNote = null;
    if (engine === 'browser') {
      browserNote = statsNote('Running in the browser engine — install the native engine for faster subtitles. ');
      browserNote.append(welcomeLink());
    }
    currentEl.replaceChildren(...[speedAlert(recentSpeed, usual[key], engine, usual[usualKey('native', model)]), browserNote, summary, last].filter(Boolean));
  }

  const historyEl = document.getElementById('stats-history');
  if (history.length === 0) {
    historyEl.replaceChildren(statsNote('No finished sessions yet.'));
  } else {
    historyEl.replaceChildren(statsTable(['When', 'Mode', 'Audio', 'Speed', 'Max', 'Slow'], [...history].reverse().map((h) => {
      const speed = speedOf(h.audioSec, h.wallMs);
      return [
        new Date(h.startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
        modeModelLabel(h),
        formatClock(h.audioSec),
        { text: speedText(speed), level: speedLevel(speed, usual[usualKey(h.engine, mainModel(h.models))]) },
        `${Math.round(h.maxMs)} ms`,
        { text: String(h.slowChunks ?? 0), level: h.verySlowChunks ? 'bad' : h.slowChunks ? 'warn' : null }
      ];
    })));
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  renderStats();
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.speedStats || changes.speedHistory) renderStats();
    if (changes.activeEngine) renderEngineChip();
    if (changes.settings?.newValue) showMaxLines(changes.settings.newValue.maxLines); // box edge dragged
    if (changes.browserModel && currentState.serverStatus !== 'online') checkServerHealth(currentState.settings?.serverUrl || 'http://127.0.0.1:8765');
    if (changes.transcribedSec || changes.activeMediaDuration) refreshState(); // "x% transcribed"
  });
  document.getElementById('stats-clear-btn').addEventListener('click', async () => {
    await chrome.storage.local.remove('speedHistory');
  });
  await wordAi?.ready(); // engine settings, before the first AI-dependent render
  wireEvents();
  await refreshState();
  resumeJob(); // "Add AI notes" / "Test AI" moved here from the action popup
  await probeActiveTabCache();
  pollUntilMseAvailable();
  await ensureServer(currentState.settings?.serverUrl || 'http://127.0.0.1:8765');
});
