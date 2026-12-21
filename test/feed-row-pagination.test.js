import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../public/js/home-app.js', import.meta.url), 'utf8');
function options() {
  let app;
  runInNewContext(script, {
    Vue: { createApp: value => { app = value; return { mount() {} }; } },
    window: { innerWidth: 1280 }, document: { querySelector: () => ({ innerHTML: '' }) },
    URLSearchParams, console
  });
  return app;
}
function state(app, width) {
  const value = app.data();
  value.homeViewportWidth = width;
  value.homepageMagicAssignments = {};
  for (const [name, method] of Object.entries(app.methods)) value[name] = method.bind(value);
  return value;
}

test('all grid sizes start at three rows and expand by three independently', () => {
  const app = options();
  for (const [width, columns, shortsColumns] of [[500, 2, 3], [800, 3, 5], [1280, 4, 6]]) {
    const value = state(app, width);
    assert.equal(value.homeVisibleCount('x', 100), 3 * columns);
    assert.equal(value.homeVisibleCount('shorts', 100, 'shorts'), 3 * shortsColumns);
    value.toggleHomeMore('x');
    assert.equal(value.homeVisibleCount('x', 100), 6 * columns);
    assert.equal(value.homeVisibleCount('other', 100), 3 * columns);
    value.toggleHomeMore('x');
    assert.equal(value.homeVisibleCount('x', 100), 9 * columns);
  }
});

test('magic playlist tiles fit inside the row limit', () => {
  const app = options();
  const value = state(app, 1280);
  value.homepageMagicAssignments = { 'for-you': Array.from({ length: 10 }, (_, i) => ({ id: i })) };
  const videos = Array.from({ length: 40 }, (_, id) => ({ id }));
  assert.equal(value.homepageVideoItems(videos, 'for-you').length, 12);
  value.toggleHomeMore('for-you');
  assert.equal(value.homepageVideoItems(videos, 'for-you').length, 24);
});

test('feed expansion requires a button and has no intersection observer', () => {
  const trigger = options().components.HomeLoadTrigger;
  assert.match(trigger.template, /@click="\$emit\('load'\)"/);
  assert.equal(trigger.mounted, undefined);
});

test('downloaded and search row counts respond to viewport width', () => {
  const app = options();
  const value = state(app, 500);
  value.downloadedVideosSorted = Array.from({ length: 50 }, (_, id) => ({ id }));
  assert.equal(app.computed.downloadedVisibleVideos.call(value).length, 6);
  value.showMoreDownloadedVideos();
  assert.equal(app.computed.downloadedVisibleVideos.call(value).length, 12);
  assert.equal(app.computed.searchVisibleCount.call(value), 6);
  value.homeViewportWidth = 1280;
  assert.equal(app.computed.searchVisibleCount.call(value), 12);
});
