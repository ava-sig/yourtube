import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { ensureTorrentMediaSchema } from '../lib/torrent-schema.js';
import { historyOverviewRows } from '../lib/database/repositories/history.js';

test('history overview releases read snapshots before yielding to concurrent writers', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'yourtube-history-'));
  const filename = path.join(directory, 'test.sqlite');
  const reader = new DatabaseSync(filename);
  let writer;
  try {
    ensureCoreDatabaseSchema(reader);
    ensureTorrentMediaSchema(reader);
    writer = new DatabaseSync(filename);
    const insert = reader.prepare("INSERT INTO video_comments(video_id, status, comments_json, updated_at) VALUES (?, 'ready', '[]', '')");
    for (const id of ['a', 'b', 'c']) insert.run(id);
    const rows = historyOverviewRows(reader, 'comments', 2);
    assert.equal((await rows.next()).value.videoId, 'a');
    writer.prepare("UPDATE video_comments SET comments_json = '[1]' WHERE video_id = 'b'").run();
    // A write on the reader's connection must not attempt to upgrade an old WAL snapshot.
    reader.prepare("UPDATE video_comments SET status = 'ready' WHERE video_id = 'a'").run();
    const remaining = [];
    for await (const row of rows) remaining.push(row.videoId);
    assert.deepEqual(remaining, ['b', 'c']);
    await assert.rejects(async () => { for await (const row of historyOverviewRows(reader, 'invalid')) void row; }, RangeError);
  } finally {
    writer?.close();
    reader.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
