// Order new work and retries by when they became eligible. A steady stream
// of new captures must not indefinitely postpone due retries.
export function selectDueBrowserMetadataJobs(database, adapters, now) {
  if (!adapters.length) return [];
  const condition = adapters.map(() => '(q.provider = ? AND q.objective = ?)').join(' OR ');
  const params = adapters.flatMap(({ provider, objective }) => [provider, objective]);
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
    ORDER BY queuedAt ASC, q.video_id ASC LIMIT 100`).all(...params, now);
}
