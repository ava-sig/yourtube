// Panopticon starts tracking Shorts inserted after this schema is installed.
// The queue retains their IDs so later metadata enrichment can refresh the cache.
export function ensureShortsWallpaperMetadata(database) {
  // Replace earlier trigger versions and migrate the cache as one operation.
  database.exec('SAVEPOINT panopticon_schema');
  try {
    migrateShortsWallpaperMetadata(database);
    database.exec('RELEASE panopticon_schema');
  } catch (error) {
    database.exec('ROLLBACK TO panopticon_schema; RELEASE panopticon_schema');
    throw error;
  }
}

function migrateShortsWallpaperMetadata(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS video_wallpaper_metadata (
      video_id TEXT PRIMARY KEY, source_view_count, source_like_count, series TEXT, published_at TEXT,
      source_comment_count
    );
    CREATE TABLE IF NOT EXISTS panopticon_queue (
      video_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS panopticon_pending ON panopticon_queue(dirty, video_id);
    DROP TRIGGER IF EXISTS wallpaper_metadata_insert;
    DROP TRIGGER IF EXISTS wallpaper_metadata_update;
    DROP TRIGGER IF EXISTS wallpaper_metadata_delete;
    DROP TRIGGER IF EXISTS panopticon_new_short;
    DROP TRIGGER IF EXISTS panopticon_metadata_insert;
    DROP TRIGGER IF EXISTS panopticon_metadata_update;
    DROP TRIGGER IF EXISTS panopticon_metadata_delete;
    DROP TRIGGER IF EXISTS panopticon_short_delete;
    CREATE TRIGGER IF NOT EXISTS panopticon_new_short AFTER INSERT ON videos
      WHEN NEW.kind = 'short' BEGIN
      INSERT INTO panopticon_queue(video_id) VALUES (NEW.video_id)
        ON CONFLICT(video_id) DO NOTHING;
    END;
    CREATE TRIGGER IF NOT EXISTS panopticon_metadata_insert AFTER INSERT ON video_metadata BEGIN
      UPDATE panopticon_queue SET dirty = 1, revision = revision + 1 WHERE video_id = NEW.video_id;
    END;
    CREATE TRIGGER IF NOT EXISTS panopticon_metadata_update AFTER UPDATE OF metadata_json ON video_metadata
      WHEN NEW.metadata_json IS NOT OLD.metadata_json BEGIN
      UPDATE panopticon_queue SET dirty = 1, revision = revision + 1 WHERE video_id = NEW.video_id;
      DELETE FROM video_wallpaper_metadata WHERE video_id = NEW.video_id
        AND EXISTS (SELECT 1 FROM panopticon_queue WHERE video_id = NEW.video_id);
    END;
    CREATE TRIGGER IF NOT EXISTS panopticon_metadata_delete AFTER DELETE ON video_metadata BEGIN
      DELETE FROM video_wallpaper_metadata WHERE video_id = OLD.video_id;
      UPDATE panopticon_queue SET dirty = 1, revision = revision + 1 WHERE video_id = OLD.video_id;
    END;
    CREATE TRIGGER IF NOT EXISTS panopticon_short_delete AFTER DELETE ON videos BEGIN
      DELETE FROM panopticon_queue WHERE video_id = OLD.video_id;
      DELETE FROM video_wallpaper_metadata WHERE video_id = OLD.video_id;
    END;
  `);
  if (!database.prepare('PRAGMA table_info(video_wallpaper_metadata)').all().some(column => column.name === 'source_comment_count')) {
    database.exec('ALTER TABLE video_wallpaper_metadata ADD COLUMN source_comment_count');
  }
}

// A live X capture can supply these small fields directly. This does not
// enqueue or scan older Shorts for background backfill.
export function cacheObservedXPost(database, id, metrics, publishedAt) {
  if (!database.prepare("SELECT 1 FROM videos WHERE video_id = ? AND kind = 'short'").get(id)) return;
  if (database.prepare('SELECT 1 FROM panopticon_queue WHERE video_id = ?').get(id)) return;
  if (!publishedAt && !Object.keys(metrics).length) return;
  database.prepare(`INSERT INTO video_wallpaper_metadata
    (video_id, source_view_count, source_like_count, source_comment_count, published_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET
      source_view_count = COALESCE(excluded.source_view_count, source_view_count),
      source_like_count = COALESCE(excluded.source_like_count, source_like_count),
      source_comment_count = COALESCE(excluded.source_comment_count, source_comment_count),
      published_at = COALESCE(NULLIF(excluded.published_at, ''), published_at)`)
    .run(id, metrics.view_count ?? null, metrics.like_count ?? null, metrics.comment_count ?? null, publishedAt || '');
}

export function panopticonFields(raw) {
  let metadata;
  try { metadata = JSON.parse(raw) || {}; } catch { metadata = {}; }
  const count = value => value !== null && value !== undefined && value !== '' &&
    Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
  let publishedAt = String(metadata.sourcePublishedAt || metadata.publishedAt || '').trim();
  const uploadDate = metadata.upload_date || metadata.extractor?.upload_date || '';
  if (!publishedAt && /^\d{8}$/.test(String(uploadDate))) {
    const date = String(uploadDate);
    publishedAt = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(publishedAt) || !Number.isFinite(Date.parse(publishedAt))) publishedAt = '';
  return {
    views: count(metadata.view_count ?? metadata.publicMetrics?.view_count ?? metadata.extractor?.view_count),
    likes: count(metadata.like_count ?? metadata.publicMetrics?.like_count ?? metadata.extractor?.like_count),
    comments: count(metadata.comment_count ?? metadata.publicMetrics?.comment_count ?? metadata.extractor?.comment_count),
    series: String(metadata.series || '').trim(),
    publishedAt
  };
}

export function processPanopticonBatch(database, limit = 2) {
  const rows = database.prepare(`SELECT q.video_id AS id, q.revision, m.metadata_json AS metadata
    FROM panopticon_queue q LEFT JOIN video_metadata m ON m.video_id = q.video_id
    JOIN videos v ON v.video_id = q.video_id AND v.kind = 'short'
    WHERE q.dirty = 1 ORDER BY q.video_id LIMIT ?`).all(Math.max(1, Math.min(4, limit)));
  let completed = 0;
  for (const row of rows) {
    const fields = panopticonFields(row.metadata);
    database.exec('BEGIN IMMEDIATE');
    try {
      const current = database.prepare('SELECT 1 FROM panopticon_queue WHERE video_id = ? AND revision = ? AND dirty = 1').get(row.id, row.revision);
      if (current) {
        database.prepare(`INSERT INTO video_wallpaper_metadata
          (video_id, source_view_count, source_like_count, series, published_at, source_comment_count)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(video_id) DO UPDATE SET
            source_view_count = excluded.source_view_count,
            source_like_count = excluded.source_like_count,
            series = excluded.series, published_at = excluded.published_at,
            source_comment_count = excluded.source_comment_count`)
          .run(row.id, fields.views, fields.likes, fields.series, fields.publishedAt, fields.comments);
        database.prepare('UPDATE panopticon_queue SET dirty = 0 WHERE video_id = ?').run(row.id);
        completed++;
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }
  return completed;
}
