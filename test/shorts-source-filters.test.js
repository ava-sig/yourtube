import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../public/shorts-source-filters.js', import.meta.url), 'utf8');

function fixture(initial = {}) {
  const values = new Map(Object.entries(initial));
  const documentEvents = {}, windowEvents = {}, published = [];
  const buttons = ['youtube', 'x'].map(source => ({
    dataset: { shortsPlatform: source }, attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; }
  }));
  const document = {
    querySelectorAll: () => buttons,
    addEventListener: (name, callback) => { documentEvents[name] = callback; }
  };
  const window = {
    addEventListener: (name, callback) => { windowEvents[name] = callback; },
    dispatchEvent: event => { published.push(event); }
  };
  const localStorage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  class CustomEvent { constructor(type, options) { this.type = type; this.detail = options.detail; } }
  vm.runInNewContext(source, { window, document, localStorage, CustomEvent });
  documentEvents.DOMContentLoaded();
  return { window, documentEvents, windowEvents, buttons, values, published };
}

test('platforms toggle independently, persist, and leave other providers alone', () => {
  const app = fixture();
  const click = index => app.documentEvents.click({ target: { closest: () => app.buttons[index] } });
  assert.equal(app.buttons[0].attributes['aria-pressed'], 'true');
  click(1);
  assert.equal(app.window.yourtubeShortsSources.allows({ sourceProvider: 'x' }), false);
  assert.equal(app.window.yourtubeShortsSources.allows({ sourceProvider: 'youtube' }), true);
  assert.equal(app.window.yourtubeShortsSources.allows({ sourceProvider: 'yahoo' }), true);
  assert.equal(app.buttons[1].attributes['aria-pressed'], 'false');
  assert.equal(app.published.at(-1).type, 'yourtube-shorts-platforms-change');
  click(0);
  assert.equal(app.window.yourtubeShortsSources.allows({}), false);
  const restored = fixture(Object.fromEntries(app.values));
  assert.equal(restored.buttons[0].attributes['aria-pressed'], 'false');
  assert.equal(restored.buttons[1].attributes['aria-pressed'], 'false');
});

test('storage changes update controls and notify the playlist', () => {
  const app = fixture();
  app.values.set('yourtube-shorts-platforms-v1', '{"youtube":false,"x":true}');
  app.windowEvents.storage({ key: 'yourtube-shorts-platforms-v1' });
  assert.equal(app.buttons[0].attributes['aria-pressed'], 'false');
  assert.equal(app.buttons[1].attributes['aria-pressed'], 'true');
  assert.equal(app.published.length, 1);
});

test('the player refilters cached Shorts immediately and restores excluded items', async () => {
  const player = await readFile(new URL('../public/js/player-app.js', import.meta.url), 'utf8');
  const start = player.indexOf('      function applyShortsPlatformFilter() {');
  const end = player.indexOf('      function loadShortsFeed(', start);
  assert.ok(start >= 0 && end > start);
  const app = fixture();
  const context = {
    window: app.window, networkMode: 'offline', shortsSource: 'local',
    shortsAllItems: [
      { id: 'one', sourceProvider: 'youtube', downloaded: 1 },
      { id: 'two', sourceProvider: 'x', downloaded: 1 }
    ],
    shortsDeferredIds: new Set(), isShortFeedEligible: () => true, shortsFeedItems: []
  };
  vm.createContext(context);
  vm.runInContext(player.slice(start, end), context);
  context.applyShortsPlatformFilter();
  assert.equal(context.shortsFeedItems.length, 2);
  const clickX = () => app.documentEvents.click({ target: { closest: () => app.buttons[1] } });
  clickX();
  context.applyShortsPlatformFilter();
  assert.equal(context.shortsFeedItems.length, 1);
  assert.equal(context.shortsFeedItems[0].id, 'one');
  clickX();
  context.applyShortsPlatformFilter();
  assert.equal(context.shortsFeedItems.length, 2);
});

test('live source toggles preserve the session order, including played Shorts', async () => {
  const player = await readFile(new URL('../public/js/player-app.js', import.meta.url), 'utf8');
  const start = player.indexOf('      function applyShortsPlatformFilter() {');
  const end = player.indexOf('      function loadShortsFeed(', start);
  const app = fixture();
  const context = {
    window: app.window, networkMode: 'online', shortsSource: 'live',
    shortsAllItems: [
      { id: 'one', sourceProvider: 'youtube', downloaded: 1 },
      { id: 'two', sourceProvider: 'x', downloaded: 1 }
    ],
    shortsDeferredIds: new Set(), shortsLiveSessionIds: new Set(),
    shortsLivePlaylistIds: ['one', 'two'], shortsLivePlaylistInitialized: true,
    isShortUnplayed: () => false, isLiveShortPlaylistCandidate: () => false,
    persistLiveShortsPlaylist() {}, reconcileShortsBatchGroups() {}, shortsFeedItems: []
  };
  vm.createContext(context);
  vm.runInContext(player.slice(start, end), context);
  const clickX = () => app.documentEvents.click({ target: { closest: () => app.buttons[1] } });
  clickX();
  context.applyShortsPlatformFilter();
  assert.equal(Array.from(context.shortsFeedItems, item => item.id).join(','), 'one');
  assert.equal(Array.from(context.shortsLivePlaylistIds).join(','), 'one,two');
  clickX();
  context.applyShortsPlatformFilter();
  assert.equal(Array.from(context.shortsFeedItems, item => item.id).join(','), 'one,two');
});
