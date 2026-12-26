// Shared by the Shorts feed and direct video lookup. Source engagement is
// distinct from the local playback count in video_views.
export const shortsWallpaperColumns = `
  (SELECT json_object('topicKey', t.topic_key, 'label', t.label, 'lines', json(COALESCE(o.context_json, '[]')), 'observedAt', o.observed_at)
    FROM x_trending_topic_videos tv JOIN x_trending_topics t ON t.topic_key = tv.topic_key
    LEFT JOIN x_trending_topic_observations o ON o.topic_key = tv.topic_key
    WHERE tv.video_id = v.video_id ORDER BY tv.last_seen DESC LIMIT 1) AS trendContextJson,
  COALESCE(
    (SELECT NULLIF(trim(vp.source_label), '') FROM video_provenance vp
      WHERE vp.video_id = v.video_id AND trim(vp.source_label) <> ''
        AND lower(trim(vp.source_label)) NOT IN ('x', 'x post', 'yahoo finance', 'youtube page')
      ORDER BY CASE WHEN lower(trim(vp.source_label)) IN
        ('youtube homepage', 'youtube shorts feed', 'youtube search', 'youtube channel', 'youtube playlist', 'youtube watch page')
        THEN 1 ELSE 0 END,
        vp.last_seen DESC, length(vp.source_key) DESC, vp.source_type LIMIT 1), ''
  ) AS sourceDiscoveryLabel,
  COALESCE((SELECT NULLIF(trim(vp.source_label), '') FROM video_provenance vp
      WHERE vp.video_id = v.video_id AND trim(vp.source_label) <> ''
      ORDER BY vp.last_seen DESC, vp.source_type LIMIT 1), '') AS sourceDiscoveryFallback
`;

// Parse the stored metadata once per row. Extracting each field with SQLite
// JSON functions repeatedly is expensive for large extractor documents.
export function applyShortsWallpaperMetadata(video, rawMetadata) {
  let metadata = {};
  try { metadata = (typeof rawMetadata === 'string' ? JSON.parse(rawMetadata) : rawMetadata) || {}; } catch {}
  video.sourceDiscoveryLabel ||= String(metadata.series || '').trim() || video.sourceDiscoveryFallback || '';
  video.sourceViewCount = metadata.view_count ?? metadata.publicMetrics?.view_count ?? null;
  video.sourceLikeCount = metadata.like_count ?? metadata.publicMetrics?.like_count ?? null;
  video.sourceCommentCount = metadata.comment_count ?? metadata.publicMetrics?.comment_count ?? null;
  try { video.trendContext = video.trendContextJson ? JSON.parse(video.trendContextJson) : null; }
  catch { video.trendContext = null; }
  delete video.trendContextJson;
  video.publishedAt ||= metadata.sourcePublishedAt || metadata.publishedAt || '';
  delete video.sourceDiscoveryFallback;
  delete video.wallpaperFields;
  return video;
}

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
        v.duration, v.published_at AS publishedAt,
        wp.source_view_count AS wallpaperViews, wp.source_like_count AS wallpaperLikes,
        wp.series AS wallpaperSeries, wp.published_at AS wallpaperPublishedAt,
        wp.source_comment_count AS wallpaperComments,
        v.published_at_precision AS publishedAtPrecision,
        v.published_age AS publishedAge, ${shortsWallpaperColumns},
        EXISTS (SELECT 1 FROM x_trending_topic_videos tv JOIN x_trend_blacklist tb USING(topic_key)
          WHERE tv.video_id = v.video_id) AS hasBlockedXTrend,
        v.last_seen AS seenAt, d.acquired_at AS acquiredAt,
        (SELECT MAX(e.acquired_at) FROM media_acquisition_events e WHERE e.video_id = v.video_id) AS lastAcquiredAt,
        COALESCE(d.status, '') AS downloadStatus, COALESCE(q.status, '') AS retryStatus,
        COALESCE(sa.status, '') AS sourceAvailabilityStatus,
        COALESCE(dd.dismissed_at, '') AS downloadDismissedAt,
        COALESCE(NULLIF(q.last_error, ''), d.message, '') AS retryReason,
        COALESCE(w.view_count, 0) AS viewCount, COALESCE(pref.liked, 0) AS liked,
        COALESCE(pref.kept, 0) AS kept, kl.status AS keptLocalStatus,
        kl.size_bytes AS keptLocalSizeBytes, kl.copied_bytes AS keptLocalCopiedBytes,
        kl.message AS keptLocalMessage, kl.updated_at AS keptLocalUpdatedAt, kl.completed_at AS keptLocalCompletedAt
      FROM videos v
      LEFT JOIN downloads d ON d.video_id = v.video_id
      LEFT JOIN external_media_sources ems ON ems.video_id = v.video_id
      LEFT JOIN video_wallpaper_metadata wp ON wp.video_id = v.video_id
      LEFT JOIN download_retry_queue q ON q.video_id = v.video_id
      LEFT JOIN video_source_availability sa ON sa.video_id = v.video_id
      LEFT JOIN download_dismissals dd ON dd.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_preferences pref ON pref.video_id = v.video_id
      LEFT JOIN kept_local_media kl ON kl.video_id = v.video_id
      LEFT JOIN blocked_channels blocked ON blocked.channel_key = lower(trim(v.channel))
      LEFT JOIN channel_avatars ON channel_avatars.normalized_key = lower(trim(v.channel_key, '/'))
      WHERE v.kind = 'short' AND COALESCE(pref.not_interested, 0) = 0 AND blocked.channel_key IS NULL
      ORDER BY v.last_seen DESC, v.position ASC, v.first_seen DESC, v.video_id
    `).all().map(video => {
      const result = applyShortsWallpaperMetadata(video, {
        view_count: video.wallpaperViews, like_count: video.wallpaperLikes,
        series: video.wallpaperSeries, publishedAt: video.wallpaperPublishedAt, comment_count: video.wallpaperComments
      });
      delete result.wallpaperViews;
      delete result.wallpaperLikes;
      delete result.wallpaperSeries;
      delete result.wallpaperPublishedAt;
      delete result.wallpaperComments;
      return result;
    });
}
