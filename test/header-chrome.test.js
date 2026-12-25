import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { renderHeaderChrome } from '../lib/http/header-chrome.js';
import { serveFrontendAsset, versionFrontendDocument } from '../lib/http/frontend-assets.js';
import { fileURLToPath } from 'node:url';

const publicDirectory = fileURLToPath(new URL('../public/', import.meta.url));

test('header assets are served with browser-compatible MIME types', async () => {
  for (const [pathname, mime] of [
    ['/header-chrome.css', 'text/css; charset=utf-8'],
    ['/header-chrome.js', 'text/javascript; charset=utf-8']
  ]) {
    let status, headers, body;
    const response = {
      writeHead(code, values) { status = code; headers = values; },
      end(value) { body = value; }
    };
    assert.equal(await serveFrontendAsset(response, pathname, publicDirectory), true);
    assert.equal(status, 200);
    assert.equal(headers['content-type'], mime);
    assert.ok(body.length > 0);
  }
});

test('home and player use the same accessible header controls', async () => {
  for (const page of ['index.html', 'player.html']) {
    const source = await readFile(new URL('../public/' + page, import.meta.url), 'utf8');
    const html = await versionFrontendDocument(source, publicDirectory);
    const header = html.match(/<header class="(?:topbar|watch-header)">([\s\S]*?)<\/header>\s*(?:<Teleport|<div id="watch-app")/)?.[1];
    assert.ok(header);
    assert.match(header, /data-header-settings-trigger[^>]*aria-label="Settings"/);
    assert.match(header, /header-profile" type="button" disabled/);
    assert.match(header, /class="network-(?:mode-)?switch"/);
    assert.match(header, /Automatic discovery/);
    assert.match(header, /Background refresh/);
    assert.equal((header.match(/class="header-setting-switch"/g) || []).length, 2);
    assert.doesNotMatch(header, /<!-- header-/);
    assert.ok(header.indexOf('header-settings-trigger') < header.indexOf('notification-bell'));
    assert.ok(header.indexOf('notification-bell') < header.indexOf('header-profile'));
    assert.match(html, /\/header-chrome\.css\?v=[a-f0-9]+/);
  }
  assert.equal(renderHeaderChrome('plain text'), 'plain text');
});

test('settings opens, closes on escape and closes outside', async () => {
  const source = await readFile(new URL('../public/header-chrome.js', import.meta.url), 'utf8');
  const handlers = new Map();
  const windowHandlers = new Map();
  const panel = { hidden: true, id: '' };
  let focused = false;
  const attrs = new Map([['aria-expanded', 'false']]);
  const trigger = {
    setAttribute: (name, value) => attrs.set(name, value),
    focus: () => { focused = true; },
    closest: () => settings
  };
  const settings = {
    querySelector: selector => selector.includes('trigger') ? trigger : panel,
    contains: target => target === trigger
  };
  const triggerTarget = { closest: selector => selector === '[data-header-settings-trigger]' ? trigger : selector === '[data-header-settings]' ? settings : null };
  const settingTarget = { closest: selector => selector === '[data-header-settings]' ? settings : null };
  const outsideTarget = { closest: () => null };
  const document = {
    addEventListener: (name, fn) => handlers.set(name, fn),
    querySelectorAll: () => [settings],
    querySelector: () => attrs.get('aria-expanded') === 'true' ? trigger : null
  };
  runInNewContext(source, { document, window: { addEventListener: (name, fn) => windowHandlers.set(name, fn) } });
  handlers.get('click')({ target: triggerTarget });
  assert.equal(panel.hidden, false);
  assert.equal(attrs.get('aria-controls'), panel.id);
  handlers.get('click')({ target: settingTarget });
  handlers.get('click')({ target: settingTarget });
  assert.equal(panel.hidden, false);
  assert.equal(attrs.get('aria-expanded'), 'true');
  handlers.get('keydown')({ key: 'Escape', preventDefault() {} });
  assert.equal(panel.hidden, true);
  assert.equal(focused, true);
  handlers.get('click')({ target: triggerTarget });
  handlers.get('click')({ target: outsideTarget });
  assert.equal(panel.hidden, true);
  handlers.get('click')({ target: triggerTarget });
  handlers.get('click')({ target: triggerTarget });
  assert.equal(panel.hidden, true);
});
