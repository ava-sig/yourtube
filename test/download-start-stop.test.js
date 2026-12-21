import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check) {
  for (let i = 0; i < 150; i++) {
    try { if (await check()) return; } catch {}
    await delay(100);
  }
  throw new Error('Timed out waiting for fixture.');
}
const exists = file => access(file).then(() => true, () => false);

test('stopping during directory preparation prevents the download from spawning', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-start-stop-'));
  const data = path.join(root, 'data'), media = path.join(data, 'media');
  const armed = path.join(root, 'armed'), entered = path.join(root, 'entered');
  const release = path.join(root, 'release'), spawned = path.join(root, 'spawned');
  await mkdir(data);
  const db = new DatabaseSync(path.join(data, 'yourtube.sqlite'));
  ensureCoreDatabaseSchema(db);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
    VALUES ('testvideo01', 'https://www.youtube.com/watch?v=testvideo01', 'Fixture', '', '', '', '1:00', '', 'video', '', '', 0, ?, ?)` ).run(now, now);
  const listener = createServer();
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const preload = path.join(root, 'preload.mjs'), downloader = path.join(root, 'downloader');
  await writeFile(preload, `import fs from 'node:fs'; import promises from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const mkdir = promises.mkdir;
    promises.mkdir = async (directory, ...args) => {
      if (String(directory) === ${JSON.stringify(media)} && fs.existsSync(${JSON.stringify(armed)})) {
        fs.writeFileSync(${JSON.stringify(entered)}, '');
        while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(r => setTimeout(r, 20));
      }
      return mkdir(directory, ...args);
    };
    syncBuiltinESMExports();
    const fetch = globalThis.fetch;
    globalThis.fetch = (input, ...args) => new URL(typeof input === 'string' || input instanceof URL ? input : input.url).origin === ${JSON.stringify(origin)}
      ? fetch(input, ...args) : Promise.resolve(new Response(null, {status: 204}));`);
  await writeFile(downloader, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(spawned)}, '');\n`, { mode: 0o755 });
  const child = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      YOURTUBE_DATA_DIR: data, YOURTUBE_MEDIA_DIR: media, YOURTUBE_MEDIA_FALLBACK_DIRS: '', YT_DLP_PATH: downloader,
      YOURTUBE_SHUTDOWN_TIMEOUT_MS: '1000' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output = (output + chunk).slice(-4000); });
  child.stderr.on('data', chunk => { output = (output + chunk).slice(-4000); });
  try {
    await waitFor(async () => (await fetch(`${origin}/api/mode`)).ok);
    await writeFile(armed, '');
    const starting = fetch(`${origin}/api/downloads/testvideo01`, { method: 'POST' });
    await waitFor(() => exists(entered));
    const stopped = await fetch(`${origin}/api/downloads/testvideo01/stop`, { method: 'POST' });
    assert.equal(stopped.status, 202);
    await writeFile(release, '');
    await starting;
    await delay(1200);
    assert.equal(await exists(spawned), false);
    assert.equal(db.prepare("SELECT status FROM downloads WHERE video_id = 'testvideo01'").get().status, 'paused');
    assert.equal(db.prepare("SELECT status FROM download_retry_queue WHERE video_id = 'testvideo01'").get().status, 'paused');
  } catch (error) { throw new Error(`${error.message}\n${output}`, { cause: error }); }
  finally {
    await writeFile(release, '');
    child.kill('SIGTERM');
    if (child.exitCode === null && child.signalCode === null) await once(child, 'close');
    db.close(); await rm(root, { recursive: true, force: true });
  }
});
