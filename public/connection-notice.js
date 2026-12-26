(() => {
  let state = null;
  let notice = null;
  let dismissal;
  function renderNotice(element, reachable) {
    element.className = 'connection-notice';
    element.setAttribute('role', 'status');
    element.setAttribute('aria-live', 'polite');
    element.dataset.state = reachable ? 'restored' : 'offline';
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
    track.append(document.createElement('i'));
    element.replaceChildren(mark, copy, track);
    return element;
  }
  window.yourtubeConnectionNotice = {
    create(reachable) { return renderNotice(document.createElement('section'), reachable); },
    getState() { return state; }
  };
  function mountNotice() {
    const target = document.querySelector('#notification-live-status');
    if (target && notice && !notice.isConnected) target.prepend(notice);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountNotice, { once: true });
  function dismissRestoredAfterViewing() {
    if (notice?.dataset.state !== 'restored') return;
    clearTimeout(dismissal);
    window.yourtubeNoticeCountdown?.start(notice, 4000);
    dismissal = setTimeout(() => {
      notice?.remove();
      notice = null;
    }, 4000);
  }
  window.addEventListener('yourtube-notification-menu', event => {
    if (event.detail?.open) dismissRestoredAfterViewing();
    else {
      clearTimeout(dismissal);
      window.yourtubeNoticeCountdown?.clear(notice);
    }
  });
  function observe(reachable) {
    if (typeof reachable !== 'boolean' || reachable === state) return;
    const previous = state;
    state = reachable;
    clearTimeout(dismissal);
    window.yourtubeNoticeCountdown?.clear(notice);
    if (reachable && previous !== false) return;
    if (!notice?.isConnected) {
      notice = document.createElement('section');
      notice.className = 'connection-notice';
      notice.setAttribute('role', 'status');
      notice.setAttribute('aria-live', 'polite');
      mountNotice();
    }
    renderNotice(notice, reachable);
    if (reachable && document.querySelector('.notification-bell[aria-expanded="true"]')) dismissRestoredAfterViewing();
  }
  window.addEventListener('yourtube-connection-observed', event => observe(event.detail?.reachable));
  window.addEventListener('yourtube-local-status', event => {
    if (event.detail?.kind === 'connection') observe(event.detail.value?.reachable);
  });
})();
