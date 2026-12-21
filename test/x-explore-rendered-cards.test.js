import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../extension/external-media.js', import.meta.url), 'utf8');
const reader = source.slice(source.indexOf('  function isNonTopicTrendLine('), source.indexOf('  function xExploreScrollTarget('));

// Model X's clickable cards, whose innerText can be completely flattened.
function element(tag, attributes = {}, children = []) {
  const childNodes = children.map(child => typeof child === 'string' ? { nodeType: 3, nodeValue: child } : child);
  const matches = selector => selector.split(',').some(part => {
    const s = part.trim();
    if (s === 'button' || s === 'svg') return tag === s;
    if (s === 'a[href*="/search?q="]') return tag === 'a' && String(attributes.href || '').includes('/search?q=');
    const match = s.match(/^\[([^=]+)="([^"]+)"\]$/);
    return Boolean(match && attributes[match[1]] === match[2]);
  });
  const result = {
    nodeType: 1, childNodes, href: attributes.href || '', matches,
    get textContent() { return childNodes.map(n => n.nodeType === 3 ? n.nodeValue : n.textContent).join(''); },
    get innerText() { return this.textContent; },
    querySelectorAll(selector) {
      return childNodes.flatMap(n => n.nodeType === 1 ? [...(n.matches(selector) ? [n] : []), ...n.querySelectorAll(selector)] : []);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    contains(other) { return childNodes.some(n => n === other || n.nodeType === 1 && n.contains(other)); },
    closest() { return null; }
  };
  for (const child of childNodes) child.parentElement = result;
  return result;
}

test('Explore reads every flattened clickable card even when only one has a native search anchor', () => {
  const labels = ['Lesch', '#dasperfektedinner', 'Weihnachten', 'Wochenstart', 'Happy Yalda', 'Christmas',
    'Broder', '#S04BMG', 'Weihnachtswoche', '#frager', 'Prantl', 'Strom', 'GPT-Ada', 'BahnCard',
    'Die Mehrheit der Deutschen', 'Netze', 'Katja Diehl', 'Weihnachtsfest', 'Haftbefehl', 'Energie'];
  const cards = labels.map((label, index) => element('div', { role: 'link' }, [
    element('div', {}, [index === 4 ? 'Only on X · Trending' : index === 12 ? 'Technology · Trending' : 'Trending in Germany']),
    element('div', { dir: 'auto' }, [label]),
    ...(index % 2 ? [] : [element('div', {}, ['8,750 posts'])]),
    element('button', { role: 'button' }, ['More'])
  ]));
  cards.push(element('div', { role: 'link' }, [element('div', {}, ['Trending in Germany']),
    element('div', {}, ['Rücktritt von Dobrindt']),
    element('a', { href: 'https://x.com/search?q=%23DobrindtR%C3%BCcktritt&src=trend_click&vertical=trends' }, ['#DobrindtRücktritt'])]));
  const root = element('div', {}, cards);
  const context = {
    URL, location: new URL('https://x.com/explore/tabs/trending'),
    document: { querySelector: () => root, title: 'Explore / X' },
    cleanText: (s, max) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  };
  const read = runInNewContext(reader + '\nreadXTrendingTopics', context);
  const result = read(30);
  assert.equal(result.count, 21);
  assert.deepEqual(Array.from(result.topics.slice(0, 20), item => item.label), labels);
  assert.equal(result.topics[20].query, '#DobrindtRücktritt');
});

test('Explore finds cards without link roles, test IDs, or native anchors', () => {
  const cards = ['Lesch', 'Weihnachten', 'Die Mehrheit der Deutschen'].map(label => element('div', {}, [
    element('div', { dir: 'auto' }, ['Trending in Germany']),
    element('div', { dir: 'auto' }, [label]),
    element('button', { role: 'button' }, ['More'])
  ]));
  const root = element('div', {}, cards);
  const context = {
    URL, location: new URL('https://x.com/explore/tabs/trending'),
    document: { querySelector: () => root, title: 'Explore / X' },
    cleanText: (s, max) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  };
  const read = runInNewContext(reader + '\nreadXTrendingTopics', context);
  assert.deepEqual(Array.from(read(30).topics, item => item.label), ['Lesch', 'Weihnachten', 'Die Mehrheit der Deutschen']);
});
