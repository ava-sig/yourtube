export function ensureMediaIntegrityHistorySchema(database) {
  database.exec(`CREATE TABLE IF NOT EXISTS media_integrity_fingerprints (
    video_id TEXT PRIMARY KEY, first_checked_at TEXT NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '', torrent_fingerprint TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS media_acquisition_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'youtube', kind TEXT NOT NULL DEFAULT 'video',
      file_size_bytes INTEGER NOT NULL DEFAULT 0, file_checksum TEXT NOT NULL DEFAULT '',
      file_mtime_ms REAL NOT NULL DEFAULT 0, file_identity TEXT NOT NULL UNIQUE,
      is_redownload INTEGER NOT NULL DEFAULT 0, acquired_at TEXT NOT NULL, method TEXT NOT NULL DEFAULT 'yt-dlp');
    CREATE INDEX IF NOT EXISTS media_acquisition_events_video_time ON media_acquisition_events (video_id, acquired_at);
    CREATE TABLE IF NOT EXISTS media_verified_representations (
      video_id TEXT NOT NULL, sha256 TEXT NOT NULL, stream_fingerprint TEXT NOT NULL DEFAULT '',
      relation TEXT NOT NULL, checked_at TEXT NOT NULL, PRIMARY KEY (video_id, sha256));
    CREATE TABLE IF NOT EXISTS media_partial_representations (
      video_id TEXT NOT NULL, sha256 TEXT NOT NULL, video_seconds REAL NOT NULL,
      checked_at TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (video_id, sha256));`);
}

export function isSavedPartialMedia(database, id, sha256) {
  return Boolean(sha256 && database.prepare('SELECT 1 FROM media_partial_representations WHERE video_id = ? AND sha256 = ?').get(id, sha256));
}

// A deliberately shortened capture has its own byte identity and never becomes
// the reference fingerprint for the complete source.
export function rememberPartialMedia(database, id, { sha256, videoSeconds, checkedAt }) {
  if (!/^[a-f0-9]{64}$/.test(sha256 || '') || !(videoSeconds > 0) || !Number.isFinite(Date.parse(checkedAt))) {
    throw new Error('Invalid partial media identity.');
  }
  database.prepare(`INSERT OR IGNORE INTO media_partial_representations
    (video_id, sha256, video_seconds, checked_at) VALUES (?, ?, ?, ?)`)
    .run(id, sha256, videoSeconds, checkedAt);
}

export function confirmPartialMedia(database, id, sha256) {
  database.prepare('UPDATE media_partial_representations SET verified = 1, checked_at = ? WHERE video_id = ? AND sha256 = ?')
    .run(new Date().toISOString(), id, sha256);
}

export function isVerifiedMediaRepresentation(database, id, sha256) {
  if (!sha256) return false;
  return getMediaFingerprint(database, id)?.sha256 === sha256
    || Boolean(database.prepare('SELECT 1 FROM media_partial_representations WHERE video_id = ? AND sha256 = ? AND verified = 1').get(id, sha256))
    || Boolean(database.prepare('SELECT 1 FROM media_verified_representations WHERE video_id = ? AND sha256 = ?').get(id, sha256));
}

// Only call after a successful full media check. A fresh source download can be
// retained as a distinct representation when the original has no stream proof.
export function rememberVerifiedRepresentation(database, id, { checkedAt, sha256, streamFingerprint = '', torrentFingerprint = '', freshSource = false }) {
  if (!checkedAt || !/^[a-f0-9]{64}$/.test(sha256 || '')) throw new Error('Invalid verified media checksum.');
  const original = getMediaFingerprint(database, id);
  let relation = 'original';
  if (!original || original.sha256 === sha256 || (!original.sha256 && torrentFingerprint)) {
    rememberMediaFingerprint(database, id, { checkedAt, sha256, torrentFingerprint });
  } else {
    const known = database.prepare('SELECT relation FROM media_verified_representations WHERE video_id = ? AND sha256 = ?').get(id, sha256);
    const matching = streamFingerprint && database.prepare(`SELECT relation FROM media_verified_representations
      WHERE video_id = ? AND stream_fingerprint = ? LIMIT 1`).get(id, streamFingerprint);
    const originalStream = database.prepare(`SELECT stream_fingerprint FROM media_verified_representations
      WHERE video_id = ? AND sha256 = ?`).get(id, original.sha256)?.stream_fingerprint;
    if (known) relation = known.relation;
    else if (matching) relation = matching.relation === 'original' ? 'stream-match' : 'source-redownload-stream-match';
    else if (freshSource && streamFingerprint && !originalStream
      && !database.prepare("SELECT 1 FROM media_verified_representations WHERE video_id = ? AND relation <> 'original' LIMIT 1").get(id)) {
      relation = 'source-redownload-unmatched';
    } else throw Object.assign(new Error('The local copy does not match a verified media representation. Automatic redownload is paused for review.'),
      { code: 'MEDIA_INTEGRITY', representationMismatch: true });
  }
  database.prepare(`INSERT INTO media_verified_representations (video_id, sha256, stream_fingerprint, relation, checked_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(video_id, sha256) DO UPDATE SET
    stream_fingerprint = CASE WHEN media_verified_representations.stream_fingerprint = '' THEN excluded.stream_fingerprint ELSE media_verified_representations.stream_fingerprint END`)
    .run(id, sha256, streamFingerprint, relation, checkedAt);
  return relation;
}

export function torrentFileFingerprint(infoHash, torrentPath, size) {
  // A single-file torrent uses an empty path in torrent_media_sources.
  if (!/^[a-f0-9]{40}$/i.test(String(infoHash || '')) || typeof torrentPath !== 'string' || !(Number(size) > 0)) return '';
  return JSON.stringify(['btih-v1-file', String(infoHash).toLowerCase(), String(torrentPath), Number(size)]);
}

export function getMediaFingerprint(database, id) {
  return database.prepare(`SELECT first_checked_at AS firstCheckedAt, sha256,
    torrent_fingerprint AS torrentFingerprint FROM media_integrity_fingerprints WHERE video_id = ?`).get(id) || null;
}

// A later copy must match at least one previously verified representation.
export function assertMediaFingerprint(database, id, { sha256 = '', torrentFingerprint = '' } = {}) {
  const previous = getMediaFingerprint(database, id);
  if (!previous) return;
  if ((previous.sha256 && sha256 && previous.sha256 !== sha256)
    || (!(previous.sha256 && sha256) && !(previous.torrentFingerprint && previous.torrentFingerprint === torrentFingerprint))) {
    throw Object.assign(new Error('The local copy does not match the first verified media fingerprint.'), { code: 'MEDIA_INTEGRITY' });
  }
}

export function rememberMediaFingerprint(database, id, { checkedAt, sha256 = '', torrentFingerprint = '' }) {
  if (!checkedAt || (!sha256 && !torrentFingerprint)) return '';
  assertMediaFingerprint(database, id, { sha256, torrentFingerprint });
  const result = database.prepare(`INSERT INTO media_integrity_fingerprints (video_id, first_checked_at, sha256, torrent_fingerprint)
    VALUES (?, ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET
      sha256 = CASE WHEN media_integrity_fingerprints.sha256 = '' THEN excluded.sha256 ELSE media_integrity_fingerprints.sha256 END,
      torrent_fingerprint = CASE WHEN media_integrity_fingerprints.torrent_fingerprint = '' THEN excluded.torrent_fingerprint ELSE media_integrity_fingerprints.torrent_fingerprint END
    WHERE (media_integrity_fingerprints.sha256 = '' OR excluded.sha256 = '' OR media_integrity_fingerprints.sha256 = excluded.sha256)
      AND ((media_integrity_fingerprints.sha256 <> '' AND excluded.sha256 <> '')
        OR (media_integrity_fingerprints.torrent_fingerprint <> '' AND media_integrity_fingerprints.torrent_fingerprint = excluded.torrent_fingerprint))`)
    .run(id, checkedAt, sha256, torrentFingerprint);
  if (!result.changes) throw Object.assign(new Error('The local copy does not match the first verified media fingerprint.'), { code: 'MEDIA_INTEGRITY' });
  return getMediaFingerprint(database, id).firstCheckedAt;
}

// Recover the earliest recorded verification or acquisition evidence. Filesystem
// timestamps are deliberately excluded because copies can change them.
export function migrateMediaIntegrityHistory(database, { videoId = '' } = {}) {
  const rows = database.prepare(`SELECT d.video_id AS id, d.integrity_status AS status,
    d.integrity_checksum AS checksum, d.integrity_checked_at AS checkedAt, d.acquired_at AS acquiredAt,
    t.info_hash AS infoHash, t.torrent_path AS torrentPath, t.file_size_bytes AS torrentSize,
    (SELECT MIN(e.acquired_at) FROM media_acquisition_events e WHERE e.video_id = d.video_id) AS firstEvent,
    EXISTS (SELECT 1 FROM media_acquisition_events e WHERE e.video_id = d.video_id
      AND e.method = 'torrent-import' AND e.file_checksum = '') AS hadTorrentProof,
    (SELECT e.file_checksum FROM media_acquisition_events e WHERE e.video_id = d.video_id
      AND length(e.file_checksum) = 64 AND e.file_checksum NOT GLOB '*[^0-9a-fA-F]*' ORDER BY e.acquired_at LIMIT 1) AS eventChecksum
    FROM downloads d LEFT JOIN torrent_media_sources t ON t.video_id = d.video_id
    LEFT JOIN media_integrity_fingerprints f ON f.video_id = d.video_id WHERE f.video_id IS NULL
      AND (? = '' OR d.video_id = ?)`).all(videoId, videoId);
  const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
  const validHash = value => /^[a-f0-9]{64}$/i.test(String(value || ''));
  for (const row of rows) {
    const candidate = validHash(row.eventChecksum) ? row.eventChecksum.toLowerCase() : validHash(row.checksum) ? row.checksum.toLowerCase() : '';
    const sha256 = isSavedPartialMedia(database, row.id, candidate) ? '' : candidate;
    const torrentFingerprint = row.status === 'torrent-verified' || row.hadTorrentProof
      ? torrentFileFingerprint(row.infoHash, row.torrentPath, row.torrentSize) : '';
    if (!sha256 && !torrentFingerprint) continue;
    const evidenceTimes = [row.firstEvent, ['verified', 'container-checked', 'torrent-verified'].includes(row.status) ? row.checkedAt : ''].filter(validTime);
    const times = evidenceTimes.length ? evidenceTimes : [row.acquiredAt].filter(validTime);
    if (!times.length) continue;
    const checkedAt = new Date(Math.min(...times.map(Date.parse))).toISOString();
    rememberMediaFingerprint(database, row.id, { checkedAt, sha256, torrentFingerprint });
  }
  database.prepare(`UPDATE downloads SET acquired_at = (SELECT first_checked_at FROM media_integrity_fingerprints f WHERE f.video_id = downloads.video_id)
    WHERE (? = '' OR video_id = ?) AND EXISTS (SELECT 1 FROM media_integrity_fingerprints f WHERE f.video_id = downloads.video_id AND f.first_checked_at <> downloads.acquired_at)`)
    .run(videoId, videoId);
}
