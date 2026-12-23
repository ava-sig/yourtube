import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { listHistoryPage, createHistoryPageCache, getHistoryPlaybackSummary } from '../lib/database/repositories/history.js';
import { handleSavedLibraryRoute } from '../lib/http/routes/saved-library.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  ensureCoreDatabaseSchema(db);
  const video = db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta,
    kind, section, topic, position, first_seen, last_seen) VALUES (?, '', '', '', '', '', '', '', 'short', '', '', 0, '', '')`);
  const view = db.prepare('INSERT INTO video_views(video_id, view_count, updated_at) VALUES (?, 1, ?)');
  for (let i = 0; i < 507; i++) {
    const id = String(i).padStart(11, '0');
    video.run(id);
    view.run(id, '2026-12-23T12:00:00.000Z');
  }
  return db;
}

test('history pages cover the full history with stable ordering for equal timestamps', () => {
  const db = fixture();
  try {
    const ids = [];
    let cursor = '';
    do {
      const page = listHistoryPage(db, { limit: 36, cursor });
      ids.push(...page.videos.map(video => video.id));
      cursor = page.nextCursor;
      assert.equal(page.hasMore, Boolean(cursor));
    } while (cursor);
    assert.equal(ids.length, 507);
    assert.equal(new Set(ids).size, 507);
    assert.deepEqual(ids, [...ids].sort().reverse());
    assert.throws(() => listHistoryPage(db, { cursor: 'bad!' }), RangeError);
    assert.throws(() => listHistoryPage(db, { limit: 101 }), RangeError);
  } finally { db.close(); }
});

test('history cache expires and invalidates, and invalid cursors return 400', () => {
  const db = fixture();
  try {
    let time = 0;
    const cache = createHistoryPageCache(db, { now: () => time, ttlMs: 10, maxPages: 2 });
    const first = cache.get({ limit: 2 });
    assert.equal(cache.get({ limit: 2 }), first);
    time = 10;
    assert.notEqual(cache.get({ limit: 2 }), first);
    const second = cache.get({ limit: 2 });
    cache.invalidate();
    assert.notEqual(cache.get({ limit: 2 }), second);
    let status;
    handleSavedLibraryRoute({ request: { method: 'GET' }, url: new URL('http://localhost/api/history?paged=1&cursor=bad!'),
      historyPageCache: cache, sendJson: (_, code) => { status = code; } });
    assert.equal(status, 400);
  } finally { db.close(); }
});

test('history playback statistics reflect new sessions on every request', () => {
  const db = fixture();
  try {
    assert.equal(getHistoryPlaybackSummary(db).totalPlaybackMs, 0);
    const insert = db.prepare(`INSERT INTO playback_sessions
      (session_id, video_id, started_at, playback_ms, content_ms, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`);
    insert.run('first', '00000000000', '2026-12-23T12:00:00Z', 600000, 900000, '2026-12-23T12:00:00Z');
    const first = getHistoryPlaybackSummary(db);
    assert.equal(first.totalPlaybackMs, 600000);
    assert.equal(first.totalContentMs, 900000);
    assert.equal(first.adAvoidanceEstimate.breaks, 3);
    insert.run('second', '00000000001', '2026-12-23T12:10:00Z', 60000, 30000, '2026-12-23T12:10:00Z');
    const second = getHistoryPlaybackSummary(db);
    assert.equal(second.totalPlaybackMs, 660000);
    assert.equal(second.totalContentMs, 930000);
    assert.notEqual(first, second);
  } finally { db.close(); }
});
