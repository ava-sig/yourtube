import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createWakeGapDetector, recoverBrowserCaptures } from '../lib/wake-recovery.js';

test('detects long pauses once without treating normal ticks or clock rollback as wake', () => {
  let time = 1000;
  const detect = createWakeGapDetector({ now: () => time, thresholdMs: 120_000 });
  time += 1000;
  assert.equal(detect(), null);
  time += 180_000;
  assert.deepEqual(detect(), { before: 2000, now: 182000, gapMs: 180000 });
  time += 1000;
  assert.equal(detect(), null);
  time -= 30_000;
  assert.equal(detect(), null);
});

test('only pre-pause browser leases are requeued without charging an attempt', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE browser_metadata_capture_queue (status TEXT, capture_id TEXT, attempts INTEGER,
    next_attempt_at TEXT, updated_at TEXT, message TEXT);
    INSERT INTO browser_metadata_capture_queue VALUES
      ('capturing', 'old', 2, '', '1970-01-01T00:00:01.000Z', ''),
      ('capturing', 'new', 1, '', '1970-01-01T00:00:05.000Z', ''),
      ('ready', '', 0, '', '1970-01-01T00:00:01.000Z', '');`);
  assert.equal(recoverBrowserCaptures(db, { before: 2000, now: 6000 }), 1);
  const rows = db.prepare('SELECT status, capture_id, attempts FROM browser_metadata_capture_queue ORDER BY rowid').all();
  assert.deepEqual(rows.map(row => ({ ...row })), [
    { status: 'queued', capture_id: '', attempts: 1 },
    { status: 'capturing', capture_id: 'new', attempts: 1 },
    { status: 'ready', capture_id: '', attempts: 0 }
  ]);
  db.close();
});
