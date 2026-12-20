export function listHomeFeedVideos(database, discoveryPaused, { limit = 0, offset = 0 } = {}) {
  const pageLimit = Number.isInteger(limit) && limit > 0 ? Math.min(120, limit) : 0;
  const pageOffset = Number.isInteger(offset) && offset > 0 ? Math.min(100_000, offset) : 0;
  const pagination = pageLimit ? ' LIMIT ? OFFSET ?' : '';
  return database.prepare(`
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.avatar, v.duration, v.meta, v.kind, v.section, v.topic, v.position, v.last_seen AS seenAt, v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge, d.acquired_at AS acquiredAt,
        COALESCE(ems.provider, 'youtube') AS sourceProvider, ems.source_id AS sourceId,
        (SELECT vp.category FROM video_provisions vp WHERE vp.video_id = v.video_id ORDER BY vp.last_seen DESC, vp.category LIMIT 1) AS sourceProvisionCategory,
        (SELECT vp.last_seen FROM video_provisions vp WHERE vp.video_id = v.video_id ORDER BY vp.last_seen DESC, vp.category LIMIT 1) AS sourceProvisionSeenAt,
        (SELECT vp.source_type FROM video_provenance vp WHERE vp.video_id = v.video_id ORDER BY vp.last_seen DESC, length(vp.source_key) DESC, vp.source_type LIMIT 1) AS sourceType,
        (SELECT vp.source_key FROM video_provenance vp WHERE vp.video_id = v.video_id ORDER BY vp.last_seen DESC, length(vp.source_key) DESC, vp.source_type LIMIT 1) AS sourceKey,
        (SELECT vp.source_label FROM video_provenance vp WHERE vp.video_id = v.video_id ORDER BY vp.last_seen DESC, length(vp.source_key) DESC, vp.source_type LIMIT 1) AS sourceDetailLabel,
        (SELECT vp.source_url FROM video_provenance vp WHERE vp.video_id = v.video_id ORDER BY vp.last_seen DESC, length(vp.source_key) DESC, vp.source_type LIMIT 1) AS sourceUrl,
        (SELECT vp.last_seen FROM video_provenance vp WHERE vp.video_id = v.video_id ORDER BY vp.last_seen DESC, length(vp.source_key) DESC, vp.source_type LIMIT 1) AS sourceDetailSeenAt,
        (SELECT ci.channel_key FROM channel_items ci WHERE ci.video_id = v.video_id ORDER BY ci.added_at DESC, ci.channel_key LIMIT 1) AS sourceChannelKey,
        (SELECT ci.tab_key FROM channel_items ci WHERE ci.video_id = v.video_id ORDER BY ci.added_at DESC, ci.channel_key LIMIT 1) AS sourceTab,
        (SELECT ci.added_at FROM channel_items ci WHERE ci.video_id = v.video_id ORDER BY ci.added_at DESC, ci.channel_key LIMIT 1) AS sourceSeenAt,
        CASE WHEN d.video_id IS NULL THEN 0 ELSE 1 END AS downloaded, COALESCE(w.view_count, 0) AS viewCount,
        COALESCE(pref.not_interested, 0) AS notInterested, COALESCE(pref.liked, 0) AS liked,
        CASE WHEN blocked.channel_key IS NULL THEN 0 ELSE 1 END AS channelBlocked
      FROM videos v LEFT JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
      LEFT JOIN external_media_sources ems ON ems.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_preferences pref ON pref.video_id = v.video_id
      LEFT JOIN blocked_channels blocked ON blocked.channel_key = lower(trim(v.channel))
      WHERE (? = 0 OR d.video_id IS NOT NULL) AND (v.section <> 'channel' OR d.video_id IS NOT NULL)
      ORDER BY v.last_seen DESC, v.position ASC, v.first_seen DESC, v.video_id${pagination}
    `).all(...(pageLimit
      ? [discoveryPaused ? 1 : 0, pageLimit + 1, pageOffset]
      : [discoveryPaused ? 1 : 0]));
}
