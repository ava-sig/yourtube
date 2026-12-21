import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { listHomeFeedVideos, listHomeFeedVideosWithAvailability } from '../lib/database/repositories/home-feed.js';

test('external source pages include eligible stubs beyond the general feed', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    const video = db.prepare(`INSERT INTO videos
      (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
      VALUES (?, '', '', '', '', '', '', '', 'short', 'search', '', 0, ?, ?)`);
    const source = db.prepare(`INSERT INTO external_media_sources
      (video_id, provider, source_id, source_url, created_at, updated_at) VALUES (?, ?, ?, '', '', '')`);
    for (let i = 0; i < 30; i++) video.run(`yt${i}`, '2026-12-20', '2026-12-20');
    for (let i = 0; i < 3; i++) {
      video.run(`x${i}`, '2026-12-19', '2026-12-19');
      source.run(`x${i}`, 'x', String(i));
    }
    db.prepare('INSERT INTO video_preferences (video_id, not_interested, updated_at) VALUES (?, 1, ?)').run('x2', '2026-12-20');
    assert.ok(listHomeFeedVideos(db, false, { limit: 24 }).every(item => item.sourceProvider === 'youtube'));
    assert.deepEqual(listHomeFeedVideos(db, false, { provider: 'x', limit: 1 }).map(item => item.id), ['x0', 'x1']);
    assert.deepEqual(listHomeFeedVideos(db, false, { provider: 'x', limit: 1, offset: 1 }).map(item => item.id), ['x1']);
  } finally { db.close(); }
});

test('source availability is resolved in batches across full pages', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    const video = db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta,
      kind, section, topic, position, first_seen, last_seen) VALUES (?, '', '', '', '', '', '', '', 'video', 'search', '', 0, '1', '1')`);
    const source = db.prepare(`INSERT INTO external_media_sources (video_id, provider, source_id, source_url, created_at, updated_at)
      VALUES (?, 'x', ?, '', '', '')`);
    const download = db.prepare(`INSERT INTO downloads (video_id, status, updated_at) VALUES (?, 'ready', '1')`);
    for (let i = 0; i < 245; i++) {
      const id = String(i).padStart(3, '0'); video.run(id); source.run(id, id); download.run(id);
    }
    const batches = [];
    const rows = await listHomeFeedVideosWithAvailability(db, false, { provider: 'x', limit: 3 }, async batch => {
      batches.push(batch.length);
      return new Map(batch.filter(row => Number(row.id) < 240).map(row => [row.id, '/media']));
    });
    assert.deepEqual(batches, [120, 120, 5]);
    assert.deepEqual(rows.map(row => row.id), ['240', '241', '242', '243']);
  } finally { db.close(); }
});

test('provider pages restore unplugged copies as stubs before pagination', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    const video = db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta,
      kind, section, topic, position, first_seen, last_seen) VALUES (?, '', '', '', '', '', '', '', 'video', 'search', '', 0, '1', '1')`);
    const source = db.prepare(`INSERT INTO external_media_sources (video_id, provider, source_id, source_url, created_at, updated_at)
      VALUES (?, ?, ?, '', '', '')`);
    const download = db.prepare(`INSERT INTO downloads (video_id, status, updated_at) VALUES (?, 'ready', '1')`);
    for (const [id, provider] of [['a', 'x'], ['b', 'x'], ['c', 'x'], ['d', 'yahoo']]) {
      video.run(id); source.run(id, provider, id); download.run(id);
    }
    const options = { provider: 'x', limit: 1 };
    const getPaths = async rows => new Map(rows.filter(row => row.id === 'a').map(row => [row.id, '/drive/a']));
    const list = (paused, options) => listHomeFeedVideosWithAvailability(db, paused, options, getPaths);
    const first = await list(false, options);
    assert.deepEqual(first.map(row => [row.id, row.downloaded]), [['b', 0], ['c', 0]]);
    assert.deepEqual((await list(false, { ...options, offset: 1 })).map(row => row.id), ['c']);
    assert.deepEqual((await list(false, { ...options, provider: 'yahoo' })).map(row => row.id), ['d']);
    assert.deepEqual((await list(true, options)).map(row => row.id), ['b', 'c']);
  } finally { db.close(); }
});
