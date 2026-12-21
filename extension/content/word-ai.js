/**
 * SubDat "AI in context", exposed as globalThis.__subdatWordAi. Engine (setting wordAiEngine): Chrome's
 * built-in model (Prompt API, `LanguageModel`, on Window in the isolated world too, so no messaging), or
 * a local server / Gemini that the service worker calls (LLM_ASK, background/llm.js). Runs in the
 * content script (injected after overlay-renderer.js, before overlay.js) for the live card's
 * headword choice and meaning pick and "Explain with AI", and in the Words page (words/words.html) for the deferred "Add AI notes".
 * Nothing here runs unless a caller asks (setting wordAiEnabled). The prompts are the plain
 * templates at the top: tweak freely.
 */
(() => {
  if (globalThis.__subdatWordAi) return;

  // ---------------------------------------------------------------- prompts

  const SYSTEM_PROMPT = `You are a concise language tutor for a learner who watches films with subtitles.
Each request names the SOURCE language (the subtitle's language) and the TARGET language (the learner's language).
Rules:
- Write translations, explanations, notes and glosses in the TARGET language.
- Write "lineVariations", "related" expressions, the "example" of every other meaning and the "text" of every example in the SOURCE language, never in the TARGET language.
- Be accurate and brief. When unsure, leave a field empty instead of guessing.
Example. SOURCE Italian, TARGET English, line "Mi sono rotto di aspettare.", word "rotto":
"meaning": "fed up", "frequency": "less common" (colloquial)
"otherMeanings": [{"translation": "broken", "note": "the literal meaning", "example": "un vaso rotto"}] (example in Italian)
"examples": [{"text": "Mi sono **rotto** di questo lavoro.", "translation": "I'm fed up with this job."}]`;

  const head = ({ src, tgt, sentence, word, lemma, before = '', after = '' }) =>
    `SOURCE language: ${src}. TARGET language: ${tgt}.${before ? `\nContext before (for nuance only, do NOT translate):\n${before}` : ''}
Subtitle line: "${sentence}"${after ? `\nContext after (for nuance only, do NOT translate):\n${after}` : ''}
Word: "${word}"${lemma && lemma !== word ? ` (dictionary form: "${lemma}")` : ''}`;

  const pickPrompt = (v) => `${head(v)}
Dictionary candidates:
${v.candidates}
Which entry, and which of its senses (at most 2), match the word as it is used in this line? Answer with the entry number and the sense numbers.`;

  const explainPrompt = (v) => `${head(v)}${v.dict ? `
Dictionary entry (reference only: it may be incomplete, repetitive, too technical or contain placeholder text):
${v.dict}` : ''}
Fill these fields:${v.dict ? `
Build "meaning" and "otherMeanings" from the dictionary entry: choose the sense that fits this line for "meaning". For "otherMeanings", choose among the remaining senses: prefer the most common ones, then those that help understand this line; leave out rare, archaic or overlapping ones (fewer is fine). Simplify, shorten, merge near-duplicates and reword them into natural ${v.tgt}; ignore placeholders and junk. Add a meaning the entry lacks only if you are sure of it.` : ''}
- lineTranslation: a natural ${v.tgt} translation of the whole line.
- lineVariations: only if the line is ungrammatical or looks garbled by the transcription, the one corrected line in ${v.src}; otherwise [].
- meaning: the ${v.tgt} translation that fits "${v.word}" in this line (one, or two close synonyms separated by a comma).
- frequency: how usual this meaning of the word is: "common", "less common" or "rare".
- explanation: 1 short sentence in ${v.tgt} explaining what "${v.word}" conveys in this context (tone, intent or nuance) and why this form is used here; use any surrounding context if given, without inventing details or summarizing the plot. If the word is used in an uncommon way (for Italian "vengono percepite": "venire" as passive auxiliary), say so.
- usageNote: if the meaning used here is rare, colloquial, slang or figurative, a short note in ${v.tgt} relating it to the common meaning (for German "Kohle": "Kohle literally means coal, but colloquially it is often used to mean money, as here."); otherwise "".
- otherMeanings: up to 4 other meanings worth knowing, most common first, each with its ${v.tgt} translation, a short ${v.tgt} note (register, typical context) and a short ${v.src} example phrase. Skip vulgar, archaic and very rare meanings. When the meaning here is uncommon, the common meanings must be here.
- examples: 2-3 new short, natural ${v.src} sentences using the word with the same meaning as in this line, the word in **bold**, each with its ${v.tgt} translation.
- related: up to 4 common or interesting ${v.src} expressions with the same or a related meaning, each with a short ${v.tgt} gloss.
- pitfalls: up to 3 common mistakes or misunderstandings for a ${v.tgt} speaker (false friends, confusions), in ${v.tgt}; otherwise [].
- lemma: the dictionary form of "${v.word}" in ${v.src} (for example the infinitive of a verb).
- pos: its part of speech, in English (noun, verb, adjective...).`;

  const translateLinePrompt = (v) => `SOURCE language: ${v.src}. TARGET language: ${v.tgt}.
Translate this subtitle line naturally into ${v.tgt}: "${v.sentence}"`;

  // Measured on Gemini Nano: choosing among headwords the dictionary has beats generating one.
  const CHOOSE_SYSTEM_PROMPT = `A learner clicked a word in a subtitle line. Choose which dictionary headword the clicked word belongs to IN THIS LINE. Prefer a longer headword (phrasal verb, separable verb, reflexive verb, expression) only if all of its parts appear in the line; a separable particle may be far away at the end of the clause. Answer with the headword number.`;

  const choosePrompt = ({ src, sentence, word, options }) => `Line (${src}): "${sentence}"
Clicked word: "${word}"
Headwords:
${options.map((o, i) => `${i + 1}. ${o.headword}: ${o.gloss}`).join('\n')}`;

  const TITLE_SYSTEM_PROMPT = `You extract the film or show name from a browser tab or video player title.
Remove site names (Netflix, YouTube, Prime Video, Disney+...), "Watch", notification counts like "(3)" and other page noise.
Keep season and episode as "S1E3". Never invent a title: answer with an empty string if there is none.`;

  const titlePrompt = (raw) => `Title: "${raw}"`;

  // ---------------------------------------------------------------- schemas

  // Bounded by the candidates actually offered, so a model can't answer "entry 3" of 1.
  const pickSchema = (result) => {
    const entries = (result?.entries || []).slice(0, MAX_ENTRIES);
    const senses = Math.max(1, ...entries.map((e) => Math.min(sensesOf(e).length, MAX_SENSES)));
    return {
      type: 'object',
      properties: {
        entry: { type: 'integer', minimum: 1, maximum: Math.max(1, entries.length) },
        senses: { type: 'array', items: { type: 'integer', minimum: 1, maximum: senses }, maxItems: 2 }
      },
      required: ['entry', 'senses']
    };
  };
  const pairs = (a, b, max) => ({
    type: 'array', maxItems: max,
    items: { type: 'object', properties: { [a]: { type: 'string' }, [b]: { type: 'string' } }, required: [a, b] }
  });
  const FREQUENCIES = ['common', 'less common', 'rare'];
  const strings = (max) => ({ type: 'array', items: { type: 'string' }, maxItems: max });
  const EXPLAIN_SCHEMA = {
    type: 'object',
    properties: {
      lineTranslation: { type: 'string' },
      lineVariations: strings(1),
      meaning: { type: 'string' },
      frequency: { type: 'string', enum: FREQUENCIES },
      explanation: { type: 'string' },
      usageNote: { type: 'string' },
      otherMeanings: {
        type: 'array', maxItems: 4,
        items: {
          type: 'object',
          properties: { translation: { type: 'string' }, note: { type: 'string' }, example: { type: 'string' } },
          required: ['translation', 'note', 'example']
        }
      },
      examples: pairs('text', 'translation', 3),
      related: pairs('text', 'gloss', 4),
      pitfalls: strings(3),
      lemma: { type: 'string' },
      pos: { type: 'string' }
    },
    required: ['lineTranslation', 'explanation']
  };
  const chooseSchema = (n) => ({ type: 'object', properties: { choice: { type: 'integer', minimum: 1, maximum: n } }, required: ['choice'] });
  const TRANSLATE_SCHEMA = { type: 'object', properties: { translation: { type: 'string' } }, required: ['translation'] };
  const TITLE_SCHEMA = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] };

  // ---------------------------------------------------------------- pure helpers

  // Measured in Chrome 159: declaring any other language makes the model 'unavailable', while
  // text in it declared as 'en' works. Those languages run anyway, labelled experimental.
  const SUPPORTED = new Set(['en', 'es', 'ja', 'de', 'fr']);
  const declared = (l) => (SUPPORTED.has(l) ? l : 'en');
  const isExperimental = (lang, target) => !remote() && (!SUPPORTED.has(lang) || !SUPPORTED.has(target));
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

  // The explain prompt's reference, kept short: at most 6 senses, picked ones first, translations before
  // definitions (live card: { text, sense, picked } items; a saved word keeps strings, picked first), or ''.
  const MAX_REFERENCE = 6;
  function dictionaryText(e) {
    const line = (x) => (typeof x === 'string' ? x : `${x?.text || ''}${x?.sense ? ` — ${x.sense}` : ''}${x?.picked ? ' (picked for this line)' : ''}`).trim().slice(0, 150);
    const ordered = (items = []) => [...items.filter((x) => x?.picked), ...items.filter((x) => !x?.picked)].map(line).filter(Boolean);
    const tr = ordered(e?.translations).slice(0, MAX_REFERENCE);
    const defs = ordered(e?.definitions).slice(0, MAX_REFERENCE - tr.length);
    if (!tr.length && !defs.length) return '';
    return [
      [e.pos, e.formNote].filter(Boolean).join(', '),
      tr.length ? `Translations:\n${tr.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}` : '',
      defs.length ? `Definitions:\n${defs.map((d, i) => `  ${i + 1}. ${d}`).join('\n')}` : ''
    ].filter(Boolean).join('\n');
  }

  // Picked entry first, marked fits; its picked senses first, marked picked. Bad indices (1-based) -> result unchanged.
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
    const picked = { ...entry, fits: true, [key]: [...idx.map((n) => ({ ...list[n], picked: true })), ...list.filter((_, n) => !idx.includes(n))] };
    return { ...result, entries: [picked, ...entries.filter((_, n) => n !== ei)] };
  }

  // The headwords a lookup could be (dictionary.js lookupInContext), the word's own lemma first.
  const unitOptions = (result) => [result.unit, ...(result.alternatives || [])].sort((a, b) => Boolean(a.kind) - Boolean(b.kind));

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
      lineVariations: strList(r.lineVariations, 3).filter((s) => !same(s)).slice(0, 1),
      meaning: str(r.meaning),
      frequency: FREQUENCIES.includes(str(r.frequency).toLowerCase()) ? str(r.frequency).toLowerCase() : '',
      explanation,
      usageNote: str(r.usageNote),
      otherMeanings: (Array.isArray(r.otherMeanings) ? r.otherMeanings : [])
        .map((m) => ({ translation: str(m?.translation), note: str(m?.note), example: str(m?.example) }))
        .filter((m) => m.translation)
        .slice(0, 4),
      examples: pairList(r.examples, 'text', 'translation', 3),
      related: pairList(r.related, 'text', 'gloss', 4),
      pitfalls: strList(r.pitfalls, 3),
      lemma: str(r.lemma).slice(0, 60), // for entries the dictionary didn't know (word-store applyAiNotes)
      pos: str(r.pos).slice(0, 30)
    };
  }

  // '' when the model found no title; the raw title when its answer isn't taken from the raw title (invented).
  function normalizeTitle(reply, rawTitle) {
    const t = str(parse(reply)?.title).slice(0, 120);
    if (!t) return '';
    const name = t.replace(/\s*\bS\d+\s*E\d+\b.*$/i, '').trim().toLowerCase();
    return name && String(rawTitle).toLowerCase().includes(name) ? t : rawTitle;
  }

  // ---------------------------------------------------------------- engine

  // From storage (this file runs in pages and the popup), refreshed when the settings or the key change.
  // UI text (not the prompts) comes from ../i18n.js, loaded before this file.
  const i18n = () => globalThis.__subdatI18n;
  let cfg = { engine: 'builtin', configured: false, label: '' };
  async function loadConfig() {
    try {
      const { settings: st = {}, geminiKey } = await chrome.storage.local.get(['settings', 'geminiKey']);
      const engine = st.wordAiEngine === 'local' || st.wordAiEngine === 'gemini' ? st.wordAiEngine : 'builtin';
      cfg = engine === 'local'
        ? { engine, configured: Boolean(st.wordAiLocalUrl && st.wordAiLocalModel), label: i18n().t('bg_ai_engine_local', st.wordAiLocalModel) }
        : engine === 'gemini'
          ? { engine, configured: Boolean(geminiKey), label: i18n().t('bg_ai_engine_gemini', st.wordAiGeminiModel) }
          : { engine, configured: false, label: i18n().t('bg_ai_engine_builtin') };
    } catch {
      // No extension context (scripts/test_word_ai.mjs) or extension reloaded
    }
  }
  let ready = loadConfig();
  globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && (changes.settings || changes.geminiKey)) ready = loadConfig();
  });
  const remote = () => cfg.engine !== 'builtin';

  // One request through the service worker -> the parsed JSON reply; throws on failure or abort.
  // An abort tells the service worker to cancel the request (a local model then stops working).
  async function remoteAsk(system, prompt, schema, signal) {
    const id = `${Date.now()}-${Math.random()}`;
    const reply = chrome.runtime.sendMessage({ type: 'LLM_ASK', id, system, prompt, schema });
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => {
        chrome.runtime.sendMessage({ type: 'LLM_ABORT', id }).catch(() => {});
        reject(new Error('aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const res = await Promise.race([reply, aborted]);
      if (!res?.ok) throw new Error(res?.error || 'AI engine unavailable');
      return res.json;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
  const PING_SCHEMA = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  // Smallest request: loads a local model (warm-up, benchmark), Settings "Test connection".
  const ping = () => remoteAsk('Answer in JSON.', 'Reply with {"ok": true}.', PING_SCHEMA);

  // ---------------------------------------------------------------- model

  const hasApi = () => remote() || typeof globalThis.LanguageModel !== 'undefined';
  const availability = async (opts) => {
    await ready;
    if (remote()) return cfg.configured ? 'available' : 'unavailable';
    try {
      return hasApi() ? await globalThis.LanguageModel.availability(opts) : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };

  // False when the model can't run on this device for these languages (downloadable counts as usable).
  const usable = async (lang, target) => (await availability(sessionOptions(lang, target))) !== 'unavailable';

  // One base session per declared language pair (the model load is the slow part: ~25 s the first time);
  // every query runs on a clone so it starts from the bare system prompt.
  const bases = new Map();
  const loaded = new Set(); // keys of bases whose create() resolved
  const baseKey = (lang, target, system = SYSTEM_PROMPT) => JSON.stringify([sessionOptions(lang, target), system]);
  function baseSession(lang, target, system = SYSTEM_PROMPT) {
    const key = baseKey(lang, target, system);
    if (!bases.has(key)) {
      const p = globalThis.LanguageModel.create({ ...sessionOptions(lang, target), initialPrompts: [{ role: 'system', content: system }] });
      p.then(() => loaded.add(key), () => bases.delete(key));
      bases.set(key, p);
    }
    return bases.get(key);
  }

  // Opt-in (setting wordAiWarmUp), once per page when captions show: loads the model so the first
  // lookup is fast. Never downloads (that needs a user gesture: the double-click does it). Gemini: nothing to load.
  let warmed = false;
  async function warmUp() {
    if (warmed || !hasApi()) return;
    warmed = true;
    if ((await availability(sessionOptions('en', 'en'))) !== 'available') return;
    if (cfg.engine === 'local') ping().catch(() => {});
    else if (!remote()) baseSession('en', 'en').catch(() => {});
  }

  // One prompt on a clone of the language pair's base session. onLoading(note) is called once the model
  // is known to be usable here, before the possibly slow load ('' when already loaded). Returns the
  // reply, or null when the model can't run on this device; throws on prompt failure or abort.
  // Local/Gemini: the parsed JSON reply instead, no load note.
  async function ask(lang, target, text, schema, { signal, onLoading, system = SYSTEM_PROMPT } = {}) {
    const avail = await availability(sessionOptions(lang, target));
    if (avail === 'unavailable' || signal?.aborted) return null;
    if (remote()) {
      onLoading?.('');
      return remoteAsk(system, text, schema, signal);
    }
    const key = baseKey(lang, target, system);
    onLoading?.(avail !== 'available' ? i18n().t('bg_ai_model_downloading') : loaded.has(key) ? '' : i18n().t('bg_ai_model_loading'));
    try {
      const s = await (await baseSession(lang, target, system)).clone({ signal });
      try {
        return await s.prompt(text, { responseConstraint: schema, signal });
      } finally {
        s.destroy();
      }
    } catch (err) {
      if (!signal?.aborted) {
        // e.g. session evicted: recreate next time
        bases.delete(key);
        loaded.delete(key);
      }
      throw err;
    }
  }

  const vars = ({ word, lemma, sentence, before, after, lang, target, dict }) => ({
    src: langName(lang), tgt: langName(target), sentence, word, lemma,
    before: str(before), after: str(after), dict: dictionaryText(dict)
  });

  // Live card: which dictionary meaning fits the line. The reordered result (picked entry first, marked
  // fits), or null: nothing to choose, model not usable here, bad answer or aborted.
  async function pick({ word, sentence, result, signal }, onLoading) {
    if (!needsPick(result)) return null;
    try {
      const v = vars({ word, sentence, lemma: result.entries[0].lemma, lang: result.lang, target: result.target });
      const reply = await ask(result.lang, result.target, pickPrompt({ ...v, candidates: candidatesText(result) }), pickSchema(result), { signal, onLoading });
      const next = reply == null || signal?.aborted ? result : applyPick(result, parse(reply));
      return next === result ? null : next;
    } catch {
      return null;
    }
  }

  // Which headword the clicked word belongs to in its line ("rufe" in "Ich rufe dich an": rufen or
  // anrufen), asked only when the rules weren't sure (result.ambiguous). The chosen headword, or null:
  // nothing to choose, model not usable here, bad answer or aborted.
  async function chooseUnit({ word, sentence, result, signal }, onLoading) {
    if (!result?.ambiguous || !result.unit) return null;
    const options = unitOptions(result);
    try {
      const text = choosePrompt({ src: langName(result.lang), sentence, word, options });
      const n = parse(await ask(result.lang, result.target, text, chooseSchema(options.length), { signal, onLoading, system: CHOOSE_SYSTEM_PROMPT }))?.choice;
      return Number.isInteger(n) && options[n - 1] && !signal?.aborted ? options[n - 1].headword : null;
    } catch {
      return null;
    }
  }

  // Full notes for a word in its line (card button, popup "Add AI notes"): the card's ai shape
  // ({ status: 'ready' | 'unavailable', experimental, ... ; error: the engine's message when it failed}),
  // or null when the model can't run here.
  // dict: the word's dictionary entry (optional), the notes' reference.
  async function explain({ word, lemma, sentence, before, after, lang, target, dict, signal }, onLoading) {
    const experimental = isExperimental(lang, target);
    try {
      const reply = await ask(lang, target, explainPrompt(vars({ word, lemma, sentence, before, after, lang, target, dict })), EXPLAIN_SCHEMA, { signal, onLoading });
      if (reply == null) return null;
      const ai = normalizeExplain(reply, sentence);
      return ai ? { ...ai, experimental } : { status: 'unavailable', experimental };
    } catch (err) {
      return { status: 'unavailable', experimental, error: String(err?.message || err) }; // shown by the Words page's "Add AI notes"
    }
  }

  // Natural target-language translation of one line (popup "Add AI notes", contexts without one); '' on failure.
  async function translateLine({ sentence, lang, target, signal }) {
    try {
      const reply = await ask(lang, target, translateLinePrompt(vars({ sentence, lang, target })), TRANSLATE_SCHEMA, { signal });
      return str(parse(reply)?.translation);
    } catch {
      return '';
    }
  }

  // Film/show name from a raw tab or player title (popup "Add AI notes"), once per distinct raw title.
  // '' when the model finds none; the raw title when the model can't run.
  const titles = new Map();
  function filmTitle(raw) {
    raw = String(raw || '').trim();
    if (!raw || !hasApi()) return Promise.resolve(raw);
    if (!titles.has(raw)) {
      titles.set(raw, (async () => {
        const opts = sessionOptions('en', 'en');
        if ((await availability(opts)) !== 'available') throw new Error('unavailable');
        if (remote()) return normalizeTitle(await remoteAsk(TITLE_SYSTEM_PROMPT, titlePrompt(raw), TITLE_SCHEMA), raw);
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

  // ---------------------------------------------------------------- "Test AI on this machine" (popup)

  // Fixed samples per source language: [clicked word, line, [[lemma, pos, 'sense; sense; ...'], ...]].
  const BENCH_SAMPLES = {
    en: [
      ['fired', 'He got fired after the meeting.', [['fire', 'verb', 'to shoot; to dismiss from a job; to bake pottery'], ['fired', 'adjective', 'baked']]],
      ['bank', 'We sat on the river bank all afternoon.', [['bank', 'noun', 'financial institution; edge of a river; supply']]],
      ['runs', 'She runs a small bakery downtown.', [['run', 'verb', 'to move quickly on foot; to manage; to operate']]]
    ],
    es: [
      ['banco', 'Nos sentamos en un banco del parque.', [['banco', 'noun', 'bank; bench; school of fish']]],
      ['coger', 'Voy a coger el autobús de las ocho.', [['coger', 'verb', 'to take; to catch; to grab']]],
      ['tiempo', 'Hace buen tiempo hoy.', [['tiempo', 'noun', 'time; weather; tempo']]]
    ],
    de: [
      ['Kohle', 'Hast du genug Kohle für das Konzert?', [['Kohle', 'noun', 'coal; charcoal; money']]],
      ['Bank', 'Er sitzt auf der Bank vor dem Haus.', [['Bank', 'noun', 'bank; bench']]],
      ['zieht', 'Es zieht hier, mach das Fenster zu.', [['ziehen', 'verb', 'to pull; to move house; to be draughty']]]
    ],
    fr: [
      ['temps', "Il fait beau temps aujourd'hui.", [['temps', 'noun', 'time; weather; tense']]],
      ['louer', 'On va louer une voiture pour le week-end.', [['louer', 'verb', 'to rent; to praise']]],
      ['glace', 'Je voudrais une glace à la vanille.', [['glace', 'noun', 'ice; ice cream; mirror']]]
    ],
    ja: [
      ['聞いて', '駅への道を聞いてもいいですか。', [['聞く', 'verb', 'to hear; to listen; to ask']]],
      ['かけて', '眼鏡をかけて新聞を読む。', [['掛ける', 'verb', 'to hang; to put on (glasses); to call']]],
      ['甘すぎる', 'このケーキは甘すぎる。', [['甘い', 'adjective', 'sweet; lenient; naive']]]
    ]
  };
  const benchSample = ([word, sentence, entries], lang, target) => ({
    word, sentence, lemma: entries[0][0],
    result: { word, lang, target, entries: entries.map(([lemma, pos, senses]) => ({ lemma, pos, translations: senses.split('; ').map((text) => ({ text })), definitions: [] })) }
  });

  // ponytail: verdict thresholds are first guesses until tuned on real machines: a pick under 2.5 s
  // feels live; background notes are fine while transcription loses at most 15 % and stays >= 2x real time.
  const BENCH_PICK_OK_MS = 2500;
  const BENCH_MAX_SLOWDOWN_PCT = 15;
  const BENCH_MIN_SPEED = 2; // SLOW_CHUNK_SPEED in the service worker
  const BENCH_IMPACT_MS = 20000; // each of the baseline and the AI-loaded transcription windows

  const median = (a) => {
    const v = a.filter(Number.isFinite).sort((x, y) => x - y);
    const m = v.length >> 1;
    return v.length ? (v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2) : null;
  };

  // Transcription speed (x real time) from the service worker's speedStats.recent samples ({ audioSec, ms, at }) in [from, to].
  function speedBetween(samples, from, to) {
    const inside = (samples || []).filter((x) => x.at >= from && x.at <= to && x.ms > 0 && x.audioSec > 0);
    if (inside.length < 2) return null;
    const audio = inside.reduce((n, x) => n + x.audioSec, 0);
    const ms = inside.reduce((n, x) => n + x.ms, 0);
    return { speed: (audio * 1000) / ms, chunks: inside.length };
  }

  function benchVerdicts(r) {
    const t = (key, ...subs) => i18n().t(key, ...subs);
    const pick = t(r.pickMs == null ? 'bg_bench_unavailable' : r.pickMs <= BENCH_PICK_OK_MS ? 'bg_bench_ok' : 'bg_bench_slow');
    const im = r.impact;
    const bg = !im
      ? t('bg_bench_not_measured')
      : im.slowdownPct > BENCH_MAX_SLOWDOWN_PCT || im.during < BENCH_MIN_SPEED
        ? t('bg_bench_not_recommended', Math.round(im.slowdownPct))
        : t('bg_bench_ok');
    return [
      t('bg_bench_pick', pick),
      t('bg_bench_bg_notes', bg),
      t('bg_bench_explain', r.explainMs == null ? t('bg_bench_unavailable') : t('bg_bench_seconds', Math.round(r.explainMs / 1000)))
    ];
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.info('[SubDat AI]', ...a);

  // Model load (local/Gemini: the first, tiny request), meaning pick (median of 3), explain (median of 2)
  // in the user's languages (en when unsupported) and, when speedSamples is given (subtitles running somewhere), the transcription
  // slowdown while explain prompts run back to back. progress(text) reports each step.
  async function benchmark({ lang, target, progress = () => {}, speedSamples = null } = {}) {
    const src = BENCH_SAMPLES[lang] ? lang : 'en';
    await ready;
    const tgt = remote() || SUPPORTED.has(target) ? target : 'en';
    const samples = BENCH_SAMPLES[src].map((x) => benchSample(x, src, tgt));
    const r = { at: new Date().toISOString(), engine: cfg.label, lang: src, target: tgt, availability: await availability(sessionOptions(src, tgt)), loadMs: null, pickMs: null, explainMs: null, impact: null, error: '' };
    const time = async (label, fn) => {
      const t0 = performance.now();
      await fn();
      const ms = Math.round(performance.now() - t0);
      log(label, ms, 'ms');
      return ms;
    };
    const pickOf = (x) => ask(src, tgt, pickPrompt({ ...vars({ ...x, lang: src, target: tgt }), candidates: candidatesText(x.result) }), pickSchema(x.result));
    const explainOf = (x) => ask(src, tgt, explainPrompt(vars({ ...x, lang: src, target: tgt })), EXPLAIN_SCHEMA);
    if (r.availability === 'unavailable') return { ...r, verdicts: benchVerdicts(r) };
    try {
      progress(i18n().t('bg_bench_loading'));
      r.loadMs = await time('model load', () => (remote() ? ping() : baseSession(src, tgt)));
      const picks = [];
      for (const [i, x] of samples.entries()) {
        progress(i18n().t('bg_bench_progress_pick', i + 1, samples.length));
        picks.push(await time('pick', () => pickOf(x)));
      }
      r.pickMs = median(picks);
      const explains = [];
      for (const [i, x] of samples.slice(0, 2).entries()) {
        progress(i18n().t('bg_bench_progress_explain', i + 1, 2));
        explains.push(await time('explain', () => explainOf(x)));
      }
      r.explainMs = median(explains);
      if (speedSamples) {
        progress(i18n().t('bg_bench_without_ai'));
        const t0 = Date.now();
        await sleep(BENCH_IMPACT_MS);
        const t1 = Date.now();
        const base = speedBetween(await speedSamples(), t0, t1);
        progress(i18n().t('bg_bench_with_ai'));
        for (let i = 0; Date.now() - t1 < BENCH_IMPACT_MS; i += 1) await time('explain under load', () => explainOf(samples[i % 2]));
        const during = speedBetween(await speedSamples(), t1, Date.now());
        if (base && during) {
          r.impact = { baseline: base.speed, during: during.speed, slowdownPct: Math.max(0, (1 - during.speed / base.speed) * 100) };
        }
      }
    } catch (err) {
      r.error = String(err?.message || err);
    }
    return { ...r, verdicts: benchVerdicts(r) };
  }

  globalThis.__subdatWordAi = {
    hasApi, usable, warmUp, chooseUnit, pick, explain, translateLine, filmTitle, benchmark, log, ping,
    engine: () => cfg, reload: () => (ready = loadConfig()), ready: () => ready,
    // pure, for scripts/test_word_ai.mjs
    sessionOptions, isExperimental, needsPick, candidatesText, dictionaryText, applyPick, unitOptions, choosePrompt, normalizeExplain, normalizeTitle,
    median, speedBetween, benchVerdicts, BENCH_SAMPLES,
    pickPrompt, explainPrompt, titlePrompt, SYSTEM_PROMPT, TITLE_SYSTEM_PROMPT, langName
  };
})();
