import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { ensureTorrentMediaSchema } from '../lib/torrent-schema.js';
import { getHistoryInsights } from '../lib/database/repositories/history-insights.js';

test('history insights separate timed coverage, sources, weekly activity and available files', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    ensureTorrentMediaSchema(db);
    const insertVideo = db.prepare(`INSERT INTO videos
      (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
      VALUES (?, '', '', 'Channel', '', '', '', '', ?, '', '', 0, ?, ?)`);
    const date = '2026-12-22T12:00:00.000Z';
    insertVideo.run('one', 'short', date, date);
    insertVideo.run('two', 'video', date, date);
    insertVideo.run('three', 'video', date, date);
    db.prepare(`INSERT INTO external_media_sources(video_id, provider, source_id, source_url, created_at, updated_at)
      VALUES ('one', 'x', '123', '', '', '')`).run();
    db.prepare('INSERT INTO playback_sessions VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('session', 'one', 1, 60000, 60000, date, date);
    db.prepare(`INSERT INTO torrent_media_sources
      (video_id, info_hash, torrent_name, file_extension, file_size_bytes, piece_length, piece_count,
       payload_checksum, created_at, updated_at) VALUES ('three', 'hash', 'name', 'mp4', 1, 1, 1, '', '', '')`).run();
    db.prepare('INSERT INTO playback_sessions VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('torrent-session', 'three', 1, 1000, 1000, date, date);
    db.prepare('INSERT INTO video_views VALUES (?, ?, ?)').run('one', 2, date);
    db.prepare('INSERT INTO video_views VALUES (?, ?, ?)').run('two', 1, date);
    const result = getHistoryInsights(db, { now: Date.parse(date), availableFiles: [{ id: 'one' }] });
    assert.equal(result.weeks.length, 12);
    assert.deepEqual(result.weeks.at(-1), { week: '2026-12-21', playbackMs: 61000, acquisitions: 0, stubs: 3 });
    assert.equal(result.coverage.timedVideos, 1);
    assert.equal(result.coverage.untimedVideos, 1);
    assert.equal(result.coverage.views, 3);
    assert.equal(result.sources[0].provider, 'x');
    assert.equal(result.sources[0].playbackMs, 60000);
    assert.equal(result.sources.find(source => source.provider === 'torrent').playbackMs, 1000);
    assert.equal(result.health.available, 1);
    assert.equal(result.health.savedStubs, 3);
    assert.equal(result.channels[0].channel, 'Channel');
  } finally { db.close(); }
});

test('empty history produces twelve zero weeks and no fabricated playback', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    ensureTorrentMediaSchema(db);
    const result = getHistoryInsights(db, { now: Date.parse('2026-12-24T12:00:00Z') });
    assert.equal(result.coverage.untimedVideos, 0);
    assert.equal(result.weeks.reduce((sum, week) => sum + week.playbackMs, 0), 0);
    assert.equal(result.sources.length, 0);
  } finally { db.close(); }
});
