import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, stat, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a scan reuses an unchanged verified file and still checks a new file', { timeout: 35000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-verified-scan-'));
  const data = path.join(root, 'data');
  const media = path.join(data, 'media');
  await mkdir(media, { recursive: true });
  const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
  ensureCoreDatabaseSchema(db);
  // The server adds these columns when upgrading an existing database.
  db.exec("ALTER TABLE downloads ADD COLUMN integrity_checksum TEXT NOT NULL DEFAULT ''");
  const now = new Date().toISOString();
  db.prepare("INSERT INTO app_settings VALUES ('media_storage_preference', 'local', ?)").run(now);
  const ids = ['abcdefghijk', 'lmnopqrstuv'];
  const video = db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
    VALUES (?, '', 'Fixture', '', '', '', '1:00', '', 'normal', '', '', 0, ?, ?)`);
  for (const id of ids) {
    video.run(id, now, now);
    await writeFile(path.join(media, id + '.mp4'), 'media fixture ' + id);
  }
  const bytes = 'media fixture ' + ids[0];
  const info = await stat(path.join(media, ids[0] + '.mp4'));
  const identity = JSON.stringify([Number(info.dev) || 0, Number(info.ino) || 0, info.size,
    info.mtimeMs.toFixed(3), info.ctimeMs.toFixed(3)]);
  const checksum = createHash('sha256').update(bytes).digest('hex');
  db.prepare(`INSERT INTO downloads (video_id, status, integrity_status, integrity_checked_at, integrity_file_size,
    integrity_file_mtime_ms, integrity_file_identity, integrity_checksum, updated_at)
    VALUES (?, 'ready', 'verified', ?, ?, ?, ?, ?, ?)`).run(ids[0], now, info.size, info.mtimeMs, identity, checksum, now);
  const ffmpeg = path.join(root, 'ffmpeg-fixture');
  await writeFile(ffmpeg, `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o755 });
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const child = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', YOURTUBE_DATA_DIR: data,
      YOURTUBE_MEDIA_DIR: media, YOURTUBE_MEDIA_FALLBACK_DIRS: '', FFMPEG_PATH: ffmpeg,
      FFPROBE_PATH: path.join(root, 'missing-ffprobe'), YOURTUBE_KEEP_TRANSCRIPTION_AUDIO: 'off',
      YOURTUBE_SHUTDOWN_TIMEOUT_MS: '1000' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  try {
    const deadline = Date.now() + 25000;
    while (!output.includes(`[integrity] Completed ${ids[1]}`)) {
      if (Date.now() > deadline || child.exitCode !== null) throw Error('Scan did not complete: ' + output);
      await delay(100);
    }
    assert.ok(!output.includes(`[integrity] Started ${ids[0]}`), output);
    assert.equal(db.prepare('SELECT integrity_checksum FROM downloads WHERE video_id = ?').get(ids[0]).integrity_checksum, checksum);
  } finally {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
