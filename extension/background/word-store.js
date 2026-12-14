// Saved words (double-click a subtitle word -> Save). Writes happen only in the service worker
// (popup and content scripts send WORD_SAVE / WORD_AI_NOTES / WORDS_UPDATE), serialized by `locked`;
// anyone may read savedWords directly.
const KEY = 'savedWords';

const SITE = 'Netflix|YouTube|Prime Video|Amazon\\.com|Disney\\+|Amazon Prime Video';
const SITE_ONLY = new RegExp(`^(${SITE})$`, 'i');

// Pure: strip site noise from a tab title; fall back when nothing is left.
export function cleanFilmTitle(tabTitle, fallbackKey = '') {
  let t = String(tabTitle || '').trim();
  t = t.replace(/^\(\d+\)\s*/, '').replace(/^Watch\s+/i, '');
  t = t.replace(new RegExp(`^(${SITE})\\s*(?:[|:\\-–—]\\s*)`, 'i'), '');
  t = t.replace(new RegExp(`\\s*[|\\-–—]\\s*(${SITE})$`, 'i'), '');
  t = t.replace(/^Watch\s+/i, '').trim();
  return !t || SITE_ONLY.test(t) ? String(fallbackKey || '') : t;
}

// One entry per lemma+lang+target, with every encounter:
//   { id, lemma, lang, target, pos, formNote, lemmaSource, translations, definitions, ai,
//     forms: [clicked forms], contexts: [{ word, sentence, lineTranslation, time, filmKey, filmTitle, savedAt }],
//     savedAt, exported }
// lemmaSource: 'none' when the dictionary had no entry (lemma = clicked word), 'ai' once AI notes found it.
// kind (optional): the lemma is a multi-word unit the clicked word belongs to (dictionary.js lookupInContext).
const lc = (s) => String(s || '').toLowerCase();
const keyOf = (e) => `${lc(e.lemma || e.word)}|${e.lang}|${e.target}`;

// Entries saved before contexts existed (one sentence/time/film each) -> forms + one context.
export function migrate(e) {
  if (Array.isArray(e.contexts)) return e;
  const { word, sentence, time, filmKey, filmTitle, ...rest } = e;
  return {
    ...rest,
    forms: word ? [word] : [],
    contexts: [{
      word: word || '', sentence: sentence || '', lineTranslation: e.ai?.lineTranslation || '',
      time: time ?? null, filmKey: filmKey || '', filmTitle: filmTitle || '', savedAt: e.savedAt || ''
    }]
  };
}

async function load() {
  return ((await chrome.storage.local.get(KEY))[KEY] || []).map(migrate);
}
const store = (list) => chrome.storage.local.set({ [KEY]: list });
// One read-modify-write at a time; a failed one doesn't block the next.
let chain = Promise.resolve();
const locked = (fn) => (chain = chain.then(() => fn(), () => fn()));
const union = (a = [], b = []) => [...new Set([...(a || []), ...(b || [])])];
const unionCi = (a = [], b = []) => {
  const out = [...(a || [])];
  for (const f of b || []) if (f && !out.some((x) => lc(x) === lc(f))) out.push(f);
  return out;
};

// Same sentence in the same film: one context (its empty line translation gets filled).
function addContext(e, c) {
  const same = e.contexts.find((x) => x.sentence === c.sentence && x.filmKey === c.filmKey);
  if (!same) e.contexts.push(c);
  else if (!same.lineTranslation) same.lineTranslation = c.lineTranslation || '';
}

function mergeInto(old, e) {
  old.forms = unionCi(old.forms, e.forms);
  for (const c of e.contexts) addContext(old, c);
  old.translations = union(old.translations, e.translations);
  old.definitions = union(old.definitions, e.definitions);
  old.ai = old.ai || e.ai || null;
  if (e.kind) old.kind = old.kind || e.kind;
}

// p: the flat WORD_SAVE payload ({ word, lemma, ..., sentence, time, filmKey, filmTitle, lineTranslation, ai }).
// Saving a lemma again appends the encounter as a context.
export function saveWord(p) {
  return locked(async () => {
    const list = await load();
    const now = new Date().toISOString();
    const { word, sentence, time, filmKey, filmTitle, lineTranslation, ...rest } = p;
    const e = {
      pos: '', formNote: '', translations: [], definitions: [], ai: null,
      ...rest,
      lemma: rest.lemma || word,
      forms: word ? [word] : [],
      contexts: [{
        word: word || '', sentence: sentence || '', lineTranslation: lineTranslation || '',
        time: time ?? null, filmKey: filmKey || '', filmTitle: filmTitle || '', savedAt: now
      }]
    };
    const old = list.find((x) => keyOf(x) === keyOf(e));
    if (old) mergeInto(old, e);
    else list.push({ ...e, id: `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, savedAt: now, exported: { anki: null, md: null } });
    await store(list);
    return (old || list.at(-1)).id;
  });
}

export const listWords = load;

// AI notes for an entry (popup "Add AI notes", background notes while watching): fills ai unless ready
// notes exist, the line translation of the context they were generated from, and, when the dictionary
// had no entry, the lemma the model found (re-keyed; merged into an entry with that lemma if there is
// one). Returns the entry's id afterwards (null when gone).
export function applyAiNotes(id, ai, sentence = '') {
  return locked(async () => {
    const list = await load();
    let e = list.find((x) => x.id === id);
    if (!e || ai?.status !== 'ready') return e?.id ?? null;
    const { lemma, pos, ...notes } = ai;
    if (e.ai?.status !== 'ready') e.ai = notes;
    for (const c of e.contexts) if (c.sentence === sentence && !c.lineTranslation) c.lineTranslation = notes.lineTranslation || '';
    if (e.lemmaSource === 'none' && lemma) {
      e.lemmaSource = 'ai';
      if (lc(lemma) !== lc(e.lemma)) {
        e.lemma = lemma;
        e.pos = e.pos || pos || '';
        const other = list.find((x) => x !== e && keyOf(x) === keyOf(e));
        if (other) {
          mergeInto(other, e);
          list.splice(list.indexOf(e), 1);
          e = other;
        }
      }
    }
    await store(list);
    return e.id;
  });
}

// A context's line translation (popup "Add AI notes"), only where it is still empty.
export function setContextTranslation(id, sentence, text) {
  return locked(async () => {
    const list = await load();
    const e = list.find((x) => x.id === id);
    if (!e || !text) return;
    for (const c of e.contexts) if (c.sentence === sentence && !c.lineTranslation) c.lineTranslation = text;
    await store(list);
  });
}

// The AI-cleaned film title, on every context of that film.
export function setFilmTitle(filmKey, title) {
  return locked(async () => {
    if (!filmKey || !title) return;
    const list = await load();
    for (const e of list) for (const c of e.contexts) if (c.filmKey === filmKey) c.filmTitle = title;
    await store(list);
  });
}

const filmOf = (c) => c.filmTitle || c.filmKey || 'Unknown film';
export const filmsOf = (e) => [...new Set(e.contexts.map(filmOf))];

export function deleteWord(id) {
  return locked(async () => store((await load()).filter((e) => e.id !== id)));
}

export function markExported(ids, format) {
  return locked(async () => {
    const set = new Set(ids);
    const now = new Date().toISOString();
    const list = await load();
    for (const e of list) if (set.has(e.id)) e.exported = { ...e.exported, [format]: now };
    await store(list);
  });
}

// Service worker WORDS_UPDATE { op, args }: the writes the popup asks for.
export const WORDS_UPDATE_OPS = { deleteWord, markExported, applyAiNotes, setContextTranslation, setFilmTitle };

// format: 'anki' | 'md'. onlyNew: skip entries already exported in that format. film: a context's film or '' for all;
// lang: the word's language or '' for all.
export function filterWords(list, { film = '', lang = '', onlyNew = false, format = 'anki' } = {}) {
  return list.filter((e) => (!film || filmsOf(e).includes(film)) && (!lang || e.lang === lang) && (!onlyNew || !e.exported?.[format]));
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const flat = (s) => esc(s).replace(/[\t\r\n]+/g, ' ');
// AI items are strings (older entries) or { text, translation | gloss } objects.
const item = (x) => (typeof x === 'string' ? x : [x?.text, x?.translation ?? x?.gloss].filter(Boolean).join(' — '));
const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(item).filter(Boolean).join('; ');

const hms = (s) => {
  const n = Math.max(0, Math.floor(s));
  return [n / 3600, (n / 60) % 60, n % 60].map((v) => String(Math.floor(v)).padStart(2, '0')).join(':');
};

function bolded(c) {
  const sent = flat(c.sentence);
  const w = flat(c.word);
  const i = w ? sent.toLowerCase().indexOf(w.toLowerCase()) : -1;
  return i < 0 ? sent : `${sent.slice(0, i)}<b>${sent.slice(i, i + w.length)}</b>${sent.slice(i + w.length)}`;
}

// One row per entry: front = lemma + the most recent context; back adds up to 3 other contexts.
export function toAnkiTsv(entries) {
  const rows = entries.map((e) => {
    const recent = e.contexts.at(-1) || {};
    const front = `${flat(e.lemma)}<br>${bolded(recent)}`;
    const back = [
      e.formNote ? flat(e.formNote) : '',
      flat((e.translations || []).join('; ')),
      e.definitions?.[0] ? `<i>${flat(e.definitions[0])}</i>` : '',
      flat(recent.lineTranslation),
      e.ai?.usageNote ? flat(e.ai.usageNote) : '',
      ...(e.ai?.examples || []).map((x) => flat(item(x))),
      ...e.contexts.slice(0, -1).reverse().slice(0, 3).map((c) => flat(item({ text: c.sentence, translation: c.lineTranslation })))
    ].filter(Boolean).join('<br>');
    const tag = `${String(recent.filmTitle || '').trim().replace(/\s+/g, '_')} ${e.lang}-${e.target}`.trim();
    return [front, back, tag].join('\t');
  });
  return ['#separator:tab', '#html:true', '#tags column:3', ...rows].join('\n') + '\n';
}

const KIND_LABELS = { separable: 'separable verb', phrasal: 'phrasal verb', pronominal: 'pronominal verb' };

// Grouped by film: an entry appears under every film it has contexts in (only `film` when given).
export function toMarkdown(entries, { film = '' } = {}) {
  const films = new Map();
  for (const e of entries) {
    for (const f of filmsOf(e)) {
      if (film && f !== film) continue;
      if (!films.has(f)) films.set(f, []);
      films.get(f).push(e);
    }
  }
  const out = [];
  for (const [f, words] of films) {
    out.push(`# ${f}`, '');
    for (const e of words) {
      const a = e.ai || {};
      const fields = [
        ['clicked', (e.forms || []).filter((x) => lc(x) !== lc(e.lemma)).join(', ')],
        ['form', e.formNote],
        ['pos', e.pos],
        ['kind', KIND_LABELS[e.kind]],
        ['languages', e.lang && e.target ? `${e.lang} → ${e.target}` : ''],
        ['translations', list(e.translations)],
        ['definition', list(e.definitions)],
        ['better wording', list(a.lineVariations)],
        ['explanation', a.explanation],
        ['usage', a.usageNote],
        ['examples', list(a.examples)],
        ['common meaning examples', list(a.commonExamples)],
        ['related', list(a.related)],
        ['pitfalls', list(a.pitfalls)],
        ...e.contexts.filter((c) => filmOf(c) === f).map((c) => ['context', [
          c.sentence ? `"${c.sentence}"` : '',
          c.lineTranslation ? `— ${c.lineTranslation}` : '',
          typeof c.time === 'number' ? `(${hms(c.time)})` : ''
        ].filter(Boolean).join(' ')]),
        ['saved', String(e.savedAt || '').slice(0, 10)]
      ];
      out.push(`## ${e.lemma}`);
      for (const [k, v] of fields) if (v) out.push(`- ${k}: ${v}`);
      out.push('');
    }
  }
  return out.join('\n');
}
