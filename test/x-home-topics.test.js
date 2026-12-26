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
  state.isRecommendationVisible = options.methods.isRecommendationVisible.bind(state);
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
  state.isRecommendationVisible = options.methods.isRecommendationVisible.bind(state);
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

test('blocking a homepage trend persists the choice and clears its selection', async () => {
  const requests = [];
  const options = homeOptions(async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ topics: [] }) };
  });
  const state = options.data();
  const topic = { key: 'xtrend-1', title: 'Topic', provider: 'x' };
  state.homepageCategories = [topic, { key: 'xtrend-2', title: 'Other', provider: 'x' }];
  state.xHomepageTopic = topic.key;
  state.selectXHomepageTopic = options.methods.selectXHomepageTopic.bind(state);
  await options.methods.blockXHomepageTopic.call(state, topic);
  assert.equal(requests[0].url, '/api/x-trend-blacklist');
  assert.deepEqual(requests[0].body, { topicKey: topic.key, blocked: true });
  assert.equal(state.homepageCategories.length, 1);
  assert.equal(state.xHomepageTopic, '');
});

test('a failed block leaves the homepage trend visible', async () => {
  const options = homeOptions(async () => ({ ok: false, json: async () => ({ error: 'Unavailable' }) }));
  const state = options.data();
  const topic = { key: 'xtrend-1', title: 'Topic', provider: 'x' };
  state.homepageCategories = [topic];
  await options.methods.blockXHomepageTopic.call(state, topic);
  assert.equal(state.homepageCategories.length, 1);
  assert.equal(state.actionError, true);
});

test('feedback hides cached and late-arriving recommendations before the request completes', async () => {
  let finish;
  const options = homeOptions(() => new Promise(resolve => { finish = resolve; }));
  const state = options.data();
  state.isRecommendationVisible = options.methods.isRecommendationVisible.bind(state);
  state.refresh = async () => {};
  const video = { id: 'one', channel: 'Author', sourceProvider: 'x' };
  const saving = options.methods.performVideoAction.call(state, 'not-interested', video);
  assert.equal(state.isRecommendationVisible(video), false);
  assert.equal(state.isRecommendationVisible({ ...video }), false);
  assert.equal(state.isRecommendationVisible({ id: 'two', channel: 'Author' }), true);
  finish({ ok: true, json: async () => ({ saved: true }) });
  assert.equal(await saving, true);
  assert.equal(state.isRecommendationVisible({ ...video }), false);
});

test('channel feedback hides all its cards and restores them on failure', async () => {
  let finish;
  const options = homeOptions(() => new Promise(resolve => { finish = resolve; }));
  const state = options.data();
  state.isRecommendationVisible = options.methods.isRecommendationVisible.bind(state);
  const video = { id: 'one', channel: 'Creator' };
  const other = { id: 'two', channel: 'Creator Creator' };
  const saving = options.methods.performVideoAction.call(state, 'dont-recommend-channel', video);
  assert.equal(state.isRecommendationVisible(other), false);
  finish({ ok: false, json: async () => ({ error: 'Unavailable' }) });
  assert.equal(await saving, false);
  assert.equal(state.isRecommendationVisible(video), true);
  assert.equal(state.isRecommendationVisible(other), true);
  assert.equal(state.actionError, true);
});
