(() => {
  const buttons = () => [...document.querySelectorAll('[data-auto-acquisition-toggle]')];
  let state = null;
  let pending = false;

  function render(nextState, error = '') {
    if (nextState && typeof nextState === 'object') state = nextState;
    for (const button of buttons()) {
      const supported = Boolean(state);
      const enabled = Boolean(state?.enabled);
      button.disabled = pending || !supported;
      button.setAttribute('aria-checked', String(enabled));
      button.setAttribute('aria-label', enabled ? 'Pause automatic source acquisition' : 'Resume automatic source acquisition');
      button.title = error || (enabled
        ? `Automatic acquisition on · YouTube and both Yahoo Finance video catalogues check every five minutes; X processes one trending topic every 24 hours and follows hashtag subtopics found in its video posts. ${state?.message || ''}`
        : 'Automatic acquisition off · click to collect YouTube homepage stubs and Yahoo Finance Videos/Latest stubs every five minutes, plus one X trending topic each day and its video hashtag subtopics. Temporary source tabs close after each capture.');
      button.dataset.state = enabled ? 'on' : 'off';
    }
  }

  function requestState() {
    window.postMessage({ type: 'yourtube:get-auto-acquisition-state' }, location.origin);
    setTimeout(() => {
      if (!state) render(null, 'YourTube extension is unavailable. Reload it, then refresh this page.');
    }, 1800);
  }

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin || event.data?.type !== 'yourtube:auto-acquisition-state') return;
    pending = false;
    render(event.data.state, event.data.error || '');
  });

  document.addEventListener('click', event => {
    const button = event.target.closest?.('[data-auto-acquisition-toggle]');
    if (!button || button.disabled || !state) return;
    pending = true;
    render(state);
    window.postMessage({ type: 'yourtube:set-auto-acquisition', enabled: !state.enabled }, location.origin);
    setTimeout(() => {
      if (!pending) return;
      pending = false;
      requestState();
    }, 3000);
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', requestState, { once: true });
  else requestState();
})();
