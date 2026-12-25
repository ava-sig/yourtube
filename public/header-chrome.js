(() => {
  let nextId = 0;
  function close(settings, focus = false) {
    const trigger = settings.querySelector('[data-header-settings-trigger]');
    const panel = settings.querySelector('.header-settings-panel');
    if (!trigger || !panel) return;
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus();
  }
  document.addEventListener('click', event => {
    const trigger = event.target.closest('[data-header-settings-trigger]');
    const current = event.target.closest('[data-header-settings]');
    document.querySelectorAll('[data-header-settings]').forEach(settings => {
      if (settings !== current) close(settings);
    });
    if (!trigger || !current) {
      // Controls can be toggled repeatedly without dismissing the panel.
      if (current && event.target.closest('.background-status')) close(current);
      return;
    }
    const panel = current.querySelector('.header-settings-panel');
    if (!panel) return;
    if (!panel.id) panel.id = 'header-settings-panel-' + (++nextId);
    trigger.setAttribute('aria-controls', panel.id);
    if (!panel.hidden) close(current);
    else {
      panel.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const trigger = document.querySelector('[data-header-settings-trigger][aria-expanded="true"]');
    if (trigger) { event.preventDefault(); close(trigger.closest('[data-header-settings]'), true); }
  });
  document.addEventListener('focusin', event => {
    document.querySelectorAll('[data-header-settings]').forEach(settings => {
      if (!settings.contains(event.target)) close(settings);
    });
  });
  window.addEventListener('yourtube-route-change', () => {
    document.querySelectorAll('[data-header-settings]').forEach(settings => close(settings));
  });
})();
