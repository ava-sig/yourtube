// Retry state takes precedence over a stale downloading row while a process
// is stopping. Each video belongs to at most one background-queue group.
export function listBackgroundMedia(database) {
  const active = database.prepare(`SELECT d.video_id AS videoId, v.title, v.channel, d.status,
    d.stage AS phase, d.message, d.progress, d.updated_at AS updatedAt
    FROM downloads d LEFT JOIN videos v ON v.video_id=d.video_id
    LEFT JOIN download_retry_queue q ON q.video_id=d.video_id
    WHERE d.status='downloading' AND COALESCE(q.status,'') NOT IN ('paused','paused-offline','paused-limit','exhausted')
    ORDER BY d.updated_at DESC`).all();
  const queued = database.prepare(`SELECT q.video_id AS videoId, v.title, v.channel, q.status,
    COALESCE(d.stage,'Queued for download') AS phase, COALESCE(NULLIF(q.last_error,''),d.message,'') AS message,
    q.attempts, q.next_retry_at AS nextAttemptAt, q.updated_at AS updatedAt
    FROM download_retry_queue q LEFT JOIN videos v ON v.video_id=q.video_id
    LEFT JOIN downloads d ON d.video_id=q.video_id
    WHERE q.status IN ('pending','waiting-live')
      AND COALESCE(d.status,'') NOT IN ('downloading','importing','ready')
    ORDER BY q.next_retry_at,q.updated_at`).all()
    .map(item => ({ ...item, retryAction: item.status === 'pending' ? { type: 'media', id: item.videoId } : null }));
  const held = database.prepare(`SELECT q.video_id AS videoId, v.title, v.channel, q.status,
    CASE WHEN d.status = 'downloading' THEN CASE q.status
      WHEN 'paused-offline' THEN 'Paused for Offline mode'
      WHEN 'paused-limit' THEN 'Paused until storage is available'
      ELSE 'Paused' END
      ELSE COALESCE(d.stage,'Paused') END AS phase, COALESCE(NULLIF(q.last_error,''),d.message,'') AS message,
    q.attempts, q.next_retry_at AS nextAttemptAt, q.updated_at AS updatedAt
    FROM download_retry_queue q LEFT JOIN videos v ON v.video_id=q.video_id
    LEFT JOIN downloads d ON d.video_id=q.video_id
    WHERE q.status IN ('paused','paused-offline','paused-limit','exhausted')
      AND COALESCE(d.status,'') NOT IN ('importing','ready')
    ORDER BY q.updated_at DESC`).all()
    .map(item => ({ ...item, retryAction: { type: 'media', id: item.videoId } }));
  return { active, queued, held };
}

// Older sessions could persist the pause before the download row was updated.
// Preserve the retry decision and its attempt count during restart recovery.
export function restoreHeldDownload(database, id, updatedAt) {
  return database.prepare(`UPDATE downloads SET
    status = CASE WHEN q.status IN ('paused-offline','paused-limit') THEN q.status ELSE 'paused' END,
    stage = CASE q.status WHEN 'paused-offline' THEN 'Paused for Offline mode'
      WHEN 'paused-limit' THEN 'Paused until storage is available' ELSE 'Paused' END,
    message = COALESCE(NULLIF(q.last_error,''),downloads.message), updated_at = ?
    FROM download_retry_queue q WHERE downloads.video_id = ? AND q.video_id = downloads.video_id
      AND downloads.status = 'downloading' AND q.status IN ('paused','paused-offline','paused-limit','exhausted')`)
    .run(updatedAt, id).changes > 0;
}
