// Keep the small fields needed by the Shorts view separate from potentially
// large extractor documents. Triggers keep the projection current on writes.
const scalarFields = document => {
  const json = `CASE WHEN json_valid(${document}) THEN ${document} ELSE '{}' END`;
  return `COALESCE(json_extract(${json}, '$.view_count'), json_extract(${json}, '$.publicMetrics.view_count')),
    COALESCE(json_extract(${json}, '$.like_count'), json_extract(${json}, '$.publicMetrics.like_count')),
    json_extract(${json}, '$.series'),
    COALESCE(NULLIF(json_extract(${json}, '$.sourcePublishedAt'), ''), json_extract(${json}, '$.publishedAt'))`;
};

export function ensureShortsWallpaperMetadata(database) {
  database.exec('SAVEPOINT wallpaper_schema');
  try {
  database.exec(`
    CREATE TABLE IF NOT EXISTS video_wallpaper_metadata (
      video_id TEXT PRIMARY KEY, source_view_count, source_like_count, series TEXT, published_at TEXT
    );
    DROP TRIGGER IF EXISTS wallpaper_metadata_insert;
    DROP TRIGGER IF EXISTS wallpaper_metadata_update;
    CREATE TRIGGER wallpaper_metadata_insert AFTER INSERT ON video_metadata BEGIN
      DELETE FROM video_wallpaper_metadata WHERE video_id = NEW.video_id;
      INSERT INTO video_wallpaper_metadata (video_id, source_view_count, source_like_count, series, published_at)
        VALUES (NEW.video_id, ${scalarFields('NEW.metadata_json')});
    END;
    CREATE TRIGGER wallpaper_metadata_update AFTER UPDATE OF metadata_json ON video_metadata
      WHEN NEW.metadata_json <> OLD.metadata_json BEGIN
      DELETE FROM video_wallpaper_metadata WHERE video_id = NEW.video_id;
      INSERT INTO video_wallpaper_metadata (video_id, source_view_count, source_like_count, series, published_at)
        VALUES (NEW.video_id, ${scalarFields('NEW.metadata_json')});
    END;
    CREATE TRIGGER IF NOT EXISTS wallpaper_metadata_delete AFTER DELETE ON video_metadata BEGIN
      DELETE FROM video_wallpaper_metadata WHERE video_id = OLD.video_id;
    END;
  `);
    database.exec('RELEASE wallpaper_schema');
  } catch (error) {
    database.exec('ROLLBACK TO wallpaper_schema; RELEASE wallpaper_schema');
    throw error;
  }
}

export function backfillShortsWallpaperBatch(database, limit = 8) {
  return database.prepare(`INSERT OR IGNORE INTO video_wallpaper_metadata
    (video_id, source_view_count, source_like_count, series, published_at)
    SELECT m.video_id, ${scalarFields('m.metadata_json')}
    FROM video_metadata m JOIN videos v ON v.video_id = m.video_id
    WHERE v.kind = 'short' AND NOT EXISTS (
      SELECT 1 FROM video_wallpaper_metadata p WHERE p.video_id = m.video_id
    ) LIMIT ?`).run(Math.max(1, Math.min(32, limit))).changes;
}
