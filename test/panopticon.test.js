import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { ensureShortsWallpaperMetadata, panopticonFields, processPanopticonBatch, cacheObservedXPost } from '../lib/database/shorts-wallpaper-metadata.js';
import { listShorts } from '../lib/database/repositories/shorts.js';
import { saveObservedXTrendingTopics } from '../lib/x-trending-topics.js';

function insertShort(db, id) {
  db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta,
    kind, section, topic, position, first_seen, last_seen) VALUES (?, '', '', '', '', '', '', '', 'short', '', '', 0, '', '')`).run(id);
}

test('upgrading legacy wallpaper triggers permits repeated metadata upserts', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    db.exec(`
      DROP TRIGGER panopticon_metadata_insert;
      DROP TRIGGER panopticon_metadata_update;
      CREATE TRIGGER wallpaper_metadata_insert AFTER INSERT ON video_metadata BEGIN
        INSERT OR REPLACE INTO video_wallpaper_metadata(video_id) VALUES (NEW.video_id);
      END;
      CREATE TRIGGER wallpaper_metadata_update AFTER UPDATE OF metadata_json ON video_metadata BEGIN
        INSERT OR REPLACE INTO video_wallpaper_metadata(video_id) VALUES (NEW.video_id);
      END;
    `);
    insertShort(db, 'abcdefghijk');
    db.exec("INSERT INTO video_wallpaper_metadata(video_id, source_like_count) VALUES ('abcdefghijk', 7)");
    const save = db.prepare(`INSERT INTO video_metadata(video_id, metadata_json, updated_at) VALUES (?, ?, '')
      ON CONFLICT(video_id) DO UPDATE SET metadata_json = excluded.metadata_json`);
    save.run('abcdefghijk', '{"like_count":8}');
    assert.throws(() => save.run('abcdefghijk', '{"like_count":9}'), /UNIQUE constraint failed/);
    ensureShortsWallpaperMetadata(db);
    save.run('abcdefghijk', '{"like_count":8}');
    save.run('abcdefghijk', '{"like_count":9}');
    assert.equal(processPanopticonBatch(db), 1);
    assert.equal(db.prepare('SELECT source_like_count AS n FROM video_wallpaper_metadata WHERE video_id = ?')
      .get('abcdefghijk').n, 9);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'wallpaper_metadata_%'").get().n, 0);
    cacheObservedXPost(db, 'abcdefghijk', { comment_count: 4 }, '');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM video_wallpaper_metadata').get().n, 1);
  } finally { db.close(); }
});

test('Panopticon retains observed counts and dates without inventing missing values', () => {
  assert.deepEqual(panopticonFields(JSON.stringify({
    sourcePublishedAt: '2026-12-19T08:51:00Z', publicMetrics: { view_count: 123, like_count: 0, comment_count: 42 }
  })), { views: 123, likes: 0, comments: 42, series: '', publishedAt: '2026-12-19T08:51:00Z' });
  assert.deepEqual(panopticonFields(null), { views: null, likes: null, comments: null, series: '', publishedAt: '' });
});

test('only newly inserted Shorts are queued and later metadata refreshes their cache', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    insertShort(db, 'abcdefghijk');
    db.exec("DELETE FROM panopticon_queue WHERE video_id = 'abcdefghijk'");
    insertShort(db, 'lmnopqrstuv');
    const save = db.prepare("INSERT INTO video_metadata (video_id, metadata_json, updated_at) VALUES (?, ?, '')");
    save.run('abcdefghijk', '{"view_count":9}');
    save.run('lmnopqrstuv', '{"view_count":10,"like_count":2,"comment_count":3}');
    assert.equal(processPanopticonBatch(db), 1);
    assert.equal(processPanopticonBatch(db), 0);
    assert.equal(db.prepare("SELECT 1 FROM video_wallpaper_metadata WHERE video_id = 'abcdefghijk'").get(), undefined);
    db.prepare("UPDATE video_metadata SET metadata_json = ? WHERE video_id = ?").run('{"comment_count":5}', 'lmnopqrstuv');
    assert.equal(processPanopticonBatch(db), 1);
    assert.equal(listShorts(db).find(row => row.id === 'lmnopqrstuv').sourceCommentCount, 5);
  } finally { db.close(); }
});

test('trend context and observation date remain separate from OP engagement', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    insertShort(db, 'abcdefghijk');
    db.prepare("INSERT INTO video_metadata (video_id, metadata_json, updated_at) VALUES (?, ?, '')")
      .run('abcdefghijk', '{"like_count":7,"comment_count":2}');
    processPanopticonBatch(db);
    saveObservedXTrendingTopics(db, [{ topicKey: 'xtrend-test', label: 'Weihnachten', query: 'Weihnachten',
      searchUrl: 'https://x.com/search?q=Weihnachten', position: 0,
      context: ['Trending in Germany', '26K posts', 'Trending with Frohes Fest'] }], '2026-12-23T12:00:00Z');
    db.prepare("INSERT INTO x_trending_topic_videos (topic_key, video_id, first_seen, last_seen) VALUES (?, ?, '', '')")
      .run('xtrend-test', 'abcdefghijk');
    const row = listShorts(db)[0];
    assert.equal(row.sourceLikeCount, 7);
    assert.equal(row.sourceCommentCount, 2);
    assert.deepEqual(row.trendContext.lines, ['Trending in Germany', '26K posts', 'Trending with Frohes Fest']);
    assert.equal(row.trendContext.observedAt, '2026-12-23T12:00:00Z');
    db.exec("DELETE FROM x_trending_topic_observations WHERE topic_key = 'xtrend-test'");
    const withoutObservation = listShorts(db)[0].trendContext;
    assert.equal(withoutObservation.topicKey, 'xtrend-test');
    assert.equal(withoutObservation.label, 'Weihnachten');
    assert.deepEqual(withoutObservation.lines, []);
    assert.equal(withoutObservation.observedAt, null);
  } finally { db.close(); }
});

test('a live X observation can refresh an older Short without scheduling a historical scan', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    insertShort(db, 'abcdefghijk');
    db.exec('DELETE FROM panopticon_queue');
    cacheObservedXPost(db, 'abcdefghijk', { like_count: 7 }, '2026-12-19T08:51:00Z');
    cacheObservedXPost(db, 'abcdefghijk', { comment_count: 3 }, '');
    const row = listShorts(db)[0];
    assert.equal(row.sourceLikeCount, 7);
    assert.equal(row.sourceCommentCount, 3);
    assert.equal(row.publishedAt, '2026-12-19T08:51:00Z');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM panopticon_queue').get().n, 0);
  } finally { db.close(); }
});
