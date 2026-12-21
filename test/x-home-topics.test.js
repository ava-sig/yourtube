import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../public/js/home-app.js', import.meta.url), 'utf8');

function homeOptions(fetch) {
  let options;
  runInNewContext(script, {
    Vue: { createApp: value => { options = value; return { mount() {} }; } },
    window: {}, document: { querySelector: () => ({ innerHTML: '' }) }, fetch, URLSearchParams, console
  });
  return options;
}

test('X topics remain available when the general stub feed is empty', () => {
  const options = homeOptions();
  const state = options.data();
  state.homepageCategories = [{ key: 'xtrend-1', title: 'Topic', provider: 'x' }, { key: 'music', title: 'Music' }];
  state.xHomepageTopics = options.computed.xHomepageTopics.call(state);
  state.matching = videos => videos;
  assert.equal(state.xHomepageTopics.length, 1);
  assert.ok(options.computed.externalHomepageGroups.call(state).some(group => group.key === 'x'));
});

test('selecting an X topic loads its videos and switching back restores the general feed', async () => {
  const urls = [];
  const options = homeOptions(async url => {
    urls.push(url);
    return { ok: true, json: async () => ({ videos: [{ id: 'v', sourceProvider: 'x', downloaded: 1 }], offset: 0, limit: 24, hasMore: false }) };
  });
  const state = options.data();
  state.homepageCategories = [{ key: 'xtrend-1', provider: 'x', lastCapturedAt: 'today' }];
  state.xHomepageTopics = state.homepageCategories;
  state.matching = videos => videos;
  state.loadXHomepageTopic = options.methods.loadXHomepageTopic.bind(state);
  options.methods.selectXHomepageTopic.call(state, 'xtrend-1');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(urls[0], /xtrend-1\/videos/);
  assert.equal(options.computed.externalHomepageGroups.call(state).find(group => group.key === 'x').videos.length, 1);
  options.methods.selectXHomepageTopic.call(state, '');
  assert.equal(state.xHomepageTopic, '');
  assert.equal(state.xHomepageTopicFeed.videos.length, 0);
});
