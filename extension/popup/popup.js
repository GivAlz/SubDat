/**
 * SubDat Popup UI controller.
 * All event handlers are registered cleanly via addEventListener (MV3 CSP).
 * Initiates tabCapture and overlay injection directly inside the button click
 * gesture so activeTab permissions apply cleanly.
 */

import {
  isDrmMediaKey,
  isDrmUrl,
  buildTranscriptMarkdown,
  buildTranscriptFilename
} from '../background/subtitle-cache.js';
import { findPlayerFrameOrigins } from '../background/media-frame.js';
import { listWords, listFilms, filmIdOf, filmImage, genericPageImages } from '../background/word-store.js';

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
  downloadTranscriptBtn: document.getElementById('download-transcript-btn'),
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
  mdSpeakersField: document.getElementById('md-speakers-field'),
  mdSpeakersToggle: document.getElementById('md-speakers-toggle'),
  wordLookupToggle: document.getElementById('word-lookup-toggle'),
  pageDblclickToggle: document.getElementById('page-dblclick-toggle'),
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
  uiLangSelect: document.getElementById('ui-lang-select'),
  serverUrl: document.getElementById('server-url'),
  recheckBtn: document.getElementById('recheck-btn'),
  drmExportNote: document.getElementById('drm-export-note'),
  transcriptBox: document.getElementById('transcript-box'),
  copyBtn: document.getElementById('copy-btn'),
  importSrtBtn: document.getElementById('import-srt-btn'),
  importSrtInput: document.getElementById('import-srt-input'),
  downloadSrtBtn: document.getElementById('download-srt-btn'),
  downloadBtn: document.getElementById('download-btn'),
  downloadMdBtn: document.getElementById('download-md-btn'),
  clearCacheBtn: document.getElementById('clear-cache-btn'),
  clearAllCacheBtn: document.getElementById('clear-all-cache-btn'),
  clearBtn: document.getElementById('clear-btn'),
  backendMeta: document.getElementById('backend-meta'),
  engineSelect: document.getElementById('engine-select'),
  engineChip: document.getElementById('engine-chip'),
  offlineSetupLink: document.getElementById('offline-setup-link'),
  browserModelDownloadBtn: document.getElementById('browser-model-download-btn'),
  browserModelStopBtn: document.getElementById('browser-model-stop-btn'),
  browserModelReady: document.getElementById('browser-model-ready'),
  browserModelRemoveBtn: document.getElementById('browser-model-remove-btn'),
  browserModelProgressWrap: document.getElementById('browser-model-progress-wrap'),
  browserModelProgress: document.getElementById('browser-model-progress'),
  browserModelProgressText: document.getElementById('browser-model-progress-text'),
  browserModelError: document.getElementById('browser-model-error')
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
    isAudioOnly: false,
    isPlainFile: false,
    plainFileSrc: '',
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

// Words page (words/words.html, a tab of its own): the popup shows a bar that opens it.
const wordsEl = (id) => document.getElementById(id);
// Injected into the watched tab, in this order (the service worker's lookahead injection has the same list).
const OVERLAY_SCRIPTS = ['i18n.js', 'content/overlay-renderer.js', 'content/word-ai.js', 'content/overlay.js'];
const i18n = globalThis.__subdatI18n; // ../i18n.js: every visible string, from _locales/<lang>/messages.json
const wordAi = globalThis.__subdatWordAi;

async function renderWordsBar() {
  const [words, films] = await Promise.all([listWords(), listFilms()]);
  const latest = new Map(); // film id -> its most recent save, newest first below
  for (const w of words) for (const c of w.contexts) {
    const id = filmIdOf(c);
    if (id && (c.savedAt || '') >= (latest.get(id) || '')) latest.set(id, c.savedAt || '');
  }
  const ids = [...latest.keys()].sort((a, b) => latest.get(b).localeCompare(latest.get(a)));
  const toReview = ids.filter((id) => films[id] && !films[id].reviewed).length;
  const generic = genericPageImages(films);
  const isNew = words.filter((w) => !w.exported?.anki && !w.exported?.md).length;
  const counts = words.length
    ? [i18n.tn('popup_words_saved', words.length), isNew ? i18n.tn('popup_words_not_exported', isNew) : '']
    : [i18n.t('popup_words_hint')];
  wordsEl('words-bar-text').textContent = counts.filter(Boolean).map((c) => ` · ${c}`).join('');
  wordsEl('words-bar-review').textContent = toReview ? i18n.tn('popup_words_to_review', toReview) : '';
  wordsEl('words-bar-review').title = toReview ? i18n.t('popup_words_review_title') : '';
  const stack = wordsEl('words-bar-stack');
  stack.textContent = '';
  for (const id of ids.slice(0, 3)) {
    const src = filmImage(films[id], generic);
    const i = document.createElement('i');
    i.style.setProperty('--h', String([...id].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7)));
    if (src) i.style.backgroundImage = `url("${src.replace(/"/g, '%22')}")`;
    stack.append(i);
  }
}

// One Words tab: focused when already open.
async function openWordsPage() {
  const url = chrome.runtime.getURL('words/words.html');
  const [tab] = await chrome.tabs.query({ url: `${url}*` });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
  window.close();
}

// The action popup closes when it loses focus: the AI benchmark moves to the popup page in a tab
// (#job=<json>), which resumes it there (resumeJob). Returns true when it moved.
async function moveToTab(job) {
  if (await chrome.tabs.getCurrent()) return false;
  await chrome.tabs.create({ url: chrome.runtime.getURL(`popup/popup.html#job=${encodeURIComponent(JSON.stringify(job))}`) });
  window.close();
  return true;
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
    [i18n.t('popup_bench_tested'), `${new Date(r.at).toLocaleString(i18n.lang())} (${r.lang} → ${r.target})`],
    [i18n.t('popup_bench_engine'), `${r.engine || i18n.t('popup_bench_engine_builtin')} (${r.availability})`],
    [i18n.t('popup_bench_model_load'), sec(r.loadMs)],
    [i18n.t('popup_bench_pick'), sec(r.pickMs)],
    [i18n.t('popup_bench_explain'), sec(r.explainMs)],
    [i18n.t('popup_bench_speed'), r.impact
      ? i18n.t('popup_bench_speed_value', r.impact.baseline.toFixed(1), r.impact.during.toFixed(1), Math.round(r.impact.slowdownPct))
      : i18n.t('popup_bench_not_measured')]
  ];
  const table = document.createElement('table');
  table.className = 'ai-bench-table';
  for (const [k, v] of rows) {
    const tr = table.insertRow();
    tr.insertCell().textContent = k;
    tr.insertCell().textContent = v;
  }
  out.append(table);
  for (const line of [...(r.verdicts || []), r.error ? i18n.t('popup_bench_error', r.error) : '']) {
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
  progress.textContent = transcribing ? '' : i18n.t('popup_bench_hint_start_video');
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
  showAiEngineFields(currentState.settings?.wordAiEngine || 'builtin');
  els.wordAiTestStatus.textContent = '';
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
  status.textContent = i18n.t('popup_ai_testing');
  if (currentState.settings?.wordAiEngine === 'local') await ensureLocalAiAccess();
  await wordAi.reload();
  const t0 = performance.now();
  try {
    await wordAi.ping();
    status.textContent = `OK · ${wordAi.engine().label} · ${Math.round(performance.now() - t0)} ms`;
  } catch (err) {
    status.textContent = err.message === 'unconfigured' ? i18n.t('popup_ai_fill_fields') : i18n.t('popup_ai_failed', err.message);
  }
}

async function loadLocalModels() {
  const status = els.wordAiTestStatus;
  await ensureLocalAiAccess();
  const res = await chrome.runtime.sendMessage({ type: 'LLM_MODELS' }).catch((e) => ({ error: e.message }));
  if (!res?.ok) {
    status.textContent = i18n.t('popup_ai_failed', res?.error || i18n.t('popup_ai_no_answer'));
    return;
  }
  const list = wordsEl('word-ai-local-models');
  list.replaceChildren(...res.models.map((m) => Object.assign(document.createElement('option'), { value: m })));
  status.textContent = res.models.length ? i18n.tn('popup_ai_models', res.models.length, res.models.join(', ')) : i18n.t('popup_ai_no_models');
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

// In the tab opened by moveToTab: run the job once (the hash is dropped).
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
  }
}

function initWords() {
  renderWordsBar();
  renderBenchmark();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.savedWords || changes.savedFilms)) renderWordsBar();
  });
  wordsEl('words-bar').addEventListener('click', openWordsPage);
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
  if (behind !== null) return { pct: 0, label: i18n.t('popup_behind_live', formatBehind(behind)) };
  const total = Number(session.activeMediaDuration);
  if (session.liveDelayed) return { pct: 0, label: done > 0 ? formatClock(done) : '' };
  if (!(Number.isFinite(total) && total > 0)) return { pct: 0, label: done > 0 ? formatClock(done) : '' };
  if (done >= total - 3) return { pct: 100, label: i18n.t('popup_progress_done') };
  const pct = Math.min(99, Math.floor((done / total) * 100));
  return { pct, label: `${pct}%` };
}

// "Watch Swapped S01:E01 - The Road Ahead - Free TV Shows | Tubi" → "Swapped S01:E01 - The Road Ahead"
function shortTitle(title) {
  let t = String(title || '').trim();
  t = t.replace(/^\(\d+\)\s+/, ''); // YouTube's "(3) " notification count
  t = t.split(/\s+[|•]\s+/)[0]; // " | Site"
  t = t.replace(/\s+[-–—]\s+(YouTube|Netflix|Prime Video|Disney\+|Tubi|Twitch|Vimeo|RaiPlay(?:\s+Sound)?|Mediaset Infinity)$/i, '');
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

// The optional grant behind Option + double-click lookups. It doesn't turn the buffer on everywhere:
// while it is held, only sites enabled one by one count (Chrome doesn't list those granted under it,
// so handleEnableSiteBuffer records them in bufferSites).
const ALL_SITES = ['https://*/*', 'http://*/*'];
const hostOf = (pattern) => pattern.split('://')[1]?.split('/')[0].split(':')[0] || '';
const covers = (pattern, origin) => {
  const [ps, os] = [pattern.split('://')[0], origin.split('://')[0]];
  const [ph, oh] = [hostOf(pattern), hostOf(origin)];
  return (ps === '*' || ps === os) && (ph === oh || (ph.startsWith('*.') && (oh === ph.slice(2) || oh.endsWith(ph.slice(1)))));
};
async function bufferEnabledFor(origins) {
  if (!(await chrome.permissions.contains({ origins }).catch(() => false))) return false;
  const granted = (await chrome.permissions.getAll()).origins || [];
  if (!ALL_SITES.some((p) => granted.includes(p))) return true;
  const { bufferSites = [] } = await chrome.storage.local.get('bufferSites');
  const narrow = [...granted.filter((p) => !ALL_SITES.includes(p)), ...bufferSites];
  return origins.every((o) => narrow.some((p) => covers(p, o)));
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
        isAudioOnly: false,
        isPlainFile: false,
        plainFileSrc: '',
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
        topPermission = await bufferEnabledFor([originPattern]);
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
        hasHostPermission = await bufferEnabledFor(playerFrameOrigins).catch(() => false);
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
          files: OVERLAY_SCRIPTS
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
      isAudioOnly: Boolean(mediaInfo?.isAudioOnly),
      isPlainFile: Boolean(mediaInfo?.isPlainFile),
      plainFileSrc: !tabIsDrm && typeof mediaInfo?.plainFileSrc === 'string' ? mediaInfo.plainFileSrc : '',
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
        Boolean(info.isAudioOnly) !== probed.isAudioOnly ||
        Boolean(info.isPlainFile) !== probed.isPlainFile ||
        (info.plainFileSrc || '') !== (probed.plainFileSrc || '') ||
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
  const metaParts = [i18n.t('popup_meta_connected', backendName)];
  if (data.diarization) {
    metaParts.push(i18n.t('popup_meta_diarization', data.diarization));
  } else {
    metaParts.push(data.model || 'Cohere Transcribe 2.0');
  }
  if (models) {
    const twoBState = models['2bLoaded'] ? 'loaded' : models['2bAvailable'] ? 'available' : 'off';
    metaParts.push(i18n.t(`popup_meta_2b_${twoBState}`));
  }
  els.backendMeta.textContent = metaParts.join(' · ');
}

// Message keys (_locales) of each quality mode's description.
const QUALITY_MODE_DESCRIPTIONS = {
  hybrid: 'popup_quality_desc_hybrid',
  nano: 'popup_quality_desc_nano',
  '2b': 'popup_quality_desc_2b'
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
      suffix = i18n.t(onBrowserEngine ? 'popup_quality_browser_nano_only' : 'popup_quality_setup_2b');
    } else {
      suffix = i18n.t(loaded2b ? 'popup_quality_2b_loaded' : 'popup_quality_2b_on_demand');
    }
  }

  els.qualitySelect.value = effectiveMode;
  const baseDesc = i18n.t(QUALITY_MODE_DESCRIPTIONS[effectiveMode] || QUALITY_MODE_DESCRIPTIONS.nano);
  els.qualityHint.textContent = suffix ? `${baseDesc} ${suffix}` : baseDesc;
}

// Browser engine (WebGPU) can take over when the native server is down.
async function browserEngineUsable() {
  const { browserModel } = await chrome.storage.local.get('browserModel');
  return currentState.settings?.engine !== 'native' && browserModel?.state === 'ready';
}

const DEFAULT_SERVER_URL = 'http://127.0.0.1:8765';
function activeServerUrl() {
  const configured = currentState.settings?.serverUrl || DEFAULT_SERVER_URL;
  return currentState.nativeServerUrl && configured === DEFAULT_SERVER_URL
    ? currentState.nativeServerUrl
    : configured;
}

async function checkServerHealth(serverUrl) {
  currentState.serverStatus = 'checking';
  els.offlineSetupLink.hidden = true;
  els.serverPill.textContent = i18n.t('popup_server_checking');
  els.serverPill.className = 'pill pill-checking';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const resp = await fetch(toHealthUrl(serverUrl), { signal: controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (typeof data?.backend !== 'string' || !data.backend.startsWith('cohere')) throw new Error('Not a subdat server');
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
      els.serverPill.textContent = i18n.t('popup_pill_browser_engine');
      els.serverPill.className = 'pill pill-warn';
      els.backendMeta.textContent = i18n.t('popup_meta_native_not_running');
      els.offlineSetupLink.hidden = false;
      syncQualityAvailability();
      renderSession();
      return true;
    }
    currentState.serverStatus = 'offline';
    els.offlineSetupLink.hidden = false;
    els.serverPill.textContent = i18n.t('popup_pill_server_offline');
    els.serverPill.className = 'pill pill-error';
    els.backendMeta.textContent = i18n.t('popup_meta_offline_hint');
    syncQualityAvailability();
    renderSession();
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// If the server is down, ask the service worker to launch it through the native
// host and wait for it to report the bound port (preferred 8765 or ephemeral fallback).
async function ensureServer(serverUrl = activeServerUrl()) {
  if (await checkServerHealth(serverUrl)) return true;
  const browserOk = currentState.serverStatus === 'browser';
  if (currentState.settings?.engine === 'browser' && browserOk) return true; // never auto-start native
  if (!browserOk) {
    els.serverPill.textContent = i18n.t('popup_pill_starting_server');
    els.serverPill.className = 'pill pill-checking';
    els.backendMeta.textContent = i18n.t('popup_meta_loading_model');
  }
  const res = await chrome.runtime.sendMessage({ type: 'ENSURE_SERVER' }).catch((err) => ({ ok: false, error: err.message }));
  if (!res?.ok) {
    currentState.nativeServerUrl = null;
    if (browserOk) return true; // silent: the browser engine can be used
    els.serverPill.textContent = i18n.t('popup_pill_server_offline');
    els.serverPill.className = 'pill pill-error';
    els.backendMeta.textContent = i18n.t('popup_meta_autostart_unavailable', res?.error || i18n.t('popup_unknown_error'));
    return false;
  }
  if (res.url) currentState.nativeServerUrl = res.url;
  return checkServerHealth(activeServerUrl());
}

// Optional groups (lookahead, cachePlay); missing ones fall back to BUTTON_DEFAULTS: lookahead on, the only way to start on
// DRM sites other than Netflix. Contextual applicability wins; the user preference only narrows it.
const BUTTON_DEFAULTS = { lookahead: true };
const buttonGroupOn = (group) => currentState.settings?.visibleButtons?.[group] ?? BUTTON_DEFAULTS[group] ?? false;
function setVisible(el, group, applicable) {
  el.hidden = !(applicable && buttonGroupOn(group));
}

function isCurrentContextAudioOnly() {
  const session = currentState.session;
  const probed = currentState.probedTab;
  if (session?.captureState === 'capturing') {
    if (session.activeIsAudioOnly) return true;
    if (session.activeTabId === probed?.tabId && probed?.isAudioOnly) return true;
    return false;
  }
  return Boolean(probed?.isAudioOnly);
}

function hasDownloadableTranscript() {
  if (isCurrentContextDrm()) return false;
  const session = currentState.session;
  const probed = currentState.probedTab;
  if (session?.captureState === 'capturing') return Array.isArray(session.transcript) && session.transcript.length > 0;
  return Boolean(probed?.mediaKey && probed?.cachedCueCount > 0);
}

function transcriptCompletionPct(session, probed) {
  if (session?.captureState === 'capturing') {
    if (session.liveDelayed) return null;
    const total = Number(session.activeMediaDuration) || Number(probed?.duration);
    if (!(Number.isFinite(total) && total > 0)) return null;
    const done = Number(session.transcribedSec) || 0;
    if (done >= total - 3) return 100;
    return Math.min(99, Math.max(0, Math.floor((done / total) * 100)));
  }
  if (isWholeVideoCached(probed)) return 100;
  const total = Number(probed?.duration);
  if (!(Number.isFinite(total) && total > 0) || !Array.isArray(probed?.coveredRanges)) return null;
  let covered = 0;
  for (const pair of probed.coveredRanges) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const start = Math.max(0, Math.min(total, Number(pair[0])));
    const end = Math.max(start, Math.min(total, Number(pair[1])));
    if (Number.isFinite(start) && Number.isFinite(end)) covered += end - start;
  }
  if (covered >= total - 3) return 100;
  return Math.min(99, Math.max(0, Math.floor((covered / total) * 100)));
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
  const canUsePlainFileBuffer = !drmContext && Boolean(probed.plainFileSrc);
  const canUseMseBuffer =
    (!drmContext && Boolean(probed.mseAvailable) && (!probed.isLive || isDelayedLive(probed))) ||
    canUsePlainFileBuffer;
  const canShowDrmLookahead = !isCapturing && !isBusy && !serverOffline && drmContext && !isNetflixContext();
  const needsSiteBufferGrant =
    !isCapturing &&
    !isBusy &&
    !serverOffline &&
    !drmContext &&
    !probed.mseAvailable &&
    !canUsePlainFileBuffer &&
    Boolean(probed.originPattern) &&
    !probed.hasHostPermission &&
    !isYoutubeUrl(probed.url);
  const needsSiteBufferReload =
    !isCapturing &&
    !isBusy &&
    !serverOffline &&
    !drmContext &&
    !probed.mseAvailable &&
    !canUsePlainFileBuffer &&
    Boolean(probed.originPattern) &&
    probed.hasHostPermission &&
    !probed.mseHookInstalled;

  els.toggleBtn.disabled = isBusy;
  els.toggleBtn.classList.toggle('is-stop', isCapturing);
  els.toggleBtn.classList.toggle('is-offline', showServerOff);
  if (session.captureState === 'starting') {
    els.toggleBtn.textContent = i18n.t(
      session.captureMode === 'mse-preload'
        ? 'popup_btn_starting_buffer'
        : session.captureMode === 'lookahead'
          ? 'popup_btn_starting_lookahead'
          : 'popup_btn_starting'
    );
    els.toggleBtn.title = '';
  } else if (session.captureState === 'stopping') {
    els.toggleBtn.textContent = i18n.t('popup_btn_stopping');
    els.toggleBtn.title = '';
  } else if (isCacheOnly) {
    els.toggleBtn.textContent = i18n.t('popup_btn_stop_cached');
    els.toggleBtn.title = '';
  } else if (isMsePreload) {
    els.toggleBtn.textContent = i18n.t('popup_btn_stop_buffer');
    els.toggleBtn.title = '';
  } else if (isLookahead) {
    els.toggleBtn.textContent = i18n.t('popup_btn_stop_lookahead');
    els.toggleBtn.title = '';
  } else if (isCapturing) {
    els.toggleBtn.textContent = i18n.t('popup_btn_stop_live');
    els.toggleBtn.title = '';
  } else if (showServerOff) {
    els.toggleBtn.textContent = i18n.t('popup_btn_server_off');
    els.toggleBtn.title = i18n.t('popup_btn_server_off_title');
  } else if (showOfflinePlayPrimary) {
    els.toggleBtn.textContent = i18n.t('popup_btn_play_cached');
    els.toggleBtn.title = '';
  } else {
    els.toggleBtn.textContent = i18n.t(canUseMseBuffer ? 'popup_btn_buffer_transcribe' : 'popup_btn_live_transcribe');
    els.toggleBtn.title = '';
  }

  setVisible(els.lookaheadBtn, 'lookahead', canShowDrmLookahead);
  els.lookaheadBtn.disabled = isBusy;

  els.enableBufferBtn.hidden = !(needsSiteBufferGrant || needsSiteBufferReload);
  els.enableBufferBtn.disabled = isBusy;
  if (needsSiteBufferGrant) {
    els.enableBufferBtn.textContent = i18n.t('popup_btn_enable_buffer');
    els.enableBufferBtn.title = i18n.t('popup_btn_enable_buffer_title');
  } else if (needsSiteBufferReload) {
    els.enableBufferBtn.textContent = i18n.t('popup_btn_reload_for_buffer');
    els.enableBufferBtn.title = i18n.t('popup_btn_reload_for_buffer_title');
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
    els.cachePlayBtn.textContent = i18n.tn(probed.sessionOnly ? 'popup_btn_play_cached_session' : 'popup_btn_play_cached_offline', probed.cachedCueCount);
  }

  const isAudioOnly = isCurrentContextAudioOnly();
  const hasTranscript = hasDownloadableTranscript();
  const canDownloadTranscript = !drmContext && isAudioOnly && hasTranscript;
  els.downloadTranscriptBtn.hidden = !canDownloadTranscript;
  els.mdSpeakersField.hidden = !canDownloadTranscript;
  els.downloadTranscriptBtn.disabled = isBusy || !canDownloadTranscript;
  if (canDownloadTranscript) {
    const pct = transcriptCompletionPct(session, probed);
    els.downloadTranscriptBtn.textContent = pct !== null && pct < 100
      ? i18n.t('popup_btn_download_transcript_partial', pct)
      : i18n.t('popup_btn_download_transcript');
  }

  // Buffered modes show transcription progress in place of the tab-audio meter.
  const isBuffered = isMsePreload || isLookahead;
  els.liveMeterRow.hidden = !isCapturing || isCacheOnly;
  els.meterLabel.textContent = i18n.t(isBuffered ? 'popup_meter_transcribed' : 'popup_meter_tab_audio');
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
      ? i18n.t('popup_lang_auto_detected', detectedLang)
      : lang;
    const countLabel = i18n.tn(drmContext ? 'popup_cache_count_session' : 'popup_cache_count_cached', displayCueCount);
    const label = `${displayMediaKey} · ${langDisplay} · ${countLabel}`;
    const titleLabel = lang === 'auto' && detectedLang && detectedLabel && detectedLabel.toLowerCase() !== detectedLang
      ? `${label} (${detectedLabel})`
      : label;
    els.mediaCacheInfo.textContent = label;
    els.mediaCacheInfo.title = titleLabel;
    els.cachedReplayPill.hidden = !(isCapturing && session.usingCache);
    els.cachedReplayPill.textContent = i18n.t(isCacheOnly
      ? (drmContext ? 'popup_pill_session_replay' : 'popup_pill_offline_srt')
      : isMsePreload
        ? 'popup_pill_preloaded'
        : isLookahead
          ? 'popup_pill_studio_lookahead'
          : 'popup_pill_cached_replay');
  } else {
    els.mediaCacheInfo.textContent = '';
    els.mediaCacheInfo.title = '';
    els.cachedReplayPill.hidden = true;
  }

  // Block subtitle export (SRT/TXT/MD download and clipboard copy) on DRM-protected websites
  els.downloadSrtBtn.hidden = drmContext;
  els.downloadSrtBtn.disabled = drmContext;
  els.downloadBtn.hidden = drmContext;
  els.downloadBtn.disabled = drmContext;
  els.downloadMdBtn.hidden = drmContext || !isAudioOnly;
  els.downloadMdBtn.disabled = drmContext || !hasTranscript;
  els.copyBtn.hidden = drmContext;
  els.copyBtn.disabled = drmContext;
  els.drmExportNote.hidden = !drmContext;

  const canClearCache = Boolean(displayMediaKey && displayCueCount > 0);
  els.clearCacheBtn.hidden = !canClearCache;
  els.clearCacheBtn.disabled = !canClearCache;

  if (isCapturing) {
    // The page title, else its site: a quoted name reads right in every language's sentence.
    const tabLabel = `"${session.activeTabTitle || URL.parse(session.activeTabUrl || '')?.hostname || ''}"`;
    if (isCacheOnly) {
      els.statusBanner.textContent = i18n.t(drmContext ? 'popup_status_playing_buffered' : 'popup_status_playing_cached', tabLabel);
    } else if (isMsePreload) {
      if (session.wsState === 'reconnecting') {
        els.statusBanner.textContent = i18n.t('popup_status_reconnecting');
      } else if (session.wsState === 'connecting') {
        els.statusBanner.textContent = i18n.t('popup_status_connecting_preloader', tabLabel);
      } else if (sessionLiveBehindSec(session) !== null && sessionLiveBehindSec(session) < 15) {
        els.statusBanner.textContent = i18n.t('popup_status_live_edge');
      } else {
        els.statusBanner.textContent = shortTitle(session.activeTabTitle);
      }
    } else if (isLookahead) {
      const delaySec = Math.max(1, Math.round(session.lookaheadDelaySec || 10));
      const cushion =
        Number.isFinite(session.leadTime) && Number.isFinite(session.viewerTime)
          ? Math.max(0, Math.floor(session.leadTime - session.viewerTime))
          : 0;
      const fast = Number.isFinite(session.leadCaptureSpeed) && session.leadCaptureSpeed > 1.05;
      if (session.wsState === 'reconnecting') {
        els.statusBanner.textContent = i18n.t('popup_status_reconnecting');
      } else if (session.lookaheadBuffering) {
        els.statusBanner.textContent = i18n.t(
          fast ? 'popup_status_buffering_lookahead_speed' : 'popup_status_buffering_lookahead',
          Math.min(delaySec, cushion), delaySec, Number(session.leadCaptureSpeed).toFixed(1)
        );
      } else {
        els.statusBanner.textContent = shortTitle(session.activeTabTitle);
      }
    } else if (session.wsState === 'connected') {
      els.statusBanner.textContent = i18n.t('popup_status_subtitling', tabLabel);
    } else if (session.wsState === 'reconnecting') {
      els.statusBanner.textContent = i18n.t('popup_status_reconnecting');
    } else {
      els.statusBanner.textContent = i18n.t('popup_status_connecting', tabLabel);
    }
  } else if (
    !isBusy &&
    !serverOffline &&
    !drmContext &&
    !probed.mseAvailable &&
    !canUsePlainFileBuffer &&
    probed.mseHookInstalled &&
    probed.hasHostPermission &&
    !isYoutubeUrl(probed.url) &&
    !probed.videoStarted
  ) {
    els.statusBanner.textContent = i18n.t('popup_status_start_video');
  } else if (!isBusy && !drmContext && isDelayedLive(probed)) {
    els.statusBanner.textContent = i18n.t('popup_status_delayed_live', formatBehind(probed.liveBehindSec));
  } else if (!isBusy && !drmContext && probed.isLive) {
    els.statusBanner.textContent = i18n.t('popup_status_live_tip');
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
      ? i18n.tn('popup_drm_cues_active', displayCueCount)
      : i18n.t('popup_drm_transcript_disabled');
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
    empty.textContent = i18n.t('popup_transcript_empty');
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
  const opacityPct = Math.max(0, Math.min(100, Math.round((settings.overlayOpacity ?? 0.82) * 100)));
  els.opacityRange.value = String(opacityPct);
  els.opacityValue.textContent = `${opacityPct}%`;
  els.scriptFilterToggle.checked = settings.scriptFilter !== false;
  els.mdSpeakersToggle.checked = settings.mdSpeakers !== false;
  els.wordLookupToggle.checked = settings.wordLookupEnabled !== false;
  // chrome.commands is missing until Chrome has reloaded the manifest that declares the shortcut.
  Promise.resolve(chrome.commands?.getAll()).catch(() => null).then((cmds) => {
    const key = cmds?.find((c) => c.name === 'look-up-word')?.shortcut;
    document.getElementById('page-lookup-hint').textContent = i18n.t('popup_page_lookup_hint', key || i18n.t('popup_page_lookup_no_key'));
  });
  document.getElementById('page-dblclick-label').textContent = i18n.t('popup_page_dblclick_toggle', /Mac/.test(navigator.platform) ? 'Option' : 'Alt');
  els.pageDblclickToggle.checked = settings.pageDblclickLookup === true;
  els.wordAiToggle.checked = settings.wordAiEnabled !== false;
  els.wordAiWarmUpToggle.checked = settings.wordAiWarmUp === true;
  els.wordAiWarmUpToggle.disabled = !els.wordAiToggle.checked;
  els.wordAiBackgroundToggle.checked = settings.wordAiBackgroundNotes === true;
  els.wordAiBackgroundToggle.disabled = !els.wordAiToggle.checked;
  els.wordTargetSelect.value = settings.wordTargetLang || 'en';
  els.uiLangSelect.value = i18n.UI_LANGS.includes(settings.uiLang) ? settings.uiLang : i18n.lang();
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
  currentState.nativeServerUrl = resp.nativeServerUrl || null;
  applySettingsToForm(resp.settings);
  renderEngineChip();
  renderSession();
}

async function renderEngineChip() {
  const { activeEngine } = await chrome.storage.session.get('activeEngine');
  const capturing = currentState.session?.captureState === 'capturing';
  els.engineChip.hidden = !(capturing && activeEngine);
  els.engineChip.textContent = i18n.t(activeEngine === 'browser' ? 'popup_chip_browser_engine' : 'popup_chip_native_engine');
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
    const ok = await ensureServer(activeServerUrl());
    if (!ok) {
      els.errorBanner.hidden = false;
      els.errorBanner.textContent = i18n.t('popup_err_server_off');
      els.toggleBtn.disabled = false;
      return;
    }
  }

  const probed = currentState.probedTab;
  let usePlainFileBuffer = !isCurrentContextDrm() && !probed?.mseAvailable && Boolean(probed?.plainFileSrc);
  let useMseBuffer =
    (!isCurrentContextDrm() && Boolean(probed?.mseAvailable) && (!probed?.isLive || isDelayedLive(probed))) ||
    usePlainFileBuffer;

  els.errorBanner.hidden = true;
  els.toggleBtn.disabled = true;
  els.toggleBtn.textContent = i18n.t(useMseBuffer ? 'popup_btn_starting_buffer' : 'popup_btn_starting');

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      throw new Error(i18n.t('popup_err_no_tab'));
    }
    if (isInternalPageUrl(tab.url)) {
      throw new Error(i18n.t('popup_err_internal_page'));
    }

    if (usePlainFileBuffer) {
      const audioOrigin = getOriginPattern(probed.plainFileSrc);
      if (audioOrigin && !(await chrome.permissions.contains({ origins: [audioOrigin] }).catch(() => false))) {
        await chrome.permissions.request({ origins: [audioOrigin] }).catch(() => false);
      }
      // Audio file out of reach (CDN origin not granted, no CORS): the offscreen fetch would fail
      // and the session would sit idle. Fall back to live capture of the tab audio instead.
      const reachable = await fetch(probed.plainFileSrc, { headers: { Range: 'bytes=0-0' } })
        .then((r) => r.ok)
        .catch(() => false);
      if (!reachable) {
        usePlainFileBuffer = false;
        useMseBuffer = false;
      }
    }

    if (useMseBuffer) {

      let mediaInfo = await probeTabMediaInfo(tab.id);
      if (!mediaInfo) {
        try {
          await injectAudioLangProbe(tab.id);
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: OVERLAY_SCRIPTS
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
        isAudioOnly: Boolean(mediaInfo?.isAudioOnly || currentState.probedTab?.isAudioOnly),
        plainFileUrl: usePlainFileBuffer ? (mediaInfo?.plainFileSrc || currentState.probedTab?.plainFileSrc || '') : '',
        ...(isAutoSetting && audioLanguage ? { audioLanguage, audioLanguageLabel } : {})
      });
      if (!resp?.ok) {
        throw new Error(resp?.error || i18n.t('popup_err_start_buffer'));
      }
      return;
    }

    // Acquire tabCapture streamId directly inside the user gesture
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });

    // Inject the MAIN-world audio probe and floating subtitle overlay into the active tab
    await injectAudioLangProbe(tab.id);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: OVERLAY_SCRIPTS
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
      isAudioOnly: Boolean(mediaInfo?.isAudioOnly || currentState.probedTab?.isAudioOnly),
      ...(isAutoSetting && audioLanguage ? { audioLanguage, audioLanguageLabel } : {}),
      streamId
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || i18n.t('popup_err_start_capture'));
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
        els.errorBanner.textContent = i18n.t('popup_err_lookahead_permission', probedOrigin);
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
  els.toggleBtn.textContent = i18n.t('popup_btn_starting_lookahead');

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      throw new Error(i18n.t('popup_err_no_tab'));
    }
    if (isInternalPageUrl(tab.url)) {
      throw new Error(i18n.t('popup_err_internal_page'));
    }

    const originPattern = getOriginPattern(tab.url);
    if (!originPattern) {
      throw new Error(i18n.t('popup_err_lookahead_http'));
    }
    const hasPerm = await chrome.permissions.contains({ origins: [originPattern] });
    if (!hasPerm) {
      currentState.probedTab.originPattern = originPattern;
      currentState.probedTab.hasHostPermission = false;
      throw new Error(i18n.t('popup_err_lookahead_grant', originPattern));
    }

    let mediaInfo = await probeTabMediaInfo(tab.id);
    if (!mediaInfo) {
      try {
        await injectAudioLangProbe(tab.id);
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: OVERLAY_SCRIPTS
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
      throw new Error(resp?.error || i18n.t('popup_err_start_lookahead'));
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
        els.errorBanner.textContent = i18n.t('popup_err_buffer_permission', origins.join(', '));
        return;
      }
      currentState.probedTab.hasHostPermission = true;
      const { bufferSites = [] } = await chrome.storage.local.get('bufferSites');
      await chrome.storage.local.set({ bufferSites: [...new Set([...bufferSites, ...origins])] });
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
    els.statusBanner.textContent = i18n.t('popup_status_reloading_for_buffer');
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
  els.resyncLeadBtn.textContent = i18n.t('popup_btn_resyncing');

  try {
    const resp = await chrome.runtime.sendMessage({ type: 'RESYNC_LEAD_TAB' });
    if (!resp?.ok) {
      throw new Error(resp?.error || i18n.t('popup_err_resync'));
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
  els.cachePlayBtn.textContent = i18n.t('popup_btn_starting_offline');

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      throw new Error(i18n.t('popup_err_no_tab'));
    }
    if (isInternalPageUrl(tab.url)) {
      throw new Error(i18n.t('popup_err_internal_page_play'));
    }

    await injectAudioLangProbe(tab.id);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: OVERLAY_SCRIPTS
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
      throw new Error(i18n.t('popup_err_no_video'));
    }

    const resp = await chrome.runtime.sendMessage({
      type: 'START_CACHE_ONLY',
      tabId: tab.id,
      tabTitle: tab.title || '',
      tabUrl: tab.url || '',
      mediaKey,
      isDrm: Boolean(mediaInfo?.hasDrm || isDrmUrl(tab.url) || isDrmMediaKey(mediaKey)),
      isAudioOnly: Boolean(mediaInfo?.isAudioOnly || currentState.probedTab?.isAudioOnly),
      ...(isAutoSetting && audioLanguage ? { audioLanguage, audioLanguageLabel } : {})
    });

    if (!resp?.ok) {
      throw new Error(resp?.error || i18n.t('popup_err_start_cached'));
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
      throw new Error(i18n.t('popup_err_import_no_page'));
    }

    const mediaInfo = await probeTabMediaInfo(tab.id);
    const mediaKey =
      mediaInfo?.mediaKey ||
      currentState.session?.activeMediaKey ||
      currentState.probedTab.mediaKey ||
      deriveMediaKeyFromUrl(tab.url);

    if (!mediaKey) {
      throw new Error(i18n.t('popup_err_no_video_key'));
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
      throw new Error(resp?.error || i18n.t('popup_err_import'));
    }

    await refreshState();
    await probeActiveTabCache();

    const prevLabel = els.importSrtBtn.textContent;
    els.importSrtBtn.textContent = i18n.t('popup_btn_imported', resp.cueCount);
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
    await checkServerHealth(activeServerUrl());
  });
  els.browserModelDownloadBtn?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'BROWSER_MODEL_DOWNLOAD' }).catch(() => {});
  });
  els.browserModelStopBtn?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'BROWSER_MODEL_DELETE' }).catch(() => {});
  });
  els.browserModelRemoveBtn?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'BROWSER_MODEL_DELETE' }).catch(() => {});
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

  els.mdSpeakersToggle.addEventListener('change', () => {
    saveSetting({ mdSpeakers: els.mdSpeakersToggle.checked });
  });

  els.scriptFilterToggle.addEventListener('change', () => {
    saveSetting({ scriptFilter: els.scriptFilterToggle.checked });
  });

  els.wordLookupToggle.addEventListener('change', () => {
    saveSetting({ wordLookupEnabled: els.wordLookupToggle.checked });
  });
  // Needs access to all websites: asked when turned on, given back when turned off (per-site grants stay).
  els.pageDblclickToggle.addEventListener('change', async () => {
    const on = els.pageDblclickToggle.checked;
    if (on && !(await chrome.permissions.request({ origins: ALL_SITES }).catch(() => false))) {
      els.pageDblclickToggle.checked = false;
      return;
    }
    await saveSetting({ pageDblclickLookup: on });
    if (!on) await chrome.permissions.remove({ origins: ALL_SITES }).catch(() => false);
  });
  els.wordAiToggle.addEventListener('change', async () => {
    els.wordAiWarmUpToggle.disabled = !els.wordAiToggle.checked;
    els.wordAiBackgroundToggle.disabled = !els.wordAiToggle.checked;
    await saveSetting({ wordAiEnabled: els.wordAiToggle.checked });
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
  els.uiLangSelect.addEventListener('change', () => {
    saveSetting({ uiLang: els.uiLangSelect.value });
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
      els.copyBtn.textContent = i18n.t('popup_btn_copied');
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

  const handleDownloadTranscriptMarkdown = async () => {
    if (isCurrentContextDrm()) return;
    const session = currentState.session;
    const probed = currentState.probedTab;
    const sessionItems = Array.isArray(session?.transcript) ? session.transcript : [];
    const isCapturing = session?.captureState === 'capturing';

    let items = [];
    let rawTitle = '';

    // A stopped capture's transcript lingers in the session: it belongs to another media.
    if (isCapturing) {
      items = sessionItems;
      rawTitle = session?.activeTabTitle || probed?.tabTitle || '';
    } else if (probed?.mediaKey && probed?.cachedCueCount > 0) {
      const language = currentState.settings?.language || 'auto';
      const isAutoSetting = language.toLowerCase() === 'auto';
      const resp = await chrome.runtime.sendMessage({
        type: 'GET_CACHED_TRANSCRIPT',
        mediaKey: probed.mediaKey,
        language,
        ...(isAutoSetting && probed.audioLanguage ? { audioLanguage: probed.audioLanguage } : {}),
        url: probed.url || '',
        isDrm: Boolean(probed.hasDrm)
      });
      if (resp?.ok && Array.isArray(resp.cues) && resp.cues.length > 0) {
        items = resp.cues;
        rawTitle = probed.tabTitle || resp.title || '';
      }
    }

    const title = shortTitle(rawTitle) || i18n.t('popup_transcript_heading');
    const md = buildTranscriptMarkdown(
      title,
      currentState.settings?.mdSpeakers === false ? items.map((item) => ({ ...item, speakerId: 0 })) : items,
      (n) => i18n.t('popup_md_speaker', n)
    );
    if (!md) return;

    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = buildTranscriptFilename(title);
    a.click();
    URL.revokeObjectURL(url);
  };

  els.downloadTranscriptBtn.addEventListener('click', handleDownloadTranscriptMarkdown);
  els.downloadMdBtn.addEventListener('click', handleDownloadTranscriptMarkdown);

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
      els.clearAllCacheBtn.textContent = i18n.t('popup_btn_clear_all_confirm');
      clearAllArmed = setTimeout(() => {
        clearAllArmed = null;
        els.clearAllCacheBtn.textContent = i18n.t('popup_btn_clear_all_cache');
      }, 4000);
      return;
    }
    clearTimeout(clearAllArmed);
    clearAllArmed = null;
    els.clearAllCacheBtn.disabled = true;
    await clearCache(true);
    els.clearAllCacheBtn.textContent = i18n.t('popup_btn_clear_all_done');
    setTimeout(() => {
      els.clearAllCacheBtn.textContent = i18n.t('popup_btn_clear_all_cache');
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
// Message keys (_locales) of each capture mode's name.
const MODE_LABELS = { live: 'popup_mode_live', 'mse-preload': 'popup_mode_buffer', lookahead: 'popup_mode_lookahead', 'cache-only': 'popup_mode_cached' };
const VERY_SLOW_SPEED = 1.25; // red: barely keeping up with the audio
const SLOW_SPEED = 2; // yellow: little headroom
const MUCH_SLOWER_RATIO = 0.3; // yellow: under 30% of this machine's usual speed
const BASELINE_MIN_AUDIO_SEC = 60; // history needed before "usual" means anything

const speedOf = (audioSec, ms) => (ms > 0 ? (audioSec * 1000) / ms : null);
const speedText = (speed) => (speed == null ? '–' : `${speed < 10 ? speed.toFixed(1) : Math.round(speed)}×`);

// Usual speeds are keyed by engine + model: browser and native never mix. Old history has no engine (= native).
const usualKey = (engine, model) => `${engine === 'browser' ? 'browser' : 'native'}|${model}`;
const engineOf = (s) => (s?.engine === 'browser' ? 'browser' : 'native');
const modeModelLabel = (s) => `${MODE_LABELS[s.mode] ? i18n.t(MODE_LABELS[s.mode]) : s.mode} · ${Object.keys(s.models || {}).join(', ')} · ${i18n.t(`popup_stats_engine_${engineOf(s)}`)}`;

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

const welcomeLink = () => Object.assign(document.createElement('a'), { href: '../welcome/welcome.html', target: '_blank', className: 'setup-link', textContent: i18n.t('popup_link_setup_native') });

function speedAlert(recentSpeed, usual, engine = 'native', nativeUsual = null) {
  const level = speedLevel(recentSpeed, usual);
  if (!level) return null;
  let text;
  if (engine === 'browser' && recentSpeed < SLOW_SPEED) {
    text = nativeUsual
      ? i18n.t('popup_stats_alert_browser_usual', speedText(recentSpeed), speedText(nativeUsual))
      : i18n.t('popup_stats_alert_browser', speedText(recentSpeed));
    const p = statsNote(`${text} `, `stats-alert stats-alert-${level}`);
    p.append(welcomeLink());
    return p;
  }
  if (level === 'bad') {
    text = i18n.t('popup_stats_alert_bad', speedText(recentSpeed));
  } else if (recentSpeed < SLOW_SPEED) {
    text = i18n.t('popup_stats_alert_slow', speedText(recentSpeed));
  } else {
    text = i18n.t('popup_stats_alert_much_slower', speedText(recentSpeed), speedText(usual));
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
    currentEl.replaceChildren(statsNote(i18n.t('popup_stats_none_running')));
  } else {
    const model = mainModel(cur.models);
    const engine = engineOf(cur);
    const key = usualKey(engine, model);
    const recent = cur.recent || [];
    const recentSpeed = speedOf(recent.reduce((t, c) => t + c.audioSec, 0), recent.reduce((t, c) => t + c.ms, 0));
    const sessionSpeed = speedOf(cur.audioSec, cur.wallMs);
    const summary = statsTable(null, [
      [i18n.t('popup_stats_mode_model'), modeModelLabel(cur)],
      [i18n.t('popup_stats_chunks_audio'), `${cur.chunks} · ${formatClock(cur.audioSec)}`],
      [i18n.t('popup_stats_speed_recent_session'), { text: `${speedText(recentSpeed)} · ${speedText(sessionSpeed)}`, level: speedLevel(Math.min(recentSpeed, sessionSpeed), usual[key]) }],
      [i18n.t('popup_stats_usual'), usual[key] ? speedText(usual[key]) : i18n.t('popup_stats_not_enough_history')],
      [i18n.t('popup_stats_avg_max'), `${Math.round(cur.wallMs / cur.chunks)} / ${Math.round(cur.maxMs)} ms`],
      [i18n.t('popup_stats_chunks_under'), { text: `${cur.slowChunks} · ${cur.verySlowChunks}`, level: cur.verySlowChunks ? 'bad' : cur.slowChunks ? 'warn' : null }]
    ]);
    const last = statsTable([i18n.t('popup_stats_last_chunks'), i18n.t('popup_stats_time'), i18n.t('popup_stats_speed')], [...recent].reverse().slice(0, 8).map((c) => {
      const speed = speedOf(c.audioSec, c.ms);
      // Per chunk only the absolute limits: short chunks carry a fixed cost, so they always
      // look slower than the usual (whole-session) speed.
      return [`${c.audioSec.toFixed(1)} s · ${c.model}`, `${Math.round(c.ms)} ms`, { text: speedText(speed), level: speedLevel(speed, null) }];
    }));
    let browserNote = null;
    if (engine === 'browser') {
      browserNote = statsNote(`${i18n.t('popup_stats_browser_note')} `);
      browserNote.append(welcomeLink());
    }
    currentEl.replaceChildren(...[speedAlert(recentSpeed, usual[key], engine, usual[usualKey('native', model)]), browserNote, summary, last].filter(Boolean));
  }

  const historyEl = document.getElementById('stats-history');
  if (history.length === 0) {
    historyEl.replaceChildren(statsNote(i18n.t('popup_stats_no_history')));
  } else {
    historyEl.replaceChildren(statsTable(['popup_stats_when', 'popup_stats_mode', 'popup_stats_audio', 'popup_stats_speed', 'popup_stats_max', 'popup_stats_slow'].map((k) => i18n.t(k)), [...history].reverse().map((h) => {
      const speed = speedOf(h.audioSec, h.wallMs);
      return [
        new Date(h.startedAt).toLocaleString(i18n.lang(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
        modeModelLabel(h),
        formatClock(h.audioSec),
        { text: speedText(speed), level: speedLevel(speed, usual[usualKey(h.engine, mainModel(h.models))]) },
        `${Math.round(h.maxMs)} ms`,
        { text: String(h.slowChunks ?? 0), level: h.verySlowChunks ? 'bad' : h.slowChunks ? 'warn' : null }
      ];
    })));
  }
}

let lastBrowserModel = null;

function renderBrowserModel(model = lastBrowserModel) {
  lastBrowserModel = model || null;
  if (!els.browserModelDownloadBtn) return;
  const state = model?.state || 'none';
  els.browserModelDownloadBtn.hidden = state === 'ready' || state === 'downloading';
  els.browserModelDownloadBtn.textContent = i18n.t(state === 'error' ? 'welcome_retry' : 'welcome_download');
  els.browserModelStopBtn.hidden = state !== 'downloading';
  els.browserModelReady.hidden = state !== 'ready';
  els.browserModelRemoveBtn.hidden = state !== 'ready' && state !== 'error';
  els.browserModelProgressWrap.hidden = state !== 'downloading';
  els.browserModelProgress.value = model?.progress || 0;
  els.browserModelProgressText.textContent = `${Math.round((model?.progress || 0) * 100)}%`;
  els.browserModelError.hidden = state !== 'error';
  els.browserModelError.textContent = model?.error || i18n.t('welcome_download_failed');
}

document.addEventListener('DOMContentLoaded', async () => {
  await i18n.ready;
  i18n.apply();
  document.title = i18n.t('appName');
  i18n.onChange(() => {
    i18n.apply();
    document.title = i18n.t('appName');
    renderStats();
    renderWordsBar();
    renderBenchmark();
    renderBrowserModel();
    refreshState();
    checkServerHealth(activeServerUrl());
  });
  renderStats();
  chrome.storage.local.get('browserModel').then(({ browserModel }) => renderBrowserModel(browserModel)).catch(() => {});
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.speedStats || changes.speedHistory) renderStats();
    if (changes.activeEngine) renderEngineChip();
    if (changes.settings?.newValue) showMaxLines(changes.settings.newValue.maxLines); // box edge dragged
    if (changes.browserModel) {
      renderBrowserModel(changes.browserModel.newValue);
      if (currentState.serverStatus !== 'online') checkServerHealth(activeServerUrl());
    }
    if (changes.transcribedSec || changes.activeMediaDuration) refreshState(); // "x% transcribed"
  });
  document.getElementById('stats-clear-btn').addEventListener('click', async () => {
    await chrome.storage.local.remove('speedHistory');
  });
  await wordAi?.ready(); // engine settings, before the first AI-dependent render
  wireEvents();
  await refreshState();
  resumeJob(); // "Test AI" moved here from the action popup
  await probeActiveTabCache();
  pollUntilMseAvailable();
  await ensureServer(activeServerUrl());
});
