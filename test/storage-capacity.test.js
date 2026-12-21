import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStorageCapacityMonitor, isStorageFullError, isWithinStorageRoot,
  storageFreeBytes, writeStorageAsset } from '../lib/storage-capacity.js';

test('capacity transitions once, stays paused after a write failure, then recovers', async () => {
  let free = 1, now = 1000;
  const events = [];
  const monitor = createStorageCapacityMonitor({ reserveBytes: 100, getFreeBytes: async () => free,
    now: () => now, onChange: state => events.push(state) });
  await monitor.check('/drive');
  await monitor.check('/drive');
  assert.equal(events.length, 1);
  assert.equal(monitor.state.full, true);
  monitor.markFull('/drive');
  free = 500;
  await monitor.check('/drive');
  assert.equal(monitor.state.full, true);
  now += 30_001;
  await monitor.check('/drive');
  assert.equal(monitor.state.full, false);
  assert.equal(events.length, 2);
});

test('missing volume does not count as recovered space', async () => {
  let free = 0;
  const monitor = createStorageCapacityMonitor({ reserveBytes: 10, getFreeBytes: async () => free });
  await monitor.check('/drive');
  free = null;
  await monitor.check('/drive');
  assert.equal(monitor.state.full, true);
  monitor.unavailable();
  assert.equal(monitor.state.full, false);
});

test('free space uses the closest existing parent and respects available blocks', async () => {
  const free = await storageFreeBytes('/drive/not-created', {
    statImpl: async name => {
      if (name !== '/drive') throw Object.assign(new Error(), { code: 'ENOENT' });
      return { isDirectory: () => true };
    },
    statfsImpl: async () => ({ bavail: 3n, bsize: 4096n })
  });
  assert.equal(free, 12288);
  assert.equal(isWithinStorageRoot('/drive', '/drive/media'), true);
  assert.equal(isWithinStorageRoot('/drive', '/drive-other/media'), false);
  assert.equal(isStorageFullError('ERROR: [Errno 28] No space left on device'), true);
});

test('an image write that runs out of space falls back without publishing partial data', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-capacity-'));
  try {
    const external = path.join(root, 'external', 'image');
    const local = path.join(root, 'local', 'image');
    let failures = 0;
    await writeStorageAsset(external, local, Buffer.from('complete'), {
      write: async (target, bytes) => {
        if (target.startsWith(external)) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        const { writeFile } = await import('node:fs/promises');
        await writeFile(target, bytes);
      },
      onFull: () => { failures += 1; }
    });
    assert.equal(failures, 1);
    assert.equal(await readFile(local, 'utf8'), 'complete');
    assert.deepEqual(await readdir(path.dirname(external)), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('unrelated write errors are not disguised as capacity failures', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yourtube-capacity-error-'));
  try {
    let calls = 0;
    await assert.rejects(writeStorageAsset(path.join(root, 'a'), path.join(root, 'b'), Buffer.from('x'), {
      write: async () => { calls++; throw Object.assign(new Error('denied'), { code: 'EACCES' }); }
    }), { code: 'EACCES' });
    assert.equal(calls, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
