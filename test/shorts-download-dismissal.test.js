import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { listShorts } from '../lib/database/repositories/shorts.js';
import { downloadDismissal, dismissDownload, restoreDownload } from '../lib/database/repositories/download-dismissals.js';

const window = {};
runInNewContext(readFileSync(new URL('../public/shorts-acquisition-window.js', import.meta.url), 'utf8'), { window });
const { unqueued, isExcludedFromLive } = window.yourtubeShortsAcquisitionWindow;

test('new stubs beyond the playback window are selected without reviving dismissed or paused items', () => {
  const stub = (id, fields = {}) => ({ id: id.padEnd(11, '0'), viewCount: 0, downloaded: 0, ...fields });
  const items = [stub('first', { seenAt: '2026-01-01' }), stub('second', { seenAt: '2026-02-01' }),
    stub('dismissed', { downloadDismissedAt: '2026-01-01' }), stub('removed', { sourceAvailabilityStatus: 'removed' }),
    stub('paused', { retryStatus: 'paused' }), stub('local', { downloaded: 1 }), stub('watched', { viewCount: 1 })];
  assert.deepEqual(Array.from(unqueued(items, new Set([items[0].id])), item => item.id), [items[1].id]);
  assert.equal(isExcludedFromLive(items[2]), true);
  assert.equal(isExcludedFromLive(items[3]), true);
  assert.equal(isExcludedFromLive({ ...items[2], downloaded: 1 }), false);
});

test('dismissals survive stub refresh and can be explicitly restored', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    const id = 'abcdefghijk';
    db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
      VALUES (?, '', 'Fixture', '', '', '', '', '', 'short', '', '', 0, '', '')`).run(id);
    dismissDownload(db, id, 'paused-download-deleted', '2026-01-01');
    db.prepare("UPDATE videos SET title = 'Rediscovered', last_seen = '2026-02-01' WHERE video_id = ?").run(id);
    dismissDownload(db, id, 'another-reason', '2026-02-01');
    assert.equal(downloadDismissal(db, id).dismissedAt, '2026-01-01');
    assert.equal(listShorts(db)[0].downloadDismissedAt, '2026-01-01');
    assert.equal(restoreDownload(db, id), true);
    assert.equal(listShorts(db)[0].downloadDismissedAt, '');
    assert.equal(downloadDismissal(db, id), null);
  } finally { db.close(); }
});
