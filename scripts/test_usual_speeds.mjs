// Self-check: usualSpeeds must not mix engines. Run: node scripts/test_usual_speeds.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const src = fs.readFileSync(new URL('../extension/popup/popup.js', import.meta.url), 'utf8');
const body = src.slice(src.indexOf('const MODE_LABELS'), src.indexOf('// Absolute limits always apply'));
const ctx = vm.createContext({});
vm.runInContext(body + ';this.usualSpeeds=usualSpeeds;this.usualKey=usualKey;', ctx);
const h = (engine, audioSec, wallMs) => ({ engine, models: { nano: { audioSec, wallMs, chunks: 1 } } });
const u = ctx.usualSpeeds([h('browser', 100, 100000), h(undefined, 100, 10000), h('native', 100, 10000)]);
assert.equal(u[ctx.usualKey('browser', 'nano')], 1);
assert.equal(u[ctx.usualKey('native', 'nano')], 10);
console.log('ok');
