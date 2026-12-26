import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { listActiveXHomepageTopics, saveObservedXTrendingTopics } from '../lib/x-trending-topics.js';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { setXTrendBlocked } from '../lib/x-trend-blacklist.js';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE x_trending_topics (topic_key TEXT PRIMARY KEY, label TEXT NOT NULL,
    query TEXT NOT NULL, search_url TEXT NOT NULL, sort_position INTEGER NOT NULL,
    first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, active INTEGER NOT NULL);
    CREATE TABLE x_trending_topic_videos (topic_key TEXT, video_id TEXT);
    CREATE TABLE x_trending_topic_observations (topic_key TEXT PRIMARY KEY, context_json TEXT NOT NULL, observed_at TEXT NOT NULL);`);
  return db;
}
const topic = (key, position = 0) => ({ topicKey: key, label: key, query: key, searchUrl: `https://x.com/search?q=${key}`, position });

test('complete snapshots retire unseen pills while retaining history and video associations', () => {
  const db = database();
  try {
    saveObservedXTrendingTopics(db, [topic('old'), topic('shared', 1)], 'first');
    db.prepare('INSERT INTO x_trending_topic_videos VALUES (?, ?)').run('old', 'video');
    saveObservedXTrendingTopics(db, [topic('shared'), topic('new', 1)], 'second');
    assert.deepEqual(db.prepare('SELECT topic_key FROM x_trending_topics WHERE active = 1 ORDER BY sort_position').all().map(row => row.topic_key), ['shared', 'new']);
    assert.equal(db.prepare('SELECT first_seen FROM x_trending_topics WHERE topic_key = ?').get('shared').first_seen, 'first');
    assert.equal(db.prepare('SELECT video_id FROM x_trending_topic_videos WHERE topic_key = ?').get('old').video_id, 'video');
    saveObservedXTrendingTopics(db, [], 'empty');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM x_trending_topics WHERE active = 1').get().n, 2);
  } finally { db.close(); }
});

test('partial snapshots preserve unseen observations and their timestamps', () => {
  const db = database();
  try {
    saveObservedXTrendingTopics(db, [topic('old'), topic('shared', 1)], 'first');
    saveObservedXTrendingTopics(db, [topic('shared')], 'second', { complete: false });
    assert.equal(db.prepare('SELECT active FROM x_trending_topics WHERE topic_key = ?').get('old').active, 1);
    assert.equal(db.prepare('SELECT last_seen FROM x_trending_topics WHERE topic_key = ?').get('old').last_seen, 'first');
    assert.equal(db.prepare('SELECT last_seen FROM x_trending_topics WHERE topic_key = ?').get('shared').last_seen, 'second');
  } finally { db.close(); }
});

test('a failed snapshot rolls back retirement', () => {
  const db = database();
  try {
    saveObservedXTrendingTopics(db, [topic('old')], 'first');
    assert.throws(() => saveObservedXTrendingTopics(db, [{ ...topic('bad'), label: null }], 'second'));
    assert.equal(db.prepare('SELECT active FROM x_trending_topics WHERE topic_key = ?').get('old').active, 1);
  } finally { db.close(); }
});

test('homepage controls retain old active topics until a complete scan retires them', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    const old = { ...topic('xtrend-11111111111111111111'), label: 'News', query: 'News' };
    const other = { ...topic('xtrend-22222222222222222222', 1), label: 'Music', query: 'Music' };
    saveObservedXTrendingTopics(db, [old, other], '2020-01-01T00:00:00.000Z');
    assert.equal(listActiveXHomepageTopics(db).length, 2);
    setXTrendBlocked(db, old.topicKey, true);
    assert.deepEqual(listActiveXHomepageTopics(db).map(item => item.key), [other.topicKey]);
    saveObservedXTrendingTopics(db, [old], '2026-01-01T00:00:00.000Z', { complete: false });
    assert.equal(listActiveXHomepageTopics(db).length, 1);
    saveObservedXTrendingTopics(db, [old], '2026-01-02T00:00:00.000Z');
    assert.equal(listActiveXHomepageTopics(db).length, 0);
    setXTrendBlocked(db, old.topicKey, false);
    assert.deepEqual(listActiveXHomepageTopics(db).map(item => item.key), [old.topicKey]);
  } finally { db.close(); }
});
