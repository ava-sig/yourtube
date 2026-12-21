(() => {
  let state = null;
  let notice = null;
  let dismissal;
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(syncStack) : null;
  function syncStack() {
    if (notice?.isConnected) {
      document.body.style.setProperty('--notice-stack-base', `${Math.ceil(notice.getBoundingClientRect().bottom) + 8}px`);
    } else document.body.style.removeProperty('--notice-stack-base');
    window.dispatchEvent(new Event('yourtube-notice-stack-change'));
  }
  function observe(reachable) {
    if (typeof reachable !== 'boolean' || reachable === state) return;
    const previous = state;
    state = reachable;
    clearTimeout(dismissal);
    if (reachable && previous !== false) return;
    if (!notice?.isConnected) {
      notice = document.createElement('section');
      notice.className = 'connection-notice';
      notice.setAttribute('role', 'status');
      notice.setAttribute('aria-live', 'polite');
      document.body.append(notice);
      resizeObserver?.observe(notice);
    }
    notice.dataset.state = reachable ? 'restored' : 'offline';
    const mark = document.createElement('span');
    mark.className = 'connection-notice-mark';
    mark.setAttribute('aria-hidden', 'true');
    mark.textContent = reachable ? '✓' : '⋯';
    const copy = document.createElement('span');
    copy.className = 'connection-notice-copy';
    const title = document.createElement('strong');
    title.textContent = reachable ? 'Server connection restored' : 'Local server disconnected';
    const detail = document.createElement('small');
    detail.textContent = reachable ? 'YourTube is connected again.' : 'Reconnecting automatically when the server returns.';
    copy.append(title, detail);
    const track = document.createElement('span');
    track.className = 'connection-notice-track';
    track.setAttribute('aria-hidden', 'true');
    const dot = document.createElement('i');
    track.append(dot);
    notice.replaceChildren(mark, copy, track);
    syncStack();
    if (reachable) dismissal = setTimeout(() => {
      if (notice) resizeObserver?.unobserve(notice);
      notice?.remove();
      notice = null;
      syncStack();
    }, 4000);
  }
  window.addEventListener('yourtube-connection-observed', event => observe(event.detail?.reachable));
  window.addEventListener('yourtube-local-status', event => {
    if (event.detail?.kind === 'connection') observe(event.detail.value?.reachable);
  });
})();
