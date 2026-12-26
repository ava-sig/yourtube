(() => {
  const dialog = document.querySelector('#x-character-filter-dialog');
  if (!dialog) return;
  const list = dialog.querySelector('#x-character-filter-list');
  const status = dialog.querySelector('#x-character-filter-status');
  const input = dialog.querySelector('#x-character-filter-input');
  const trends = dialog.querySelector('#x-blocked-trends-list');
  const endpoint = '/api/x-topic-character-blacklist';
  let busy = false;
  function render(rules) {
    list.replaceChildren();
    if (!rules.length) { list.textContent = 'No unusual characters have been observed yet.'; return; }
    for (const rule of rules) {
      const row = document.createElement('label');
      const name = document.createElement('span');
      const code = [...rule.character].map(c => 'U+' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')).join(' ');
      name.textContent = `${/\s|\p{C}/u.test(rule.character) ? 'Invisible character' : rule.character} · ${code}`;
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.checked = Boolean(rule.blocked);
      toggle.setAttribute('aria-label', 'Block ' + code);
      toggle.addEventListener('change', () => save(rule.character, toggle.checked));
      row.append(name, toggle);
      list.append(row);
    }
  }
  async function load() {
    const response = await fetch(endpoint, { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not load blacklist.');
    render(result.rules);
  }
  async function loadTrends() {
    const response = await fetch('/api/x-trend-blacklist', { cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not load blocked trends.');
    trends.replaceChildren();
    if (!result.topics.length) { trends.textContent = 'No individually blocked trends.'; return; }
    for (const topic of result.topics) {
      const row = document.createElement('div');
      const label = document.createElement('span');
      label.textContent = topic.label;
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = 'Unblock';
      button.addEventListener('click', async () => {
        button.disabled = true;
        try {
          const response = await fetch('/api/x-trend-blacklist', { method: 'PUT',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topicKey: topic.topicKey, blocked: false }) });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not unblock trend.');
          await loadTrends();
          status.textContent = 'Trend unblocked. Character rules still apply.';
        } catch (error) { status.textContent = error.message; button.disabled = false; }
      });
      row.append(label, button); trends.append(row);
    }
  }
  async function save(character, blocked) {
    if (busy) return;
    busy = true;
    for (const control of dialog.querySelectorAll('input, [data-add-x-character]')) control.disabled = true;
    status.textContent = 'Saving…';
    try {
      const response = await fetch(endpoint, { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rules: [{ character, blocked }] }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save blacklist.');
      render(result.rules);
      status.textContent = 'Saved. The filter applies to X topics immediately.';
      input.value = '';
    } catch (error) {
      status.textContent = error.message;
      try { await load(); } catch {}
    } finally {
      busy = false;
      for (const control of dialog.querySelectorAll('input, [data-add-x-character]')) control.disabled = false;
    }
  }
  document.addEventListener('click', event => {
    if (!event.target.closest('[data-open-x-character-filter]')) return;
    dialog.showModal();
    status.textContent = 'Loading…';
    Promise.all([load(), loadTrends()]).then(() => { status.textContent = ''; }).catch(error => { status.textContent = error.message; });
  });
  dialog.querySelector('[data-add-x-character]').addEventListener('click', () => {
    const chars = [...input.value.normalize('NFC')];
    if (chars.length !== 1) { status.textContent = 'Enter exactly one character.'; return; }
    save(chars[0], true);
  });
})();
