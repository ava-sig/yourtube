import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { migrateYouTubeSourceAvailability } from '../lib/youtube-source-migrations.js';
import {
  classifyYouTubeInfoFailure,
  classifyYouTubeSourceFailure,
  youtubeAcquisitionDecision,
  YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS
} from '../lib/youtube-source-policy.js';

test('classifies explicit source states separately from ambiguous and transient failures', () => {
  assert.equal(classifyYouTubeSourceFailure('HTTP Error 429: Too Many Requests'), null);
  assert.equal(classifyYouTubeSourceFailure('This video is not available in your country'), null);
  assert.equal(classifyYouTubeSourceFailure('This video is private').status, 'private');
  assert.equal(classifyYouTubeSourceFailure('This video has been removed by the uploader').status, 'removed');
  assert.deepEqual(classifyYouTubeSourceFailure('HTTP Error 404: Not Found'), {
    status: 'unavailable',
    confidence: 'uncertain',
    accessMethod: 'public-server',
    retryAfterMs: YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS,
    message: 'A public server check returned an ambiguous unavailable response. YourTube will recheck after a cooldown.'
  });
  assert.equal(classifyYouTubeInfoFailure({ availability: 'deleted' }).status, 'removed');
});

test('applies cooldown, signed-in browser and manual recheck policies', () => {
  const now = Date.parse('2026-11-21T12:00:00.000Z');
  const uncertain = {
    status: 'unavailable',
    nextCheckAt: new Date(now + YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS).toISOString(),
    browserStatus: 'unknown',
    browserAttempts: 0
  };
  assert.equal(youtubeAcquisitionDecision(uncertain, { now }).allowed, false);
  assert.equal(youtubeAcquisitionDecision(uncertain, { method: 'signed-in-browser', now }).allowed, true);
  assert.equal(youtubeAcquisitionDecision({ ...uncertain, browserAttempts: 1, browserStatus: 'blocked' }, { method: 'signed-in-browser', now }).allowed, false);
  assert.equal(youtubeAcquisitionDecision({ ...uncertain, browserStatus: 'accessible' }, { method: 'signed-in-browser', now }).allowed, true);
  assert.equal(youtubeAcquisitionDecision({ status: 'removed' }, { method: 'signed-in-browser', manual: true, now }).allowed, true);
  assert.equal(youtubeAcquisitionDecision({ status: 'private' }, { method: 'public-server', now }).allowed, false);
  assert.equal(youtubeAcquisitionDecision({ status: 'private' }, { method: 'public-server', manual: true, now }).allowed, true);
  assert.equal(youtubeAcquisitionDecision(uncertain, { now: now + YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS + 1 }).allowed, true);
});

test('migrates legacy availability records idempotently and requeues interrupted manual checks', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'yourtube-source-migration-'));
  const database = new DatabaseSync(path.join(directory, 'test.sqlite'));
  try {
    database.exec(`
      CREATE TABLE video_source_availability (
        video_id TEXT PRIMARY KEY, provider TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
        first_available_at TEXT NOT NULL DEFAULT '', last_available_at TEXT NOT NULL DEFAULT '',
        first_unavailable_at TEXT NOT NULL DEFAULT '', last_checked_at TEXT NOT NULL
      );
      CREATE TABLE video_source_availability_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'youtube',
        status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', observed_at TEXT NOT NULL
      );
      CREATE TABLE video_source_rechecks (
        video_id TEXT PRIMARY KEY, method TEXT NOT NULL DEFAULT 'public-server', status TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0, requested_at TEXT NOT NULL, updated_at TEXT NOT NULL, message TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO video_source_availability (video_id, provider, status, last_checked_at)
        VALUES ('abcdefghijk', 'youtube', 'unavailable', '2026-11-21T10:00:00.000Z');
      INSERT INTO video_source_availability (video_id, provider, status, last_checked_at)
        VALUES ('lmnopqrstuv', 'youtube', 'unavailable', 'invalid legacy timestamp');
      INSERT INTO video_source_rechecks (video_id, status, requested_at, updated_at, message)
        VALUES ('abcdefghijk', 'running', '2026-11-21T10:00:00.000Z', '2026-11-21T10:01:00.000Z', 'interrupted');
    `);

    migrateYouTubeSourceAvailability(database, '2026-11-21T12:00:00.000Z');
    migrateYouTubeSourceAvailability(database, '2026-11-21T12:01:00.000Z');

    const source = database.prepare('SELECT confidence, access_method AS accessMethod, next_check_at AS nextCheckAt, browser_status AS browserStatus FROM video_source_availability WHERE video_id = ?').get('abcdefghijk');
    assert.equal(source.confidence, 'uncertain');
    assert.equal(source.accessMethod, 'public-server');
    assert.equal(Date.parse(source.nextCheckAt), Date.parse('2026-11-21T16:00:00.000Z'));
    assert.equal(source.browserStatus, 'unknown');
    const fallbackSource = database.prepare('SELECT next_check_at AS nextCheckAt FROM video_source_availability WHERE video_id = ?').get('lmnopqrstuv');
    assert.equal(Date.parse(fallbackSource.nextCheckAt), Date.parse('2026-11-21T18:00:00.000Z'));
    assert.equal(database.prepare('SELECT status FROM video_source_rechecks WHERE video_id = ?').get('abcdefghijk').status, 'queued');
    const eventColumns = database.prepare('PRAGMA table_info(video_source_availability_events)').all().map(column => column.name);
    assert.ok(eventColumns.includes('access_method'));
    assert.ok(eventColumns.includes('confidence'));
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
