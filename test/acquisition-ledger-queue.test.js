import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const start = source.indexOf('let acquisitionLedgerMutation =');
const end = source.indexOf('async function logInterruptedAcquisitionJobs', start);

function fixture(fetch) {
  assert.ok(start >= 0 && end > start);
  const values = {};
  const chrome = { storage: { local: {
    async get(key) { return structuredClone({ [key]: values[key] }); },
    async set(entries) { Object.assign(values, structuredClone(entries)); }
  } } };
  const api = runInNewContext(`${source.slice(start, end)}\n({ recordAutomaticAcquisitionLedgerEntry, flushAutomaticAcquisitionLedgerQueue })`, {
    chrome, fetch, console: { warn() {} }, newAcquisitionUuid: randomUUID,
    AUTO_ACQUISITION_LEDGER_QUEUE_KEY: 'queue', AUTO_ACQUISITION_LEDGER_REJECTED_KEY: 'rejected'
  });
  return { values, ...api };
}

test('concurrent ledger writes survive disconnection and rejected entries do not block later events', async () => {
  let online = false;
  const delivered = [];
  const f = fixture(async (_url, options) => {
    if (!online) throw new TypeError('Failed to fetch');
    const entry = JSON.parse(options.body);
    if (entry.action === 'invalid') return { status: 400 };
    delivered.push(entry.action);
    return { ok: true, status: 200, json: async () => ({}) };
  });
  await Promise.all(['first', 'invalid', 'last'].map(action => f.recordAutomaticAcquisitionLedgerEntry({ action })));
  assert.equal(f.values.queue.length, 3);
  online = true;
  assert.equal(await f.flushAutomaticAcquisitionLedgerQueue(), 2);
  assert.deepEqual(delivered, ['first', 'last']);
  assert.equal(f.values.queue.length, 0);
  assert.equal(f.values.rejected[0].action, 'invalid');
});
