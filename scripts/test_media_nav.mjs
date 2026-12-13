// Self-check for mediaPageChanged in extension/background/media-nav.js.
// Run: node scripts/test_media_nav.mjs
import assert from 'node:assert/strict';
import { mediaPageChanged as changed } from '../extension/background/media-nav.js';

const yt = (q) => `https://www.youtube.com/watch?${q}`;
const ard = 'https://www.ardmediathek.de/video/tagesschau/abc123';

// Same page: hash, time and tracking params do not count.
assert.equal(changed(yt('v=AAA'), yt('v=AAA&t=42s')), false);
assert.equal(changed(yt('v=AAA&list=L1&index=2'), yt('v=AAA&pp=x')), false);
assert.equal(changed(yt('v=AAA'), 'https://youtu.be/AAA'), false);
assert.equal(changed(ard, `${ard}/#player`), false);
assert.equal(changed(ard, `${ard}?t=10`), false);
// Nothing to compare against: keep the session.
assert.equal(changed('', yt('v=AAA')), false);

// Different page or video.
assert.equal(changed(ard, yt('v=AAA')), true, 'cross-site');
assert.equal(changed(yt('v=AAA'), yt('v=BBB')), true, 'YouTube SPA to another video');
assert.equal(changed(yt('v=AAA'), 'https://www.youtube.com/'), true, 'back to YouTube home');
assert.equal(changed(yt('v=AAA'), 'https://www.youtube.com/shorts/CCC'), true);
assert.equal(changed(ard, 'https://www.ardmediathek.de/video/other/xyz'), true, 'same site, other video');

console.log('media-nav: all checks passed');
