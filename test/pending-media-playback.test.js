import test from 'node:test';
import assert from 'node:assert/strict';
import { allowPendingMediaPlayback, matchesPendingMediaPlayback } from '../lib/pending-media-playback.js';

test('only the completed file version is playable while integrity is pending', () => {
  const job = {};
  assert.equal(matchesPendingMediaPlayback(job, '/media/a', 'v1'), false);
  allowPendingMediaPlayback(job, '/media/a', 'v1');
  assert.equal(matchesPendingMediaPlayback(job, '/media/a', 'v1'), true);
  assert.equal(matchesPendingMediaPlayback(job, '/media/a', 'v2'), false);
  assert.equal(matchesPendingMediaPlayback(job, '/media/b', 'v1'), false);
  delete job.pendingPlayback;
  assert.equal(matchesPendingMediaPlayback(job, '/media/a', 'v1'), false);
});
