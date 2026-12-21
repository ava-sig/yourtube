export const X_REPLY_LIMIT = 1000;
export const X_SNAPSHOT_LIMIT = X_REPLY_LIMIT + 1;
export const X_REPLY_READER_VERSION = 'x-dom-replies-v6';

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
