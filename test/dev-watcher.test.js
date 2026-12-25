import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('development server restarts when a nested library module changes', { timeout: 15000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-dev-watch-'));
  let child;
  try {
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await mkdir(path.join(root, 'lib', 'http'), { recursive: true });
    await copyFile(new URL('../scripts/dev.js', import.meta.url), path.join(root, 'scripts', 'dev.js'));
    await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
    await writeFile(path.join(root, 'server.js'), "console.log('fixture ready'); process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);");
    const module = path.join(root, 'lib', 'http', 'fixture.js');
    await writeFile(module, 'export const value = 1;');
    child = spawn(process.execPath, ['scripts/dev.js'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const waitFor = async predicate => {
      const deadline = Date.now() + 8000;
      while (!predicate()) {
        if (child.exitCode !== null || Date.now() > deadline) throw Error(output);
        await new Promise(resolve => setTimeout(resolve, 40));
      }
    };
    await waitFor(() => output.includes('fixture ready'));
    await writeFile(module, 'export const value = 2;');
    await waitFor(() => output.split('fixture ready').length >= 3);
    assert.match(output, /Source change detected/);
  } finally {
    if (child && child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      await exit;
    }
    await rm(root, { recursive: true, force: true });
  }
});
