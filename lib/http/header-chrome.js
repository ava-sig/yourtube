const icons = {
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a8.6 8.6 0 0 0 0-6l-2 .2-1.6-1.6.2-2a8.6 8.6 0 0 0-6 0l.2 2-1.6 1.6-2-.2a8.6 8.6 0 0 0 0 6l2-.2 1.6 1.6-.2 2a8.6 8.6 0 0 0 6 0l-.2-2 1.6-1.6z"/>',
  profile: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>'
};

function icon(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
}

export function renderHeaderChrome(html) {
  return html
    .replaceAll('<!-- header-settings-trigger -->', `<button class="header-icon-button header-settings-trigger" type="button" data-header-settings-trigger aria-label="Settings" title="Settings" aria-expanded="false">${icon('settings')}</button>`)
    .replaceAll('<!-- header-profile -->', `<button class="header-icon-button header-profile" type="button" disabled aria-label="User profile — account management coming later" title="Account management coming later">${icon('profile')}</button>`);
}
