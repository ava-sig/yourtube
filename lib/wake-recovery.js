// Timers are delayed during sleep and during long event-loop stalls. Treat
// either as an interruption, only for work already running before the gap.
export function createWakeGapDetector({ now = Date.now, thresholdMs = 120_000 } = {}) {
  let last = now();
  return function detectWakeGap() {
    const current = now();
    const previous = last;
    last = current;
    return current - previous >= thresholdMs ? { before: previous, now: current, gapMs: current - previous } : null;
  };
}

export function recoverBrowserCaptures(db, { before, now }) {
  return Number(db.prepare(`UPDATE browser_metadata_capture_queue SET status='queued', capture_id='',
    attempts=MAX(0, attempts-1), next_attempt_at='', updated_at=?,
    message='Browser capture interrupted by sleep; queued to resume.'
    WHERE status='capturing' AND updated_at<=?`).run(new Date(now).toISOString(), new Date(before).toISOString()).changes);
}
