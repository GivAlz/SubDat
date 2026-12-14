/**
 * Word lookup against kaikki.org (parsed Wiktionary), one JSONL file per word:
 *   https://kaikki.org/<edition>/<section>/meaning/<c1>/<c1c2>/<word>.jsonl
 * Lemma + inflection note come from the English edition's form_of senses;
 * definitions from the source language's own edition; translations from the
 * target language's edition (its glosses of a foreign word ARE translations)
 * and from the source edition's translation table.
 */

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

// (lemma, pos, formNote) triples a word's entries point at, in Wiktionary order.
function lemmasOf(entries) {
  const out = [];
  for (const entry of entries) {
    for (const sense of entry.senses || []) {
      const target = (sense.form_of || sense.alt_of)?.[0]?.word;
      const lemma = target && target !== entry.word ? target : entry.word;
      const formNote = lemma === entry.word ? '' : lastGloss(sense);
      if (!out.some((l) => l.lemma === lemma && l.pos === entry.pos)) {
        out.push({ lemma, pos: entry.pos || '', formNote });
      }
    }
  }
  return out;
}

const samePos = (entries, pos) => {
  const hit = pos ? entries.filter((e) => e.pos === pos) : [];
  return hit.length ? hit : entries;
};

const lemmaSenses = (entries) =>
  entries.flatMap((e) => (e.senses || []).filter((s) => !s.form_of && s.glosses?.length));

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

  const memo = new Map();
  const get = (edition, l, w) => {
    const k = `${edition}|${l}|${w}`;
    if (!memo.has(k)) memo.set(k, fetchEntries(fetchImpl, edition, l, w));
    return memo.get(k);
  };

  // Step 1: which lemma(s) is the clicked word a form of?
  let found = '';
  let pairs = [];
  for (const edition of lang === 'en' ? ['en'] : ['en', lang]) {
    for (const w of candidates) {
      const entries = await get(edition, lang, w);
      if (entries.length) { found = w; pairs = lemmasOf(entries); break; }
    }
    if (found) break;
  }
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
    const [src, tgt] = await Promise.all([
      safe(get(lang, lang, lemma)),
      target === lang ? [] : safe(get(target, lang, lemma))
    ]);
    return [lemma, { src, tgt }];
  })));

  let usedFallback = false;
  const entries = [];
  for (const { lemma, pos, formNote } of pairs) {
    const { src, tgt } = data.get(lemma);
    const srcPos = samePos(src, pos);
    const definitions = dedupe(lemmaSenses(srcPos).map((s) => ({ text: lastGloss(s) })), MAX_DEFINITIONS);
    let translations = target === lang ? [] : dedupe([
      ...targetEditionTranslations(samePos(tgt, pos), target),
      ...translationsFrom(srcPos, target)
    ], MAX_TRANSLATIONS);
    // English glosses stand in for missing target data (pointless when the source is English).
    if (!translations.length && target !== lang && target !== 'en' && lang !== 'en') {
      const en = samePos(await safe(get('en', lang, lemma)), pos);
      translations = dedupe(targetEditionTranslations(en, 'en'), MAX_TRANSLATIONS);
      if (translations.length) usedFallback = true;
    }
    if (translations.length || definitions.length || formNote) {
      entries.push({ lemma, pos, formNote, translations, definitions });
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
