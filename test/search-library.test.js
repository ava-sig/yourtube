import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { searchLibrary } from '../lib/database/repositories/search.js';

test('all-stub search includes every provider and download state across pages', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    const video = db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
      VALUES (?, '', ?, 'Creator', '', '', '0:30', '', 'short', '', '', 0, '', '')`);
    const external = db.prepare(`INSERT INTO external_media_sources (video_id, provider, source_id, source_url, created_at, updated_at)
      VALUES (?, ?, ?, ?, '', '')`);
    for (const [id, provider] of [['youtube0001', 'youtube'], ['x0000000001', 'x'], ['yahoo000001', 'yahoo'], ['other000001', 'torrent']]) {
      video.run(id, 'Shared topic ' + provider);
      if (provider !== 'youtube') external.run(id, provider, id, 'https://example.com/' + id);
    }
    db.prepare("INSERT INTO downloads (video_id, status, updated_at) VALUES (?, 'ready', '')").run('x0000000001');
    const page = offset => searchLibrary(db, { query: 'shared topic', source: 'all', offlineSearch: true, limit: 2, offset });
    const first = page(0), second = page(2);
    assert.equal(first.total, 4);
    assert.equal(first.localTotal, 1);
    assert.deepEqual(new Set([...first.videos, ...second.videos].map(v => v.sourceProvider)), new Set(['youtube', 'x', 'yahoo', 'torrent']));
    assert.equal(first.videos[0].sourceProvider, 'x');
    assert.equal(first.localVideos[0].sourceProvider, 'x');
    const local = searchLibrary(db, { query: 'shared topic', source: 'local', offlineSearch: false, limit: 10, offset: 0 });
    assert.equal(local.total, 1);
    assert.equal(local.videos[0].id, 'x0000000001');
    assert.equal(searchLibrary(db, { query: 'yahoo000001', source: 'all', limit: 10, offset: 0 }).total, 1);
  } finally { db.close(); }
});
