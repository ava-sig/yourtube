import { xTrendIsBlocked } from './x-trend-blacklist.js';

// Keep the last complete snapshot available until a newer complete snapshot
// retires it. A quiet acquisition worker must not erase the user's controls.
export function listActiveXHomepageTopics(database) {
  return database.prepare(`SELECT t.topic_key AS key, t.label AS title, t.query, t.sort_position AS position,
      t.first_seen AS discoveredAt, t.last_seen AS lastSeen,
      COALESCE((SELECT MAX(tv.last_seen) FROM x_trending_topic_videos tv WHERE tv.topic_key = t.topic_key), '') AS lastCapturedAt,
      (SELECT COUNT(*) FROM x_trending_topic_videos tv WHERE tv.topic_key = t.topic_key) AS videoCount,
      'x' AS provider, t.search_url AS sourceUrl
    FROM x_trending_topics t WHERE t.active = 1
    ORDER BY t.last_seen DESC, t.sort_position, t.label COLLATE NOCASE`).all()
    .filter(topic => !xTrendIsBlocked(database, topic))
    .map(({ query, ...topic }) => topic);
}

// Keep historical topics and their video provenance while exposing only the
// topics observed in the latest nonempty Explore snapshot as current.
export function saveObservedXTrendingTopics(database, topics, now, { complete = true } = {}) {
  if (!topics.length) return;
  database.exec('BEGIN IMMEDIATE');
  try {
    // A partial browser snapshot cannot establish that unseen topics vanished.
    // Retain unseen topics until a complete snapshot can retire them.
    if (complete) database.prepare('UPDATE x_trending_topics SET active = 0 WHERE active = 1').run();
    const upsert = database.prepare(`INSERT INTO x_trending_topics
      (topic_key, label, query, search_url, sort_position, first_seen, last_seen, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(topic_key) DO UPDATE SET label = excluded.label, query = excluded.query,
        search_url = excluded.search_url, sort_position = excluded.sort_position,
        last_seen = excluded.last_seen, active = 1`);
    const observation = database.prepare(`INSERT INTO x_trending_topic_observations
      (topic_key, context_json, observed_at) VALUES (?, ?, ?)
      ON CONFLICT(topic_key) DO UPDATE SET context_json = excluded.context_json, observed_at = excluded.observed_at`);
    for (const topic of topics) {
      upsert.run(topic.topicKey, topic.label, topic.query, topic.searchUrl, topic.position, now, now);
      observation.run(topic.topicKey, JSON.stringify(topic.context || []), now);
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
