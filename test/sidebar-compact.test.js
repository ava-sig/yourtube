import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/sidebar-compact.js', import.meta.url), 'utf8');

function createSidebar({ widthIsNarrow = false, stored = null } = {}) {
  const documentEvents = new Map();
  const windowEvents = new Map();
  const classes = new Set();
  const values = new Map(stored ? [['yourtube-sidebar-compact-v1', stored]] : []);
  let onMediaChange;
  const media = { matches: widthIsNarrow, addEventListener: (_, fn) => { onMediaChange = fn; } };
  const document = {
    documentElement: { classList: { toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name) } },
    querySelectorAll: () => [],
    addEventListener: (name, fn) => documentEvents.set(name, fn)
  };
  const window = {
    matchMedia: () => media,
    addEventListener: (name, fn) => windowEvents.set(name, fn),
    dispatchEvent: () => {}
  };
  const localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  runInNewContext(source, { window, document, localStorage, Event: class Event {} });
  return { classes, values, documentEvents, windowEvents, media, changeMedia: () => onMediaChange() };
}

test('defaults to compact on narrow screens and follows viewport changes until chosen', () => {
  const sidebar = createSidebar({ widthIsNarrow: true });
  assert.ok(sidebar.classes.has('sidebar-compact'));
  sidebar.media.matches = false;
  sidebar.changeMedia();
  assert.ok(!sidebar.classes.has('sidebar-compact'));
});

test('toggle persists the choice and responds to other tabs', () => {
  const sidebar = createSidebar({ widthIsNarrow: true });
  sidebar.documentEvents.get('click')({ target: { closest: () => ({}) } });
  assert.equal(sidebar.values.get('yourtube-sidebar-compact-v1'), 'expanded');
  assert.ok(!sidebar.classes.has('sidebar-compact'));
  sidebar.windowEvents.get('storage')({ key: 'yourtube-sidebar-compact-v1', newValue: 'compact' });
  assert.ok(sidebar.classes.has('sidebar-compact'));
  assert.ok(createSidebar({ stored: 'compact' }).classes.has('sidebar-compact'));
});
