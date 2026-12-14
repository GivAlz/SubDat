// Saved words (double-click a subtitle word -> Save). Used by the service worker and the popup.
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

async function load() {
  return (await chrome.storage.local.get(KEY))[KEY] || [];
}
const store = (list) => chrome.storage.local.set({ [KEY]: list });
const union = (a = [], b = []) => [...new Set([...(a || []), ...(b || [])])];

// Dedupe on lemma+lang+target: keep the original entry (sentence/time/film), merge translations and definitions.
export async function saveWord(entry) {
  const list = await load();
  const k = (e) => `${String(e.lemma || e.word).toLowerCase()}|${e.lang}|${e.target}`;
  const old = list.find((e) => k(e) === k(entry));
  if (old) {
    old.translations = union(old.translations, entry.translations);
    old.definitions = union(old.definitions, entry.definitions);
    old.ai = old.ai || entry.ai || null;
    await store(list);
    return old.id;
  }
  const id = `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  list.push({
    lemma: entry.word, pos: '', formNote: '', translations: [], definitions: [], sentence: '',
    filmTitle: '', filmKey: '', time: null, ai: null,
    ...entry,
    id,
    savedAt: new Date().toISOString(),
    exported: { anki: null, md: null }
  });
  await store(list);
  return id;
}

export const listWords = load;

export async function deleteWord(id) {
  await store((await load()).filter((e) => e.id !== id));
}

export async function markExported(ids, format) {
  const set = new Set(ids);
  const now = new Date().toISOString();
  const list = await load();
  for (const e of list) if (set.has(e.id)) e.exported = { ...e.exported, [format]: now };
  await store(list);
}

// format: 'anki' | 'md'. onlyNew: skip entries already exported in that format. film: filmTitle or '' for all.
export function filterWords(list, { film = '', onlyNew = false, format = 'anki' } = {}) {
  return list.filter((e) => (!film || e.filmTitle === film) && (!onlyNew || !e.exported?.[format]));
}

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const flat = (s) => esc(s).replace(/[\t\r\n]+/g, ' ');
// AI items are strings (older entries) or { text, translation | gloss } objects.
const item = (x) => (typeof x === 'string' ? x : [x?.text, x?.translation ?? x?.gloss].filter(Boolean).join(' — '));
const list = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(item).filter(Boolean).join('; ');

export function toAnkiTsv(entries) {
  const rows = entries.map((e) => {
    let sent = flat(e.sentence);
    const w = flat(e.word);
    const i = w ? sent.toLowerCase().indexOf(w.toLowerCase()) : -1;
    if (i >= 0) sent = `${sent.slice(0, i)}<b>${sent.slice(i, i + w.length)}</b>${sent.slice(i + w.length)}`;
    const front = `${flat(e.lemma || e.word)}<br>${sent}`;
    const back = [
      e.formNote ? flat(e.formNote) : '',
      flat((e.translations || []).join('; ')),
      e.definitions?.[0] ? `<i>${flat(e.definitions[0])}</i>` : '',
      e.ai?.lineTranslation ? flat(e.ai.lineTranslation) : '',
      e.ai?.usageNote ? flat(e.ai.usageNote) : '',
      ...(e.ai?.examples || []).map((x) => flat(item(x)))
    ].filter(Boolean).join('<br>');
    const tag = `${String(e.filmTitle || '').trim().replace(/\s+/g, '_')} ${e.lang}-${e.target}`.trim();
    return [front, back, tag].join('\t');
  });
  return ['#separator:tab', '#html:true', '#tags column:3', ...rows].join('\n') + '\n';
}

const hms = (s) => {
  const n = Math.max(0, Math.floor(s));
  return [n / 3600, (n / 60) % 60, n % 60].map((v) => String(Math.floor(v)).padStart(2, '0')).join(':');
};

export function toMarkdown(entries) {
  const films = new Map();
  for (const e of entries) {
    const f = e.filmTitle || e.filmKey || 'Unknown film';
    if (!films.has(f)) films.set(f, []);
    films.get(f).push(e);
  }
  const out = [];
  for (const [film, words] of films) {
    out.push(`# ${film}`, '');
    for (const e of words) {
      const lemma = e.lemma || e.word;
      const a = e.ai || {};
      const fields = [
        ['clicked', e.word && e.word !== lemma ? e.word : ''],
        ['form', e.formNote],
        ['pos', e.pos],
        ['languages', e.lang && e.target ? `${e.lang} → ${e.target}` : ''],
        ['translations', list(e.translations)],
        ['definition', list(e.definitions)],
        ['line translation', a.lineTranslation],
        ['better wording', list(a.lineVariations)],
        ['explanation', a.explanation],
        ['usage', a.usageNote],
        ['examples', list(a.examples)],
        ['common meaning examples', list(a.commonExamples)],
        ['related', list(a.related)],
        ['pitfalls', list(a.pitfalls)],
        ['context', e.sentence ? `"${e.sentence}"` : ''],
        ['at', typeof e.time === 'number' ? hms(e.time) : ''],
        ['saved', String(e.savedAt || '').slice(0, 10)]
      ];
      out.push(`## ${lemma}`);
      for (const [k, v] of fields) if (v) out.push(`- ${k}: ${v}`);
      out.push('');
    }
  }
  return out.join('\n');
}
