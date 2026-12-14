/**
 * SubDat "AI in context" for the word card: Chrome's built-in model (Prompt API, `LanguageModel`),
 * run here in the content script (the API is exposed on Window in the isolated world too, so no
 * messaging). Injected after overlay-renderer.js and before overlay.js, which uses
 * globalThis.__subdatWordAi. The prompts are the plain templates at the top: tweak freely.
 */
(() => {
  if (globalThis.__subdatWordAi) return;

  // ---------------------------------------------------------------- prompts

  const SYSTEM_PROMPT = `You are a concise language tutor for a learner who watches films with subtitles.
Each request names the SOURCE language (the subtitle's language) and the TARGET language (the learner's language).
Rules:
- Write translations, explanations, notes and glosses in the TARGET language.
- Write "lineVariations", "related" expressions and the "text" of every example in the SOURCE language, never in the TARGET language.
- Be accurate and brief. When unsure, leave a field empty instead of guessing.
Example. SOURCE Italian, TARGET English, line "Mi sono rotto di aspettare.", word "rotto":
"lineVariations": ["Mi sono stufato di aspettare.", "Non ne posso più di aspettare."] (Italian, like the line)
"examples": [{"text": "Mi sono rotto di questo lavoro.", "translation": "I'm fed up with this job."}]`;

  const head = ({ src, tgt, sentence, word, lemma }) =>
    `SOURCE language: ${src}. TARGET language: ${tgt}.
Subtitle line: "${sentence}"
Word: "${word}"${lemma && lemma !== word ? ` (dictionary form: "${lemma}")` : ''}`;

  const pickPrompt = (v) => `${head(v)}
Dictionary candidates:
${v.candidates}
Which entry, and which of its senses (at most 2), match the word as it is used in this line? Answer with the entry number and the sense numbers.`;

  const explainPrompt = (v) => `${head(v)}
Fill these fields:
- lineTranslation: a natural ${v.tgt} translation of the whole line.
- lineVariations: only if the line is stiff, unnatural, rare or dialectal, up to 3 more common ways a native speaker would say it, in ${v.src}; otherwise [].
- explanation: what "${v.word}" means in this line and why this form is used, at most 2 sentences, in ${v.tgt}.
- usageNote: if the meaning used here is rare, colloquial, slang or figurative, a short note in ${v.tgt} relating it to the common meaning (for German "Kohle": "Kohle literally means coal, but colloquially it is often used to mean money, as here."); otherwise "".
- examples: 2-3 new ${v.src} sentences using the word with the same meaning as in this line, each with its ${v.tgt} translation.
- commonExamples: only if the meaning here is rare or colloquial, 1-2 ${v.src} sentences using the word's most common meaning, each with its ${v.tgt} translation; otherwise [].
- related: up to 4 common or interesting ${v.src} expressions with the same or a related meaning, each with a short ${v.tgt} gloss.
- pitfalls: up to 3 common mistakes or misunderstandings for a ${v.tgt} speaker (false friends, confusions), in ${v.tgt}; otherwise [].`;

  const TITLE_SYSTEM_PROMPT = `You extract the film or show name from a browser tab or video player title.
Remove site names (Netflix, YouTube, Prime Video, Disney+...), "Watch", notification counts like "(3)" and other page noise.
Keep season and episode as "S1E3". Never invent a title: answer with an empty string if there is none.`;

  const titlePrompt = (raw) => `Title: "${raw}"`;

  // ---------------------------------------------------------------- schemas

  const PICK_SCHEMA = {
    type: 'object',
    properties: { entry: { type: 'integer' }, senses: { type: 'array', items: { type: 'integer' }, maxItems: 2 } },
    required: ['entry', 'senses']
  };
  const pairs = (a, b, max) => ({
    type: 'array', maxItems: max,
    items: { type: 'object', properties: { [a]: { type: 'string' }, [b]: { type: 'string' } }, required: [a, b] }
  });
  const strings = (max) => ({ type: 'array', items: { type: 'string' }, maxItems: max });
  const EXPLAIN_SCHEMA = {
    type: 'object',
    properties: {
      lineTranslation: { type: 'string' },
      lineVariations: strings(3),
      explanation: { type: 'string' },
      usageNote: { type: 'string' },
      examples: pairs('text', 'translation', 3),
      commonExamples: pairs('text', 'translation', 2),
      related: pairs('text', 'gloss', 4),
      pitfalls: strings(3)
    },
    required: ['lineTranslation', 'explanation']
  };
  const TITLE_SCHEMA = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] };

  // ---------------------------------------------------------------- pure helpers

  // Measured in Chrome 159: declaring any other language makes the model 'unavailable', while
  // text in it declared as 'en' works. Those languages run anyway, labelled experimental.
  const SUPPORTED = new Set(['en', 'es', 'ja', 'de', 'fr']);
  const declared = (l) => (SUPPORTED.has(l) ? l : 'en');
  const isExperimental = (lang, target) => !SUPPORTED.has(lang) || !SUPPORTED.has(target);
  const uniq = (a) => [...new Set(a)];
  function sessionOptions(lang, target) {
    return {
      expectedInputs: [{ type: 'text', languages: uniq(['en', declared(lang), declared(target)]) }],
      expectedOutputs: [{ type: 'text', languages: uniq([declared(target), declared(lang)]) }]
    };
  }

  function langName(code) {
    try {
      return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code;
    } catch {
      return code || 'unknown';
    }
  }

  // An entry's senses: its translations, or its definitions when it has none.
  const sensesOf = (e) => (e.translations?.length ? e.translations : e.definitions || []);
  const MAX_ENTRIES = 6;
  const MAX_SENSES = 8;
  const needsPick = (result) =>
    (result?.entries?.length || 0) > 1 || sensesOf(result?.entries?.[0] || {}).length > 1;

  function candidatesText(result) {
    return result.entries.slice(0, MAX_ENTRIES).map((e, i) => {
      const headLine = `E${i + 1}. ${e.lemma}${e.pos ? ` (${e.pos})` : ''}${e.formNote ? `, ${e.formNote}` : ''}`;
      const senses = sensesOf(e).slice(0, MAX_SENSES).map((s, j) => `  ${j + 1}. ${s.text}${s.sense ? ` — ${s.sense}` : ''}`);
      return [headLine, ...senses].join('\n');
    }).join('\n');
  }

  // Picked entry first; its picked senses first, marked picked. Bad indices (1-based) -> result unchanged.
  function applyPick(result, pick) {
    const entries = result?.entries || [];
    const ei = Number.isInteger(pick?.entry) ? pick.entry - 1 : -1;
    if (ei < 0 || ei >= Math.min(entries.length, MAX_ENTRIES)) return result;
    const entry = entries[ei];
    const key = entry.translations?.length ? 'translations' : 'definitions';
    const list = entry[key] || [];
    const idx = uniq((Array.isArray(pick.senses) ? pick.senses : [])
      .filter(Number.isInteger)
      .map((n) => n - 1)
      .filter((n) => n >= 0 && n < Math.min(list.length, MAX_SENSES)))
      .slice(0, 2);
    if (ei === 0 && idx.length === 0) return result;
    const picked = { ...entry, [key]: [...idx.map((n) => ({ ...list[n], picked: true })), ...list.filter((_, n) => !idx.includes(n))] };
    return { ...result, entries: [picked, ...entries.filter((_, n) => n !== ei)] };
  }

  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const strList = (v, max) => (Array.isArray(v) ? v.map(str).filter(Boolean).slice(0, max) : []);
  const pairList = (v, a, b, max) => (Array.isArray(v) ? v : [])
    .map((x) => (typeof x === 'string' ? { [a]: str(x), [b]: '' } : { [a]: str(x?.[a]), [b]: str(x?.[b]) }))
    .filter((x) => x[a])
    .slice(0, max);
  const parse = (raw) => {
    if (typeof raw !== 'string') return raw;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };

  // Model reply (JSON string or object) -> the card's ai shape, or null when the required fields are missing.
  function normalizeExplain(raw, sentence = '') {
    const r = parse(raw);
    if (!r || typeof r !== 'object') return null;
    const lineTranslation = str(r.lineTranslation);
    const explanation = str(r.explanation);
    if (!lineTranslation || !explanation) return null;
    const same = (s) => s.toLowerCase() === String(sentence).trim().toLowerCase();
    return {
      status: 'ready',
      lineTranslation,
      lineVariations: strList(r.lineVariations, 3).filter((s) => !same(s)),
      explanation,
      usageNote: str(r.usageNote),
      examples: pairList(r.examples, 'text', 'translation', 3),
      commonExamples: pairList(r.commonExamples, 'text', 'translation', 2),
      related: pairList(r.related, 'text', 'gloss', 4),
      pitfalls: strList(r.pitfalls, 3)
    };
  }

  // '' when the model found no title; the raw title when its answer isn't taken from the raw title (invented).
  function normalizeTitle(reply, rawTitle) {
    const t = str(parse(reply)?.title).slice(0, 120);
    if (!t) return '';
    const name = t.replace(/\s*\bS\d+\s*E\d+\b.*$/i, '').trim().toLowerCase();
    return name && String(rawTitle).toLowerCase().includes(name) ? t : rawTitle;
  }

  // ---------------------------------------------------------------- model

  const hasApi = () => typeof globalThis.LanguageModel !== 'undefined';
  const availability = async (opts) => {
    try {
      return hasApi() ? await globalThis.LanguageModel.availability(opts) : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };

  // One base session per declared language pair (the model load is the slow part: ~25 s the first time);
  // every query runs on a clone so it starts from the bare system prompt.
  const bases = new Map();
  const loaded = new Set(); // keys of bases whose create() resolved
  const baseKey = (lang, target) => JSON.stringify(sessionOptions(lang, target));
  function baseSession(lang, target) {
    const key = baseKey(lang, target);
    if (!bases.has(key)) {
      const p = globalThis.LanguageModel.create({ ...sessionOptions(lang, target), initialPrompts: [{ role: 'system', content: SYSTEM_PROMPT }] });
      p.then(() => loaded.add(key), () => bases.delete(key));
      bases.set(key, p);
    }
    return bases.get(key);
  }

  // Opt-in (setting wordAiWarmUp), once per page when captions show: loads the model so the first
  // lookup is fast. Never downloads (that needs a user gesture: the double-click does it).
  let warmed = false;
  async function warmUp() {
    if (warmed || !hasApi()) return;
    warmed = true;
    if ((await availability(sessionOptions('en', 'en'))) === 'available') baseSession('en', 'en').catch(() => {});
  }

  // Pick + explain for a looked-up card. update(patch) gets { ai } and { result } (reordered by the pick)
  // patches; nothing after signal aborts. No API / model unavailable on this device -> no update at all.
  async function run({ word, sentence, result, signal }, update) {
    const emit = (patch) => {
      if (!signal?.aborted) update(patch);
    };
    const { lang, target } = result;
    const experimental = isExperimental(lang, target);
    const avail = await availability(sessionOptions(lang, target));
    if (avail === 'unavailable') return;
    const note = avail !== 'available' ? 'AI model downloading…' : loaded.has(baseKey(lang, target)) ? '' : 'Loading AI model…';
    emit({ ai: { status: 'loading', experimental, note } });
    try {
      const base = await baseSession(lang, target);
      const ask = async (text, schema) => {
        const s = await base.clone({ signal });
        try {
          return await s.prompt(text, { responseConstraint: schema, signal });
        } finally {
          s.destroy();
        }
      };
      const v = { src: langName(lang), tgt: langName(target), sentence, word, lemma: result.entries?.[0]?.lemma };
      if (needsPick(result)) {
        ask(pickPrompt({ ...v, candidates: candidatesText(result) }), PICK_SCHEMA)
          .then((r) => {
            const next = applyPick(result, parse(r));
            if (next !== result) emit({ result: next });
          })
          .catch(() => {});
      }
      const ai = normalizeExplain(await ask(explainPrompt(v), EXPLAIN_SCHEMA), sentence);
      emit({ ai: ai ? { ...ai, experimental } : { status: 'unavailable', experimental } });
    } catch {
      if (!signal?.aborted) {
        // e.g. session evicted: recreate next time
        bases.delete(baseKey(lang, target));
        loaded.delete(baseKey(lang, target));
      }
      emit({ ai: { status: 'unavailable', experimental } });
    }
  }

  // Film/show name from a raw tab or player title, once per distinct raw title. Falls back to the raw title.
  const titles = new Map();
  function filmTitle(raw) {
    raw = String(raw || '').trim();
    if (!raw || !hasApi()) return Promise.resolve(raw);
    if (!titles.has(raw)) {
      titles.set(raw, (async () => {
        const opts = sessionOptions('en', 'en');
        if ((await availability(opts)) !== 'available') throw new Error('unavailable');
        const s = await globalThis.LanguageModel.create({ ...opts, initialPrompts: [{ role: 'system', content: TITLE_SYSTEM_PROMPT }] });
        try {
          return normalizeTitle(await s.prompt(titlePrompt(raw), { responseConstraint: TITLE_SCHEMA }), raw);
        } finally {
          s.destroy();
        }
      })().catch(() => {
        titles.delete(raw); // retry once the model is there
        return raw;
      }));
    }
    return titles.get(raw);
  }

  globalThis.__subdatWordAi = {
    hasApi, warmUp, run, filmTitle,
    // pure, for scripts/test_word_ai.mjs
    sessionOptions, isExperimental, needsPick, candidatesText, applyPick, normalizeExplain, normalizeTitle,
    pickPrompt, explainPrompt, titlePrompt, SYSTEM_PROMPT, TITLE_SYSTEM_PROMPT
  };
})();
