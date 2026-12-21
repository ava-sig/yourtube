export async function handleHomeFeedRoute({
  request, response, url, listHomeFeedVideos, mediaDiscoveryPaused,
  isYahooFinanceLiveFeed, torrentMediaSource, torrentSubtitleTracks,
  getStoredMediaPath, sendJson
}) {
  if (request.method !== 'GET' || url.pathname !== '/api/videos') return false;

  const paged = url.searchParams.get('paged') === '1';
  const requestedLimit = Number.parseInt(url.searchParams.get('limit'), 10);
  const requestedOffset = Number.parseInt(url.searchParams.get('offset'), 10);
  const limit = paged && Number.isInteger(requestedLimit) ? Math.max(24, Math.min(120, requestedLimit)) : 24;
  const offset = paged && Number.isInteger(requestedOffset) ? Math.max(0, Math.min(100_000, requestedOffset)) : 0;
  const provider = String(url.searchParams.get('provider') || '');
  const fetchedRows = await listHomeFeedVideos(paged ? { limit, offset, provider } : { provider });
  const hasMore = paged && fetchedRows.length > limit;
  const rows = hasMore ? fetchedRows.slice(0, limit) : fetchedRows;
  const videos = rows.map(video => {
    const detailedSourceAt = Date.parse(video.sourceDetailSeenAt || '');
    const channelSourceAt = Date.parse(video.sourceSeenAt || '');
    if (video.sourceDetailLabel && (!Number.isFinite(channelSourceAt) || !Number.isFinite(detailedSourceAt) || detailedSourceAt >= channelSourceAt)) {
      video.sourceLabel = `From ${video.sourceDetailLabel}`;
      video.sourceSeenAt = video.sourceDetailSeenAt;
    } else if (video.sourceChannelKey && video.sourceSeenAt &&
        (!video.sourceProvisionSeenAt || video.sourceSeenAt >= video.sourceProvisionSeenAt)) {
      const tabLabel = ({ home: 'Home', videos: 'Videos', shorts: 'Shorts', streams: 'Live', playlists: 'Playlists', community: 'Community' })[video.sourceTab] || 'Videos';
      video.sourceLabel = `From ${video.sourceChannelKey} · ${tabLabel}`;
    } else {
      video.sourceSeenAt = video.sourceProvisionSeenAt || video.seenAt;
      if (video.sourceProvisionCategory === 'other') video.sourceLabel = 'From YouTube page';
      else if (video.sourceProvisionCategory === 'direct') video.sourceLabel = 'From direct video ID';
      else if (video.sourceProvisionCategory === 'media-folder') video.sourceLabel = 'From media folder';
    }
    if (video.sourceProvider === 'yahoo' && !video.sourceLabel) video.sourceLabel = 'From Yahoo Finance';
    const yahooLive = isYahooFinanceLiveFeed({
      provider: video.sourceProvider, sourceId: video.sourceId, sourceUrl: video.sourceUrl
    });
    if (yahooLive) {
      video.isLive = true;
      video.isLiveFeed = 1;
      video.liveStatus = 'is_live';
      video.duration = 'LIVE';
    }
    const torrentSource = torrentMediaSource(video.id);
    if (torrentSource) {
      video.sourceProvider = 'torrent';
      video.sourceId = torrentSource.infoHash;
      video.torrentName = torrentSource.torrentName;
      video.subtitles = torrentSubtitleTracks(video.id);
    }
    if (video.downloaded && !getStoredMediaPath(video.id)) video.downloaded = 0;
    return video;
  }).filter(video => !mediaDiscoveryPaused() || Number(video.downloaded) === 1);
  sendJson(response, 200, paged ? { videos, offset, nextOffset: offset + rows.length, limit, hasMore } : videos);
  return true;
}
