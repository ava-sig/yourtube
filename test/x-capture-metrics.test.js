import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { isCaptureUuid, summarizeCaptureMetrics, summarizeCaptureWindow, xCaptureMetrics } from '../lib/x-capture-metrics.js';

test('checkpoint metrics remain monotonic and distinguish unknown counts from zero', () => {
  const first = xCaptureMetrics({}, { observedReplies: 12, elapsedMs: 10000, scrollSteps: 3 },
    { newReplies: 9, repeatedReplies: 3, checkpoint: true });
  assert.equal(first.expectedReplies, null);
  const second = xCaptureMetrics(first, { observedReplies: 10, expectedReplies: 0, elapsedMs: 9000 },
    { newReplies: 2, discardedReplies: 1, checkpoint: true });
  assert.equal(second.observedReplies, 12);
  assert.equal(second.expectedReplies, 0);
  assert.equal(second.elapsedMs, 10000);
  assert.equal(second.newRepliesSaved, 11);
  assert.equal(second.repeatedRepliesSubmitted, 3);
  assert.equal(second.discardedReplies, 1);
  assert.equal(second.checkpoints, 2);
  assert.equal(isCaptureUuid('not-a-uuid'), false);
  assert.equal(isCaptureUuid('550e8400-e29b-41d4-a716-446655440000'), true);
});

test('run totals describe attempts and tolerate captures without checkpoints', () => {
  const totals = summarizeCaptureMetrics([
    { outcome: 'interrupted', metrics: { observedReplies: 12, newRepliesSaved: 8, checkpoints: 2 } },
    { outcome: 'running', metrics: {} },
    { outcome: 'completed', metrics: { observedReplies: 10, newRepliesSaved: 2, repeatedRepliesSubmitted: 8 } }
  ]);
  assert.equal(totals.attempts, 3);
  assert.equal(totals.interrupted, 1);
  assert.equal(totals.running, 1);
  assert.equal(totals.observedReplies, 22);
  assert.equal(totals.newRepliesSaved, 10);
  assert.equal(totals.repeatedRepliesSubmitted, 8);
  assert.equal(totals.elapsedMs, 0);
});

test('capture audit schema can be initialized repeatedly', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    ensureCoreDatabaseSchema(db);
    db.prepare('INSERT INTO browser_capture_audit (capture_id, run_id, video_id, provider, objective, started_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('capture', 'run', 'video', 'x', 'replies', 'now');
    db.prepare('INSERT INTO browser_capture_origins VALUES (?, ?, ?)').run('capture', 'origin-run', 'origin-job');
    assert.equal(db.prepare('SELECT outcome FROM browser_capture_audit WHERE capture_id = ?').get('capture').outcome, 'running');
  } finally { db.close(); }
});

test('comparison windows expose stop reasons, coverage and empty denominators', () => {
  const window = summarizeCaptureWindow([
    { outcome: 'running', metrics: {} },
    { outcome: 'partial-or-retry', metrics: { newRepliesSaved: 3, scrollSteps: 2, stopReason: 'expected-replies-missing' } },
    { outcome: 'interrupted', metrics: { expectedReplies: 0, stopReason: 'server-restart' } }
  ]);
  assert.equal(window.attempts, 3);
  assert.equal(window.newRepliesPerAttempt, 1);
  assert.equal(window.scrollStepsPerAttempt, 0.667);
  assert.equal(window.attemptsWithKnownExpectedReplies, 1);
  assert.equal(window.attemptsWithNewReplies, 1);
  assert.equal(window.stopReasons['server-restart'], 1);
  assert.equal(summarizeCaptureWindow([]).newRepliesPerAttempt, null);
});
