import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
const syncSource = source.slice(source.indexOf('async function syncAutomaticXTrendingTopics('), source.indexOf('async function runAutomaticXTrendingBatch('));

test('an unfinished cycle refreshes Explore and never acquires removed topics', async () => {
  const key = 'cycle';
  const topic = name => ({ topicKey: `xtrend-${name.padEnd(20, 'a')}`, label: name, query: name, searchUrl: `https://x.com/search?q=${name}&src=trend_click&vertical=trends` });
  const old = topic('old');
  const remaining = topic('remaining');
  const fresh = topic('fresh');
  let saved = { cycleNumber: 3, topics: [old, remaining], nextIndex: 1, completedAt: '', startedAt: new Date().toISOString(),
    topicProgress: { [remaining.topicKey]: { startedAt: Date.now(), added: 2 } } };
  let reads = 0;
  const context = {
    AUTO_ACQUISITION_X_TREND_CYCLE_KEY: key, AUTO_ACQUISITION_X_TREND_LIMIT: 30,
    chrome: { storage: { local: { get: async () => ({ [key]: saved }), set: async value => { saved = value[key]; } } } },
    sendAcquisitionCommand: async () => { reads++; return { ok: true, complete: false, topics: [fresh, remaining] }; },
    isMeaningfulXTrendQuery: () => true, isXTrendClickSearchUrl: () => true,
    fetch: async (_url, options) => ({ ok: true, json: async () => ({ complete: false, topics: JSON.parse(options.body).topics }) }),
    console: { info() {} }, Date, Set, Map, AbortSignal
  };
  runInNewContext(syncSource + '\nthis.sync = syncAutomaticXTrendingTopics;', context);
  const result = await context.sync(1, {});
  assert.equal(reads, 1);
  assert.deepEqual(Array.from(result.topics, item => item.label), ['fresh', 'remaining']);
  assert.equal(saved.topicProgress[remaining.topicKey].added, 2);
  assert.equal(saved.topicProgress[old.topicKey], undefined);
  assert.equal(result.complete, false);
  assert.equal(saved.nextIndex, 0);
  assert.equal(saved.cycleNumber, 4);
});
