import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');

test('release attempts owned-tab cleanup even if the active marker has changed', async () => {
  const snippet = source.slice(source.indexOf('async function releaseAutomaticAcquisitionTab('),
    source.indexOf('function searchCaptureEntries('));
  const calls = [];
  const context = {
    AUTO_ACQUISITION_ACTIVE_TAB_KEY: 'active',
    closeAutomaticAcquisitionTab: async (...args) => { calls.push(args); },
    autoAcquisitionTabStorage: {
      get: async () => ({ active: { tabId: 99 } }),
      remove: async () => { throw new Error('Must not remove another tab marker'); }
    },
    console
  };
  runInNewContext(snippet + '\nthis.release = releaseAutomaticAcquisitionTab;', context);
  await context.release('x', 42, 'capture failure');
  assert.deepEqual(calls, [['x', 42, 'capture failure']]);
});

test('release clears its own marker after a failed close attempt', async () => {
  let removed = '';
  const context = {
    AUTO_ACQUISITION_ACTIVE_TAB_KEY: 'active',
    closeAutomaticAcquisitionTab: async () => { throw new Error('close failed'); },
    autoAcquisitionTabStorage: {
      get: async () => ({ active: { tabId: 42 } }),
      remove: async key => { removed = key; }
    },
    console: { warn() {} }
  };
  const snippet = source.slice(source.indexOf('async function releaseAutomaticAcquisitionTab('),
    source.indexOf('function searchCaptureEntries('));
  runInNewContext(snippet + '\nthis.release = releaseAutomaticAcquisitionTab;', context);
  await context.release('x', 42, 'capture failure');
  assert.equal(removed, 'active');
});

test('a timed-out ledger request retains its queued event for retry', async () => {
  const snippet = source.slice(source.indexOf('async function flushAutomaticAcquisitionLedgerQueueUnlocked('),
    source.indexOf('function recordAutomaticAcquisitionLedgerEntry('));
  const entry = { eventUuid: 'event', runId: 'run' };
  let saved;
  let timeout;
  const context = {
    AUTO_ACQUISITION_LEDGER_QUEUE_KEY: 'queue', AUTO_ACQUISITION_LEDGER_REJECTED_KEY: 'rejected',
    chrome: { storage: { local: {
      get: async () => ({ queue: [entry] }), set: async value => { saved = value; }
    } } },
    AbortSignal: { timeout: ms => { timeout = ms; return {}; } },
    fetch: async (_url, options) => { assert.ok(options.signal); throw new Error('timed out'); },
    console: { warn() {} }
  };
  runInNewContext(snippet + '\nthis.flush = flushAutomaticAcquisitionLedgerQueueUnlocked;', context);
  assert.equal(await context.flush(), 0);
  assert.equal(timeout, 5000);
  assert.equal(JSON.stringify(saved.queue), JSON.stringify([entry]));
});
