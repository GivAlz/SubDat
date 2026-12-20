// Unit tests for extension/shared/srt.js. Run: node scripts/test_srt.mjs
import assert from 'node:assert/strict';
import { buildSrt, buildSrtFilename, formatSrtTimestamp } from '../extension/shared/srt.js';

assert.equal(formatSrtTimestamp(0), '00:00:00,000');
assert.equal(formatSrtTimestamp(3661.25), '01:01:01,250');

const srt = buildSrt([
  {
    isFinal: true,
    startSec: 1.0,
    endSec: 2.2,
    speakerId: 0,
    text: 'Hello world.',
    words: [
      { text: 'Hello', start: 1.0, end: 1.5, speakerId: 0 },
      { text: 'world.', start: 1.6, end: 2.2, speakerId: 0 }
    ]
  },
  {
    isFinal: true,
    startSec: 2.5,
    endSec: 3.6,
    speakerId: 1,
    text: 'Hi there!',
    words: [
      { text: 'Hi', start: 2.5, end: 2.9, speakerId: 1 },
      { text: 'there!', start: 3.0, end: 3.6, speakerId: 1 }
    ]
  }
]);

assert.ok(srt.includes('-->'), 'produces SRT timestamp arrow');
assert.ok(srt.includes('Hello world.'), 'includes first speaker text');
assert.ok(srt.includes('- Hi there!'), 'prefixes second speaker turn with leading dash');
assert.equal(buildSrt([]), '');
assert.equal(buildSrtFilename('my_video', 'en'), 'subdat-my_video-en.srt');

console.log('srt: all checks passed');
