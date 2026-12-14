/**
 * Multi-word units a clicked subtitle word may belong to, from fixed rules on its line:
 *   de/nl separable verbs   "Ich rufe dich morgen an." rufe|an -> anrufen
 *   en phrasal verbs        "She gave up smoking." gave|up -> give up
 *   it/es/fr pronominal     "Me ne vado." -> andarsene, "No me di cuenta." -> darse cuenta, "Je m'en vais." -> s'en aller
 * Only candidates the dictionary has survive (exists). strong: sure enough to win without the AI —
 * a separable particle closing the clause, a phrasal particle right after the verb, an agreeing pronoun.
 */

const set = (s) => new Set(s.split(' '));
const PARTICLES = {
  de: set('an auf aus ab bei ein mit nach vor vorbei weg zu zurück zusammen los fest fort her hin heraus herein hinaus herauf herunter hinein hinunter herum heran um weiter durch über unter wieder heim nieder teil statt hoch entgegen voran voraus'),
  nl: set('op aan af uit in mee na terug toe door over weg voor bij om neer samen vast los thuis tegen achter rond'),
  en: set('up out off on in down away back over into through forward around about along to for with after across by apart ahead behind')
};
// A pronominal adverb may follow the particle at the clause end: "Hör endlich auf damit!"
const TRAILER = {
  de: /^(?:da|dar|wo|wor)(?:mit|auf|an|bei|von|zu|für|über|um|aus|nach|in|unter|vor|durch|gegen)$/i,
  nl: /^(?:er|daar|waar)(?:mee|op|aan|over|in|uit|door|voor|bij|naar|van|om|af)$/i
};
// Reflexive pronoun -> the persons ('1s' first-person singular ... '3p') of verbs it goes with.
const S1 = ['1s'], S2 = ['2s'], S3 = ['3s', '3p'], P1 = ['1p'], P2 = ['2p'];
const PRONOUN = {
  it: { mi: S1, me: S1, ti: S2, te: S2, si: S3, se: S3, ci: P1, ce: P1, vi: P2, ve: P2 },
  es: { me: S1, te: S2, se: S3, nos: P1, os: P2 },
  fr: { me: S1, "m'": S1, te: S2, "t'": S2, se: S3, "s'": S3, nous: P1, vous: P2 }
};
const MAX_CANDIDATES = 8;
const MAX_VERB_LOOKUPS = 4; // clicked particle: earlier words whose lemma is looked up

const lc = (s) => s.toLowerCase();

// Words of a sentence with their clause number (clauses end at , ; : . ! ? …). Italian and French
// split after an elision apostrophe ("m'en" -> m', en).
export function tokenize(sentence, lang) {
  const word = lang === 'it' || lang === 'fr' ? "[\\p{L}\\p{M}\\p{N}]+(?:'(?=\\p{L}))?" : "[\\p{L}\\p{M}\\p{N}]+(?:'\\p{L}+)*";
  const out = [];
  let clause = 0;
  for (const [m] of String(sentence).normalize('NFC').replace(/[’ʼ]/g, "'").matchAll(new RegExp(`${word}|[,;:.!?…]`, 'gu'))) {
    if (/^[,;:.!?…]$/.test(m)) clause += out.length && out.at(-1).clause === clause ? 1 : 0;
    else out.push({ w: m, lw: lc(m), clause, k: out.length });
  }
  return out;
}

// German/Dutch: the clause's last word (past a trailing "damit") when it is a particle; the
// sentence's last clause when it is that particle alone (", an?") belongs to the first clause.
async function separable(toks, i, verbs, lang) {
  const P = PARTICLES[lang];
  const inClause = (c) => toks.filter((t) => t.clause === c);
  const endParticle = (c) => {
    const ws = inClause(c);
    let j = ws.length - 1;
    while (j > 0 && TRAILER[lang].test(ws[j].w)) j--;
    return P.has(ws[j]?.lw) ? ws[j] : null;
  };
  const last = toks.at(-1).clause;
  const lone = last > 0 && inClause(last).length === 1 ? endParticle(last) : null;
  const closing = (c) => [endParticle(c), c === 0 && lone].filter(Boolean);
  const unit = (p, lemma, strong) => ({ headword: p.lw + lemma, kind: 'separable', strong });
  const t = toks[i];
  if (P.has(t.lw)) { // clicked the particle: the verb is one of the first words of its clause
    const strong = endParticle(t.clause) === t;
    const ws = inClause(t === lone ? 0 : t.clause).filter((x) => x.k < i).slice(0, MAX_VERB_LOOKUPS);
    const lemmas = await Promise.all(ws.map((x) => verbs(x.k)));
    return lemmas.flat().map(({ lemma }) => unit(t, lemma, strong));
  }
  const ends = closing(t.clause).filter((p) => p.k > i);
  const others = inClause(t.clause).filter((x) => x.k > i && P.has(x.lw) && !ends.includes(x));
  return (await verbs(i)).flatMap(({ lemma }) => [
    ...ends.map((p) => unit(p, lemma, true)),
    ...others.map((p) => unit(p, lemma, false))
  ]);
}

// English: verb + the 1-2 particles right after it (strong), or a particle 2-3 words on
// ("gave it up", weak). A clicked particle looks for its verb among the 3 words before it.
async function phrasal(toks, i, verbs) {
  const isP = (k, c) => toks[k]?.clause === c && PARTICLES.en.has(toks[k].lw);
  const from = async (v) => {
    const c = toks[v].clause;
    const spans = [];
    for (let n = 1; n <= 2 && isP(v + n, c); n++) spans.push({ a: v + 1, b: v + n, strong: true });
    if (!isP(v + 1, c)) {
      for (let p = v + 2; p <= v + 3; p++) {
        if (!isP(p, c)) continue;
        spans.push({ a: p, b: p, strong: false });
        if (isP(p + 1, c)) spans.push({ a: p, b: p + 1, strong: false });
      }
    }
    const reach = spans.filter((s) => v === i || (s.a <= i && i <= s.b));
    if (!reach.length) return [];
    return (await verbs(v)).flatMap(({ lemma }) => reach.map((s) => ({
      headword: [lemma, ...toks.slice(s.a, s.b + 1).map((x) => x.lw)].join(' '), kind: 'phrasal', strong: s.strong
    })));
  };
  if (!PARTICLES.en.has(toks[i].lw)) return from(i);
  const vs = [i - 1, i - 2, i - 3].filter((v) => v >= 0 && toks[v].clause === toks[i].clause);
  return (await Promise.all(vs.map(from))).flat();
}

// Italian/Spanish/French: a reflexive pronoun (cluster) right before the verb, agreeing with it.
async function pronominal(toks, i, verbs, lang) {
  const PR = (x) => (Object.hasOwn(PRONOUN[lang], x) ? PRONOUN[lang][x] : null);
  const w = (k) => (toks[k]?.clause === toks[i].clause ? toks[k].lw : '');
  const [a, b, c, next] = [w(i - 1), w(i - 2), w(i - 3), w(i + 1)];
  const out = [];
  for (const { lemma, persons } of await verbs(i)) {
    const add = (headword, pron) => {
      if (!pron || !persons.length || PR(pron).some((x) => persons.includes(x))) out.push({ headword, kind: 'pronominal', strong: true });
    };
    if (lang === 'it') {
      const stem = lemma.replace(/e$/, ''); // andare -> andar(sene)
      if (a === 'ne' && PR(b)) add(`${stem}sene`, b);
      if (a === 'la' && b === 'ce') add(`${stem}cela`); // ce la faccio -> farcela
      else if (a === 'la' && PR(b)) add(`${stem}sela`, b); // me la cavo -> cavarsela
      if (PR(a)) add(`${stem}si`, a);
      if (a === 'ci') add(`${stem}ci`); // ci vuole -> volerci
    } else if (lang === 'es' && PR(a)) {
      add(`${lemma}se`, a);
      if (next) add(`${lemma}se ${next}`, a); // me di cuenta -> darse cuenta
    } else if (lang === 'fr') {
      const refl = (x, before) => PR(x) && ((x !== 'nous' && x !== 'vous') || before === x); // "nous nous", not subject "nous"
      const se = /^[aeiouhéèêâîôû]/.test(lemma) ? "s'" : 'se ';
      if (a === 'en' && refl(b, c)) add(`s'en ${lemma}`, b);
      if (refl(a, b)) {
        add(se + lemma, a);
        if (next) add(`${se}${lemma} ${next}`, a); // me rends compte -> se rendre compte
      }
    }
  }
  return out;
}

const RULES = { de: separable, nl: separable, en: phrasal, it: pronominal, es: pronominal, fr: pronominal };

// Units the clicked word belongs to that the dictionary has: [{ headword, kind, strong, gloss }],
// strong first, longest first. lemmaOf(word) -> [{ lemma, pos, persons }]; exists(headword) ->
// a gloss summary, or null when the dictionary has no such entry. Weak candidates are only
// checked when no strong one exists.
export async function findUnits({ lang, sentence, word, lemmaOf, exists }) {
  const rule = RULES[lang];
  const toks = tokenize(sentence, lang);
  const i = toks.findIndex((t) => t.lw === lc(String(word || '')));
  if (!rule || i < 0) return [];
  const verbs = async (k) => (await lemmaOf(toks[k].w).catch(() => [])).filter((p) => !p.pos || p.pos === 'verb');
  const seen = new Set();
  const cands = (await rule(toks, i, verbs, lang))
    .sort((x, y) => y.strong - x.strong)
    .filter((c) => !seen.has(c.headword) && seen.add(c.headword))
    .slice(0, MAX_CANDIDATES);
  const check = async (list) => (await Promise.all(list.map(async (c) => ({ ...c, gloss: await exists(c.headword).catch(() => null) }))))
    .filter((c) => c.gloss != null)
    .sort((x, y) => y.headword.length - x.headword.length);
  const strong = await check(cands.filter((c) => c.strong));
  return strong.length ? strong : check(cands.filter((c) => !c.strong));
}
