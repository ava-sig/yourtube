const count = value => Number.isFinite(Number(value)) && Number(value) >= 0
  ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Number(value))) : 0;

export const isCaptureUuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));

export function xCaptureMetrics(previous = {}, incoming = {}, { newReplies = 0, repeatedReplies = 0, discardedReplies = 0, checkpoint = false } = {}) {
  const observed = Math.max(count(previous.observedReplies), count(incoming.observedReplies));
  const expected = incoming.expectedReplies == null ? previous.expectedReplies ?? null : count(incoming.expectedReplies);
  return {
    observedReplies: observed,
    knownRepliesObserved: Math.max(count(previous.knownRepliesObserved), count(incoming.knownRepliesObserved)),
    lastBranchId: /^\d+$/.test(String(incoming.lastBranchId || '')) ? String(incoming.lastBranchId) : previous.lastBranchId || '',
    expectedReplies: expected,
    newRepliesSaved: count(previous.newRepliesSaved) + count(newReplies),
    repeatedRepliesSubmitted: count(previous.repeatedRepliesSubmitted) + count(repeatedReplies),
    discardedReplies: count(previous.discardedReplies) + count(discardedReplies),
    checkpoints: count(previous.checkpoints) + (checkpoint ? 1 : 0),
    elapsedMs: Math.max(count(previous.elapsedMs), count(incoming.elapsedMs)),
    scrollSteps: Math.max(count(previous.scrollSteps), count(incoming.scrollSteps)),
    idleRounds: Math.max(count(previous.idleRounds), count(incoming.idleRounds)),
    stopReason: String(incoming.stopReason || previous.stopReason || '').slice(0, 80)
  };
}

export function summarizeCaptureMetrics(captures) {
  const total = { attempts: captures.length, running: 0, interrupted: 0, observedReplies: 0, knownRepliesObserved: 0,
    newRepliesSaved: 0, repeatedRepliesSubmitted: 0, discardedReplies: 0, checkpoints: 0, elapsedMs: 0, scrollSteps: 0, idleRounds: 0 };
  for (const capture of captures) {
    if (capture.outcome === 'running') total.running += 1;
    if (capture.outcome === 'interrupted') total.interrupted += 1;
    for (const key of ['observedReplies', 'knownRepliesObserved', 'newRepliesSaved', 'repeatedRepliesSubmitted', 'discardedReplies', 'checkpoints', 'elapsedMs', 'scrollSteps', 'idleRounds']) {
      total[key] += count(capture.metrics?.[key]);
    }
  }
  return total;
}

// Keep the window size and measurement coverage visible alongside rates.
// Checkpoints can be incomplete, especially for interrupted or running attempts.
export function summarizeCaptureWindow(captures) {
  const totals = summarizeCaptureMetrics(captures);
  const outcomes = {};
  const stopReasons = {};
  let withMetrics = 0;
  let withKnownExpectedReplies = 0;
  let withNewReplies = 0;
  for (const { outcome, metrics = {} } of captures) {
    outcomes[outcome || 'unknown'] = (outcomes[outcome || 'unknown'] || 0) + 1;
    const reason = metrics.stopReason || '(unreported)';
    stopReasons[reason] = (stopReasons[reason] || 0) + 1;
    if (Object.keys(metrics).length) withMetrics += 1;
    if (metrics.expectedReplies != null) withKnownExpectedReplies += 1;
    if (count(metrics.newRepliesSaved)) withNewReplies += 1;
  }
  const perAttempt = value => totals.attempts ? Number((value / totals.attempts).toFixed(3)) : null;
  return {
    ...totals, outcomes, stopReasons, attemptsWithReportedMetrics: withMetrics,
    attemptsWithKnownExpectedReplies: withKnownExpectedReplies,
    attemptsWithNewReplies: withNewReplies,
    newRepliesPerAttempt: perAttempt(totals.newRepliesSaved),
    scrollStepsPerAttempt: perAttempt(totals.scrollSteps),
    attemptsWithNewRepliesFraction: perAttempt(withNewReplies)
  };
}
