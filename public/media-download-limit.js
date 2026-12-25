(() => {
  const options = new Set([5, 10, 20, 30]);
  const storageKey = 'yourtube-media-download-limit';
  let limit = null;
  let busy = false;
  let message = '';

  function render() {
    document.querySelectorAll('[data-media-download-limit]').forEach(panel => {
      panel.querySelectorAll('[data-download-limit]').forEach(button => {
        button.disabled = busy || limit === null;
        button.setAttribute('aria-pressed', String(Number(button.dataset.downloadLimit) === limit));
      });
      panel.querySelector('.media-download-limit-message').textContent = message;
    });
  }

  async function update(next) {
    if (busy) return;
    busy = true;
    message = '';
    render();
    try {
      const response = await fetch('/api/media-download-limit', next === undefined
        ? { cache: 'no-store' }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ limit: next }) });
      const result = await response.json();
      if (!response.ok || !options.has(result.limit)) throw new Error(result.error || 'Could not load the download limit.');
      limit = result.limit;
      if (next !== undefined) {
        try { localStorage.setItem(storageKey, `${limit}:${Date.now()}`); } catch {}
      }
    } catch (error) {
      message = error.message || 'Could not update the download limit.';
    } finally {
      busy = false;
      render();
    }
  }

  document.addEventListener('click', event => {
    const button = event.target.closest('[data-download-limit]');
    if (button && !button.disabled) {
      const next = Number(button.dataset.downloadLimit);
      if (options.has(next) && next !== limit) void update(next);
    } else if (event.target.closest('[data-header-settings-trigger]')) {
      void update();
    }
  });
  window.addEventListener('storage', event => { if (event.key === storageKey) void update(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => void update(), { once: true });
  else void update();
})();
