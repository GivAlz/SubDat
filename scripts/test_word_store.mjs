import assert from 'node:assert/strict';
const db = {};
globalThis.chrome = { storage: { local: {
  get: async (k) => Object.fromEntries([k].flat().map((x) => [x, db[x]])),
  set: async (o) => Object.assign(db, structuredClone(o)),
  remove: async (ks) => [ks].flat().forEach((x) => delete db[x])
} } };
// Export text comes from the English messages.json, as in the extension.
await import('../extension/i18n.js');
const { readFileSync } = await import('node:fs');
globalThis.__subdatI18n.useMessages(JSON.parse(readFileSync(new URL('../extension/_locales/en/messages.json', import.meta.url), 'utf8')));
const S = await import('../extension/background/word-store.js');

const c = S.cleanFilmTitle;
assert.equal(c('(3) La grande bellezza - Netflix', 'k'), 'La grande bellezza');
assert.equal(c('Watch Dark | Netflix', 'k'), 'Dark');
assert.equal(c('Netflix', 'nf:1'), 'nf:1');
assert.equal(c('Some Video - YouTube', 'k'), 'Some Video');
assert.equal(c('Prime Video: The Boys', 'k'), 'The Boys');
assert.equal(c('Amazon.com: The Boys', 'k'), 'The Boys');
assert.equal(c('The Boys | Prime Video', 'k'), 'The Boys');
assert.equal(c('Disney+ | Andor', 'k'), 'Andor');
assert.equal(c('Watch Andor | Disney+', 'k'), 'Andor');
assert.equal(c('', 'key'), 'key');

const base = { word: 'parlavo', lemma: 'parlare', pos: 'verb', formNote: 'imperfect of parlare', lang: 'it', target: 'de',
  translations: ['reden'], definitions: ['pronunciare parole'], sentence: 'Ti parlavo <proprio>\tdi questo.',
  filmTitle: 'La grande bellezza', filmKey: 'nf:9', time: 2533 };

// Old entries (one sentence/film each) read as forms + one context.
const old = S.migrate({ id: 'w0', word: 'parlo', lemma: 'parlare', sentence: 'Parlo.', time: 3, filmKey: 'k', filmTitle: 'F', savedAt: 'x', ai: { lineTranslation: 'I speak.' } });
assert.deepEqual([old.forms, old.contexts], [['parlo'], [{ word: 'parlo', sentence: 'Parlo.', lineTranslation: 'I speak.', time: 3, filmKey: 'k', filmTitle: 'F', savedAt: 'x' }]]);
assert.equal(old.sentence, undefined);

// Same lemma again: new context (same sentence+film deduped), forms case-insensitive, translations merged.
const id1 = await S.saveWord(base);
const id2 = await S.saveWord({ ...base, word: 'Parlavo', translations: ['sprechen'], sentence: 'Ne parlo spesso.', time: 10 });
await S.saveWord({ ...base, word: 'parlo', sentence: 'Ne parlo spesso.', time: 99 });
await S.saveWord({ ...base, sentence: 'Parlavamo ieri.', filmTitle: 'Other film', filmKey: 'nf:2', time: 5 });
assert.equal(id1, id2);
let all = await S.listWords();
assert.equal(all.length, 1);
assert.deepEqual(all[0].translations, ['reden', 'sprechen']);
assert.deepEqual(all[0].forms, ['parlavo', 'parlo']);
assert.deepEqual(all[0].contexts.map((c) => [c.sentence, c.time]), [[base.sentence, 2533], ['Ne parlo spesso.', 10], ['Parlavamo ieri.', 5]]);
assert.deepEqual(S.filmsOf(all[0]), ['La grande bellezza', 'Other film']);
await S.saveWord({ ...base, word: 'ciao', lemma: 'ciao', filmTitle: 'Other', filmKey: 'nf:3', sentence: 'Ciao!' });
all = await S.listWords();
assert.equal(S.filterWords(all, { film: 'Other film' }).length, 1);
assert.equal(S.filterWords(all, { film: 'Other' }).length, 1);
await S.saveWord({ ...base, word: 'Haus', lemma: 'Haus', lang: 'de', filmTitle: 'Other', filmKey: 'nf:3', sentence: 'Das Haus.' });
all = await S.listWords();
assert.deepEqual(S.filterWords(all, { lang: 'de' }).map((e) => e.lemma), ['Haus']);
assert.deepEqual(S.filterWords(all, { film: 'Other', lang: 'it' }).map((e) => e.lemma), ['ciao']);
assert.equal(S.filterWords(all, { lang: 'fr' }).length, 0);
await S.deleteWord(all.at(-1).id);
all = await S.listWords();

// AI notes: fill ai (lemma/pos stripped) + the explained context's line translation; ready notes stay.
const ai = { status: 'ready', lineTranslation: 'I was talking about this.', lineVariations: ['Ti stavo parlando di questo.'],
  explanation: 'Imperfect: ongoing action.', usageNote: 'Common meaning.',
  examples: [{ text: 'Parlavo con lui.', translation: 'I was talking to him.' }, { text: 'Ne parlavo ieri.', translation: '' }],
  commonExamples: [], related: [{ text: 'chiacchierare', gloss: 'to chat' }, 'dire'], pitfalls: ['not "parlato"'], lemma: 'parlare', pos: 'verb' };
assert.equal(await S.applyAiNotes(id1, ai, base.sentence), id1);
assert.equal(await S.applyAiNotes(id1, { ...ai, explanation: 'other' }, 'nope'), id1);
await S.setContextTranslation(id1, 'Parlavamo ieri.', 'We talked yesterday.');
await S.setContextTranslation(id1, 'Parlavamo ieri.', 'ignored');
all = await S.listWords();
assert.equal(all[0].ai.explanation, 'Imperfect: ongoing action.');
assert.equal(all[0].ai.lemma, undefined);
assert.deepEqual(all[0].contexts.map((c) => c.lineTranslation), ['I was talking about this.', '', 'We talked yesterday.']);

// Anki: one row; front = most recent context; back = notes + up to 3 other contexts.
const tsv = S.toAnkiTsv(all.slice(0, 1)).split('\n');
assert.deepEqual(tsv.slice(0, 3), ['#separator:tab', '#html:true', '#tags column:3']);
const cols = tsv[3].split('\t');
assert.equal(cols.length, 3);
assert.equal(cols[0], 'parlare<br>Parlavamo ieri.', 'clicked form not in the line: nothing bolded');
assert.equal(cols[1], '<i>verb</i><br>imperfect of parlare<br>reden; sprechen<br><i>pronunciare parole</i><br>We talked yesterday.<br>Common meaning.'
  + '<br>Parlavo con lui. — I was talking to him.<br>Ne parlavo ieri.<br>Ne parlo spesso.<br>Ti parlavo &lt;proprio&gt; di questo. — I was talking about this.');
assert.equal(cols[2], 'Other_film it-de');
const front = S.toAnkiTsv([{ ...all[0], contexts: all[0].contexts.slice(0, 1) }]).split('\n')[3].split('\t')[0];
assert.equal(front, 'parlare<br>Ti <b>parlavo</b> &lt;proprio&gt; di questo.');

// Markdown: a title, then one card per word (most recent context), sections only when filled.
const md = S.toMarkdown(all);
assert.ok(md.startsWith('# Saved words\n\n## parlare\n*verb* · *from* **parlavo**, **parlo** *(imperfect)*\n\n'
  + '> "Parlavamo ieri."\n\n*We talked yesterday.*\n*Più naturale:* Ti stavo parlando di questo.\n`00:00:05` · Other film · saved '), md);
assert.ok(md.includes('### Meaning here\n**reden, sprechen**\nImperfect: ongoing action.\nCommon meaning.\n\n'
  + '### Examples\n- **Parlavo** con lui. → *I was talking to him.*\n- Ne **parlavo** ieri.\n\n'
  + '### Watch out\nnot "parlato"\n\n### Related\n*chiacchierare* (to chat) · *dire*\n\n'
  + '### Also seen\n- "Ne parlo spesso." `00:00:10` · La grande bellezza\n'
  + '- "Ti **parlavo** <proprio> di questo." → *I was talking about this.* `00:42:13` · La grande bellezza\n'), md);
assert.ok(md.includes('\n---\n\n## ciao\n') && md.includes('> "**Ciao**!"'), md);
assert.ok(!md.includes('### Other meanings') && !md.split('## ciao')[0].includes('pronunciare'), 'empty sections omitted; definition only without AI notes');
const mdOne = S.toMarkdown(all, { film: 'Other film' });
assert.ok(mdOne.startsWith('# Other film\n\n## parlare\n') && !mdOne.includes('ciao') && !mdOne.includes('Also seen') && !mdOne.includes('· Other film'), mdOne);
const plain = S.toMarkdown([{ ...all[0], ai: null, definitions: ['definizione mancante', 'pronunciare parole'] }], { film: 'Other film' });
assert.ok(plain.includes('### Meaning here\n**reden, sprechen**\npronunciare parole\n'), plain);
const noted = S.toMarkdown([{ ...all[0], ai: { ...ai, meaning: 'to talk', frequency: 'common',
  otherMeanings: [{ translation: 'to speak', note: 'formal.', example: 'parlare in pubblico' }, { translation: 'to tell', note: '', example: '' }],
  examples: [{ text: 'Ne **parlavamo** già.', translation: 'x' }, { text: 'Parlarono.', translation: 'y' }] } }], { film: 'Other film' });
assert.ok(noted.includes('### Meaning here\n**to talk** (common usage)\n'), noted);
assert.ok(noted.includes('### Other meanings\n- **to speak**, formal. *parlare in pubblico*\n- **to tell**.\n'), noted);
assert.ok(noted.includes('- Ne **parlavamo** già. → *x*\n- **Parlarono**. → *y*\n'), 'model bold kept; stem fallback');
assert.ok(S.toMarkdown([{ ...all[0], lemma: 'anrufen', kind: 'separable' }]).includes('## anrufen\n*separable verb* · *from*'));
assert.ok(S.toMarkdown([{ ...all[0], pos: 'adj' }]).includes('*adjective*'));

// Dictionary grammar: German/Dutch nouns get their article; gender and the key forms follow the part of speech.
const haus = { ...all[0], lemma: 'Haus', lang: 'de', pos: 'noun', kind: undefined, formNote: '',
  grammar: { gender: ['n'], forms: [['gen', 'Hauses'], ['pl', 'Häuser']] } };
assert.equal(S.headword(haus), 'das Haus');
assert.equal(S.headword({ ...haus, grammar: { gender: ['m', 'n'], forms: [] } }), 'der/das Haus');
assert.equal(S.headword({ ...haus, lang: 'it' }), 'Haus', 'no article outside de/nl');
assert.equal(S.headword({ ...haus, grammar: null }), 'Haus');
assert.ok(S.toMarkdown([haus]).includes('## das Haus\n*noun, neuter* · gen. Hauses, pl. Häuser'));
assert.ok(S.toAnkiTsv([haus]).split('\n')[3].startsWith('das Haus<br>'));
assert.ok(S.toAnkiTsv([haus]).split('\n')[3].split('\t')[1].startsWith('<i>noun, neuter</i> · gen. Hauses, pl. Häuser<br>'));
assert.equal(S.grammarText({ pos: 'noun', grammar: { gender: ['pl'], forms: [] } }).head, 'noun, plural only');
assert.equal(S.grammarText({ pos: 'verb', grammar: { gender: [], forms: [['pp', 'angerufen'], ['aux', 'haben']] } }).forms, 'p.p. angerufen, aux. haben');
{
  // fillGrammar: only entries never looked up; a failed lookup stays absent for the next export.
  const gid = await S.saveWord({ ...base, word: 'Haus', lemma: 'Haus', lang: 'de', pos: 'noun', sentence: 'Das Haus.' });
  const nid = await S.saveWord({ ...base, word: 'Tisch', lemma: 'Tisch', lang: 'de', pos: 'noun', sentence: 'Der Tisch.', grammar: null });
  const asked = [];
  const lookup = async ({ lemma }) => {
    asked.push(lemma);
    if (lemma === 'Haus') return haus.grammar;
    throw new Error('offline');
  };
  assert.equal(await S.fillGrammar([gid, nid, id1], lookup), 1);
  assert.deepEqual(asked.sort(), ['Haus', 'parlare']);
  const after = await S.listWords();
  assert.deepEqual(after.find((e) => e.id === gid).grammar, haus.grammar);
  assert.equal(after.find((e) => e.id === nid).grammar, null);
  assert.equal(after.find((e) => e.id === id1).grammar, undefined);
  await S.deleteWord(gid);
  await S.deleteWord(nid);
}

// Dictionary had no entry: the model's lemma re-keys it, merged into the existing entry.
const lone = await S.saveWord({ word: 'parlavamo', lemmaSource: 'none', lang: 'it', target: 'de', sentence: 'Ne parlavamo.', filmKey: 'nf:9', filmTitle: 'La grande bellezza' });
assert.equal((await S.listWords()).find((e) => e.id === lone).lemma, 'parlavamo');
assert.equal(await S.applyAiNotes(lone, { ...ai, lineTranslation: 'We talked about it.' }, 'Ne parlavamo.'), id1);
all = await S.listWords();
assert.equal(all.length, 2);
assert.deepEqual(all[0].forms, ['parlavo', 'parlo', 'parlavamo']);
assert.equal(all[0].contexts.at(-1).lineTranslation, 'We talked about it.');
const lone2 = await S.saveWord({ word: 'ciaone', lemmaSource: 'none', lang: 'it', target: 'de', sentence: 'Ciaone!' });
assert.equal(await S.applyAiNotes(lone2, { ...ai, lemma: 'ciaone' }), lone2);
assert.equal(await S.applyAiNotes(lone2, { ...ai, lemma: 'x' }), lone2);
let e2 = (await S.listWords()).find((e) => e.id === lone2);
assert.deepEqual([e2.lemma, e2.lemmaSource], ['ciaone', 'ai'], 'same lemma: only marked; asked once');
const lone3 = await S.saveWord({ word: 'mangiavo', lemmaSource: 'none', lang: 'it', target: 'de', sentence: 'Mangiavo.' });
await S.applyAiNotes(lone3, { ...ai, lemma: 'mangiare', pos: 'verb' });
e2 = (await S.listWords()).find((e) => e.id === lone3);
assert.deepEqual([e2.lemma, e2.pos, e2.lemmaSource], ['mangiare', 'verb', 'ai']);
for (const id of [lone2, lone3]) await S.deleteWord(id);

// Film title: every context with that filmKey.
await S.setFilmTitle('nf:9', 'Grande bellezza');
all = await S.listWords();
assert.deepEqual(all[0].contexts.map((c) => c.filmTitle), ['Grande bellezza', 'Grande bellezza', 'Other film', 'Grande bellezza']);

await S.markExported([all[0].id], 'anki');
all = await S.listWords();
assert.equal(S.filterWords(all, { onlyNew: true, format: 'anki' }).length, 1);
assert.equal(S.filterWords(all, { onlyNew: true, format: 'md' }).length, 2);
await S.deleteWord(all[0].id);
assert.equal((await S.listWords()).length, 1);
// Concurrent writes (popup + overlay + background notes): serialized, nothing lost. The fake storage
// yields between get and set, so unserialized read-modify-writes would overwrite each other here.
const yieldingGet = globalThis.chrome.storage.local.get; // like real storage: copies, after a delay
const yieldingSet = globalThis.chrome.storage.local.set;
const later = () => new Promise((r) => setTimeout(r, 5));
globalThis.chrome.storage.local.get = async (k) => { await later(); return structuredClone(await yieldingGet(k)); };
globalThis.chrome.storage.local.set = async (o) => { await later(); return yieldingSet(o); };
const target = (await S.listWords())[0];
const [a1, a2, n] = await Promise.all([
  S.saveWord({ ...base, word: 'uno', lemma: 'uno', sentence: 'Uno.' }),
  S.saveWord({ ...base, word: 'due', lemma: 'due', sentence: 'Due.' }),
  S.applyAiNotes(target.id, { ...ai, explanation: 'concurrent' }, target.contexts[0].sentence)
]);
all = await S.listWords();
assert.ok(all.some((e) => e.id === a1) && all.some((e) => e.id === a2), 'both saves kept');
assert.equal(all.find((e) => e.id === n).ai.explanation, 'concurrent', 'notes kept');
assert.equal(all.length, 3);
await assert.rejects(S.saveWord(null)); // a failing write doesn't block the chain
assert.equal(await S.saveWord({ ...base, word: 'tre', lemma: 'tre', sentence: 'Tre.' }) != null, true);

// Titles: collection guess, image candidates, review.
const g = S.guessCollection;
assert.equal(g('Dark S1E3'), 'Dark');
assert.equal(g('Dark S1:E3 Secrets'), 'Dark');
assert.equal(g('Il commissario Montalbano - Episodio 4'), 'Il commissario Montalbano');
assert.equal(g('Montalbano, Puntata 2'), 'Montalbano');
assert.equal(g('Friends 2x05'), 'Friends');
assert.equal(g('Babylon Berlin – Folge 7'), 'Babylon Berlin');
assert.equal(g('La casa de papel: Temporada 1'), 'La casa de papel');
assert.equal(g('La grande bellezza'), '', 'a film');
assert.equal(g('Easy Italian 112 · Roman street food'), '', 'a numbered video is no episode');
assert.equal(g('Episode 3'), '', 'nothing before the marker');
assert.equal(S.filmIdOf({ filmKey: 'nf:1', filmTitle: 'X' }), 'nf:1');
assert.equal(S.filmIdOf({ filmKey: '', filmTitle: 'X' }), 'X');

const jpg = (n) => `data:image/jpeg;base64,${n}`;
await S.noteFilm('nf:7', { frames: [jpg(1), jpg(2), 'javascript:alert(1)'], pageImage: 'https://img/x.jpg', cap: 5 });
let films = await S.listFilms();
assert.deepEqual(films['nf:7'].frames, [jpg(1), jpg(2)], 'only image data URLs');
assert.equal(films['nf:7'].reviewed, false);
await S.noteFilm('nf:7', { frames: [jpg(2), jpg(3), jpg(4), jpg(5), jpg(6)], cap: 5 }); // a later save: union, cut to cap
films = await S.listFilms();
assert.equal(films['nf:7'].frames.length, 5);
assert.equal(new Set(films['nf:7'].frames).size, 5);
assert.equal(films['nf:7'].pageImage, 'https://img/x.jpg', 'kept when a save has none');
const kept = films['nf:7'].frames;
await S.updateFilm('nf:7', { reviewed: true });
films = await S.listFilms();
assert.equal(films['nf:7'].image, kept[0], 'default image: the first candidate');
assert.deepEqual(films['nf:7'].frames, [], 'other candidates dropped');
await S.noteFilm('nf:7', { frames: [jpg(9)] });
assert.deepEqual((await S.listFilms())['nf:7'].frames, [], 'no new candidates once reviewed');
await S.updateFilm('nf:8', { collection: ' Dark ', image: '' });
films = await S.listFilms();
assert.equal(films['nf:8'].collection, 'Dark');
assert.equal(films['nf:8'].image, '', 'generated');
await S.updateFilm('nf:8', { collection: null });
assert.equal('collection' in (await S.listFilms())['nf:8'], false, 'back to the guess');

// A page image on two titles is generic: not a fallback; an image already picked stays.
const fl = {
  a: { frames: [], pageImage: 'https://site/logo.png' },
  b: { frames: [], pageImage: 'https://site/logo.png' },
  c: { frames: [], pageImage: 'https://site/show.jpg' },
  d: { frames: [jpg(1)], pageImage: 'https://site/other.jpg' },
  e: { frames: [], pageImage: 'https://site/logo.png', image: 'https://site/logo.png' }
};
const gen = S.genericPageImages(fl);
assert.deepEqual([...gen], ['https://site/logo.png']);
assert.equal(S.filmImage(fl.a, gen), '', 'generic: the generated poster');
assert.equal(S.filmImage(fl.c, gen), 'https://site/show.jpg', 'its own page image');
assert.equal(S.filmImage(fl.d, gen), jpg(1), 'frames first');
assert.equal(S.filmImage(fl.e, gen), 'https://site/logo.png', 'picked by the user');
assert.equal(S.filmImage(undefined), '');

// Markdown of a collection: contexts picked by a test, heading given.
const two = { ...all[0], contexts: [{ ...all[0].contexts[0], filmKey: 'a', filmTitle: 'Dark S1E1', sentence: 'Uno.' },
  { ...all[0].contexts[0], filmKey: 'b', filmTitle: 'Other', sentence: 'Due.' }] };
const mdColl = S.toMarkdown([two], { film: (c) => c.filmKey === 'a', title: 'Dark' });
assert.ok(mdColl.startsWith('# Dark\n') && mdColl.includes('Uno.') && !mdColl.includes('Due.'), mdColl);
// Frames of a lookup: own storage key on the context it landed on; a re-save of that line keeps the first;
// picked one goes under the line in Markdown when given; deleting the word drops the key.
const shot = (n) => `data:image/jpeg;base64,S${n}`;
const fid = await S.saveWord({ ...base, word: 'pomodoro', lemma: 'pomodoro', sentence: 'Un pomodoro.', frames: [shot(1), shot(2), 'javascript:x', shot(3), shot(4)] });
await S.saveWord({ ...base, word: 'pomodoro', lemma: 'pomodoro', sentence: 'Un pomodoro.', frames: [shot(9)] });
let pw = (await S.listWords()).find((w) => w.id === fid);
const fk = pw.contexts[0].frameKey;
assert.equal(pw.contexts.length, 1);
assert.deepEqual(db[fk], [shot(1), shot(2), shot(3)]);
assert.equal(pw.frames, undefined, 'not an entry field');
assert.ok(!S.toMarkdown([pw], { frames: db }).includes('!['), 'not picked: no picture');
await S.pickWordFrame(fk, 1);
await S.pickWordFrame(fk, 7); // ignored
pw = (await S.listWords()).find((w) => w.id === fid);
assert.equal(pw.contexts[0].frame, 1);
assert.ok(S.toMarkdown([pw], { frames: { [fk]: db[fk] } }).includes(`> "Un **pomodoro**."\n\n![](${shot(2)})\n`));
assert.ok(!S.toMarkdown([pw]).includes('!['), 'pictures off');
await S.pickWordFrame(fk, -1);
assert.ok(!S.toMarkdown([(await S.listWords()).find((w) => w.id === fid)], { frames: db }).includes('!['), 'none');

// addWordFrame: appends to existing frameKey, selects it, and pickWordFrame can select indices >= 3.
const up1 = 'data:image/jpeg;base64,UPLOADED1';
assert.equal(await S.addWordFrame(fid, 0, 'javascript:alert(1)'), null, 'rejects non-image data URLs');
const res1 = await S.addWordFrame(fid, fk, up1);
assert.deepEqual(res1, { frameKey: fk, frame: 3 });
assert.deepEqual(db[fk], [shot(1), shot(2), shot(3), up1]);
pw = (await S.listWords()).find((w) => w.id === fid);
assert.equal(pw.contexts[0].frame, 3);
await S.pickWordFrame(fk, 0);
await S.pickWordFrame(fk, 3);
assert.equal((await S.listWords()).find((w) => w.id === fid).contexts[0].frame, 3);

// addWordFrame without an existing frameKey (e.g. radio/audio-only): allocates frameKey and selects index 0.
const radioId = await S.saveWord({ ...base, word: 'radio', lemma: 'radio', sentence: 'Alla radio.' });
const up2 = 'data:image/png;base64,UPLOADED2';
const res2 = await S.addWordFrame(radioId, 0, up2);
assert.ok(res2 && res2.frameKey.startsWith('wf_') && res2.frame === 0);
assert.deepEqual(db[res2.frameKey], [up2]);
const rw = (await S.listWords()).find((w) => w.id === radioId);
assert.equal(rw.contexts[0].frameKey, res2.frameKey);
assert.equal(rw.contexts[0].frame, 0);
assert.ok(S.toMarkdown([rw], { frames: db }).includes(`![](${up2})`));
await S.deleteWord(radioId);
assert.equal(db[res2.frameKey], undefined);

await S.deleteWord(fid);
assert.equal(db[fk], undefined);

// Export headings and labels follow the interface language.
globalThis.__subdatI18n.useMessages({ export_saved_words: { message: 'Parole salvate' }, export_pos_verb: { message: 'verbo' } }, 'it');
const mdIt = S.toMarkdown(all);
assert.ok(mdIt.startsWith('# Parole salvate\n\n## ') && mdIt.includes('\n*verbo* · '), mdIt);
console.log('word-store ok');
