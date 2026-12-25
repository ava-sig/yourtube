import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { xCommentCaptureState, recoverOrphanBrowserAudits, releaseBrowserCaptureLease } from '../lib/browser-capture-lifecycle.js';
import { createFcacQueue, FCAC_ACTIVE_TTL } from '../lib/fcac.js';

test('scheduled retries and expired claims never present as loading', () => {
  const now = 1_800_000_000_000;
  const capture = { status: 'capturing', updatedAt: new Date(now - 1000).toISOString() };
  assert.equal(xCommentCaptureState(capture, { online: true, now }).status, 'loading');
  assert.equal(xCommentCaptureState(capture, { online: true, now, leaseValid: false }).status, 'unavailable');
  assert.equal(xCommentCaptureState(capture, { online: false, now }).status, 'unavailable');
  assert.equal(xCommentCaptureState({ ...capture, status: 'retry' }, { online: true, now }).status, 'unavailable');
  assert.equal(xCommentCaptureState(capture, { online: true, now: now + 600_000 }).status, 'unavailable');
  assert.equal(xCommentCaptureState(null, { online: true, now }).status, 'unavailable');
});

test('expired lease closes only its own capture and preserves retry and other claims', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE browser_metadata_capture_queue (
    video_id TEXT, provider TEXT, objective TEXT, capture_id TEXT, fcac_token TEXT,
    status TEXT, next_attempt_at TEXT, message TEXT, updated_at TEXT);
    CREATE TABLE browser_capture_audit (capture_id TEXT, outcome TEXT);
    INSERT INTO browser_metadata_capture_queue VALUES
      ('one','x','replies','cap1','old','capturing','','',''),
      ('two','x','replies','cap2','new','capturing','','','');
    INSERT INTO browser_capture_audit VALUES ('cap1','running'),('cap2','running'),('orphan','running');`);
  const finish = (id, outcome) => db.prepare('UPDATE browser_capture_audit SET outcome=? WHERE capture_id=?').run(outcome, id);
  const events = [];
  releaseBrowserCaptureLease(db, { running_token: 'old', request_id: 'req' }, {
    now: 1_000_000, finishAudit: finish, record: event => events.push(event)
  });
  assert.equal(db.prepare("SELECT status FROM browser_metadata_capture_queue WHERE video_id='one'").get().status, 'retry');
  assert.equal(db.prepare("SELECT status FROM browser_metadata_capture_queue WHERE video_id='two'").get().status, 'capturing');
  assert.equal(events[0].details.requestId, 'req');
  assert.equal(events[0].details.captureId, 'cap1');
  assert.equal(recoverOrphanBrowserAudits(db, finish), 1);
  assert.equal(recoverOrphanBrowserAudits(db, finish), 0);
  assert.equal(db.prepare("SELECT outcome FROM browser_capture_audit WHERE capture_id='cap2'").get().outcome, 'running');
  db.close();
});

test('request expiry is reported once with its original identity', () => {
  const db = new DatabaseSync(':memory:');
  let time = 1_000_000;
  const events = [];
  const queue = createFcacQueue(db, { now: () => time, onRequestExpired: row => events.push(row) });
  const request = queue.enqueue('abcdefghijk', 'comments', 'active');
  time += FCAC_ACTIVE_TTL + 1;
  queue.expire(true);
  queue.expire(true);
  assert.equal(queue.result('abcdefghijk', 'comments').status, 'expired');
  assert.equal(events.length, 1);
  assert.equal(events[0].request_id, request.requestId);
  db.close();
});
