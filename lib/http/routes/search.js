export async function handleSearchRoute({ request, response, url, database, readBody, searchLibrary, mediaDiscoveryPaused, localizeCachedImages, sendJson }) {
  if (request.method === 'GET' && url.pathname === '/api/search-history') {
    const recentSearches = database.prepare(`SELECT h.search_id AS searchId, h.query, h.source, h.searched_at AS searchedAt
      FROM search_history h
      WHERE h.search_id = (
        SELECT latest.search_id FROM search_history latest
        WHERE latest.normalized_query = h.normalized_query AND latest.source = h.source
        ORDER BY latest.searched_at DESC, latest.search_id DESC LIMIT 1
      )
      ORDER BY h.searched_at DESC LIMIT 12`).all();
    sendJson(response, 200, recentSearches);
    return true;
  }

  if (request.method === 'POST' && url.pathname === '/api/search-history') {
    try {
      const payload = await readBody(request);
      const searchId = String(payload.searchId || '');
      const query = String(payload.query || '').trim().replace(/\s+/g, ' ').slice(0, 200);
      const selectedVideoId = /^[A-Za-z0-9_-]{11}$/.test(String(payload.selectedVideoId || ''))
        ? String(payload.selectedVideoId)
        : '';
      const source = payload.source === 'local' ? 'local' : 'youtube';
      if (!/^[a-f0-9-]{36}$/i.test(searchId) || query.length < 2) {
        sendJson(response, 400, { error: 'A valid search is required.' });
        return true;
      }
      const normalizedQuery = query.toLocaleLowerCase();
      const searchedAt = new Date().toISOString();
      database.prepare(`INSERT INTO search_history (search_id, query, normalized_query, searched_at, selected_video_id, source)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(search_id) DO UPDATE SET query = excluded.query,
        normalized_query = excluded.normalized_query,
        selected_video_id = CASE WHEN excluded.selected_video_id <> '' THEN excluded.selected_video_id ELSE search_history.selected_video_id END,
        source = excluded.source`)
        .run(searchId, query, normalizedQuery, searchedAt, selectedVideoId, source);
      const searchable = "lower(v.title || ' ' || v.channel || ' ' || v.meta)";
      const matches = database.prepare(`SELECT v.video_id AS id FROM videos v WHERE instr(${searchable}, lower(?)) > 0
        ORDER BY CASE WHEN instr(lower(v.title), lower(?)) > 0 THEN 0 ELSE 1 END,
          v.last_seen DESC, v.position ASC, v.video_id LIMIT 100`)
        .all(query, query);
      database.prepare('DELETE FROM search_history_results WHERE search_id = ?').run(searchId);
      const saveResult = database.prepare('INSERT INTO search_history_results (search_id, video_id, position) VALUES (?, ?, ?)');
      const sessionMatches = database.prepare('SELECT video_id AS id FROM search_results WHERE search_id = ? ORDER BY position ASC').all(searchId);
      const orderedMatches = [...new Set([...sessionMatches.map(video => video.id), ...matches.map(video => video.id)])];
      if (selectedVideoId && database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(selectedVideoId)) {
        orderedMatches.splice(Math.max(0, orderedMatches.indexOf(selectedVideoId)), orderedMatches.includes(selectedVideoId) ? 1 : 0);
        orderedMatches.unshift(selectedVideoId);
      }
      orderedMatches.forEach((videoId, position) => saveResult.run(searchId, videoId, position));
      if (selectedVideoId) {
        database.prepare(`INSERT INTO search_history_clicks (search_id, video_id, clicked_at) VALUES (?, ?, ?)
          ON CONFLICT(search_id, video_id) DO UPDATE SET clicked_at = excluded.clicked_at`)
          .run(searchId, selectedVideoId, searchedAt);
      }
      sendJson(response, 200, { saved: matches.length, searchedAt });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Search history could not be saved.' });
    }
    return true;
  }

  if (request.method === 'POST' && url.pathname === '/api/search-history-click') {
    try {
      const payload = await readBody(request);
      const searchId = String(payload.searchId || '');
      const videoId = String(payload.videoId || '');
      if (!/^[a-f0-9-]{36}$/i.test(searchId) || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
        sendJson(response, 400, { error: 'A valid search and video are required.' });
        return true;
      }
      const resultBelongsToSearch = database.prepare('SELECT 1 FROM search_history_results WHERE search_id = ? AND video_id = ?').get(searchId, videoId);
      if (!resultBelongsToSearch) {
        sendJson(response, 404, { error: 'This video is not part of that search.' });
        return true;
      }
      database.prepare(`INSERT INTO search_history_clicks (search_id, video_id, clicked_at) VALUES (?, ?, ?)
        ON CONFLICT(search_id, video_id) DO UPDATE SET clicked_at = excluded.clicked_at`)
        .run(searchId, videoId, new Date().toISOString());
      sendJson(response, 200, { saved: true });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Search selection could not be saved.' });
    }
    return true;
  }

  if (request.method !== 'GET' || url.pathname !== '/api/search') return false;

  const query = String(url.searchParams.get('q') || '').trim().slice(0, 200);
  const offlineSearch = mediaDiscoveryPaused();
  const source = offlineSearch || url.searchParams.get('source') === 'local' ? 'local' : 'youtube';
  const requestedLimit = Number.parseInt(url.searchParams.get('limit') || '5', 10);
  const requestedOffset = Number.parseInt(url.searchParams.get('offset') || '0', 10);
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(20, requestedLimit)) : 5;
  const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.min(1000000, requestedOffset)) : 0;
  if (!query) {
    sendJson(response, 200, { videos: [], total: 0, localTotal: 0, localVideos: [], offset, limit, hasMore: false });
    return true;
  }

  const { videos, total, localTotal, localVideos } = searchLibrary({
    query, source, offlineSearch, limit, offset
  });
  sendJson(response, 200, {
    videos: localizeCachedImages(videos), total, localTotal,
    localVideos: localizeCachedImages(localVideos), offset, limit,
    hasMore: offset + videos.length < total
  });
  return true;
}
