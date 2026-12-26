import { ensureShortsWallpaperMetadata } from './shorts-wallpaper-metadata.js';

export function ensureCoreDatabaseSchema(database) {
  database.exec(`CREATE TABLE IF NOT EXISTS download_storage_locations (
    video_id TEXT PRIMARY KEY, directory TEXT NOT NULL, paused_for_space INTEGER NOT NULL DEFAULT 0
  );`);
  database.exec(`  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS videos (
    video_id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    channel TEXT NOT NULL,
    channel_key TEXT NOT NULL DEFAULT '',
    channel_url TEXT NOT NULL DEFAULT '',
    thumbnail TEXT NOT NULL,
    avatar TEXT NOT NULL,
    duration TEXT NOT NULL,
    meta TEXT NOT NULL,
    kind TEXT NOT NULL,
    section TEXT NOT NULL,
    topic TEXT NOT NULL,
    position INTEGER NOT NULL,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    published_at TEXT NOT NULL DEFAULT '',
    published_at_precision TEXT NOT NULL DEFAULT '',
    published_age TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS videos_feed_order ON videos (last_seen DESC, position ASC, first_seen DESC, video_id);
  CREATE TABLE IF NOT EXISTS subscriptions (
    channel_key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    avatar TEXT NOT NULL,
    position INTEGER NOT NULL,
    last_seen TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS channels (
    channel_key TEXT PRIMARY KEY,
    channel_url TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    avatar TEXT NOT NULL DEFAULT '',
    banner TEXT NOT NULL DEFAULT '',
    subscriber_count TEXT NOT NULL DEFAULT '',
    video_count TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS channel_items (
    channel_key TEXT NOT NULL,
    video_id TEXT NOT NULL,
    tab_key TEXT NOT NULL DEFAULT 'videos',
    position INTEGER NOT NULL,
    added_at TEXT NOT NULL,
    PRIMARY KEY (channel_key, video_id, tab_key)
  );
  CREATE INDEX IF NOT EXISTS channel_items_order ON channel_items (channel_key, tab_key, position);
  CREATE TABLE IF NOT EXISTS channel_captures (
    capture_id TEXT PRIMARY KEY,
    channel_key TEXT NOT NULL,
    tab_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'opening',
    phase TEXT NOT NULL DEFAULT 'opening',
    video_count INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS playlists (
    playlist_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'local',
    kind TEXT NOT NULL DEFAULT 'playlist',
    source_url TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT '',
    thumbnail TEXT NOT NULL DEFAULT '',
    rules_json TEXT NOT NULL DEFAULT '{}',
    declared_item_count INTEGER NOT NULL DEFAULT 0,
    is_complete INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS playlist_items (
    item_id INTEGER PRIMARY KEY AUTOINCREMENT,
    playlist_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    source_key TEXT NOT NULL,
    added_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS playback_queue (
    item_id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    added_at TEXT NOT NULL,
    source_playlist_id TEXT NOT NULL DEFAULT '',
    source_playlist_position INTEGER NOT NULL DEFAULT -1
  );
  CREATE TABLE IF NOT EXISTS video_preferences (
    video_id TEXT PRIMARY KEY,
    not_interested INTEGER NOT NULL DEFAULT 0,
    liked INTEGER NOT NULL DEFAULT 0,
    liked_at TEXT NOT NULL DEFAULT '',
    kept INTEGER NOT NULL DEFAULT 0,
    kept_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS kept_local_media (
    video_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'queued',
    local_path TEXT NOT NULL DEFAULT '',
    source_path TEXT NOT NULL DEFAULT '',
    checksum TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    copied_bytes INTEGER NOT NULL DEFAULT 0,
    managed_local_copy INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    next_attempt_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS kept_local_media_queue ON kept_local_media (status, next_attempt_at, updated_at);
  CREATE TABLE IF NOT EXISTS blocked_channels (
    channel_key TEXT PRIMARY KEY,
    channel_name TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS downloads (
    video_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    progress REAL NOT NULL DEFAULT 0,
    stage TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    acquired_at TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL DEFAULT '',
    previously_downloaded INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL DEFAULT '',
    expiry_paused_ms INTEGER,
    integrity_status TEXT NOT NULL DEFAULT 'unchecked',
    integrity_checked_at TEXT NOT NULL DEFAULT '',
    integrity_file_size INTEGER NOT NULL DEFAULT 0,
    integrity_file_mtime_ms REAL NOT NULL DEFAULT 0,
    integrity_file_identity TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS media_acquisition_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'youtube',
    kind TEXT NOT NULL DEFAULT 'video',
    file_size_bytes INTEGER NOT NULL DEFAULT 0,
    file_checksum TEXT NOT NULL DEFAULT '',
    file_mtime_ms REAL NOT NULL DEFAULT 0,
    file_identity TEXT NOT NULL UNIQUE,
    is_redownload INTEGER NOT NULL DEFAULT 0,
    acquired_at TEXT NOT NULL,
    method TEXT NOT NULL DEFAULT 'yt-dlp'
  );
  CREATE INDEX IF NOT EXISTS media_acquisition_events_video_time ON media_acquisition_events (video_id, acquired_at);
  CREATE INDEX IF NOT EXISTS media_acquisition_events_time ON media_acquisition_events (acquired_at);
  CREATE TABLE IF NOT EXISTS media_integrity_fingerprints (
    video_id TEXT PRIMARY KEY,
    first_checked_at TEXT NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    torrent_fingerprint TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS transcription_assets (
    video_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'pending_audio',
    audio_relative_path TEXT NOT NULL DEFAULT '',
    audio_format TEXT NOT NULL DEFAULT '',
    audio_sample_rate INTEGER NOT NULL DEFAULT 0,
    audio_channels INTEGER NOT NULL DEFAULT 0,
    audio_size INTEGER NOT NULL DEFAULT 0,
    audio_checksum TEXT NOT NULL DEFAULT '',
    source_checksum TEXT NOT NULL DEFAULT '',
    transcript_text TEXT NOT NULL DEFAULT '',
    transcript_segments_json TEXT NOT NULL DEFAULT '[]',
    transcription_model TEXT NOT NULL DEFAULT '',
    language TEXT NOT NULL DEFAULT '',
    transcribed_at TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS transcription_assets_status ON transcription_assets (status, updated_at);
  CREATE TABLE IF NOT EXISTS download_retry_queue (
    video_id TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    next_retry_at TEXT NOT NULL,
    last_error TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS download_dismissals (
    video_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    dismissed_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS playlist_download_queue (
    queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id TEXT NOT NULL UNIQUE,
    playlist_id TEXT NOT NULL,
    queued_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS video_comments (
    video_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    comments_json TEXT NOT NULL DEFAULT '[]',
    message TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS comment_backfill_queue (
    video_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS comment_backfill_queue_due ON comment_backfill_queue (status, next_attempt_at, created_at);
  CREATE TABLE IF NOT EXISTS download_metadata (
    video_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'pending',
    phase TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS browser_metadata_capture_queue (
    video_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    objective TEXT NOT NULL,
    capture_id TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (video_id, provider, objective)
  );
  CREATE INDEX IF NOT EXISTS browser_metadata_capture_due
    ON browser_metadata_capture_queue (status, next_attempt_at, created_at);
  CREATE TABLE IF NOT EXISTS video_metadata (
    video_id TEXT PRIMARY KEY,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    local_assets_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS external_media_sources (
    video_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_url TEXT NOT NULL,
    extractor_id TEXT NOT NULL DEFAULT '',
    issues_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (provider, source_id)
  );
  CREATE INDEX IF NOT EXISTS external_media_sources_provider_id ON external_media_sources (provider, source_id);
  CREATE TABLE IF NOT EXISTS torrent_media_sources (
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
  );
  CREATE TABLE IF NOT EXISTS cached_images (
    image_key TEXT PRIMARY KEY,
    source_url TEXT NOT NULL UNIQUE,
    content_type TEXT NOT NULL,
    cached_at TEXT NOT NULL,
    payload_checksum TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS media_storage_conflicts (
    conflict_id TEXT PRIMARY KEY,
    migration_id TEXT NOT NULL,
    category TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    video_id TEXT NOT NULL DEFAULT '',
    source_path TEXT NOT NULL,
    destination_path TEXT NOT NULL,
    source_label TEXT NOT NULL DEFAULT 'Source',
    destination_label TEXT NOT NULL DEFAULT 'Destination',
    source_sha256 TEXT NOT NULL DEFAULT '',
    destination_sha256 TEXT NOT NULL DEFAULT '',
    expected_sha256 TEXT NOT NULL DEFAULT '',
    source_size INTEGER NOT NULL DEFAULT 0,
    destination_size INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'unresolved',
    decision TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    resolved_at TEXT NOT NULL DEFAULT '',
    UNIQUE (category, relative_path, source_path, destination_path)
  );
  CREATE INDEX IF NOT EXISTS media_storage_conflicts_status_time ON media_storage_conflicts (status, updated_at DESC);
  CREATE TABLE IF NOT EXISTS media_storage_file_ledger (
    action_id INTEGER PRIMARY KEY AUTOINCREMENT,
    migration_id TEXT NOT NULL,
    category TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    video_id TEXT NOT NULL DEFAULT '',
    source_path TEXT NOT NULL,
    destination_path TEXT NOT NULL,
    source_sha256 TEXT NOT NULL DEFAULT '',
    destination_sha256 TEXT NOT NULL DEFAULT '',
    expected_sha256 TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL,
    occurred_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS media_storage_file_ledger_migration ON media_storage_file_ledger (migration_id, action_id);
  CREATE INDEX IF NOT EXISTS media_storage_file_ledger_video ON media_storage_file_ledger (video_id, action_id DESC);
  CREATE TABLE IF NOT EXISTS remote_image_failures (
    source_url TEXT PRIMARY KEY,
    status INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    failed_at TEXT NOT NULL,
    retry_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS video_source_availability (
    video_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'youtube',
    status TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    first_available_at TEXT NOT NULL DEFAULT '',
    last_available_at TEXT NOT NULL DEFAULT '',
    first_unavailable_at TEXT NOT NULL DEFAULT '',
    last_checked_at TEXT NOT NULL,
    confidence TEXT NOT NULL DEFAULT '',
    access_method TEXT NOT NULL DEFAULT 'public-server',
    next_check_at TEXT NOT NULL DEFAULT '',
    browser_status TEXT NOT NULL DEFAULT 'unknown',
    browser_reason TEXT NOT NULL DEFAULT '',
    browser_checked_at TEXT NOT NULL DEFAULT '',
    browser_attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS video_source_availability_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'youtube',
    status TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    observed_at TEXT NOT NULL,
    access_method TEXT NOT NULL DEFAULT 'public-server',
    confidence TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS video_source_availability_events_video ON video_source_availability_events (video_id, observed_at DESC);
  CREATE TABLE IF NOT EXISTS video_source_rechecks (
    video_id TEXT PRIMARY KEY,
    method TEXT NOT NULL DEFAULT 'public-server',
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    requested_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT ''
  );
  -- First successfully cached video thumbnail is the video's permanent local thumbnail.
  CREATE TABLE IF NOT EXISTS video_thumbnail_assets (
    video_id TEXT PRIMARY KEY,
    source_url TEXT NOT NULL,
    image_key TEXT NOT NULL,
    stored_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS app_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS video_views (
    video_id TEXT PRIMARY KEY,
    view_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS video_views_history_order
    ON video_views (updated_at DESC, video_id DESC) WHERE view_count > 0;
  CREATE TABLE IF NOT EXISTS video_progress (
    video_id TEXT PRIMARY KEY,
    current_time REAL NOT NULL DEFAULT 0,
    duration REAL NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS playback_sessions (
    session_id TEXT PRIMARY KEY,
    video_id TEXT NOT NULL,
    sequence INTEGER NOT NULL DEFAULT 0,
    playback_ms INTEGER NOT NULL DEFAULT 0,
    content_ms INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS playback_sessions_video ON playback_sessions (video_id, updated_at);
  CREATE TABLE IF NOT EXISTS video_duration_lookups (
    video_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    extension_attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS video_provisions (
    video_id TEXT NOT NULL,
    category TEXT NOT NULL,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    PRIMARY KEY (video_id, category)
  );
  CREATE TABLE IF NOT EXISTS video_provenance (
    video_id TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_key TEXT NOT NULL DEFAULT '',
    source_label TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    observations INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (video_id, source_type, source_key)
  );
  CREATE INDEX IF NOT EXISTS video_provenance_latest ON video_provenance (video_id, last_seen DESC);
  CREATE TABLE IF NOT EXISTS homepage_captures (
    capture_id TEXT PRIMARY KEY,
    captured_at TEXT NOT NULL,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS homepage_sections (
    capture_id TEXT NOT NULL,
    section_key TEXT NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    topic TEXT NOT NULL DEFAULT '',
    section_position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (capture_id, section_key)
  );
  CREATE TABLE IF NOT EXISTS homepage_placements (
    capture_id TEXT NOT NULL,
    section_key TEXT NOT NULL,
    video_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    mix_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (capture_id, section_key, video_id)
  );
  CREATE TABLE IF NOT EXISTS homepage_categories (
    category_key TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    sort_position INTEGER NOT NULL DEFAULT 0,
    discovered_at TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    last_captured_at TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS homepage_category_videos (
    category_key TEXT NOT NULL,
    video_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    PRIMARY KEY (category_key, video_id)
  );
  CREATE TABLE IF NOT EXISTS x_topic_character_rules (
    character TEXT PRIMARY KEY, blocked INTEGER NOT NULL, source TEXT NOT NULL, first_seen TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS x_trend_blacklist (
    topic_key TEXT PRIMARY KEY, blocked_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS x_trending_topics (
    topic_key TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    query TEXT NOT NULL,
    search_url TEXT NOT NULL,
    sort_position INTEGER NOT NULL DEFAULT 0,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS x_trending_topic_videos (
    topic_key TEXT NOT NULL,
    video_id TEXT NOT NULL,
    source_id TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    acquisition_path_json TEXT NOT NULL DEFAULT '[]',
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    PRIMARY KEY (topic_key, video_id)
  );
  CREATE TABLE IF NOT EXISTS x_trending_topic_observations (
    topic_key TEXT PRIMARY KEY,
    context_json TEXT NOT NULL DEFAULT '[]',
    observed_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS x_trending_topics_active_order ON x_trending_topics (active, sort_position, label COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS x_trending_topic_videos_order ON x_trending_topic_videos (topic_key, last_seen DESC, video_id);
  CREATE INDEX IF NOT EXISTS x_trending_topic_videos_by_video ON x_trending_topic_videos (video_id, last_seen DESC);
  CREATE INDEX IF NOT EXISTS homepage_captures_latest ON homepage_captures (last_seen DESC);
  CREATE INDEX IF NOT EXISTS homepage_placements_order ON homepage_placements (capture_id, section_key, position);
  CREATE INDEX IF NOT EXISTS homepage_category_videos_order ON homepage_category_videos (category_key, last_seen DESC, position);
  CREATE TABLE IF NOT EXISTS acquisition_exclusions (
    video_id TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    excluded_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS excluded_acquisition_metadata (
    video_id TEXT PRIMARY KEY,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    saved_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS system_action_ledger (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT 'system',
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL DEFAULT '',
    entity_id TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL DEFAULT '',
    reason_code TEXT NOT NULL DEFAULT '',
    source_component TEXT NOT NULL DEFAULT '',
    rule_id TEXT NOT NULL DEFAULT '',
    evidence TEXT NOT NULL DEFAULT '',
    details_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS system_action_ledger_entity_time ON system_action_ledger (entity_type, entity_id, occurred_at DESC);
  CREATE INDEX IF NOT EXISTS system_action_ledger_action_time ON system_action_ledger (action, occurred_at DESC);
  CREATE TRIGGER IF NOT EXISTS system_action_ledger_no_update
    BEFORE UPDATE ON system_action_ledger BEGIN SELECT RAISE(ABORT, 'system_action_ledger is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS system_action_ledger_no_delete
    BEFORE DELETE ON system_action_ledger BEGIN SELECT RAISE(ABORT, 'system_action_ledger is append-only'); END;
  CREATE TABLE IF NOT EXISTS system_action_ledger_receipts (
    client_event_uuid TEXT PRIMARY KEY,
    event_id INTEGER NOT NULL,
    received_at TEXT NOT NULL,
    FOREIGN KEY (event_id) REFERENCES system_action_ledger(event_id)
  );
  CREATE TABLE IF NOT EXISTS browser_capture_audit (
    capture_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    objective TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL DEFAULT 'running',
    metrics_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS browser_capture_audit_run ON browser_capture_audit (run_id, started_at);
  CREATE INDEX IF NOT EXISTS browser_capture_audit_running ON browser_capture_audit (capture_id) WHERE outcome='running';
  CREATE TABLE IF NOT EXISTS x_acquisition_observations (
    video_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    acquisition_id TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (video_id, run_id, acquisition_id)
  );
  CREATE TABLE IF NOT EXISTS browser_capture_origins (
    capture_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    acquisition_id TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS system_action_ledger_receipts_no_update
    BEFORE UPDATE ON system_action_ledger_receipts BEGIN SELECT RAISE(ABORT, 'system_action_ledger_receipts is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS system_action_ledger_receipts_no_delete
    BEFORE DELETE ON system_action_ledger_receipts BEGIN SELECT RAISE(ABORT, 'system_action_ledger_receipts is append-only'); END;
  CREATE TABLE IF NOT EXISTS extension_duration_baseline (
    extension_version TEXT NOT NULL,
    video_id TEXT NOT NULL,
    category TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    first_has_duration INTEGER NOT NULL,
    last_seen_at TEXT NOT NULL,
    last_has_duration INTEGER NOT NULL,
    last_duration TEXT NOT NULL DEFAULT '',
    observations INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (extension_version, video_id)
  );
  CREATE TABLE IF NOT EXISTS search_history (
    search_id TEXT PRIMARY KEY,
    query TEXT NOT NULL,
    normalized_query TEXT NOT NULL,
    searched_at TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'youtube'
  );
  CREATE TABLE IF NOT EXISTS search_history_results (
    search_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (search_id, video_id)
  );
  CREATE TABLE IF NOT EXISTS search_history_clicks (
    search_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    clicked_at TEXT NOT NULL,
    PRIMARY KEY (search_id, video_id)
  );
  CREATE TABLE IF NOT EXISTS search_sessions (
    search_id TEXT PRIMARY KEY,
    query TEXT NOT NULL,
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS search_results (
    search_id TEXT NOT NULL,
    video_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (search_id, video_id)
  );`);
  ensureShortsWallpaperMetadata(database);
}
