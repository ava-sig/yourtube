export function handleSavedLibraryRoute({
  request, response, url, listLikedVideos, listKeptVideos, listHistory, historyPageCache,
  getStoredMediaPath, localizeCachedImages, sendJson
}) {
  if (request.method !== 'GET') return false;

  if (url.pathname === '/api/liked' || url.pathname === '/api/kept') {
    const rows = url.pathname === '/api/liked' ? listLikedVideos() : listKeptVideos();
    const videos = rows.map(video => {
      if (!getStoredMediaPath(video.id, video.kind)) video.downloaded = 0;
      return localizeCachedImages(video);
    });
    sendJson(response, 200, videos);
    return true;
  }

  if (url.pathname === '/api/history') {
    if (url.searchParams.get('paged') === '1') {
      try {
        const page = historyPageCache.get({
          limit: url.searchParams.get('limit') ?? 36,
          cursor: url.searchParams.get('cursor') || ''
        });
        sendJson(response, 200, page);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        sendJson(response, 400, { error: error.message });
      }
      return true;
    }
    sendJson(response, 200, listHistory());
    return true;
  }

  return false;
}
