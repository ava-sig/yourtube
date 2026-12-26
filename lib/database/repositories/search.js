export const SEARCHABLE_VIDEO_TEXT = `lower(COALESCE(v.title, '') || ' ' || COALESCE(v.channel, '') || ' ' ||
  COALESCE(v.meta, '') || ' ' || COALESCE(v.topic, '') || ' ' || COALESCE(v.video_id, ''))`;

export function searchLibrary(database, { query, source, offlineSearch, limit, offset }) {
  // The legacy "youtube" source means all collected stubs. Provider and
  // download state are independent of whether a stub can be searched.
  const sourceFilter = source === 'local' ? ' AND d.video_id IS NOT NULL' : '';
  const matching = `instr(${SEARCHABLE_VIDEO_TEXT}, lower(?)) > 0${sourceFilter}`;
  const total = database.prepare(`SELECT COUNT(*) AS total FROM videos v
    LEFT JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready' WHERE ${matching}`).get(query).total;
  const localTotal = database.prepare(`SELECT COUNT(*) AS total FROM videos v
    LEFT JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
    WHERE instr(${SEARCHABLE_VIDEO_TEXT}, lower(?)) > 0 AND d.video_id IS NOT NULL`).get(query).total;
  const localVideos = database.prepare(`
    SELECT v.video_id AS id, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.duration,
      v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
      COALESCE(ems.provider, 'youtube') AS sourceProvider, COALESCE(ems.source_id, '') AS sourceId,
      COALESCE(NULLIF(ems.source_url, ''), v.url) AS sourceUrl
    FROM videos v JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
    LEFT JOIN external_media_sources ems ON ems.video_id = v.video_id
    WHERE instr(${SEARCHABLE_VIDEO_TEXT}, lower(?)) > 0
    ORDER BY CASE WHEN instr(lower(v.title), lower(?)) > 0 THEN 0 ELSE 1 END,
      v.last_seen DESC, v.position ASC, v.video_id LIMIT 4
  `).all(query, query);
  const videos = database.prepare(`
    SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.avatar, v.duration, v.meta, v.kind, v.section, v.topic,
      v.last_seen AS seenAt, v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge, d.acquired_at AS acquiredAt,
      COALESCE(ems.provider, 'youtube') AS sourceProvider, COALESCE(ems.source_id, '') AS sourceId,
      COALESCE(NULLIF(ems.source_url, ''), v.url) AS sourceUrl,
      CASE WHEN d.video_id IS NULL THEN 0 ELSE 1 END AS downloaded, COALESCE(w.view_count, 0) AS viewCount
    FROM videos v LEFT JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
    LEFT JOIN external_media_sources ems ON ems.video_id = v.video_id
    LEFT JOIN video_views w ON w.video_id = v.video_id
    WHERE ${matching}
    ORDER BY CASE WHEN d.video_id IS NULL THEN 1 ELSE 0 END,
      CASE WHEN instr(lower(v.title), lower(?)) > 0 THEN 0 ELSE 1 END,
      v.last_seen DESC, v.position ASC, v.video_id
    LIMIT ? OFFSET ?
  `).all(query, query, limit, offset);
  return { videos, total, localTotal, localVideos };
}
