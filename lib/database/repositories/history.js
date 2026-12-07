export function listHistory(database) {
  return database.prepare(`
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.avatar, v.duration, v.meta, v.kind,
        v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
        w.view_count AS viewCount, w.updated_at AS lastViewedAt,
        CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS downloaded,
        d.acquired_at AS acquiredAt, d.expires_at AS expiresAt,
        COALESCE(p.current_time, 0) AS currentTime, COALESCE(p.duration, 0) AS progressDuration,
        COALESCE(p.completed, 0) AS completed
      FROM video_views w
      JOIN videos v ON v.video_id = w.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id
      LEFT JOIN video_progress p ON p.video_id = v.video_id
      WHERE w.view_count > 0
      ORDER BY w.updated_at DESC
      LIMIT 500
    `).all();
}
