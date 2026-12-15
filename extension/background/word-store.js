// Saved words (double-click a subtitle word -> Save). Writes happen only in the service worker
// (popup and content scripts send WORD_SAVE / WORD_AI_NOTES / WORDS_UPDATE), serialized by `locked`;
// anyone may read savedWords directly.
import { grammarOf } from './dictionary.js';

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
//     forms: [clicked forms], contexts: [{ word, sentence, lineTranslation, time, filmKey, filmTitle, savedAt,
//       frameKey?, frame? }], savedAt, exported }
// frameKey: a storage key of its own holding up to 3 JPEG data URLs, the video around the line (kept out of
// this list so it stays small to read and write); frame: the one the user picked, -1 none, absent not picked.
// lemmaSource: 'none' when the dictionary had no entry (lemma = clicked word), 'ai' once AI notes found it.
// grammar: dictionary.js headGrammar ({ gender, forms }); null when the dictionary has none, absent when never
// looked up (saved before it was kept, or no dictionary entry): fillGrammar looks those up at export.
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
  if (!old.grammar && e.grammar !== undefined) old.grammar = e.grammar;
}

// p: the flat WORD_SAVE payload ({ word, lemma, ..., sentence, time, filmKey, filmTitle, lineTranslation, ai }).
// Saving a lemma again appends the encounter as a context.
export function saveWord(p) {
  return locked(async () => {
    const list = await load();
    const now = new Date().toISOString();
    const { word, sentence, time, filmKey, filmTitle, lineTranslation, frames, ...rest } = p;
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
    // The frames go to the context this save landed on (addContext's match), unless it has some already.
    const shots = (Array.isArray(frames) ? frames : []).filter((x) => typeof x === 'string' && x.startsWith('data:image/jpeg')).slice(0, 3);
    const c = e.contexts[0];
    const landed = (old || e).contexts.find((x) => x.sentence === c.sentence && x.filmKey === c.filmKey);
    if (shots.length && landed && !landed.frameKey) {
      landed.frameKey = `wf_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      await chrome.storage.local.set({ [landed.frameKey]: shots });
    }
    await store(list);
    return (old || list.at(-1)).id;
  });
}

export const listWords = load;

// Grammar for the entries in ids that never had it looked up (Words page, before an export). lookup: tests.
export async function fillGrammar(ids, lookup = grammarOf) {
  const set = new Set(ids);
  const todo = (await load()).filter((e) => set.has(e.id) && e.grammar === undefined && e.lemmaSource !== 'none');
  if (!todo.length) return 0;
  // Fetched outside the lock; a failed lookup stays absent, to try again next export.
  const found = new Map(await Promise.all(todo.map(async (e) =>
    [e.id, await lookup({ lang: e.lang, lemma: e.lemma, pos: e.pos }).catch(() => undefined)])));
  return locked(async () => {
    const list = await load();
    let n = 0;
    for (const e of list) {
      if (e.grammar !== undefined || found.get(e.id) === undefined) continue;
      e.grammar = found.get(e.id);
      n++;
    }
    await store(list);
    return n;
  });
}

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

// One record per title (Words page), keyed by filmIdOf(context):
//   { addedAt, reviewed, frames: [jpeg data URLs], pageImage: url, image?: chosen ('' = generated),
//     collection?: user-set name ('' = a single video; absent = guessCollection(title)) }
// Absent for titles saved before records existed: those count as reviewed.
const FILMS_KEY = 'savedFilms';
export const filmIdOf = (c) => c.filmKey || c.filmTitle || '';
export const listFilms = async () => (await chrome.storage.local.get(FILMS_KEY))[FILMS_KEY] || {};

// "Dark S1E3" / "Dark S1:E3" / "Dark 1x03" / "Dark - Episode 3" / "Montalbano, Puntata 2" -> the show name;
// '' when the title carries no episode marker (a single video).
const EPISODE = /[\s\-–—|:·,(]*\b(?:S\d{1,2}\s*[:.]?\s*E\d{1,3}|\d{1,2}x\d{1,3}|(?:Season|Stagione|Staffel|Temporada|Saison|Episode|Ep\.?|Episodio|Puntata|Folge|Cap[ií]tulo|[ÉE]pisode)\s*\d{1,3})\b.*$/i;
export function guessCollection(title) {
  const t = String(title || '').trim();
  const m = EPISODE.exec(t);
  return m ? t.slice(0, m.index).replace(/[\s\-–—|:·,(]+$/, '').trim() : '';
}

// A page image on two different titles is the site's logo, or a tag the page did not update when it
// switched video: never offered, never a fallback (an image the user already picked stays).
export function genericPageImages(films) {
  const seen = new Set();
  const dup = new Set();
  for (const f of Object.values(films)) if (f.pageImage) (seen.has(f.pageImage) ? dup : seen).add(f.pageImage);
  return dup;
}
// The image a title shows: the chosen one, else its first frame, else its page image; '' = generated.
export const filmImage = (f, generic = new Set()) =>
  (f ? f.image ?? f.frames?.[0] ?? (f.pageImage && !generic.has(f.pageImage) ? f.pageImage : '') : '');

// A save's frame candidates (overlay.js, random picks while watching) and the page's preview image.
// Until the title is reviewed, candidates from earlier visits are kept: the union, cut to `cap` at random.
export function noteFilm(id, { frames = [], pageImage = '', cap = 3 } = {}) {
  return locked(async () => {
    if (!id) return;
    const films = await listFilms();
    const f = (films[id] ??= { addedAt: new Date().toISOString(), reviewed: false, frames: [], pageImage: '' });
    if (pageImage) f.pageImage = pageImage;
    if (!f.reviewed) {
      const all = [...new Set([...f.frames, ...frames.filter((x) => typeof x === 'string' && x.startsWith('data:image/'))])];
      while (all.length > cap) all.splice(Math.floor(Math.random() * all.length), 1);
      f.frames = all;
    }
    await chrome.storage.local.set({ [FILMS_KEY]: films });
  });
}

// The Words page's edits: image, collection, reviewed (the other candidates are dropped once reviewed).
export function updateFilm(id, patch = {}) {
  return locked(async () => {
    if (!id) return;
    const films = await listFilms();
    const f = (films[id] ??= { addedAt: new Date().toISOString(), reviewed: true, frames: [], pageImage: '' });
    for (const k of ['image', 'collection']) if (typeof patch[k] === 'string') f[k] = patch[k].trim();
    if (patch.collection === null) delete f.collection; // back to the guess
    if (patch.reviewed) {
      f.reviewed = true;
      f.image ??= f.frames[0] ?? f.pageImage ?? '';
      f.frames = [];
    }
    await chrome.storage.local.set({ [FILMS_KEY]: films });
  });
}

export function deleteWord(id) {
  return locked(async () => {
    const list = await load();
    const keys = (list.find((e) => e.id === id)?.contexts || []).map((c) => c.frameKey).filter(Boolean);
    if (keys.length) await chrome.storage.local.remove(keys);
    await store(list.filter((e) => e.id !== id));
  });
}

// The Words page's pick among a context's frames: an index, or -1 for none.
export function pickWordFrame(frameKey, index) {
  return locked(async () => {
    if (!frameKey || !Number.isInteger(index) || index < -1) return;
    if (index >= 0) {
      const stored = (await chrome.storage.local.get(frameKey))[frameKey];
      if (!Array.isArray(stored) || index >= stored.length) return;
    }
    const list = await load();
    for (const e of list) for (const c of e.contexts) if (c.frameKey === frameKey) c.frame = index;
    await store(list);
  });
}

// Appends a user-uploaded image (data URL) to a word context's frames, creating frameKey if absent, and selects it.
// contextRef: integer index into e.contexts, an existing frameKey string, or omitted for the latest context.
export function addWordFrame(wordId, contextRef, dataUrl) {
  return locked(async () => {
    if (!wordId || typeof dataUrl !== 'string' || !/^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.test(dataUrl)) return null;
    const list = await load();
    const e = list.find((x) => x.id === wordId);
    if (!e || !e.contexts.length) return null;
    let c = null;
    if (typeof contextRef === 'number') {
      if (!Number.isInteger(contextRef) || contextRef < 0 || contextRef >= e.contexts.length) return null;
      c = e.contexts[contextRef];
    } else if (typeof contextRef === 'string' && contextRef) {
      c = e.contexts.find((x) => x.frameKey === contextRef) || null;
    } else if (contextRef == null) {
      c = e.contexts.at(-1);
    }
    if (!c) return null;
    if (!c.frameKey) c.frameKey = `wf_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const existing = (await chrome.storage.local.get(c.frameKey))[c.frameKey];
    const frames = Array.isArray(existing) ? [...existing] : [];
    frames.push(dataUrl);
    c.frame = frames.length - 1;
    await chrome.storage.local.set({ [c.frameKey]: frames });
    await store(list);
    return { frameKey: c.frameKey, frame: c.frame };
  });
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
export const WORDS_UPDATE_OPS = { deleteWord, markExported, fillGrammar, applyAiNotes, setContextTranslation, setFilmTitle, updateFilm, pickWordFrame, addWordFrame };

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
    const front = `${flat(headword(e))}<br>${bolded(recent)}`;
    const { head, forms } = grammarText(e);
    const back = [
      [head && `<i>${flat(head)}</i>`, flat(forms)].filter(Boolean).join(' · '),
      e.formNote ? flat(e.formNote) : '',
      flat((e.translations || []).join('; ')),
      e.definitions?.[0] ? `<i>${flat(e.definitions[0])}</i>` : '',
      flat(recent.lineTranslation),
      e.ai?.usageNote ? flat(e.ai.usageNote) : '',
      ...(e.ai?.examples || []).map((x) => flat(item(x)).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')),
      ...e.contexts.slice(0, -1).reverse().slice(0, 3).map((c) => flat(item({ text: c.sentence, translation: c.lineTranslation })))
    ].filter(Boolean).join('<br>');
    const tag = `${String(recent.filmTitle || '').trim().replace(/\s+/g, '_')} ${e.lang}-${e.target}`.trim();
    return [front, back, tag].join('\t');
  });
  return ['#separator:tab', '#html:true', '#tags column:3', ...rows].join('\n') + '\n';
}

// Export text follows the interface language (../i18n.js, loaded by every page and the service worker).
const t = (...a) => globalThis.__subdatI18n.t(...a);
// The string for key, or `fallback` when there is none (t shows a missing key as itself).
const tOr = (key, fallback) => (t(key) === key ? fallback : t(key));

const KIND_LABELS = { separable: 'separable verb', phrasal: 'phrasal verb', pronominal: 'pronominal verb' };

// Dictionary pos codes -> the English term; terms with an export_pos_* string are shown translated.
const POS_LABELS = {
  adj: 'adjective', adv: 'adverb', intj: 'interjection', prep: 'preposition', conj: 'conjunction', pron: 'pronoun',
  det: 'determiner', num: 'numeral', name: 'proper noun', abbrev: 'abbreviation', prep_phrase: 'prepositional phrase'
};
// In the film's language, like the corrected line it labels; others use the interface language.
const FIX_LABELS = { it: 'Più naturale', de: 'Natürlicher', fr: 'Plus naturel', es: 'Más natural' };
const posLabel = (term) => term && tOr(`export_pos_${term.replace(/ /g, '_')}`, term);

// German and Dutch nouns carry their article, as their dictionaries print them: "das Haus", "der/das Teil".
const ARTICLES = { de: { m: 'der', f: 'die', n: 'das', pl: 'die' }, nl: { m: 'de', f: 'de', c: 'de', n: 'het', pl: 'de' } };
export function headword(e) {
  const arts = e.pos === 'noun' && ARTICLES[e.lang];
  const g = (arts && e.grammar?.gender) || [];
  const art = [...new Set(g.includes('pl') ? [arts.pl] : g.map((x) => arts[x]).filter(Boolean))].join('/');
  return art ? `${art} ${e.lemma}` : e.lemma;
}

// What a dictionary prints after the headword: head "noun, neuter" (part of speech, gender or aspect) and
// forms "gen. Hauses, pl. Häuser".
export function grammarText(e) {
  const g = e.grammar || {};
  const gender = (g.gender || []).filter((x) => x !== 'pl').map((x) => t(`export_gender_${x}`)).join(' / ');
  const head = [posLabel(KIND_LABELS[e.kind] || POS_LABELS[e.pos] || e.pos), gender,
    g.gender?.includes('pl') && t('export_gender_pl')].filter(Boolean).join(', ');
  const forms = (g.forms || []).map(([k, v]) => (v ? `${t(`export_gram_${k}`)} ${v}` : t(`export_gram_${k}`))).join(', ');
  return { head, forms };
}
const PLACEHOLDER = /definizione mancante|aggiungila tu/i; // dictionary filler, not a meaning
const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The first whole-word match of any form (else a word starting with `stem`) in **bold**; text the model
// already bolded is kept.
export function boldWord(text, forms, stem = '') {
  const t = one(text);
  if (t.includes('**')) return t;
  const pats = forms.map(one).filter(Boolean).map(reEsc);
  if (stem.length >= 4) pats.push(`${reEsc(stem)}\\p{L}*`); // percepiti <- percepi(re|te)
  for (const p of pats) {
    const m = new RegExp(`(^|[^\\p{L}])(${p})(?=$|[^\\p{L}])`, 'iu').exec(t);
    if (m) {
      const i = m.index + m[1].length;
      return `${t.slice(0, i)}**${m[2]}**${t.slice(i + m[2].length)}`;
    }
  }
  return t;
}

// One card per word (its most recent context in `film`, or in any film), under one title.
// film: a title, or a test on a context (the Words page: a video's or a collection's ids, which survive
// renames); title: the heading, else the film's. frames: { [frameKey]: data URLs } to put the picked
// frame under the line (Words page "Include pictures"), inline: one self-contained file.
export function toMarkdown(entries, { film = '', title: heading = '', frames = null } = {}) {
  const cards = [];
  const films = new Set();
  const inFilm = (c) => !film || (typeof film === 'function' ? film(c) : filmOf(c) === film);
  for (const e of entries) {
    const ctx = e.contexts.filter(inFilm);
    if (!ctx.length) continue;
    ctx.forEach((c) => films.add(filmOf(c)));
    cards.push([e, ctx]);
  }
  const title = heading || (typeof film === 'string' && film) || (films.size === 1 ? [...films][0] : t('export_saved_words'));
  return [`# ${title}`, '', cards.map(([e, ctx]) => wordCard(e, ctx, films.size > 1, frames)).join('\n---\n\n')].join('\n');
}

function wordCard(e, ctx, showFilm, frames) {
  const a = e.ai || {};
  const c = ctx.at(-1);
  const forms = (e.forms || []).filter((x) => lc(x) !== lc(e.lemma));
  const allForms = [c.word, ...(e.forms || []), e.lemma];
  let stem = lc(e.lemma);
  while (stem && !lc(c.word).startsWith(stem)) stem = stem.slice(0, -1);
  const bold = (s) => boldWord(s, allForms, stem);
  const fn = one(e.formNote);
  const form = lc(fn).endsWith(` of ${lc(e.lemma)}`) ? fn.slice(0, -(e.lemma.length + 4)) : fn;
  const from = forms.length ? `*${t('export_from')}* ${forms.map((f) => `**${one(f)}**`).join(', ')}${form ? ` *(${form})*` : ''}` : form ? `*${form}*` : '';
  const { head, forms: gram } = grammarText(e);
  const out = [`## ${headword(e)}`];
  const sub = [head && `*${head}*`, gram, from].filter(Boolean).join(' · ');
  if (sub) out.push(sub);
  out.push('');

  if (c.sentence) out.push(`> "${boldWord(c.sentence, [c.word])}"`, '');
  const pic = c.frame >= 0 && frames?.[c.frameKey]?.[c.frame];
  if (pic) out.push(`![](${pic})`, '');
  const fix = one(a.lineVariations?.[0]);
  const stamp = [
    typeof c.time === 'number' ? `\`${hms(c.time)}\`` : '',
    showFilm ? filmOf(c) : '',
    t('export_saved_on', String(c.savedAt || e.savedAt || '').slice(0, 10))
  ].filter(Boolean).join(' · ');
  out.push(...[c.lineTranslation && `*${one(c.lineTranslation)}*`, fix && `*${FIX_LABELS[e.lang] || t('export_more_natural')}:* ${fix}`, stamp].filter(Boolean), '');

  const section = (heading, lines) => {
    if (lines.length) out.push(`### ${heading}`, ...lines, '');
  };
  const defs = (e.definitions || []).map(one).filter((d) => d && !PLACEHOLDER.test(d));
  const meaning = one(a.meaning) || (e.translations || []).map(one).filter((t) => t && !PLACEHOLDER.test(t)).join(', ');
  const freq = a.frequency ? tOr(`export_freq_${a.frequency.replace(/ /g, '_')}`, a.frequency) : '';
  section(t('export_meaning_here'), [
    meaning && `**${meaning}**${freq ? ` (${t('export_usage', freq)})` : ''}`,
    one(a.explanation) || defs[0], // no AI notes: the dictionary's definition
    one(a.usageNote)
  ].filter(Boolean));
  section(t('export_other_meanings'), [
    ...(a.otherMeanings || []).map((m) => `- **${one(m.translation)}**${m.note ? `, ${one(m.note).replace(/\.$/, '')}` : ''}.${m.example ? ` *${one(m.example)}*` : ''}`),
    ...(a.commonExamples || []).map((x) => `- ${bold(typeof x === 'string' ? x : x.text)}${x?.translation ? ` → *${one(x.translation)}*` : ''}`) // older notes
  ]);
  section(t('export_examples'), (a.examples || []).map((x) => `- ${bold(typeof x === 'string' ? x : x.text)}${x?.translation ? ` → *${one(x.translation)}*` : ''}`));
  const pitfalls = (a.pitfalls || []).map(one).filter(Boolean);
  section(t('export_watch_out'), pitfalls.length === 1 ? pitfalls : pitfalls.map((p) => `- ${p}`));
  const related = (a.related || []).map((r) => (typeof r === 'string' ? `*${one(r)}*` : `*${one(r.text)}*${r.gloss ? ` (${one(r.gloss)})` : ''}`));
  section(t('export_related'), related.length ? [related.join(' · ')] : []);
  section(t('export_also_seen'), ctx.slice(0, -1).filter((o) => o.sentence).reverse().map((o) => [
    `- "${boldWord(o.sentence, [o.word])}"`,
    o.lineTranslation && `→ *${one(o.lineTranslation)}*`,
    typeof o.time === 'number' && `\`${hms(o.time)}\``,
    showFilm && `· ${filmOf(o)}`
  ].filter(Boolean).join(' ')));
  return out.join('\n');
}
