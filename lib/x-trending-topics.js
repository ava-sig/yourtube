// Keep historical topics and their video provenance while exposing only the
// topics observed in the latest nonempty Explore snapshot as current.
export function saveObservedXTrendingTopics(database, topics, now, { complete = true } = {}) {
  if (!topics.length) return;
  database.exec('BEGIN IMMEDIATE');
  try {
    // A partial browser snapshot cannot establish that unseen topics vanished.
    // The homepage independently expires observations older than two hours.
    if (complete) database.prepare('UPDATE x_trending_topics SET active = 0 WHERE active = 1').run();
    const upsert = database.prepare(`INSERT INTO x_trending_topics
      (topic_key, label, query, search_url, sort_position, first_seen, last_seen, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(topic_key) DO UPDATE SET label = excluded.label, query = excluded.query,
        search_url = excluded.search_url, sort_position = excluded.sort_position,
        last_seen = excluded.last_seen, active = 1`);
    for (const topic of topics) upsert.run(topic.topicKey, topic.label, topic.query,
      topic.searchUrl, topic.position, now, now);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
