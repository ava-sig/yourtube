import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('one persisted limit gates mixed-source direct downloads and queued work', { timeout: 35000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-download-limit-'));
  const data = path.join(root, 'data');
  const media = path.join(data, 'media');
  await mkdir(media, { recursive: true });
  const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
  ensureCoreDatabaseSchema(db);
  const now = new Date().toISOString();
  const ids = Array.from({ length: 9 }, (_, i) => String(i + 1).padStart(11, '0'));
  const insert = db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
    VALUES (?, ?, 'Fixture', '', '', '', '1:00', '', ?, '', '', 0, ?, ?)`);
  const source = db.prepare(`INSERT INTO external_media_sources (video_id, provider, source_id, source_url, created_at, updated_at)
    VALUES (?, 'x', ?, ?, ?, ?)`);
  for (const [index, id] of ids.entries()) {
    const url = index % 2 ? `https://x.com/fixture/status/${1234567890123456700n + BigInt(index)}` : `https://www.youtube.com/watch?v=${id}`;
    insert.run(id, url, index % 3 ? 'short' : 'video', now, now);
    if (index % 2) source.run(id, url.split('/').at(-1), url, now, now);
  }
  db.prepare("INSERT INTO app_settings VALUES ('media_storage_preference', 'local', ?)").run(now);
  db.close();
  const fake = path.join(root, 'yt-dlp-fixture');
  const log = path.join(root, 'starts');
  await writeFile(fake, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2026.01.01'); process.exit(0); }
if (!args.includes('--output')) process.exit(1);
const url = new URL(args.at(-1));
const id = url.searchParams.get('v') || url.pathname.split('/').at(-1);
fs.appendFileSync(${JSON.stringify(log)}, id + '\\n');
const started = Date.now();
const wait = () => fs.existsSync(${JSON.stringify(root)} + '/release-' + id) || Date.now() - started > 20000
  ? process.exit(1) : setTimeout(wait, 30);
wait();
`, { mode: 0o755 });
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', YOURTUBE_DATA_DIR: data,
      YOURTUBE_MEDIA_DIR: media, YOURTUBE_MEDIA_FALLBACK_DIRS: '', YT_DLP_PATH: fake,
      FFMPEG_PATH: path.join(root, 'missing-ffmpeg'), FFPROBE_PATH: path.join(root, 'missing-ffprobe'),
      YOURTUBE_SHUTDOWN_TIMEOUT_MS: '1000' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output = (output + chunk).slice(-6000); });
  child.stderr.on('data', chunk => { output = (output + chunk).slice(-6000); });
  const starts = async () => { try { return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean); } catch { return []; } };
  const waitFor = async predicate => {
    const deadline = Date.now() + 10000;
    while (!await predicate()) {
      if (child.exitCode !== null || Date.now() > deadline) throw Error('Timed out: ' + output);
      await delay(50);
    }
  };
  const setLimit = limit => fetch(origin + '/api/media-download-limit', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ limit }) });
  const request = id => fetch(origin + '/api/downloads/' + id, { method: 'POST' });
  try {
    await waitFor(async () => { try { return (await fetch(origin + '/api/mode')).ok; } catch { return false; } });
    assert.equal((await (await fetch(origin + '/api/media-download-limit')).json()).limit, 5);
    assert.equal((await setLimit(6)).status, 400);
    for (const id of ids.slice(0, 8)) assert.equal((await request(id)).status, 202, output);
    await waitFor(async () => (await starts()).length >= 5);
    await delay(1200);
    assert.equal((await starts()).length, 5, output);
    assert.equal((await setLimit(10)).status, 200);
    await waitFor(async () => (await starts()).length === 8);
    assert.equal((await setLimit(5)).status, 200);
    assert.equal((await request(ids[8])).status, 202);
    await delay(1200);
    assert.equal((await starts()).length, 8, output);
    const running = await starts();
    for (const id of running.slice(0, 4)) await writeFile(path.join(root, 'release-' + id), '');
    await waitFor(async () => (await starts()).length >= 9);
    const check = new DatabaseSync(path.join(data, 'yourtube.sqlite'), { readOnly: true });
    try { assert.equal(check.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'media_download_concurrency'").get().setting_value, '5'); }
    finally { check.close(); }
  } finally {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});
