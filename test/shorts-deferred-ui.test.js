import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../public/shorts-deferred.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function createSession(fetch) {
  const values = new Map();
  const listeners = new Map();
  const timers = new Map();
  let timerId = 0;
  const window = {
    yourtubeBackgroundTraffic: { paused: false },
    addEventListener(name, callback) { listeners.set(name, callback); }
  };
  runInNewContext(script, {
    window, fetch,
    sessionStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key)
    },
    setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
    clearTimeout(id) { timers.delete(id); }
  });
  return { window, values, listeners, timers };
}

test('a failed deferred batch resumes without requeuing accepted IDs', async () => {
  const requests = [];
  const session = createSession(async (_url, options) => {
    requests.push(JSON.parse(options.body).ids);
    return { ok: requests.length !== 2 };
  });
  const items = Array.from({ length: 7 }, (_, index) => ({
    id: String(index).padStart(11, '0'), deferredFromShorts: true, retryStatus: 'paused'
  }));
  session.window.yourtubeRetryDeferredShorts(items);
  await tick();
  assert.equal(requests.length, 2);
  assert.deepEqual(JSON.parse([...session.values.values()][0]), items.slice(5).map(item => item.id));
  [...session.timers.values()][0]();
  await tick();
  assert.deepEqual(requests[2], items.slice(5).map(item => item.id));
  assert.deepEqual(JSON.parse([...session.values.values()][0]), []);
  session.window.yourtubeRetryDeferredShorts([{ id: 'abcdefghijk', deferredFromShorts: true, retryStatus: 'paused' }]);
  await tick();
  assert.equal(requests.length, 3, 'new failures wait for the next session');
});

test('reset prevents an outstanding request from starting more batches', async () => {
  let complete;
  let requests = 0;
  const session = createSession(() => {
    requests++;
    return new Promise(resolve => { complete = resolve; });
  });
  session.window.yourtubeRetryDeferredShorts(Array.from({ length: 6 }, (_, index) => ({
    id: String(index).padStart(11, '0'), deferredFromShorts: true, retryStatus: 'paused'
  })));
  session.window.yourtubeResetDeferredShortsSession();
  complete({ ok: true });
  await tick();
  assert.equal(requests, 1);
  assert.equal(session.values.size, 0);
});

test('offline mode holds deferred requests until the app comes online', async () => {
  let requests = 0;
  const session = createSession(async () => ++requests === 1
    ? { ok: false, status: 409, json: async () => ({ mode: 'offline' }) }
    : { ok: true });
  session.window.yourtubeRetryDeferredShorts([{ id: 'abcdefghijk', deferredFromShorts: true, retryStatus: 'paused' }]);
  await tick();
  assert.equal(session.timers.size, 0);
  session.listeners.get('message')({ source: session.window, data: { type: 'yourtube:mode-change', mode: 'online' } });
  await tick();
  assert.equal(requests, 2);
  assert.deepEqual(JSON.parse([...session.values.values()][0]), []);
});
