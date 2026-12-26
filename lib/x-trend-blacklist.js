import { topicIsBlocked } from './x-topic-character-filter.js';

export function xTrendIsBlocked(db, topic) {
  return Boolean(db.prepare('SELECT 1 FROM x_trend_blacklist WHERE topic_key = ?').get(topic.topicKey || topic.key))
    || topicIsBlocked(db, topic.label || topic.title, topic.query);
}
export function setXTrendBlocked(db, key, blocked, now = new Date().toISOString()) {
  if (!/^xtrend-[a-f0-9]{20}$/.test(key) || typeof blocked !== 'boolean'
    || !db.prepare('SELECT 1 FROM x_trending_topics WHERE topic_key = ?').get(key)) {
    throw new Error('Choose a known X trend.');
  }
  if (blocked) db.prepare('INSERT OR IGNORE INTO x_trend_blacklist (topic_key, blocked_at) VALUES (?, ?)').run(key, now);
  else db.prepare('DELETE FROM x_trend_blacklist WHERE topic_key = ?').run(key);
}
export function listXTrendBlacklist(db) {
  return db.prepare(`SELECT t.topic_key AS topicKey, t.label, b.blocked_at AS blockedAt
    FROM x_trend_blacklist b JOIN x_trending_topics t USING(topic_key) ORDER BY b.blocked_at DESC`).all();
}
export function listVideoXTrends(db, id) {
  return db.prepare(`SELECT t.topic_key AS topicKey, t.label, tv.last_seen AS lastSeen,
    t.query AS query,
    CASE WHEN b.topic_key IS NULL THEN 0 ELSE 1 END AS blocked
    FROM x_trending_topic_videos tv JOIN x_trending_topics t USING(topic_key)
    LEFT JOIN x_trend_blacklist b USING(topic_key)
    WHERE tv.video_id = ? ORDER BY tv.last_seen DESC, t.topic_key`).all(id)
    .map(({ query, ...topic }) => ({ ...topic, blocked: Number(Boolean(topic.blocked) || topicIsBlocked(db, topic.label, query)) }));
}
export function shortHasBlockedXTrend(db, id) {
  return Boolean(db.prepare(`SELECT 1 FROM x_trending_topic_videos tv
    JOIN x_trend_blacklist b USING(topic_key) WHERE tv.video_id = ? LIMIT 1`).get(id));
}
