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
const session = (opts) => ({
  clone: async () => session(opts),
  destroy() {},
  async prompt(text, { signal } = {}) {
    prompts.push(text);
    await new Promise((r) => setTimeout(r, 5));
    if (signal?.aborted) throw new Error('AbortError');
    if (opts.initialPrompts[0].content.startsWith('You extract')) return titleReply;
    if (text.includes('Dictionary candidates')) return '{"entry":2,"senses":[2]}';
    return explainReply;
  }
});
globalThis.LanguageModel = {
  availability: async () => avail,
  create: async (opts) => (creates.push(opts), session(opts))
};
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
for (const bad of [null, {}, { entry: 0, senses: [] }, { entry: 3, senses: [1] }, { entry: 1.5 }, { entry: '2', senses: [1] }, { entry: 1, senses: [0, 9] }]) {
  assert.equal(A.applyPick(result, bad), result, JSON.stringify(bad));
}
assert.equal(A.applyPick(result, { entry: 2, senses: [0, 'x', 7] }).entries[0].translations[0].picked, undefined, 'bad senses -> entry only');
const defsOnly = { entries: [{ lemma: 'x', translations: [], definitions: [{ text: 'a' }, { text: 'b' }] }] };
assert.deepEqual(A.applyPick(defsOnly, { entry: 1, senses: [2] }).entries[0].definitions.map((d) => d.text), ['b', 'a']);

// Normalizer: required fields, wrong types dropped, limits, strings tolerated, the line itself not a variation.
assert.equal(A.normalizeExplain('not json'), null);
assert.equal(A.normalizeExplain('{"lineTranslation":"x"}'), null);
assert.equal(A.normalizeExplain({ lineTranslation: 1, explanation: 'y' }), null);
const n = A.normalizeExplain(JSON.stringify({
  lineTranslation: ' I was talking. ', explanation: 'Imperfect.', usageNote: 5,
  lineVariations: ['Ti parlavo.', 'Ti stavo parlando.', 7, '', 'a', 'b'],
  examples: [{ text: 'Parlavo.', translation: 'I talked.' }, { translation: 'no text' }, 'Bare string', null],
  related: [{ text: 'dire', gloss: 'say' }, { text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }],
  pitfalls: 'not a list'
}), 'Ti parlavo.');
assert.deepEqual(n, {
  status: 'ready', lineTranslation: 'I was talking.', explanation: 'Imperfect.', usageNote: '',
  lineVariations: ['Ti stavo parlando.', 'a'],
  examples: [{ text: 'Parlavo.', translation: 'I talked.' }, { text: 'Bare string', translation: '' }],
  commonExamples: [],
  related: [{ text: 'dire', gloss: 'say' }, { text: 'a', gloss: '' }, { text: 'b', gloss: '' }, { text: 'c', gloss: '' }],
  pitfalls: []
});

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

// run: loading -> pick reorder -> ai ready; experimental for Italian; base session reused.
explainReply = JSON.stringify({ lineTranslation: 'I was talking to you.', explanation: 'Imperfect of parlare.' });
creates = [];
prompts = [];
const updates = [];
await A.run({ word: 'parlavo', sentence: 'Ti parlavo.', result, signal: new AbortController().signal }, (p) => updates.push(p));
assert.deepEqual(updates[0], { ai: { status: 'loading', experimental: true, note: '' } }, 'warmed base: no load note');
assert.equal(updates.find((u) => u.result)?.result.entries[0].pos, 'verb');
const last = updates.at(-1).ai;
assert.equal(last.status, 'ready');
assert.equal(last.experimental, true);
assert.equal(last.lineTranslation, 'I was talking to you.');
assert.match(prompts.find((p) => p.includes('Fill these fields')), /SOURCE language: Italian\. TARGET language: English\.\nSubtitle line: "Ti parlavo\."\nWord: "parlavo" \(dictionary form: "parlare"\)/);
await A.run({ word: 'parlavo', sentence: 'Ti parlavo.', result, signal: new AbortController().signal }, () => {});
assert.equal(creates.length, 0, 'it->en declares en only: the warm base session is reused');

// Malformed explain -> one-line unavailable; aborted (card closed) -> nothing after the abort.
explainReply = '{"oops":1}';
updates.length = 0;
await A.run({ word: 'x', sentence: 's', result: { ...result, lang: 'es' }, signal: new AbortController().signal }, (p) => updates.push(p));
assert.deepEqual(updates.at(-1), { ai: { status: 'unavailable', experimental: false } });
assert.equal(creates.length, 1, 'es->en: one new base session');
assert.equal(updates[0].ai.note, 'Loading AI model…', 'no warm-up for es->en: lazy load shown');
const ctrl = new AbortController();
updates.length = 0;
const running = A.run({ word: 'x', sentence: 's', result, signal: ctrl.signal }, (p) => updates.push(p));
await new Promise((r) => setTimeout(r, 1));
ctrl.abort();
await running;
assert.ok(updates.every((u) => u.ai?.status === 'loading'), 'no reply after abort');

// Model unavailable on this device -> no update at all (section stays hidden).
avail = 'unavailable';
updates.length = 0;
await A.run({ word: 'x', sentence: 's', result, signal: null }, (p) => updates.push(p));
assert.equal(updates.length, 0);
// Download needed -> loading note.
avail = 'downloading';
explainReply = JSON.stringify({ lineTranslation: 'a', explanation: 'b' });
await A.run({ word: 'x', sentence: 's', result: { ...result, entries: [result.entries[0]] }, signal: null }, (p) => updates.push(p));
assert.equal(updates[0].ai.note, 'AI model downloading…');

delete globalThis.LanguageModel;
assert.equal(A.hasApi(), false);
assert.equal(await A.filmTitle(' Raw '), 'Raw');
console.log('word-ai ok');
