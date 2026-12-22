const $ = (id) => document.getElementById(id);
const DEFAULT_SERVER = 'http://127.0.0.1:8765';
const i18n = globalThis.__subdatI18n; // ../i18n.js: the page's text, in the interface language
const { t } = i18n;
let lastModel = null;
let nativeKey = 'welcome_checking';

// The page's text (data-i18n-rich: a message around the element's own <code> or <b>).
function applyLanguage() {
  i18n.apply();
  document.title = t('welcome_page_title');
  renderModel(lastModel);
  $('native-status').textContent = t(nativeKey);
}

if (!navigator.gpu) $('gpu-warn').hidden = false;

// --- Browser model: state comes from chrome.storage.local `browserModel` ---
function renderModel(m) {
  lastModel = m;
  const state = m?.state || 'none';
  $('browser-text').textContent = (m?.sizeLabel ? t('welcome_browser_text', m.sizeLabel) : t('welcome_browser_text_nosize'));
  $('download-btn').hidden = state === 'ready' || state === 'downloading';
  $('download-btn').disabled = state === 'downloading';
  $('download-btn').textContent = t(state === 'error' ? 'welcome_retry' : 'welcome_download');
  $('stop-remove-btn').hidden = state !== 'downloading';
  $('ready-badge').hidden = state !== 'ready';
  $('remove-btn').hidden = state !== 'ready' && state !== 'error';
  $('progress-wrap').hidden = state !== 'downloading';
  $('progress').value = m?.progress || 0;
  $('progress-text').textContent = `${Math.round((m?.progress || 0) * 100)}%`;
  $('model-error').hidden = state !== 'error';
  $('model-error').textContent = m?.error || t('welcome_download_failed');
}

$('download-btn').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'BROWSER_MODEL_DOWNLOAD' }));
$('stop-remove-btn').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'BROWSER_MODEL_DELETE' }));
$('remove-btn').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'BROWSER_MODEL_DELETE' }));

// --- Native server health ---
async function checkNative() {
  const [{ settings }, state] = await Promise.all([
    chrome.storage.local.get('settings'),
    chrome.runtime.sendMessage({ type: 'GET_STATE' }).catch(() => null)
  ]);
  const configured = settings?.serverUrl || DEFAULT_SERVER;
  const raw = state?.nativeServerUrl && configured === DEFAULT_SERVER ? state.nativeServerUrl : configured;
  const base = raw.replace(/\/+$/, '').replace(/\/health$/, '');
  const el = $('native-status');
  try {
    const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) throw new Error(r.status);
    const data = await r.json();
    if (typeof data?.backend !== 'string' || !data.backend.startsWith('cohere')) throw new Error('not subdat');
    nativeKey = 'welcome_connected';
    el.className = 'badge';
    $('cpu-warn').hidden = data.engine !== 'OpenBLAS'; // the C server's only CPU backend
  } catch {
    nativeKey = 'welcome_not_running';
    el.className = 'badge off';
    $('cpu-warn').hidden = true;
  }
  el.textContent = t(nativeKey);
}
$('check-btn').addEventListener('click', checkNative);

// --- Interface language & engine selectors ---
$('ui-lang-select').addEventListener('change', async () => {
  await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { uiLang: $('ui-lang-select').value } });
});
$('engine-select').addEventListener('change', async () => {
  await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { engine: $('engine-select').value } });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.browserModel) renderModel(changes.browserModel.newValue);
  if (changes.settings?.newValue) {
    const u = changes.settings.newValue.uiLang;
    $('ui-lang-select').value = i18n.UI_LANGS.includes(u) ? u : i18n.lang();
    $('engine-select').value = changes.settings.newValue.engine || 'auto';
  }
});

(async () => {
  await i18n.ready;
  const { browserModel, settings } = await chrome.storage.local.get(['browserModel', 'settings']);
  lastModel = browserModel;
  applyLanguage();
  i18n.onChange(applyLanguage);
  $('ui-lang-select').value = i18n.UI_LANGS.includes(settings?.uiLang) ? settings.uiLang : i18n.lang();
  $('engine-select').value = settings?.engine || 'auto';
  checkNative();
  setInterval(checkNative, 5000);
})();
