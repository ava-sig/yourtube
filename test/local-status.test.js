import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function createTab() {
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
    console: { warn(...args) { warnings.push(args); } }, clearTimeout, setTimeout, setInterval, clearInterval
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

test('other tabs receive connection and drive changes without a second poll', () => {
  const tab = createTab();
  tab.listeners.get('storage')({ key: 'yourtube-local-status-v1:connection', newValue: '{"reachable":false}' });
  tab.listeners.get('storage')({ key: 'yourtube-local-status-v1:media-storage', newValue: '{"storage":{"state":"unavailable"}}' });
  assert.equal(tab.events[0].type, 'yourtube-local-status');
  assert.equal(tab.events[0].detail.value.reachable, false);
  assert.equal(tab.events[1].detail.value.storage.state, 'unavailable');
});
