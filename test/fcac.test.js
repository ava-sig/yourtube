import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createFcacQueue, FCAC_ACTIVE_TTL, FCAC_PASSIVE_TTL, FCAC_FULL_LEASE } from '../lib/fcac.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  let time = 1_000_000, sequence = 0;
  const options = { now: () => time, uuid: () => `request-${++sequence}` };
  return { db, options, queue: createFcacQueue(db, options), advance: ms => { time += ms; } };
}
const first = 'abcdefghijk', second = 'lmnopqrstuv', third = 'wxyz0123456';

test('active requests promote previews and retain full intent after an in-flight preview', () => {
  const { db, queue } = fixture();
  queue.enqueue(first, 'comments', 'passive', { owner: 'window' });
  const preview = queue.claim('passive');
  const promoted = queue.enqueue(first, 'comments', 'active');
  assert.equal(promoted.requestId, preview.request_id);
  assert.equal(promoted.promoted, true);
  assert.equal(queue.browserPriority(first).scope, 'preview');
  assert.equal(queue.browserPriority(first).mode, 'active');
  assert.equal(queue.active(), true);
  assert.equal(queue.claim('active'), null);
  queue.finish(preview, { ok: true });
  const full = queue.claim('active');
  assert.equal(full.scope, 'full');
  queue.finish(full, { ok: true });
  assert.equal(queue.active(), false);
  db.close();
});

test('interactive metadata can retry a failed passive request immediately', () => {
  const { db, queue } = fixture();
  queue.enqueue(first, 'metadata', 'passive');
  queue.finish(queue.claim('passive'), { message: 'Temporary failure' });
  assert.equal(queue.enqueue(first, 'metadata', 'active').status, 'queued');
  assert.ok(queue.claim('active'));
  db.close();
});

test('playlist windows cancel only their queued speculative work', () => {
  const { db, queue, advance } = fixture();
  queue.enqueue(first, 'metadata', 'passive', { owner: 'one' });
  queue.enqueue(second, 'comments', 'passive', { owner: 'one' });
  queue.enqueue(third, 'comments', 'passive', { owner: 'two' });
  queue.enqueue(second, 'comments', 'active');
  queue.replacePassiveWindow('one', []);
  assert.equal(queue.result(first, 'metadata').status, 'cancelled');
  assert.equal(queue.result(second, 'comments').mode, 'active');
  assert.equal(queue.result(third, 'comments').status, 'queued');
  advance(FCAC_PASSIVE_TTL + 1);
  assert.equal(queue.claim('passive'), null);
  assert.equal(queue.active(), true);
  advance(FCAC_ACTIVE_TTL);
  assert.equal(queue.active(), false);
  db.close();
});

test('restart resumes work, retries are delayed and repeated previews are suppressed', () => {
  const { db, options, queue, advance } = fixture();
  queue.enqueue(first, 'comments', 'passive');
  queue.claim('passive');
  const resumed = createFcacQueue(db, options);
  const job = resumed.claim('passive');
  assert.ok(job);
  resumed.finish(job, { retry: true, message: 'Temporary failure' });
  assert.equal(resumed.claim('passive'), null);
  advance(61_000);
  const retry = resumed.claim('passive');
  resumed.finish(retry, { ok: true });
  const old = resumed.result(first, 'comments');
  resumed.enqueue(first, 'comments', 'passive');
  assert.deepEqual(resumed.result(first, 'comments'), old);
  db.close();
});

test('metadata previews complete without requiring a full comment capture', () => {
  const { db, queue } = fixture();
  queue.enqueue(first, 'metadata', 'active', { scope: 'preview' });
  queue.finish(queue.claim('active'), { ok: true });
  assert.equal(queue.active(), false);
  assert.equal(queue.result(first, 'metadata').status, 'complete');
  db.close();
});

test('shared playlist windows retain work until every owner leaves', () => {
  const { db, queue } = fixture();
  queue.replacePassiveWindow('one', [first, second], 1);
  queue.enqueue(first, 'comments', 'passive', { owner: 'one' });
  queue.enqueue(second, 'comments', 'passive', { owner: 'one' });
  queue.replacePassiveWindow('two', [second], 1);
  queue.enqueue(second, 'comments', 'passive', { owner: 'two' });
  queue.replacePassiveWindow('one', [], 2);
  assert.equal(queue.result(first, 'comments').status, 'cancelled');
  assert.equal(queue.result(second, 'comments').status, 'queued');
  queue.replacePassiveWindow('two', [], 2);
  assert.equal(queue.result(second, 'comments').status, 'cancelled');
  db.close();
});

test('late window updates cannot resurrect an abandoned playlist', () => {
  const { db, queue } = fixture();
  assert.equal(queue.replacePassiveWindow('one', [], 3), true);
  assert.equal(queue.replacePassiveWindow('one', [first], 2), false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM fcac_windows').get().n, 0);
  db.close();
});

test('an expired preview releases the video for interactive work', () => {
  const { db, queue, advance } = fixture();
  queue.enqueue(first, 'comments', 'passive', { owner: 'one' });
  const preview = queue.claim('passive');
  advance(FCAC_PASSIVE_TTL + 1);
  queue.enqueue(first, 'metadata', 'active', { scope: 'preview' });
  assert.equal(queue.active(), true);
  const active = queue.claim('active');
  assert.equal(active.objective, 'metadata');
  queue.finish(preview, { ok: true });
  assert.equal(queue.result(first, 'comments').status, 'failed');
  queue.finish(active, { ok: true });
  db.close();
});

test('an expired running preview cannot prevent a new full request', () => {
  const { db, queue, advance } = fixture();
  queue.enqueue(first, 'comments', 'passive');
  const preview = queue.claim('passive');
  advance(FCAC_PASSIVE_TTL + 1);
  const active = queue.enqueue(first, 'comments', 'active');
  assert.notEqual(active.requestId, preview.request_id);
  queue.finish(preview, { ok: true });
  assert.equal(queue.claim('active').scope, 'full');
  db.close();
});

test('passive claims follow the current playlist position', () => {
  const { db, queue } = fixture();
  queue.replacePassiveWindow('one', [first, second, third], 1);
  queue.enqueue(third, 'comments', 'passive', { owner: 'one' });
  queue.enqueue(second, 'comments', 'passive', { owner: 'one' });
  queue.enqueue(first, 'comments', 'passive', { owner: 'one' });
  assert.equal(queue.claim('passive').video_id, first);
  db.close();
});

test('wake recovery releases interrupted slots and rejects late results from the old claim', () => {
  const { db, queue, advance } = fixture();
  queue.enqueue(first, 'comments', 'active');
  const interrupted = queue.claim('active');
  advance(1000);
  const cutoff = 1_000_500;
  advance(20 * 60_000);
  queue.enqueue(second, 'metadata', 'active');
  assert.equal(queue.recoverInterrupted(cutoff), 1);
  const resumed = queue.claim('active');
  assert.equal(resumed.request_id, interrupted.request_id);
  assert.notEqual(resumed.running_token, interrupted.running_token);
  assert.equal(resumed.attempts, 1);
  queue.finish(interrupted, { ok: true });
  assert.equal(queue.result(first, 'comments').status, 'running');
  queue.finish(resumed, { ok: true });
  assert.equal(queue.result(first, 'comments').status, 'complete');
  assert.equal(queue.result(second, 'metadata').status, 'queued');
  db.close();
});

test('wake recovery drops expired passive work and leaves newer claims alone', () => {
  const { db, queue, advance } = fixture();
  queue.replacePassiveWindow('one', [first, second], 1);
  queue.enqueue(first, 'comments', 'passive', { owner: 'one' });
  queue.claim('passive');
  advance(1000);
  const cutoff = 1_000_500;
  advance(1000);
  queue.replacePassiveWindow('two', [second], 1);
  queue.enqueue(second, 'metadata', 'passive', { owner: 'two' });
  queue.claim('passive');
  advance(FCAC_PASSIVE_TTL);
  assert.equal(queue.recoverInterrupted(cutoff), 1);
  assert.equal(queue.result(first, 'comments').status, 'cancelled');
  assert.equal(queue.result(second, 'metadata').status, 'running');
  db.close();
});

test('wake extends only interactive requests that were valid before sleep', () => {
  const { db, queue, advance } = fixture();
  queue.enqueue(first, 'comments', 'active');
  advance(FCAC_ACTIVE_TTL + 1);
  queue.enqueue(second, 'comments', 'active');
  const before = 1_000_000 + FCAC_ACTIVE_TTL + 1000;
  advance(60 * 60_000);
  queue.recoverInterrupted(before);
  assert.equal(queue.claim('active').video_id, second);
  assert.equal(queue.result(first, 'comments').status, 'expired');
  db.close();
});

test('wake recovers a claim made or promoted after the last timer tick', () => {
  const { db, queue, advance } = fixture();
  const before = 1_000_000;
  advance(500);
  queue.enqueue(first, 'comments', 'passive');
  const old = queue.claim('passive');
  queue.enqueue(first, 'comments', 'active');
  advance(20 * 60_000);
  queue.recoverInterrupted(before, { observedAt: 1_201_000, allRunning: true });
  const resumed = queue.claim('active');
  assert.ok(resumed);
  queue.finish(old, { ok: true });
  assert.equal(queue.result(first, 'comments').status, 'running');
  queue.finish(resumed, { ok: true });
  db.close();
});

test('a stuck active lease releases priority and rejects late completion', () => {
  const db = new DatabaseSync(':memory:');
  let time = 1000;
  const expired = [];
  const queue = createFcacQueue(db, { now: () => time, onLeaseExpired: row => expired.push(row.running_token) });
  queue.enqueue(first, 'comments', 'active');
  const job = queue.claim('active');
  time += FCAC_FULL_LEASE + 1;
  queue.expire(true);
  assert.deepEqual(expired, [job.running_token]);
  assert.equal(queue.result(first, 'comments').status, 'queued');
  assert.equal(queue.active(), false);
  queue.finish(job, { ok: true });
  assert.equal(queue.result(first, 'comments').status, 'queued');
  time += 30_001;
  const retry = queue.claim('active');
  assert.notEqual(retry.running_token, job.running_token);
  queue.finish(retry, { ok: true });
  assert.equal(queue.result(first, 'comments').status, 'complete');
  db.close();
});

test('provider retry windows are honored and expired intent is not resurrected', () => {
  const { db, queue, advance } = fixture();
  queue.enqueue(first, 'comments', 'active');
  const job = queue.claim('active');
  queue.finish(job, { retry: true, retryAt: 1_000_000 + 5 * 60_000 });
  advance(4 * 60_000);
  assert.equal(queue.claim('active'), null);
  assert.equal(queue.active(), false);
  advance(60_001);
  assert.ok(queue.claim('active'));
  db.close();
});

test('a provider pause leaves other eligible work available', () => {
  const { db, queue } = fixture();
  queue.enqueue(first, 'comments', 'active');
  queue.enqueue(second, 'comments', 'active');
  assert.equal(queue.claim('active', { isAllowed: row => row.video_id !== first }).video_id, second);
  assert.equal(queue.result(first, 'comments').status, 'queued');
  assert.equal(queue.result(first, 'comments').mode, 'active');
  db.close();
});
