export function downloadDismissal(database, id) {
  return database.prepare('SELECT reason, dismissed_at AS dismissedAt FROM download_dismissals WHERE video_id = ?').get(id) || null;
}

export function dismissDownload(database, id, reason, now = new Date().toISOString()) {
  database.prepare(`INSERT INTO download_dismissals (video_id, reason, dismissed_at) VALUES (?, ?, ?)
    ON CONFLICT(video_id) DO NOTHING`).run(id, reason, now);
}

export function restoreDownload(database, id) {
  return database.prepare('DELETE FROM download_dismissals WHERE video_id = ?').run(id).changes > 0;
}
