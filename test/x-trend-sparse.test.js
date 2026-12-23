import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../extension/external-media.js', import.meta.url), 'utf8');

async function readTopics(labels, semantic = false) {
  let listener;
  const cards = labels.map(label => ({ innerText: label, matches: () => false, querySelector: () => null, contains: () => false }));
  const scroller = { scrollHeight: 1000, clientHeight: 1000, scrollTop: 0 };
  const document = {
    documentElement: {}, body: {}, scrollingElement: scroller,
    querySelectorAll: selector => selector === (semantic
      ? '[data-testid="cellInnerDiv"], [role="link"], [role="button"]'
      : '[data-testid="trend"], [data-testid="trendContainer"]') ? cards : [],
    querySelector: () => null, addEventListener() {}
  };
  const window = { innerHeight: 1000, scrollY: 0, addEventListener() {} };
  runInNewContext(script, {
    window, document, URL, URLSearchParams, Date, Map, Set, WeakMap, console,
    location: new URL('https://x.com/explore/tabs/trending'),
    chrome: { runtime: { onMessage: { addListener: fn => { listener = fn; } } } },
    MutationObserver: class { observe() {} },
    setTimeout: (fn, delay) => { if (delay === 650) queueMicrotask(fn); return 1; },
    clearTimeout() {}, getComputedStyle: () => ({})
  });
  return new Promise(resolve => listener({ type: 'yourtube:read-x-trending-topics', limit: 30 }, {}, resolve));
}

test('one visible X trend without an anchor is captured as a partial snapshot', async () => {
  const result = await readTopics(['1 · Trending in Romania\nSpotify']);
  assert.equal(result.ok, true);
  assert.equal(result.complete, false);
  assert.equal(result.count, 1);
  const url = new URL(result.topics[0].searchUrl);
  assert.equal(url.searchParams.get('q'), 'Spotify');
  assert.equal(url.searchParams.get('src'), 'trend_click');
  assert.equal(url.searchParams.get('vertical'), 'trends');
});

test('an empty trend page still reports failure', async () => {
  const result = await readTopics([]);
  assert.equal(result.ok, false);
});

test('clickable trend cards without anchors or test IDs are discovered', async () => {
  const result = await readTopics(['1 · Only on X · Trending\n#Example', '2 · Trending in Romania\nAnother topic'], true);
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.equal(result.topics[0].query, '#Example');
  assert.equal(result.topics[1].query, 'Another topic');
});

test('German Explore labels are recognized without using the heading as a query', async () => {
  const result = await readTopics(['1 · Trend in Deutschland\nBeispiel', '2 · Nur auf X · Trending\n#Thema'], true);
  assert.equal(result.count, 2);
  assert.equal(result.topics[0].query, 'Beispiel');
  assert.equal(result.topics[1].query, '#Thema');
});

test('Explore preserves visible trend context and volume', async () => {
  const result = await readTopics(['1 · Trending in Germany\nWeihnachten\nTrending with Frohes Fest\n26K posts']);
  assert.equal(result.topics[0].label, 'Weihnachten');
  assert.deepEqual(Array.from(result.topics[0].context), ['Trending in Germany', 'Trending with Frohes Fest', '26K posts']);
});
