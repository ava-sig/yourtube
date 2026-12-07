const createTorrentMediaSources = tableName => `CREATE TABLE ${tableName} (
  video_id TEXT PRIMARY KEY,
  info_hash TEXT NOT NULL,
  torrent_path TEXT NOT NULL DEFAULT '',
  torrent_name TEXT NOT NULL,
  file_extension TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL,
  piece_length INTEGER NOT NULL,
  piece_count INTEGER NOT NULL,
  payload_checksum TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (info_hash, torrent_path)
)`;

export function ensureTorrentMediaSchema(database) {
  const downloadColumns = database.prepare('PRAGMA table_info(downloads)').all().map(column => column.name);
  if (downloadColumns.length && !downloadColumns.includes('integrity_file_identity')) {
    try {
      database.exec("ALTER TABLE downloads ADD COLUMN integrity_file_identity TEXT NOT NULL DEFAULT ''");
    } catch (error) {
      if (!String(error.message).includes('duplicate column name')) throw error;
    }
  }
  const columns = database.prepare('PRAGMA table_info(torrent_media_sources)').all().map(column => column.name);
  if (!columns.length) {
    database.exec(createTorrentMediaSources('torrent_media_sources'));
  } else {
    const indexes = database.prepare('PRAGMA index_list(torrent_media_sources)').all().filter(index => index.unique);
    let uniqueInfoHash = false;
    for (const index of indexes) {
      const name = String(index.name || '').replaceAll('"', '""');
      const indexedColumns = database.prepare(`PRAGMA index_info("${name}")`).all().map(column => column.name);
      if (indexedColumns.length === 1 && indexedColumns[0] === 'info_hash') uniqueInfoHash = true;
    }
    if (!columns.includes('torrent_path') || uniqueInfoHash) {
      const torrentPath = columns.includes('torrent_path') ? 'torrent_path' : "''";
      database.exec('BEGIN IMMEDIATE');
      try {
        database.exec('DROP TABLE IF EXISTS torrent_media_sources_migrating');
        database.exec(createTorrentMediaSources('torrent_media_sources_migrating'));
        database.exec(`INSERT INTO torrent_media_sources_migrating
          (video_id, info_hash, torrent_path, torrent_name, file_extension, file_size_bytes,
            piece_length, piece_count, payload_checksum, created_at, updated_at)
          SELECT video_id, info_hash, ${torrentPath}, torrent_name, file_extension, file_size_bytes,
            piece_length, piece_count, payload_checksum, created_at, updated_at
          FROM torrent_media_sources`);
        database.exec('DROP TABLE torrent_media_sources');
        database.exec('ALTER TABLE torrent_media_sources_migrating RENAME TO torrent_media_sources');
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    }
  }
  database.exec('CREATE INDEX IF NOT EXISTS torrent_media_sources_info_hash ON torrent_media_sources (info_hash, torrent_path)');
  database.exec(`
    CREATE TABLE IF NOT EXISTS torrent_tvmaze_metadata (
      video_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'queued',
      identity_json TEXT NOT NULL DEFAULT '{}',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      message TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS torrent_metadata_queue (
      video_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS torrent_metadata_queue_due
      ON torrent_metadata_queue (status, next_attempt_at, created_at);
    CREATE TABLE IF NOT EXISTS torrent_collection_metadata (
      info_hash TEXT PRIMARY KEY,
      provider_item_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      source_url TEXT NOT NULL DEFAULT '',
      parser_version TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL DEFAULT '',
      last_scraped_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS torrent_collection_metadata_due
      ON torrent_collection_metadata (status, next_attempt_at, created_at);
    CREATE TABLE IF NOT EXISTS torrent_collection_metadata_snapshots (
      snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
      info_hash TEXT NOT NULL,
      version INTEGER NOT NULL,
      provider_item_id TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL DEFAULT '',
      parser_version TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      UNIQUE (info_hash, version)
    );
    CREATE INDEX IF NOT EXISTS torrent_collection_metadata_history
      ON torrent_collection_metadata_snapshots (info_hash, version DESC);
    CREATE TABLE IF NOT EXISTS torrent_collection_comment_feeds (
      info_hash TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_item_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      source_url TEXT NOT NULL DEFAULT '',
      parser_version TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT NOT NULL DEFAULT '',
      comments_json TEXT NOT NULL DEFAULT '[]',
      message TEXT NOT NULL DEFAULT '',
      truncated INTEGER NOT NULL DEFAULT 0,
      last_scraped_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (info_hash, provider)
    );
    CREATE TABLE IF NOT EXISTS torrent_collection_comment_snapshots (
      snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
      info_hash TEXT NOT NULL,
      provider TEXT NOT NULL,
      version INTEGER NOT NULL,
      provider_item_id TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL DEFAULT '',
      parser_version TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL,
      comments_json TEXT NOT NULL,
      comment_count INTEGER NOT NULL DEFAULT 0,
      captured_at TEXT NOT NULL,
      UNIQUE (info_hash, provider, version)
    );
    CREATE INDEX IF NOT EXISTS torrent_collection_comment_history
      ON torrent_collection_comment_snapshots (info_hash, provider, version DESC);
    CREATE TABLE IF NOT EXISTS media_comment_feeds (
      video_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_item_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      source_url TEXT NOT NULL DEFAULT '',
      parser_version TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT NOT NULL DEFAULT '',
      comments_json TEXT NOT NULL DEFAULT '[]',
      message TEXT NOT NULL DEFAULT '',
      last_scraped_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (video_id, provider)
    );
    CREATE TABLE IF NOT EXISTS media_comment_snapshots (
      snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
      video_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      version INTEGER NOT NULL,
      provider_item_id TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL DEFAULT '',
      parser_version TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL,
      comments_json TEXT NOT NULL,
      comment_count INTEGER NOT NULL DEFAULT 0,
      captured_at TEXT NOT NULL,
      UNIQUE (video_id, provider, version)
    );
    CREATE INDEX IF NOT EXISTS media_comment_snapshots_history
      ON media_comment_snapshots (video_id, provider, version DESC);
  `);
}
