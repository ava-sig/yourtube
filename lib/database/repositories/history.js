const historySelect = `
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
`;
const historyOrder = ' ORDER BY w.updated_at DESC, w.video_id DESC';

export function listHistory(database) {
  return database.prepare(historySelect + historyOrder + ' LIMIT 500').all();
}

export function listHistoryPage(database, { limit = 36, cursor = '' } = {}) {
  const size = Number(limit);
  if (!Number.isInteger(size) || size < 1 || size > 100) throw new RangeError('Invalid history page size.');
  let boundary = null;
  if (cursor) {
    try {
      if (typeof cursor !== 'string' || cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error();
      boundary = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (!Array.isArray(boundary) || boundary.length !== 2 ||
          !boundary.every(value => typeof value === 'string' && value.length > 0 && value.length <= 256)) throw new Error();
    } catch { throw new RangeError('Invalid history cursor.'); }
  }
  const rows = boundary
    ? database.prepare(historySelect + ' AND (w.updated_at, w.video_id) < (?, ?)' + historyOrder + ' LIMIT ?').all(...boundary, size + 1)
    : database.prepare(historySelect + historyOrder + ' LIMIT ?').all(size + 1);
  const hasMore = rows.length > size;
  const videos = rows.slice(0, size);
  const last = videos.at(-1);
  const nextCursor = hasMore && last ? Buffer.from(JSON.stringify([last.lastViewedAt, last.id])).toString('base64url') : '';
  return { videos, hasMore, nextCursor };
}

export function createHistoryPageCache(database, { ttlMs = 15000, maxPages = 64, now = Date.now } = {}) {
  const pages = new Map();
  return {
    get(options = {}) {
      const key = JSON.stringify([options.limit ?? 36, options.cursor ?? '']);
      const cached = pages.get(key);
      if (cached && cached.expiresAt > now()) return cached.page;
      const page = listHistoryPage(database, options);
      pages.delete(key);
      pages.set(key, { page, expiresAt: now() + ttlMs });
      while (pages.size > maxPages) pages.delete(pages.keys().next().value);
      return page;
    },
    invalidate() { pages.clear(); }
  };
}

export function getHistoryPlaybackSummary(database) {
  const totals = database.prepare(`SELECT
    COALESCE(SUM(playback_ms), 0) AS totalPlaybackMs,
    COALESCE(SUM(content_ms), 0) AS totalContentMs
    FROM playback_sessions`).get();
  const playbackMs = Math.max(0, Number(totals.totalPlaybackMs) || 0);
  return {
    ...totals,
    adAvoidanceEstimate: {
      breaks: Math.round(playbackMs * 3 / (10 * 60_000)),
      secondsLow: Math.floor(playbackMs * 0.2 / 1000),
      secondsHigh: Math.ceil(playbackMs * 0.3 / 1000)
    }
  };
}

// Finish each SQLite read statement before yielding to the event loop. Holding an
// iterator across an await can leave a WAL snapshot open during a later write.
export async function* historyOverviewRows(database, kind, batchSize = 100) {
  const queries = {
    comments: `SELECT c.video_id AS cursorId, c.comments_json AS commentsJson, c.video_id AS videoId,
      v.title AS videoTitle, v.kind FROM video_comments c LEFT JOIN videos v ON v.video_id = c.video_id
      WHERE (? IS NULL OR c.video_id > ?) AND NOT EXISTS (
        SELECT 1 FROM media_comment_feeds f WHERE f.video_id = c.video_id
          AND CASE WHEN json_valid(f.comments_json) THEN json_array_length(f.comments_json) ELSE 0 END > 0
      ) ORDER BY c.video_id LIMIT ?`,
    externalComments: `SELECT f.video_id AS cursorId, f.comments_json AS commentsJson, f.video_id AS videoId,
      v.title AS videoTitle, v.kind, f.provider, f.provider_item_id AS sourceId
      FROM media_comment_feeds f LEFT JOIN videos v ON v.video_id = f.video_id
      WHERE (? IS NULL OR f.video_id || ':' || f.provider > ?)
      ORDER BY f.video_id || ':' || f.provider LIMIT ?`,
    collectionComments: `SELECT info_hash || ':' || provider AS cursorId, comments_json AS commentsJson,
      '' AS videoId, '' AS videoTitle, '' AS kind, provider
      FROM torrent_collection_comment_feeds WHERE (? IS NULL OR info_hash || ':' || provider > ?)
      ORDER BY info_hash || ':' || provider LIMIT ?`,
    assets: `SELECT video_id AS cursorId, local_assets_json AS assetsJson FROM video_metadata
      WHERE (? IS NULL OR video_id > ?) ORDER BY video_id LIMIT ?`
  };
  if (!Object.hasOwn(queries, kind)) throw new RangeError('Unknown history overview rows.');
  const size = Math.max(1, Math.min(500, Math.floor(Number(batchSize) || 100)));
  const statement = database.prepare(queries[kind]);
  let cursor = null;
  while (true) {
    const rows = statement.all(cursor, cursor, size);
    if (!rows.length) return;
    cursor = rows.at(-1).cursorId;
    for (const row of rows) yield row;
    if (rows.length < size) return;
    await new Promise(resolve => setImmediate(resolve));
  }
}

export async function getHistoryCommentOverview(database, { random = Math.random } = {}) {
  let count = 0;
  let words = 0;
  let sampleCount = 0;
  const samples = [];
  const sourceCounts = new Map();
  const authors = new Set();
  let threads = 0;
  let largestThread = 0;
  for (const kind of ['comments', 'externalComments', 'collectionComments']) {
    for await (const row of historyOverviewRows(database, kind, 40)) {
      let comments;
      try { comments = JSON.parse(row.commentsJson || '[]'); } catch { continue; }
      if (!Array.isArray(comments)) continue;
      const provider = row.provider || 'youtube-or-local';
      let threadCount = 0;
      for (const comment of comments) {
        if (row.provider === 'x' && String(comment?.id || '') === String(row.sourceId || '')) continue;
        const text = String(comment?.text || '').trim();
        if (!text) continue;
        count += 1;
        threadCount += 1;
        sourceCounts.set(provider, (sourceCounts.get(provider) || 0) + 1);
        const author = String(comment.author || '').trim().toLocaleLowerCase();
        if (author) authors.add(provider + ':' + author);
        words += (text.match(/[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*/gu) || []).length;
        if (!row.videoId) continue;
        sampleCount += 1;
        const sample = { text: text.replace(/\s+/g, ' ').slice(0, 170),
          author: String(comment.author || 'Library user').slice(0, 80),
          videoId: row.videoId, videoTitle: String(row.videoTitle || '').slice(0, 200), kind: row.kind || '' };
        if (samples.length < 12) samples.push(sample);
        else {
          const index = Math.floor(random() * sampleCount);
          if (index < samples.length) samples[index] = sample;
        }
      }
      if (threadCount) threads += 1;
      largestThread = Math.max(largestThread, threadCount);
    }
  }
  return { count, words, readingMinutes: words / 238, samples, sampleLimit: 12, threads, largestThread,
    distinctAuthorLabels: authors.size, sources: [...sourceCounts].map(([provider, count]) => ({ provider, count }))
      .sort((a, b) => b.count - a.count) };
}
