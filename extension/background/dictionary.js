/**
 * Word lookup against kaikki.org (parsed Wiktionary), one JSONL file per word:
 *   https://kaikki.org/<edition>/<section>/meaning/<c1>/<c1c2>/<word>.jsonl
 * Lemma + inflection note come from the English edition's form_of senses;
 * definitions from the source language's own edition; translations from the
 * target language's edition (its glosses of a foreign word ARE translations)
 * and from the source edition's translation table. lookupInContext adds multi-word units
 * (multiword.js) the clicked word belongs to in its line.
 */
import { findUnits } from './multiword.js';

// Section name each kaikki edition uses for our 14 languages, taken from each
// edition's index page (kaikki.org/<code>wiktionary/). A missing name means the
// edition has no such section. No ar edition exists. The zh edition splits
// languages into traditional/simplified-titled sections, so it goes through
// "All languages combined"; entries are filtered by lang_code either way.
const EDITIONS = {
  en: { base: 'dictionary', names: { en: 'English', it: 'Italian', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', nl: 'Dutch', pl: 'Polish', el: 'Greek', ar: 'Arabic', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', vi: 'Vietnamese' } },
  it: { base: 'itwiktionary', names: { en: 'Inglese', it: 'Italiano', es: 'Spagnolo', fr: 'Francese', de: 'Tedesco', pt: 'Portoghese', nl: 'Olandese', pl: 'Polacco', el: 'Greco', ar: 'Arabo', zh: 'Cinese', ja: 'Giapponese', ko: 'Coreano' } },
  es: { base: 'eswiktionary', names: { en: 'Inglés', it: 'Italiano', es: 'Español', fr: 'Francés', de: 'Alemán', pt: 'Portugués', nl: 'Neerlandés', pl: 'Polaco', el: 'Griego', ar: 'Árabe', ko: 'Coreano' } },
  fr: { base: 'frwiktionary', names: { en: 'Anglais', it: 'Italien', es: 'Espagnol', fr: 'Français', de: 'Allemand', pt: 'Portugais', nl: 'Néerlandais', pl: 'Polonais', el: 'Grec', ar: 'Arabe', zh: 'Chinois', ja: 'Japonais', ko: 'Coréen', vi: 'Vietnamien' } },
  de: { base: 'dewiktionary', names: { en: 'Englisch', it: 'Italienisch', es: 'Spanisch', fr: 'Französisch', de: 'Deutsch', pt: 'Portugiesisch', nl: 'Niederländisch', pl: 'Polnisch', el: 'Neugriechisch', ar: 'Arabisch', zh: 'Chinesisch', ja: 'Japanisch', vi: 'Vietnamesisch' } },
  pt: { base: 'ptwiktionary', names: { en: 'Inglês', it: 'Italiano', es: 'Espanhol', fr: 'Francês', de: 'Alemão', pt: 'Português', pl: 'Polonês', el: 'Grego', ar: 'Árabe', zh: 'Chinês', ja: 'Japonês', ko: 'Coreano', vi: 'Vietnamita' } },
  nl: { base: 'nlwiktionary', names: { en: 'Engels', it: 'Italiaans', es: 'Spaans', fr: 'Frans', de: 'Duits', pt: 'Portugees', nl: 'Nederlands', pl: 'Pools', el: 'Grieks', ar: 'Arabisch', zh: 'Chinees', ja: 'Japans', ko: 'Koreaans', vi: 'Vietnamees' } },
  pl: { base: 'plwiktionary', names: { en: 'język angielski', it: 'język włoski', es: 'język hiszpański', fr: 'język francuski', de: 'język niemiecki', pt: 'język portugalski', nl: 'język niderlandzki', pl: 'język polski', el: 'język nowogrecki', ar: 'język arabski', zh: 'język chiński standardowy', ja: 'język japoński', ko: 'język koreański', vi: 'język wietnamski' } },
  el: { base: 'elwiktionary', names: { en: 'English', it: 'Italian', es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', nl: 'Dutch', pl: 'Polish', el: 'Greek', ar: 'Arabic', zh: 'Chinese', ja: 'Japanese', ko: 'Korean' } },
  zh: { base: 'zhwiktionary', all: true },
  ja: { base: 'jawiktionary', names: { en: '英語', it: 'イタリア語', es: 'スペイン語', fr: 'フランス語', de: 'ドイツ語', pt: 'ポルトガル語', nl: 'オランダ語', pl: 'ポーランド語', el: 'ギリシア語', ar: 'アラビア語', zh: '中国語', ja: '日本語', ko: '朝鮮語', vi: 'ベトナム語' } },
  ko: { base: 'kowiktionary', names: { en: '영어', it: '이탈리아어', es: '스페인어', fr: '프랑스어', de: '독일어', pt: '포르투갈어', nl: '네덜란드어', pl: '폴란드어', el: '그리스어', ar: '아랍어', zh: '중국어', ja: '일본어', ko: '한국어', vi: '베트남어' } },
  vi: { base: 'viwiktionary', names: { en: 'Tiếng Anh', it: 'Tiếng Ý', es: 'Tiếng Tây Ban Nha', fr: 'Tiếng Pháp', de: 'Tiếng Đức', pt: 'Tiếng Bồ Đào Nha', nl: 'Tiếng Hà Lan', pl: 'Tiếng Ba Lan', el: 'Tiếng Hy Lạp', ar: 'Tiếng Ả Rập', zh: 'Tiếng Trung Quốc', ja: 'Tiếng Nhật', ko: 'Tiếng Triều Tiên', vi: 'Tiếng Việt' } }
};

const ELIDING_LANGS = new Set(['it', 'fr']);
const MAX_LEMMAS = 2;
const MAX_TRANSLATIONS = 8;
const MAX_DEFINITIONS = 4;
const CACHE_MAX = 200;
const cache = new Map();
const fetched = new Map(); // kaikki file promises, shared by lookups (multi-word checks re-ask the same files)

export function kaikkiUrl(edition, lang, word) {
  const ed = EDITIONS[edition];
  const section = ed?.all ? 'All languages combined' : ed?.names?.[lang];
  if (!section || !word) return null;
  const chars = Array.from(word); // kaikki shards by code point, like Python slicing
  const enc = encodeURIComponent;
  return `https://kaikki.org/${ed.base}/${enc(section)}/meaning/${enc(chars[0])}/${enc(chars.slice(0, 2).join(''))}/${enc(word)}.jsonl`;
}

// Entries of `lang` for `word` in `edition`; [] when the file is missing or not
// JSONL (kaikki may answer a missing word with an HTML page). Throws on network
// failure or a server error.
async function fetchEntries(fetchImpl, edition, lang, word) {
  const url = kaikkiUrl(edition, lang, word);
  if (!url) return [];
  const res = await fetchImpl(url);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`kaikki ${res.status}`);
  const out = [];
  for (const line of (await res.text()).split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { return []; }
    if (entry?.lang_code === lang) out.push(entry);
  }
  return out;
}

const clean = (s) => String(s || '')
  .replace(/<[^>]*>|\[\[|\]\]|\{\{[^}]*\}\}|'''?/g, '')
  .replace(/\s+/g, ' ')
  .trim();

const lastGloss = (sense) => clean(sense?.glosses?.[sense.glosses.length - 1]);

const shorten = (s, n = 60) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

// Words to try, best first: as clicked, then (it/fr) the part after an elision
// apostrophe, each followed by its lowercase form when it differs.
export function wordCandidates(raw, lang) {
  const word = String(raw || '')
    .normalize('NFC')
    .replace(/[’ʼ]/g, "'")
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{N}']+$/u, '') // keep a trailing apostrophe: "po'"
    .replace(/^(.*[^'])'+$/u, (m, body) => (lang === 'it' ? m : body));
  if (!word) return [];
  const forms = [word];
  if (ELIDING_LANGS.has(lang) && /\p{L}'\p{L}/u.test(word)) {
    forms.push(word.slice(word.lastIndexOf("'") + 1));
  }
  const out = [];
  for (const f of forms) {
    for (const v of [f, f.toLowerCase()]) if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

// The word a sense is a form of. Clitic compounds have no form_of, only links: the verb is the last
// link named before "with" ("compound of di', the ... imperative form of dire, with me and lo" -> dire);
// "dímelo" has form_of "decir combined with ...", its first link is the verb.
function baseOf(sense) {
  const target = (sense.form_of || sense.alt_of)?.[0]?.word;
  const links = (sense.links || []).map((l) => l?.[0]).filter(Boolean);
  if (target) return links.length && / combined with /.test(target) ? links[0] : target;
  if (!sense.tags?.includes('compound-of')) return '';
  const head = lastGloss(sense).split(' with ')[0];
  return links.filter((w) => head.includes(w)).at(-1) || '';
}

const PERSON = { 'first-person': '1', 'second-person': '2', 'third-person': '3' };
// Grammatical persons a sense's tags name: '1s' first-person singular, ..., '3p'.
function personsOf(tags = []) {
  const nums = tags.includes('plural') ? ['p'] : tags.includes('singular') ? ['s'] : ['s', 'p'];
  return tags.filter((t) => PERSON[t]).flatMap((t) => nums.map((n) => PERSON[t] + n));
}

// (lemma, pos, formNote, persons) a word's entries point at, in Wiktionary order. persons: every
// person the word is that lemma's form for ([] unknown, e.g. an infinitive), for pronoun agreement.
function lemmasOf(entries) {
  const out = [];
  for (const entry of entries) {
    for (const sense of entry.senses || []) {
      const target = baseOf(sense);
      const lemma = target && target !== entry.word ? target : entry.word;
      const pos = entry.pos || '';
      let pair = out.find((l) => l.lemma === lemma && l.pos === pos);
      if (!pair) out.push((pair = { lemma, pos, formNote: lemma === entry.word ? '' : lastGloss(sense), persons: [] }));
      pair.persons.push(...personsOf(sense.tags));
    }
  }
  return out;
}

const samePos = (entries, pos) => {
  const hit = pos ? entries.filter((e) => e.pos === pos) : [];
  return hit.length ? hit : entries;
};

const lemmaSenses = (entries) =>
  entries.flatMap((e) => (e.senses || []).filter((s) => !s.form_of && !s.tags?.includes('compound-of') && s.glosses?.length));

function dedupe(items, max) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = item.text.toLowerCase();
    if (!item.text || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

function translationsFrom(entries, target) {
  return entries.flatMap((e) => (e.translations || [])
    .filter((t) => (t.lang_code || t.code) === target && t.word)
    .map((t) => ({ text: clean(t.word), sense: shorten(clean(t.sense)) })));
}

// A target-language edition describes a foreign word in the target language:
// its own translation table if it has one, else its glosses.
function targetEditionTranslations(entries, target) {
  return entries.flatMap((e) => {
    const table = translationsFrom([e], target);
    if (table.length) return table;
    return lemmaSenses([e]).map((s) => ({ text: lastGloss(s).replace(/\.$/, ''), sense: '' }));
  });
}

// Headword-line labels a dictionary prints, longest first; null: a label to skip, not to misread as a shorter one.
const GRAM_LABELS = [
  ['third-person singular simple present', 'pres3'], ['third-person singular present', 'pres3'],
  ['first-person singular present', 'pres1'], ['first-person singular preterite', 'pret1'],
  ['past participle', 'pp'], ['simple past', 'past'], ['past tense', 'past'], ['auxiliary', 'aux'],
  ['genitive', 'gen'], ['plural only', null], ['plural', 'pl'], ['comparative', 'comp'], ['superlative', 'sup'],
  ['feminine plural', null], ['feminine singular', null], ['feminine', 'fem'],
  ['perfective', 'perf'], ['imperfective', 'impf'],
  ['invariable', 'inv'], ['uncountable', 'unc'], ['no plural', 'nopl']
];
const GENDER = /\s((?:[mfnc]|pl|impf|pf)(?: (?:anim|inan|pers|pl))?(?: or (?:[mfnc]|pl|impf|pf)(?: (?:anim|inan|pers|pl))?)*)(?: by sense)?$/;

// Top-level comma parts of "a, b (c, d), e".
function topParts(s) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === ',' && !depth) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    cur += ch;
  }
  return [...out, cur.trim()].filter(Boolean);
}

// What a dictionary prints after a headword, from a kaikki entry's English-edition headword line:
// "Haus n (strong, genitive Hauses, plural Häuser, diminutive …)" -> { gender: ['n'], forms: [['gen', 'Hauses'],
// ['pl', 'Häuser']] }. gender: a noun's m f n c or pl (plural only), a verb's impf / pf (Polish aspect). First
// variant of each form only; diminutives, verb classes and the like are left out. null when the line has none.
const NOUNS = new Set(['noun', 'name']);
// Italian headwords mark stress inside the word (fàccio, avére): a dictionary's spelling drops it.
const unstress = (s, lang) => (lang === 'it' ? s.normalize('NFD').replace(/[\u0300\u0301](?=\p{L})/gu, '').normalize('NFC') : s);
export function headGrammar(entry) {
  const line = clean(entry?.head_templates?.[0]?.expansion).replace(/ • \([^)]*\)/, '');
  const open = line.indexOf(' (');
  const head = open < 0 ? line : line.slice(0, open);
  const g = GENDER.exec(head);
  const kinds = NOUNS.has(entry.pos) ? /\b(?:[mfnc]|pl)\b/g : entry.pos === 'verb' ? /\b(?:impf|pf)\b/g : null;
  const gender = g && kinds ? [...new Set(g[1].match(kinds) || [])] : [];
  const forms = [];
  for (const part of open < 0 ? [] : topParts(line.slice(open + 2).replace(/\)$/, ''))) {
    const text = part.replace(/^\([^)]*\)\s*/, '');
    const hit = GRAM_LABELS.find(([label]) => text === label || text.startsWith(`${label} `));
    if (!hit?.[1] || forms.some(([k]) => k === hit[1])) continue;
    const value = text.slice(hit[0].length).split(' or ')[0].replace(/\([^)]*\)/g, '').replace(/\s(?:[mfnc])$/, '').trim();
    forms.push(value ? [hit[1], unstress(value, entry.lang_code)] : [hit[1]]);
  }
  return gender.length || forms.length ? { gender, forms } : null;
}

// The grammar of a lemma's first English-edition entry with that pos that has any.
const grammarIn = (enEntries, pos) => samePos(enEntries, pos).map(headGrammar).find(Boolean) || null;

// headGrammar for a saved word (Words page export of words saved before grammar was kept).
export async function grammarOf({ lang, lemma, pos = '', fetchImpl = fetch }) {
  return grammarIn(await get(fetchImpl, 'en', String(lang || 'en').toLowerCase(), lemma), pos);
}

// A kaikki file's entries, fetched once while the service worker lives (a failed fetch is retried).
function get(fetchImpl, edition, lang, word) {
  const k = `${edition}|${lang}|${word}`;
  if (!fetched.has(k)) {
    const p = fetchEntries(fetchImpl, edition, lang, word);
    p.catch(() => fetched.delete(k));
    fetched.set(k, p);
    if (fetched.size > CACHE_MAX * 4) fetched.delete(fetched.keys().next().value);
  }
  return fetched.get(k);
}

// Which lemma(s) the first known candidate is a form of; found '' when no edition knows any.
async function findLemmas(fetchImpl, lang, candidates) {
  for (const edition of lang === 'en' ? ['en'] : ['en', lang]) {
    for (const w of candidates) {
      const entries = await get(fetchImpl, edition, lang, w);
      if (entries.length) return { found: w, pairs: lemmasOf(entries) };
    }
  }
  return { found: '', pairs: [] };
}

export async function lookupWord({ word, sourceLang, targetLang, fetchImpl = fetch }) {
  const lang = String(sourceLang || 'en').toLowerCase();
  const target = String(targetLang || 'en').toLowerCase();
  const candidates = wordCandidates(word, lang);
  const key = `${lang}|${target}|${candidates[0] || ''}`;
  if (cache.has(key)) {
    const hit = cache.get(key);
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const getIn = (edition, l, w) => get(fetchImpl, edition, l, w);

  // Step 1: which lemma(s) is the clicked word a form of?
  let { found, pairs } = await findLemmas(fetchImpl, lang, candidates);
  if (!found && candidates.length) {
    const w = candidates[candidates.length - 1];
    found = w;
    pairs = [{ lemma: w, pos: '', formNote: '' }];
  }
  const lemmas = [...new Set(pairs.map((p) => p.lemma))].slice(0, MAX_LEMMAS);
  pairs = pairs.filter((p) => lemmas.includes(p.lemma));

  // Step 2: per lemma, source-edition (definitions + translation table) and
  // target-edition (glosses = translations). One flaky edition must not sink
  // the whole card, so these swallow errors.
  const safe = (p) => p.catch(() => []);
  const data = new Map(await Promise.all(lemmas.map(async (lemma) => {
    const [src, tgt, en] = await Promise.all([
      safe(getIn(lang, lang, lemma)),
      target === lang ? [] : safe(getIn(target, lang, lemma)),
      lang === 'en' ? null : safe(getIn('en', lang, lemma)) // headword grammar, English fallback
    ]);
    return [lemma, { src, tgt, en: en || src }];
  })));

  let usedFallback = false;
  const entries = [];
  for (const { lemma, pos, formNote } of pairs) {
    const { src, tgt, en: enAll } = data.get(lemma);
    const srcPos = samePos(src, pos);
    const definitions = dedupe(lemmaSenses(srcPos).map((s) => ({ text: lastGloss(s) })), MAX_DEFINITIONS);
    let translations = target === lang ? [] : dedupe([
      ...targetEditionTranslations(samePos(tgt, pos), target),
      ...translationsFrom(srcPos, target)
    ], MAX_TRANSLATIONS);
    // English glosses stand in for missing target data (pointless when the source is English).
    if (!translations.length && target !== lang && target !== 'en' && lang !== 'en') {
      translations = dedupe(targetEditionTranslations(samePos(enAll, pos), 'en'), MAX_TRANSLATIONS);
      if (translations.length) usedFallback = true;
    }
    if (translations.length || definitions.length || formNote) {
      entries.push({ lemma, pos, formNote, grammar: grammarIn(enAll, pos), translations, definitions });
    }
  }

  const result = {
    word: candidates[0] || '',
    lang,
    target,
    entries,
    fallbackNote: usedFallback ? `Translations shown in English (no ${target} data)` : ''
  };
  cache.set(key, result);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return result;
}

// First glosses of a headword the English edition has a real entry for (not only form-of /
// compound-of senses), null when it has none: the existence check for multi-word candidates.
async function headwordGloss(fetchImpl, lang, headword) {
  const senses = lemmaSenses(await get(fetchImpl, 'en', lang, headword));
  return senses.length ? senses.slice(0, 3).map(lastGloss).join('; ') : null;
}

// lookupWord for a word in its line. When the word belongs to a multi-word unit the dictionary has
// (multiword.js: "rufe … an" -> anrufen), the result is the unit's lookup, plus
//   unit: { headword, kind, from: 'rule' | 'ai' | 'user', gloss }  (kind '': the word's own lemma)
//   alternatives: [{ headword, kind, gloss }]  the other choices
//   ambiguous: no rule was sure, so the AI may choose (word-ai.js chooseUnit)
// choose: a headword from alternatives, chosen by `from`.
export async function lookupInContext({ word, sentence = '', sourceLang, targetLang, choose = '', from = '', fetchImpl = fetch }) {
  const base = await lookupWord({ word, sourceLang, targetLang, fetchImpl });
  const { lang } = base;
  const units = await findUnits({
    lang, sentence, word: base.word,
    lemmaOf: async (w) => (await findLemmas(fetchImpl, lang, wordCandidates(w, lang))).pairs,
    exists: (h) => headwordGloss(fetchImpl, lang, h)
  });
  if (!units.length) return base;
  const plain = [...new Set(base.entries.map((e) => e.lemma))].map((headword) => ({ headword, kind: '', gloss: '' }));
  const options = [...plain, ...units.map(({ headword, kind, gloss }) => ({ headword, kind, gloss }))];
  const pick = choose || units.find((u) => u.strong)?.headword;
  const chosen = options.find((o) => o.headword === pick) || options[0];
  const [r] = await Promise.all([
    chosen.kind ? lookupWord({ word: chosen.headword, sourceLang: lang, targetLang: base.target, fetchImpl }) : base,
    ...plain.map(async (o) => { o.gloss = (await headwordGloss(fetchImpl, lang, o.headword).catch(() => null)) || ''; })
  ]);
  if (!r.entries.length) return base;
  return {
    ...r,
    word: base.word,
    unit: { headword: chosen.headword, kind: chosen.kind, gloss: chosen.gloss, from: choose ? from || 'user' : 'rule' },
    alternatives: options.filter((o) => o !== chosen),
    ambiguous: !units.some((u) => u.strong)
  };
}
