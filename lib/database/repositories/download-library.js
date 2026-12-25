export function listDownloadLibraryRows(database) {
  return database.prepare(`
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.avatar, v.duration, v.meta, v.kind, v.section, v.topic,
        COALESCE(NULLIF(v.published_at, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt'), '') AS publishedAt,
        COALESCE(NULLIF(v.published_at_precision, ''), CASE WHEN COALESCE(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt'), '') <> '' THEN
          CASE WHEN instr(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt'), 'T') > 0 THEN 'exact' ELSE 'date' END ELSE '' END, '') AS publishedAtPrecision,
        COALESCE(NULLIF(v.published_age, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAge'), '') AS publishedAge,
        COALESCE(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourceCapturedAt'), '') AS sourceCapturedAt,
        COALESCE(NULLIF(d.acquired_at, ''), (SELECT MIN(mae.acquired_at) FROM media_acquisition_events mae WHERE mae.video_id = v.video_id), '') AS acquiredAt,
        (SELECT MAX(mae.acquired_at) FROM media_acquisition_events mae WHERE mae.video_id = v.video_id) AS lastAcquiredAt,
        CASE WHEN d.status = 'ready' AND COALESCE(pref.kept, 0) = 0 THEN d.expires_at ELSE '' END AS expiresAt,
        CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS downloaded,
        CASE WHEN d.previously_downloaded = 1 OR d.status IN ('ready', 'deleted', 'expired') THEN 1 ELSE 0 END AS previouslyDownloaded,
        d.status AS downloadStatus, COALESCE(w.view_count, 0) AS viewCount,
        COALESCE(pref.liked, 0) AS liked, COALESCE(pref.kept, 0) AS kept,
        COALESCE(CAST(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.like_count') AS INTEGER), CAST(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.publicMetrics.like_count') AS INTEGER), 0) AS likeCount,
        COALESCE(p.current_time, 0) AS currentTime, COALESCE(p.completed, 0) AS completed, d.integrity_status AS integrityStatus, d.integrity_checksum AS integrityChecksum,
        COALESCE((SELECT p.video_seconds FROM media_partial_representations p
          WHERE p.video_id = d.video_id AND p.sha256 = d.integrity_checksum AND p.verified = 1), 0) AS partialVideoSeconds,
        CASE WHEN d.status = 'ready' THEN d.integrity_file_size ELSE 0 END AS fileSizeBytes,
        ta.status AS transcriptionStatus, ta.audio_relative_path AS transcriptionAudioPath,
        ta.audio_format AS transcriptionAudioFormat, ta.audio_sample_rate AS transcriptionAudioSampleRate,
        ta.audio_channels AS transcriptionAudioChannels, ta.audio_size AS transcriptionAudioSize,
        ta.audio_checksum AS transcriptionAudioChecksum, ta.source_checksum AS transcriptionSourceChecksum,
        ta.error AS transcriptionAudioError, m.status AS metadataStatus, m.phase AS metadataPhase, m.message AS metadataMessage
      FROM videos v LEFT JOIN downloads d ON d.video_id = v.video_id LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_preferences pref ON pref.video_id = v.video_id
      LEFT JOIN video_metadata vm ON vm.video_id = v.video_id
      LEFT JOIN download_metadata m ON m.video_id = d.video_id
      LEFT JOIN transcription_assets ta ON ta.video_id = d.video_id
      LEFT JOIN video_progress p ON p.video_id = v.video_id
      WHERE d.previously_downloaded = 1 OR d.status IN ('ready', 'deleted', 'expired')
        OR EXISTS (SELECT 1 FROM media_acquisition_events mae WHERE mae.video_id = v.video_id)
      ORDER BY CASE WHEN d.status = 'ready' THEN 0 ELSE 1 END,
        COALESCE(NULLIF(d.acquired_at, ''), (SELECT MIN(mae.acquired_at) FROM media_acquisition_events mae WHERE mae.video_id = v.video_id), '') DESC,
        v.video_id
    `).all();
}
// Recent activity follows the latest verified acquisition, while acquiredAt
// remains the first verified time for the lifetime of the media record.
export function listRecentAcquisitions(database, cutoff, kind = '', { limit = 12, offset = 0 } = {}) {
  const kindClause = kind === 'shorts' ? "AND v.kind = 'short'" : kind === 'videos' ? "AND COALESCE(v.kind, '') <> 'short'" : '';
  return database.prepare(`SELECT v.video_id AS id, v.title, v.channel, v.thumbnail, v.avatar, v.duration, v.kind,
      d.acquired_at AS acquiredAt, COALESCE((SELECT MAX(e.acquired_at) FROM media_acquisition_events e
        WHERE e.video_id = v.video_id), d.acquired_at) AS lastAcquiredAt, COALESCE(w.view_count, 0) AS viewCount
    FROM downloads d JOIN videos v ON v.video_id = d.video_id
    LEFT JOIN video_views w ON w.video_id = v.video_id
    WHERE d.status = 'ready' AND COALESCE((SELECT MAX(e.acquired_at) FROM media_acquisition_events e
      WHERE e.video_id = v.video_id), d.acquired_at) >= ? ${kindClause}
    ORDER BY lastAcquiredAt DESC, v.video_id LIMIT ? OFFSET ?`).all(cutoff, limit, offset);
}

// Availability can change when a drive is unplugged. Continue past missing
// copies so they do not consume the visible recent-download slots.
export function listAvailableRecentAcquisitions(database, cutoff, kind, isAvailable) {
  const result = [];
  const batchSize = 48;
  for (let offset = 0; result.length < 12; offset += batchSize) {
    const rows = listRecentAcquisitions(database, cutoff, kind, { limit: batchSize, offset });
    for (const row of rows) {
      if (isAvailable(row)) result.push(row);
      if (result.length === 12) break;
    }
    if (rows.length < batchSize) break;
  }
  return result;
}
