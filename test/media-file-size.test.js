import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mediaFileBytes } from '../lib/media-file-size.js';

test('integrity size uses the checked file on a secondary directory', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'yourtube-size-'));
  try {
    const file = path.join(dir, 'video.webm');
    await writeFile(file, Buffer.alloc(1234));
    assert.equal(await mediaFileBytes(file, async () => 0), 1234);
    assert.equal(await mediaFileBytes(path.join(dir, 'missing'), async () => 42), 42);
    assert.equal(await mediaFileBytes(dir, async () => 42), 42);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
