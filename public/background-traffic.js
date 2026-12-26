(() => {
  const storageKey = 'yourtube-background-traffic-paused-v1';
  const cooldownsKey = `${storageKey}:cooldowns`;
  const eventName = 'yourtube-background-traffic-change';
  const localStatusPrefix = 'yourtube-local-status-v1:';
  const localStatusEvent = 'yourtube-local-status';
  const globalLockName = 'yourtube-background-poll-lane-v1';
  const tabId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const schedules = new Map();
  const inFlight = new Map();
  const recentResults = new Map();
  let paused = false;
  let pumpTimer = null;
  let pumpRunning = false;
  let connectionReachable = true;
  let connectionCheck = null;
  let connectionEvidence = 0;

  try { paused = localStorage.getItem(storageKey) === 'true'; } catch {}

  const jitter = maximum => Math.floor(Math.random() * Math.max(1, maximum + 1));
  const readTimestamp = key => {
    try {
      const stored = JSON.parse(localStorage.getItem(cooldownsKey) || '{}');
      const values = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
      return Number(values?.[key]) || 0;
    } catch { return 0; }
  };
  const writeTimestamp = (key, value) => {
    try {
      const stored = JSON.parse(localStorage.getItem(cooldownsKey) || '{}');
      const values = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
      values[key] = value;
      const entries = Object.entries(values).sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 100);
      localStorage.setItem(cooldownsKey, JSON.stringify(Object.fromEntries(entries)));
    } catch {}
  };
  const rememberResult = (key, result) => {
    recentResults.delete(key);
    recentResults.set(key, result);
    while (recentResults.size > 40) recentResults.delete(recentResults.keys().next().value);
  };
  const publish = source => {
    window.dispatchEvent(new CustomEvent(eventName, { detail: { paused, source } }));
  };

  function isVisible() {
    return document.visibilityState !== 'hidden';
  }

  function scheduleEnabled(task) {
    if (!task.active || paused || !isVisible()) return false;
    try { return typeof task.enabled === 'function' ? Boolean(task.enabled()) : Boolean(task.enabled); }
    catch { return false; }
  }

  function armPump() {
    clearTimeout(pumpTimer);
    pumpTimer = null;
    if (pumpRunning || paused || !isVisible()) return;
    const now = Date.now();
    const next = [...schedules.values()]
      .filter(scheduleEnabled)
      .reduce((earliest, task) => Math.min(earliest, task.nextAt), Infinity);
    if (!Number.isFinite(next)) return;
    pumpTimer = setTimeout(() => { void pump(); }, Math.max(0, next - now));
  }

  function reconcileSchedules(baseDelay = 900) {
    const now = Date.now();
    let position = 0;
    for (const task of [...schedules.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      const eligible = scheduleEnabled(task);
      if (eligible && !task.eligible) {
        task.nextAt = now + Math.max(0, task.resumeDelayMs ?? baseDelay) + position * 350 + jitter(300);
        position += 1;
      }
      task.eligible = eligible;
    }
    armPump();
  }

  async function withFallbackLease(callback) {
    const leaseKey = `${storageKey}:poll-lane-lease`;
    try {
      const probeKey = `${storageKey}:storage-probe`;
      localStorage.setItem(probeKey, '1');
      localStorage.removeItem(probeKey);
    } catch {
      return callback();
    }
    const now = Date.now();
    let current = null;
    try { current = JSON.parse(localStorage.getItem(leaseKey) || 'null'); } catch {}
    if (current?.owner && current.owner !== tabId && Number(current.expiresAt) > now) {
      return { status: 'skipped', reason: 'another-tab' };
    }
    const lease = { owner: tabId, expiresAt: now + 45_000 };
    try { localStorage.setItem(leaseKey, JSON.stringify(lease)); } catch {}
    try { current = JSON.parse(localStorage.getItem(leaseKey) || 'null'); } catch { current = null; }
    if (current?.owner !== tabId) return { status: 'skipped', reason: 'another-tab' };
    const heartbeat = setInterval(() => {
      try {
        const currentLease = JSON.parse(localStorage.getItem(leaseKey) || 'null');
        if (currentLease?.owner === tabId) {
          localStorage.setItem(leaseKey, JSON.stringify({ owner: tabId, expiresAt: Date.now() + 45_000 }));
        }
      } catch {}
    }, 15_000);
    try { return await callback(); }
    finally {
      clearInterval(heartbeat);
      try {
        const latest = JSON.parse(localStorage.getItem(leaseKey) || 'null');
        if (latest?.owner === tabId) localStorage.removeItem(leaseKey);
      } catch {}
    }
  }

  async function withGlobalPollLane(callback) {
    if (navigator.locks?.request) {
      try {
        return await navigator.locks.request(globalLockName, { mode: 'exclusive', ifAvailable: true }, lock => {
          if (!lock) return { status: 'skipped', reason: 'poll-lane-busy' };
          return callback();
        });
      } catch {
        // Older browsers fall through to a best-effort localStorage lease.
      }
    }
    return withFallbackLease(callback);
  }

  function run(key, callback, { background = true, cooldownMs = 0, force = false } = {}) {
    const pollKey = String(key || 'unnamed-poll');
    if (typeof callback !== 'function') return Promise.resolve({ status: 'skipped', reason: 'missing-callback' });
    if (background && (paused || !isVisible())) return Promise.resolve({ status: 'skipped', reason: paused ? 'paused' : 'hidden' });
    if (inFlight.has(pollKey)) return inFlight.get(pollKey);

    const operation = withGlobalPollLane(async () => {
      if (background && (paused || !isVisible())) return { status: 'skipped', reason: paused ? 'paused' : 'hidden' };
      const now = Date.now();
      const lastRun = readTimestamp(pollKey);
      if (!force && cooldownMs > 0 && lastRun && now - lastRun < cooldownMs) {
        return { status: 'skipped', reason: 'cooldown', retryAfterMs: cooldownMs - (now - lastRun) };
      }
      writeTimestamp(pollKey, now);
      try {
        const value = await callback();
        rememberResult(pollKey, { at: Date.now(), status: 'ran' });
        return { status: 'ran', value };
      } catch (error) {
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
          const reason = error.name === 'TimeoutError' ? 'timeout' : 'aborted';
          rememberResult(pollKey, { at: Date.now(), status: 'failed', reason });
          return { status: 'failed', reason, error };
        }
        rememberResult(pollKey, { at: Date.now(), status: 'failed', message: String(error?.message || error) });
        console.warn(`[YourTube background poll] ${pollKey} failed`, error);
        return { status: 'failed', error };
      }
    }).catch(error => {
      rememberResult(pollKey, { at: Date.now(), status: 'failed', message: String(error?.message || error) });
      console.warn(`[YourTube background poll] ${pollKey} could not enter the shared lane`, error);
      return { status: 'failed', error };
    }).then(result => {
      if (result?.status === 'skipped') rememberResult(pollKey, {
        at: Date.now(), status: 'skipped', reason: result.reason, retryAfterMs: result.retryAfterMs
      });
      return result;
    });
    inFlight.set(pollKey, operation);
    const cleanup = () => {
      if (inFlight.get(pollKey) === operation) inFlight.delete(pollKey);
    };
    operation.then(cleanup, cleanup);
    return operation;
  }

  async function pump() {
    pumpTimer = null;
    if (pumpRunning || paused || !isVisible()) return;
    const now = Date.now();
    const task = [...schedules.values()]
      .filter(scheduleEnabled)
      .filter(candidate => candidate.nextAt <= now)
      .sort((a, b) => a.nextAt - b.nextAt || a.id.localeCompare(b.id))[0];
    if (!task) { armPump(); return; }

    pumpRunning = true;
    try {
      const result = await run(task.key, task.callback, { background: true, cooldownMs: task.cooldownMs });
      if (result.status === 'skipped' && ['poll-lane-busy', 'another-tab'].includes(result.reason)) {
        task.nextAt = Date.now() + 900 + jitter(600);
      } else if (result.status === 'skipped' && result.reason === 'cooldown') {
        task.nextAt = Date.now() + Math.max(250, Number(result.retryAfterMs) || 500) + jitter(250);
      } else if (result.status === 'failed' && ['aborted', 'timeout'].includes(result.reason)) {
        task.nextAt = Date.now() + Math.max(5000, task.intervalMs) + jitter(500);
      }
    } finally {
      if (task.active && task.nextAt <= Date.now()) task.nextAt = Date.now() + task.intervalMs + jitter(Math.min(700, Math.round(task.intervalMs * 0.08)));
      pumpRunning = false;
      armPump();
    }
  }

  function schedule(id, callback, {
    key = id,
    intervalMs,
    cooldownMs = intervalMs,
    enabled = true,
    initialDelayMs = intervalMs,
    resumeDelayMs = 900
  } = {}) {
    const scheduleId = String(id || key || 'unnamed-schedule');
    const every = Math.max(250, Number(intervalMs) || 1000);
    let task = schedules.get(scheduleId);
    if (task) {
      task.key = String(key || scheduleId);
      task.callback = callback;
      task.intervalMs = every;
      task.cooldownMs = Math.max(0, Number(cooldownMs) || 0);
      task.enabled = enabled;
      task.resumeDelayMs = Math.max(0, Number(resumeDelayMs) || 0);
    } else {
      task = {
        id: scheduleId,
        key: String(key || scheduleId),
        callback,
        intervalMs: every,
        cooldownMs: Math.max(0, Number(cooldownMs) || 0),
        enabled,
        resumeDelayMs: Math.max(0, Number(resumeDelayMs) || 0),
        nextAt: Date.now() + Math.max(0, Number(initialDelayMs) || every) + jitter(300),
        eligible: false,
        active: true
      };
      schedules.set(scheduleId, task);
      task.eligible = scheduleEnabled(task);
    }
    reconcileSchedules();
    return {
      sync() { task.nextAt = Math.min(task.nextAt, Date.now() + jitter(250)); armPump(); },
      setEnabled(value) {
        task.enabled = value;
        reconcileSchedules();
      },
      cancel() { cancel(scheduleId); }
    };
  }

  function cancel(id) {
    const task = schedules.get(String(id));
    if (!task) return false;
    task.active = false;
    schedules.delete(String(id));
    armPump();
    return true;
  }

  function publishLocalStatus(kind, value) {
    if (kind === 'connection') window.dispatchEvent(new CustomEvent('yourtube-connection-observed', { detail: value }));
    // Shared polling may run in a different tab. Publish changes so every
    // visible tab can update its own UI without running duplicate polls.
    try {
      const key = localStatusPrefix + kind;
      const serialized = JSON.stringify(value);
      if (localStorage.getItem(key) !== serialized) localStorage.setItem(key, serialized);
    } catch {}
  }

  function markConnection(reachable) {
    if (reachable === true) connectionEvidence++;
    if (typeof reachable !== 'boolean' || reachable === connectionReachable) return;
    connectionReachable = reachable;
    publishLocalStatus('connection', { reachable });
  }

  // A slow application request is not evidence that the server is down.
  // Confirm with the lightweight health endpoint, sharing one probe sequence
  // between callers in this tab.
  function checkConnection() {
    if (connectionCheck) return connectionCheck;
    const evidence = connectionEvidence;
    connectionCheck = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, attempt * 750));
        try {
          const response = await fetch('/healthz', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
          if (response.ok && (await response.text()).trim() === 'ok') { markConnection(true); return true; }
        } catch {}
      }
      if (evidence !== connectionEvidence) return true;
      markConnection(false);
      return false;
    })().finally(() => { connectionCheck = null; });
    return connectionCheck;
  }

  const controller = {
    storageKey,
    publishLocalStatus,
    markConnection,
    checkConnection,
    get paused() { return paused; },
    setPaused(value) {
      const nextPaused = Boolean(value);
      if (paused === nextPaused) return paused;
      paused = nextPaused;
      try { localStorage.setItem(storageKey, String(paused)); } catch {}
      publish('local');
      reconcileSchedules();
      return paused;
    },
    run,
    schedule,
    cancel,
    snapshot() {
      const now = Date.now();
      return {
        paused,
        visible: isVisible(),
        pollLane: pumpRunning ? 'busy' : 'idle',
        schedules: [...schedules.values()].map(task => ({
          id: task.id,
          key: task.key,
          enabled: scheduleEnabled(task),
          eligible: Boolean(task.eligible),
          nextInMs: Math.max(0, task.nextAt - now),
          cooldownRemainingMs: Math.max(0, task.cooldownMs - (now - readTimestamp(task.key))),
          intervalMs: task.intervalMs
        })),
        inFlight: [...inFlight.keys()],
        recent: [...recentResults.entries()].slice(-20).map(([key, result]) => ({ key, ...result }))
      };
    }
  };

  window.yourtubeBackgroundTraffic = controller;
  window.addEventListener('storage', event => {
    if (event.key?.startsWith(localStatusPrefix) && event.newValue) {
      try {
        const value = JSON.parse(event.newValue);
        if (event.key === localStatusPrefix + 'connection' && typeof value?.reachable === 'boolean') {
          // Another tab's request may have failed while this tab is healthy.
          // Verify from this tab before showing a connection transition.
          void checkConnection();
          return;
        }
        window.dispatchEvent(new CustomEvent(localStatusEvent, {
          detail: { kind: event.key.slice(localStatusPrefix.length), value }
        }));
      } catch {}
      return;
    }
    if (event.key !== storageKey) return;
    paused = event.newValue === 'true';
    publish('storage');
    reconcileSchedules();
  });
  document.addEventListener('visibilitychange', () => {
    reconcileSchedules(300);
  });
  window.addEventListener('yourtube-route-change', () => {
    // Route transitions only activate/deactivate newly eligible work. Never
    // restart the cadence of polls that were already eligible: Shorts video
    // navigation changes the route on every swipe.
    reconcileSchedules(500);
  });
})();
