import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = fileURLToPath(new URL('../', import.meta.url));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('local FCAC requests run through the server and preserve a full comment snapshot', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'yourtube-fcac-'));
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const preload = path.join(dir, 'offline-probe.mjs');
  const extractor = path.join(dir, 'extractor.mjs');
  await writeFile(preload, `const realFetch = globalThis.fetch;
    globalThis.fetch = (url, ...args) => String(url).endsWith('/generate_204')
      ? Promise.resolve(new Response(null, {status: 204}))
      : /^https?:\\/\\/(127\\.0\\.0\\.1|localhost)(:|\\/)/.test(String(url))
        ? realFetch(url, ...args) : Promise.reject(Error('External request disabled in test'));`);
  await writeFile(extractor, `#!/usr/bin/env node
    const info = { id: 'abcdefghijk', title: 'A test video', channel: 'Test channel',
      duration: 60, upload_date: '20261201', comments: [{id:'comment1', text:'A reply', author:'Reader'}] };
    setTimeout(() => console.log(JSON.stringify(info)), 400);`);
  await chmod(extractor, 0o700);
  const child = spawn(process.execPath, ['--import', preload, 'server.js'], {
    cwd: root, env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
      YOURTUBE_DATA_DIR: dir, YT_DLP_PATH: extractor }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const base = `http://127.0.0.1:${port}`;
  let db;
  try {
    for (let i = 0; i < 100 && !output.includes('YourTube local feed:'); i++) {
      if (child.exitCode !== null) throw Error(output);
      await wait(100);
    }
    assert.match(output, /YourTube local feed:/);
    db = new DatabaseSync(path.join(dir, 'yourtube.sqlite'));
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO videos (video_id,url,title,channel,thumbnail,avatar,duration,meta,kind,section,topic,position,first_seen,last_seen)
      VALUES (?, ?, ?, '', '', '', '', '', 'short', '', '', 0, ?, ?)`)
      .run('abcdefghijk', 'https://www.youtube.com/watch?v=abcdefghijk', 'abcdefghijk', now, now);
    const post = await fetch(`${base}/api/fcac/requests`, { method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'active', owner: '12345678-1234-4234-8234-123456789abc',
        ids: ['abcdefghijk'], objectives: ['metadata', 'comments'] }) });
    assert.equal(post.status, 202, await post.text());
    for (let i = 0; i < 150; i++) {
      const rows = db.prepare('SELECT status FROM fcac_requests').all();
      if (rows.length === 2 && rows.every(row => row.status === 'complete')) break;
      await wait(100);
    }
    assert.deepEqual(db.prepare('SELECT status FROM fcac_requests ORDER BY objective').all().map(row => row.status),
      ['complete', 'complete'], output);
    const comments = await (await fetch(`${base}/api/videos/abcdefghijk/comments`)).json();
    assert.equal(comments.comments[0].text, 'A reply');
    assert.equal((await (await fetch(`${base}/api/extension/fcac-state`)).json()).active, false);

    // Resolving a previously unknown ID queues metadata without a second
    // client request, and the saved title becomes visible to the player.
    const directId = 'uvwxyz12345';
    const resolved = await fetch(`${base}/api/videos/resolve`, { method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ videoId: directId }) });
    assert.equal(resolved.status, 201);
    for (let i = 0; i < 150; i++) {
      if (db.prepare("SELECT status FROM fcac_requests WHERE video_id=? AND objective='metadata'").get(directId)?.status === 'complete') break;
      await wait(100);
    }
    assert.equal(db.prepare("SELECT status FROM fcac_requests WHERE video_id=? AND objective='metadata'").get(directId)?.status, 'complete', output);
    const directVideo = await (await fetch(`${base}/api/videos/${directId}`)).json();
    assert.equal(directVideo.title, 'A test video');
    assert.equal(directVideo.channel, 'Test channel');

    db.prepare(`INSERT INTO videos (video_id,url,title,channel,thumbnail,avatar,duration,meta,kind,section,topic,position,first_seen,last_seen)
      VALUES (?, ?, ?, '', '', '', '', '', 'short', '', '', 0, ?, ?)`)
      .run('lmnopqrstuv', 'https://www.youtube.com/watch?v=lmnopqrstuv', 'Second video', now, now);
    const preview = await fetch(`${base}/api/fcac/requests`, { method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'passive', owner: '12345678-1234-4234-8234-123456789abc', revision: 1,
        ids: ['lmnopqrstuv'], objectives: ['comments'] }) });
    assert.equal(preview.status, 202);
    for (let i = 0; i < 100; i++) {
      if (db.prepare("SELECT status FROM fcac_requests WHERE video_id='lmnopqrstuv'").get()?.status === 'complete') break;
      await wait(100);
    }
    assert.equal(db.prepare("SELECT status FROM fcac_requests WHERE video_id='lmnopqrstuv'").get()?.status, 'complete', output);
    assert.match(db.prepare("SELECT message FROM video_comments WHERE video_id='lmnopqrstuv'").get().message, /^FCAC preview/);
    assert.equal(db.prepare("SELECT 1 FROM comment_backfill_queue WHERE video_id='lmnopqrstuv'").get(), undefined);

    // A complete X conversation can coexist with missing video metadata.
    // Skipping the already-complete comments must still queue metadata.
    const sourceId = '2134270946068554000';
    const sourceUrl = `https://x.com/example/status/${sourceId}`;
    const imported = await fetch(`${base}/api/external-media`, { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceUrl, metadataOnly: true }) });
    assert.equal(imported.status, 200, await imported.clone().text());
    const { id: xId } = await imported.json();
    db.prepare("UPDATE videos SET title=?, channel='' WHERE video_id=?").run(xId, xId);
    db.prepare(`INSERT INTO media_comment_feeds (video_id,provider,provider_item_id,status,source_url,parser_version,comments_json,updated_at)
      VALUES (?, 'x', ?, 'ready', ?, 'x-dom-replies-v6', ?, ?)`)
      .run(xId, sourceId, sourceUrl, JSON.stringify([{ id: sourceId, text: 'Original', replyCount: 1 }, { id: '2', text: 'Reply' }]), now);
    const xRequest = await fetch(`${base}/api/fcac/requests`, { method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'active', owner: '12345678-1234-4234-8234-123456789abc',
        ids: [xId], objectives: ['metadata', 'comments'] }) });
    assert.equal(xRequest.status, 202);
    assert.deepEqual((await xRequest.json()).requests.map(item => item.objective), ['metadata']);
    let xJob;
    for (let i = 0; i < 50 && !xJob; i++) {
      xJob = (await (await fetch(`${base}/api/extension/metadata-capture-jobs?interactiveOnly=1`)).json()).job;
      if (!xJob) await wait(100);
    }
    assert.equal(xJob?.videoId, xId, output + JSON.stringify({
      fcac: db.prepare('SELECT * FROM fcac_requests WHERE video_id=?').all(xId),
      browser: db.prepare('SELECT * FROM browser_metadata_capture_queue WHERE video_id=?').all(xId)
    }));
    db.prepare("UPDATE media_comment_feeds SET status='partial' WHERE video_id=?").run(xId);
    const partial = await fetch(`${base}/api/external-media/replies`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ captureId: xJob.captureId, sourceUrl, readerVersion: 'x-dom-replies-v5',
        complete: false, completedBranches: ['2'], comments: [
          { id: sourceId, text: 'Original post', replyCount: 3 },
          { id: '2', parent: sourceId, text: 'First reply' }
        ] })
    });
    assert.equal(partial.status, 202, await partial.clone().text());
    const progress = db.prepare("SELECT completed_branches, next_attempt_at, status FROM browser_metadata_capture_queue WHERE video_id=?").get(xId);
    assert.deepEqual(JSON.parse(progress.completed_branches), ['2']);
    assert.equal(progress.status, 'retry');
    assert.ok(Date.parse(progress.next_attempt_at) > Date.now());
    await wait(1200);
    assert.equal((await (await fetch(`${base}/api/extension/metadata-capture-jobs?interactiveOnly=1`)).json()).job, null);
    // Advance the provider retry window in the isolated test database.
    db.prepare("UPDATE browser_metadata_capture_queue SET next_attempt_at='' WHERE video_id=?").run(xId);
    db.prepare("UPDATE fcac_requests SET due_at=0 WHERE video_id=? AND status='queued'").run(xId);
    let resumed;
    for (let i = 0; i < 50 && !resumed; i++) {
      resumed = (await (await fetch(`${base}/api/extension/metadata-capture-jobs`)).json()).job;
      if (!resumed) await wait(100);
    }
    assert.equal(resumed?.videoId, xId, output);
    assert.deepEqual(resumed.completedBranches, ['2']);
    assert.ok(resumed.priorCommentIds.includes('2'));

    // Reproduce a lease expiring after the browser loses its claim. A
    // scheduled retry must not keep the comments endpoint in loading.
    db.prepare("DELETE FROM media_comment_feeds WHERE video_id=?").run(xId);
    db.prepare("UPDATE fcac_requests SET status='expired', running_token='', lease_until=0 WHERE video_id=? AND objective='comments'").run(xId);
    const retryAt = new Date(Date.now() + 300_000).toISOString();
    db.prepare(`UPDATE browser_metadata_capture_queue SET status='retry', capture_id='', fcac_token='',
      next_attempt_at=?, message='Interactive capture lease expired.' WHERE video_id=?`).run(retryAt, xId);
    const retryComments = await (await fetch(`${base}/api/videos/${xId}/comments`)).json();
    assert.equal(retryComments.status, 'unavailable', JSON.stringify(retryComments));
    assert.equal(retryComments.captureStatus, 'retry');
    assert.equal(retryComments.nextAttemptAt, retryAt);
  } finally {
    db?.close();
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
