/**
 * Word-lookup AI engines that need a network call (setting wordAiEngine): a local server (Ollama or
 * OpenAI-compatible: llama.cpp, LM Studio...) and Google Gemini. word-ai.js sends LLM_ASK; the service
 * worker answers with askLLM, so the Gemini key and the requests stay out of web pages.
 * s: the service worker's settings plus geminiKey (chrome.storage.local, never in settings).
 */

export const LOCAL_PATHS = {
  ollama: { chat: '/api/chat', models: '/api/tags' },
  openai: { chat: '/v1/chat/completions', models: '/v1/models' }
};
export const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const LOCAL_TIMEOUT_MS = 120000; // a cold model load on a slow machine, then a long explain
const GEMINI_TIMEOUT_MS = 30000;
const ORIGIN_RULE_IDS = [1, 2]; // declarativeNetRequest dynamic rules: chat POST, models GET

const localApi = (s) => (Object.hasOwn(LOCAL_PATHS, s.wordAiLocalApi) ? s.wordAiLocalApi : 'ollama');

// Base URL as typed ("http://192.168.1.20:11434", ".../v1/" for LM Studio) -> the two URLs SubDat calls.
export function localUrls(s) {
  const u = new URL(s.wordAiLocalUrl);
  if (!/^https?:$/.test(u.protocol)) throw new Error(`Not an http(s) URL: ${s.wordAiLocalUrl}`);
  const root = u.origin + u.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  const paths = LOCAL_PATHS[localApi(s)];
  return { chat: root + paths.chat, models: root + paths.models };
}

// Ollama answers 403 to browser-extension origins unless OLLAMA_ORIGINS is set: Chrome drops the Origin
// header of SubDat's own requests to exactly these two URLs (no other request, no other initiator, so
// the ASR server on 127.0.0.1 and web pages are untouched). Harmless for OpenAI-compatible servers.
export const originRules = ({ chat, models }, extensionId) => [[chat, 'post'], [models, 'get']].map(([url, method], i) => ({
  id: ORIGIN_RULE_IDS[i],
  priority: 1,
  action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Origin', operation: 'remove' }] },
  condition: { initiatorDomains: [extensionId], urlFilter: `|${url}|`, requestMethods: [method] }
}));

// Rules follow the configured URL; checked before each local request (dynamic rules persist across restarts).
let syncedFor = null;
export async function syncOriginRules(s) {
  const dnr = globalThis.chrome?.declarativeNetRequest;
  if (!dnr) return;
  let urls = null;
  try {
    urls = localUrls(s);
  } catch {
    // No valid URL: no rules
  }
  const key = JSON.stringify(urls);
  if (key === syncedFor) return;
  await dnr.updateDynamicRules({ removeRuleIds: ORIGIN_RULE_IDS, addRules: urls ? originRules(urls, chrome.runtime.id) : [] });
  syncedFor = key;
}

// { url, headers, body } of one structured request; throws 'unconfigured' when the engine is not set up.
export function buildRequest({ system, prompt, schema }, s) {
  const headers = { 'Content-Type': 'application/json' };
  if (s.wordAiEngine === 'gemini') {
    if (!s.geminiKey) throw new Error('unconfigured');
    const model = s.wordAiGeminiModel || GEMINI_MODEL;
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      headers: { ...headers, 'x-goog-api-key': s.geminiKey },
      body: {
        systemInstruction: { parts: [{ text: String(system) }] },
        contents: [{ role: 'user', parts: [{ text: String(prompt) }] }],
        generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema, temperature: 0 }
      }
    };
  }
  if (s.wordAiEngine !== 'local' || !s.wordAiLocalUrl || !s.wordAiLocalModel) throw new Error('unconfigured');
  const model = s.wordAiLocalModel;
  const messages = [{ role: 'system', content: String(system) }, { role: 'user', content: String(prompt) }];
  const body = localApi(s) === 'ollama'
    ? // Native API: think:false (its OpenAI endpoint reasons by default), keep_alive holds the model between lookups.
      { model, messages, stream: false, think: false, format: schema, keep_alive: '10m', options: { temperature: 0 } }
    : { model, messages, temperature: 0, response_format: { type: 'json_schema', json_schema: { name: 'subdat', schema, strict: true } } };
  return { url: localUrls(s).chat, headers, body };
}

// The reply text of a successful response body.
export function replyText(s, data) {
  if (s.wordAiEngine === 'gemini') {
    return (data?.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
  }
  return localApi(s) === 'ollama' ? data?.message?.content : data?.choices?.[0]?.message?.content;
}

// A user-facing message for an HTTP error.
export function httpError(s, status, data) {
  const msg = String(data?.error?.message || data?.error || '').slice(0, 300);
  if (s.wordAiEngine === 'gemini') {
    if (status === 429) return 'Gemini free-tier quota reached (resets daily).';
    if (status === 401 || status === 403 || /api.key/i.test(msg)) return `Gemini rejected the API key (${status}). Check it in Settings.`;
    return `Gemini ${status}${msg ? `: ${msg}` : ''}`;
  }
  if (status === 403 && localApi(s) === 'ollama') {
    return 'Ollama refused the request (403): the extension origin was not removed. Reload the extension, or start Ollama with OLLAMA_ORIGINS=chrome-extension://*';
  }
  return `Local server ${status}${msg ? `: ${msg}` : ''}`;
}

const who = (s) => (s.wordAiEngine === 'gemini' ? 'Gemini' : `The local server at ${new URL(s.wordAiLocalUrl).host}`);

// POST/GET with the timeout and the caller's signal. Network failures and timeouts -> clear messages.
async function send(s, url, init, signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    return await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (timeout.aborted) throw new Error(`${who(s)} did not answer within ${Math.round(timeoutMs / 1000)} s.`);
    throw new Error(s.wordAiEngine === 'gemini'
      ? 'Could not reach Gemini (offline?).'
      : `${who(s)} did not answer. Is it running, the address right, and access to it allowed?`);
  }
}

// One structured request -> the parsed JSON reply. Throws Error('unconfigured') or a user-facing message.
export async function askLLM({ system, prompt, schema, signal, timeoutMs }, s) {
  const req = buildRequest({ system, prompt, schema }, s);
  const gemini = s.wordAiEngine === 'gemini';
  if (!gemini) await syncOriginRules(s);
  const ms = timeoutMs || (gemini ? GEMINI_TIMEOUT_MS : LOCAL_TIMEOUT_MS);
  let res;
  let data;
  for (;;) {
    res = await send(s, req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) }, signal, ms);
    data = await res.json().catch(() => ({}));
    // A model without JSON-schema support: once more with JSON mode only (word-ai.js validates the shape).
    const noSchema = gemini && res.status === 400 && req.body.generationConfig.responseJsonSchema &&
      /response_?json_?schema/i.test(String(data?.error?.message));
    if (!noSchema) break;
    delete req.body.generationConfig.responseJsonSchema;
  }
  if (!res.ok) throw new Error(httpError(s, res.status, data));
  const text = replyText(s, data);
  try {
    return JSON.parse(String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new Error(`${gemini ? 'Gemini' : 'The local model'} did not answer with JSON.`);
  }
}

// Model names the local server has (Settings "Load models").
export async function listModels(s) {
  if (!s.wordAiLocalUrl) throw new Error('unconfigured');
  await syncOriginRules(s);
  const res = await send(s, localUrls(s).models, { method: 'GET' }, null, 10000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(httpError(s, res.status, data));
  return localApi(s) === 'ollama' ? (data.models || []).map((m) => m.name) : (data.data || []).map((m) => m.id);
}
