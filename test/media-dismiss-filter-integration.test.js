import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
test('delete and dismiss and editable X character rules work in an isolated library', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-action-'));
  const data = path.join(root, 'data');
  await mkdir(path.join(data, 'media', 'shorts'), { recursive: true });
  const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
  ensureCoreDatabaseSchema(db);
  const now = new Date().toISOString();
  const id = 'abcdefghijk';
  db.prepare("INSERT INTO app_settings VALUES ('media_storage_preference', 'local', ?)").run(now);
  db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
    VALUES (?, '', 'Fixture', '', '', '', '0:03', '', 'short', '', '', 0, ?, ?)`).run(id, now, now);
  db.prepare("INSERT INTO downloads (video_id, status, updated_at) VALUES (?, 'ready', ?)").run(id, now);
  db.prepare("INSERT INTO download_retry_queue (video_id, status, next_retry_at, updated_at) VALUES (?, 'pending', '', ?)").run(id, now);
  const topicKey = 'xtrend-12345678901234567890';
  db.prepare(`INSERT INTO x_trending_topics (topic_key, label, query, search_url, sort_position, first_seen, last_seen, active)
    VALUES (?, 'News', 'News', '', 0, ?, ?, 1)`).run(topicKey, now, now);
  db.prepare("INSERT INTO x_trending_topic_videos (topic_key, video_id, first_seen, last_seen) VALUES (?, ?, ?, ?)").run(topicKey, id, now, now);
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
  const child = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
      YOURTUBE_DATA_DIR: data, YOURTUBE_MEDIA_DIR: '', YOURTUBE_MEDIA_FALLBACK_DIRS: '', YOURTUBE_SHUTDOWN_TIMEOUT_MS: '1000' },
    stdio: ['ignore', 'pipe', 'pipe'] });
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
    const media = path.join(data, 'media', 'shorts', id + '.webm');
    await writeFile(media, 'fixture media');
    const dismissed = await request('/api/downloads/delete-and-dismiss', 'POST', { videoIds: [id] });
    assert.equal(dismissed.body.dismissed, 1, JSON.stringify(dismissed.body));
    await assert.rejects(access(media));
    assert.equal(db.prepare('SELECT title FROM videos WHERE video_id = ?').get(id).title, 'Fixture');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM download_retry_queue').get().n, 0);
    const retry = await request('/api/downloads/' + id, 'POST');
    assert.equal(retry.body.code, 'download_dismissed');
    const rules = await request('/api/x-topic-character-blacklist', 'PUT', { rules: [{ character: '東', blocked: true }] });
    assert.equal(rules.status, 200);
    assert.ok(rules.body.rules.some(rule => rule.character === '東' && rule.blocked));
    const allowed = await request('/api/x-topic-character-blacklist', 'PUT', { rules: [{ character: '東', blocked: false }] });
    assert.equal(allowed.body.rules.find(rule => rule.character === '東').blocked, 0);
    const trends = await request('/api/videos/' + id + '/x-trends');
    assert.equal(trends.body.topics[0].topicKey, topicKey);
    const blocked = await request('/api/x-trend-blacklist', 'PUT', { topicKey, blocked: true });
    assert.equal(blocked.body.topics[0].topicKey, topicKey);
    assert.equal((await request('/api/homepage-categories')).body.some(topic => topic.key === topicKey), false);
    const unblocked = await request('/api/x-trend-blacklist', 'PUT', { topicKey, blocked: false });
    assert.equal(unblocked.body.topics.length, 0);
    assert.equal((await request('/api/homepage-categories')).body.some(topic => topic.key === topicKey), true);
  } finally {
    if (child.exitCode === null) { const exit = once(child, 'exit'); child.kill('SIGTERM'); await exit; }
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
