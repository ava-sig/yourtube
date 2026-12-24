import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
const batchSource = source.slice(source.indexOf('async function runAutomaticXTrendingBatch('), source.indexOf('async function isFcacActive('));

test('X fills topic gaps with video search and persists progress for retries', async () => {
  const topic = { topicKey: 'key', label: 'Topic', query: 'Topic', path: ['Topic'], searchUrl: 'https://x.com/search?q=Topic&src=trend_click&vertical=trends' };
  let cycle = { nextIndex: 0, topicProgress: { key: { startedAt: Date.now(), added: 2 } } };
  const commands = [];
  const context = {
    URL, Date, Set, console, setTimeout: fn => fn(),
    AUTO_ACQUISITION_X_TREND_CYCLE_KEY: 'cycle', AUTO_ACQUISITION_ACTIVE_TAB_KEY: 'tab',
    autoAcquisitionCancelRequested: false, extensionMode: 'online',
    waitForFcac: async () => true,
    chrome: { storage: { local: {
      get: async () => ({ cycle: structuredClone(cycle) }),
      set: async value => { cycle = structuredClone(value.cycle); }
    } }, tabs: { get: async () => ({ url: topic.searchUrl }) } },
    autoAcquisitionTabStorage: { set: async () => {} },
    newAcquisitionUuid: () => 'id', automaticXTopicSearchUrl: () => topic.searchUrl,
    saveAutomaticAcquisitionState: async () => {}, recordAutomaticAcquisitionLedgerEntry: async () => {},
    navigateAutomaticAcquisitionTab: async () => {},
    sendAcquisitionCommand: async (_tab, command) => {
      commands.push(command);
      return commands.length === 1 ? { ok: true, count: 0, topicAdded: 0 } : { ok: true, count: 2, topicAdded: 2 };
    }
  };
  runInNewContext(batchSource + '\nthis.batch = runAutomaticXTrendingBatch;', context);
  const result = await context.batch(1, [topic], { limit: 5 }, { runId: 'run', acquisitionId: 'job' }, { results: [] });
  assert.equal(commands.length, 2);
  assert.equal(commands[0].limit, 3);
  assert.equal(commands[1].limit, 3);
  assert.equal(result.count, 2);
  assert.equal(result.partial, true);
  assert.equal(cycle.topicProgress.key.added, 4);
  assert.deepEqual(cycle.retryTopicKeys, ['key']);
});

test('X yields after six attempts and records failed topics for fair rotation', async () => {
  const topics = Array.from({ length: 9 }, (_, i) => ({
    topicKey: `key${i}`, label: `Topic ${i}`, query: `Topic ${i}`, path: [`Topic ${i}`],
    searchUrl: `https://x.com/search?q=Topic${i}&src=trend_click&vertical=trends`
  }));
  let cycle = { nextIndex: 0, topicProgress: {} };
  let url = '';
  const context = {
    URL, Date, Set, console: { info() {}, warn() {} }, setTimeout: fn => fn(),
    AUTO_ACQUISITION_X_TREND_CYCLE_KEY: 'cycle', AUTO_ACQUISITION_ACTIVE_TAB_KEY: 'tab',
    autoAcquisitionCancelRequested: false, extensionMode: 'online',
    chrome: { storage: { local: { get: async () => ({ cycle }), set: async value => { cycle = structuredClone(value.cycle); } } },
      tabs: { get: async () => ({ url }) } },
    autoAcquisitionTabStorage: { set: async () => {} }, newAcquisitionUuid: () => 'id',
    automaticXTopicSearchUrl: topic => topic.searchUrl,
    saveAutomaticAcquisitionState: async () => {}, recordAutomaticAcquisitionLedgerEntry: async () => {},
    navigateAutomaticAcquisitionTab: async (_provider, _tab, target) => { url = target; },
    sendAcquisitionCommand: async () => { throw new Error('page timed out'); }
  };
  runInNewContext(batchSource + '\nthis.batch = runAutomaticXTrendingBatch;', context);
  const result = await context.batch(1, topics, { limit: 5 }, { runId: 'run', acquisitionId: 'job' }, { results: [] });
  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.equal(result.topicResults.length, 6);
  assert.equal(cycle.nextIndex, 6);
  assert.ok(cycle.topicProgress.key0.lastAttemptAt);
  assert.equal(cycle.topicProgress.key6, undefined);
  assert.equal(cycle.retryTopicKeys.length, 9);
});
