(() => {
  const key = 'yourtube-shorts-deferred-session-v2';
  let pending = null;
  let generation = 0;
  let running = false;
  let online = true;
  let timer;
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (Array.isArray(saved)) pending = [...new Set(saved.filter(id => /^[A-Za-z0-9_-]{11}$/.test(id)))].slice(0, 15);
  } catch {}
  function persist() {
    try { sessionStorage.setItem(key, JSON.stringify(pending)); } catch {}
  }
  function schedule() {
    clearTimeout(timer);
    if (online && !window.yourtubeBackgroundTraffic?.paused && pending?.length) timer = setTimeout(drain, 15000);
  }
  async function drain() {
    if (running || !online || !pending?.length || window.yourtubeBackgroundTraffic?.paused) return;
    const current = generation;
    running = true;
    try {
      while (current === generation && online && pending.length && !window.yourtubeBackgroundTraffic?.paused) {
        const ids = pending.slice(0, 5);
        const response = await fetch('/api/shorts/download-batch', { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids, retryDeferred: true }) });
        if (!response.ok) {
          if (response.status === 409) {
            const state = await response.json().catch(() => ({}));
            if (['offline', 'preparing'].includes(state.mode)) online = false;
          }
          break;
        }
        if (current !== generation) return;
        pending = pending.slice(ids.length);
        persist();
      }
    } catch {
      // Keep the remaining IDs for the next attempt.
    } finally {
      running = false;
      if (current === generation) schedule();
      else if (pending?.length) void drain();
    }
  }
  window.yourtubeResetDeferredShortsSession = () => {
    generation += 1;
    pending = null;
    clearTimeout(timer);
    try { sessionStorage.removeItem(key); } catch {}
  };
  window.yourtubeRetryDeferredShorts = items => {
    if (window.yourtubeBackgroundTraffic?.paused || !Array.isArray(items) || !items.length) return;
    if (pending === null) {
      pending = [...new Set(items.filter(item => item.deferredFromShorts && item.retryStatus === 'paused').map(item => item.id))].slice(0, 15);
      persist();
    }
    void drain();
  };
  window.addEventListener('yourtube-background-traffic-change', event => {
    if (event.detail?.paused) clearTimeout(timer);
    else void drain();
  });
  window.addEventListener('message', event => {
    if (event.source !== window || event.data?.type !== 'yourtube:mode-change') return;
    online = event.data.mode === 'online';
    if (!online) clearTimeout(timer);
    else void drain();
  });
})();
