import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createPacketSpan, partialTimingMatches } from '../lib/media-partial-timing.js';
import { incompleteTrackCoverage } from '../lib/media-track-coverage.js';
import { ensureMediaIntegrityHistorySchema, rememberPartialMedia, confirmPartialMedia, isSavedPartialMedia,
  isVerifiedMediaRepresentation, getMediaFingerprint, rememberVerifiedRepresentation } from '../lib/media-integrity-history.js';

test('packet spans use actual timestamps across chunks and out-of-order packets', () => {
  const span = createPacketSpan();
  span.push('0.000000,0.04\n1.0');
  span.push('00000,0.04\n0.500000,0.04');
  assert.equal(span.seconds(), 1.04);
  assert.equal(partialTimingMatches(27, 231, 27), false);
  assert.equal(partialTimingMatches(27, 27.1, 27), true);
  assert.equal(partialTimingMatches(3, 3, 27), false);
});

test('track checks compare stream durations and WebM tags, ignoring cover art', () => {
  assert.deepEqual(incompleteTrackCoverage({ streams: [
    { codec_type: 'video', disposition: { attached_pic: 1 }, duration: '900' },
    { codec_type: 'video', tags: { DURATION: '00:00:06.000000000' } },
    { codec_type: 'audio', duration: '1079.8688' }
  ] }), { videoSeconds: 6, audioSeconds: 1079.8688 });
  assert.equal(incompleteTrackCoverage({ streams: [{ codec_type: 'video', duration: '60' },
    { codec_type: 'audio', duration: '60.2' }] }), null);
});

test('partial byte identity never becomes the full source fingerprint', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureMediaIntegrityHistorySchema(db);
    const partial = 'a'.repeat(64), full = 'b'.repeat(64);
    rememberPartialMedia(db, 'video', { sha256: partial, videoSeconds: 27, checkedAt: new Date().toISOString() });
    assert.equal(isSavedPartialMedia(db, 'video', partial), true);
    assert.equal(isVerifiedMediaRepresentation(db, 'video', partial), false);
    confirmPartialMedia(db, 'video', partial);
    assert.equal(isVerifiedMediaRepresentation(db, 'video', partial), true);
    assert.equal(getMediaFingerprint(db, 'video'), null);
    rememberVerifiedRepresentation(db, 'video', { sha256: full, checkedAt: new Date().toISOString() });
    assert.equal(getMediaFingerprint(db, 'video').sha256, full);
    assert.equal(isVerifiedMediaRepresentation(db, 'video', partial), true);
  } finally { db.close(); }
});
