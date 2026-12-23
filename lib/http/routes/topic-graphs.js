import { createTopicGraph, ensureTopicGraphSchema, expandTopicGraph, readTopicGraph, recordTopicObservation, recordTopicSearch } from '../../topic-graph.js';

const initialized = new WeakSet();
const graphPath = /^\/api\/topic-graphs\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:\/(expand|observations|searches))?$/i;

export async function handleTopicGraphRoute({ request, response, url, database, readBody, sendJson }) {
  const collection = url.pathname === '/api/topic-graphs';
  const match = graphPath.exec(url.pathname);
  if (!collection && !match) return false;
  try {
    if (!initialized.has(database)) {
      ensureTopicGraphSchema(database);
      initialized.add(database);
    }
    if (collection && request.method === 'GET') {
      const seed = String(url.searchParams.get('seedVideoId') || '');
      const rows = database.prepare(`SELECT graph_id AS id, seed_video_id AS seedVideoId, title, created_at AS createdAt
        FROM topic_graphs WHERE (? = '' OR seed_video_id = ?) ORDER BY created_at DESC LIMIT 100`).all(seed, seed);
      sendJson(response, 200, { graphs: rows });
    } else if (collection && request.method === 'POST') {
      const body = await readBody(request);
      const graph = createTopicGraph(database, String(body?.seedVideoId || '').slice(0, 100));
      sendJson(response, graph ? 200 : 404, graph || { error: 'Seed video not found.' });
    } else if (match && !match[2] && request.method === 'GET') {
      const graph = readTopicGraph(database, match[1]);
      sendJson(response, graph ? 200 : 404, graph || { error: 'Topic graph not found.' });
    } else if (match && match[2] && request.method === 'POST') {
      const body = match[2] === 'expand' ? null : await readBody(request);
      const graph = match[2] === 'expand' ? expandTopicGraph(database, match[1])
        : match[2] === 'observations' ? recordTopicObservation(database, match[1], body || {})
          : recordTopicSearch(database, match[1], body || {});
      sendJson(response, graph ? 200 : 404, graph || { error: 'Topic graph not found.' });
    } else {
      sendJson(response, 405, { error: 'Method not allowed.' });
    }
  } catch (error) {
    if (error instanceof RangeError || error instanceof SyntaxError) sendJson(response, 400, { error: error.message });
    else {
      console.error('[topic-graph]', error);
      sendJson(response, 500, { error: 'The topic graph could not be processed.' });
    }
  }
  return true;
}
