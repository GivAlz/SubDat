// Offline check for multi-word units (extension/background/multiword.js through dictionary.js
// lookupInContext) against trimmed real kaikki.org English-edition files
// (tests/fixtures/kaikki/multiword.json, path -> entries; anything else is a 404).
// Expected: the card's headword without AI (rules only); ambiguous: the AI would be asked to choose.
// Run: node scripts/test_multiword.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lookupInContext } from '../extension/background/dictionary.js';
import { tokenize } from '../extension/background/multiword.js';

const FILES = JSON.parse(readFileSync(new URL('../tests/fixtures/kaikki/multiword.json', import.meta.url), 'utf8'));
const fakeFetch = async (url) => {
  const entries = FILES[decodeURIComponent(url.replace('https://kaikki.org/', ''))];
  return entries
    ? new Response(entries.map((e) => JSON.stringify(e)).join('\n'), { status: 200 })
    : new Response('not found', { status: 404 });
};

// [lang, line, clicked, headword on the card, unit kind ('' = the word's own lemma), ambiguous]
const CASES = [
  ['en', 'She finally gave up smoking.', 'gave', 'give up', 'phrasal'],
  ['en', "I'm looking forward to seeing you.", 'looking', 'look forward to', 'phrasal'],
  ['en', 'He gave me a book for my birthday.', 'gave', 'give', ''],
  ['en', 'She finally gave up smoking.', 'up', 'give up', 'phrasal'],
  ['en', 'I ran into an old friend yesterday.', 'ran', 'run into', 'phrasal'],
  ['de', 'Ich rufe dich morgen an.', 'rufe', 'anrufen', 'separable'],
  ['de', 'Ich rufe dich morgen an.', 'an', 'anrufen', 'separable'],
  ['de', 'Hör endlich auf damit!', 'Hör', 'aufhören', 'separable'],
  ['de', 'Er ruft laut um Hilfe.', 'ruft', 'rufen', ''],
  ['de', 'Wann fangen wir eigentlich mit dem neuen Projekt, über das wir gestern so lange geredet haben, an?', 'fangen', 'anfangen', 'separable'],
  ['de', 'Er kommt morgen nach der Arbeit mit seiner Schwester und ihren zwei Kindern bei uns vorbei.', 'kommt', 'vorbeikommen', 'separable'],
  ['de', 'Wann fangen wir eigentlich mit dem neuen Projekt', 'fangen', 'fangen', ''],
  ['it', 'Me ne vado, ciao.', 'vado', 'andarsene', 'pronominal'],
  ['it', 'Ti parlavo proprio di questo.', 'parlavo', 'parlare', ''], // ti (2nd person) doesn't agree with parlavo (1st)
  ['it', 'Devi dargli una mano.', 'dargli', 'dare', ''], // clitic compound, dictionary.js
  ['it', 'Dimmelo subito.', 'Dimmelo', 'dire', ''],
  ['es', 'No me di cuenta.', 'di', 'darse cuenta', 'pronominal'],
  ['fr', "Je m'en vais.", 'vais', "s'en aller", 'pronominal'],
  ['nl', 'Ik bel je morgen op.', 'bel', 'opbellen', 'separable'],
  // No rule is sure: the plain lemma until the AI (or "Also: …") picks the unit.
  ['en', 'She finally gave it up.', 'gave', 'give', '', true],
  ['de', 'Er kommt mit uns ins Kino.', 'kommt', 'kommen', '', true]
];

assert.deepEqual(tokenize("Je m’en vais, ciao!", 'fr').map((t) => [t.w, t.clause]), [['Je', 0], ["m'", 0], ['en', 0], ['vais', 0], ['ciao', 1]]);
assert.deepEqual(tokenize("I'm up.", 'en').map((t) => t.w), ["I'm", 'up']);

for (const [lang, sentence, word, headword, kind, ambiguous = false] of CASES) {
  const r = await lookupInContext({ word, sentence, sourceLang: lang, targetLang: 'en', fetchImpl: fakeFetch });
  const at = `${lang} "${sentence}" ${word}`;
  assert.equal(r.entries[0]?.lemma, headword, at);
  assert.equal(r.word, word, `${at}: the clicked word stays`);
  assert.equal(r.unit?.kind || '', kind, at);
  assert.equal(Boolean(r.ambiguous), ambiguous, `${at}: ambiguous`);
  if (r.unit) {
    assert.equal(r.unit.headword, headword, at);
    assert.ok(r.alternatives.length && !r.alternatives.some((a) => a.headword === headword), `${at}: alternatives`);
  }
}

// Choosing an alternative (AI or "Also: …"): that headword's entries, the rule's pick among the alternatives.
const line = 'Ich rufe dich morgen an.';
const plain = await lookupInContext({ word: 'rufe', sentence: line, sourceLang: 'de', targetLang: 'en', choose: 'rufen', from: 'user', fetchImpl: fakeFetch });
assert.equal(plain.entries[0].lemma, 'rufen');
assert.deepEqual(plain.unit, { headword: 'rufen', kind: '', gloss: plain.unit.gloss, from: 'user' });
assert.deepEqual(plain.alternatives.map((a) => [a.headword, a.kind]), [['anrufen', 'separable']]);
assert.ok(plain.alternatives[0].gloss.includes('call'), plain.alternatives[0].gloss);
const back = await lookupInContext({ word: 'gave', sentence: 'She finally gave it up.', sourceLang: 'en', targetLang: 'en', choose: 'give up', from: 'ai', fetchImpl: fakeFetch });
assert.deepEqual([back.entries[0].lemma, back.unit.kind, back.unit.from], ['give up', 'phrasal', 'ai']);

// No line: the plain lookup.
const r = await lookupInContext({ word: 'rufe', sourceLang: 'de', targetLang: 'en', fetchImpl: fakeFetch });
assert.deepEqual([r.entries[0].lemma, r.unit], ['rufen', undefined]);

console.log('MULTIWORD-OK');
