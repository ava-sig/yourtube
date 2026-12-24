(() => {
  if (window.yourtubeShortsSources) return;
  const key = 'yourtube-shorts-platforms-v1';
  const supported = ['youtube', 'x'];
  const normalize = value => Object.fromEntries(supported.map(source => [source, value?.[source] !== false]));
  const read = () => {
    try { return normalize(JSON.parse(localStorage.getItem(key) || '{}')); } catch { return normalize({}); }
  };
  let selection = read();
  const allows = video => {
    const source = String(video?.sourceProvider || 'youtube').toLowerCase();
    return !supported.includes(source) || selection[source];
  };
  function render() {
    document.querySelectorAll('[data-shorts-platform]').forEach(button => {
      const source = button.dataset.shortsPlatform;
      if (supported.includes(source)) {
        button.setAttribute('aria-pressed', String(selection[source]));
        const name = source === 'youtube' ? 'YouTube' : 'X';
        button.title = `${selection[source] ? 'Exclude' : 'Include'} ${name} Shorts`;
      }
    });
  }
  function publish() {
    render();
    window.dispatchEvent(new CustomEvent('yourtube-shorts-platforms-change', { detail: { ...selection } }));
  }
  window.yourtubeShortsSources = { allows, get: () => ({ ...selection }) };
  document.addEventListener('click', event => {
    const button = event.target.closest?.('[data-shorts-platform]');
    const source = button?.dataset.shortsPlatform;
    if (!supported.includes(source)) return;
    selection = { ...selection, [source]: !selection[source] };
    try { localStorage.setItem(key, JSON.stringify(selection)); } catch {}
    publish();
  });
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    selection = read();
    publish();
  });
  document.addEventListener('DOMContentLoaded', render);
  window.addEventListener('yourtube-route-change', render);
})();
