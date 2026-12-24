import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('activity polling aborts a stalled response body and releases its callback', async () => {
  const source = await readFile(new URL('../public/activity-bubbles.js', import.meta.url), 'utf8');
  let poll, aborted = false;
  const window = { yourtubeBackgroundTraffic: { schedule: (_, callback) => { poll = callback; } }, addEventListener() {} };
  const document = { body: { append() {} }, createElement: () => ({ setAttribute() {} }) };
  const fetch = async (_, { signal }) => ({ ok: true, json: () => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
  }) });
  vm.runInNewContext(source, { window, document, fetch, AbortController, MutationObserver: class { observe() {} }, localStorage: { getItem: () => null },
    setTimeout: callback => setTimeout(callback, 10), clearTimeout });
  await assert.rejects(poll(), /aborted/);
  assert.equal(aborted, true);
});
