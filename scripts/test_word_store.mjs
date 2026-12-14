import assert from 'node:assert/strict';
const db = {};
globalThis.chrome = { storage: { local: {
  get: async (k) => ({ [k]: db[k] }),
  set: async (o) => Object.assign(db, structuredClone(o))
} } };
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
  filmTitle: 'La grande bellezza', time: 2533 };
const id1 = await S.saveWord(base);
const id2 = await S.saveWord({ ...base, translations: ['sprechen'], sentence: 'other' });
assert.equal(id1, id2);
let all = await S.listWords();
assert.equal(all.length, 1);
assert.deepEqual(all[0].translations, ['reden', 'sprechen']);
assert.equal(all[0].sentence, base.sentence);
await S.saveWord({ ...base, word: 'ciao', lemma: 'ciao', filmTitle: 'Other' });
all = await S.listWords();

const tsv = S.toAnkiTsv(all.slice(0, 1)).split('\n');
assert.deepEqual(tsv.slice(0, 3), ['#separator:tab', '#html:true', '#tags column:3']);
const cols = tsv[3].split('\t');
assert.equal(cols.length, 3);
assert.equal(cols[0], 'parlare<br>Ti <b>parlavo</b> &lt;proprio&gt; di questo.');
assert.equal(cols[1], 'imperfect of parlare<br>reden; sprechen<br><i>pronunciare parole</i>');
assert.equal(cols[2], 'La_grande_bellezza it-de');

const md = S.toMarkdown(all);
assert.ok(md.startsWith('# La grande bellezza\n\n## parlare\n- clicked: parlavo\n- form: imperfect of parlare\n- pos: verb\n- languages: it → de\n- translations: reden; sprechen\n- definition: pronunciare parole\n- context: "Ti parlavo <proprio>\tdi questo."\n- at: 00:42:13\n- saved: '));
assert.ok(md.includes('# Other\n\n## ciao\n'));
assert.ok(!/## ciao\n- clicked/.test(md) && !md.includes('- form:\n'));

await S.markExported([all[0].id], 'anki');
all = await S.listWords();
assert.equal(S.filterWords(all, { onlyNew: true, format: 'anki' }).length, 1);
assert.equal(S.filterWords(all, { onlyNew: true, format: 'md' }).length, 2);
assert.equal(S.filterWords(all, { film: 'Other' }).length, 1);
await S.deleteWord(all[0].id);
assert.equal((await S.listWords()).length, 1);
console.log('word-store ok');
