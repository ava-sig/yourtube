(() => {
  const traffic = window.yourtubeBackgroundTraffic;
  if (!traffic) return;
  const centerOnly = document.currentScript?.hasAttribute('data-center-only');
  const stack = document.createElement('aside');
  stack.className = 'activity-bubbles';
  stack.setAttribute('aria-label', 'Background activity');
  stack.setAttribute('aria-live', 'polite');
  if (!centerOnly) {
    document.body.append(stack);
    const syncNoticePosition = () => {
      if (stack.children.length) {
        document.body.style.setProperty('--activity-notice-bottom', `${Math.ceil(stack.getBoundingClientRect().bottom) + 8}px`);
      } else document.body.style.removeProperty('--activity-notice-bottom');
    };
    if (typeof ResizeObserver === 'function') new ResizeObserver(syncNoticePosition).observe(stack);
    new MutationObserver(syncNoticePosition).observe(stack, { childList: true });
  }
  const seen = new Set();
  let cursor = null;
  try {
    const saved = JSON.parse(localStorage.getItem('yourtube-local-status-v1:activity-bubbles') || 'null');
    if (Number.isSafeInteger(saved?.cursor) && saved.cursor >= 0) cursor = saved.cursor;
  } catch {}

  const icon = name => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#yt-icon-${name}`);
    svg.setAttribute('aria-hidden', 'true');
    svg.append(use);
    return svg;
  };
  function showBubble(event) {
    if (!event || seen.has(event.id) || document.hidden) return;
    seen.add(event.id);
    if (seen.size > 200) seen.delete(seen.values().next().value);
    const duplicate = [...stack.children].find(node => node.dataset.activityKey === `${event.label}:${event.videoId || event.provider}`);
    if (duplicate) return;
    // Keep a burst of background work from covering the navigation.
    while (stack.children.length >= 3) {
      const oldest = [...stack.children].find(node => !node.matches(':hover, :focus-within'));
      if (!oldest) return;
      oldest.removeActivity();
    }
    const bubble = document.createElement('div');
    bubble.className = 'activity-bubble';
    bubble.dataset.provider = ['x', 'yahoo', 'youtube', 'torrent'].includes(event.provider) ? event.provider : 'other';
    bubble.dataset.activityKey = `${event.label}:${event.videoId || event.provider}`;
    const mark = document.createElement('span');
    mark.className = 'activity-bubble-mark';
    mark.setAttribute('aria-hidden', 'true');
    if (event.provider === 'x') mark.textContent = '𝕏';
    else if (event.provider === 'yahoo') mark.textContent = 'Y!';
    else if (event.provider === 'youtube') {
      mark.classList.add('is-youtube');
      mark.append(icon('play'));
    } else mark.append(icon(event.label === 'Getting comments' ? 'comments' : event.label === 'Getting avatars' ? 'user' : 'play'));
    const content = document.createElement('div');
    content.className = 'activity-bubble-content';
    const label = document.createElement('span');
    label.className = 'activity-bubble-label';
    label.textContent = event.label;
    content.append(label);
    const validVideo = /^[A-Za-z0-9_-]{11}$/.test(event.videoId || '');
    if (validVideo) {
      const link = document.createElement('a');
      link.className = 'activity-bubble-title';
      link.textContent = event.title || 'Untitled video';
      link.href = event.kind === 'short' ? `/shorts/${event.videoId}?yourtubeShortsSelection=direct` : `/watch/${event.videoId}`;
      content.append(link);
      const actions = document.createElement('div');
      actions.className = 'activity-bubble-actions';
      const play = document.createElement('a');
      play.href = link.href;
      play.append(icon('play'), document.createTextNode('Play'));
      actions.append(play);
      const queue = document.createElement('button');
      queue.type = 'button';
      queue.append(icon('playlist'), document.createTextNode('Add to queue'));
      queue.addEventListener('click', async () => {
        queue.disabled = true;
        try {
          const response = await fetch('/api/queue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: event.videoId }) });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'Could not add to queue');
          queue.replaceChildren(document.createTextNode('Added'));
          window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
        } catch (error) {
          queue.disabled = false;
          queue.title = String(error.message || error);
          queue.replaceChildren(document.createTextNode('Retry queue'));
        }
      });
      actions.append(queue);
      content.append(actions);
    }
    const timer = document.createElement('div');
    timer.className = 'activity-bubble-timer';
    timer.setAttribute('aria-hidden', 'true');
    bubble.append(mark, content, timer);
    stack.append(bubble);
    let remaining = 2000;
    let started = performance.now();
    let timeout;
    let paused = false;
    const remove = () => { clearTimeout(timeout); bubble.remove(); };
    bubble.removeActivity = remove;
    const pause = () => {
      if (paused) return;
      paused = true;
      remaining = Math.max(0, remaining - (performance.now() - started));
      clearTimeout(timeout);
      bubble.classList.add('is-paused');
    };
    const resume = () => {
      if (!paused) return;
      paused = false;
      started = performance.now();
      bubble.classList.remove('is-paused');
      timeout = setTimeout(remove, remaining);
    };
    bubble.addEventListener('pointerenter', pause);
    bubble.addEventListener('pointerleave', () => { if (!bubble.contains(document.activeElement)) resume(); });
    bubble.addEventListener('focusin', pause);
    bubble.addEventListener('focusout', () => { if (!bubble.matches(':hover') && !bubble.contains(document.activeElement)) resume(); });
    timeout = setTimeout(remove, remaining);
  }

  function receive(batch) {
    if (!batch || !Array.isArray(batch.events)) return;
    if (Number.isSafeInteger(batch.cursor)) cursor = batch.reset ? batch.cursor : Math.max(cursor ?? 0, batch.cursor);
    if (batch.reset) seen.clear();
    for (const event of batch.events) {
      if (!event) continue;
      const id = /^[A-Za-z0-9_-]{11}$/.test(event.videoId || '') ? event.videoId : '';
      window.dispatchEvent(new CustomEvent('yourtube-notification', { detail: {
        id: `activity:${event.id}:${event.label}:${id}`,
        title: event.label, detail: event.title || '', tone: 'info',
        href: id ? (event.kind === 'short' ? `/shorts/${id}?yourtubeShortsSelection=direct` : `/watch/${id}`) : '/?view=status'
      } }));
    }
    if (!centerOnly) batch.events.slice(-3).forEach(showBubble);
  }
  window.addEventListener('yourtube-local-status', event => {
    if (event.detail?.kind === 'activity-bubbles') receive(event.detail.value);
  });
  traffic.schedule('activity-bubbles', async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(`/api/activity/bubbles${cursor === null ? '' : `?after=${cursor}`}`, { cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error('Activity unavailable');
      const batch = await response.json();
      const previousCursor = cursor;
      receive(batch);
      // Share cursor changes when the polling tab changes.
      if (batch.events.length || batch.reset || previousCursor !== cursor) traffic.publishLocalStatus('activity-bubbles', batch);
    } finally { clearTimeout(timeout); }
  }, { intervalMs: 2500, cooldownMs: 1800, initialDelayMs: 100 });
})();
