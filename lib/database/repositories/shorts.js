export function listShorts(database) {
  return database.prepare(`
      WITH channel_avatars AS (
        SELECT lower(trim(channel_key, '/')) AS normalized_key, MIN(NULLIF(trim(avatar), '')) AS avatar
        FROM (
          SELECT channel_key, avatar FROM videos WHERE trim(channel_key) <> '' AND trim(avatar) <> ''
          UNION ALL
          SELECT channel_key, avatar FROM channels WHERE trim(channel_key) <> '' AND trim(avatar) <> ''
          UNION ALL
          SELECT channel_key, avatar FROM subscriptions WHERE trim(channel_key) <> '' AND trim(avatar) <> ''
        )
        GROUP BY lower(trim(channel_key, '/'))
      )
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.kind, v.channel_key AS channelKey, v.channel_url AS channelUrl,
        v.thumbnail, COALESCE(NULLIF(trim(v.avatar), ''), channel_avatars.avatar, '') AS avatar,
        COALESCE(ems.provider, 'youtube') AS sourceProvider, COALESCE(ems.source_id, '') AS sourceId,
        COALESCE(NULLIF(ems.source_url, ''), v.url) AS sourceUrl,
        v.duration, v.last_seen AS seenAt, d.acquired_at AS acquiredAt,
        (SELECT MAX(e.acquired_at) FROM media_acquisition_events e WHERE e.video_id = v.video_id) AS lastAcquiredAt,
        COALESCE(d.status, '') AS downloadStatus, COALESCE(q.status, '') AS retryStatus,
        COALESCE(NULLIF(q.last_error, ''), d.message, '') AS retryReason,
        COALESCE(w.view_count, 0) AS viewCount, COALESCE(pref.liked, 0) AS liked,
        COALESCE(pref.kept, 0) AS kept, kl.status AS keptLocalStatus,
        kl.size_bytes AS keptLocalSizeBytes, kl.copied_bytes AS keptLocalCopiedBytes,
        kl.message AS keptLocalMessage, kl.updated_at AS keptLocalUpdatedAt, kl.completed_at AS keptLocalCompletedAt
      FROM videos v
      LEFT JOIN downloads d ON d.video_id = v.video_id
      LEFT JOIN external_media_sources ems ON ems.video_id = v.video_id
      LEFT JOIN download_retry_queue q ON q.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_preferences pref ON pref.video_id = v.video_id
      LEFT JOIN kept_local_media kl ON kl.video_id = v.video_id
      LEFT JOIN blocked_channels blocked ON blocked.channel_key = lower(trim(v.channel))
      LEFT JOIN channel_avatars ON channel_avatars.normalized_key = lower(trim(v.channel_key, '/'))
      WHERE v.kind = 'short' AND COALESCE(pref.not_interested, 0) = 0 AND blocked.channel_key IS NULL
      ORDER BY v.last_seen DESC, v.position ASC, v.first_seen DESC, v.video_id
    `).all();
}
