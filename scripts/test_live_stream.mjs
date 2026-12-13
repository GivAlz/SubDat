// Self-check for isLiveStream in extension/content/mse-hook.js.
// Run: node scripts/test_live_stream.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { isLiveStream: live } = createRequire(import.meta.url)('../extension/content/mse-hook.js');
// samples every `everyMs`, `end` growing by `step` each time
const series = (n, everyMs, start, step) => Array.from({ length: n }, (_, i) => ({ t: i * everyMs, end: start + i * step }));

assert.equal(live({ duration: Infinity }), true, 'Infinity duration');
// ardmediathek.de live: +2 s every 2 s, 1-3 s ahead.
assert.equal(live({ duration: 7210, samples: series(6, 2000, 7200, 2), bufferedAhead: 2 }), true, 'ARD-like growth');
// 10 s segments: two steps over 20 s.
assert.equal(live({ duration: 130, samples: series(3, 10000, 100, 10), bufferedAhead: 12 }), true, 'long segments');

assert.equal(live({ duration: 3600, samples: series(6, 2000, 3600, 0), bufferedAhead: 30 }), false, 'VOD: fixed duration');
assert.equal(live({ duration: 7210, samples: series(2, 2000, 7200, 2) }), false, 'one step only');
assert.equal(live({ duration: 7210, samples: series(3, 500, 7200, 2) }), false, 'not yet 2 s of growth');
assert.equal(live({ duration: 24, samples: series(12, 50, 2, 2) }), false, 'fast initial burst (VOD without declared duration)');
assert.equal(live({ duration: 7210, samples: series(6, 2000, 7200, 2), bufferedAhead: 60 }), false, 'a minute buffered ahead');
assert.equal(live({ duration: NaN }), false);

// Delayed live: seeked 5 min back, the player buffers a minute ahead; the edge keeps growing.
assert.equal(live({ duration: 7500, samples: series(6, 2000, 7490, 2), bufferedAhead: 60, behindSec: 300 }), true, 'behind the live edge');
// A VOD player growing the duration as it appends, a minute ahead: the duration hugs the buffered end.
assert.equal(live({ duration: 7210, samples: series(6, 2000, 7200, 2), bufferedAhead: 60, behindSec: 62 }), false, 'VOD appending as it goes');

console.log('live-stream: all checks passed');
