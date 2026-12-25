import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { createPacketSpan, partialTimingMatches } from '../lib/media-partial-timing.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const toolsAvailable = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version'], { stdio: 'ignore' }).status === 0);

for (const separate of [false, true]) test(`stop and skip saves ${separate ? 'separate' : 'muxed'} captured tracks without replacing the full fingerprint`,
  { skip: !toolsAvailable, timeout: 50000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'yourtube-partial-save-'));
    const data = path.join(root, 'data'), media = path.join(data, 'media');
    await mkdir(path.join(media, 'shorts'), { recursive: true });
    const fixture = path.join(root, 'captured.webm');
    const generated = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=3:size=64x64:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7', '-map', '0:v', '-map', '1:a',
      '-c:v', 'libvpx', '-deadline', 'realtime', '-c:a', 'libopus', fixture], { encoding: 'utf8' });
    assert.equal(generated.status, 0, generated.stderr);
    const videoOnly = path.join(root, 'video.webm');
    if (separate) {
      const result = spawnSync('ffmpeg', ['-v', 'error', '-i', fixture, '-map', '0:v:0', '-c', 'copy', videoOnly], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
    const audioRequest = path.join(root, 'audio-request.json');
    const id = 'abcdefghijk';
    const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
    ensureCoreDatabaseSchema(db);
    const now = new Date().toISOString();
    db.prepare("INSERT INTO app_settings VALUES ('media_storage_preference', 'local', ?)").run(now);
    db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
      VALUES (?, ?, 'Fixture', '', '', '', '0:07', '', 'short', '', '', 0, ?, ?)`)
      .run(id, `https://www.youtube.com/watch?v=${id}`, now, now);
    const downloader = path.join(root, 'yt-dlp-fixture');
    await writeFile(downloader, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--download-sections')) {
  fs.writeFileSync(${JSON.stringify(audioRequest)}, JSON.stringify(args));
  fs.copyFileSync(${JSON.stringify(fixture)}, args[args.indexOf('--output') + 1]);
  process.exit(0);
}
if (!args.includes('--progress-template') || !args.includes('--output')) process.exit(1);
let output = args[args.indexOf('--output') + 1].replace('%(id)s', '${id}').replace('%(ext)s', 'webm');
if (${separate}) output = output.replace('${id}.webm', '${id}.f137.webm.part');
fs.copyFileSync(${JSON.stringify(separate ? videoOnly : fixture)}, output);
process.on('SIGINT', () => process.exit(130));
process.stdout.write('YT_PROGRESS: 40%\\n');
setInterval(() => {}, 1000);
`, { mode: 0o755 });
    const listener = createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const origin = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url),
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', YOURTUBE_DATA_DIR: data, YOURTUBE_MEDIA_DIR: media,
        YOURTUBE_MEDIA_FALLBACK_DIRS: '', YT_DLP_PATH: downloader, YOURTUBE_KEEP_TRANSCRIPTION_AUDIO: 'off',
        YOURTUBE_SHUTDOWN_TIMEOUT_MS: '1000' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output = (output + chunk).slice(-12000); });
    child.stderr.on('data', chunk => { output = (output + chunk).slice(-12000); });
    try {
      const deadline = Date.now() + 35000;
      const waitFor = async predicate => {
        while (Date.now() < deadline && child.exitCode === null) {
          try { if (await predicate()) return; } catch {}
          await delay(50);
        }
        throw Error('Timed out: ' + output);
      };
      await waitFor(async () => (await fetch(origin + '/api/mode')).ok);
      assert.equal((await fetch(origin + '/api/downloads/' + id, { method: 'POST' })).status, 202, output);
      await waitFor(async () => {
        const state = await (await fetch(origin + '/api/downloads/' + id)).json();
        return state.status === 'downloading' && state.progress >= 40;
      });
      assert.equal((await fetch(origin + '/api/downloads/' + id + '/stop', { method: 'POST' })).status, 202, output);
      await waitFor(async () => (await (await fetch(origin + '/api/downloads/' + id)).json()).status === 'ready');
      const file = path.join(media, 'shorts', id + '.webm');
      assert.ok((await stat(file)).size > 0);
      const lengths = ['v:0', 'a:0'].map(stream => {
        const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', stream, '-show_packets',
          '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
        assert.equal(probe.status, 0, probe.stderr);
        const span = createPacketSpan(); span.push(probe.stdout); return span.seconds();
      });
      assert.ok(partialTimingMatches(lengths[0], lengths[1], 3), JSON.stringify(lengths));
      const partial = db.prepare('SELECT sha256, verified FROM media_partial_representations WHERE video_id = ?').get(id);
      assert.equal(partial?.verified, 1);
      assert.equal(db.prepare('SELECT 1 FROM media_integrity_fingerprints WHERE video_id = ?').get(id), undefined);
      const state = await (await fetch(origin + '/api/downloads/' + id)).json();
      assert.ok(state.partialVideoSeconds >= 2.8 && state.partialVideoSeconds <= 3.2);
      const library = await (await fetch(origin + '/api/downloads')).json();
      assert.equal(library.find(item => item.id === id)?.localPartialDuration, '0:03');
      const watch = await (await fetch(origin + '/api/videos/' + id)).json();
      assert.equal(watch.partialVideoSeconds, state.partialVideoSeconds);
      if (separate) {
        const { readFile } = await import('node:fs/promises');
        const args = JSON.parse(await readFile(audioRequest, 'utf8'));
        const section = args[args.indexOf('--download-sections') + 1];
        assert.match(section, /^\*0-3\.\d{3}$/);
      }
    } finally {
      if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited; }
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });
