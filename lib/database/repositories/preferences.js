import { channelAvatarSelect } from "./channel-selects.js";

export function listLikedVideos(database) {
  return database.prepare(`
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl,
        v.thumbnail, ${channelAvatarSelect('v')} AS avatar, v.duration, v.meta, v.kind, v.section, v.topic,
        v.last_seen AS seenAt, v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision,
        v.published_age AS publishedAge, d.acquired_at AS acquiredAt, d.expires_at AS expiresAt,
        COALESCE(w.view_count, 0) AS viewCount, COALESCE(p.current_time, 0) AS currentTime,
        COALESCE(p.completed, 0) AS completed, pref.liked_at AS likedAt, COALESCE(pref.kept, 0) AS kept,
        COALESCE(ems.provider, 'youtube') AS sourceProvider,
        CASE WHEN d.video_id IS NULL THEN 0 ELSE 1 END AS downloaded, 1 AS liked
      FROM video_preferences pref JOIN videos v ON v.video_id = pref.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
      LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_progress p ON p.video_id = v.video_id
      LEFT JOIN external_media_sources ems ON ems.video_id = v.video_id
      WHERE pref.liked = 1
      ORDER BY pref.liked_at DESC, v.last_seen DESC, v.video_id
    `).all();
}

export function listKeptVideos(database) {
  return database.prepare(`
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl,
        v.thumbnail, ${channelAvatarSelect('v')} AS avatar, v.duration, v.meta, v.kind, v.section, v.topic,
        v.last_seen AS seenAt, v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision,
        v.published_age AS publishedAge, d.acquired_at AS acquiredAt, '' AS expiresAt,
        COALESCE(w.view_count, 0) AS viewCount, COALESCE(p.current_time, 0) AS currentTime,
        COALESCE(p.completed, 0) AS completed, pref.kept_at AS keptAt, COALESCE(pref.liked, 0) AS liked,
        COALESCE(ems.provider, 'youtube') AS sourceProvider, 1 AS kept,
        CASE WHEN d.video_id IS NULL THEN 0 ELSE 1 END AS downloaded
      FROM video_preferences pref JOIN videos v ON v.video_id = pref.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
      LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_progress p ON p.video_id = v.video_id
      LEFT JOIN external_media_sources ems ON ems.video_id = v.video_id
      WHERE pref.kept = 1
      ORDER BY pref.kept_at DESC, v.last_seen DESC, v.video_id
    `).all();
}
