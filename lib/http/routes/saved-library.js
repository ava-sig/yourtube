export function handleSavedLibraryRoute({
  request, response, url, listLikedVideos, listKeptVideos, listHistory,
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
    sendJson(response, 200, listHistory());
    return true;
  }

  return false;
}
