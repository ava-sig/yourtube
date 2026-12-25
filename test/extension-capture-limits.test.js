import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const context = {};
runInNewContext(read('extension/capture-limits.js'), context);
const limits = context.YourTubeCaptureLimits;

test('capture limits support the offered pills and preserve legacy settings', () => {
  assert.deepEqual(Array.from(limits.choices), [5, 10, 20, 30]);
  for (const limit of limits.choices) assert.equal(limits.normalize(limit), limit);
  assert.equal(limits.normalize(2), 2);
  for (const invalid of [undefined, null, 0, -1, 31, 1.5, 'invalid']) {
    assert.equal(limits.normalize(invalid), limits.defaultLimit);
  }
});

test('popup pills match the shared worker limits and load them before use', () => {
  const html = read('extension/popup.html');
  const buttons = [...html.matchAll(/data-capture-limit="(\d+)"/g)].map(match => Number(match[1]));
  assert.deepEqual(buttons, Array.from(limits.choices));
  assert.ok(html.indexOf('src="capture-limits.js"') < html.indexOf('src="popup.js"'));
  assert.match(read('extension/background.js'), /importScripts\('capture-limits\.js'\)/);
  assert.match(read('extension/background.js'), /YourTubeCaptureLimits\.choices\.includes\(message\.maxTabs\)/);
});
