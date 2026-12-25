import test from 'node:test';
import assert from 'node:assert/strict';
import { canFetchRemoteImages, createImageFailureLog } from '../lib/remote-image-policy.js';

test('remote image fetches stop offline or after connection loss', () => {
  assert.equal(canFetchRemoteImages('online', true), true);
  assert.equal(canFetchRemoteImages('online', null), true);
  assert.equal(canFetchRemoteImages('online', false), false);
  assert.equal(canFetchRemoteImages('offline', true), false);
  assert.equal(canFetchRemoteImages('offline', false), false);
});

test('repeated missing images are summarized per host', () => {
  let time = 0;
  const messages = [];
  const report = createImageFailureLog({ now: () => time, intervalMs: 60_000, log: message => messages.push(message) });
  report('https://i.ytimg.com/vi/a/hq.jpg', 'HTTP 404');
  report('https://i.ytimg.com/vi/b/hq.jpg', 'HTTP 404');
  report('https://i.ytimg.com/vi/c/hq.jpg', 'HTTP 404');
  report('https://example.com/a.jpg', 'HTTP 404');
  assert.equal(messages.length, 2);
  time = 60_000;
  report('https://i.ytimg.com/vi/d/hq.jpg', 'HTTP 404');
  assert.match(messages[2], /2 similar warnings suppressed/);
});
