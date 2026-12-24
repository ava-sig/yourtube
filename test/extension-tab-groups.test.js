import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extension/tab-groups.js', import.meta.url), 'utf8');

function makeBrowser() {
  const groups = new Map(), storage = {}, moves = [];
  let nextTab = 1, nextGroup = 10;
  const chrome = {
    storage: { local: { get: async key => ({ [key]: storage[key] }), set: async value => Object.assign(storage, value) } },
    tabs: {
      create: async props => ({ id: nextTab++, windowId: props.windowId || 1 }),
      group: async options => {
        moves.push(options);
        if (options.groupId !== undefined) {
          if (!groups.has(options.groupId)) throw Error('Missing group');
          return options.groupId;
        }
        const id = nextGroup++;
        groups.set(id, { id, windowId: options.createProperties.windowId });
        return id;
      }
    },
    tabGroups: {
      get: async id => { if (!groups.has(id)) throw Error('Missing group'); return groups.get(id); },
      update: async (id, style) => Object.assign(groups.get(id), style)
    }
  };
  const context = { chrome, console: { warn() {} } };
  runInNewContext(source, context);
  return { create: context.createYourTubeTab, groups, moves, storage, chrome };
}

test('concurrent captures share a group per window and category', async () => {
  const browser = makeBrowser();
  await Promise.all([browser.create({}), browser.create({}), browser.create({ windowId: 2 }), browser.create({}, 'viewing')]);
  assert.equal(browser.groups.size, 3);
  assert.equal(browser.moves[1].groupId, 10);
  assert.equal(browser.groups.get(10).collapsed, true);
  assert.equal(browser.groups.get(12).title, 'YourTube · Viewing');
});

test('recreates a closed group and tolerates grouping failures', async () => {
  const browser = makeBrowser();
  await browser.create({});
  browser.groups.delete(10);
  await browser.create({});
  assert.ok(browser.groups.has(11));
  browser.chrome.tabs.group = async () => { throw Error('Grouping unavailable'); };
  const tab = await browser.create({});
  assert.equal(tab.id, 3);
});

test('interactive captures have their own visible group', async () => {
  const browser = makeBrowser();
  await Promise.all([browser.create({}, 'interactive'), browser.create({}, 'interactive'), browser.create({})]);
  assert.equal(browser.groups.size, 2);
  assert.equal(browser.groups.get(10).title, 'YourTube · FCAC');
  assert.equal(browser.groups.get(10).color, 'purple');
  assert.equal(browser.groups.get(10).collapsed, false);
});
