import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('SIGINT shuts down the Panopticon worker and checkpoints the server', { timeout: 25000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-shutdown-'));
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const data = path.join(root, 'data');
  await mkdir(data);
  const preload = path.join(root, 'fixture.mjs');
  await writeFile(preload, `const original = globalThis.fetch;
    globalThis.fetch = (input, ...args) => new URL(typeof input === 'string' || input instanceof URL ? input : input.url).hostname === '127.0.0.1'
      ? original(input, ...args) : Promise.resolve(new Response(null, { status: 204 }));`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', YOURTUBE_DATA_DIR: data,
      YOURTUBE_MEDIA_DIR: '', YOURTUBE_MEDIA_FALLBACK_DIRS: '', YOURTUBE_SHUTDOWN_TIMEOUT_MS: '3000',
      NODE_OPTIONS: '--import=' + pathToFileURL(preload).href },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  try {
    const deadline = Date.now() + 12000;
    for (;;) {
      try { if ((await fetch('http://127.0.0.1:' + port + '/api/mode')).ok) break; } catch {}
      if (Date.now() > deadline || child.exitCode !== null) throw new Error('Server did not start: ' + output);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const closed = once(child, 'close');
    child.kill('SIGINT');
    const [code, signal] = await closed;
    assert.equal(signal, null, output);
    assert.equal(code, 130, output);
    assert.match(output, /YourTube shutdown complete/);
    assert.doesNotMatch(output, /ReferenceError|panopticonBackfill is not defined/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'close');
    }
    await rm(root, { recursive: true, force: true });
  }
});
