// Checks extension/_locales: valid JSON, every locale has exactly the English keys with the same
// $1..$9 substitutions, and every key the code names (t('k'), tn('k'), data-i18n*="k") exists.
// Also exercises extension/i18n.js in Node. Run: node scripts/test_locales.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ext = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension');
const read = (code) => JSON.parse(readFileSync(join(ext, '_locales', code, 'messages.json'), 'utf8'));
const subs = (m) => [...new Set(m.match(/\$[1-9]/g) || [])].sort().join(',');

const en = read('en');
const locales = readdirSync(join(ext, '_locales'));
let failures = 0;
const fail = (msg) => {
  failures++;
  console.error('✗', msg);
};

for (const [k, v] of Object.entries(en)) {
  if (!/^[A-Za-z0-9_@]+$/.test(k)) fail(`en: bad key name ${k}`);
  if (typeof v.message !== 'string' || !v.message) fail(`en: ${k} has no message`);
}
for (const code of locales) {
  if (code === 'en') continue;
  const m = read(code);
  for (const k of Object.keys(en)) {
    if (!m[k]?.message) fail(`${code}: missing ${k}`);
    else if (subs(m[k].message) !== subs(en[k].message)) fail(`${code}: ${k} substitutions ${subs(m[k].message)} ≠ ${subs(en[k].message)}`);
  }
  for (const k of Object.keys(m)) if (!(k in en)) fail(`${code}: extra key ${k}`);
}

// Keys named in the code.
const files = [];
const walk = (d) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) {
      if (f !== 'vendor' && f !== '_locales') walk(p);
    } else if (/\.(js|html)$/.test(f) && f !== 'i18n.js') files.push(p);
  }
};
walk(ext);
const used = new Set();
for (const p of files) {
  const s = readFileSync(p, 'utf8');
  for (const m of s.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'/g)) used.add(m[1]);
  for (const m of s.matchAll(/data-i18n(?:-title|-placeholder|-aria-label|-rich)?="([A-Za-z0-9_]+)"/g)) used.add(m[1]);
  for (const m of s.matchAll(/\btn\(\s*'([A-Za-z0-9_]+)'/g)) used.add(`${m[1]}_other`);
}
for (const k of used) if (!(k in en)) fail(`code uses ${k}, missing from en`);

// i18n.js without chrome.*
await import(join(ext, 'i18n.js'));
const i18n = globalThis.__subdatI18n;
i18n.useMessages({
  hi: { message: 'Hi $1, $$5 for $2' },
  n_one: { message: '$1 word' },
  n_other: { message: '$1 words' }
});
assert.equal(i18n.t('hi', 'Ann', 'you'), 'Hi Ann, $5 for you');
assert.equal(i18n.t('nope'), 'nope');
assert.equal(i18n.tn('n', 1), '1 word');
assert.equal(i18n.tn('n', 3), '3 words');
i18n.useMessages({ n_one: { message: '$1 mot' }, n_other: { message: '$1 mots' } }, 'fr');
assert.equal(i18n.tn('n', 0), '0 mot'); // French: 0 is singular
assert.equal(i18n.tn('n', 1000000), '1000000 mots'); // 'many' form missing: falls back to _other
assert.equal(i18n.langName('de', 'it'), 'Tedesco');
i18n.useMessages({ x: { message: 'Export $1 now' } });
assert.deepEqual(i18n.rich('x', 'B'), ['Export ', 'B', ' now']);

if (failures) {
  console.error(`${failures} locale problem(s)`);
  process.exit(1);
}
console.log(`locales ok: ${locales.join(', ')} · ${Object.keys(en).length} keys · ${used.size} used in code`);
