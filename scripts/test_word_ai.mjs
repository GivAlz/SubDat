// Self-check for extension/content/word-ai.js with a fake LanguageModel (offline).
// Run: node scripts/test_word_ai.mjs
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';

let avail = 'available';
let creates = [];
let prompts = [];
let titleReply = '{"title":"Dark S1E3"}';
let explainReply = null;
let chooseReply = '{"choice":2}';
const session = (opts) => ({
  clone: async () => session(opts),
  destroy() {},
  async prompt(text, { signal } = {}) {
    prompts.push(text);
    await new Promise((r) => setTimeout(r, 5));
    if (signal?.aborted) throw new Error('AbortError');
    if (opts.initialPrompts[0].content.startsWith('You extract')) return titleReply;
    if (opts.initialPrompts[0].content.startsWith('A learner clicked')) return chooseReply;
    if (text.includes('Dictionary candidates')) return '{"entry":2,"senses":[2]}';
    if (text.includes('Translate this subtitle line')) return '{"translation":" We talked. "}';
    return explainReply;
  }
});
globalThis.LanguageModel = {
  availability: async () => avail,
  create: async (opts) => (creates.push(opts), session(opts))
};
// UI strings from the English messages (word-ai.js runs after ../i18n.js in every page).
vm.runInThisContext(fs.readFileSync(new URL('../extension/i18n.js', import.meta.url), 'utf8'));
globalThis.__subdatI18n.useMessages(JSON.parse(fs.readFileSync(new URL('../extension/_locales/en/messages.json', import.meta.url), 'utf8')));
vm.runInThisContext(fs.readFileSync(new URL('../extension/content/word-ai.js', import.meta.url), 'utf8'));
const A = globalThis.__subdatWordAi;

// Warm-up: once per page (loads the model with the system prompt).
await A.warmUp();
await A.warmUp();
await new Promise((r) => setTimeout(r, 1));
assert.equal(creates.length, 1);
assert.ok(creates[0].initialPrompts[0].content.includes('never in the TARGET language'));
creates = [];

// Declared languages: unsupported ones are declared 'en' and flagged experimental.
assert.deepEqual(A.sessionOptions('it', 'de'), {
  expectedInputs: [{ type: 'text', languages: ['en', 'de'] }],
  expectedOutputs: [{ type: 'text', languages: ['de', 'en'] }]
});
assert.deepEqual(A.sessionOptions('ja', 'fr').expectedOutputs[0].languages, ['fr', 'ja']);
assert.equal(A.isExperimental('it', 'de'), true);
assert.equal(A.isExperimental('de', 'it'), true);
assert.equal(A.isExperimental('es', 'en'), false);

// Pick: 1-based indices, picked entry/senses first; anything invalid leaves the result as is.
const result = {
  word: 'parlavo', lang: 'it', target: 'en',
  entries: [
    { lemma: 'parlare', pos: 'noun', translations: [{ text: 'speech' }], definitions: [] },
    { lemma: 'parlare', pos: 'verb', formNote: 'imperfect', translations: [{ text: 'to speak' }, { text: 'to talk', sense: 'chat' }, { text: 'to say' }], definitions: [] }
  ]
};
assert.equal(A.needsPick(result), true);
assert.equal(A.needsPick({ entries: [result.entries[0]] }), false);
assert.match(A.candidatesText(result), /^E1\. parlare \(noun\)\n {2}1\. speech\nE2\. parlare \(verb\), imperfect\n {2}1\. to speak\n {2}2\. to talk — chat/);
const picked = A.applyPick(result, { entry: 2, senses: [3, 2, 3] });
assert.equal(picked.entries[0].pos, 'verb');
assert.deepEqual(picked.entries[0].translations.map((t) => [t.text, !!t.picked]), [['to say', true], ['to talk', true], ['to speak', false]]);
assert.equal(picked.entries[1].pos, 'noun');
assert.equal(result.entries[0].pos, 'noun', 'input not mutated');
for (const bad of [null, {}, { entry: 0, senses: [] }, { entry: 3, senses: [1] }, { entry: 1.5 }, { entry: '2', senses: [1] }]) {
  assert.equal(A.applyPick(result, bad), result, JSON.stringify(bad));
}
assert.equal(A.applyPick(result, { entry: 2, senses: [0, 'x', 7] }).entries[0].translations[0].picked, undefined, 'bad senses -> entry only');
const same = A.applyPick(result, { entry: 1, senses: [0, 9] });
assert.deepEqual([same.entries[0].pos, same.entries[0].fits], ['noun', true], 'first entry confirmed: marked, not moved');
const defsOnly = { entries: [{ lemma: 'x', translations: [], definitions: [{ text: 'a' }, { text: 'b' }] }] };
assert.deepEqual(A.applyPick(defsOnly, { entry: 1, senses: [2] }).entries[0].definitions.map((d) => d.text), ['b', 'a']);

// Headword choice (rules unsure): own lemma listed first, its own system prompt, number -> headword.
{
  const unitResult = { lang: 'de', target: 'en', ambiguous: true, entries: [{ lemma: 'kommen' }],
    unit: { headword: 'kommen', kind: '', gloss: 'to come' }, alternatives: [{ headword: 'mitkommen', kind: 'separable', gloss: 'to come along' }] };
  assert.deepEqual(A.unitOptions({ ...unitResult, unit: unitResult.alternatives[0], alternatives: [unitResult.unit] }).map((o) => o.headword), ['kommen', 'mitkommen']);
  const args = { word: 'kommt', sentence: 'Er kommt mit uns ins Kino.', result: unitResult };
  prompts = [];
  assert.equal(await A.chooseUnit(args), 'mitkommen');
  assert.equal(prompts[0], 'Line (German): "Er kommt mit uns ins Kino."\nClicked word: "kommt"\nHeadwords:\n1. kommen: to come\n2. mitkommen: to come along');
  assert.ok(creates.at(-1).initialPrompts[0].content.startsWith('A learner clicked'));
  for (const bad of ['{"choice":3}', '{"choice":0}', 'nope']) {
    chooseReply = bad;
    assert.equal(await A.chooseUnit(args), null, bad);
  }
  chooseReply = '{"choice":2}';
  assert.equal(await A.chooseUnit({ ...args, result: { ...unitResult, ambiguous: false } }), null, 'rules were sure');
  creates = [];
  prompts = [];
}

// Explain reference: card items or saved strings; nothing -> ''.
assert.equal(A.dictionaryText({ pos: 'verb', formNote: 'imperfect', translations: [{ text: 'to talk', sense: 'chat', picked: true }, { text: 'to speak' }], definitions: [] }),
  'verb, imperfect\nTranslations:\n  1. to talk — chat (picked for this line)\n  2. to speak');
assert.equal(A.dictionaryText({ pos: 'verb', translations: [], definitions: ['pronunciare parole'] }), 'verb\nDefinitions:\n  1. pronunciare parole');
assert.equal(A.dictionaryText({ pos: 'verb', translations: [], definitions: [] }), '');
const many = (n) => Array.from({ length: n }, (_, i) => `t${i + 1}`);
assert.equal(A.dictionaryText({ translations: many(12), definitions: many(5) }).split('\n').length, 1 + 6, 'at most 6: translations first');
assert.equal(A.dictionaryText({ translations: many(1), definitions: many(5) }).split('\n').length, 3 + 5, 'definitions fill the rest');
const marked = A.dictionaryText({ translations: many(12).map((text, i) => ({ text, picked: i === 9 })), definitions: [] });
assert.equal(marked, 'Translations:\n  1. t10 (picked for this line)\n  2. t1\n  3. t2\n  4. t3\n  5. t4\n  6. t5');
assert.equal(A.dictionaryText(undefined), '');

// Normalizer: required fields, wrong types dropped, limits, strings tolerated, the line itself not a variation.
assert.equal(A.normalizeExplain('not json'), null);
assert.equal(A.normalizeExplain('{"lineTranslation":"x"}'), null);
assert.equal(A.normalizeExplain({ lineTranslation: 1, explanation: 'y' }), null);
const n = A.normalizeExplain(JSON.stringify({
  lineTranslation: ' I was talking. ', explanation: 'Imperfect.', usageNote: 5,
  lineVariations: ['Ti parlavo.', 'Ti stavo parlando.', 7, '', 'a', 'b'], meaning: ' to talk ', frequency: 'Common',
  otherMeanings: [{ translation: 'to speak', note: 'formal' }, { note: 'no translation' }, 'x'],
  examples: [{ text: 'Parlavo.', translation: 'I talked.' }, { translation: 'no text' }, 'Bare string', null],
  related: [{ text: 'dire', gloss: 'say' }, { text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }],
  pitfalls: 'not a list'
}), 'Ti parlavo.');
assert.deepEqual(n, {
  status: 'ready', lineTranslation: 'I was talking.', explanation: 'Imperfect.', usageNote: '',
  lineVariations: ['Ti stavo parlando.'], meaning: 'to talk', frequency: 'common',
  otherMeanings: [{ translation: 'to speak', note: 'formal', example: '' }],
  examples: [{ text: 'Parlavo.', translation: 'I talked.' }, { text: 'Bare string', translation: '' }],
  related: [{ text: 'dire', gloss: 'say' }, { text: 'a', gloss: '' }, { text: 'b', gloss: '' }, { text: 'c', gloss: '' }],
  pitfalls: [],
  lemma: '',
  pos: ''
});
assert.equal(A.normalizeExplain({ lineTranslation: 'a', explanation: 'b', lemma: ' parlare ', pos: 'verb' }).lemma, 'parlare');
assert.equal(A.normalizeExplain({ lineTranslation: 'a', explanation: 'b', frequency: 'often' }).frequency, '');

// Title: cached per raw title, invented names rejected, '' kept (none found), unavailable not cached.
assert.equal(A.normalizeTitle('{"title":"Stranger Things"}', 'Netflix'), 'Netflix');
assert.equal(A.normalizeTitle('{"title":""}', 'Netflix'), '');
assert.equal(A.normalizeTitle('garbage', 'Netflix'), '');
assert.equal(await A.filmTitle('Dark S1:E3 Secrets'), 'Dark S1E3');
assert.equal(await A.filmTitle('Dark S1:E3 Secrets'), 'Dark S1E3');
assert.equal(creates.length, 1, 'title prompt runs once per raw title');
assert.match(prompts[0], /^Title: "Dark S1:E3 Secrets"$/);
avail = 'downloadable';
assert.equal(await A.filmTitle('Other - Netflix'), 'Other - Netflix');
avail = 'available';
titleReply = '{"title":"Other"}';
assert.equal(await A.filmTitle('Other - Netflix'), 'Other', 'fallback was not cached');

// pick: the only live prompt; reordered result with the entry marked fits; base session reused.
creates = [];
prompts = [];
const notes = [];
const args = { word: 'parlavo', sentence: 'Ti parlavo.', result, signal: new AbortController().signal };
const pickedLive = await A.pick(args, (n) => notes.push(n));
assert.deepEqual(notes, [''], 'warmed base: no load note');
assert.equal(pickedLive.entries[0].pos, 'verb');
assert.equal(pickedLive.entries[0].fits, true);
assert.equal(prompts.length, 1, 'pick only, no explain');
assert.match(prompts[0], /Dictionary candidates:\nE1\./);
assert.equal(await A.pick({ ...args, result: { ...result, entries: [result.entries[0]] } }), null, 'nothing to choose -> no prompt');
assert.equal(prompts.length, 1);
assert.equal(creates.length, 0, 'it->en declares en only: the warm base session is reused');
const aborted = new AbortController();
const pending = A.pick({ ...args, signal: aborted.signal });
aborted.abort();
assert.equal(await pending, null, 'aborted (card closed) -> null');

// explain: on demand (card button, popup), the card's ai shape.
explainReply = JSON.stringify({ lineTranslation: 'I was talking to you.', explanation: 'Imperfect of parlare.' });
prompts = [];
const ai = await A.explain({ word: 'parlavo', lemma: 'parlare', sentence: 'Ti parlavo.', lang: 'it', target: 'en' });
assert.equal(ai.status, 'ready');
assert.equal(ai.experimental, true);
assert.equal(ai.lineTranslation, 'I was talking to you.');
assert.match(prompts[0], /SOURCE language: Italian\. TARGET language: English\.\nSubtitle line: "Ti parlavo\."\nWord: "parlavo" \(dictionary form: "parlare"\)\nFill these fields/);
// Malformed reply -> unavailable; a new pair loads its own base lazily.
explainReply = '{"oops":1}';
notes.length = 0;
assert.deepEqual(await A.explain({ word: 'x', sentence: 's', lang: 'es', target: 'en' }, (n) => notes.push(n)), { status: 'unavailable', experimental: false });
assert.equal(creates.length, 1, 'es->en: one new base session');
assert.deepEqual(notes, ['Loading AI model…'], 'no warm-up for es->en: lazy load shown');

// Model unavailable on this device -> null, no load note; download needed -> its note.
avail = 'unavailable';
notes.length = 0;
assert.equal(await A.explain({ word: 'x', sentence: 's', lang: 'it', target: 'en' }, (n) => notes.push(n)), null);
assert.equal(await A.pick(args, (n) => notes.push(n)), null);
assert.equal(notes.length, 0);
avail = 'downloading';
await A.pick(args, (n) => notes.push(n));
assert.deepEqual(notes, ['AI model downloading…']);
avail = 'available';

// Line translation for contexts (popup "Add AI notes").
assert.equal(await A.translateLine({ sentence: 'Ne parlavamo.', lang: 'it', target: 'en' }), 'We talked.');

// "Test AI on this machine": pure verdicts, speed window, median, and a run on the fake model.
assert.equal(A.median([3, 1, 2]), 2);
assert.equal(A.median([4, 1]), 2.5);
assert.equal(A.median([]), null);
const samples = [{ at: 10, audioSec: 2, ms: 500 }, { at: 20, audioSec: 2, ms: 500 }, { at: 30, audioSec: 2, ms: 1000 }, { at: 40, audioSec: 2, ms: 1000 }];
assert.deepEqual(A.speedBetween(samples, 0, 25), { speed: 4, chunks: 2 });
assert.deepEqual(A.speedBetween(samples, 25, 50), { speed: 2, chunks: 2 });
assert.equal(A.speedBetween(samples, 35, 50), null, 'one chunk is not enough');
const v = (r) => A.benchVerdicts({ pickMs: 900, explainMs: 6400, impact: null, ...r });
assert.deepEqual(v({}), [
  'Meaning pick while watching: OK',
  'Background notes while watching: not measured (start subtitles on a video to also measure the effect on transcription)',
  'Explain on demand: ~6 s'
]);
assert.equal(v({ pickMs: 4000 })[0], 'Meaning pick while watching: slow');
assert.equal(v({ pickMs: null, explainMs: null })[2], 'Explain on demand: unavailable');
assert.equal(v({ impact: { baseline: 6, during: 5.4, slowdownPct: 10 } })[1], 'Background notes while watching: OK');
assert.equal(v({ impact: { baseline: 6, during: 3, slowdownPct: 50 } })[1], 'Background notes while watching: not recommended (slows transcription by 50%)');
assert.equal(v({ impact: { baseline: 2.1, during: 1.9, slowdownPct: 9.5 } })[1], 'Background notes while watching: not recommended (slows transcription by 10%)', 'too close to real time');
for (const [lang, list] of Object.entries(A.BENCH_SAMPLES)) {
  assert.equal(list.length, 3, lang);
  for (const [word, line] of list) assert.ok(line.includes(word), `${lang}: "${word}" in "${line}"`);
}
const steps = [];
explainReply = JSON.stringify({ lineTranslation: 'a', explanation: 'b' });
const bench = await A.benchmark({ lang: 'it', target: 'de', progress: (t) => steps.push(t) });
assert.deepEqual([bench.lang, bench.target, bench.availability], ['en', 'de', 'available'], 'unsupported source -> en samples');
assert.ok(bench.loadMs >= 0 && bench.pickMs > 0 && bench.explainMs > 0 && bench.impact === null && !bench.error, JSON.stringify(bench));
assert.deepEqual(steps, ['Loading the AI model…', 'Meaning pick 1/3…', 'Meaning pick 2/3…', 'Meaning pick 3/3…', 'Explain 1/2…', 'Explain 2/2…']);
assert.equal(bench.verdicts.length, 3);
avail = 'unavailable';
const none = await A.benchmark({ lang: 'en', target: 'en' });
assert.deepEqual([none.loadMs, none.pickMs, none.verdicts[0]], [null, null, 'Meaning pick while watching: unavailable']);
avail = 'available';

// Engine routing (setting wordAiEngine): local/Gemini go to the service worker as LLM_ASK, builtin stays here.
{
  let stored = { settings: { wordAiEngine: 'local', wordAiLocalUrl: 'http://192.168.1.20:11434', wordAiLocalModel: 'ministral-3:8b' } };
  const sent = [];
  let swReply = (m) => (m.prompt.includes('Dictionary candidates') ? { ok: true, json: { entry: 2, senses: [2] } }
    : m.system.startsWith('A learner clicked') ? { ok: true, json: { choice: 2 } }
      : m.system.startsWith('You extract') ? { ok: true, json: { title: 'Dark S2E1' } }
        : { ok: true, json: { lineTranslation: 'I was talking.', explanation: 'Imperfect.' } });
  globalThis.chrome = {
    storage: { local: { get: async (keys) => Object.fromEntries(keys.filter((k) => k in stored).map((k) => [k, stored[k]])) } },
    runtime: { sendMessage: async (m) => (sent.push(m), m.type === 'LLM_ASK' ? swReply(m) : { ok: true }) }
  };
  await A.reload();
  creates = [];
  prompts = [];
  assert.equal(A.engine().label, 'Local · ministral-3:8b');
  assert.equal(A.isExperimental('it', 'de'), false, 'local/Gemini handle every language');
  assert.equal(await A.usable('it', 'ko'), true);
  const live = await A.pick(args, (n) => notes.push(n));
  assert.equal(live.entries[0].pos, 'verb');
  assert.equal(sent[0].type, 'LLM_ASK');
  assert.equal(sent[0].system, A.SYSTEM_PROMPT);
  assert.match(sent[0].prompt, /^SOURCE language: Italian\..*\nDictionary candidates:\nE1\./s);
  assert.deepEqual(sent[0].schema.required, ['entry', 'senses']);
  assert.equal(await A.chooseUnit({ word: 'kommt', sentence: 'Er kommt mit.', result: { lang: 'de', target: 'en', ambiguous: true,
    unit: { headword: 'kommen', kind: '' }, alternatives: [{ headword: 'mitkommen', kind: 'separable' }] } }), 'mitkommen');
  assert.ok(sent.at(-1).system.startsWith('A learner clicked'));
  const notesAi = await A.explain({ word: 'parlavo', sentence: 'Ti parlavo.', lang: 'it', target: 'en' });
  assert.deepEqual([notesAi.status, notesAi.experimental, notesAi.lineTranslation], ['ready', false, 'I was talking.']);
  assert.equal(await A.filmTitle('Dark S2:E1 - Netflix'), 'Dark S2E1');
  assert.deepEqual([creates.length, prompts.length], [0, 0], 'the Prompt API was not used');
  // Engine error -> unavailable; abort -> null at once and the service worker is told to cancel.
  swReply = () => ({ ok: false, error: 'Local server 404: model not found' });
  const failed = await A.explain({ word: 'x', sentence: 's', lang: 'it', target: 'en' });
  assert.deepEqual([failed.status, failed.error], ['unavailable', 'Local server 404: model not found']);
  swReply = () => new Promise(() => {});
  const stop = new AbortController();
  const late = A.pick({ ...args, signal: stop.signal });
  await new Promise((r) => setTimeout(r, 5));
  stop.abort();
  assert.equal(await late, null);
  assert.deepEqual(sent.at(-1), { type: 'LLM_ABORT', id: sent.at(-2).id });
  // Benchmark: same steps, labelled with engine + model, the first tiny request as the load.
  swReply = (m) => ({ ok: true, json: m.schema.required[0] === 'ok' ? { ok: true } : m.schema.required[0] === 'entry' ? { entry: 1, senses: [1] } : { lineTranslation: 'a', explanation: 'b' } });
  const rb = await A.benchmark({ lang: 'de', target: 'it' });
  assert.deepEqual([rb.engine, rb.lang, rb.target, rb.availability, rb.error], ['Local · ministral-3:8b', 'de', 'it', 'available', '']);
  assert.ok(rb.loadMs >= 0 && rb.pickMs >= 0 && rb.explainMs >= 0);
  // Gemini without a key: not usable, nothing sent.
  stored = { settings: { wordAiEngine: 'gemini', wordAiGeminiModel: 'gemini-3.5-flash-lite' } };
  await A.reload();
  sent.length = 0;
  assert.equal(await A.usable('en', 'en'), false);
  assert.equal(await A.explain({ word: 'x', sentence: 's', lang: 'it', target: 'en' }), null);
  assert.equal(sent.length, 0);
  stored.geminiKey = 'k';
  await A.reload();
  assert.deepEqual([A.engine().label, await A.usable('en', 'en')], ['Gemini · gemini-3.5-flash-lite', true]);
  // Back to Chrome built-in: the Prompt API again.
  stored = { settings: { wordAiEngine: 'builtin' } };
  await A.reload();
  swReply = () => assert.fail('builtin must not message the service worker');
  assert.equal(A.isExperimental('it', 'de'), true);
  assert.equal(await A.translateLine({ sentence: 'Ne parlavamo.', lang: 'it', target: 'en' }), 'We talked.');
  // Surrounding cues: included for nuance only when provided, omitted when empty.
  const noCtx = A.explainPrompt({ src: 'Italian', tgt: 'English', sentence: 'Allora magari passo io.', word: 'magari', lemma: 'magari', before: '', after: '', dict: '' });
  assert.ok(!noCtx.includes('Context before') && !noCtx.includes('Context after'));
  assert.ok(noCtx.includes('1 short sentence in English'));
  const withCtx = A.explainPrompt({ src: 'Italian', tgt: 'English', sentence: 'Allora magari passo io.', word: 'magari', lemma: 'magari', before: 'Marco ha la febbre.', after: 'Dai, sarebbe perfetto!', dict: '' });
  assert.match(withCtx, /Context before \(for nuance only, do NOT translate\):\nMarco ha la febbre\.\nSubtitle line: "Allora magari passo io\."\nContext after \(for nuance only, do NOT translate\):\nDai, sarebbe perfetto!/);
  delete globalThis.chrome;
}

delete globalThis.LanguageModel;
assert.equal(A.hasApi(), false);
assert.equal(await A.filmTitle(' Raw '), 'Raw');
console.log('word-ai ok');
