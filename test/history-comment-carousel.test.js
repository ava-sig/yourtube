import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../public/js/home-app.js', import.meta.url), 'utf8');
const componentSource = source.slice(source.indexOf('const HistoryCommentCarousel ='), source.indexOf('      createApp({'));
const component = runInNewContext(componentSource + '\nHistoryCommentCarousel;');

test('comment carousel wraps in both directions and links to the correct player', () => {
  const state = { index: 0, comments: [
    { videoId: 'abcdefghijk', kind: 'short' }, { videoId: 'lmnopqrstuv', kind: 'normal' },
    { videoId: '12345678901' }, { videoId: 'ABCDEFGHIJK' }
  ] };
  component.methods.step.call(state, -1);
  assert.equal(state.index, 3);
  component.methods.step.call(state, 1);
  assert.equal(state.index, 0);
  assert.equal(component.computed.videoHref.call({ current: state.comments[0] }), '/shorts/abcdefghijk?yourtubeShortsSelection=direct');
  assert.equal(component.computed.videoHref.call({ current: state.comments[1] }), '/watch/lmnopqrstuv');
  assert.equal(component.computed.videoHref.call({ current: null }), '');
});
