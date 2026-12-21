import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const player = readFileSync(new URL('../public/js/player-app.js', import.meta.url), 'utf8');
const start = player.indexOf('      async function fetchCommentsSnapshot(');
const end = player.indexOf('      let manualCommentsRefreshId', start);

function fixture(fetch, traffic) {
  assert.ok(start >= 0 && end > start);
  const state = { dataset: {}, hidden: true };
  const delays = [];
  const cache = new Map();
  const context = {
    fetch, window: { yourtubeBackgroundTraffic: traffic },
    watchApp: { querySelector: () => state }, backgroundTrafficPaused: () => false,
    wait: async ms => { delays.push(ms); }, commentsSnapshotCache: cache,
    rememberCommentsSnapshot: (id, value) => cache.set(id, value)
  };
  const run = runInNewContext(`${player.slice(start, end)}\nfetchCommentsSnapshot`, context);
  return { run, state, delays, cache };
}

test('comments reconnect after network and server failures', async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    if (calls === 1) throw new TypeError('Failed to fetch');
    if (calls === 2) return { status: 503 };
    return { ok: true, status: 200, json: async () => ({ status: 'ready', comments: ['saved'] }) };
  }, { run: async (_key, callback) => {
    try { return { status: 'ran', value: await callback() }; }
    catch (error) { return { status: 'failed', error }; }
  } });
  const result = await f.run('abcdefghijk');
  assert.equal(result.status, 'ready');
  assert.deepEqual(f.delays, [1500, 3000]);
  assert.equal(f.state.dataset.state, 'loading');
  assert.equal(f.cache.get('abcdefghijk'), result);
});

test('a missing video is not retried', async () => {
  const f = fixture(async () => ({ ok: false, status: 404, json: async () => ({ error: 'Missing video' }) }));
  await assert.rejects(f.run('abcdefghijk'), /Missing video/);
  assert.deepEqual(f.delays, []);
});

test('an incomplete successful response is retried', async () => {
  let calls = 0;
  const f = fixture(async () => ++calls === 1
    ? { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected end'); } }
    : { ok: true, status: 200, json: async () => ({ status: 'ready' }) });
  assert.equal((await f.run('abcdefghijk')).status, 'ready');
  assert.deepEqual(f.delays, [1500]);
});

test('leaving the video stops reconnect attempts', async () => {
  let current = true;
  const f = fixture(async () => { current = false; throw new TypeError('Failed to fetch'); });
  assert.equal(await f.run('abcdefghijk', () => current), null);
  assert.deepEqual(f.delays, []);
});
