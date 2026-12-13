const $ = (id) => document.getElementById(id);
const DEFAULT_SERVER = 'http://127.0.0.1:8765';

if (!navigator.gpu) $('gpu-warn').hidden = false;

// --- Browser model: state comes from chrome.storage.local `browserModel` ---
function renderModel(m) {
  const state = m?.state || 'none';
  $('size-label').textContent = m?.sizeLabel || 'the model';
  $('download-btn').hidden = state === 'ready';
  $('download-btn').disabled = state === 'downloading';
  $('download-btn').textContent = state === 'error' ? 'Retry download' : 'Download model';
  $('ready-badge').hidden = $('remove-btn').hidden = state !== 'ready';
  $('progress-wrap').hidden = state !== 'downloading';
  $('progress').value = m?.progress || 0;
  $('progress-text').textContent = `${Math.round((m?.progress || 0) * 100)}%`;
  $('model-error').hidden = state !== 'error';
  $('model-error').textContent = m?.error || 'Download failed.';
}

$('download-btn').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'BROWSER_MODEL_DOWNLOAD' }));
$('remove-btn').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'BROWSER_MODEL_DELETE' }));

// --- Native server health ---
async function checkNative() {
  const { settings } = await chrome.storage.local.get('settings');
  const base = (settings?.serverUrl || DEFAULT_SERVER).replace(/\/+$/, '').replace(/\/health$/, '');
  const el = $('native-status');
  try {
    const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) throw new Error(r.status);
    el.textContent = 'Connected';
    el.className = 'badge';
  } catch {
    el.textContent = 'Not running';
    el.className = 'badge off';
  }
}
$('check-btn').addEventListener('click', checkNative);

// --- Engine selector ---
$('engine-select').addEventListener('change', async () => {
  await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: { engine: $('engine-select').value } });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.browserModel) renderModel(changes.browserModel.newValue);
});

(async () => {
  const { browserModel, settings } = await chrome.storage.local.get(['browserModel', 'settings']);
  renderModel(browserModel);
  $('engine-select').value = settings?.engine || 'auto';
  checkNative();
  setInterval(checkNative, 5000);
})();
