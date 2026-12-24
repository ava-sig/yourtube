import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
const functions = source.slice(source.indexOf('function fetchLocalWithTimeout('), source.indexOf('async function extensionDiagnosticsSnapshot('));

test('a stalled local response body fails instead of keeping the sync worker busy', async () => {
  const context = {
    AbortSignal: { timeout() { const controller = new AbortController(); setTimeout(() => controller.abort(), 10); return controller.signal; } },
    fetch: async (_, { signal }) => ({ ok: true, status: 200, json: () => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('response aborted')), { once: true });
    }) }),
    saveMode: async () => {}
  };
  vm.runInNewContext(functions, context);
  await assert.rejects(context.postSync({ path: '/api/test', body: {} }), /response aborted/);
});

test('local HTTP errors retain their status even when the response is not JSON', async () => {
  const context = { AbortSignal, fetch: async () => ({ ok: false, status: 409, json: async () => { throw Error('not JSON'); } }), saveMode: async () => {} };
  vm.runInNewContext(functions, context);
  await assert.rejects(context.postSync({ path: '/api/test', body: {} }), error => error.status === 409);
});

test('X reply snapshots retain completed branches when local delivery is queued', async () => {
  let queued;
  const context = {
    isXPageSender: () => true,
    parseExternalStatusUrl: value => value,
    postSync: async () => { throw Error('offline'); },
    enqueueFailedSync: async request => { queued = request; }
  };
  const capture = source.slice(source.indexOf('async function captureXReplies('), source.indexOf('async function readXReplyBranch('));
  vm.runInNewContext(capture, context);
  const result = await context.captureXReplies({
    sourceUrl: 'https://x.com/example/status/123', comments: [{ id: '456' }], completedBranches: ['456']
  }, { tab: { id: 1 } });
  assert.equal(result.queued, true);
  assert.deepEqual(queued.body.completedBranches, ['456']);
});

test('capture updates cannot resurrect removed entries or replace concurrent additions', async () => {
  let stored = [{ videoId: 'abcdefghijk', localCaptureKey: 'one' }];
  const context = {
    METADATA_CAPTURE_KEY: 'captures', metadataCaptureMutation: Promise.resolve(),
    metadataCaptureEntries: value => Array.isArray(value) ? value : [],
    chrome: { storage: { local: {
      async get() { await new Promise(resolve => setTimeout(resolve, 2)); return { captures: structuredClone(stored) }; },
      async set(value) { await new Promise(resolve => setTimeout(resolve, 2)); stored = structuredClone(value.captures || []); }
    } } }
  };
  const mutations = source.slice(source.indexOf('function metadataCaptureKey('), source.indexOf('async function updateMetadataQueueState('));
  vm.runInNewContext(mutations, context);
  const old = stored[0];
  await Promise.all([
    context.removeMetadataCaptureEntry(old),
    context.mutateMetadataCaptures(entries => [...entries, { videoId: 'lmnopqrstuv', localCaptureKey: 'two' }]),
    context.updateMetadataCapture(old, item => { item.contentScriptNotified = true; })
  ]);
  assert.deepEqual(stored, [{ videoId: 'lmnopqrstuv', localCaptureKey: 'two' }]);
});
