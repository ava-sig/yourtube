// A provider retry is durable background work. It is not an in-flight request.
export function xCommentCaptureState(capture, { online, now = Date.now(), leaseValid = true } = {}) {
  const updated = Date.parse(capture?.updatedAt || '');
  const fresh = Number.isFinite(updated) && now - updated < 10 * 60_000;
  const inFlight = Boolean(online && fresh && leaseValid && ['queued', 'capturing'].includes(capture?.status));
  return {
    inFlight,
    status: inFlight ? 'loading' : 'unavailable',
    captureStatus: capture?.status || '',
    nextAttemptAt: capture?.nextAttemptAt || ''
  };
}

// Close audits whose browser claim no longer exists. Keep saved checkpoints
// and their origin links intact so a later capture can resume them.
export function recoverOrphanBrowserAudits(db, finishAudit) {
  const rows = db.prepare(`SELECT a.capture_id AS captureId FROM browser_capture_audit a
    WHERE a.outcome='running' AND NOT EXISTS (
      SELECT 1 FROM browser_metadata_capture_queue q
      WHERE q.capture_id=a.capture_id AND q.status='capturing')`).all();
  for (const row of rows) finishAudit(row.captureId, 'interrupted', 'orphaned-capture');
  return rows.length;
}

// Release only the browser claim belonging to this lease. A newer claim must
// remain untouched if an older worker finishes late.
export function releaseBrowserCaptureLease(db, row, { now = Date.now(), finishAudit, record }) {
  if (!row.running_token) return;
  const captures = db.prepare(`SELECT video_id AS videoId, provider, objective, capture_id AS captureId
    FROM browser_metadata_capture_queue WHERE fcac_token=? AND status IN ('queued','capturing')`)
    .all(row.running_token);
  const at = new Date(now).toISOString();
  const retryAt = new Date(now + 5 * 60_000).toISOString();
  for (const capture of captures) {
    if (capture.captureId) finishAudit(capture.captureId, 'interrupted', 'fcac-lease-expired');
    db.prepare(`UPDATE browser_metadata_capture_queue SET status='retry', capture_id='', fcac_token='',
      next_attempt_at=?, message='Interactive capture lease expired; background retry scheduled.', updated_at=?
      WHERE video_id=? AND provider=? AND objective=? AND fcac_token=?`)
      .run(retryAt, at, capture.videoId, capture.provider, capture.objective, row.running_token);
    record({ action: 'metadata.capture_retry_scheduled', entityType: 'video', entityId: capture.videoId,
      outcome: 'retry', reasonCode: 'fcac-lease-expired', sourceComponent: `metadata-adapter.${capture.provider}`,
      ruleId: 'browser-metadata-recovery-v1', evidence: 'Interactive lease expired; browser capture requeued.',
      details: { provider: capture.provider, objective: capture.objective, requestId: row.request_id,
        captureId: capture.captureId || '', retryAt } });
  }
}
