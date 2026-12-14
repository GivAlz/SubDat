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

// ai: saved first without (AI still running), then re-saved with it -> filled; never overwritten.
const ai = { status: 'ready', lineTranslation: 'I was talking about this.', lineVariations: ['Ti stavo parlando di questo.'],
  explanation: 'Imperfect: ongoing action.', usageNote: 'Common meaning.',
  examples: [{ text: 'Parlavo con lui.', translation: 'I was talking to him.' }, { text: 'Ne parlavo ieri.', translation: '' }],
  commonExamples: [], related: [{ text: 'chiacchierare', gloss: 'to chat' }, 'dire'], pitfalls: ['not "parlato"'] };
await S.saveWord({ ...base, ai });
await S.saveWord({ ...base, ai: { ...ai, lineTranslation: 'other' } });
all = await S.listWords();
assert.equal(all[0].ai.lineTranslation, 'I was talking about this.');
const back = S.toAnkiTsv([all[0]]).split('\n')[3].split('\t')[1];
assert.equal(back, 'imperfect of parlare<br>reden; sprechen<br><i>pronunciare parole</i><br>I was talking about this.'
  + '<br>Common meaning.<br>Parlavo con lui. — I was talking to him.<br>Ne parlavo ieri.');
const md2 = S.toMarkdown([all[0]]);
assert.ok(md2.includes('- definition: pronunciare parole\n- line translation: I was talking about this.\n'
  + '- better wording: Ti stavo parlando di questo.\n- explanation: Imperfect: ongoing action.\n- usage: Common meaning.\n'
  + '- examples: Parlavo con lui. — I was talking to him.; Ne parlavo ieri.\n- related: chiacchierare — to chat; dire\n'
  + '- pitfalls: not "parlato"\n- context:'), md2);
assert.ok(!md2.includes('common meaning examples'));
assert.ok(S.toMarkdown([{ ...all[0], ai: { related: ['old', 'strings'] } }]).includes('- related: old; strings\n'));

await S.markExported([all[0].id], 'anki');
all = await S.listWords();
assert.equal(S.filterWords(all, { onlyNew: true, format: 'anki' }).length, 1);
assert.equal(S.filterWords(all, { onlyNew: true, format: 'md' }).length, 2);
assert.equal(S.filterWords(all, { film: 'Other' }).length, 1);
await S.deleteWord(all[0].id);
assert.equal((await S.listWords()).length, 1);
console.log('word-store ok');
