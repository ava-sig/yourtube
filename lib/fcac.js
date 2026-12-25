import { randomUUID } from 'node:crypto';

export const FCAC_PREVIEW_LIMIT = 30;
export const FCAC_PASSIVE_TTL = 90_000;
export const FCAC_ACTIVE_TTL = 15 * 60_000;
export const FCAC_FULL_LEASE = 8 * 60_000;
export const FCAC_PREVIEW_LEASE = 3 * 60_000;
export const FCAC_METADATA_LEASE = 2 * 60_000;

// The queue owns user intent. Provider workers continue to own their normal retries.
export function createFcacQueue(db, { now = Date.now, uuid = randomUUID, onLeaseExpired = () => {}, onRequestExpired = () => {} } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS fcac_requests (
    video_id TEXT NOT NULL, objective TEXT NOT NULL, request_id TEXT NOT NULL,
    mode TEXT NOT NULL, scope TEXT NOT NULL, running_scope TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    message TEXT NOT NULL DEFAULT '', PRIMARY KEY(video_id, objective)
  ); CREATE INDEX IF NOT EXISTS fcac_due ON fcac_requests(status, mode, due_at);
  CREATE TABLE IF NOT EXISTS fcac_windows (
    owner TEXT NOT NULL, video_id TEXT NOT NULL, position INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, PRIMARY KEY(owner, video_id)
  );
  CREATE INDEX IF NOT EXISTS fcac_windows_video ON fcac_windows(video_id, expires_at);
  CREATE TABLE IF NOT EXISTS fcac_window_revisions (
    owner TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );`);
  if (!db.prepare('PRAGMA table_info(fcac_requests)').all().some(column => column.name === 'running_scope')) {
    db.exec("ALTER TABLE fcac_requests ADD COLUMN running_scope TEXT NOT NULL DEFAULT ''");
  }
  if (!db.prepare('PRAGMA table_info(fcac_requests)').all().some(column => column.name === 'running_token')) {
    db.exec("ALTER TABLE fcac_requests ADD COLUMN running_token TEXT NOT NULL DEFAULT ''");
  }
  if (!db.prepare('PRAGMA table_info(fcac_requests)').all().some(column => column.name === 'lease_until')) {
    db.exec("ALTER TABLE fcac_requests ADD COLUMN lease_until INTEGER NOT NULL DEFAULT 0");
  }
  // A process may have stopped while a provider was working. Its saved output remains usable.
  db.prepare("UPDATE fcac_requests SET status = 'queued', running_scope='', running_token='', lease_until=0, due_at = ?, updated_at = ?, message = 'Resuming after restart.' WHERE status = 'running'").run(now(), now());

  function enqueue(videoId, objective, mode, { owner = '', scope = mode === 'active' ? 'full' : 'preview' } = {}) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !['metadata', 'comments'].includes(objective) || !['active', 'passive'].includes(mode)) throw new Error('Invalid FCAC request.');
    const time = now(), expires = time + (mode === 'active' ? FCAC_ACTIVE_TTL : FCAC_PASSIVE_TTL);
    const stale = db.prepare("SELECT 1 FROM fcac_requests WHERE video_id=? AND objective=? AND status='running' AND lease_until<=?")
      .get(videoId, objective, time);
    if (stale) expire(true);
    const old = db.prepare('SELECT * FROM fcac_requests WHERE video_id = ? AND objective = ?').get(videoId, objective);
    if (old && (old.status === 'running' || old.status === 'queued' && old.expires_at > time)) {
      if (mode === 'passive' && owner) {
        db.prepare('INSERT OR IGNORE INTO fcac_windows (owner, video_id, position, expires_at) VALUES (?, ?, 2, ?)')
          .run(owner, videoId, expires);
      }
      const promote = mode === 'active' && old.mode !== 'active';
      db.prepare(`UPDATE fcac_requests SET mode = ?, scope = ?, owner = ?, expires_at = ?,
        due_at = ?, updated_at = ? WHERE video_id = ? AND objective = ?`)
        .run(promote ? 'active' : old.mode, promote ? scope : old.scope, promote ? '' : old.owner,
          Math.max(old.expires_at, expires), promote ? time : old.due_at, time, videoId, objective);
      return { requestId: old.request_id, status: old.status, promoted: promote };
    }
    if ((mode === 'passive' || objective === 'metadata' && old?.mode === 'active') && old && ['complete', 'failed'].includes(old.status)
      && time - old.updated_at < 15 * 60_000) return { requestId: old.request_id, status: old.status, promoted: false };
    const id = uuid();
    if (mode === 'passive' && owner) {
      db.prepare('INSERT OR IGNORE INTO fcac_windows (owner, video_id, position, expires_at) VALUES (?, ?, 2, ?)')
        .run(owner, videoId, expires);
    }
    db.prepare(`INSERT INTO fcac_requests (video_id, objective, request_id, mode, scope, owner, status, attempts, due_at, expires_at, created_at, updated_at, message)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, '')
      ON CONFLICT(video_id, objective) DO UPDATE SET request_id=excluded.request_id, mode=excluded.mode,
      scope=excluded.scope, owner=excluded.owner, status='queued', attempts=0, due_at=excluded.due_at,
      expires_at=excluded.expires_at, created_at=excluded.created_at, updated_at=excluded.updated_at, message=''`)
      .run(videoId, objective, id, mode, scope, owner, time, expires, time, time);
    return { requestId: id, status: 'queued', promoted: false };
  }
  function replacePassiveWindow(owner, ids, revision) {
    if (!owner) return false;
    const time = now();
    const previous = db.prepare('SELECT revision FROM fcac_window_revisions WHERE owner=?').get(owner);
    if (Number.isSafeInteger(revision) && previous && revision <= previous.revision) return false;
    if (Number.isSafeInteger(revision)) {
      db.prepare(`INSERT INTO fcac_window_revisions VALUES (?, ?, ?)
        ON CONFLICT(owner) DO UPDATE SET revision=excluded.revision, updated_at=excluded.updated_at`)
        .run(owner, revision, time);
    }
    db.prepare('DELETE FROM fcac_windows WHERE owner=?').run(owner);
    const insert = db.prepare('INSERT OR REPLACE INTO fcac_windows VALUES (?, ?, ?, ?)');
    ids.forEach((id, position) => insert.run(owner, id, position, time + FCAC_PASSIVE_TTL));
    cancelOrphanedWindows(time);
    return true;
  }
  function cancelOrphanedWindows(time) {
    db.prepare('DELETE FROM fcac_windows WHERE expires_at <= ?').run(time);
    db.prepare('DELETE FROM fcac_window_revisions WHERE updated_at < ?').run(time - 60 * 60_000);
    db.prepare(`UPDATE fcac_requests SET status='cancelled', message='Playlist window changed.', updated_at=?
      WHERE mode='passive' AND status='queued' AND owner<>'' AND NOT EXISTS
        (SELECT 1 FROM fcac_windows w WHERE w.video_id=fcac_requests.video_id AND w.expires_at>?)`)
      .run(time, time);
  }
  let lastExpiryAt = -Infinity;
  function expire(force = false) {
    const time = now();
    if (!force && time - lastExpiryAt < 1000) return;
    cancelOrphanedWindows(time);
    const expired = db.prepare("SELECT * FROM fcac_requests WHERE status='running' AND lease_until <= ?").all(time);
    for (const row of expired) {
      const retry = row.attempts < 3 && row.expires_at > time + 30_000;
      db.prepare(`UPDATE fcac_requests SET status=?, running_scope='', running_token='', lease_until=0,
        due_at=?, updated_at=?, message='FCAC worker lease expired.' WHERE request_id=? AND running_token=?`)
        .run(retry ? 'queued' : 'failed', time + (retry ? 30_000 * row.attempts : 0), time, row.request_id, row.running_token);
      onLeaseExpired(row);
    }
    const expiredRequests = db.prepare("SELECT * FROM fcac_requests WHERE status='queued' AND expires_at <= ?").all(time);
    for (const row of expiredRequests) {
      const changed = db.prepare("UPDATE fcac_requests SET status='expired', message='Request expired.', updated_at=? WHERE request_id=? AND status='queued' AND expires_at <= ?")
        .run(time, row.request_id, time);
      if (changed.changes) onRequestExpired(row);
    }
    lastExpiryAt = time;
  }
  function active() {
    expire();
    return Boolean(db.prepare(`SELECT 1 FROM fcac_requests WHERE mode='active'
      AND (status='running' OR (status='queued' AND due_at<=? AND expires_at>?)) LIMIT 1`).get(now(), now()));
  }
  function claim(mode, { isAllowed = () => true } = {}) {
    expire();
    const row = db.prepare(`SELECT * FROM fcac_requests q WHERE status='queued' AND mode=? AND due_at <= ? AND expires_at > ?
      AND NOT EXISTS (SELECT 1 FROM fcac_requests r WHERE r.video_id=q.video_id AND r.status='running')
      ORDER BY CASE WHEN q.mode='active' AND q.objective='comments' THEN 0 ELSE 1 END,
        COALESCE((SELECT MIN(w.position) FROM fcac_windows w WHERE w.video_id=q.video_id AND w.expires_at>?), 999),
        created_at, rowid`).all(mode, now(), now(), now()).find(isAllowed);
    if (!row) return null;
    const token = uuid();
    const lease = row.objective === 'metadata' ? FCAC_METADATA_LEASE
      : row.scope === 'preview' ? FCAC_PREVIEW_LEASE : FCAC_FULL_LEASE;
    const leaseUntil = Math.min(row.expires_at, now() + lease);
    db.prepare("UPDATE fcac_requests SET status='running', running_scope=scope, running_token=?, lease_until=?, attempts=attempts+1, updated_at=? WHERE request_id=? AND status='queued'").run(token, leaseUntil, now(), row.request_id);
    return { ...row, status: 'running', running_token: token, lease_until: leaseUntil, attempts: row.attempts + 1 };
  }
  function recoverInterrupted(before, { observedAt = before, allRunning = false } = {}) {
    const time = now();
    // Preserve interactive requests that were still valid when the pause began.
    db.prepare(`UPDATE fcac_requests SET expires_at=?, due_at=MIN(due_at, ?), updated_at=?,
      message='Interactive request resumed after sleep.' WHERE mode='active' AND status='queued'
      AND updated_at<=? AND expires_at>?`).run(time + FCAC_ACTIVE_TTL, time, time, observedAt, before);
    // A resumed interactive request gets a fresh bounded window. Passive work
    // is only useful while its playlist window is still current.
    const result = db.prepare(`UPDATE fcac_requests SET
      status=CASE WHEN mode='active' OR EXISTS (SELECT 1 FROM fcac_windows w
        WHERE w.video_id=fcac_requests.video_id AND w.expires_at>?) THEN 'queued' ELSE 'cancelled' END,
      running_scope='', running_token='', lease_until=0, due_at=?,
      expires_at=CASE WHEN mode='active' THEN ? ELSE expires_at END,
      attempts=MAX(0, attempts-1), updated_at=?, message='Interrupted by sleep; recovering capture.'
      WHERE status='running' AND (updated_at<=? OR ?)`).run(time, time, time + FCAC_ACTIVE_TTL, time, before, Number(allRunning));
    return Number(result.changes);
  }
  function finish(job, result = {}) {
    const current = db.prepare('SELECT * FROM fcac_requests WHERE request_id=?').get(job.request_id);
    if (!current || current.status !== 'running' || current.running_token !== job.running_token) return;
    const time = now();
    if (current.lease_until <= time) { expire(true); return; }
    // An active request arriving during a preview still needs the full snapshot.
    if (job.objective === 'comments' && current.scope === 'full' && job.scope === 'preview') {
      db.prepare("UPDATE fcac_requests SET status='queued', running_scope='', running_token='', lease_until=0, due_at=?, updated_at=?, message='Promoted to full capture.' WHERE request_id=?").run(time, time, job.request_id);
      return;
    }
    const due = Math.max(time + 30_000 * current.attempts, Number(result.retryAt) || 0);
    const retry = result.retry && current.attempts < 3 && current.expires_at > due;
    db.prepare("UPDATE fcac_requests SET status=?, running_scope='', running_token='', lease_until=0, due_at=?, updated_at=?, message=? WHERE request_id=?")
      .run(retry ? 'queued' : result.ok ? 'complete' : 'failed', retry ? due : time,
        time, String(result.message || '').slice(0, 400), job.request_id);
  }
  function browserPriority(videoId) {
    // A queued interactive objective may be waiting on a different in-flight
    // objective for this video. Dispatch that capture so both can make progress.
    return db.prepare(`SELECT CASE WHEN r.mode='active' OR EXISTS (
      SELECT 1 FROM fcac_requests a WHERE a.video_id=r.video_id AND a.mode='active'
        AND a.status='queued' AND a.due_at<=? AND a.expires_at>?
      ) THEN 'active' ELSE 'passive' END AS mode, COALESCE(NULLIF(r.running_scope,''), r.scope) AS scope, r.objective
      FROM fcac_requests r WHERE r.video_id=? AND r.status='running' LIMIT 1`).get(now(), now(), videoId) || null;
  }
  function pending(videoId, objective) {
    return Boolean(db.prepare(`SELECT 1 FROM fcac_requests WHERE video_id=? AND objective=?
      AND (status='running' OR (status='queued' AND expires_at>?))`).get(videoId, objective, now()));
  }
  function result(videoId, objective) {
    return db.prepare("SELECT mode, status, message FROM fcac_requests WHERE video_id=? AND objective=?").get(videoId, objective) || null;
  }
  return { enqueue, replacePassiveWindow, active, claim, finish, expire, recoverInterrupted, browserPriority, pending, result };
}
