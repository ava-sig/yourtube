// Order new work and retries by when they became eligible. A steady stream
// of new captures must not indefinitely postpone due retries.
export function selectDueBrowserMetadataJobs(database, adapters, now, { fcacPriority = false, interactiveOnly = false, priorityTime = Date.now() } = {}) {
  if (!adapters.length) return [];
  const condition = adapters.map(() => '(q.provider = ? AND q.objective = ?)').join(' OR ');
  const params = adapters.flatMap(({ provider, objective }) => [provider, objective]);
  const active = "EXISTS (SELECT 1 FROM fcac_requests r WHERE r.video_id=q.video_id AND r.status='running' " +
    "AND (r.mode='active' OR EXISTS (SELECT 1 FROM fcac_requests a WHERE a.video_id=r.video_id " +
    "AND a.mode='active' AND a.status='queued' AND a.due_at<=? AND a.expires_at>?)))";
  const priority = "CASE WHEN EXISTS (SELECT 1 FROM fcac_requests f WHERE f.video_id=q.video_id " +
    "AND f.status='running' AND f.mode='active') THEN 0 WHEN EXISTS (SELECT 1 FROM fcac_requests f " +
    "WHERE f.video_id=q.video_id AND f.status='running') THEN 1 ELSE 2 END,";
  return database.prepare(`SELECT q.video_id AS videoId, q.provider, q.objective,
      q.source_url AS sourceUrl,
      CASE WHEN q.status = 'retry' AND q.next_attempt_at <> ''
        THEN q.next_attempt_at ELSE q.updated_at END AS queuedAt,
      q.updated_at AS requestedAt, v.title, x.source_id AS sourceId
    FROM browser_metadata_capture_queue q
    JOIN videos v ON v.video_id = q.video_id
    JOIN external_media_sources x ON x.video_id = q.video_id AND x.provider = q.provider
    WHERE (${condition})
      AND (q.status = 'queued' OR (q.status = 'retry' AND (q.next_attempt_at = '' OR q.next_attempt_at <= ?)))
    ${interactiveOnly ? 'AND ' + active : ''}
    ORDER BY ${fcacPriority ? priority : ''} queuedAt ASC, q.video_id ASC LIMIT 100`)
    .all(...params, now, ...(interactiveOnly ? [priorityTime, priorityTime] : []));
}
