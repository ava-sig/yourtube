(() => {
  if (window.yourtubeSidebarInitialized) return;
  window.yourtubeSidebarInitialized = true;
  const key = 'yourtube-sidebar-compact-v1';
  const narrow = window.matchMedia('(max-width: 900px)');
  let preference = null;
  try { preference = localStorage.getItem(key); } catch {}
  const isCompact = () => preference === 'compact' || (preference !== 'expanded' && narrow.matches);
  const toggleSelector = '[data-sidebar-toggle]';
  const navSelector = '.layout > aside, .watch-navigation';

  function updateToggle(button) {
    const label = isCompact() ? 'Expand sidebar' : 'Collapse sidebar';
    button.setAttribute('aria-expanded', String(!isCompact()));
    button.setAttribute('aria-label', label);
    button.title = label;
    const caption = button.querySelector('span');
    if (caption && caption.textContent !== label) caption.textContent = label;
  }

  function decorateNavigation(nav) {
    for (const button of nav.querySelectorAll('.shorts-source-toggle, .watch-shorts-source-toggle')) {
      button.title = 'Switch between local and Live Shorts';
    }
    for (const button of nav.querySelectorAll('.nav-link, .watch-nav-link')) {
      const label = (button.querySelector('.nav-label, .sub-name, .watch-nav-label') || button.querySelector('span:not(.nav-icon)'))?.textContent?.trim()
        || button.textContent.trim();
      // Preserve explicit channel names and avoid naming icon-only controls from SVG text.
      const isSubscription = button.classList.contains('watch-subscription') ||
        (button.classList.contains('sub-link') && !button.classList.contains('show-more-nav'));
      const name = isSubscription && button.title ? button.title : label;
      if (name) {
        button.setAttribute('aria-label', name);
        button.title = name;
      }
    }
    nav.querySelectorAll(toggleSelector).forEach(updateToggle);
  }

  function apply() {
    document.documentElement.classList.toggle('sidebar-compact', isCompact());
    document.querySelectorAll(navSelector).forEach(decorateNavigation);
  }

  apply();
  document.addEventListener('click', event => {
    if (!event.target.closest?.(toggleSelector)) return;
    preference = isCompact() ? 'expanded' : 'compact';
    try { localStorage.setItem(key, preference); } catch {}
    apply();
    window.dispatchEvent(new Event('resize'));
  });
  narrow.addEventListener('change', apply);
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    preference = event.key === null ? null : event.newValue;
    apply();
    window.dispatchEvent(new Event('resize'));
  });
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    // Both the home view and player can replace their navigation after loading.
    new MutationObserver(records => {
      const navs = new Set();
      for (const record of records) {
        const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        const parentNav = target?.closest(navSelector);
        if (parentNav) navs.add(parentNav);
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.matches(navSelector)) navs.add(node);
          node.querySelectorAll(navSelector).forEach(nav => navs.add(nav));
        }
      }
      navs.forEach(decorateNavigation);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }, { once: true });
})();
