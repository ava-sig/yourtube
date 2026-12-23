import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../public/notification-center.js', import.meta.url), 'utf8');

function inbox() {
  const values = new Map();
  const listeners = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value)
  };
  const window = { addEventListener: (name, fn) => listeners.set(name, fn) };
  const document = { readyState: 'loading', addEventListener() {} };
  runInNewContext(source, { window, document, localStorage: storage, sessionStorage: storage, Date, Intl });
  return {
    send: detail => listeners.get('yourtube-notification')({ detail }),
    connection: reachable => listeners.get('yourtube-connection-observed')({ detail: { reachable } }),
    entries: () => JSON.parse(storage.getItem('yourtube-notification-center-v1') || '[]')
  };
}

test('notification inbox deduplicates activity, bounds history and limits links', () => {
  const center = inbox();
  center.send({ id: 'one', title: 'Getting comments', href: '/watch/abcdefghijk' });
  center.send({ id: 'one', title: 'Getting comments', href: '/watch/abcdefghijk' });
  assert.equal(center.entries().length, 1);
  center.send({ id: 'bad-link', title: 'Example', href: 'https://example.com' });
  assert.equal(center.entries()[0].href, '');
  for (let i = 0; i < 120; i++) center.send({ id: String(i), title: 'Activity' });
  assert.equal(center.entries().length, 100);
});

test('connection recovery updates the same notification', () => {
  const center = inbox();
  center.connection(true);
  assert.equal(center.entries().length, 0);
  center.connection(false);
  center.connection(true);
  assert.equal(center.entries().length, 1);
  assert.equal(center.entries()[0].title, 'Server connection restored');
  assert.equal(center.entries()[0].tone, 'success');
});

test('both headers render a notification bell before JavaScript mounts', async () => {
  for (const page of ['index.html', 'player.html']) {
    const html = await readFile(new URL('../public/' + page, import.meta.url), 'utf8');
    assert.match(html, /data-notification-center><button class="notification-bell"[^>]+aria-label="Notifications"/);
    assert.match(html, /aria-controls="notification-panel"/);
  }
});

test('live storage notices target the bell panel and transient notices remain separate', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="notification-live-status"/);
  const live = html.match(/<Teleport to="#notification-live-status">([\s\S]*?)<\/Teleport>/)?.[1];
  assert.ok(live);
  assert.match(live, /External drive is out of space/);
  assert.match(live, /media-storage-progress/);
  const transient = html.match(/<div class="app-notice-layer"[\s\S]*?<\/Teleport>/)?.[0];
  assert.ok(transient);
  assert.doesNotMatch(transient, /class="media-storage-notice/);
});
