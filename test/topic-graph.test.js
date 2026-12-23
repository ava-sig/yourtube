import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createTopicGraph, ensureTopicGraphSchema, expandTopicGraph, readTopicGraph, recordTopicObservation, recordTopicSearch, topicSourceUrl } from '../lib/topic-graph.js';
import { handleTopicGraphRoute } from '../lib/http/routes/topic-graphs.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE videos (video_id TEXT PRIMARY KEY, title TEXT NOT NULL, url TEXT NOT NULL, published_at TEXT NOT NULL DEFAULT '');
    INSERT INTO videos VALUES
      ('seed', 'Anthropic joins Nasdaq 100', 'https://finance.yahoo.com/video/anthropic-12345.html', '2026-12-20T17:04:00Z'),
      ('yt', 'Anthropic Nasdaq 100 analysis', 'https://www.youtube.com/watch?v=abcdefghijk', '2026-12-21T12:00:00Z'),
      ('x', 'Anthropic Nasdaq reaction', 'https://x.com/analyst/status/123456789', ''),
      ('other', 'Cooking potatoes', 'https://www.youtube.com/watch?v=abcdefghij2', '');`);
  ensureTopicGraphSchema(db);
  return db;
}

test('graph expands across sources and preserves evidence without merging videos', () => {
  const db = fixture();
  try {
    const graph = createTopicGraph(db, 'seed');
    assert.equal(createTopicGraph(db, 'seed').id, graph.id);
    assert.equal(graph.plans.length, 2);
    const expanded = expandTopicGraph(db, graph.id);
    assert.deepEqual(expanded.nodes.map(node => node.source).sort(), ['x', 'yahoo', 'youtube']);
    assert.equal(expanded.edges.length, 2);
    assert.equal(expanded.edges[0].relation, 'candidate');
    assert.equal(expanded.edges[0].evidence[0].method, 'title-token-overlap');
    const updated = recordTopicObservation(db, graph.id, {
      url: 'https://x.com/renamed/status/123456789', title: 'Anthropic Nasdaq reaction',
      relation: 'related', query: 'Anthropic Nasdaq', note: 'Same event', agent: 'test'
    });
    assert.equal(updated.nodes.length, 3);
    assert.equal(updated.edges.length, 3);
    recordTopicObservation(db, graph.id, {
      url: 'https://x.com/analyst/status/123456789', title: 'Anthropic Nasdaq reaction',
      relation: 'related', query: 'Anthropic shares', note: 'Independent check', agent: 'second'
    });
    expandTopicGraph(db, graph.id);
    assert.equal(readTopicGraph(db, graph.id).edges.find(edge => edge.relation === 'related').evidence.length, 2);
    assert.equal(recordTopicSearch(db, graph.id, { source: 'x', query: 'Anthropic Nasdaq', status: 'completed' }).searches.length, 1);
    assert.throws(() => recordTopicObservation(db, graph.id, { url: 'https://example.com/', title: 'Bad' }), RangeError);
    assert.equal(readTopicGraph(db, graph.id).nodes.length, 3);
  } finally { db.close(); }
});

test('title index follows updates, inserts and deletes after first expansion', () => {
  const db = fixture();
  try {
    const graph = createTopicGraph(db, 'seed');
    expandTopicGraph(db, graph.id);
    db.exec(`INSERT INTO videos VALUES ('later', 'Anthropic Nasdaq debate', 'https://x.com/reader/status/987654321', '');`);
    assert.ok(expandTopicGraph(db, graph.id).nodes.some(node => node.videoId === 'later'));
    db.exec(`UPDATE videos SET title = 'Potato soup' WHERE video_id = 'later'; DELETE FROM videos WHERE video_id = 'other';`);
    const hits = db.prepare("SELECT rowid FROM topic_graph_titles WHERE topic_graph_titles MATCH 'potato'").all();
    assert.equal(hits.length, 1);
  } finally { db.close(); }
});

test('source links and route errors are handled without creating invalid graphs', async () => {
  assert.equal(topicSourceUrl('https://youtu.be/abcdefghijk').source, 'youtube');
  assert.equal(topicSourceUrl('https://x.com/user/status/123/video/1').url, 'https://x.com/user/status/123');
  assert.equal(topicSourceUrl('https://youtube.com.example.org/watch?v=abcdefghijk'), null);
  const db = fixture();
  const replies = [];
  const request = { method: 'POST' };
  try {
    assert.equal(await handleTopicGraphRoute({ request, response: {}, url: new URL('http://localhost/api/topic-graphs'), database: db,
      readBody: async () => ({ seedVideoId: 'missing' }), sendJson: (_res, status, body) => replies.push({ status, body }) }), true);
    assert.equal(replies[0].status, 404);
  } finally { db.close(); }
});
