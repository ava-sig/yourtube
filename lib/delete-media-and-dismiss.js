import { dismissDownload } from './database/repositories/download-dismissals.js';

// Persist the user's decision before touching files. If removal fails or the
// process stops, rediscovery still cannot silently restart the download.
export async function deleteMediaAndDismiss(database, id, { inspect, remove, now = () => new Date().toISOString() }) {
  const inspection = await inspect(id);
  if (!inspection.ok) return { id, outcome: 'skipped', reason: inspection.reason };
  const timestamp = now();
  database.exec('BEGIN IMMEDIATE');
  try {
    dismissDownload(database, id, 'user-delete-media-and-dismiss', timestamp);
    database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
    database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  try {
    await remove(id, inspection);
    database.prepare(`UPDATE downloads SET status = ?, message = ?, progress = 0,
      stage = 'Dismissed by user', updated_at = ? WHERE video_id = ?`)
      .run(inspection.mediaPath ? 'deleted' : 'discarded',
        'Local media removed and automatic downloads dismissed. Choose Download again to restore.', timestamp, id);
    return { id, outcome: 'dismissed', mediaRemoved: Boolean(inspection.mediaPath) };
  } catch (error) {
    return { id, outcome: 'removal-failed', reason: error.message || 'Media removal failed.', dismissalSaved: true };
  }
}
