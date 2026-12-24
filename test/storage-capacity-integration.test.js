import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { if (await check()) return; } catch {}
    await delay(100);
  }
  throw new Error('Timed out waiting for fixture state.');
}

test('full external storage routes new downloads locally and pauses existing drive transfers', { timeout: 45000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-capacity-integration-'));
  const data = path.join(root, 'data'), external = path.join(root, 'external', 'media');
  const full = path.join(root, 'full');
  await mkdir(data, { recursive: true });
  await mkdir(external, { recursive: true });
  const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
  ensureCoreDatabaseSchema(db);
  const now = new Date().toISOString();
  const insert = db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta,
    kind, section, topic, position, first_seen, last_seen) VALUES (?, ?, 'Fixture', '', '', '', '1:00', '', 'video', '', '', 0, ?, ?)`);
  for (const id of ['localtest01', 'drivetest01']) insert.run(id, `https://www.youtube.com/watch?v=${id}`, now, now);
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const preload = path.join(root, 'capacity-fixture.mjs');
  await writeFile(preload, `import fs from 'node:fs';
    import promises from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const original = promises.statfs;
    const fake = async (directory, options) => {
      if (String(directory).startsWith(${JSON.stringify(external)}) && fs.existsSync(${JSON.stringify(full)}))
        return { bavail: 0n, bsize: 4096n };
      return original(directory, options);
    };
    promises.statfs = fake;
    fs.promises.statfs = fake;
    syncBuiltinESMExports();
    const fetchOriginal = globalThis.fetch;
    globalThis.fetch = (input, ...args) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      return url.origin === ${JSON.stringify(origin)} ? fetchOriginal(input, ...args) : Promise.resolve(new Response(null, { status: 204 }));
    };`);
  const downloader = path.join(root, 'fake-downloader');
  await writeFile(downloader, '#!/usr/bin/env node\nprocess.on("SIGINT", () => process.exit(1));\nconsole.log("YT_PROGRESS:12%");\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1',
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, YT_DLP_PATH: downloader,
      YOURTUBE_TRANSCRIPTION_AUDIO_DIR: '', YOURTUBE_QUARANTINE_DIR: '', YOURTUBE_TORRENT_STAGING_DIR: '',
      YOURTUBE_DATA_DIR: data, YOURTUBE_MEDIA_DIR: external, YOURTUBE_MEDIA_FALLBACK_DIRS: '',
      YOURTUBE_TORRENT_STAGING_DIR: '', YOURTUBE_QUARANTINE_DIR: '', YOURTUBE_TRANSCRIPTION_AUDIO_DIR: '',
      YOURTUBE_IMAGE_CACHE_DIR: path.join(root, 'external', 'images'), YOURTUBE_SHUTDOWN_TIMEOUT_MS: '1000' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output = (output + chunk).slice(-6000); });
  child.stderr.on('data', chunk => { output = (output + chunk).slice(-6000); });
  const capacity = async () => (await (await fetch(`${origin}/api/media-folder/status`)).json()).storage.capacity;
  const location = id => db.prepare('SELECT directory, paused_for_space AS paused FROM download_storage_locations WHERE video_id = ?').get(id);
  try {
    await waitFor(async () => { const state = await capacity(); return !state.full; });
    await waitFor(async () => (await (await fetch(`${origin}/api/media-folder/status`)).json()).storage.activeDirectory === external);
    await writeFile(full, '');
    await waitFor(async () => (await capacity()).full);
    assert.equal((await fetch(`${origin}/api/downloads/localtest01`, { method: 'POST' })).status, 202);
    await waitFor(() => Boolean(location('localtest01')));
    assert.equal(location('localtest01').directory, path.join(data, 'media'));
    await unlink(full);
    await waitFor(async () => !(await capacity()).full);
    assert.equal((await fetch(`${origin}/api/downloads/drivetest01`, { method: 'POST' })).status, 202);
    await waitFor(() => Boolean(location('drivetest01')));
    assert.equal(location('drivetest01').directory, external);
    await writeFile(full, '');
    await waitFor(() => location('drivetest01')?.paused === 1);
    await waitFor(async () => (await (await fetch(`${origin}/api/downloads/drivetest01`)).json()).status === 'paused');
    assert.equal(location('localtest01').paused, 0);
    await unlink(full);
    try { await waitFor(() => location('drivetest01')?.paused === 0); }
    catch (error) { throw new Error(`Recovery did not resume: ${JSON.stringify({ location: location('drivetest01'), capacity: await capacity() })}`, { cause: error }); }
    assert.equal(location('drivetest01').directory, external);
  } catch (error) {
    throw new Error(`${error.message}\n${output}`, { cause: error });
  } finally {
    child.kill('SIGTERM');
    if (child.exitCode === null && child.signalCode === null) await once(child, 'close');
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a requested move waits for external space before switching the active library', { timeout: 45000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-capacity-move-'));
  const data = path.join(root, 'data'), external = path.join(root, 'external', 'media');
  const full = path.join(root, 'full');
  await mkdir(data, { recursive: true });
  await mkdir(external, { recursive: true });
  await writeFile(full, '');
  const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
  ensureCoreDatabaseSchema(db);
  db.prepare("INSERT INTO app_settings VALUES ('media_storage_preference', 'local', ?)").run(new Date().toISOString());
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const preload = path.join(root, 'capacity-fixture.mjs');
  await writeFile(preload, `import fs from 'node:fs';
    import promises from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const original = promises.statfs;
    promises.statfs = async (directory, options) => {
      if (String(directory).startsWith(${JSON.stringify(external)}) && fs.existsSync(${JSON.stringify(full)}))
        return { bavail: 0n, bsize: 4096n };
      return original(directory, options);
    };
    syncBuiltinESMExports();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, ...args) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      return url.origin === ${JSON.stringify(origin)} ? originalFetch(input, ...args) : Promise.resolve(new Response(null, { status: 204 }));
    };`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      YOURTUBE_TRANSCRIPTION_AUDIO_DIR: '', YOURTUBE_QUARANTINE_DIR: '', YOURTUBE_TORRENT_STAGING_DIR: '',
      YOURTUBE_IMAGE_CACHE_DIR: '',
      YOURTUBE_DATA_DIR: data, YOURTUBE_MEDIA_DIR: external, YOURTUBE_MEDIA_FALLBACK_DIRS: '', YOURTUBE_SHUTDOWN_TIMEOUT_MS: '1000' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output = (output + chunk).slice(-6000); });
  child.stderr.on('data', chunk => { output = (output + chunk).slice(-6000); });
  const status = async () => (await (await fetch(`${origin}/api/media-folder/status`)).json()).storage;
  try {
    await waitFor(async () => (await status()).capacity.full);
    const requestMove = () => fetch(`${origin}/api/media-storage/move`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ destination: 'external' }) });
    const responses = await Promise.all([requestMove(), requestMove()]);
    assert.deepEqual(responses.map(response => response.status).sort(), [202, 409]);
    await waitFor(async () => (await status()).phase === 'waiting-for-space');
    assert.equal((await status()).activeDirectory, path.join(data, 'media'));
    await unlink(full);
    await waitFor(async () => { const state = await status(); return state.state === 'ready' && state.activeDirectory === external; });
  } catch (error) {
    throw new Error(`${error.message}\n${output}`, { cause: error });
  } finally {
    child.kill('SIGTERM');
    if (child.exitCode === null && child.signalCode === null) await once(child, 'close');
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
