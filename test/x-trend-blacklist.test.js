import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { listShorts } from '../lib/database/repositories/shorts.js';
import { xTrendIsBlocked, setXTrendBlocked, listXTrendBlacklist, listVideoXTrends, shortHasBlockedXTrend } from '../lib/x-trend-blacklist.js';
import { setTopicCharacterRule } from '../lib/x-topic-character-filter.js';

test('blocking any associated trend excludes a Short from Live without removing its record', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    const id = 'abcdefghijk';
    const keys = ['xtrend-11111111111111111111', 'xtrend-22222222222222222222'];
    db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
      VALUES (?, '', 'Fixture', '', '', '', '0:03', '', 'short', '', '', 0, '', '')`).run(id);
    const topic = db.prepare(`INSERT INTO x_trending_topics (topic_key, label, query, search_url, sort_position, first_seen, last_seen, active)
      VALUES (?, ?, ?, '', 0, '', '', 1)`);
    const membership = db.prepare("INSERT INTO x_trending_topic_videos (topic_key, video_id, first_seen, last_seen) VALUES (?, ?, '', '')");
    for (const [index, key] of keys.entries()) {
      topic.run(key, 'News ' + index, 'News ' + index);
      membership.run(key, id);
    }
    setXTrendBlocked(db, keys[0], true);
    assert.equal(xTrendIsBlocked(db, { topicKey: keys[0], label: 'News 0' }), true);
    assert.equal(listShorts(db).length, 1);
    assert.equal(listShorts(db)[0].hasBlockedXTrend, 1);
    assert.equal(shortHasBlockedXTrend(db, id), true);
    setXTrendBlocked(db, keys[1], true);
    assert.equal(listShorts(db).length, 1);
    assert.equal(listVideoXTrends(db, id).length, 2);
    assert.equal(listXTrendBlacklist(db).length, 2);
    setXTrendBlocked(db, keys[0], false);
    assert.equal(listShorts(db).length, 1);
    assert.equal(shortHasBlockedXTrend(db, id), true);
    setXTrendBlocked(db, keys[1], false);
    assert.equal(listShorts(db)[0].hasBlockedXTrend, 0);
    assert.equal(shortHasBlockedXTrend(db, id), false);
    setTopicCharacterRule(db, '1', true);
    assert.equal(listVideoXTrends(db, id).find(topic => topic.topicKey === keys[1]).blocked, 1);
    assert.equal(listVideoXTrends(db, id).find(topic => topic.topicKey === keys[0]).blocked, 0);
    assert.throws(() => setXTrendBlocked(db, 'xtrend-00000000000000000000', true));
  } finally { db.close(); }
});
