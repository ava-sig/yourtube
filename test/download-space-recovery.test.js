import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { releaseStoragePausedDownload } from '../lib/download-space-recovery.js';

test('storage recovery never resumes a user-paused or otherwise changed download', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    for (const [id, stage] of [['space', 'Waiting for storage space'], ['user', 'Paused by you'], ['other', 'Paused offline']]) {
      db.prepare(`INSERT INTO downloads (video_id, status, stage, updated_at) VALUES (?, 'paused', ?, 'old')`).run(id, stage);
      db.prepare(`INSERT INTO download_retry_queue (video_id, status, next_retry_at, updated_at) VALUES (?, 'paused', 'old', 'old')`).run(id);
      db.prepare(`INSERT INTO download_storage_locations VALUES (?, '/drive', 1)`).run(id);
      assert.equal(releaseStoragePausedDownload(db, id, 'now'), id === 'space');
    }
    const status = db.prepare('SELECT status FROM download_retry_queue WHERE video_id = ?');
    assert.equal(status.get('space').status, 'pending');
    assert.equal(status.get('user').status, 'paused');
    assert.equal(status.get('other').status, 'paused');
    assert.equal(db.prepare('SELECT paused_for_space AS flag FROM download_storage_locations WHERE video_id = ?').get('user').flag, 0);
    assert.equal(releaseStoragePausedDownload(db, 'space', 'later'), false);
  } finally { db.close(); }
});
