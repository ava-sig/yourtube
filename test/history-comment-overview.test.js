import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { ensureTorrentMediaSchema } from '../lib/torrent-schema.js';
import { getHistoryCommentOverview } from '../lib/database/repositories/history.js';

test('history counts current comments across sources, excluding X roots and shadow copies', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    ensureTorrentMediaSchema(db);
    const video = db.prepare(`INSERT INTO video_comments(video_id, status, comments_json, updated_at)
      VALUES (?, 'ready', ?, '')`);
    video.run('youtube0001', JSON.stringify([{ text: 'Hello world' }]));
    video.run('xpost000001', JSON.stringify([{ text: 'Old copy' }]));
    db.prepare(`INSERT INTO media_comment_feeds(video_id, provider, provider_item_id, comments_json, updated_at)
      VALUES (?, 'x', '123', ?, '')`).run('xpost000001', JSON.stringify([
        { id: '123', text: 'Original post' }, { id: '124', text: 'A reply' }, { id: '125', text: '  ' }
      ]));
    db.prepare(`INSERT INTO torrent_collection_comment_feeds(info_hash, provider, comments_json, updated_at)
      VALUES ('hash', 'filelist', ?, '')`).run(JSON.stringify([{ text: 'One more' }]));
    const result = await getHistoryCommentOverview(db, { random: () => 0 });
    assert.equal(result.count, 3);
    assert.equal(result.words, 6);
    assert.equal(result.samples.length, 2);
    assert.equal(result.readingMinutes, 6 / 238);
  } finally { db.close(); }
});

test('history retains twelve comment samples when the library has enough', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    ensureTorrentMediaSchema(db);
    db.prepare(`INSERT INTO video_comments(video_id, status, comments_json, updated_at)
      VALUES ('youtube0001', 'ready', ?, '')`).run(JSON.stringify(
        Array.from({ length: 25 }, (_, i) => ({ text: 'Comment ' + i }))
      ));
    const result = await getHistoryCommentOverview(db, { random: () => .5 });
    assert.equal(result.count, 25);
    assert.equal(result.samples.length, 12);
    assert.equal(result.sampleLimit, 12);
  } finally { db.close(); }
});
