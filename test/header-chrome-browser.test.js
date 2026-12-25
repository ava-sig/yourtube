import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderHeaderChrome } from '../lib/http/header-chrome.js';
import { serveFrontendAsset } from '../lib/http/frontend-assets.js';

const chrome = process.env.YOURTUBE_CHROME_BIN;
const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));

// Opt in with YOURTUBE_CHROME_BIN pointing to a Chromium executable.
test('shared header works in a browser on home and player routes', { skip: !chrome, timeout: 100000 }, async () => {
  const [home, player] = await Promise.all(['index.html', 'player.html'].map(name =>
    readFile(path.join(publicDirectory, name), 'utf8')));
  const extractHeader = html => renderHeaderChrome(
    html.match(/<header class="(?:topbar|watch-header)">([\s\S]*?)<\/header>\s*(?:<Teleport|<div id="watch-app")/)?.[0]
      .replace(/\s*(?:<Teleport|<div id="watch-app")$/, '') || ''
  );
  const playerStyle = player.match(/<style>[\s\S]*?<\/style>/)?.[0] || '';
  const fixture = standalone => `<!doctype html><html><head>
    <link rel="stylesheet" href="/design-system.css">
    <link rel="stylesheet" href="/notification-center.css">
    <link rel="stylesheet" href="/header-chrome.css">
    ${playerStyle}
    <script defer src="/header-chrome.js"></script>
    <script defer src="/notification-center.js"></script>
    <script defer src="/fixture-check.js"></script>
    </head><body>${standalone ? extractHeader(player) : `<div id="app">${extractHeader(home)}</div>
    <div class="yourtube-player-route-watch" hidden>${extractHeader(player)}</div>`}
    <pre id="result"></pre></body></html>`;
  const checks = `
    window.addEventListener('load', async () => {
      const result = document.getElementById('result');
      try {
        const check = (condition, message) => { if (!condition) throw Error(message); };
        const settle = () => new Promise(resolve => setTimeout(resolve, 250));
        const verify = async header => {
          const search = header.querySelector('.watch-search');
          const rect = search.getBoundingClientRect();
          if (innerWidth > 700) check(Math.abs(rect.left + rect.width / 2 - innerWidth / 2) < 3, 'search not centered');
          check(rect.left >= 0 && rect.right <= innerWidth && rect.width > 40, 'search outside viewport');
          const input = search.querySelector('input');
          check(getComputedStyle(input).opacity === '1' && getComputedStyle(input).pointerEvents === 'auto', 'search hidden');
          const network = header.querySelector('.network-toggle, .network-mode-toggle');
          const track = network.querySelector('.network-switch, .network-mode-switch');
          // Headless virtual time advances timers without reliably advancing CSS transitions.
          track.style.transition = 'none';
          network.setAttribute('aria-checked', 'true');
          await settle();
          check(getComputedStyle(track).backgroundColor === 'rgb(62, 166, 255)', 'online switch color: ' + getComputedStyle(track).backgroundColor);
          network.classList.add('is-transitioning', 'is-transitioning-to-offline');
          check(getComputedStyle(track, '::after').animationName === 'offline-switch-loading', 'offline animation missing');
          network.classList.remove('is-transitioning', 'is-transitioning-to-offline');
          input.focus();
          check(Math.abs(search.getBoundingClientRect().width - rect.width) < 3, 'search jumps on focus');
          const trigger = header.querySelector('[data-header-settings-trigger]');
          const panel = header.querySelector('.header-settings-panel');
          trigger.click();
          check(!panel.hidden && getComputedStyle(panel).display !== 'none', 'settings did not open');
          const panelRect = panel.getBoundingClientRect();
          check(panelRect.left >= 0 && panelRect.right <= innerWidth, 'settings outside viewport');
          for (const control of panel.querySelectorAll('.auto-delete-toggle, .auto-acquisition-toggle, .background-traffic-toggle')) {
            control.disabled = false;
            control.querySelector('span').click();
            check(!panel.hidden && trigger.getAttribute('aria-expanded') === 'true', 'setting click dismissed panel');
            control.click();
            check(!panel.hidden, 'repeated setting click dismissed panel');
          }
          for (const toggle of panel.querySelectorAll('.auto-acquisition-toggle, .background-traffic-toggle')) {
            const switchTrack = toggle.querySelector('.header-setting-switch');
            switchTrack.style.transition = 'none';
            if (toggle.matches('[data-auto-acquisition-toggle]')) toggle.dataset.availability = 'ready';
            toggle.setAttribute('aria-checked', 'true');
            await settle();
            check(getComputedStyle(switchTrack).backgroundColor === 'rgb(62, 166, 255)', 'active setting is not blue');
            toggle.setAttribute('aria-checked', 'false');
            check(getComputedStyle(toggle.querySelector('.header-setting-state'), '::before').content === '"Paused"', 'paused state label missing');
          }
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          check(panel.hidden && trigger.getAttribute('aria-expanded') === 'false', 'escape did not close settings');
          const bell = header.querySelector('.notification-bell');
          bell.click();
          check(bell.getAttribute('aria-expanded') === 'true', 'notifications did not open');
          check(header.querySelector('.header-profile').disabled, 'profile should be inactive');
        };
        const home = document.querySelector('.topbar');
        if (!home) {
          await verify(document.querySelector('.watch-header'));
          result.dataset.result = 'pass';
          return;
        }
        await verify(home);
        const route = document.querySelector('.yourtube-player-route-watch');
        // The real router discards the temporary player header and retains the shell.
        route.querySelector('.watch-header').remove();
        document.getElementById('app').classList.add('route-shell-only');
        route.hidden = false;
        window.dispatchEvent(new CustomEvent('yourtube-route-change', { detail: { route: 'watch' } }));
        check(document.querySelectorAll('.topbar, .watch-header').length === 1, 'duplicate visible headers');
        check(home.querySelector('#notification-live-status'), 'shell lost live status');
        home.querySelector('.notification-bell').click();
        await verify(home);
        result.dataset.result = 'pass';
      } catch (error) {
        result.dataset.result = 'fail';
        result.textContent = error.message;
      }
    });`;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' || url.pathname === '/fixture-check.js') {
      res.writeHead(200, { 'content-type': url.pathname === '/' ? 'text/html' : 'text/javascript' });
      res.end(url.pathname === '/' ? fixture(url.searchParams.get('view') === 'player') : checks);
    } else if (!await serveFrontendAsset(res, url.pathname, publicDirectory, url.searchParams)) {
      res.writeHead(404); res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const profile = await mkdtemp(path.join(tmpdir(), 'yourtube-header-browser-'));
  try {
    for (const size of ['1280,800', '390,800']) for (const view of ['shell', 'player']) {
      const { stdout } = await promisify(execFile)(chrome, [
        '--headless', '--window-size=' + size, '--user-data-dir=' + profile,
        '--virtual-time-budget=2500', '--dump-dom', 'http://127.0.0.1:' + server.address().port + '/?view=' + view
      ], { timeout: 45000, maxBuffer: 8 * 1024 * 1024 });
      const result = stdout.match(/<pre id="result"[^>]*>[\s\S]*?<\/pre>/)?.[0] || 'Missing browser result';
      assert.match(result, /data-result="pass"/, size + ': ' + result);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(profile, { recursive: true, force: true });
  }
});
