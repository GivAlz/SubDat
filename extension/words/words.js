// Words page (opened from the popup's Words bar): saved words by language and by title. A title is a
// single video, or one of a collection (a series, a playlist): guessed from episode markers in its
// title (word-store.js guessCollection) until the user sets it. Titles saved since the last visit wait
// in "New additions" to have their image and collection checked. Also AI notes and export.
// Reads storage directly; writes go through the service worker (WORDS_UPDATE), the only writer.
import { listWords, listFilms, filmIdOf, filmImage, genericPageImages, guessCollection, filterWords, toAnkiTsv, toMarkdown, headword, grammarText, boldWord } from '../background/word-store.js';

const wordAi = globalThis.__subdatWordAi;
const i18n = globalThis.__subdatI18n; // ../i18n.js: the page's text, in the interface language
const { t, tn, rich } = i18n; // some functions have a local `t` (a title): they say i18n.t
const tOr = (key, fallback) => (t(key) === key ? fallback : t(key));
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

const view = { lang: '', kind: '', list: '', open: '', ep: '', q: '', study: false, studyWordId: '' };
let data = { words: [], films: {}, generic: new Set() }; // generic: page images shared by titles
let settings = {};
let scope = { words: [], label: '', film: '', title: '' }; // what the export bar acts on
const picks = new Map(); // review strip: film id -> chosen candidate
const customPicks = new Map(); // review strip: film id -> uploaded data URL
let studyNav = { prev: null, next: null, back: null };

const FIX_LABELS = { it: 'Più naturale', de: 'Natürlicher', fr: 'Plus naturel', es: 'Más natural' };
const PLACEHOLDER_DEF = /definizione mancante|aggiungila tu/i;
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const latestSaved = (w) => w.contexts.at(-1)?.savedAt || w.savedAt || '';
const sortWords = (words) => words.slice().sort((a, b) => latestSaved(b).localeCompare(latestSaved(a)));

// Render a string with **bold** spans safely as DOM nodes.
function renderBold(text) {
  const parts = String(text ?? '').split(/(\*\*[^*]+\*\*)/g);
  return parts.filter(Boolean).map((p) => (p.startsWith('**') && p.endsWith('**') ? h('strong', {}, p.slice(2, -2)) : p));
}

// Resize and compress a user-picked image file client-side to keep chrome.storage.local small.
async function compressImageFile(file, maxDim = 640, quality = 0.82) {
  let srcW;
  let srcH;
  let draw;
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(file);
    srcW = bmp.width;
    srcH = bmp.height;
    draw = (ctx, w, h) => {
      ctx.drawImage(bmp, 0, 0, w, h);
      bmp.close();
    };
  } else {
    const url = URL.createObjectURL(file);
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    srcW = img.naturalWidth;
    srcH = img.naturalHeight;
    draw = (ctx, w, h) => {
      ctx.drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
    };
  }
  const scale = Math.min(1, maxDim / Math.max(srcW || 1, srcH || 1));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  draw(ctx, w, h);
  return canvas.toDataURL('image/jpeg', quality);
}

function pickImageFile(onDataUrl) {
  const input = h('input', { type: 'file', accept: 'image/*' });
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await compressImageFile(file);
      await onDataUrl(dataUrl);
    } catch (err) {
      console.error('[SubDat] image upload failed:', err);
    }
  });
  input.click();
}

const hue = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
const langName = (l) => i18n.langName(l);
const isExported = (w) => Boolean(w.exported?.anki || w.exported?.md);
const needsNotes = (w) => w.ai?.status !== 'ready' || w.contexts.some((c) => c.sentence && !c.lineTranslation);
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
      if (!t) by.set(id, (t = { id, filmKey: c.filmKey || '', title: c.filmTitle || c.filmKey || i18n.t('words_unknown_title'), words: new Set(), last: '', lang: w.lang, rec: films[id] }));
      t.words.add(w);
      if ((c.savedAt || '') >= t.last) {
        t.last = c.savedAt || '';
        t.title = c.filmTitle || t.title;
      }
    }
  }
  for (const t of by.values()) {
    // A web page (filmKey "page:host/path", overlay.js PAGE_WORD_LOOKUP) is grouped under its site.
    t.site = t.filmKey.startsWith('page:') ? t.filmKey.slice(5).split('/')[0].replace(/^www\./, '') : '';
    t.collection = t.site || (typeof t.rec?.collection === 'string' ? t.rec.collection : guessCollection(t.title));
    t.image = filmImage(t.rec, data.generic);
  }
  return [...by.values()];
}

// Library items: a single video, a collection of titles, or a website's pages; most recently saved first.
function buildItems(titles) {
  const items = [];
  const colls = new Map();
  for (const t of titles) {
    if (!t.collection) {
      items.push({ id: `v:${t.id}`, kind: 'video', name: t.title, titles: [t] });
      continue;
    }
    const id = `${t.site ? 's' : 'c'}:${t.collection}`;
    let c = colls.get(id);
    if (!c) {
      colls.set(id, (c = { id, kind: t.site ? 'website' : 'collection', name: t.collection, titles: [] }));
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

// "3 videos" / "3 pages"; nothing for a single video.
const countOf = (it) => it.kind !== 'video' && tn(it.kind === 'website' ? 'words_n_pages' : 'words_n_videos', it.titles.length);

const exportedShare = (ws) => (ws.length ? (100 * ws.filter(isExported).length) / ws.length : 0);

function tile(it) {
  const fresh = it.words.filter((w) => !isExported(w)).length;
  const toReview = it.titles.some((t) => t.rec && !t.rec.reviewed);
  return h('button', { class: 'tile', type: 'button', onclick: () => go({ open: it.id, ep: '' }) },
    h('div', { class: it.kind === 'video' ? '' : 'stack', style: `--h:${hue(it.name)}` }, poster(it.name, it.image)),
    h('div', { class: 'cap' },
      h('b', {}, it.name),
      h('span', { class: 'muted' }, h('span', { class: 'lang' }, (it.lang || '?').toUpperCase()), ' ',
        [countOf(it), tn('words_n_words', it.words.length),
          fresh && tn('words_n_not_exported', fresh)].filter(Boolean).join(' · '),
        toReview ? h('span', { class: 'new' }, ` · ${t('words_new')}`) : null),
      h('div', { class: 'prog' }, h('i', { style: `width:${exportedShare(it.words)}%` }))));
}

// Shared popover for switching a word context's frame, clearing it, or uploading a custom image.
let imgPopover = null;
let imgPopoverAnchor = null;
function getImgPopover() {
  if (!imgPopover) {
    imgPopover = h('div', { id: 'img-popover', class: 'img-popover', popover: 'auto' });
    imgPopover.addEventListener('toggle', (e) => {
      if (e.newState === 'closed') imgPopoverAnchor = null;
    });
    document.body.append(imgPopover);
  }
  return imgPopover;
}

function positionPopover(pop, anchor) {
  const r = anchor.getBoundingClientRect();
  const pw = pop.offsetWidth || 320;
  const ph = pop.offsetHeight || 180;
  const pad = 10;
  let left = r.left;
  if (left + pw > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - pw - pad);
  let top = r.bottom + 6;
  if (top + ph > window.innerHeight - pad) top = Math.max(pad, r.top - ph - 6);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function openWordImagePopover(anchor, w, c, frames) {
  const pop = getImgPopover();
  if (pop.matches(':popover-open') && imgPopoverAnchor === anchor) {
    pop.hidePopover();
    return;
  }
  imgPopoverAnchor = anchor;
  const ctxIdx = w.contexts.indexOf(c);
  const targetIdx = ctxIdx >= 0 ? ctxIdx : w.contexts.length - 1;
  const close = () => {
    if (pop.matches(':popover-open')) pop.hidePopover();
  };
  const grid = frames.length
    ? h('div', { class: 'pop-grid', role: 'group', 'aria-label': t('words_shots_label') },
      frames.map((src, i) => h('button', {
        class: `pop-shot${c.frame === i ? ' on' : ''}`, type: 'button',
        'aria-pressed': String(c.frame === i), 'aria-label': t('words_use_shot', i + 1),
        onclick: () => {
          close();
          update('pickWordFrame', c.frameKey, i);
        }
      }, h('img', { src, alt: '' }))))
    : null;
  const noneBtn = c.frameKey && frames.length
    ? h('button', {
      class: `btn ghost${!(c.frame >= 0) ? ' on' : ''}`, type: 'button',
      'aria-pressed': String(!(c.frame >= 0)),
      onclick: () => {
        close();
        update('pickWordFrame', c.frameKey, -1);
      }
    }, t('words_shot_none'))
    : null;
  const uploadBtn = h('button', {
    class: 'btn', type: 'button',
    onclick: () => {
      close();
      pickImageFile((dataUrl) => update('addWordFrame', w.id, targetIdx, dataUrl));
    }
  }, `+ ${t('words_upload_image')}`);

  pop.replaceChildren(
    h('div', { class: 'pop-hd' }, t('words_image_picker_label')),
    grid,
    h('div', { class: 'pop-actions' }, uploadBtn, noneBtn)
  );
  pop.showPopover();
  positionPopover(pop, anchor);
}

function wordsTable(words, inScope = null) {
  if (!words.length) return h('p', { class: 'pad muted' }, t(view.q ? 'words_no_match' : 'words_none_here'));
  const sorted = sortWords(words);
  const thumbSlots = [];
  const frameKeys = new Set();

  const rows = sorted.map((w) => {
    const ctx = inScope ? w.contexts.filter(inScope) : w.contexts;
    const c = ctx.at(-1) || w.contexts.at(-1) || {};
    if (c.frameKey) frameKeys.add(c.frameKey);
    const thumbBtn = h('button', {
      class: 'word-thumb empty', type: 'button',
      title: t('words_image_picker_label'), 'aria-label': t('words_image_picker_label')
    }, h('span', { class: 'thumb-ph' }, '+'));
    thumbSlots.push({ btn: thumbBtn, w, c });

    const meaning = (w.ai?.status === 'ready' && oneLine(w.ai.meaning))
      || (w.translations || []).slice(0, 4).join('; ');
    const openStudy = () => go({ study: true, studyWordId: w.id });

    return h('tr', { class: 'word-row' },
      h('td', { class: 'pic' }, thumbBtn),
      h('td', { class: 'lem' },
        h('button', {
          class: 'word-link', type: 'button', 'aria-label': t('words_view_word', headword(w)),
          onclick: openStudy
        }, headword(w)),
        h('div', { class: 'small muted' }, [...Object.values(grammarText(w)), w.formNote].filter(Boolean).join(' · '))),
      h('td', { class: 'mean', onclick: openStudy },
        meaning || h('span', { class: 'muted' }, '—'),
        w.ai?.status === 'ready' ? h('span', { class: 'ai-dot', title: 'AI' }, ' ✦') : null),
      h('td', { class: 'ctx', onclick: openStudy },
        h('q', {}, c.sentence || ''),
        c.lineTranslation ? h('div', { class: 'small muted' }, c.lineTranslation) : null,
        h('div', { class: 'small muted' }, c.filmTitle || '', w.contexts.length > 1 ? ` · ${t('words_seen_times', w.contexts.length)}` : '')),
      h('td', { class: 'act' }, h('button', {
        class: 'icon-btn', type: 'button', title: t('words_delete'), 'aria-label': t('words_delete_word', w.lemma),
        onclick: (e) => {
          e.stopPropagation();
          update('deleteWord', w.id);
        }
      }, '✕')));
  });

  const bindThumb = (slot, frames) => {
    const { btn, w, c } = slot;
    const src = c.frame >= 0 && frames[c.frame];
    if (src) {
      btn.classList.remove('empty');
      btn.replaceChildren(h('img', { src, alt: '', loading: 'lazy' }));
    } else {
      btn.classList.add('empty');
      btn.replaceChildren(
        h('span', { class: 'thumb-ph' }, frames.length ? `${frames.length}` : '+'),
        h('span', { class: 'thumb-hint' }, frames.length ? t('words_image_picker_label') : t('words_add_image'))
      );
    }
    btn.onclick = (e) => {
      e.stopPropagation();
      openWordImagePopover(btn, w, c, frames);
    };
  };

  if (frameKeys.size) {
    chrome.storage.local.get([...frameKeys]).then((stored) => {
      for (const slot of thumbSlots) bindThumb(slot, (slot.c.frameKey && stored[slot.c.frameKey]) || []);
    });
  } else {
    for (const slot of thumbSlots) bindThumb(slot, []);
  }

  const toolbar = h('div', { class: 'list-bar' },
    h('button', {
      class: 'btn primary', type: 'button',
      onclick: () => go({ study: true, studyWordId: sorted[0].id })
    }, `▶ ${t('words_study_mode')}`));

  return h('div', { class: 'words-wrap' },
    toolbar,
    h('table', { class: 'words' },
      h('thead', {}, h('tr', {}, [t('words_col_image'), t('words_col_word'), t('words_col_meaning'), t('words_col_context'), ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, rows)));
}

function renderStudyView(content, words, inScope = null) {
  const sorted = sortWords(words);
  if (!sorted.length) {
    view.study = false;
    view.studyWordId = '';
    content.append(h('p', { class: 'pad muted' }, t(view.q ? 'words_no_match' : 'words_none_here')));
    return;
  }
  let idx = view.studyWordId ? sorted.findIndex((w) => w.id === view.studyWordId) : 0;
  if (idx < 0) idx = 0;
  const w = sorted[idx];
  view.studyWordId = w.id;

  const ctx = inScope ? w.contexts.filter(inScope) : w.contexts;
  const c = ctx.at(-1) || w.contexts.at(-1) || {};
  const ctxIdx = w.contexts.indexOf(c);
  const targetIdx = ctxIdx >= 0 ? ctxIdx : w.contexts.length - 1;
  const a = w.ai?.status === 'ready' ? w.ai : null;

  const goPrev = idx > 0 ? () => go({ study: true, studyWordId: sorted[idx - 1].id }) : null;
  const goNext = idx < sorted.length - 1 ? () => go({ study: true, studyWordId: sorted[idx + 1].id }) : null;
  const goBack = () => go({ study: false, studyWordId: '' });
  studyNav = { prev: goPrev, next: goNext, back: goBack };

  // Top navigation bar
  const navBar = h('div', { class: 'study-bar' },
    h('button', { class: 'btn ghost', type: 'button', onclick: goBack }, `← ${t('words_back_to_list')}`),
    h('span', { class: 'sp' }),
    h('span', { class: 'study-pos muted' }, t('words_word_position', idx + 1, sorted.length)),
    h('button', { class: 'btn', type: 'button', disabled: !goPrev, onclick: goPrev || (() => {}) }, `← ${t('words_prev_word')}`),
    h('button', { class: 'btn', type: 'button', disabled: !goNext, onclick: goNext || (() => {}) }, `${t('words_next_word')} →`));

  // Grammar & forms subtitle (matching wordCard)
  const lc = (s) => String(s || '').toLowerCase();
  const forms = (w.forms || []).filter((x) => lc(x) !== lc(w.lemma));
  const allForms = [c.word, ...(w.forms || []), w.lemma];
  let stem = lc(w.lemma);
  while (stem && !lc(c.word).startsWith(stem)) stem = stem.slice(0, -1);
  const bold = (s) => renderBold(boldWord(s, allForms, stem));
  const fn = oneLine(w.formNote);
  const form = lc(fn).endsWith(` of ${lc(w.lemma)}`) ? fn.slice(0, -(w.lemma.length + 4)) : fn;
  const { head, forms: gram } = grammarText(w);
  const subParts = [];
  if (head) subParts.push(h('em', {}, head));
  if (gram) subParts.push(gram);
  if (forms.length) {
    subParts.push(h('span', {},
      h('em', {}, `${t('export_from')} `),
      forms.map((f, i) => [i ? ', ' : null, h('strong', {}, oneLine(f))]),
      form ? [' ', h('em', {}, `(${form})`)] : null));
  } else if (form) {
    subParts.push(h('em', {}, form));
  }
  const subEl = subParts.length
    ? h('div', { class: 'study-sub muted' }, subParts.flatMap((p, i) => (i ? [' · ', p] : [p])))
    : null;

  // Metadata row: time, film, saved date, exported status
  const savedDate = String(c.savedAt || w.savedAt || '').slice(0, 10);
  const metaParts = [
    fmtTime(c.time) && h('span', { class: 'meta-chip tm' }, fmtTime(c.time)),
    c.filmTitle && h('span', { class: 'meta-chip' }, c.filmTitle),
    savedDate && h('span', { class: 'meta-chip' }, t('export_saved_on', savedDate)),
    isExported(w)
      ? h('span', { class: 'meta-chip exported' }, t('words_exported'))
      : h('span', { class: 'meta-chip new' }, t('words_new'))
  ].filter(Boolean);

  // Header actions: Generate AI notes (if enabled & missing) + Delete
  const aiAction = aiOn() && needsNotes(w)
    ? h('button', {
      class: 'btn primary', type: 'button', disabled: Boolean(aiRun),
      onclick: () => addAiNotes(new Set([w.id]))
    }, `✦ ${t('words_generate_ai_note')}`)
    : null;
  const delBtn = h('button', {
    class: 'btn ghost danger', type: 'button',
    'aria-label': t('words_delete_word', w.lemma),
    onclick: () => {
      const nextId = sorted[idx + 1]?.id || sorted[idx - 1]?.id || '';
      view.studyWordId = nextId;
      if (!nextId) view.study = false;
      update('deleteWord', w.id);
    }
  }, t('words_delete'));

  const headEl = h('div', { class: 'study-head' },
    h('div', { class: 'study-title' },
      h('h2', {}, headword(w)),
      subEl,
      h('div', { class: 'study-meta' }, metaParts)),
    h('div', { class: 'study-actions' }, aiAction, delBtn));

  // Large interactive image area
  const mediaBtn = h('button', {
    class: 'study-img empty', type: 'button',
    'aria-label': t('words_image_picker_label')
  }, h('span', { class: 'study-img-ph' }, `+ ${t('words_upload_image')}`));

  const loadStudyMedia = (frames) => {
    const src = c.frame >= 0 && frames[c.frame];
    if (src) {
      mediaBtn.classList.remove('empty');
      mediaBtn.replaceChildren(
        h('img', { src, alt: '' }),
        h('span', { class: 'img-overlay-pill' }, t('words_change_image'))
      );
      mediaBtn.onclick = () => openWordImagePopover(mediaBtn, w, c, frames);
    } else {
      mediaBtn.classList.add('empty');
      mediaBtn.replaceChildren(
        h('span', { class: 'study-img-ic' }, '+'),
        h('span', { class: 'study-img-lbl' }, frames.length ? t('words_image_picker_label') : t('words_upload_image')),
        frames.length ? h('span', { class: 'small muted' }, tn('words_n_frames_picked', frames.length)) : null
      );
      mediaBtn.onclick = () => {
        if (frames.length) openWordImagePopover(mediaBtn, w, c, frames);
        else pickImageFile((dataUrl) => update('addWordFrame', w.id, targetIdx, dataUrl));
      };
    }
  };
  if (c.frameKey) {
    chrome.storage.local.get(c.frameKey).then((r) => loadStudyMedia(r[c.frameKey] || []));
  } else {
    loadStudyMedia([]);
  }

  // Context sentence + translation + more natural variations
  const variations = (a?.lineVariations || []).map(oneLine).filter(Boolean);
  const contextBox = h('div', { class: 'study-ctx' },
    c.sentence ? h('blockquote', { class: 'study-quote' }, renderBold(boldWord(c.sentence, [c.word]))) : null,
    c.lineTranslation ? h('p', { class: 'study-tr' }, c.lineTranslation) : null,
    variations.length
      ? h('div', { class: 'study-fix' },
        h('span', { class: 'muted' }, `${FIX_LABELS[w.lang] || t('export_more_natural')}: `),
        variations.join(' · '))
      : null);

  // Meaning in context
  const defs = (w.definitions || []).map(oneLine).filter((d) => d && !PLACEHOLDER_DEF.test(d));
  const dictTrans = (w.translations || []).map(oneLine).filter((x) => x && !PLACEHOLDER_DEF.test(x)).join(', ');
  const mainMeaning = (a && oneLine(a.meaning)) || dictTrans;
  const freq = a?.frequency ? tOr(`export_freq_${a.frequency.replace(/ /g, '_')}`, a.frequency) : '';
  const explanation = (a && oneLine(a.explanation)) || defs[0];
  const usageNote = a && oneLine(a.usageNote);

  const meaningBox = h('section', { class: 'study-box study-meaning' },
    h('h3', {}, t('export_meaning_here')),
    mainMeaning
      ? h('div', { class: 'study-meaning-hd' },
        h('strong', {}, mainMeaning),
        freq ? h('span', { class: 'freq-badge' }, t('export_usage', freq)) : null)
      : h('p', { class: 'muted' }, '—'),
    a && oneLine(a.meaning) && dictTrans && lc(dictTrans) !== lc(a.meaning)
      ? h('div', { class: 'small muted' }, dictTrans)
      : null,
    explanation ? h('p', {}, explanation) : null,
    usageNote ? h('p', { class: 'muted' }, usageNote) : null,
    !a && !explanation ? h('p', { class: 'small muted' }, t('words_no_ai_yet')) : null);

  const hero = h('div', { class: 'study-hero' },
    h('div', { class: 'study-media' }, mediaBtn),
    h('div', { class: 'study-main-col' }, contextBox, meaningBox));

  // Full AI review sections
  const sections = [];

  if (a) {
    const otherItems = [
      ...(a.otherMeanings || []).map((m) => h('li', {},
        h('strong', {}, oneLine(m.translation)),
        m.note ? `, ${oneLine(m.note).replace(/\.$/, '')}.` : '.',
        m.example ? [' ', h('em', { class: 'muted' }, oneLine(m.example))] : null)),
      ...(a.commonExamples || []).map((x) => h('li', {},
        bold(typeof x === 'string' ? x : x.text),
        x?.translation ? [' → ', h('em', { class: 'muted' }, oneLine(x.translation))] : null))
    ];
    if (otherItems.length) {
      sections.push(h('section', { class: 'study-box' },
        h('h3', {}, t('export_other_meanings')),
        h('ul', { class: 'study-list' }, otherItems)));
    }

    const exampleItems = (a.examples || []).map((x) => h('li', {},
      bold(typeof x === 'string' ? x : x.text),
      x?.translation ? [' → ', h('em', { class: 'muted' }, oneLine(x.translation))] : null));
    if (exampleItems.length) {
      sections.push(h('section', { class: 'study-box' },
        h('h3', {}, t('export_examples')),
        h('ul', { class: 'study-list' }, exampleItems)));
    }

    const pitfalls = (a.pitfalls || []).map(oneLine).filter(Boolean);
    if (pitfalls.length) {
      sections.push(h('section', { class: 'study-box study-warn' },
        h('h3', {}, t('export_watch_out')),
        pitfalls.length === 1
          ? h('p', {}, pitfalls[0])
          : h('ul', { class: 'study-list' }, pitfalls.map((p) => h('li', {}, p)))));
    }

    const related = (a.related || []).filter(Boolean);
    if (related.length) {
      sections.push(h('section', { class: 'study-box' },
        h('h3', {}, t('export_related')),
        h('div', { class: 'study-tags' }, related.map((r) => (typeof r === 'string'
          ? h('span', { class: 'rel-tag' }, h('em', {}, oneLine(r)))
          : h('span', { class: 'rel-tag' }, h('em', {}, oneLine(r.text)), r.gloss ? h('span', { class: 'muted' }, ` (${oneLine(r.gloss)})`) : null))))));
    }
  }

  // Also seen (other contexts for the same word)
  const others = w.contexts.filter((o) => o !== c && o.sentence).reverse();
  if (others.length) {
    sections.push(h('section', { class: 'study-box study-full' },
      h('h3', {}, t('export_also_seen')),
      h('ul', { class: 'study-list' }, others.map((o) => h('li', {},
        '"', renderBold(boldWord(o.sentence, [o.word])), '"',
        o.lineTranslation ? [' → ', h('em', { class: 'muted' }, oneLine(o.lineTranslation))] : null,
        fmtTime(o.time) ? [' ', h('span', { class: 'meta-chip tm' }, fmtTime(o.time))] : null,
        o.filmTitle ? [' ', h('span', { class: 'small muted' }, `· ${o.filmTitle}`)] : null)))));
  }

  content.append(h('div', { class: 'study' },
    navBar,
    h('article', { class: 'study-card' },
      headEl,
      hero,
      sections.length ? h('div', { class: 'study-sections' }, sections) : null)));
}

function renderWordsView(content, words, inScope = null) {
  if (view.study) renderStudyView(content, words, inScope);
  else content.append(wordsTable(words, inScope));
}

// ------------------------------------------------------------------ review strip

function reviewCard(t) {
  const rec = t.rec;
  const guess = guessCollection(t.title);
  const buildChoices = () => {
    const uploaded = customPicks.get(t.id);
    return [
      ...(rec.frames || []).map((src) => ({ src, lbl: i18n.t('words_choice_frame') })),
      ...(rec.pageImage && !data.generic.has(rec.pageImage) ? [{ src: rec.pageImage, lbl: i18n.t('words_choice_page_image') }] : []),
      ...(uploaded ? [{ src: uploaded, lbl: i18n.t('words_choice_uploaded') }] : []),
      { src: '', lbl: i18n.t('words_choice_generated') }
    ];
  };
  let choices = buildChoices();
  let pick = Math.min(picks.get(t.id) ?? 0, choices.length - 1);
  const choicesEl = h('div', { class: 'choices' });

  const renderChoices = () => {
    choices = buildChoices();
    pick = Math.min(picks.get(t.id) ?? pick, choices.length - 1);
    const buttons = choices.map((ch, i) => h('button', {
      class: `choice${i === pick ? ' on' : ''}`, type: 'button', 'aria-pressed': String(i === pick), 'aria-label': i18n.t('words_use_choice', ch.lbl, i + 1),
      onclick: () => {
        pick = i;
        picks.set(t.id, i);
        buttons.forEach((b, j) => {
          b.classList.toggle('on', j === i);
          b.setAttribute('aria-pressed', String(j === i));
        });
      }
    }, poster(guess || t.title, ch.src, '10px'), h('span', { class: 'lbl' }, ch.lbl)));

    const uploadBtn = h('button', {
      class: 'choice choice-upload', type: 'button', 'aria-label': i18n.t('words_upload_image'),
      onclick: () => pickImageFile((dataUrl) => {
        customPicks.set(t.id, dataUrl);
        const uploadedIdx = (rec.frames?.length || 0) + (rec.pageImage && !data.generic.has(rec.pageImage) ? 1 : 0);
        pick = uploadedIdx;
        picks.set(t.id, uploadedIdx);
        renderChoices();
      })
    }, h('div', { class: 'poster-upload-tile' },
      h('span', { class: 'up-ic' }, '+'),
      h('span', { class: 'up-lbl' }, i18n.t('words_upload_image'))));

    choicesEl.replaceChildren(...buttons, uploadBtn);
  };
  renderChoices();

  const titleIn = h('input', { value: t.title, disabled: !t.filmKey, 'aria-label': i18n.t('words_field_title') });
  const collIn = h('input', { value: t.collection, list: 'collections', placeholder: i18n.t('words_single_video_placeholder'), 'aria-label': i18n.t('words_field_collection') });
  const frames = rec.frames?.length || 0;
  const accept = async () => {
    const title = titleIn.value.trim();
    if (t.filmKey && title && title !== t.title) await update('setFilmTitle', t.filmKey, title);
    const coll = collIn.value.trim();
    const patch = { reviewed: true, image: choices[pick].src };
    if (coll !== guessCollection(title || t.title)) patch.collection = coll; // else it follows the title
    await update('updateFilm', t.id, patch);
    picks.delete(t.id);
    customPicks.delete(t.id);
  };
  const el = h('div', { class: 'rcard' },
    h('div', {}, choicesEl,
      h('div', { class: 'small muted', style: 'margin-top:6px' }, frames
        ? i18n.tn('words_n_frames_picked', frames)
        : i18n.t('words_no_frame'))),
    h('div', { class: 'fields' },
      h('label', {}, i18n.t('words_field_title')), titleIn,
      h('label', {}, i18n.t('words_field_collection')), collIn,
      h('div', { class: 'small muted' }, langName(t.lang), ' · ', i18n.t(guess ? 'words_coll_guessed' : 'words_no_marker'))),
    h('button', { class: 'btn primary', type: 'button', onclick: accept }, i18n.t('words_looks_good')));
  return { el, accept };
}

function reviewStrip(titles) {
  const pending = titles.filter((t) => t.rec && !t.rec.reviewed).sort((a, b) => b.last.localeCompare(a.last));
  if (!pending.length) return null;
  const cards = pending.map(reviewCard);
  return h('section', { class: 'review', 'aria-labelledby': 'review-h' },
    h('div', { class: 'review-head' },
      h('h2', { id: 'review-h' }, t('words_new_additions', pending.length)),
      h('span', { class: 'muted small' }, t('words_review_hint')),
      h('span', { class: 'sp' }),
      h('button', {
        class: 'btn', type: 'button',
        onclick: async () => {
          for (const c of cards) await c.accept();
        }
      }, t('words_accept_all'))),
    cards.map((c) => c.el));
}

// ------------------------------------------------------------------ views

// Message keys of the library views and word lists.
const KINDS = { '': 'words_all_titles', collection: 'words_collections', video: 'words_videos', website: 'words_websites' };
const LISTS = { all: 'words_all_words', new: 'words_not_exported', noai: 'words_no_ai_notes' };

function renderLibrary(content, items, titles) {
  const shown = items.filter((i) => !view.kind || i.kind === view.kind);
  $('view-title').textContent = t(KINDS[view.kind]);
  const strip = view.kind ? null : reviewStrip(titles);
  if (strip) content.append(strip);
  for (const kind of ['collection', 'video', 'website']) {
    const part = shown.filter((i) => i.kind === kind);
    if (part.length) content.append(h('h2', { class: 'section' }, t(KINDS[kind])), h('div', { class: 'grid' }, part.map(tile)));
  }
  if (!shown.length && data.words.length) content.append(h('p', { class: 'pad muted' }, t(view.q ? 'words_nothing_matches' : 'words_nothing_yet')));
  const words = [...new Set(shown.flatMap((i) => i.words))];
  return { words, label: t('words_scope_library', tn('words_n_words', words.length), tn('words_n_titles', shown.length)), film: '', title: '' };
}

function renderList(content, words) {
  const list = words.filter((w) => view.list === 'all' || (view.list === 'new' ? !isExported(w) : needsNotes(w)));
  $('view-title').textContent = t(LISTS[view.list]);
  renderWordsView(content, list);
  return { words: list, label: tn('words_n_words', list.length), film: '', title: '' };
}

// A field that saves on change (Enter or leaving it).
function field(label, value, onchange, extra = {}) {
  const input = h('input', { value, 'aria-label': label, ...extra });
  input.addEventListener('change', () => onchange(input.value.trim()));
  return h('div', { class: 'fields' }, h('label', {}, label), input);
}

function renderItem(content, it) {
  const grouped = it.kind !== 'video';
  const ep = grouped ? it.titles.find((t) => t.id === view.ep) : null;
  const ts = ep ? [ep] : it.titles;
  const ids = new Set(ts.map((t) => t.id));
  const inScope = (c) => ids.has(filmIdOf(c));
  const words = it.words.filter((w) => w.contexts.some(inScope));
  $('view-title').textContent = t({ collection: 'words_collection', video: 'words_video', website: 'words_website' }[it.kind]);

  const moveTo = async (targets, name) => {
    for (const t of targets) await update('updateFilm', t.id, { collection: name });
    if (name) go({ open: `c:${name}`, ep: targets.length === 1 && it.kind === 'collection' ? targets[0].id : '' });
    else go(targets.length === 1 ? { open: `v:${targets[0].id}`, ep: '' } : { open: '', ep: '' });
  };
  const rename = (t) => async (title) => {
    if (title && title !== t.title) await update('setFilmTitle', t.filmKey, title);
  };
  const one = ep || (it.kind === 'video' ? it.titles[0] : null);
  const posterTarget = one || it.titles[0];
  const currentPoster = ep ? ep.image : it.image;
  const posterBtn = h('button', {
    class: 'poster-edit', type: 'button',
    'aria-label': t(currentPoster ? 'words_change_image' : 'words_upload_image'),
    onclick: () => pickImageFile((dataUrl) => update('updateFilm', posterTarget.id, { image: dataUrl, reviewed: true }))
  },
    poster(it.name, currentPoster),
    h('span', { class: 'img-overlay-pill' }, t(currentPoster ? 'words_change_image' : 'words_upload_image')));

  const edit = h('div', { class: 'edit' });
  if (one) {
    edit.append(field(t('words_field_title'), one.title, rename(one), { disabled: !one.filmKey }));
    // A web page stays under its site.
    if (!one.site) edit.append(field(t('words_field_collection'), one.collection, (name) => moveTo([one], name), { list: 'collections', placeholder: t('words_single_video_placeholder') }));
  } else if (it.kind === 'collection') {
    edit.append(field(t('words_field_collection_name'), it.name, (name) => moveTo(it.titles, name), { list: 'collections', placeholder: t('words_split_placeholder') }));
  }

  content.append(h('div', { class: 'title-hd', style: `--h:${hue(it.name)}` },
    posterBtn,
    h('div', {},
      h('div', { class: 'crumb' }, h('button', { type: 'button', onclick: () => go({ open: '', ep: '' }) }, t('words_library')), ' / ', langName(it.lang)),
      h('h2', {}, ep ? `${it.name} · ${episodeLabel(ep)}` : it.name),
      h('div', { class: 'muted' }, [countOf(it), tn('words_n_words', words.length),
        tn('words_n_not_exported', words.filter((w) => !isExported(w)).length)].filter(Boolean).join(' · ')),
      edit)));

  if (grouped) {
    content.append(h('div', { class: 'eprail', role: 'group', 'aria-label': t('words_eprail_label') },
      h('button', { class: 'ep', type: 'button', 'aria-pressed': String(!ep), onclick: () => go({ ep: '' }) },
        h('div', { class: 'all' }, t('words_all')), h('div', { class: 'l' }, tn('words_n_words', it.words.length))),
      it.titles.map((t) => h('button', { class: 'ep', type: 'button', 'aria-pressed': String(ep === t), onclick: () => go({ ep: t.id }) },
        poster(episodeLabel(t), t.image), h('div', { class: 'l' }, h('b', {}, episodeLabel(t)), ` · ${t.words.size}`)))));
  }
  renderWordsView(content, words, inScope);
  return {
    words, label: t('words_scope_item', tn('words_n_words', words.length), ep ? `${it.name} · ${episodeLabel(ep)}` : it.name),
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
    h('div', { class: 'brand' }, 'Sub', h('span', {}, 'Dat'), ` · ${t('words_title')}`),
    h('h2', { class: 'grp' }, t('words_languages')),
    nav(t('words_all_languages'), !view.lang, () => go({ lang: '', open: '' }), data.words.length, '◎'),
    langs.map((l) => nav(langName(l), view.lang === l, () => go({ lang: l, open: '' }), count(l), h('span', { class: 'lang' }, l.toUpperCase()))),
    h('h2', { class: 'grp' }, t('words_library')),
    Object.entries(KINDS).map(([k, label]) => nav(t(label), !view.list && !view.open && view.kind === k,
      () => go({ kind: k, list: '', open: '' }), items.filter((i) => !k || i.kind === k).length, { '': '▦', collection: '❐', video: '▶', website: '◍' }[k])),
    h('h2', { class: 'grp' }, t('words_title')),
    Object.entries(LISTS).filter(([k]) => k !== 'noai' || ai).map(([k, label]) => nav(t(label), view.list === k && !view.open,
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
  studyNav = { prev: null, next: null, back: null };
  if (imgPopover?.matches(':popover-open')) imgPopover.hidePopover();
  const langs = [...new Set(data.words.map((w) => w.lang).filter(Boolean))].sort();
  if (view.lang && !langs.includes(view.lang)) view.lang = '';
  const inLang = data.words.filter((w) => (!view.lang || w.lang === view.lang) && matches(w, view.q));
  const titles = buildTitles(inLang, data.films);
  const items = buildItems(titles);
  const colls = [...new Set(buildTitles(data.words, data.films).filter((t) => !t.site).map((t) => t.collection).filter(Boolean))].sort();
  $('collections').replaceChildren(...colls.map((c) => h('option', { value: c })));
  renderSide(langs, inLang, items);
  $('view-sub').textContent = view.lang ? langName(view.lang) : t('words_all_languages');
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
  if (!('study' in patch)) {
    view.study = false;
    view.studyWordId = '';
  }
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
  $('scope').replaceChildren(...rich('words_export_scope', h('b', {}, scope.label)));
  const on = aiOn();
  $('ai-tools').hidden = !on;
  $('export-ai-field').hidden = !on;
  const missing = scope.words.filter(needsNotes).length;
  $('ai-btn').textContent = t('words_ai_btn', missing);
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
        progress.textContent = t('words_ai_unavailable');
        break;
      }
      failedInRow = ai.status === 'ready' ? 0 : failedInRow + 1;
      if (ai.status !== 'ready') failure = t('words_ai_word_failed', w.lemma, ai.error || t('words_ai_no_answer'));
      if (ai.status === 'ready') {
        id = (await update('applyAiNotes', w.id, ai, recent.sentence)) || w.id;
        if (view.study && view.studyWordId === w.id) view.studyWordId = id;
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
      progress.textContent = t('words_ai_failed_row', failedInRow, done, todo.length, failure);
      break;
    }
  }
  if (signal.aborted) progress.textContent = t('words_stopped_at', done, todo.length);
  aiRun = null;
  $('ai-stop').hidden = true;
  renderExportBar();
  if (view.study) render();
}

async function exportAs(format) {
  const hint = $('export-hint');
  const { film, title } = scope;
  let rows = filterWords(scope.words, { onlyNew: $('only-new').checked, format });
  if (!rows.length) {
    hint.textContent = t('words_nothing_to_export');
    return;
  }
  const ids = new Set(rows.map((r) => r.id));
  if (aiOn() && $('export-ai').checked && rows.some(needsNotes)) await addAiNotes(ids);
  await update('fillGrammar', [...ids]); // gender and forms of words saved before they were kept
  rows = (await listWords()).filter((w) => ids.has(w.id)); // with the new notes (merged entries drop out)
  const isAnki = format === 'anki';
  const keys = rows.flatMap((w) => w.contexts.filter((c) => c.frame >= 0).map((c) => c.frameKey));
  const frames = !isAnki && $('export-pics').checked && keys.length ? await chrome.storage.local.get(keys) : null;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(
    new Blob([isAnki ? toAnkiTsv(rows) : toMarkdown(rows, { film, title, frames })], { type: 'text/plain;charset=utf-8' })
  );
  a.download = `subdat-words-${new Date().toISOString().slice(0, 10)}.${isAnki ? 'tsv' : 'md'}`;
  a.click();
  URL.revokeObjectURL(a.href);
  await update('markExported', rows.map((r) => r.id), format);
  hint.textContent = tn('words_exported_n', rows.length);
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
document.addEventListener('keydown', (e) => {
  if (!view.study || e.altKey || e.ctrlKey || e.metaKey) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
  if (imgPopover?.matches(':popover-open')) return;
  if (e.key === 'ArrowLeft' && studyNav.prev) {
    e.preventDefault();
    studyNav.prev();
  } else if (e.key === 'ArrowRight' && studyNav.next) {
    e.preventDefault();
    studyNav.next();
  } else if (e.key === 'Escape' && studyNav.back) {
    e.preventDefault();
    studyNav.back();
  }
});
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.settings) {
    settings = changes.settings.newValue || {};
    aiCheck = null; // re-checked for the engine now set
    aiUsable = false;
  }
  if (changes.savedWords || changes.savedFilms || changes.settings) load();
});

await i18n.ready;
const applyLanguage = () => {
  i18n.apply();
  document.title = `SubDat · ${t('words_title')}`;
};
applyLanguage();
i18n.onChange(() => {
  applyLanguage();
  render();
});
await wordAi?.ready(); // engine settings, before the first AI-dependent render
settings = (await chrome.runtime.sendMessage({ type: 'GET_STATE' }).catch(() => null))?.settings || {};
await load();
