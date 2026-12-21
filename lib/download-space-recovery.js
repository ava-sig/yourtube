// Only a storage-owned pause may be released automatically. Older records can
// retain a space flag after the user has stopped the acquisition.
export function releaseStoragePausedDownload(database, id, now) {
  const released = database.prepare(`UPDATE download_retry_queue SET status = 'pending', next_retry_at = ?, updated_at = ?
    WHERE video_id = ? AND status = 'paused' AND EXISTS (SELECT 1 FROM downloads d
      WHERE d.video_id = download_retry_queue.video_id AND d.status = 'paused' AND d.stage = 'Waiting for storage space')`)
    .run(now, now, id).changes;
  if (released) database.prepare(`UPDATE downloads SET status = 'error', stage = 'Waiting to retry',
    message = 'Storage space is available again.', updated_at = ? WHERE video_id = ?
    AND status = 'paused' AND stage = 'Waiting for storage space'`).run(now, id);
  database.prepare('UPDATE download_storage_locations SET paused_for_space = 0 WHERE video_id = ?').run(id);
  return Boolean(released);
}
