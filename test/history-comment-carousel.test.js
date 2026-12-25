import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../public/js/home-app.js', import.meta.url), 'utf8');
const componentSource = source.slice(source.indexOf('const HistoryCommentCarousel ='), source.indexOf('      createApp({'));
const component = runInNewContext(componentSource + '\nHistoryCommentCarousel;');

test('comment carousel pages three at a time, wraps and links each comment to its player', () => {
  const state = { page: 0, comments: Array.from({ length: 12 }, (_, i) => ({ videoId: String(i) })) };
  Object.defineProperty(state, 'pageCount', { get() { return component.computed.pageCount.call(state); } });
  assert.equal(state.pageCount, 4);
  assert.deepEqual(Array.from(component.computed.visibleComments.call(state), c => c.videoId), ['0', '1', '2']);
  component.methods.step.call(state, -1);
  assert.equal(state.page, 3);
  assert.deepEqual(Array.from(component.computed.visibleComments.call(state), c => c.videoId), ['9', '10', '11']);
  assert.equal(component.computed.rangeLabel.call(state), '10–12 / 12');
  component.methods.step.call(state, 1);
  assert.equal(state.page, 0);
  assert.equal(component.methods.videoHref({ videoId: 'abcdefghijk', kind: 'short' }), '/shorts/abcdefghijk?yourtubeShortsSelection=direct');
  assert.equal(component.methods.videoHref({ videoId: 'lmnopqrstuv' }), '/watch/lmnopqrstuv');
  assert.equal(component.methods.videoHref(null), '');
  assert.match(component.template, /<a v-if="videoHref\(comment\)"/);
});

test('a short final page and an empty carousel are safe', () => {
  const state = { page: 1, comments: [1, 2, 3, 4], pageCount: 2 };
  assert.deepEqual(Array.from(component.computed.visibleComments.call(state)), [4]);
  state.comments = [];
  state.pageCount = 0;
  component.methods.step.call(state, 1);
  assert.equal(component.computed.rangeLabel.call(state), '');
});
