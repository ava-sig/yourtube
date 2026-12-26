import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function createTab(fetch = async () => ({ ok: true, text: async () => 'ok' })) {
  const values = new Map();
  const listeners = new Map();
  const events = [];
  const writes = [];
  const warnings = [];
  const window = {
    addEventListener(type, handler) { listeners.set(type, handler); },
    dispatchEvent(event) { events.push(event); }
  };
  const localStorage = {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { writes.push([key, value]); values.set(key, value); },
    removeItem(key) { values.delete(key); }
  };
  runInNewContext(readFileSync(new URL('../public/background-traffic.js', import.meta.url), 'utf8'), {
    window, localStorage,
    document: { addEventListener() {}, visibilityState: 'visible' },
    navigator: {}, crypto: { randomUUID: () => 'test-tab' },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    console: { warn(...args) { warnings.push(args); } }, clearTimeout,
    setTimeout: fn => { queueMicrotask(fn); return 1; }, setInterval, clearInterval, fetch, AbortSignal
  });
  return { controller: window.yourtubeBackgroundTraffic, values, listeners, events, writes, warnings };
}

test('cancelled polls remain retryable without warning about expected aborts', async () => {
  const tab = createTab();
  const result = await tab.controller.run('activity-bubbles', async () => {
    throw Object.assign(new Error('Fetch is aborted'), { name: 'AbortError' });
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'aborted');
  assert.equal(tab.warnings.length, 0);
  await tab.controller.run('actual-error', async () => { throw new Error('unexpected'); });
  assert.equal(tab.warnings.length, 1);
});

test('local status changes are stored only when the value changes', () => {
  const tab = createTab();
  tab.controller.publishLocalStatus('connection', { reachable: false });
  tab.controller.publishLocalStatus('connection', { reachable: false });
  assert.equal(tab.writes.length, 1);
  assert.equal(tab.values.get('yourtube-local-status-v1:connection'), '{"reachable":false}');
  tab.controller.publishLocalStatus('connection', { reachable: true });
  assert.equal(tab.values.get('yourtube-local-status-v1:connection'), '{"reachable":true}');
});

test('other tabs verify connection changes locally and receive drive changes', async () => {
  const tab = createTab();
  tab.listeners.get('storage')({ key: 'yourtube-local-status-v1:connection', newValue: '{"reachable":false}' });
  tab.listeners.get('storage')({ key: 'yourtube-local-status-v1:media-storage', newValue: '{"storage":{"state":"unavailable"}}' });
  await tab.controller.checkConnection();
  assert.equal(tab.events.length, 1);
  assert.equal(tab.events[0].detail.value.storage.state, 'unavailable');
});

test('transient health failures do not announce a disconnection', async () => {
  let attempts = 0;
  const tab = createTab(async () => ++attempts < 3
    ? { ok: false } : { ok: true, text: async () => 'ok' });
  assert.equal(await tab.controller.checkConnection(), true);
  assert.equal(attempts, 3);
  assert.equal(tab.events.length, 0);
});

test('confirmed failure and recovery each produce one transition', async () => {
  let healthy = false;
  const tab = createTab(async () => ({ ok: healthy, text: async () => 'ok' }));
  assert.equal(await tab.controller.checkConnection(), false);
  assert.equal(await tab.controller.checkConnection(), false);
  healthy = true;
  assert.equal(await tab.controller.checkConnection(), true);
  assert.deepEqual(tab.events.map(event => event.detail.reachable), [false, true]);
});
