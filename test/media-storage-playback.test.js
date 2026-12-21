import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { get } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function unusedPort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

test('a library move completes while an existing playback response remains open', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-move-playback-'));
  const data = path.join(root, 'data');
  const external = path.join(root, 'external', 'media');
  await mkdir(data, { recursive: true });
  await mkdir(external, { recursive: true });
  const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
  ensureCoreDatabaseSchema(db);
  db.prepare("INSERT INTO app_settings VALUES ('media_storage_preference', 'local', ?)").run(new Date().toISOString());
  const port = await unusedPort();
  const origin = `http://127.0.0.1:${port}`;
  // Keep the isolated server's connectivity probes within the test fixture.
  const preload = path.join(root, 'offline-fixture.mjs');
  await writeFile(preload, `const original = globalThis.fetch;
    globalThis.fetch = (input, ...args) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      return url.origin === '${origin}' ? original(input, ...args) : Promise.resolve(new Response(null, { status: 204 }));
    };`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      YOURTUBE_DATA_DIR: data, YOURTUBE_MEDIA_DIR: external, YOURTUBE_MEDIA_FALLBACK_DIRS: '',
      YOURTUBE_IMAGE_CACHE_DIR: path.join(root, 'external', 'images'),
      YOURTUBE_QUARANTINE_DIR: path.join(root, 'external', 'quarantine'),
      YOURTUBE_TRANSCRIPTION_AUDIO_DIR: path.join(root, 'external', 'audio'),
      YOURTUBE_TORRENT_STAGING_DIR: path.join(root, 'external', 'staging'),
      YOURTUBE_SHUTDOWN_TIMEOUT_MS: '1000' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output = (output + chunk).slice(-6000); });
  child.stderr.on('data', chunk => { output = (output + chunk).slice(-6000); });
  let playback;
  try {
    const deadline = Date.now() + 12000;
    while (true) {
      try { if ((await fetch(`${origin}/api/mode`)).ok) break; } catch {}
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`Fixture server did not start. ${output}`);
      await delay(100);
    }
    const id = 'abcdefghijk';
    const media = Buffer.alloc(32 * 1024 * 1024, 0x5a);
    const source = path.join(data, 'media', `${id}.mp4`);
    const destination = path.join(external, `${id}.mp4`);
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, media);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
      VALUES (?, '', 'Fixture', '', '', '', '', '', 'video', '', '', 0, ?, ?)`).run(id, now, now);
    db.prepare(`INSERT INTO downloads (video_id, status, updated_at, acquired_at, integrity_status)
      VALUES (?, 'ready', ?, ?, 'unchecked')`).run(id, now, now);
    playback = await new Promise((resolve, reject) => {
      const request = get(`${origin}/media/${id}`, { headers: { Range: 'bytes=0-' } }, response => {
        response.pause();
        resolve(response);
      });
      request.once('error', reject);
    });
    assert.equal(playback.statusCode, 206);
    const move = await fetch(`${origin}/api/media-storage/move`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ destination: 'external' })
    });
    assert.equal(move.status, 202, output);
    const moveDeadline = Date.now() + 10000;
    while (true) {
      const present = await stat(destination).catch(() => null);
      const original = await stat(source).catch(() => null);
      if (present?.size === media.length && !original) break;
      if (Date.now() > moveDeadline) throw new Error(`Move did not complete during playback. ${output}`);
      await delay(50);
    }
    const range = await fetch(`${origin}/media/${id}`, { headers: { Range: 'bytes=100-199' } });
    assert.equal(range.status, 206);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), media.subarray(100, 200));
    const hash = createHash('sha256');
    for await (const chunk of playback) hash.update(chunk);
    assert.equal(hash.digest('hex'), createHash('sha256').update(media).digest('hex'));
  } finally {
    playback?.destroy();
    db.close();
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), delay(3000)]);
      if (child.exitCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    }
    await rm(root, { recursive: true, force: true });
  }
});
