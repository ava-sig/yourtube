import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('dismissing paused Shorts prevents automatic reacquisition after a feed refresh', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-dismissal-'));
  const data = path.join(root, 'data');
  await mkdir(data);
  const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
  ensureCoreDatabaseSchema(db);
  const now = new Date().toISOString();
  const ids = ['abcdefghijk', 'lmnopqrstuv', 'wxyz0123456'];
  db.prepare("INSERT INTO app_settings VALUES ('media_storage_preference', 'local', ?)").run(now);
  const video = db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
    VALUES (?, ?, 'Fixture', '', '', '', '', '', 'short', '', '', 0, ?, ?)`);
  const download = db.prepare("INSERT INTO downloads (video_id, status, updated_at) VALUES (?, 'paused', ?)");
  const retry = db.prepare("INSERT INTO download_retry_queue (video_id, status, next_retry_at, updated_at) VALUES (?, ?, '', ?)");
  for (const id of ids) {
    video.run(id, 'https://www.youtube.com/shorts/' + id, now, now);
    download.run(id, now);
    retry.run(id, id === ids[2] ? 'exhausted' : 'paused', now);
  }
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
    const request = async (url, method = 'GET', body) => {
      const response = await fetch(origin + url, { method, headers: body ? { 'content-type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined });
      return { status: response.status, body: await response.json() };
    };
    assert.equal((await request('/api/shorts')).body.length, 3);
    const dismissed = await request('/api/downloads/paused', 'DELETE');
    assert.equal(dismissed.status, 200);
    assert.equal(dismissed.body.deleted, 3);
    const feed = (await request('/api/shorts')).body;
    assert.ok(feed.every(item => item.downloadDismissedAt));
    const batch = await request('/api/shorts/download-batch', 'POST', { ids });
    assert.equal(batch.status, 202);
    assert.deepEqual(batch.body.skipped.map(item => item.code), ['dismissed', 'dismissed', 'dismissed']);
    const automatic = await request('/api/downloads/' + ids[0], 'POST');
    assert.equal(automatic.status, 409);
    assert.equal(automatic.body.code, 'download_dismissed');
    assert.equal(db.prepare('SELECT count(*) AS n FROM download_dismissals').get().n, 3);
    assert.equal(db.prepare('SELECT count(*) AS n FROM download_retry_queue').get().n, 0);
  } finally {
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      await exit;
    }
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
