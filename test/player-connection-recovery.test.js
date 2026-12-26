import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../public/js/player-app.js', import.meta.url), 'utf8');
const start = source.indexOf('async function localServerResponding()');
const end = source.indexOf('async function start(explicitRetry', start);
assert.ok(start >= 0 && end > start);
const recovery = source.slice(start, end);

function player(responses) {
  const events = [], starts = [];
  const stage = { children: [], querySelector: () => null, classList: { remove() {} },
    removeAttribute() {}, replaceChildren() { this.children = []; }, append(child) { this.children.push(child); } };
  const state = {
    shortsMode: false,
    AbortSignal, stage, document: { createElement: tag => ({ tag, children: [],
      append(child) { this.children.push(child); }, setAttribute() {} }) },
    playerRouteRoot: { isConnected: true, hidden: false },
    fetch: async () => ({ ok: responses.shift() }),
    window: { yourtubeBackgroundTraffic: { markConnection: reachable => events.push(['connection', reachable]) },
      yourtubeConnectionNotice: { create: reachable => ({ type: 'connection-notice', reachable }) } },
    wait: async () => {}, refreshNetworkMode: async () => {},
    start: (...args) => starts.push(args)
  };
  runInNewContext(`let playerStartToken = 1; ${recovery}
    globalThis.recover = recoverPlayerConnection;`, state);
  return { state, events, starts };
}

test('a disconnected server uses the connection notice and automatically resumes', async () => {
  const { state, events, starts } = player([false, false, true]);
  assert.equal(await state.recover(new Error('Load failed'), 1, false, { preserveCurrentView: true }), true);
  assert.deepEqual(events, [['connection', false], ['connection', true]]);
  assert.equal(state.stage.children[0].className, 'notification-live-status player-connection-notice');
  assert.equal(state.stage.children[0].children[0].type, 'connection-notice');
  assert.equal(state.stage.children[0].children[0].reachable, false);
  assert.equal(starts.length, 1);
  assert.equal(starts[0][1].connectionRetry, true);
});

test('a healthy server does not hide genuine playback errors or retry forever', async () => {
  const { state, events, starts } = player([true]);
  assert.equal(await state.recover(new Error('The local file could not be decoded.'), 1, false, {}), false);
  assert.equal(await state.recover(new Error('Failed to fetch'), 1, false, { connectionRetry: true }), false);
  assert.equal(events.length, 0);
  assert.equal(starts.length, 0);
});

test('Shorts show one connection bubble over the stage and remove it on recovery', () => {
  const begin = source.indexOf('function syncShortsConnectionNotice(');
  const end = source.indexOf("window.addEventListener('yourtube-connection-observed'", begin);
  assert.ok(begin >= 0 && end > begin);
  const shortsStage = {
    children: [],
    querySelector() { return this.children[0] || null; },
    append(child) { this.children.push(child); child.remove = () => { this.children = []; }; }
  };
  const state = {
    shortsStage, playerRouteRoot: { isConnected: true, hidden: false }, document: {
      createElement: () => ({ children: [], append(child) { this.children.push(child); } })
    },
    window: { yourtubeConnectionNotice: { create: () => ({ type: 'connection-notice' }) } }
  };
  runInNewContext(`let shortsMode = true; ${source.slice(begin, end)}
    globalThis.sync = syncShortsConnectionNotice;`, state);
  state.sync(false);
  state.sync(false);
  assert.equal(shortsStage.children.length, 1);
  assert.equal(shortsStage.children[0].className, 'shorts-connection-overlay');
  assert.equal(shortsStage.children[0].children[0].children[0].type, 'connection-notice');
  state.sync(true);
  assert.equal(shortsStage.children.length, 0);
});
