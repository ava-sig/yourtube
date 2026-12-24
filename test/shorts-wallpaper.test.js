import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { listShorts, shortsWallpaperColumns, applyShortsWallpaperMetadata } from '../lib/database/repositories/shorts.js';
import { processPanopticonBatch, ensureShortsWallpaperMetadata } from '../lib/database/shorts-wallpaper-metadata.js';
import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('legacy wallpaper triggers are replaced before repeated metadata upserts', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta,
      kind, section, topic, position, first_seen, last_seen) VALUES ('abcdefghijk', '', '', '', '', '', '', '', 'short', '', '', 0, '', '')`).run();
    db.exec(`DROP TRIGGER IF EXISTS wallpaper_metadata_update;
      CREATE TRIGGER wallpaper_metadata_update AFTER UPDATE OF metadata_json ON video_metadata BEGIN
        INSERT OR REPLACE INTO video_wallpaper_metadata (video_id, source_view_count, source_like_count, series, published_at)
          VALUES (NEW.video_id, 1, 2, '', '');
      END;`);
    const save = db.prepare(`INSERT INTO video_metadata(video_id, metadata_json, updated_at) VALUES (?, ?, '')
      ON CONFLICT(video_id) DO UPDATE SET metadata_json = excluded.metadata_json`);
    save.run('abcdefghijk', '{"view_count":1}');
    db.prepare("INSERT INTO video_wallpaper_metadata(video_id) VALUES (?)").run('abcdefghijk');
    assert.throws(() => save.run('abcdefghijk', '{"view_count":2}'), /UNIQUE constraint failed/);
    ensureShortsWallpaperMetadata(db);
    save.run('abcdefghijk', '{"view_count":3}');
    save.run('abcdefghijk', '{"view_count":4}');
    processPanopticonBatch(db);
    assert.equal(db.prepare('SELECT source_view_count AS n FROM video_wallpaper_metadata').get().n, 4);
  } finally { db.close(); }
});

test('Shorts wallpaper uses discovery context and source metrics independently of local plays', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta,
      kind, section, topic, position, first_seen, last_seen) VALUES (?, '', '', '', '', '', '', '', 'short', '', '', 0, '', '')`)
      .run('abcdefghijk');
    db.prepare(`INSERT INTO video_metadata (video_id, metadata_json, updated_at) VALUES (?, ?, '')`)
      .run('abcdefghijk', JSON.stringify({ view_count: 1234, like_count: 0, series: 'Series' }));
    processPanopticonBatch(db);
    const provenance = db.prepare(`INSERT INTO video_provenance
      (video_id, source_type, source_key, source_label, first_seen, last_seen) VALUES (?, 'external', ?, ?, '', ?)`);
    provenance.run('abcdefghijk', 'x-trend:one', 'X Explore · Markets', '2026-01-01');
    provenance.run('abcdefghijk', 'x:123', 'X', '2026-02-01');
    db.prepare('INSERT INTO video_views (video_id, view_count, updated_at) VALUES (?, 9, ?)').run('abcdefghijk', '');
    const row = listShorts(db).find(item => item.id === 'abcdefghijk');
    assert.equal(row.sourceDiscoveryLabel, 'X Explore · Markets');
    assert.equal(row.sourceViewCount, 1234);
    assert.equal(row.sourceLikeCount, 0);
    assert.equal(row.viewCount, 9);
    db.prepare('DELETE FROM video_wallpaper_metadata WHERE video_id = ?').run('abcdefghijk');
    db.prepare('UPDATE panopticon_queue SET dirty = 1 WHERE video_id = ?').run('abcdefghijk');
    assert.equal(processPanopticonBatch(db), 1);
    assert.equal(processPanopticonBatch(db), 0);
    db.prepare('UPDATE video_metadata SET metadata_json = ? WHERE video_id = ?')
      .run(JSON.stringify({ publicMetrics: { view_count: 7 }, series: 'Updated' }), 'abcdefghijk');
    processPanopticonBatch(db);
    assert.equal(listShorts(db)[0].sourceViewCount, 7);
    assert.equal(listShorts(db)[0].sourceLikeCount, null);
    db.prepare("DELETE FROM video_provenance").run();
    db.prepare("UPDATE video_metadata SET metadata_json = 'invalid'").run();
    const raw = db.prepare(`SELECT ${shortsWallpaperColumns}, vm.metadata_json AS metadataJson FROM videos v
      LEFT JOIN video_metadata vm ON vm.video_id = v.video_id`).get();
    const missing = applyShortsWallpaperMetadata(raw, raw.metadataJson);
    assert.equal(missing.sourceDiscoveryLabel, '');
    assert.equal(missing.sourceViewCount, null);
    assert.equal(missing.sourceLikeCount, null);
  } finally { db.close(); }
});

test('Panopticon processes queued new shorts in a worker and is idempotent', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panopticon-test-'));
  const databasePath = path.join(directory, 'test.sqlite');
  try {
    const db = new DatabaseSync(databasePath);
    ensureCoreDatabaseSchema(db);
    db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta,
      kind, section, topic, position, first_seen, last_seen) VALUES ('abcdefghijk', '', '', '', '', '', '', '', 'short', '', '', 0, '', '')`).run();
    db.prepare("INSERT INTO video_metadata (video_id, metadata_json, updated_at) VALUES ('abcdefghijk', ?, '')")
      .run(JSON.stringify({ view_count: 42, like_count: 3 }));
    db.close();
    const runWorker = () => new Promise((resolve, reject) => {
      const worker = fork(new URL('../lib/panopticon-backfill-worker.js', import.meta.url), [databasePath], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      let result = { count: 0 };
      const timer = setTimeout(() => { worker.kill(); }, 1000);
      worker.on('message', message => { result = message; worker.kill(); });
      worker.on('error', reject);
      worker.on('exit', code => { clearTimeout(timer); code ? reject(new Error(`Worker exited ${code}`)) : resolve(result); });
    });
    assert.equal((await runWorker()).count, 1);
    const check = new DatabaseSync(databasePath);
    try {
      assert.equal(processPanopticonBatch(check), 0);
      assert.equal(check.prepare('SELECT source_view_count FROM video_wallpaper_metadata').get().source_view_count, 42);
    } finally { check.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
