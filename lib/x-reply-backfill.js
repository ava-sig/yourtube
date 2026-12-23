export const X_REPLY_LIMIT = 1000;
export const X_SNAPSHOT_LIMIT = X_REPLY_LIMIT + 1;
export const X_REPLY_READER_VERSION = 'x-dom-replies-v6';

// Only skip branches for which X explicitly reported no replies.
export function savedXReplyIds(comments, sourceId) {
  const replies = (Array.isArray(comments) ? comments : [])
    .filter(comment => /^\d+$/.test(String(comment?.id || '')) && String(comment.id) !== String(sourceId))
    .slice(0, X_REPLY_LIMIT);
  return {
    knownReplyIds: [...new Set(replies.map(comment => String(comment.id)))],
    settledBranchIds: [...new Set(replies.filter(comment => comment.replyCountKnownZero === true)
      .map(comment => String(comment.id)))]
  };
}

export function xCaptureRetryDelay(attempt, reason, newReplies = 0) {
  const n = Math.max(1, Number(attempt) || 1);
  if (!newReplies && ['root-not-rendered', 'stalled-no-new-replies', 'branch-budget'].includes(reason)) {
    return [30, 120, 360][Math.min(n, 3) - 1] * 60_000;
  }
  return n >= 3 ? 6 * 60 * 60_000 : Math.min(60 * 60_000, 5 * 60_000 * (2 ** (n - 1)));
}

// A snapshot can finish below the cap when X reports fewer replies.
export function xReplySnapshotComplete(comments, sourceId) {
  if (!Array.isArray(comments)) return false;
  const root = comments.find(comment => String(comment?.id || '') === String(sourceId || ''));
  if (!root || /^(?:Original X post|X user)$/i.test(String(root.text || '').trim())) return false;
  const count = new Set(comments.filter(comment => comment?.id && String(comment.id) !== String(sourceId))
    .map(comment => String(comment.id))).size;
  if (root.replyCountKnownZero === true) return true;
  const expected = Math.min(X_REPLY_LIMIT, Math.max(0, Number(root.replyCount) || 0));
  return count >= X_REPLY_LIMIT || (expected > 0 && count >= expected);
}

// Revisit older snapshots only for media actually available on a mounted library.
export function seedAvailableXReplyBackfill(database, isAvailable, enqueue) {
  const rows = database.prepare(`SELECT x.video_id AS id, f.parser_version AS version, f.status
    FROM external_media_sources x
    JOIN downloads d ON d.video_id = x.video_id AND d.status = 'ready'
    LEFT JOIN media_comment_feeds f ON f.video_id = x.video_id AND f.provider = 'x'
    WHERE x.provider = 'x'
    ORDER BY d.acquired_at DESC, x.video_id`).all();
  let queued = 0;
  for (const row of rows) {
    if (row.version === X_REPLY_READER_VERSION && row.status === 'ready') continue;
    if (isAvailable(row.id) && enqueue(row.id)?.queued) queued += 1;
  }
  return queued;
}

// Discover missing jobs independently of local media availability. Existing
// jobs retain their retry schedule and completed snapshots remain untouched.
export function seedXStubReplyBackfill(database, enqueue, { limit = 25 } = {}) {
  const batchSize = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 25)));
  const rows = database.prepare(`SELECT x.video_id AS id
    FROM external_media_sources x
    JOIN videos v ON v.video_id = x.video_id
    LEFT JOIN media_comment_feeds f ON f.video_id = x.video_id AND f.provider = 'x'
    LEFT JOIN browser_metadata_capture_queue q ON q.video_id = x.video_id
      AND q.provider = 'x' AND q.objective = 'replies'
    WHERE x.provider = 'x' AND (q.video_id IS NULL OR q.status = 'ready')
      AND (f.video_id IS NULL OR f.status <> 'ready' OR f.parser_version <> ?)
    ORDER BY v.first_seen DESC, x.video_id LIMIT ?`).all(X_REPLY_READER_VERSION, batchSize);
  let queued = 0;
  for (const { id } of rows) {
    if (enqueue(id)?.queued) queued += 1;
  }
  return queued;
}
