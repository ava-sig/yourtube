import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readPlaybackLibraryContext, shouldWaitForLibraryDrive } from '../lib/playback-library-context.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE media_integrity_fingerprints(video_id TEXT, first_checked_at TEXT);
    CREATE TABLE downloads(video_id TEXT, acquired_at TEXT);
    CREATE TABLE video_views(video_id TEXT, view_count INTEGER);
    CREATE TABLE media_storage_file_ledger(action_id INTEGER PRIMARY KEY, video_id TEXT, category TEXT,
      source_path TEXT, destination_path TEXT, outcome TEXT, occurred_at TEXT);
    INSERT INTO media_integrity_fingerprints VALUES ('v', '2026-01-01T00:00:00Z');
    INSERT INTO downloads VALUES ('v', '2026-02-01T00:00:00Z');
    INSERT INTO video_views VALUES ('v', 2);
    INSERT INTO media_storage_file_ledger VALUES (1, 'v', 'media', '/local/v', '/drive/v', 'moved', '2026-01-02');`);
  return db;
}

test('playback context retains first verification and only reports the latest completed move', () => {
  const db = fixture();
  const options = { isExternalPath: p => p.startsWith('/drive/'), externalConfigured: true };
  const context = readPlaybackLibraryContext(db, 'v', options);
  assert.equal(context.firstDownloadedAt, '2026-01-01T00:00:00Z');
  assert.equal(context.viewCount, 2);
  assert.deepEqual(context.lastExternalMove, { path: '/drive/v', movedAt: '2026-01-02' });
  db.exec(`INSERT INTO media_storage_file_ledger VALUES (2, 'v', 'media', '/drive/v', '/local/v', 'moved', '2026-02-02');
    INSERT INTO media_storage_file_ledger VALUES (3, 'v', 'media', '/local/v', '/drive/v', 'needs-user-choice', '2026-03-01');`);
  assert.equal(readPlaybackLibraryContext(db, 'v', options).lastExternalMove, null);
  db.close();
});

test('wait only for previously saved, unavailable media when configured storage is disconnected', () => {
  const info = { downloadStatus: 'ready', localMediaAvailable: false,
    libraryContext: { externalConfigured: true, externalConnected: false } };
  assert.equal(shouldWaitForLibraryDrive(info), true);
  assert.equal(shouldWaitForLibraryDrive({ ...info, localMediaAvailable: true }), false);
  assert.equal(shouldWaitForLibraryDrive({ ...info, downloadStatus: 'pending' }), false);
  assert.equal(shouldWaitForLibraryDrive({ ...info, downloadStatus: 'downloading', previouslyDownloaded: 1 }), false);
  assert.equal(shouldWaitForLibraryDrive({ ...info, libraryContext: { externalConfigured: true, externalConnected: true } }), false);
  assert.equal(shouldWaitForLibraryDrive({ ...info, libraryContext: { externalConfigured: false } }), false);
  assert.equal(shouldWaitForLibraryDrive({ ...info, downloadStatus: 'paused', previouslyDownloaded: 1 }), true);
});
