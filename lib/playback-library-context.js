// Storage moves are recorded independently of download status. Only a
// completed move establishes a last-known location; a conflict does not.
export function readPlaybackLibraryContext(database, id, { isExternalPath = () => false,
  externalConfigured = false, externalConnected = false } = {}) {
  const history = database.prepare(`SELECT
    (SELECT first_checked_at FROM media_integrity_fingerprints WHERE video_id = ?) AS firstCheckedAt,
    (SELECT acquired_at FROM downloads WHERE video_id = ?) AS acquiredAt,
    (SELECT view_count FROM video_views WHERE video_id = ?) AS viewCount`).get(id, id, id);
  const move = database.prepare(`SELECT source_path AS sourcePath, destination_path AS destinationPath,
    outcome, occurred_at AS occurredAt FROM media_storage_file_ledger
    WHERE video_id = ? AND category = 'media'
      AND outcome IN ('moved', 'deduplicated', 'reconciled-destination', 'reconciled-source')
    ORDER BY action_id DESC LIMIT 1`).get(id);
  const lastPath = move ? (move.outcome === 'reconciled-source' ? move.sourcePath : move.destinationPath) : '';
  return {
    firstDownloadedAt: history?.firstCheckedAt || history?.acquiredAt || '',
    viewCount: Math.max(0, Number(history?.viewCount) || 0),
    lastExternalMove: lastPath && isExternalPath(lastPath) ? { path: lastPath, movedAt: move.occurredAt } : null,
    externalConfigured: Boolean(externalConfigured),
    externalConnected: Boolean(externalConnected)
  };
}

export function shouldWaitForLibraryDrive(info) {
  return Boolean(info && !info.localMediaAvailable
    && (info.downloadStatus === 'ready'
      || (info.previouslyDownloaded && ['deleted', 'expired', 'paused', 'error'].includes(info.downloadStatus)))
    && info.libraryContext?.externalConfigured && !info.libraryContext.externalConnected);
}
