import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('completed Shorts play while both integrity slots are busy and another check is queued', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-playback-check-'));
  const data = path.join(root, 'data');
  const media = path.join(data, 'media');
  const shorts = path.join(media, 'shorts');
  await mkdir(data);
  await mkdir(shorts, { recursive: true });
  const ids = ['abcdefghijk', 'lmnopqrstuv', 'wxyz0123456', 'ABCD0123456'];
  const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
  ensureCoreDatabaseSchema(db);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO app_settings VALUES ('media_storage_preference', 'local', ?)").run(now);
  const video = db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
    VALUES (?, '', 'Fixture', '', '', '', '', '', 'short', '', '', 0, ?, ?)`);
  const download = db.prepare("INSERT INTO downloads (video_id, status, stage, updated_at) VALUES (?, 'downloading', ?, ?)");
  for (const [index, id] of ids.entries()) {
    video.run(id, now, now);
    download.run(id, index === 3 ? 'Downloading media' : 'Verifying media integrity…', now);
    await writeFile(path.join(shorts, id + '.mp4'), 'completed media fixture ' + id);
  }
  const gate = path.join(root, 'release');
  const ffmpeg = path.join(root, 'ffmpeg-fixture');
  await writeFile(ffmpeg, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('-version')) process.exit(0);
const wait = () => fs.existsSync(${JSON.stringify(gate)}) ? process.exit(0) : setTimeout(wait, 25);
wait();
`, { mode: 0o755 });
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', YOURTUBE_DATA_DIR: data,
      YOURTUBE_MEDIA_DIR: media, YOURTUBE_MEDIA_FALLBACK_DIRS: '', FFMPEG_PATH: ffmpeg,
      FFPROBE_PATH: path.join(root, 'missing-ffprobe'), YOURTUBE_KEEP_TRANSCRIPTION_AUDIO: 'off',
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
      await delay(50);
    }
    for (const id of ids.slice(0, 3)) {
      const response = await fetch(origin + '/api/downloads/' + id, { method: 'POST' });
      assert.equal(response.status, 202, output);
      assert.equal((await response.json()).playableDuringIntegrity, true, output);
    }
    const third = await (await fetch(origin + '/api/downloads/' + ids[2])).json();
    assert.equal(third.integrityQueued, true, output);
    for (const id of ids.slice(0, 3)) {
      const response = await fetch(origin + '/media/' + id + '.mp4', { headers: { range: 'bytes=0-8' } });
      assert.equal(response.status, 206, output);
      assert.equal(await response.text(), 'completed');
    }
    assert.equal((await fetch(origin + '/media/' + ids[3] + '.mp4')).status, 404);
    await writeFile(gate, '');
    for (const id of ids.slice(0, 3)) {
      for (;;) {
        const state = await (await fetch(origin + '/api/downloads/' + id)).json();
        if (state.status === 'ready') break;
        if (Date.now() > deadline) throw new Error('Verification did not finish: ' + output);
        await delay(50);
      }
    }
  } finally {
    await writeFile(gate, '');
    if (child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      await exit;
    }
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
