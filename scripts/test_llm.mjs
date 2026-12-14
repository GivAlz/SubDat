// Self-check for extension/background/llm.js with a fake fetch (offline).
// Run: node scripts/test_llm.mjs
import assert from 'node:assert/strict';
import { askLLM, buildRequest, localUrls, originRules, syncOriginRules, listModels, httpError } from '../extension/background/llm.js';
import { readFileSync } from 'node:fs';
import '../extension/i18n.js'; // llm.js words its errors through it, as in the service worker

globalThis.__subdatI18n.useMessages(JSON.parse(readFileSync(new URL('../extension/_locales/en/messages.json', import.meta.url), 'utf8')));

const schema = { type: 'object', properties: { choice: { type: 'integer' } }, required: ['choice'] };
const q = { system: 'SYS', prompt: 'PROMPT', schema };
const ollama = { wordAiEngine: 'local', wordAiLocalApi: 'ollama', wordAiLocalUrl: 'http://192.168.1.20:11434', wordAiLocalModel: 'ministral-3:8b' };
const openai = { ...ollama, wordAiLocalApi: 'openai', wordAiLocalUrl: 'http://localhost:1234/v1/', wordAiLocalModel: 'qwen' };
const gemini = { wordAiEngine: 'gemini', geminiKey: 'KEY', wordAiGeminiModel: 'gemini-3.5-flash-lite' };

let calls = [];
let reply = () => ({ status: 200, body: {} });
globalThis.fetch = async (url, init) => {
  calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
  const r = await reply(url, init);
  return { ok: r.status < 400, status: r.status, statusText: '', json: async () => r.body };
};
// Fake DNR: records the dynamic rules.
let rules = [];
globalThis.chrome = {
  runtime: { id: 'extid' },
  declarativeNetRequest: { updateDynamicRules: async ({ removeRuleIds, addRules }) => { rules = rules.filter((r) => !removeRuleIds.includes(r.id)).concat(addRules); } }
};

// URLs: base as typed, trailing slash and /v1 tolerated.
assert.deepEqual(localUrls(ollama), { chat: 'http://192.168.1.20:11434/api/chat', models: 'http://192.168.1.20:11434/api/tags' });
assert.deepEqual(localUrls(openai), { chat: 'http://localhost:1234/v1/chat/completions', models: 'http://localhost:1234/v1/models' });
assert.throws(() => localUrls({ ...ollama, wordAiLocalUrl: 'ftp://x' }));

// Not configured -> 'unconfigured'.
for (const s of [{ wordAiEngine: 'builtin' }, { ...ollama, wordAiLocalModel: '' }, { ...gemini, geminiKey: '' }]) {
  assert.throws(() => buildRequest(q, s), /unconfigured/);
}

// Ollama: native chat API, schema in format, no thinking, no stream, temperature 0.
reply = () => ({ status: 200, body: { message: { content: '{"choice":2}' } } });
assert.deepEqual(await askLLM(q, ollama), { choice: 2 });
assert.equal(calls[0].url, 'http://192.168.1.20:11434/api/chat');
assert.equal(calls[0].init.method, 'POST');
assert.deepEqual(calls[0].init.headers, { 'Content-Type': 'application/json' });
assert.deepEqual(calls[0].body, {
  model: 'ministral-3:8b',
  messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'PROMPT' }],
  stream: false, think: false, format: schema, keep_alive: '10m', options: { temperature: 0 }
});
// ... and the Origin rules were set for exactly this LAN server's two URLs, only for this extension's requests.
assert.deepEqual(rules, originRules(localUrls(ollama), 'extid'));
assert.deepEqual(rules.map((r) => [r.id, r.condition]), [
  [1, { initiatorDomains: ['extid'], urlFilter: '|http://192.168.1.20:11434/api/chat|', requestMethods: ['post'] }],
  [2, { initiatorDomains: ['extid'], urlFilter: '|http://192.168.1.20:11434/api/tags|', requestMethods: ['get'] }]
]);
assert.deepEqual(rules[0].action, { type: 'modifyHeaders', requestHeaders: [{ header: 'Origin', operation: 'remove' }] });
// Same URL: no rewrite; new URL: replaced, never accumulated.
rules = [{ id: 1, stale: true }];
await syncOriginRules(ollama);
assert.equal(rules[0].stale, true, 'already synced for this URL');
await syncOriginRules(openai);
assert.deepEqual(rules.map((r) => r.condition.urlFilter), ['|http://localhost:1234/v1/chat/completions|', '|http://localhost:1234/v1/models|']);

// OpenAI-compatible: chat completions with a strict json_schema response format.
calls = [];
reply = () => ({ status: 200, body: { choices: [{ message: { content: '```json\n{"choice":1}\n```' } }] } });
assert.deepEqual(await askLLM(q, openai), { choice: 1 }, 'code fences tolerated');
assert.equal(calls[0].url, 'http://localhost:1234/v1/chat/completions');
assert.deepEqual(calls[0].body, {
  model: 'qwen', messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'PROMPT' }], temperature: 0,
  response_format: { type: 'json_schema', json_schema: { name: 'subdat', schema, strict: true } }
});

// Gemini: key in a header (never in the URL), systemInstruction, JSON schema; thought parts skipped.
calls = [];
reply = () => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: '{"choice"' }, { text: ':3}' }] } }] } });
assert.deepEqual(await askLLM(q, gemini), { choice: 3 });
assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
assert.ok(!calls[0].url.includes('KEY'));
assert.deepEqual(calls[0].init.headers, { 'Content-Type': 'application/json', 'x-goog-api-key': 'KEY' });
assert.deepEqual(calls[0].body, {
  systemInstruction: { parts: [{ text: 'SYS' }] },
  contents: [{ role: 'user', parts: [{ text: 'PROMPT' }] }],
  generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema, temperature: 0 }
});
// A model refusing responseJsonSchema: retried once with JSON mode only.
calls = [];
reply = (_, init) => (JSON.parse(init.body).generationConfig.responseJsonSchema
  ? { status: 400, body: { error: { message: 'Invalid JSON payload received. Unknown name "responseJsonSchema"' } } }
  : { status: 200, body: { candidates: [{ content: { parts: [{ text: '{"choice":1}' }] } }] } });
assert.deepEqual(await askLLM(q, gemini), { choice: 1 });
assert.equal(calls.length, 2);
assert.deepEqual(calls[1].body.generationConfig, { responseMimeType: 'application/json', temperature: 0 });

// Errors -> user-facing messages.
const fails = async (s, status, body, re) => {
  reply = () => ({ status, body });
  await assert.rejects(askLLM(q, s), re);
};
await fails(ollama, 403, {}, /Ollama refused the request \(403\).*OLLAMA_ORIGINS/);
await fails(ollama, 404, { error: "model 'x' not found" }, /^Error: Local server 404: model 'x' not found$/);
await fails(gemini, 400, { error: { message: 'API key not valid. Please pass a valid API key.' } }, /Gemini rejected the API key \(400\)/);
await fails(gemini, 401, {}, /Gemini rejected the API key \(401\)/);
await fails(gemini, 403, { error: { message: 'Permission denied' } }, /Gemini rejected the API key \(403\)/);
await fails(gemini, 429, {}, /Gemini free-tier quota reached \(resets daily\)/);
await fails(gemini, 500, { error: { message: 'Internal' } }, /^Error: Gemini 500: Internal$/);
await fails(gemini, 200, { candidates: [] }, /Gemini did not answer with JSON/);
assert.equal(httpError(openai, 403, {}), 'Local server 403', 'no Ollama hint for other servers');
// Server down; timeout; caller abort.
reply = () => Promise.reject(new TypeError('fetch failed'));
await assert.rejects(askLLM(q, ollama), /The local server at 192\.168\.1\.20:11434 did not answer\. Is it running/);
const keepAlive = setInterval(() => {}, 1000); // AbortSignal.timeout timers don't hold the process
globalThis.fetch = (url, init) => new Promise((_, reject) => {
  if (init.signal.aborted) reject(init.signal.reason);
  init.signal.addEventListener('abort', () => reject(init.signal.reason));
});
await assert.rejects(askLLM({ ...q, timeoutMs: 20 }, ollama), /did not answer within 0 s/);
await assert.rejects(askLLM({ ...q, timeoutMs: 20 }, gemini), /^Error: Gemini did not answer within/);
const ctrl = new AbortController();
const pending = askLLM({ ...q, signal: ctrl.signal }, ollama);
ctrl.abort();
await assert.rejects(pending, (e) => e.name === 'AbortError');
clearInterval(keepAlive);

// "Load models": Ollama /api/tags names, OpenAI /v1/models ids.
globalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => (url.endsWith('/api/tags') ? { models: [{ name: 'ministral-3:8b' }, { name: 'gemma4:latest' }] } : { data: [{ id: 'qwen' }] }) });
assert.deepEqual(await listModels(ollama), ['ministral-3:8b', 'gemma4:latest']);
assert.deepEqual(await listModels(openai), ['qwen']);

console.log('llm ok');
