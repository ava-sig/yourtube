import { randomUUID } from 'node:crypto';

const SOURCES = ['youtube', 'x', 'yahoo'];
const STOP_WORDS = new Set('the and for with from that this into over about what when why how are was were has have had will would could should just their they them his her our your its not but you all can says said new video watch live news'.split(' '));
const RELATIONS = new Set(['candidate', 'same_topic', 'related', 'disagrees', 'updates', 'unrelated']);
const clean = (value, limit = 500) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit);

export function topicTerms(title) {
  return [...new Set(clean(title).toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || [])]
    .filter(term => term.length >= 3 && !STOP_WORDS.has(term)).slice(0, 12);
}

export function topicSourceUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(host)) {
      const id = host === 'youtu.be' ? url.pathname.slice(1).split('/')[0]
        : url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})(?:\/|$)/)?.[1] || url.searchParams.get('v');
      return /^[\w-]{11}$/.test(id || '') ? { source: 'youtube', url: `https://www.youtube.com/watch?v=${id}` } : null;
    }
    if (['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com'].includes(host)) {
      const match = url.pathname.match(/^\/(?:([\w]+)\/status|i\/(?:web\/)?status)\/(\d+)(?:\/|$)/);
      return match ? { source: 'x', url: `https://x.com/${match[1] || 'i'}/status/${match[2]}` } : null;
    }
    if (host === 'finance.yahoo.com' && /^\/(?:videos?|news|markets)\/.+/.test(url.pathname)) {
      return { source: 'yahoo', url: `https://finance.yahoo.com${url.pathname}` };
    }
  } catch {}
  return null;
}

export function ensureTopicGraphSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS topic_graphs (
    graph_id TEXT PRIMARY KEY, seed_video_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS topic_graph_nodes (
    graph_id TEXT NOT NULL, node_id TEXT NOT NULL, source TEXT NOT NULL, source_url TEXT NOT NULL, source_key TEXT NOT NULL,
    video_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, published_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (graph_id, node_id), UNIQUE (graph_id, source_key)
  );
  CREATE TABLE IF NOT EXISTS topic_graph_edges (
    graph_id TEXT NOT NULL, from_node TEXT NOT NULL, to_node TEXT NOT NULL, relation TEXT NOT NULL,
    evidence_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (graph_id, from_node, to_node, relation)
  );
  CREATE TABLE IF NOT EXISTS topic_graph_searches (
    graph_id TEXT NOT NULL, source TEXT NOT NULL, query TEXT NOT NULL, status TEXT NOT NULL,
    note TEXT NOT NULL, checked_at TEXT NOT NULL, PRIMARY KEY (graph_id, source, query)
  );`);
}

// Built on first use so ordinary startup never waits for a library-wide index.
function ensureTitleIndex(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'topic_graph_titles'").get()) return;
  db.exec('BEGIN IMMEDIATE');
  try { db.exec(`
    CREATE VIRTUAL TABLE topic_graph_titles USING fts5(title, content='videos', content_rowid='rowid', tokenize='unicode61');
    CREATE TRIGGER topic_graph_titles_insert AFTER INSERT ON videos BEGIN
      INSERT INTO topic_graph_titles(rowid, title) VALUES (new.rowid, new.title); END;
    CREATE TRIGGER topic_graph_titles_delete AFTER DELETE ON videos BEGIN
      INSERT INTO topic_graph_titles(topic_graph_titles, rowid, title) VALUES ('delete', old.rowid, old.title); END;
    CREATE TRIGGER topic_graph_titles_update AFTER UPDATE OF title ON videos WHEN old.title <> new.title BEGIN
      INSERT INTO topic_graph_titles(topic_graph_titles, rowid, title) VALUES ('delete', old.rowid, old.title);
      INSERT INTO topic_graph_titles(rowid, title) VALUES (new.rowid, new.title); END;
    INSERT INTO topic_graph_titles(topic_graph_titles) VALUES ('rebuild');`);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function addNode(db, graphId, { source, url, videoId = '', title, publishedAt = '' }) {
  const sourceKey = source === 'x' ? `x:${url.split('/').pop()}` : `${source}:${url}`;
  const existing = db.prepare('SELECT node_id AS id FROM topic_graph_nodes WHERE graph_id = ? AND source_key = ?').get(graphId, sourceKey);
  if (existing) return existing.id;
  const id = randomUUID();
  db.prepare('INSERT INTO topic_graph_nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(graphId, id, source, url, sourceKey, videoId, title, clean(publishedAt, 40));
  return id;
}

function addEdge(db, graphId, from, to, relation, evidence) {
  if (from === to) throw new RangeError('A topic edge must connect two different nodes.');
  const prior = db.prepare('SELECT evidence_json AS value FROM topic_graph_edges WHERE graph_id = ? AND from_node = ? AND to_node = ? AND relation = ?').get(graphId, from, to, relation);
  const previous = prior ? JSON.parse(prior.value) : [];
  const entries = Array.isArray(previous) ? previous : [previous];
  if (!entries.some(entry => JSON.stringify(entry) === JSON.stringify(evidence))) entries.push(evidence);
  db.prepare(`INSERT INTO topic_graph_edges VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(graph_id, from_node, to_node, relation) DO UPDATE SET evidence_json = excluded.evidence_json, updated_at = excluded.updated_at`)
    .run(graphId, from, to, relation, JSON.stringify(entries), new Date().toISOString());
}

export function readTopicGraph(db, id) {
  const graph = db.prepare('SELECT graph_id AS id, seed_video_id AS seedVideoId, title, created_at AS createdAt FROM topic_graphs WHERE graph_id = ?').get(id);
  if (!graph) return null;
  const nodes = db.prepare('SELECT node_id AS id, source, source_url AS url, video_id AS videoId, title, published_at AS publishedAt FROM topic_graph_nodes WHERE graph_id = ? ORDER BY rowid').all(id);
  const edges = db.prepare('SELECT from_node AS "from", to_node AS "to", relation, evidence_json AS evidence, updated_at AS updatedAt FROM topic_graph_edges WHERE graph_id = ? ORDER BY rowid').all(id)
    .map(edge => ({ ...edge, evidence: JSON.parse(edge.evidence) }));
  const searches = db.prepare('SELECT source, query, status, note, checked_at AS checkedAt FROM topic_graph_searches WHERE graph_id = ? ORDER BY checked_at').all(id);
  const query = topicTerms(graph.title).slice(0, 8).join(' ') || graph.title;
  const plans = [
    { source: 'youtube', url: `https://www.youtube.com/results?${new URLSearchParams({ search_query: query })}` },
    { source: 'x', url: `https://x.com/search?${new URLSearchParams({ q: query, src: 'typed_query', f: 'live' })}` },
    { source: 'yahoo', url: `https://search.yahoo.com/search?${new URLSearchParams({ p: `site:finance.yahoo.com ${query}` })}` }
  ].filter(plan => plan.source !== nodes[0]?.source);
  return { ...graph, nodes, edges, searches, plans: plans.map(plan => ({ ...plan, query })) };
}

export function createTopicGraph(db, videoId) {
  const video = db.prepare('SELECT video_id AS id, title, url, published_at AS publishedAt FROM videos WHERE video_id = ?').get(videoId);
  if (!video) return null;
  const source = topicSourceUrl(video.url);
  if (!source) throw new RangeError('The seed must have a YouTube, X or Yahoo Finance source URL.');
  const existing = db.prepare('SELECT graph_id AS id FROM topic_graphs WHERE seed_video_id = ?').get(videoId);
  if (existing) return readTopicGraph(db, existing.id);
  const id = randomUUID();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO topic_graphs VALUES (?, ?, ?, ?)').run(id, videoId, video.title, new Date().toISOString());
    addNode(db, id, { ...source, videoId, title: video.title, publishedAt: video.publishedAt });
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return readTopicGraph(db, id);
}

export function expandTopicGraph(db, id) {
  const graph = readTopicGraph(db, id);
  if (!graph) return null;
  const seed = graph.nodes[0];
  const terms = topicTerms(graph.title);
  if (!terms.length) return graph;
  ensureTitleIndex(db);
  const match = terms.map(term => `"${term}"`).join(' OR ');
  const find = db.prepare(`SELECT v.video_id AS id, v.title, v.url, v.published_at AS publishedAt FROM topic_graph_titles
    JOIN videos v ON v.rowid = topic_graph_titles.rowid WHERE topic_graph_titles MATCH ?
    AND (lower(v.url) LIKE ? OR lower(v.url) LIKE ?)
    ORDER BY bm25(topic_graph_titles) LIMIT 100`);
  const patterns = { youtube: ['%youtube.com/%', '%youtu.be/%'], x: ['%x.com/%', '%twitter.com/%'], yahoo: ['%finance.yahoo.com/%', '%finance.yahoo.com/%'] };
  const matches = SOURCES.filter(source => source !== seed.source).flatMap(source => find.all(match, ...patterns[source]));
  const candidates = matches.flatMap(video => {
    const source = topicSourceUrl(video.url);
    if (!source || source.source === seed.source || video.id === graph.seedVideoId) return [];
    const candidateTerms = new Set(topicTerms(video.title));
    const shared = terms.filter(term => candidateTerms.has(term));
    const score = shared.length / new Set([...terms, ...candidateTerms]).size;
    if (shared.length < 2 && !(terms.length === 1 && candidateTerms.has(terms[0]))) return [];
    return [{ ...source, videoId: video.id, title: video.title, publishedAt: video.publishedAt, shared, score }];
  }).sort((a, b) => b.score - a.score);
  const counts = new Map();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const candidate of candidates) {
      if ((counts.get(candidate.source) || 0) >= 10) continue;
      counts.set(candidate.source, (counts.get(candidate.source) || 0) + 1);
      const node = addNode(db, id, candidate);
      // Re-expansion must preserve an agent's separately recorded assessment.
      addEdge(db, id, seed.id, node, 'candidate', { method: 'title-token-overlap', sharedTerms: candidate.shared, score: candidate.score });
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return readTopicGraph(db, id);
}

export function recordTopicObservation(db, id, input) {
  const graph = readTopicGraph(db, id);
  if (!graph) return null;
  const source = topicSourceUrl(input.url);
  const title = clean(input.title);
  const relation = clean(input.relation, 30) || 'candidate';
  const from = clean(input.fromNode, 36) || graph.nodes[0].id;
  if (!source || !title || !RELATIONS.has(relation) || !graph.nodes.some(node => node.id === from)) {
    throw new RangeError('A supported source URL, title, relation and existing parent node are required.');
  }
  const local = db.prepare('SELECT video_id AS id, url FROM videos WHERE url = ?').get(source.url);
  db.exec('BEGIN IMMEDIATE');
  try {
    const node = addNode(db, id, { ...source, title, videoId: local?.id || '', publishedAt: input.publishedAt });
    addEdge(db, id, from, node, relation, { method: 'agent', query: clean(input.query, 200), note: clean(input.note, 2000), agent: clean(input.agent, 100) });
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return readTopicGraph(db, id);
}

export function recordTopicSearch(db, id, input) {
  if (!readTopicGraph(db, id)) return null;
  const source = clean(input.source, 20);
  const query = clean(input.query, 200);
  const status = clean(input.status, 20);
  if (!SOURCES.includes(source) || !query || !['completed', 'no-results', 'failed'].includes(status)) {
    throw new RangeError('A source, query and completed, no-results or failed status are required.');
  }
  db.prepare(`INSERT INTO topic_graph_searches VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(graph_id, source, query) DO UPDATE SET status = excluded.status, note = excluded.note, checked_at = excluded.checked_at`)
    .run(id, source, query, status, clean(input.note, 1000), new Date().toISOString());
  return readTopicGraph(db, id);
}
