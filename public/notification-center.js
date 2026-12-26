(() => {
  // The caller supplies the same duration used by its dismissal timer.
  window.yourtubeNoticeCountdown = {
    start(element, duration) {
      if (!element) return;
      this.clear(element);
      if (!(duration > 0)) return;
      element.style.setProperty('--notice-countdown-duration', `${duration}ms`);
      void element.offsetWidth;
      element.classList.add('has-notice-countdown');
    },
    clear(element) {
      if (!element) return;
      element.classList.remove('has-notice-countdown');
      element.style.removeProperty('--notice-countdown-duration');
    }
  };
  const rateLimitClocks = new WeakMap();
  window.yourtubeRateLimitClock = {
    update(element, limit) {
      if (!element) return;
      this.stop(element);
      const end = Date.parse(limit?.until || '');
      const start = Date.parse(limit?.startedAt || '');
      if (!Number.isFinite(end)) { element.replaceChildren(); return; }
      element.setAttribute('aria-live', 'off');
      const remaining = document.createElement('strong');
      const range = document.createElement('small');
      const formatTime = value => new Intl.DateTimeFormat(undefined, {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
      }).format(new Date(value));
      range.textContent = Number.isFinite(start) ? `Started ${formatTime(start)} · Ends ${formatTime(end)}` : `Ends ${formatTime(end)}`;
      element.replaceChildren(remaining, range);
      const tick = () => {
        const seconds = Math.max(0, Math.ceil((end - Date.now()) / 1000));
        const minutes = Math.floor(seconds / 60);
        const clock = `${String(minutes % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
        remaining.textContent = seconds ? `Pause ends in ${minutes >= 60 ? Math.floor(minutes / 60) + ':' : ''}${clock}` : 'Pause ended · checking status';
        if (!seconds) this.stop(element);
      };
      rateLimitClocks.set(element, setInterval(() => {
        if (!element.isConnected) { this.stop(element); return; }
        tick();
      }, 1000));
      tick();
    },
    stop(element) {
      if (!element) return;
      clearInterval(rateLimitClocks.get(element));
      rateLimitClocks.delete(element);
    }
  };
  const storageKey = 'yourtube-notification-center-v1';
  const limit = 100;
  let items = [];
  let host, trigger, panel, list, count;
  let open = false;
  const read = () => {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) || '[]');
      return Array.isArray(value) ? value.filter(item => item && typeof item.id === 'string').slice(0, limit) : [];
    } catch { return items; }
  };
  const save = (refresh = true) => {
    try { localStorage.setItem(storageKey, JSON.stringify(items)); } catch {}
    if (refresh) render();
  };
  const safeLink = value => {
    const text = String(value || '');
    return /^(?:\/shorts\/[A-Za-z0-9_-]{11}\?yourtubeShortsSelection=direct|\/watch\/[A-Za-z0-9_-]{11}|\/\?view=status|\/downloads)$/.test(text) ? text : '';
  };
  function record(value) {
    if (!value || !value.title) return;
    const title = String(value.title).slice(0, 180);
    const detail = String(value.detail || '').slice(0, 500);
    const id = String(value.id || `${value.tone || 'info'}:${title}:${detail}`).slice(0, 800);
    const previous = items.find(item => item.id === id);
    if (previous && previous.title === title && previous.detail === detail && previous.href === safeLink(value.href)) {
      // Repeated status polls must not make an already-read notification unread.
      if (value.id || Date.now() - previous.time < 60000) return;
    }
    const entry = { id, title, detail, href: safeLink(value.href),
      tone: ['success', 'warning', 'error', 'info'].includes(value.tone) ? value.tone : 'info',
      time: Date.now(), read: false };
    items = [entry, ...items.filter(item => item.id !== id)].slice(0, limit);
    save();
  }
  function setOpen(next, focus = false) {
    if (!panel) return;
    open = next;
    panel.hidden = !next;
    trigger.setAttribute('aria-expanded', String(next));
    window.dispatchEvent(new CustomEvent('yourtube-notification-menu', { detail: { open: next } }));
    if (next && focus) panel.querySelector('button')?.focus();
    if (!next && focus) trigger.focus();
  }
  function updateIndicator() {
    if (!count) return;
    const unread = items.filter(item => !item.read).length;
    const live = Boolean(host?.querySelector('#notification-live-status')?.childElementCount);
    count.hidden = !unread && !live;
    count.classList.toggle('is-live-only', !unread && live);
    count.textContent = unread > 99 ? '99+' : unread ? String(unread) : '';
    trigger.setAttribute('aria-label', unread ? `Notifications, ${unread} unread` : live ? 'Notifications, active status' : 'Notifications');
    panel.querySelector('[data-mark-all]').disabled = !unread;
  }
  function render() {
    if (!list) return;
    updateIndicator();
    const focusedId = list.contains(document.activeElement) ? document.activeElement?.dataset.notificationId : '';
    const scrollTop = list.scrollTop;
    list.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'notification-empty';
      empty.textContent = 'You’re all caught up.';
      list.append(empty);
      return;
    }
    for (const item of items) {
      const row = document.createElement(item.href ? 'a' : 'button');
      row.className = 'notification-entry' + (item.read ? '' : ' is-unread');
      row.dataset.tone = item.tone;
      row.dataset.notificationId = item.id;
      if (item.href) row.href = safeLink(item.href) || '/?view=status';
      else row.type = 'button';
      const dot = document.createElement('span');
      dot.className = 'notification-entry-dot';
      dot.setAttribute('aria-hidden', 'true');
      const copy = document.createElement('span');
      copy.className = 'notification-entry-copy';
      const title = document.createElement('strong');
      title.textContent = item.title;
      copy.append(title);
      if (item.detail) {
        const detail = document.createElement('span');
        detail.textContent = item.detail;
        copy.append(detail);
      }
      const time = document.createElement('time');
      const date = new Date(Number(item.time));
      if (Number.isFinite(date.getTime())) {
        time.dateTime = date.toISOString();
        time.textContent = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
        copy.append(time);
      }
      row.append(dot, copy);
      row.addEventListener('click', () => {
        item.read = true;
        row.classList.remove('is-unread');
        save(false);
        updateIndicator();
        if (item.href) setOpen(false);
      });
      list.append(row);
    }
    list.scrollTop = scrollTop;
    if (focusedId) [...list.children].find(row => row.dataset.notificationId === focusedId)?.focus({ preventScroll: true });
  }
  items = read();
  // Carry previously dismissed notices into the inbox as already read.
  try {
    if (localStorage.getItem(storageKey) === null) {
      const previous = JSON.parse(sessionStorage.getItem('yourtube-notice-history-v1') || '[]');
      if (Array.isArray(previous) && previous.length) {
        items = previous.slice(-limit).reverse().filter(row => row?.message).map((row, index) => ({
          id: `legacy:${row.key}:${row.consumedAt}:${index}`, title: String(row.message).slice(0, 180),
          detail: '', href: '', tone: 'info', time: Date.parse(row.consumedAt) || Date.now(), read: true
        }));
        save();
      }
    }
  } catch {}
  window.addEventListener('yourtube-notification', event => record(event.detail));
  window.addEventListener('yourtube-connection-observed', event => {
    if (typeof event.detail?.reachable !== 'boolean') return;
    const online = event.detail.reachable;
    // A restoration replaces its corresponding disconnection in the inbox.
    if (online && !items.some(item => item.id === 'server-connection' && item.title === 'Local server disconnected')) return;
    record({ id: 'server-connection', title: online ? 'Server connection restored' : 'Local server disconnected',
      detail: online ? 'YourTube is connected again.' : 'YourTube will reconnect automatically.', tone: online ? 'success' : 'warning' });
  });
  window.addEventListener('storage', event => {
    if (event.key === storageKey) { items = read(); render(); }
  });
  function mount() {
    host = document.querySelector('[data-notification-center]');
    if (!host) return;
    if (host.dataset.notificationMounted) return;
    host.dataset.notificationMounted = 'true';
    trigger = host.querySelector('.notification-bell');
    panel = host.querySelector('.notification-panel');
    list = host.querySelector('.notification-list');
    count = host.querySelector('.notification-count');
    const liveStatus = host.querySelector('#notification-live-status');
    if (liveStatus && typeof MutationObserver === 'function') {
      new MutationObserver(updateIndicator).observe(liveStatus, { childList: true });
    }
    trigger.addEventListener('click', () => setOpen(!open, open));
    panel.querySelector('[data-mark-all]').addEventListener('click', () => {
      items.forEach(item => { item.read = true; });
      save();
      trigger.focus();
    });
    document.addEventListener('pointerdown', event => { if (open && !host.contains(event.target)) setOpen(false); });
    document.addEventListener('keydown', event => { if (open && event.key === 'Escape') { event.preventDefault(); setOpen(false, true); } });
    document.addEventListener('focusin', event => { if (open && !host.contains(event.target)) setOpen(false); });
    render();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
})();
