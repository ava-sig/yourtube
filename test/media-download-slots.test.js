import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaDownloadSlots, validMediaDownloadLimit } from '../lib/media-download-slots.js';

test('download slots count preparation and transfers once across all sources', () => {
  let limit = 5;
  const active = new Set();
  const slots = createMediaDownloadSlots({ getLimit: () => limit, getActiveIds: () => active });
  const tokens = Array.from({ length: 5 }, (_, index) => slots.reserve(`video-${index}`));
  assert.ok(tokens.every(Boolean));
  assert.equal(slots.reserve('another'), null);
  assert.equal(slots.reserve('video-0'), null);
  active.add('video-0');
  slots.release('video-0', tokens[0]);
  assert.equal(slots.available(), 0);
  active.delete('video-0');
  assert.equal(slots.available(), 1);
  limit = 10;
  assert.equal(slots.available(), 6);
  limit = 5;
  slots.release('video-1', Symbol('wrong'));
  assert.equal(slots.available(), 1);
  assert.deepEqual([5, 10, 20, 30].map(validMediaDownloadLimit), [true, true, true, true]);
  assert.equal(validMediaDownloadLimit(6), false);
});
