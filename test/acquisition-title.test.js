import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../public/js/player-app.js', import.meta.url), 'utf8');
const start = source.indexOf('async function refreshAcquisitionTitle(');
const end = source.indexOf('function showProgress(', start);
assert.ok(start >= 0 && end > start);
const refresh = source.slice(start, end);

test('acquisition title updates without overwriting playback state and ignores stale responses', async () => {
  const heading = {}, author = {};
  const state = {
    fetch: async () => ({ ok: true, json: async () => ({ title: 'Resolved title', channel: 'Creator', liked: 0 }) }),
    AbortSignal, encodeURIComponent,
    stage: { querySelector: selector => selector.includes('title') ? heading : author },
    setPublishedInfo() {}, durationInSeconds: Number
  };
  runInNewContext(`let playerStartToken = 1, videoId = 'abcdefghijk';
    let activeVideoInfo = { id: videoId, title: videoId, liked: 1 };
    ${refresh}
    globalThis.run = refreshAcquisitionTitle;
    globalThis.read = () => activeVideoInfo;
    globalThis.navigate = () => { playerStartToken++; videoId = 'lmnopqrstuv'; };`, state);
  await state.run('abcdefghijk', 1);
  assert.equal(heading.textContent, 'Resolved title');
  assert.equal(author.textContent, 'Creator');
  assert.equal(state.read().liked, 1);
  heading.textContent = 'New page';
  state.navigate();
  await state.run('abcdefghijk', 1);
  assert.equal(heading.textContent, 'New page');
});
