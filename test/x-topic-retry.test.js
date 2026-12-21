import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const schedulerSource = await readFile(new URL('../extension/acquisition-scheduler.js', import.meta.url), 'utf8');

test('partial X runs retry with bounded backoff and success restores hourly cadence', () => {
  const context = {};
  runInNewContext(schedulerSource, context);
  const scheduler = context.YourTubeAcquisitionScheduler;
  const now = Date.parse('2026-12-21T17:00:00Z');
  let schedule = scheduler.normalize(null, now);
  for (const [index, minutes] of [15, 30, 60, 60].entries()) {
    const time = now + index * 1000;
    schedule = scheduler.markStarted(schedule, 'x-trends', { now: time });
    schedule = scheduler.markFinished(schedule, 'x-trends', { success: true, partial: true, now: time });
    const job = scheduler.normalize(schedule, time).jobs['x-trends'];
    assert.equal(job.status, 'retry');
    assert.equal(Date.parse(job.nextRunAt) - time, minutes * 60_000);
  }
  schedule = scheduler.markFinished(schedule, 'x-trends', { success: true, now });
  const job = scheduler.normalize(schedule, now).jobs['x-trends'];
  assert.equal(job.status, 'scheduled');
  assert.equal(job.partialStreak, 0);
  assert.equal(Date.parse(job.nextRunAt) - now, 60 * 60_000);
});

test('partial retry delay starts at completion of a long acquisition', () => {
  const context = {};
  runInNewContext(schedulerSource, context);
  const scheduler = context.YourTubeAcquisitionScheduler;
  const now = Date.parse('2026-12-21T17:00:00Z');
  const started = scheduler.markStarted(scheduler.normalize(null, now), 'x-trends', { now });
  const finished = scheduler.markFinished(started, 'x-trends', { success: true, partial: true, now: now + 600_000 });
  assert.equal(Date.parse(scheduler.normalize(finished, now + 600_000).jobs['x-trends'].nextRunAt), now + 1_500_000);
});
