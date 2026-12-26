import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../public/js/home-app.js', import.meta.url), 'utf8');
const start = source.indexOf('async refreshMode(background = false, modeOnly = false)');
const end = source.indexOf('async toggleAutoDelete()', start);
assert.ok(start >= 0 && end > start);

function makePoll(fetch) {
  const window = { location: { origin: 'http://localhost' }, postMessage() {},
    yourtubeBackgroundTraffic: { markConnection() {}, checkConnection: async () => false } };
  const context = { window, location: window.location, URL, AbortController, fetch,
    setTimeout: (callback, ms) => setTimeout(callback, ms === 3000 ? 10 : ms), clearTimeout };
  return vm.runInNewContext(`({${source.slice(start, end)}}).refreshMode`, context);
}
function state() {
  return { serverReachable: true, networkMode: 'online', query: '', backgroundTrafficPaused: false,
    downloadSortOrder: 'newest', applyNetworkNotice() {} };
}

test('a failed mode poll preserves the last server mode', async () => {
  const calls = [];
  const poll = makePoll(async url => { calls.push(url.pathname); throw new Error('offline'); });
  const app = state();
  await poll.call(app, true);
  assert.deepEqual(calls, ['/api/mode']);
  assert.equal(app.serverReachable, false);
  assert.equal(app.networkMode, 'online');
});

test('a stalled auto-delete response body releases the mode poll', async () => {
  let aborted = false;
  const poll = makePoll(async (url, options) => {
    if (url.pathname === '/api/mode') return { ok: true, json: async () => ({ mode: 'online' }) };
    return { ok: true, json: () => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
    }) };
  });
  await poll.call(state(), true);
  assert.equal(aborted, true);
});

test('pausing while the mode body is loading prevents subsequent polling', async () => {
  const app = state();
  const calls = [];
  const poll = makePoll(async url => {
    calls.push(url.pathname);
    return { ok: true, json: async () => { app.backgroundTrafficPaused = true; return { mode: 'online' }; } };
  });
  await poll.call(app, true);
  assert.deepEqual(calls, ['/api/mode']);
});
