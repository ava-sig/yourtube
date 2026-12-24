import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fingerprintMediaStreams } from '../lib/media-stream-fingerprint.js';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const hasEncoder = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout?.includes('libvpx-vp9');

test('WebM remuxes retain packet fingerprints while different content does not', { skip: !hasEncoder }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'yourtube-stream-test-'));
  const original = path.join(directory, 'original.webm');
  const remux = path.join(directory, 'remux.webm');
  const different = path.join(directory, 'different.webm');
  const run = args => {
    const result = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    for (const [file, color] of [[original, 'red'], [different, 'blue']]) {
      run(['-f', 'lavfi', '-i', `color=c=${color}:s=64x64:r=10:d=0.5`, '-c:v', 'libvpx-vp9', '-threads', '1', file]);
    }
    run(['-i', original, '-c', 'copy', remux]);
    assert.notDeepEqual(await readFile(original), await readFile(remux));
    const fingerprint = await fingerprintMediaStreams(original, { command: ffmpeg });
    assert.match(fingerprint, /^framehash-v1:[a-f0-9]{64}$/);
    assert.equal(await fingerprintMediaStreams(remux, { command: ffmpeg }), fingerprint);
    assert.notEqual(await fingerprintMediaStreams(different, { command: ffmpeg }), fingerprint);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('unavailable ffmpeg cannot produce a fingerprint', async () => {
  assert.equal(await fingerprintMediaStreams('missing', { command: '/nonexistent/yourtube-ffmpeg' }), '');
});
