import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { X_REPLY_LIMIT, X_SNAPSHOT_LIMIT, X_REPLY_READER_VERSION,
  xReplySnapshotComplete, seedAvailableXReplyBackfill, seedXStubReplyBackfill, savedXReplyIds, xCaptureRetryDelay } from '../lib/x-reply-backfill.js';

test('saved reply hints exclude the root and only mark explicit zero-reply branches', () => {
  assert.deepEqual(savedXReplyIds([
    { id: '1' }, { id: '2', replyCountKnownZero: true }, { id: '3', replyCount: 0 },
    { id: '2', replyCountKnownZero: true }, { id: 'invalid' }
  ], '1'), { knownReplyIds: ['2', '3'], settledBranchIds: ['2'] });
});

test('stalled captures back off without delaying productive retries', () => {
  assert.equal(xCaptureRetryDelay(1, 'root-not-rendered'), 30 * 60_000);
  assert.equal(xCaptureRetryDelay(2, 'stalled-no-new-replies'), 120 * 60_000);
  assert.equal(xCaptureRetryDelay(8, 'branch-budget'), 360 * 60_000);
  assert.equal(xCaptureRetryDelay(1, 'branch-budget', 1), 5 * 60_000);
});

test('requires the original post and counts unique replies up to 1,000', () => {
  const root = { id: '1', text: 'Original', replyCount: 1500 };
  const replies = Array.from({ length: X_REPLY_LIMIT }, (_, i) => ({ id: String(i + 2) }));
  assert.equal(X_SNAPSHOT_LIMIT, 1001);
  assert.equal(xReplySnapshotComplete([root, ...replies.slice(0, 5)], '1'), false);
  assert.equal(xReplySnapshotComplete([root, ...replies, replies[0]], '1'), true);
  assert.equal(xReplySnapshotComplete(replies, '1'), false);
  assert.equal(xReplySnapshotComplete([{ ...root, replyCount: 2 }, ...replies.slice(0, 2)], '1'), true);
  assert.equal(xReplySnapshotComplete([{ ...root, replyCount: 0 }], '1'), false);
  assert.equal(xReplySnapshotComplete([{ ...root, replyCountKnownZero: true }], '1'), true);
});

test('backfill selects only available X media with missing or older snapshots', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE external_media_sources(video_id, provider);
    CREATE TABLE downloads(video_id, status, acquired_at);
    CREATE TABLE media_comment_feeds(video_id, provider, parser_version, status);
    INSERT INTO external_media_sources VALUES ('a','x'),('b','x'),('c','x'),('d','x'),('e','yahoo');
    INSERT INTO downloads VALUES ('a','ready',''),('b','ready',''),('c','ready',''),('d','error',''),('e','ready','');`);
  db.prepare('INSERT INTO media_comment_feeds VALUES (?, ?, ?, ?)').run('b', 'x', X_REPLY_READER_VERSION, 'ready');
  db.prepare('INSERT INTO media_comment_feeds VALUES (?, ?, ?, ?)').run('c', 'x', 'old', 'ready');
  const queued = [];
  assert.equal(seedAvailableXReplyBackfill(db, id => id !== 'c', id => {
    queued.push(id);
    return { queued: true };
  }), 1);
  assert.deepEqual(queued, ['a']);
  db.close();
});

test('extension and server use the same X reader version and snapshot size', () => {
  const content = readFileSync(new URL('../extension/external-media.js', import.meta.url), 'utf8');
  const background = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
  assert.ok(content.includes(`readerVersion: '${X_REPLY_READER_VERSION}'`));
  assert.ok(background.includes(`message.comments.slice(0, ${X_SNAPSHOT_LIMIT})`));
});

test('stub backfill is bounded, independent of downloads, and preserves existing retries', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE videos(video_id, first_seen);
    CREATE TABLE external_media_sources(video_id, provider);
    CREATE TABLE media_comment_feeds(video_id, provider, parser_version, status);
    CREATE TABLE browser_metadata_capture_queue(video_id, provider, objective, status);
    INSERT INTO videos VALUES ('a','2026-01-05'),('b','2026-01-04'),('c','2026-01-03'),
      ('d','2026-01-02'),('e','2026-01-01'),('f','2025-12-31');
    INSERT INTO external_media_sources VALUES ('a','x'),('b','x'),('c','x'),('d','x'),('e','yahoo'),('f','x');
    INSERT INTO browser_metadata_capture_queue VALUES ('b','x','replies','retry'),('d','x','replies','ready');
    INSERT INTO media_comment_feeds VALUES ('d','x','old','ready');`);
  db.prepare('INSERT INTO media_comment_feeds VALUES (?, ?, ?, ?)').run('f', 'x', X_REPLY_READER_VERSION, 'ready');
  const queued = [];
  assert.equal(seedXStubReplyBackfill(db, id => {
    queued.push(id);
    return { queued: true };
  }, { limit: 2 }), 2);
  assert.deepEqual(queued, ['a', 'c']);
  const remaining = [];
  seedXStubReplyBackfill(db, id => { remaining.push(id); return { queued: true }; }, { limit: 10 });
  assert.deepEqual(remaining, ['a', 'c', 'd']);
  db.close();
});
