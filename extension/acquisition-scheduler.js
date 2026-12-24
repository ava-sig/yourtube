(() => {
  const MIN_ALARM_DELAY_MS = 30_000;
  const JOBS = Object.freeze([
    Object.freeze({ id: 'youtube-home', provider: 'youtube', label: 'YouTube homepage', intervalMs: 5 * 60_000, retryMs: 5 * 60_000, leaseMs: 4 * 60_000 }),
    Object.freeze({ id: 'yahoo-videos', provider: 'yahoo', label: 'Yahoo Finance Videos', intervalMs: 5 * 60_000, retryMs: 5 * 60_000, leaseMs: 4 * 60_000 }),
    Object.freeze({ id: 'yahoo-latest', provider: 'yahoo', label: 'Yahoo Finance Latest', intervalMs: 5 * 60_000, retryMs: 5 * 60_000, leaseMs: 4 * 60_000 }),
    Object.freeze({ id: 'x-trends', provider: 'x', label: 'X trending topics', intervalMs: 60 * 60_000, retryMs: 2 * 60_000, partialMaxMs: 8 * 60_000, leaseMs: 20 * 60_000 })
  ]);

  const isoAt = value => new Date(value).toISOString();
  const timeMs = value => {
    const time = Date.parse(value || '');
    return Number.isFinite(time) ? time : NaN;
  };

  function initialJob(definition, now, legacy = {}) {
    let nextRunAt = now;
    if (definition.id === 'x-trends') {
      const lastSuccess = timeMs(legacy.lastXTrendRunAt);
      const lastAttempt = timeMs(legacy.lastXTrendAttemptAt || legacy.lastXTrendRunAt);
      if (Number.isFinite(lastSuccess) && now - lastSuccess < definition.intervalMs) {
        nextRunAt = lastSuccess + definition.intervalMs;
      } else if (Number.isFinite(lastAttempt) && now - lastAttempt < definition.retryMs) {
        nextRunAt = lastAttempt + definition.retryMs;
      }
    }
    return {
      id: definition.id,
      provider: definition.provider,
      label: definition.label,
      status: 'scheduled',
      nextRunAt: isoAt(nextRunAt),
      lastAttemptAt: '',
      lastSuccessAt: '',
      acquisitionId: '',
      runId: '',
      attempts: 0,
      lastOutcome: '',
      lastMessage: ''
    };
  }

  function normalize(raw, now = Date.now(), legacy = {}) {
    const savedJobs = [1, 2].includes(raw?.version) && raw.jobs && typeof raw.jobs === 'object' ? raw.jobs : {};
    const jobs = {};
    for (const definition of JOBS) {
      const saved = savedJobs[definition.id];
      const initial = initialJob(definition, now, legacy);
      if (!saved || typeof saved !== 'object') {
        jobs[definition.id] = initial;
        continue;
      }
      const job = { ...initial, ...saved, id: definition.id, provider: definition.provider, label: definition.label };
      if (!['scheduled', 'retry', 'running', 'interrupted'].includes(job.status)) job.status = 'scheduled';
      if (!Number.isFinite(timeMs(job.nextRunAt))) job.nextRunAt = initial.nextRunAt;
      // Recalculate the persisted X deadline from the current hourly cadence.
      // Older extension versions stored much longer intervals in nextRunAt,
      // which otherwise survived this job definition change in local storage.
      if (definition.id === 'x-trends' && ['scheduled', 'retry'].includes(job.status)) {
        const successful = job.lastOutcome === 'success' || (!job.lastOutcome && Boolean(job.lastSuccessAt));
        const previousBase = successful ? job.lastSuccessAt : job.lastFinishedAt || job.lastAttemptAt || job.lastSuccessAt;
        const previousTime = timeMs(previousBase);
        const delay = job.lastOutcome === 'partial'
          ? job.partialContinuation && definition.id === 'x-trends' ? MIN_ALARM_DELAY_MS
            : Math.min(definition.partialMaxMs || definition.intervalMs, Math.max(definition.retryMs, Number(job.partialRetryMs) || definition.retryMs))
          : successful || job.status !== 'retry' ? definition.intervalMs : definition.retryMs;
        const expectedRunAt = Number.isFinite(previousTime) ? previousTime + delay : now + delay;
        const currentRunAt = timeMs(job.nextRunAt);
        if (!Number.isFinite(currentRunAt) || currentRunAt > expectedRunAt) job.nextRunAt = isoAt(expectedRunAt);
      }
      if (job.status === 'running' && !Number.isFinite(timeMs(job.lastAttemptAt))) {
        job.lastAttemptAt = isoAt(now - definition.leaseMs);
        job.nextRunAt = job.lastAttemptAt;
      }
      job.attempts = Math.max(0, Math.floor(Number(job.attempts) || 0));
      jobs[definition.id] = job;
    }
    return { version: 2, updatedAt: raw?.updatedAt || '', jobs };
  }

  function reconcile(raw, now = Date.now(), { enabled = true, online = true, legacy = {}, forceInterrupted = false } = {}) {
    const schedule = normalize(raw, now, legacy);
    const dueJobs = [];
    const interruptedJobs = [];
    let nextAlarmAt = null;
    for (const definition of JOBS) {
      const job = schedule.jobs[definition.id];
      let nextAt = timeMs(job.nextRunAt);
      if (job.status === 'running') {
        const startedAt = timeMs(job.lastAttemptAt);
        if (forceInterrupted || Number.isFinite(startedAt) && now - startedAt >= definition.leaseMs) {
          interruptedJobs.push({ id: job.id, provider: job.provider, acquisitionId: job.acquisitionId, runId: job.runId, lastAttemptAt: job.lastAttemptAt });
          job.status = 'interrupted';
          job.lastOutcome = 'interrupted';
          job.lastMessage = 'The worker stopped before this acquisition reported an outcome; it is ready to reconcile.';
          job.nextRunAt = isoAt(now);
          nextAt = now;
        } else {
          nextAt = Number.isFinite(startedAt) ? startedAt + definition.leaseMs : now + definition.leaseMs;
          job.nextRunAt = isoAt(nextAt);
        }
      }
      if (enabled && online && job.status !== 'running' && Number.isFinite(nextAt) && nextAt <= now) dueJobs.push(definition);
      if (enabled && online && Number.isFinite(nextAt) && (nextAlarmAt === null || nextAt < nextAlarmAt)) nextAlarmAt = nextAt;
    }
    schedule.updatedAt = isoAt(now);
    return { schedule, dueJobs, interruptedJobs, nextAlarmAt, paused: !enabled || !online };
  }

  function markStarted(raw, jobId, { acquisitionId, runId, now = Date.now() } = {}) {
    const schedule = normalize(raw, now);
    const definition = JOBS.find(job => job.id === jobId);
    if (!definition) return schedule;
    const job = schedule.jobs[jobId];
    job.status = 'running';
    job.lastAttemptAt = isoAt(now);
    job.nextRunAt = isoAt(now + definition.leaseMs);
    job.acquisitionId = acquisitionId || '';
    job.runId = runId || '';
    job.attempts = (Number(job.attempts) || 0) + 1;
    job.lastMessage = '';
    schedule.updatedAt = isoAt(now);
    return schedule;
  }

  function markFinished(raw, jobId, { success = false, partial = false, continuation = false, message = '', now = Date.now() } = {}) {
    const schedule = normalize(raw, now);
    const definition = JOBS.find(job => job.id === jobId);
    if (!definition) return schedule;
    const job = schedule.jobs[jobId];
    const partialContinuation = partial && continuation && jobId === 'x-trends';
    const partialStreak = partialContinuation ? 0 : partial ? Math.min(3, (Number(job.partialStreak) || 0) + 1) : 0;
    const interval = partialContinuation ? MIN_ALARM_DELAY_MS : partial ? Math.min(definition.partialMaxMs || definition.intervalMs, definition.retryMs * 2 ** (partialStreak - 1))
      : success ? definition.intervalMs : definition.retryMs;
    job.partialContinuation = partialContinuation;
    job.partialStreak = partialStreak;
    job.partialRetryMs = partial ? interval : 0;
    job.status = success && !partial ? 'scheduled' : 'retry';
    job.lastOutcome = partial ? 'partial' : success ? 'success' : 'failure';
    job.lastFinishedAt = isoAt(now);
    job.lastMessage = String(message || '').slice(0, 400);
    if (success && !partial) job.lastSuccessAt = isoAt(now);
    job.nextRunAt = isoAt(now + interval);
    schedule.updatedAt = isoAt(now);
    return schedule;
  }

  function summary(raw, now = Date.now()) {
    const schedule = normalize(raw, now);
    return JOBS.map(definition => {
      const job = schedule.jobs[definition.id];
      const next = timeMs(job.nextRunAt);
      return {
        id: job.id,
        provider: job.provider,
        label: job.label,
        status: job.status,
        nextRunAt: job.nextRunAt,
        dueInMs: Number.isFinite(next) ? Math.max(0, next - now) : null,
        lastAttemptAt: job.lastAttemptAt,
        lastSuccessAt: job.lastSuccessAt,
        acquisitionId: job.acquisitionId,
        runId: job.runId,
        lastOutcome: job.lastOutcome,
        lastMessage: job.lastMessage
      };
    });
  }

  globalThis.YourTubeAcquisitionScheduler = Object.freeze({ JOBS, normalize, reconcile, markStarted, markFinished, summary, minAlarmDelayMs: MIN_ALARM_DELAY_MS });
})();
