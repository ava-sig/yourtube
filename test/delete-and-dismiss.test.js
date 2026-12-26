import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { deleteMediaAndDismiss } from '../lib/delete-media-and-dismiss.js';
import { downloadDismissal, restoreDownload } from '../lib/database/repositories/download-dismissals.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  ensureCoreDatabaseSchema(db);
  db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
    VALUES ('abcdefghijk', '', 'Fixture', '', '', '', '0:03', '', 'short', '', '', 0, '', '')`).run();
  db.prepare("INSERT INTO downloads (video_id, status, updated_at) VALUES ('abcdefghijk', 'ready', '')").run();
  db.prepare("INSERT INTO download_retry_queue (video_id, status, next_retry_at, updated_at) VALUES ('abcdefghijk', 'pending', '', '')").run();
  return db;
}

test('dismissal is durable before removal and preserves the stub and history', async () => {
  const db = fixture();
  try {
    const result = await deleteMediaAndDismiss(db, 'abcdefghijk', {
      inspect: async () => ({ ok: true, mediaPath: '/fixture.webm' }),
      remove: async () => {
        assert.ok(downloadDismissal(db, 'abcdefghijk'));
        assert.equal(db.prepare('SELECT COUNT(*) n FROM download_retry_queue').get().n, 0);
      }
    });
    assert.equal(result.outcome, 'dismissed');
    assert.equal(db.prepare('SELECT status FROM downloads').get().status, 'deleted');
    assert.equal(db.prepare('SELECT title FROM videos').get().title, 'Fixture');
    assert.equal(restoreDownload(db, 'abcdefghijk'), true);
  } finally { db.close(); }
});

test('failed removal preserves the dismissal and does not claim deletion', async () => {
  const db = fixture();
  try {
    const result = await deleteMediaAndDismiss(db, 'abcdefghijk', {
      inspect: async () => ({ ok: true, mediaPath: '/fixture.webm' }),
      remove: async () => { throw new Error('disk unavailable'); }
    });
    assert.equal(result.outcome, 'removal-failed');
    assert.ok(downloadDismissal(db, 'abcdefghijk'));
    assert.equal(db.prepare('SELECT status FROM downloads').get().status, 'ready');
  } finally { db.close(); }
});

test('skipped items are left untouched', async () => {
  const db = fixture();
  try {
    const result = await deleteMediaAndDismiss(db, 'abcdefghijk', {
      inspect: async () => ({ ok: false, reason: 'busy' }),
      remove: async () => assert.fail('must not remove')
    });
    assert.equal(result.outcome, 'skipped');
    assert.equal(downloadDismissal(db, 'abcdefghijk'), null);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM download_retry_queue').get().n, 1);
  } finally { db.close(); }
});
