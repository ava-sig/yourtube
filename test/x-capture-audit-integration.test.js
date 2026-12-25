import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('X checkpoints survive retries and link to their originating acquisition', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-x-audit-'));
  const data = path.join(root, 'data');
  await mkdir(data);
  const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
  ensureCoreDatabaseSchema(db);
  const now = new Date().toISOString();
  const videoId = 'abcdefghijk';
  const sourceId = '123456789';
  const sourceUrl = 'https://x.com/example/status/' + sourceId;
  const originRun = randomUUID();
  const originAcquisition = randomUUID();
  const orphanCapture = randomUUID();
  db.prepare("INSERT INTO app_settings VALUES ('media_storage_preference', 'local', ?)").run(now);
  db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
    VALUES (?, ?, 'Fixture', '', '', '', '', '', 'short', '', '', 0, ?, ?)`).run(videoId, sourceUrl, now, now);
  db.prepare(`INSERT INTO external_media_sources (video_id, provider, source_id, source_url, created_at, updated_at)
    VALUES (?, 'x', ?, ?, ?, ?)`).run(videoId, sourceId, sourceUrl, now, now);
  db.prepare(`INSERT INTO browser_metadata_capture_queue
    (video_id, provider, objective, source_url, status, next_attempt_at, message, created_at, updated_at)
    VALUES (?, 'x', 'replies', ?, 'queued', '', '', ?, ?)`).run(videoId, sourceUrl, now, now);
  db.prepare('INSERT INTO x_acquisition_observations VALUES (?, ?, ?, ?, ?)')
    .run(videoId, originRun, originAcquisition, now, now);
  db.prepare(`INSERT INTO browser_capture_audit
    (capture_id, run_id, video_id, provider, objective, started_at) VALUES (?, ?, ?, 'x', 'replies', ?)`)
    .run(orphanCapture, originRun, videoId, now);
  db.prepare('INSERT INTO browser_capture_origins VALUES (?, ?, ?)').run(orphanCapture, originRun, originAcquisition);
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const preload = path.join(root, 'fixture.mjs');
  await writeFile(preload, `const original = globalThis.fetch;
    globalThis.fetch = (input, ...args) => new URL(typeof input === 'string' || input instanceof URL ? input : input.url).origin === '${origin}'
      ? original(input, ...args) : Promise.resolve(new Response(null, { status: 204 }));`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
      YOURTUBE_DATA_DIR: data, YOURTUBE_MEDIA_DIR: path.join(root, 'media'), YOURTUBE_MEDIA_FALLBACK_DIRS: '',
      YOURTUBE_SHUTDOWN_TIMEOUT_MS: '1000' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output = (output + chunk).slice(-6000); });
  child.stderr.on('data', chunk => { output = (output + chunk).slice(-6000); });
  try {
    const deadline = Date.now() + 12000;
    for (;;) {
      try { if ((await fetch(origin + '/api/mode')).ok) break; } catch {}
      if (Date.now() > deadline || child.exitCode !== null) throw new Error('Server did not start: ' + output);
      await delay(100);
    }
    const recovered = db.prepare('SELECT outcome, finished_at, metrics_json FROM browser_capture_audit WHERE capture_id=?').get(orphanCapture);
    assert.equal(recovered.outcome, 'interrupted');
    assert.ok(recovered.finished_at);
    assert.equal(JSON.parse(recovered.metrics_json).stopReason, 'orphaned-capture');
    const recoveryEvent = db.prepare(`SELECT details_json FROM system_action_ledger
      WHERE action='acquisition.capture.finished' AND entity_id=?`).get(orphanCapture);
    assert.equal(JSON.parse(recoveryEvent.details_json).acquisitionId, originAcquisition);
    const runId = randomUUID();
    const claim = await (await fetch(origin + '/api/extension/metadata-capture-jobs?runId=' + runId)).json();
    assert.equal(claim.job?.runId, runId, output);
    const captureId = claim.job.captureId;
    const batch = { captureId, batchId: randomUUID(), checkpoint: true, sourceUrl,
      readerVersion: 'x-dom-replies-v6', comments: [
        { id: sourceId, text: 'Original', replyCount: 2 },
        { id: '123456790', parent: sourceId, text: 'Reply' }
      ], metrics: { observedReplies: 1, expectedReplies: 2, elapsedMs: 10000, scrollSteps: 3 } };
    const post = async body => {
      const response = await fetch(origin + '/api/external-media/replies', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    assert.equal((await post(batch)).checkpoint, true);
    assert.equal((await post(batch)).duplicate, true);
    const report = await (await fetch(origin + '/api/acquisition-runs/' + originRun)).json();
    assert.equal(report.browserCaptures[0].captureId, captureId);
    assert.equal(report.browserCaptures[0].originAcquisitionId, originAcquisition);
    assert.equal(report.totals.newRepliesSaved, 1);
    assert.equal(report.totals.checkpoints, 1);
    assert.equal(report.totals.running, 1);
    const ledger = await (await fetch(origin + '/api/system-ledger?runId=' + originRun + '&action=acquisition.capture.batch')).json();
    assert.equal(ledger.events.length, 1);
    const final = await post({ captureId, sourceUrl, readerVersion: 'x-dom-replies-v6', complete: true,
      comments: [...batch.comments, { id: '123456791', parent: sourceId, text: 'Second reply' }],
      metrics: { observedReplies: 2, expectedReplies: 2, elapsedMs: 18000, stopReason: 'timeline-settled' } });
    assert.equal(final.complete, true);
    const finished = await (await fetch(origin + '/api/acquisition-runs/' + originRun)).json();
    assert.equal(finished.browserCaptures[0].outcome, 'completed');
    assert.equal(finished.totals.newRepliesSaved, 2);
    assert.equal(finished.totals.checkpoints, 1);
    assert.equal(finished.browserCaptures[0].metrics.stopReason, 'timeline-settled');

    // A later refresh gets the saved IDs and may finish with only the root
    // when the previously persisted replies already satisfy the count.
    db.prepare(`UPDATE browser_metadata_capture_queue SET status = 'queued', updated_at = ? WHERE video_id = ?`)
      .run(new Date(Date.now() + 1000).toISOString(), videoId);
    const refresh = await (await fetch(origin + '/api/extension/metadata-capture-jobs?runId=' + randomUUID())).json();
    assert.deepEqual(refresh.job?.knownReplyIds, ['123456790', '123456791']);
    const refreshed = await post({ captureId: refresh.job.captureId, sourceUrl, readerVersion: 'x-dom-replies-v6',
      complete: true, comments: [batch.comments[0]], metrics: { observedReplies: 0, knownRepliesObserved: 0 } });
    assert.equal(refreshed.complete, true);
  } finally {
    const exit = once(child, 'exit');
    child.kill('SIGTERM');
    await exit;
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
