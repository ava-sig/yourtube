import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { listBackgroundMedia, restoreHeldDownload } from '../lib/database/repositories/background-media.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE videos (video_id TEXT PRIMARY KEY, title TEXT, channel TEXT);
    CREATE TABLE downloads (video_id TEXT PRIMARY KEY, status TEXT, stage TEXT, message TEXT, progress REAL, updated_at TEXT);
    CREATE TABLE download_retry_queue (video_id TEXT PRIMARY KEY, status TEXT, last_error TEXT, attempts INTEGER, next_retry_at TEXT, updated_at TEXT);`);
  const addDownload = db.prepare('INSERT INTO downloads VALUES (?, ?, ?, ?, ?, ?)');
  const addRetry = db.prepare('INSERT INTO download_retry_queue VALUES (?, ?, ?, ?, ?, ?)');
  const add = (id, status, retry) => {
    addDownload.run(id, status, 'Pausing before media transfer', 'download message', 0, 'now');
    if (retry) addRetry.run(id, retry, 'Paused for Offline mode', 9, 'later', 'now');
  };
  return { db, add };
}

test('held retry state takes precedence over stale downloading rows', () => {
  const { db, add } = fixture();
  try {
    add('held', 'downloading', 'paused-offline');
    add('active', 'downloading', 'pending');
    add('queued', 'error', 'pending');
    add('ready', 'ready', 'paused');
    add('importing', 'importing', 'paused');
    const groups = listBackgroundMedia(db);
    assert.deepEqual(groups.active.map(x => x.videoId), ['active']);
    assert.deepEqual(groups.queued.map(x => x.videoId), ['queued']);
    assert.deepEqual(groups.held.map(x => x.videoId), ['held']);
    assert.equal(groups.held[0].phase, 'Paused for Offline mode');
    assert.equal(restoreHeldDownload(db, 'held', 'recovered'), true);
    assert.equal(db.prepare('SELECT status FROM downloads WHERE video_id = ?').get('held').status, 'paused-offline');
    assert.equal(db.prepare('SELECT attempts FROM download_retry_queue WHERE video_id = ?').get('held').attempts, 9);
    assert.equal(restoreHeldDownload(db, 'active', 'recovered'), false);
  } finally { db.close(); }
});

test('restart recovery preserves all held retry decisions', () => {
  const { db, add } = fixture();
  try {
    for (const [retry, expected] of [['paused', 'paused'], ['paused-limit', 'paused-limit'], ['exhausted', 'paused']]) {
      add(retry, 'downloading', retry);
      assert.equal(restoreHeldDownload(db, retry, 'recovered'), true);
      assert.equal(db.prepare('SELECT status FROM downloads WHERE video_id = ?').get(retry).status, expected);
      assert.equal(db.prepare('SELECT status FROM download_retry_queue WHERE video_id = ?').get(retry).status, retry);
    }
  } finally { db.close(); }
});
