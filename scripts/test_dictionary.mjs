// Offline check for extension/background/dictionary.js against trimmed real kaikki.org
// responses (tests/fixtures/kaikki/): lemma + inflection note, translations from the
// target edition / source translation table / English fallback, word cleanup.
// Run: node scripts/test_dictionary.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lookupWord, kaikkiUrl, wordCandidates, headGrammar } from '../extension/background/dictionary.js';
import { detectLookupLanguage } from '../extension/background/lang-detect.js';

const dir = new URL('../tests/fixtures/kaikki/', import.meta.url);
const FIXTURES = {
  'dictionary/Italian/meaning/p/pa/parlavo.jsonl': 'en_it_parlavo.jsonl',
  'dictionary/Italian/meaning/p/pa/parlo.jsonl': 'en_it_parlo.jsonl',
  'dictionary/Italian/meaning/p/pa/parlare.jsonl': 'en_it_parlare.jsonl',
  'itwiktionary/Italiano/meaning/p/pa/parlare.jsonl': 'it_it_parlare.jsonl',
  'dewiktionary/Italienisch/meaning/p/pa/parlare.jsonl': 'de_it_parlare.jsonl',
  'dictionary/English/meaning/s/sp/speak.jsonl': 'en_en_speak.jsonl',
  'dictionary/Italian/meaning/a/ac/acqua.jsonl': 'en_it_acqua.jsonl',
  'itwiktionary/Italiano/meaning/a/ac/acqua.jsonl': 'it_it_acqua.jsonl',
  'dewiktionary/Italienisch/meaning/a/ac/acqua.jsonl': 'de_it_acqua.jsonl',
  'dictionary/Italian/meaning/d/da/dargli.jsonl': 'en_it_dargli.jsonl',
  'dictionary/Italian/meaning/d/di/dimmelo.jsonl': 'en_it_dimmelo.jsonl'
};
const requested = [];
const fakeFetch = async (url) => {
  const path = decodeURIComponent(url.replace('https://kaikki.org/', ''));
  requested.push(path);
  if (FIXTURES[path]) return new Response(readFileSync(new URL(FIXTURES[path], dir)), { status: 200 });
  // kaikki answers some missing words with an HTML page and a 200
  if (path.includes('htmlmiss')) return new Response('<!DOCTYPE html><html></html>', { status: 200 });
  return new Response('not found', { status: 404 });
};
const look = (word, sourceLang, targetLang) => lookupWord({ word, sourceLang, targetLang, fetchImpl: fakeFetch });
const texts = (list) => list.map((t) => t.text);

// URL sharding: by code point, each part percent-encoded
assert.equal(kaikkiUrl('de', 'it', 'parlare'), 'https://kaikki.org/dewiktionary/Italienisch/meaning/p/pa/parlare.jsonl');
assert.equal(kaikkiUrl('en', 'it', 'è'), 'https://kaikki.org/dictionary/Italian/meaning/%C3%A8/%C3%A8/%C3%A8.jsonl');
assert.equal(kaikkiUrl('en', 'el', 'μιλάω'), `https://kaikki.org/dictionary/Greek/meaning/${encodeURIComponent('μ')}/${encodeURIComponent('μι')}/${encodeURIComponent('μιλάω')}.jsonl`);
assert.equal(kaikkiUrl('ar', 'it', 'parlare'), null, 'no Arabic edition');

// Headword grammar, from real kaikki headword lines
{
  const g = (pos, expansion, lang_code = 'de') => headGrammar({ pos, lang_code, head_templates: [{ expansion }] });
  assert.deepEqual(g('noun', "Haus n (strong, genitive Hauses, plural Häuser, diminutive Häuschen n or Häuslein n or (rare) Häuselin n)"),
    { gender: ['n'], forms: [['gen', 'Hauses'], ['pl', 'Häuser']] });
  assert.deepEqual(g('verb', 'anrufen (class 7 strong, third-person singular present ruft an, past tense rief an, past participle angerufen, auxiliary haben)'),
    { gender: [], forms: [['pres3', 'ruft an'], ['past', 'rief an'], ['pp', 'angerufen'], ['aux', 'haben']] });
  assert.deepEqual(g('adj', 'schön (strong nominative masculine singular schöner, comparative schöner, superlative am schönsten)'),
    { gender: [], forms: [['comp', 'schöner'], ['sup', 'am schönsten']] });
  assert.deepEqual(g('noun', 'Leute pl (plural only, diminutive Leutchen n or Leutlein n)'), { gender: ['pl'], forms: [] });
  assert.deepEqual(g('verb', "fàre (first-person singular present fàccio, first-person singular past historic féci, past participle fàtto, auxiliary avére)", 'it'),
    { gender: [], forms: [['pres1', 'faccio'], ['pp', 'fatto'], ['aux', 'avere']] }, 'Italian stress marks dropped');
  assert.deepEqual(g('adj', 'beau (masculine singular before vowel bel, feminine belle, masculine plural beaux, feminine plural belles)', 'fr'),
    { gender: [], forms: [['fem', 'belle']] });
  assert.deepEqual(g('adj', 'grande m or f (masculine and feminine plural grandes, superlative grandísimo or mayor)', 'es'),
    { gender: [], forms: [['sup', 'grandísimo']] }, 'no gender on adjectives');
  assert.deepEqual(g('noun', 'grande m or f by sense (plural grandes)', 'es'), { gender: ['m', 'f'], forms: [['pl', 'grandes']] });
  assert.deepEqual(g('noun', 'σπίτι • (spíti) n (plural σπίτια)', 'el'), { gender: ['n'], forms: [['pl', 'σπίτια']] });
  assert.deepEqual(g('verb', 'mówić impf (perfective powiedzieć, frequentative mawiać)', 'pl'), { gender: ['impf'], forms: [['perf', 'powiedzieć']] });
  assert.deepEqual(g('noun', 'dom m inan (diminutive domek)', 'pl'), { gender: ['m'], forms: [] });
  assert.equal(g('verb', 'aller', 'fr'), null);
  assert.equal(headGrammar({ pos: 'noun' }), null);
}

// Word cleanup
assert.deepEqual(wordCandidates('«Parlo,»', 'it'), ['Parlo', 'parlo']);
assert.deepEqual(wordCandidates('dell’anno', 'it'), ["dell'anno", 'anno']);
assert.deepEqual(wordCandidates("po'", 'it'), ["po'"]);
assert.deepEqual(wordCandidates("don't", 'en'), ["don't"]);

// Inflected Italian verb -> lemma parlare + formNote; it->de translations from the de edition
{
  const r = await look('parlavo', 'it', 'de');
  assert.equal(r.word, 'parlavo');
  assert.equal(r.fallbackNote, '');
  assert.equal(r.entries.length, 1);
  const [e] = r.entries;
  assert.deepEqual([e.lemma, e.pos], ['parlare', 'verb']);
  assert.equal(e.formNote, 'first-person singular imperfect indicative of parlare');
  assert.deepEqual(texts(e.translations).slice(0, 2), ['reden', 'sprechen']);
  assert.equal(e.translations[0].sense, 'reden, sprechen');
  assert.ok(!texts(e.translations).includes('Gerede'), 'noun sense kept out of the verb');
  assert.ok(e.translations.length <= 8);
  assert.deepEqual(texts(e.definitions), ['pronunciare parole esprimendo i propri pensieri']);
}

// Target 'en': the English edition's glosses of the lemma are the translations
{
  const r = await look('parlavo', 'it', 'en');
  assert.deepEqual(texts(r.entries[0].translations), ['to talk, to speak', 'to cant']);
  assert.equal(r.fallbackNote, '');
}

// No target data (no Arabic edition, no ar rows) -> English glosses + note
{
  const r = await look('parlavo', 'it', 'ar');
  assert.deepEqual(texts(r.entries[0].translations), ['to talk, to speak', 'to cant']);
  assert.equal(r.fallbackNote, 'Translations shown in English (no ar data)');
}

// English source: its translation table filtered to the target
{
  const r = await look('speak', 'en', 'it');
  const [e] = r.entries;
  assert.deepEqual([e.lemma, e.formNote], ['speak', '']);
  assert.deepEqual(texts(e.translations), ['parlare', 'conversare', 'comunicare']);
  assert.equal(e.translations[1].sense, 'to have a conversation');
  assert.equal(e.definitions[0].text, "To communicate with one's voice, to say words out loud.");
  assert.equal(r.fallbackNote, '');
}

// Elision: l'acqua -> acqua
{
  const r = await look("L’acqua", 'it', 'de');
  assert.equal(r.entries[0].lemma, 'acqua');
  assert.deepEqual(texts(r.entries[0].translations), ['Wasser']);
  assert.ok(r.entries[0].definitions[0].text.startsWith('sostanza'));
}

// Capitalised sentence-initial word -> lowercase retry
{
  const r = await look('Parlo', 'it', 'de');
  assert.equal(r.entries[0].lemma, 'parlare');
  assert.equal(r.entries[0].formNote, 'first-person singular present indicative of parlare');
}

// Clitic compounds (no form_of, only "compound of ..." + links) -> the verb, gloss as the form note
{
  const r = await look('dargli', 'it', 'de');
  assert.deepEqual([r.entries[0].lemma, r.entries[0].formNote], ['dare', 'compound of the infinitive dare with gli']);
  assert.deepEqual(r.entries[0].translations, [], 'the compound gloss is no translation');
  assert.equal((await look('Dimmelo', 'it', 'de')).entries[0].lemma, 'dire', "the verb link, not di'");
}

// Not found (404 and HTML-with-200) -> entries []
{
  assert.deepEqual((await look('xqzzy', 'it', 'de')).entries, []);
  assert.deepEqual((await look('htmlmiss', 'it', 'de')).entries, []);
}

// Cached: a repeat lookup makes no request
{
  const before = requested.length;
  await look('parlavo', 'it', 'de');
  assert.equal(requested.length, before);
}

// Network failure throws (caller shows "lookup failed")
await assert.rejects(lookupWord({
  word: 'nuovo', sourceLang: 'it', targetLang: 'de',
  fetchImpl: async () => { throw new TypeError('Failed to fetch'); }
}));

// Empty-lookup language suggestion (stopword detector first, optional CLD fallback for short snippets)
{
  let fallbackCalls = 0;
  const stub = (res) => async () => { fallbackCalls++; return res; };
  assert.equal(
    await detectLookupLanguage('Das schafft endlich schnelle Abhilfe für das Problem.', 'es', stub({ isReliable: true, languages: [{ language: 'fr', percentage: 100 }] })),
    'de',
    'German sentence detected without calling fallback'
  );
  assert.equal(fallbackCalls, 0);
  assert.equal(
    await detectLookupLanguage('Abhilfe schaffen', 'es', stub({ isReliable: false, languages: [{ language: 'de-DE', percentage: 100 }] })),
    'de',
    'short snippet uses fallback and normalizes BCP-47'
  );
  assert.equal(fallbackCalls, 1);
  assert.equal(
    await detectLookupLanguage('Das schafft endlich schnelle Abhilfe für das Problem.', 'de', stub({ isReliable: true, languages: [{ language: 'de', percentage: 100 }] })),
    '',
    'never suggests the language just searched'
  );
  assert.equal(
    await detectLookupLanguage('Abhilfe', 'es', stub({ isReliable: true, languages: [{ language: 'sv', percentage: 90 }, { language: 'und', percentage: 10 }] })),
    '',
    'ignores unsupported and undetermined languages'
  );
  assert.equal(
    await detectLookupLanguage('Abhilfe', 'es', stub({ isReliable: false, languages: [{ language: 'de', percentage: 30 }] })),
    '',
    'ignores low-confidence unreliable fallback'
  );
  assert.equal(
    await detectLookupLanguage('Abhilfe', 'es', async () => { throw new Error('boom'); }),
    '',
    'swallows fallback errors'
  );
  assert.equal(await detectLookupLanguage('   ', 'es', stub({ isReliable: true, languages: [{ language: 'de', percentage: 100 }] })), '');
}

console.log('DICTIONARY-OK');
