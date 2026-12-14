// Words page (opened from the popup's Words bar): saved words by language and by title. A title is a
// single video, or one of a collection (a series, a playlist): guessed from episode markers in its
// title (word-store.js guessCollection) until the user sets it. Titles saved since the last visit wait
// in "New additions" to have their image and collection checked. Also AI notes and export.
// Reads storage directly; writes go through the service worker (WORDS_UPDATE), the only writer.
import { listWords, listFilms, filmIdOf, filmImage, genericPageImages, guessCollection, filterWords, toAnkiTsv, toMarkdown } from '../background/word-store.js';

const wordAi = globalThis.__subdatWordAi;
const update = async (op, ...args) => (await chrome.runtime.sendMessage({ type: 'WORDS_UPDATE', op, args }))?.result;
const $ = (id) => document.getElementById(id);

// Element builder: text children are text nodes (titles and lines come from web pages).
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  el.append(...kids.flat(Infinity).filter((x) => x != null && x !== false));
  return el;
}

const view = { lang: '', kind: '', list: '', open: '', ep: '', q: '' };
let data = { words: [], films: {}, generic: new Set() }; // generic: page images shared by titles
let settings = {};
let scope = { words: [], label: '', film: '', title: '' }; // what the export bar acts on
const picks = new Map(); // review strip: film id -> chosen candidate

const hue = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
const langName = (l) => wordAi?.langName(l) || l;
const isExported = (w) => Boolean(w.exported?.anki || w.exported?.md);
const needsNotes = (w) => w.ai?.status !== 'ready' || w.contexts.some((c) => c.sentence && !c.lineTranslation);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
function fmtTime(s) {
  if (!Number.isFinite(s)) return '';
  const n = Math.floor(s);
  const mm = Math.floor(n / 60) % 60;
  const ss = String(n % 60).padStart(2, '0');
  return n >= 3600 ? `${Math.floor(n / 3600)}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}
const matches = (w, q) => !q || [w.lemma, ...(w.forms || []), ...(w.translations || []), ...w.contexts.map((c) => c.filmTitle)]
  .join('\n').toLowerCase().includes(q);

// ------------------------------------------------------------------ data: titles and items

// One per film id, from the words' contexts: its latest title, words, language, record and collection.
function buildTitles(words, films) {
  const by = new Map();
  for (const w of words) {
    for (const c of w.contexts) {
      const id = filmIdOf(c);
      let t = by.get(id);
      if (!t) by.set(id, (t = { id, filmKey: c.filmKey || '', title: c.filmTitle || c.filmKey || 'Unknown title', words: new Set(), last: '', lang: w.lang, rec: films[id] }));
      t.words.add(w);
      if ((c.savedAt || '') >= t.last) {
        t.last = c.savedAt || '';
        t.title = c.filmTitle || t.title;
      }
    }
  }
  for (const t of by.values()) {
    t.collection = typeof t.rec?.collection === 'string' ? t.rec.collection : guessCollection(t.title);
    t.image = filmImage(t.rec, data.generic);
  }
  return [...by.values()];
}

// Library items: a single video, or a collection of titles; most recently saved first.
function buildItems(titles) {
  const items = [];
  const colls = new Map();
  for (const t of titles) {
    if (!t.collection) {
      items.push({ id: `v:${t.id}`, kind: 'video', name: t.title, titles: [t] });
      continue;
    }
    let c = colls.get(t.collection);
    if (!c) {
      colls.set(t.collection, (c = { id: `c:${t.collection}`, kind: 'collection', name: t.collection, titles: [] }));
      items.push(c);
    }
    c.titles.push(t);
  }
  for (const it of items) {
    it.titles.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
    it.words = [...new Set(it.titles.flatMap((t) => [...t.words]))];
    it.last = it.titles.reduce((m, t) => (t.last > m ? t.last : m), '');
    it.image = it.titles.find((t) => t.image)?.image || '';
    it.lang = it.titles[0].lang;
  }
  return items.sort((a, b) => b.last.localeCompare(a.last));
}

// "Dark S1E3" in collection "Dark" -> "S1E3".
const episodeLabel = (t) => (t.collection && t.title.startsWith(t.collection)
  ? t.title.slice(t.collection.length).replace(/^[\s\-–—|:·,]+/, '') || t.title
  : t.title);

// ------------------------------------------------------------------ pieces

function poster(name, image, fs = '') {
  const el = h('div', { class: 'poster', style: `--h:${hue(name)};${fs ? `--fs:${fs}` : ''}` });
  if (image) {
    const img = h('img', { src: image, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('error', () => img.remove()); // expired or blocked: the gradient shows
    el.append(img);
  }
  el.append(h('span', { class: 'ttl' }, name));
  return el;
}

const exportedShare = (ws) => (ws.length ? (100 * ws.filter(isExported).length) / ws.length : 0);

function tile(it) {
  const fresh = it.words.filter((w) => !isExported(w)).length;
  const toReview = it.titles.some((t) => t.rec && !t.rec.reviewed);
  return h('button', { class: 'tile', type: 'button', onclick: () => go({ open: it.id, ep: '' }) },
    h('div', { class: it.kind === 'collection' ? 'stack' : '', style: `--h:${hue(it.name)}` }, poster(it.name, it.image)),
    h('div', { class: 'cap' },
      h('b', {}, it.name),
      h('span', { class: 'muted' }, h('span', { class: 'lang' }, (it.lang || '?').toUpperCase()), ' ',
        it.kind === 'collection' ? `${plural(it.titles.length, 'video')} · ` : '', plural(it.words.length, 'word'),
        fresh ? ` · ${fresh} not exported` : '', toReview ? h('span', { class: 'new' }, ' · new') : null),
      h('div', { class: 'prog' }, h('i', { style: `width:${exportedShare(it.words)}%` }))));
}

function wordsTable(words, inScope = null) {
  if (!words.length) return h('p', { class: 'pad muted' }, view.q ? 'No word matches the search.' : 'No words here.');
  const latest = (w) => w.contexts.at(-1)?.savedAt || w.savedAt || '';
  const rows = words.slice().sort((a, b) => latest(b).localeCompare(latest(a))).map((w) => {
    const ctx = inScope ? w.contexts.filter(inScope) : w.contexts;
    const c = ctx.at(-1) || w.contexts.at(-1) || {};
    return h('tr', {},
      h('td', { class: 'lem' }, w.lemma, h('div', { class: 'small muted' }, [w.pos, w.formNote].filter(Boolean).join(' · '))),
      h('td', {}, (w.translations || []).slice(0, 4).join('; ') || h('span', { class: 'muted' }, '—'),
        w.ai?.status === 'ready' && w.ai.explanation ? h('div', { class: 'small muted' }, '✦ ', w.ai.explanation) : null),
      h('td', { class: 'ctx' }, h('q', {}, c.sentence || ''),
        c.lineTranslation ? h('div', { class: 'small muted' }, c.lineTranslation) : null,
        h('div', { class: 'small muted' }, c.filmTitle || '', w.contexts.length > 1 ? ` · seen ${w.contexts.length}×` : '')),
      h('td', { class: 'tm' }, fmtTime(c.time)),
      h('td', { class: 'st' }, isExported(w) ? 'exported' : h('span', { class: 'new' }, 'new')),
      h('td', {}, h('button', {
        class: 'icon-btn', type: 'button', title: 'Delete', 'aria-label': `Delete ${w.lemma}`,
        onclick: () => update('deleteWord', w.id)
      }, '✕')));
  });
  return h('table', { class: 'words' },
    h('thead', {}, h('tr', {}, ['Word', 'Meaning', 'Context', 'Time', '', ''].map((x) => h('th', {}, x)))),
    h('tbody', {}, rows));
}

// ------------------------------------------------------------------ review strip

function reviewCard(t) {
  const rec = t.rec;
  const choices = [...(rec.frames || []).map((src) => ({ src, lbl: 'frame' })),
    ...(rec.pageImage && !data.generic.has(rec.pageImage) ? [{ src: rec.pageImage, lbl: 'page image' }] : []), { src: '', lbl: 'generated' }];
  let pick = Math.min(picks.get(t.id) ?? 0, choices.length - 1);
  const guess = guessCollection(t.title);
  const buttons = choices.map((ch, i) => h('button', {
    class: `choice${i === pick ? ' on' : ''}`, type: 'button', 'aria-pressed': String(i === pick), 'aria-label': `Use ${ch.lbl} ${i + 1}`,
    onclick: () => {
      pick = i;
      picks.set(t.id, i);
      buttons.forEach((b, j) => {
        b.classList.toggle('on', j === i);
        b.setAttribute('aria-pressed', String(j === i));
      });
    }
  }, poster(guess || t.title, ch.src, '10px'), h('span', { class: 'lbl' }, ch.lbl)));
  const titleIn = h('input', { value: t.title, disabled: !t.filmKey, 'aria-label': 'Title' });
  const collIn = h('input', { value: t.collection, list: 'collections', placeholder: '— single video —', 'aria-label': 'Collection' });
  const frames = rec.frames?.length || 0;
  const accept = async () => {
    const title = titleIn.value.trim();
    if (t.filmKey && title && title !== t.title) await update('setFilmTitle', t.filmKey, title);
    const coll = collIn.value.trim();
    const patch = { reviewed: true, image: choices[pick].src };
    if (coll !== guessCollection(title || t.title)) patch.collection = coll; // else it follows the title
    await update('updateFilm', t.id, patch);
    picks.delete(t.id);
  };
  const el = h('div', { class: 'rcard' },
    h('div', {}, h('div', { class: 'choices' }, buttons),
      h('div', { class: 'small muted', style: 'margin-top:6px' }, frames
        ? `${plural(frames, 'frame')} picked at random while you watched`
        : 'No usable video frame (protected or embedded player): the page image or a generated one.')),
    h('div', { class: 'fields' },
      h('label', {}, 'Title'), titleIn,
      h('label', {}, 'Collection'), collIn,
      h('div', { class: 'small muted' }, langName(t.lang), ' · ', guess ? 'collection guessed from the title' : 'no episode marker: a single video')),
    h('button', { class: 'btn primary', type: 'button', onclick: accept }, 'Looks good'));
  return { el, accept };
}

function reviewStrip(titles) {
  const pending = titles.filter((t) => t.rec && !t.rec.reviewed).sort((a, b) => b.last.localeCompare(a.last));
  if (!pending.length) return null;
  const cards = pending.map(reviewCard);
  return h('section', { class: 'review', 'aria-labelledby': 'review-h' },
    h('div', { class: 'review-head' },
      h('h2', { id: 'review-h' }, `New additions (${pending.length})`),
      h('span', { class: 'muted small' }, 'Sorted automatically while you watched: fix what is off, or just ignore this.'),
      h('span', { class: 'sp' }),
      h('button', {
        class: 'btn', type: 'button',
        onclick: async () => {
          for (const c of cards) await c.accept();
        }
      }, 'Accept all')),
    cards.map((c) => c.el));
}

// ------------------------------------------------------------------ views

const KINDS = { '': 'All titles', collection: 'Collections', video: 'Videos' };
const LISTS = { all: 'All words', new: 'Not exported', noai: 'No AI notes' };

function renderLibrary(content, items, titles) {
  const shown = items.filter((i) => !view.kind || i.kind === view.kind);
  $('view-title').textContent = KINDS[view.kind];
  const strip = view.kind ? null : reviewStrip(titles);
  if (strip) content.append(strip);
  for (const [kind, label] of [['collection', 'Collections'], ['video', 'Videos']]) {
    const part = shown.filter((i) => i.kind === kind);
    if (part.length) content.append(h('h2', { class: 'section' }, label), h('div', { class: 'grid' }, part.map(tile)));
  }
  if (!shown.length && data.words.length) content.append(h('p', { class: 'pad muted' }, view.q ? 'Nothing matches the search.' : 'Nothing here yet.'));
  const words = [...new Set(shown.flatMap((i) => i.words))];
  return { words, label: `${plural(words.length, 'word')} in ${plural(shown.length, 'title')}`, film: '', title: '' };
}

function renderList(content, words) {
  const list = words.filter((w) => view.list === 'all' || (view.list === 'new' ? !isExported(w) : needsNotes(w)));
  $('view-title').textContent = LISTS[view.list];
  content.append(wordsTable(list));
  return { words: list, label: plural(list.length, 'word'), film: '', title: '' };
}

// A field that saves on change (Enter or leaving it).
function field(label, value, onchange, extra = {}) {
  const input = h('input', { value, 'aria-label': label, ...extra });
  input.addEventListener('change', () => onchange(input.value.trim()));
  return h('div', { class: 'fields' }, h('label', {}, label), input);
}

function renderItem(content, it) {
  const ep = it.kind === 'collection' ? it.titles.find((t) => t.id === view.ep) : null;
  const ts = ep ? [ep] : it.titles;
  const ids = new Set(ts.map((t) => t.id));
  const inScope = (c) => ids.has(filmIdOf(c));
  const words = it.words.filter((w) => w.contexts.some(inScope));
  $('view-title').textContent = it.kind === 'collection' ? 'Collection' : 'Video';

  const moveTo = async (targets, name) => {
    for (const t of targets) await update('updateFilm', t.id, { collection: name });
    if (name) go({ open: `c:${name}`, ep: targets.length === 1 && it.kind === 'collection' ? targets[0].id : '' });
    else go(targets.length === 1 ? { open: `v:${targets[0].id}`, ep: '' } : { open: '', ep: '' });
  };
  const rename = (t) => async (title) => {
    if (title && title !== t.title) await update('setFilmTitle', t.filmKey, title);
  };
  const one = ep || (it.kind === 'video' ? it.titles[0] : null);
  const edit = h('div', { class: 'edit' });
  if (one) {
    edit.append(field('Title', one.title, rename(one), { disabled: !one.filmKey }),
      field('Collection', one.collection, (name) => moveTo([one], name), { list: 'collections', placeholder: '— single video —' }));
  } else {
    edit.append(field('Collection name', it.name, (name) => moveTo(it.titles, name), { list: 'collections', placeholder: 'empty: split into single videos' }));
  }

  content.append(h('div', { class: 'title-hd', style: `--h:${hue(it.name)}` },
    poster(it.name, ep ? ep.image : it.image),
    h('div', {},
      h('div', { class: 'crumb' }, h('button', { type: 'button', onclick: () => go({ open: '', ep: '' }) }, 'Library'), ' / ', langName(it.lang)),
      h('h2', {}, ep ? `${it.name} · ${episodeLabel(ep)}` : it.name),
      h('div', { class: 'muted' }, it.kind === 'collection' ? `${plural(it.titles.length, 'video')} · ` : '',
        plural(words.length, 'word'), ` · ${words.filter((w) => !isExported(w)).length} not exported`),
      edit)));

  if (it.kind === 'collection') {
    content.append(h('div', { class: 'eprail', role: 'group', 'aria-label': 'Videos in this collection' },
      h('button', { class: 'ep', type: 'button', 'aria-pressed': String(!ep), onclick: () => go({ ep: '' }) },
        h('div', { class: 'all' }, 'All'), h('div', { class: 'l' }, plural(it.words.length, 'word'))),
      it.titles.map((t) => h('button', { class: 'ep', type: 'button', 'aria-pressed': String(ep === t), onclick: () => go({ ep: t.id }) },
        poster(episodeLabel(t), t.image), h('div', { class: 'l' }, h('b', {}, episodeLabel(t)), ` · ${t.words.size}`)))));
  }
  content.append(wordsTable(words, inScope));
  return {
    words, label: `${plural(words.length, 'word')} from ${ep ? `${it.name} · ${episodeLabel(ep)}` : it.name}`,
    film: inScope, title: ep || it.kind === 'video' ? '' : it.name // a single video's heading: its (possibly AI-cleaned) title
  };
}

function renderSide(langs, inLang, items) {
  const nav = (label, current, onclick, n, icon = '') => h('button', {
    class: 'nav', type: 'button', 'aria-current': String(current), onclick
  }, h('span', { class: 'ic' }, icon), label, h('span', { class: 'n' }, n));
  const count = (l) => data.words.filter((w) => w.lang === l).length;
  const ai = aiOn();
  $('side').replaceChildren(...[
    h('div', { class: 'brand' }, 'Sub', h('span', {}, 'Dat'), ' · Words'),
    h('h2', { class: 'grp' }, 'Languages'),
    nav('All languages', !view.lang, () => go({ lang: '', open: '' }), data.words.length, '◎'),
    langs.map((l) => nav(langName(l), view.lang === l, () => go({ lang: l, open: '' }), count(l), h('span', { class: 'lang' }, l.toUpperCase()))),
    h('h2', { class: 'grp' }, 'Library'),
    Object.entries(KINDS).map(([k, label]) => nav(label, !view.list && !view.open && view.kind === k,
      () => go({ kind: k, list: '', open: '' }), items.filter((i) => !k || i.kind === k).length, { '': '▦', collection: '❐', video: '▶' }[k])),
    h('h2', { class: 'grp' }, 'Words'),
    Object.entries(LISTS).filter(([k]) => k !== 'noai' || ai).map(([k, label]) => nav(label, view.list === k && !view.open,
      () => go({ list: k, open: '' }),
      inLang.filter((w) => k === 'all' || (k === 'new' ? !isExported(w) : needsNotes(w))).length, { all: '≡', new: '●', noai: '✦' }[k]))
  ].flat());
}

// While the user types in a field of the page, a storage change waits (re-rendering would drop the edit).
let renderLater = false;
function render() {
  if (document.activeElement?.closest('#content input')) {
    renderLater = true;
    return;
  }
  renderLater = false;
  const langs = [...new Set(data.words.map((w) => w.lang).filter(Boolean))].sort();
  if (view.lang && !langs.includes(view.lang)) view.lang = '';
  const inLang = data.words.filter((w) => (!view.lang || w.lang === view.lang) && matches(w, view.q));
  const titles = buildTitles(inLang, data.films);
  const items = buildItems(titles);
  const colls = [...new Set(buildTitles(data.words, data.films).map((t) => t.collection).filter(Boolean))].sort();
  $('collections').replaceChildren(...colls.map((c) => h('option', { value: c })));
  renderSide(langs, inLang, items);
  $('view-sub').textContent = view.lang ? langName(view.lang) : 'All languages';
  const content = $('content');
  content.replaceChildren();
  const it = view.open && items.find((i) => i.id === view.open);
  if (view.open && !it) view.open = '';
  scope = it ? renderItem(content, it) : view.list ? renderList(content, inLang) : renderLibrary(content, items, titles);
  $('empty').hidden = data.words.length > 0;
  renderExportBar();
}
$('content').addEventListener('focusout', (e) => {
  // Not when focus moves to a button of the page: its click (e.g. "Looks good") must still find it.
  if (renderLater && !e.relatedTarget?.closest?.('#content button')) setTimeout(render);
});

function go(patch) {
  Object.assign(view, patch);
  render();
  window.scrollTo({ top: 0 });
}

async function load() {
  [data.words, data.films] = await Promise.all([listWords(), listFilms()]);
  data.generic = genericPageImages(data.films);
  render();
}

// ------------------------------------------------------------------ AI notes and export

// AI on, and the model can run here: checked once per engine, false until the check answers.
let aiUsable = false;
let aiCheck = null;
function aiOn() {
  if (settings.wordAiEnabled === false || !wordAi?.hasApi()) return false;
  aiCheck ??= wordAi.usable('en', 'en').then((ok) => {
    aiUsable = ok;
    if (ok) render();
    return ok;
  });
  return aiUsable;
}

function renderExportBar() {
  $('scope').replaceChildren('Export ', h('b', {}, scope.label));
  const on = aiOn();
  $('ai-tools').hidden = !on;
  $('export-ai-field').hidden = !on;
  const missing = scope.words.filter(needsNotes).length;
  $('ai-btn').textContent = `Add AI notes (${missing})`;
  $('ai-btn').disabled = !missing || Boolean(aiRun);
}

// Notes for the given words, one at a time, each written as soon as it is ready (Stop or closing keeps
// what is done; a re-run continues): explain on the most recent context (also its line translation and,
// for words the dictionary didn't know, the lemma), a short translation for every other context, and
// each film's title cleaned once per filmKey.
let aiRun = null;
async function addAiNotes(ids) {
  const ctrl = (aiRun = new AbortController());
  const { signal } = ctrl;
  const progress = $('ai-progress');
  $('ai-stop').hidden = false;
  renderExportBar();
  const todo = (await listWords()).filter((w) => ids.has(w.id) && needsNotes(w));
  const titled = new Set();
  let done = 0;
  let failedInRow = 0;
  let failure = ''; // the last note that failed, and why (e.g. the engine's HTTP error)
  const show = (note = '') => {
    progress.textContent = `${done}/${todo.length}${note || failure ? ` · ${note || failure}` : ''}`;
  };
  for (const w of todo) {
    if (signal.aborted) break;
    show();
    for (const c of w.contexts) {
      if (!c.filmKey || !c.filmTitle || titled.has(c.filmKey)) continue;
      titled.add(c.filmKey);
      const t = await wordAi.filmTitle(c.filmTitle);
      if (t && t !== c.filmTitle) await update('setFilmTitle', c.filmKey, t);
    }
    let id = w.id;
    const recent = w.contexts.at(-1) || {};
    let explained = '';
    if (w.ai?.status !== 'ready') {
      const t0 = performance.now();
      const ai = await wordAi.explain(
        { word: recent.word || w.lemma, lemma: w.lemmaSource === 'none' ? '' : w.lemma, sentence: recent.sentence, lang: w.lang, target: w.target, dict: w, signal },
        show
      );
      wordAi.log('note', w.lemma, Math.round(performance.now() - t0), 'ms', ai?.status ?? 'model unavailable');
      if (signal.aborted) break;
      if (!ai) {
        progress.textContent = 'The AI engine is not available here (popup → Settings → Word lookup).';
        break;
      }
      failedInRow = ai.status === 'ready' ? 0 : failedInRow + 1;
      if (ai.status !== 'ready') failure = `${w.lemma} failed: ${ai.error || 'no usable answer'}`;
      if (ai.status === 'ready') {
        id = (await update('applyAiNotes', w.id, ai, recent.sentence)) || w.id;
        explained = recent.sentence;
      }
    }
    for (const c of w.contexts) {
      if (signal.aborted || !c.sentence || c.lineTranslation || c.sentence === explained) continue;
      const text = await wordAi.translateLine({ sentence: c.sentence, lang: w.lang, target: w.target, signal });
      if (text) await update('setContextTranslation', id, c.sentence, text);
    }
    if (signal.aborted) break;
    done += 1;
    show();
    if (failedInRow >= 3) {
      progress.textContent = `AI failed ${failedInRow} times in a row, stopped at ${done}/${todo.length}. ${failure}`;
      break;
    }
  }
  if (signal.aborted) progress.textContent = `Stopped at ${done}/${todo.length}.`;
  aiRun = null;
  $('ai-stop').hidden = true;
  renderExportBar();
}

async function exportAs(format) {
  const hint = $('export-hint');
  const { film, title } = scope;
  let rows = filterWords(scope.words, { onlyNew: $('only-new').checked, format });
  if (!rows.length) {
    hint.textContent = 'Nothing to export.';
    return;
  }
  if (aiOn() && $('export-ai').checked && rows.some(needsNotes)) {
    const ids = new Set(rows.map((r) => r.id));
    await addAiNotes(ids);
    rows = (await listWords()).filter((w) => ids.has(w.id)); // with the new notes (merged entries drop out)
  }
  const isAnki = format === 'anki';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(
    new Blob([isAnki ? toAnkiTsv(rows) : toMarkdown(rows, { film, title })], { type: 'text/plain;charset=utf-8' })
  );
  a.download = `subdat-words-${new Date().toISOString().slice(0, 10)}.${isAnki ? 'tsv' : 'md'}`;
  a.click();
  URL.revokeObjectURL(a.href);
  await update('markExported', rows.map((r) => r.id), format);
  hint.textContent = `Exported ${plural(rows.length, 'word')}.`;
}

// ------------------------------------------------------------------ start

$('search').addEventListener('input', (e) => {
  view.q = e.target.value.trim().toLowerCase();
  render();
});
$('ai-btn').addEventListener('click', () => addAiNotes(new Set(scope.words.filter(needsNotes).map((w) => w.id))));
$('ai-stop').addEventListener('click', () => aiRun?.abort());
$('export-md').addEventListener('click', () => exportAs('md'));
$('export-anki').addEventListener('click', () => exportAs('anki'));
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.settings) {
    settings = changes.settings.newValue || {};
    aiCheck = null; // re-checked for the engine now set
    aiUsable = false;
  }
  if (changes.savedWords || changes.savedFilms || changes.settings) load();
});

await wordAi?.ready(); // engine settings, before the first AI-dependent render
settings = (await chrome.runtime.sendMessage({ type: 'GET_STATE' }).catch(() => null))?.settings || {};
await load();
