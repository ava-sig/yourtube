(() => {
  if (window.__yourtubeYahooMediaControls) return;
  window.__yourtubeYahooMediaControls = true;

  const controls = new WeakMap();
  const liveControls = new Set();
  const states = new Map();
  let scanTimer = 0;

  const cleanText = (value, max = 5000) => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const yahooHost = hostname => hostname === 'yahoo.com' || hostname.endsWith('.yahoo.com');
  const yahooUuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
  function currentCollection() {
    const path = location.pathname.replace(/\/$/, '') || '/';
    const match = /^\/videos(?:\/([a-z0-9-]+|series\/[a-z0-9-]+))?$/i.exec(path);
    if (!match) return {};
    const key = match[1] || 'catalogue';
    const name = key === 'catalogue' ? 'Video catalogue' : key === 'latest' ? 'Latest'
      : cleanText(document.querySelector('main h1, h1')?.textContent || key.replace(/^series\//, '').replace(/-/g, ' '), 100);
    return { sourceCollectionKey: key, sourceCollectionLabel: 'Yahoo Finance · ' + name };
  }
  const isYahooArticleUrl = value => {
    try {
      const url = new URL(String(value || ''), location.href);
      return url.protocol === 'https:' && url.hostname === 'finance.yahoo.com'
        && /^\/(?:markets\/[^/]+\/articles|news)\/[^/]+\.html$/i.test(url.pathname);
    } catch { return false; }
  };
  const videoPageUrl = value => {
    try {
      const url = new URL(String(value || ''), location.href);
      if (url.protocol !== 'https:' || !yahooHost(url.hostname) || !/^\/videos?\/.+\d(?:-[a-z]+)?\.html$/i.test(url.pathname)) return '';
      // Yahoo's format=embed page is not a durable source URL for yt-dlp.
      if (url.searchParams.get('format')?.toLowerCase() === 'embed') url.searchParams.delete('format');
      return url.href;
    } catch { return ''; }
  };

  function videoObjects(value, found = []) {
    if (!value || typeof value !== 'object') return found;
    if (Array.isArray(value)) {
      value.forEach(item => videoObjects(item, found));
      return found;
    }
    const types = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
    if (types.some(type => String(type || '').toLowerCase() === 'videoobject')) found.push(value);
    for (const [key, nested] of Object.entries(value)) if (key !== '@context') videoObjects(nested, found);
    return found;
  }

  function sourceIdFor(object, sourceUrl, contentUrl = '') {
    const identifier = typeof object.identifier === 'string'
      ? object.identifier
      : typeof object.identifier?.value === 'string' ? object.identifier.value : '';
    if (/^[A-Za-z0-9_-]{8,200}$/.test(identifier)) return identifier;
    try {
      const streamMatch = new URL(String(contentUrl || '')).pathname.match(/\/hlsstreams\/([\da-f-]{36})\.m3u8$/i);
      if (streamMatch && yahooUuid.test(streamMatch[1])) return streamMatch[1];
    } catch {}
    try {
      const path = new URL(sourceUrl).pathname;
      return path.split('/').pop().replace(/\.html$/i, '').slice(-200);
    } catch { return ''; }
  }

  function publicationDetails(input) {
    const publishingText = cleanText(input, 200);
    const parts = publishingText.split(/\s+[•·]\s+/);
    let publisher = parts[0] || '';
    let publishedAge = parts.length > 1 ? parts.slice(1).join(' · ') : '';
    if (!publishedAge) {
      const ageMatch = publishingText.match(/(?:just now|\d+\s*(?:s|sec|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|mo|months?|y|years?)\s+ago)$/i);
      if (ageMatch) {
        publishedAge = ageMatch[0];
        publisher = publishingText.slice(0, -ageMatch[0].length).trim();
      }
    }
    return { publisher, publishedAge };
  }

  function readCaptures() {
    const objects = [];
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try { videoObjects(JSON.parse(script.textContent || ''), objects); } catch {}
    }
    return objects.map(object => {
      const candidateUrl = [object.embedUrl, object.url, object.mainEntityOfPage?.url]
        .map(value => typeof value === 'string' ? value : value?.url || '')
        .map(videoPageUrl).find(Boolean) || '';
      const rawContentUrl = typeof object.contentUrl === 'string' ? object.contentUrl : '';
      const sourceId = sourceIdFor(object, candidateUrl || location.href, rawContentUrl);
      const articleSource = !candidateUrl && isYahooArticleUrl(location.href) && yahooUuid.test(sourceId);
      const sourceUrl = candidateUrl || (articleSource ? location.href : '');
      if (!/^[A-Za-z0-9_-]{8,200}$/.test(sourceId)) return null;
      if (!sourceUrl || (articleSource && !yahooUuid.test(sourceId))) return null;
      const thumbnail = Array.isArray(object.thumbnailUrl) ? object.thumbnailUrl[0] : object.thumbnailUrl;
      const authorValue = Array.isArray(object.author) ? object.author[0] : object.author;
      const publisherValue = Array.isArray(object.publisher) ? object.publisher[0] : object.publisher;
      const publishingNode = [...document.querySelectorAll('.publishing')]
        .find(node => !node.closest('.related-video') && cleanText(node.textContent, 200));
      const pagePublication = publicationDetails(publishingNode?.textContent || '');
      const author = authorValue?.name || publisherValue?.name || pagePublication.publisher || 'Yahoo Finance';
      return {
        provider: 'yahoo',
        sourceId,
        sourceUrl,
        title: cleanText(object.name || '', 500),
        description: cleanText(object.description || '', 5000),
        authorName: cleanText(author, 200) || 'Yahoo Finance',
        publishedAge: pagePublication.publishedAge,
        thumbnail: typeof thumbnail === 'string' ? thumbnail : '',
        durationSeconds: parseDuration(object.duration),
        uploadDate: cleanText(object.uploadDate || '', 40)
      };
    }).filter(Boolean).filter((capture, index, captures) => captures.findIndex(other => other.sourceId === capture.sourceId) === index);
  }

  function idsFromPlayerData(player) {
    const ids = new Set();
    const nodes = new Set([player]);
    let ancestor = player.parentElement;
    for (let depth = 0; ancestor && depth < 4; depth += 1, ancestor = ancestor.parentElement) nodes.add(ancestor);
    for (const child of player.querySelectorAll?.('[data-yga], [data-video-id], [data-video-uuid], [data-uuid], [data-media-id]') || []) nodes.add(child);
    for (const node of [...nodes]) {
      for (const attribute of ['data-yga', 'data-video-id', 'data-video-uuid', 'data-uuid', 'data-media-id', 'data-player-data']) {
        const value = node.getAttribute?.(attribute) || '';
        try {
          const parsed = JSON.parse(value);
          const visit = item => {
            if (!item || typeof item !== 'object') return;
            if (Array.isArray(item)) { item.forEach(visit); return; }
            for (const [key, nested] of Object.entries(item)) {
              if (typeof nested === 'string' && /(?:uuid|video|content|destination|media|id)/i.test(key) && yahooUuid.test(nested)) ids.add(nested);
              visit(nested);
            }
          };
          visit(parsed);
        } catch {}
        for (const match of value.matchAll(/(?:hlsstreams\/|yDestinationContentUUID["'\s:=]+)([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})/ig)) ids.add(match[1]);
        if (yahooUuid.test(value.trim())) ids.add(value.trim());
      }
    }
    const video = player.matches?.('video') ? player : player.querySelector?.('video');
    for (const source of [video?.currentSrc, video?.src, ...[...(player.querySelectorAll?.('source[src]') || [])].map(item => item.src)]) {
      try {
        const match = new URL(source, location.href).pathname.match(/\/hlsstreams\/([\da-f-]{36})\.m3u8$/i);
        if (match && yahooUuid.test(match[1])) ids.add(match[1]);
      } catch {}
    }
    return [...ids];
  }

  function readPlayerPlaylist(player, knownCaptures) {
    const capturesById = new Map(knownCaptures.map(capture => [capture.sourceId, capture]));
    const video = player.matches?.('video') ? player : player.querySelector?.('video');
    const title = cleanText(player.getAttribute?.('data-title') || player.getAttribute?.('aria-label')
      || player.getAttribute?.('title') || video?.getAttribute('aria-label') || video?.getAttribute('title'), 500);
    const thumbnail = video?.poster || player.querySelector?.('img[src]')?.src || '';
    const durationSeconds = Number(video?.duration);
    for (const sourceId of idsFromPlayerData(player)) {
      if (capturesById.has(sourceId)) continue;
      capturesById.set(sourceId, {
        provider: 'yahoo', sourceId, sourceUrl: location.href,
        title: title.replace(/\s*[|–—-]\s*Yahoo Finance.*$/i, '') || `Yahoo video · ${sourceId}`,
        description: '', authorName: 'Yahoo Finance', publishedAge: '', thumbnail,
        durationSeconds: Number.isFinite(durationSeconds) && durationSeconds > 0 ? Math.floor(durationSeconds) : 0,
        uploadDate: ''
      });
    }
    return [...capturesById.values()];
  }

  function readRelatedCaptures() {
    const isCatalogue = /^\/videos(?:\/latest)?\/?$/i.test(location.pathname);
    const catalogRoot = isCatalogue
      ? document.querySelector('.main.yf-1vf9xy') || document.querySelector('.main') || document.querySelector('main') || document.body
      : null;
    const links = new Set(document.querySelectorAll('.related-video a[href*="/video/"], .related-video a[href*="/videos/"]'));
    for (const link of catalogRoot?.querySelectorAll('a[href*="/video/"], a[href*="/videos/"]') || []) links.add(link);
    const targetsByUrl = new Map();
    for (const link of links) {
      const sourceUrl = videoPageUrl(link.href);
      if (!sourceUrl) continue;
      const target = collectionCardForLink(link, sourceUrl);
      const previous = targetsByUrl.get(sourceUrl);
      const hasImage = Boolean(target.player.querySelector('img, picture'));
      if (!previous || (!previous.hasImage && hasImage)) targetsByUrl.set(sourceUrl, { ...target, sourceUrl, hasImage });
    }
    return [...targetsByUrl.values()].flatMap(({ card, player, sourceUrl }) => {
      let cardMetadata = {};
      let metadataNode = player;
      for (let depth = 0; metadataNode && depth < 5 && !cardMetadata.yDestinationContentUUID; depth += 1, metadataNode = metadataNode.parentElement) {
        try { cardMetadata = JSON.parse(metadataNode.getAttribute('data-yga') || '{}'); } catch { cardMetadata = {}; }
      }
      const sourceId = String(cardMetadata.yDestinationContentUUID || sourceIdFor({}, sourceUrl) || '').trim();
      if (!/^[A-Za-z0-9_-]{8,200}$/.test(sourceId)) return [];
      const image = player.querySelector('img') || card.querySelector('img');
      const titleNode = card.querySelector('h1, h2, h3, h4, [data-testid*="title"]');
      const title = cleanText(titleNode?.textContent || player.getAttribute('title') || player.getAttribute('aria-label')
        || image?.alt || player.textContent || '', 500);
      const durationLabel = cleanText(card.querySelector('.play-icon, [class*="duration"], [data-testid*="duration"]')?.textContent
        || card.textContent.match(/\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b/)?.[0] || '', 30);
      const durationSeconds = parseDuration(durationLabel) || parseClockDuration(durationLabel);
      const { publisher, publishedAge } = publicationDetails(card.querySelector('.publishing, [class*="publishing"], [data-testid*="publish"]')?.textContent || '');
      return [{
        player,
        capture: {
          provider: 'yahoo', sourceId, sourceUrl,
          title,
          description: '',
          authorName: publisher || 'Yahoo Finance',
          publishedAge,
          thumbnail: image?.currentSrc || image?.src || image?.getAttribute('data-src') || '',
          durationSeconds,
          uploadDate: ''
        }
      }];
    });
  }

  function collectionCardForLink(link, sourceUrl) {
    let fallback = { card: link, player: link };
    for (let node = link, depth = 0; node && depth < 8; depth += 1, node = node.parentElement) {
      const anchors = [
        ...(node.matches?.('a[href]') ? [node] : []),
        ...node.querySelectorAll('a[href]')
      ].filter(anchor => videoPageUrl(anchor.href) === sourceUrl);
      if (!anchors.length) continue;
      const imageAnchor = anchors.find(anchor => anchor.querySelector('img, picture'));
      if (imageAnchor) return { card: node, player: imageAnchor };
      fallback = { card: node, player: link };
      if (node.matches?.('article, li, [data-testid="storyitem"]')) break;
    }
    return fallback;
  }

  function readCollectionCaptures(knownCaptures) {
    if (!/^\/videos\/(?:[a-z0-9-]+|series\/[^/]+)\/?$/i.test(location.pathname)) return [];

    const collection = currentCollection();
    const capturesByUrl = new Map(knownCaptures.map(capture => [capture.sourceUrl, capture]));
    const targetsByUrl = new Map();
    for (const link of document.querySelectorAll('a[href*="/video/"]')) {
      const sourceUrl = videoPageUrl(link.href);
      if (!sourceUrl) continue;
      const target = collectionCardForLink(link, sourceUrl);
      const previous = targetsByUrl.get(sourceUrl);
      const hasImage = Boolean(target.player.querySelector('img, picture'));
      if (!previous || (!previous.hasImage && hasImage)) targetsByUrl.set(sourceUrl, { ...target, hasImage });
    }

    return [...targetsByUrl.entries()].map(([sourceUrl, target]) => {
      const { card, player } = target;
      const baseCapture = capturesByUrl.get(sourceUrl) || {};
      let cardMetadata = {};
      for (let node = player, depth = 0; node && depth < 5; depth += 1, node = node.parentElement) {
        try {
          cardMetadata = JSON.parse(node.getAttribute('data-yga') || '{}');
        } catch { cardMetadata = {}; }
        if (cardMetadata.yDestinationContentUUID) break;
      }
      const sourceId = String(cardMetadata.yDestinationContentUUID || baseCapture.sourceId || sourceIdFor({}, sourceUrl) || '').trim();
      if (!/^[A-Za-z0-9_-]{8,200}$/.test(sourceId)) return null;

      const image = player.querySelector('img') || card.querySelector('img');
      const titleNode = card.querySelector('h1, h2, h3, h4, [data-testid*="title"]');
      const rawTitle = titleNode?.textContent || player.getAttribute('title') || player.getAttribute('aria-label')
        || image?.alt || player.textContent || '';
      const title = cleanText(rawTitle, 500).replace(/\s+(?:(?:\d{1,2}:)?\d{1,2}:\d{2})$/, '');
      const durationText = cleanText(card.querySelector('.play-icon, [class*="duration"], [data-testid*="duration"]')?.textContent
        || card.textContent.match(/\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b/)?.[0] || '', 30);
      const publicationNode = card.querySelector('.publishing, [class*="publishing"], [data-testid*="publish"]');
      const { publisher, publishedAge } = publicationDetails(publicationNode?.textContent || '');
      return {
        player,
        capture: {
          provider: 'yahoo',
          sourceId,
          sourceUrl,
          ...collection,
          title: baseCapture.title || title,
          description: baseCapture.description || '',
          authorName: baseCapture.authorName || publisher || 'Yahoo Finance',
          publishedAge: baseCapture.publishedAge || publishedAge,
          thumbnail: baseCapture.thumbnail || image?.currentSrc || image?.src || image?.getAttribute('data-src') || '',
          durationSeconds: baseCapture.durationSeconds || parseDuration(durationText) || parseClockDuration(durationText),
          uploadDate: baseCapture.uploadDate || ''
        }
      };
    }).filter(Boolean);
  }

  function parseDuration(value) {
    const match = String(value || '').match(/^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
    if (!match) return 0;
    const seconds = (Number(match[1]) || 0) * 3600 + (Number(match[2]) || 0) * 60 + (Number(match[3]) || 0);
    return Number.isFinite(seconds) ? Math.floor(seconds) : 0;
  }

  function parseClockDuration(value) {
    const match = String(value || '').match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
    if (!match) return 0;
    return (Number(match[1]) || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }

  function sendRuntimeMessage(message) {
    return new Promise((resolve, reject) => {
      try {
        if (!chrome.runtime?.id) {
          reject(new Error('YourTube extension is unavailable. Reload the extension and refresh this Yahoo tab.'));
          return;
        }
        chrome.runtime.sendMessage(message, response => {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message || 'YourTube extension could not respond.'));
          else resolve(response || { ok: false, error: 'The YourTube extension returned no response.' });
        });
      } catch (error) { reject(error); }
    });
  }

  function label(state) {
    const count = Math.max(1, Number(state.batchCount) || 1);
    if (state.status === 'submitting') return count > 1 ? `Sending ${count} videos to YourTube` : 'Sending to YourTube';
    if (state.status === 'downloading') return count > 1 ? `Downloading ${count} videos · ${Math.floor(state.progress || 0)}%` : `Downloading · ${Math.floor(state.progress || 0)}%`;
    if (state.status === 'queued') return count > 1 ? `Queued ${count} videos` : 'Queued';
    if (state.status === 'ready') return 'Play locally';
    if (state.status === 'error') return 'Retry download';
    return 'Download to YourTube';
  }

  function paint(state) {
    for (const control of liveControls) {
      if (control.sourceId !== state.sourceId || !control.host.isConnected) continue;
      control.host.dataset.state = state.status;
      control.button.style.setProperty('--progress', `${Math.max(0, Math.min(100, Number(state.progress) || 0))}%`);
      control.button.innerHTML = state.status === 'ready'
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>'
        : state.status === 'error'
          ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v7m0 3v.1M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z"/></svg>'
          : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11m0 0 4-4m-4 4-4-4M5 18h14"/></svg>';
      control.button.setAttribute('aria-label', label(state));
      control.button.title = [label(state), state.message].filter(Boolean).join('\n');
      control.caption.textContent = ['idle', 'ready'].includes(state.status) ? '' : label(state);
    }
  }

  function setState(sourceId, changes) {
    const state = { ...(states.get(sourceId) || { sourceId, status: 'idle', progress: 0 }), ...changes, sourceId };
    states.set(sourceId, state);
    paint(state);
    return state;
  }

  function schedulePoll(sourceId, delay = 1500) {
    const state = states.get(sourceId);
    if (!state?.localId || !liveControls.size) return;
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(async () => {
      if (![...liveControls].some(control => control.sourceId === sourceId && control.host.isConnected)) return;
      try {
        const ids = [...new Set(state.batchLocalIds?.length ? state.batchLocalIds : [state.localId])];
        const results = await Promise.all(ids.map(videoId => sendRuntimeMessage({ type: 'yourtube:get-yahoo-download-progress', videoId })));
        const failedResponse = results.find(result => !result?.ok);
        if (failedResponse) throw new Error(failedResponse.error || 'Could not read download progress.');
        const downloads = results.map(result => result.download || {});
        if (downloads.length <= 1) {
          applyDownload(sourceId, downloads[0] || {});
          return;
        }
        if (downloads.every(download => download.status === 'ready')) {
          setState(sourceId, { status: 'ready', progress: 100, message: '', localId: state.localId });
          clearTimeout(state.pollTimer);
          return;
        }
        const failed = downloads.find(download => download.status === 'error' && !['pending', 'running', 'waiting-live', 'paused-offline'].includes(download.retryStatus));
        if (failed) {
          setState(sourceId, { status: 'error', message: failed.message || 'At least one playlist video failed to download.' });
          return;
        }
        const downloading = downloads.some(download => download.status === 'downloading');
        const progress = downloads.reduce((sum, download) => sum + (Number(download.progress) || 0), 0) / downloads.length;
        const readyCount = downloads.filter(download => download.status === 'ready').length;
        setState(sourceId, {
          status: downloading ? 'downloading' : 'queued', progress,
          message: `${readyCount} of ${downloads.length} videos ready`
        });
        schedulePoll(sourceId, downloading ? 1200 : 3000);
      } catch (error) { setState(sourceId, { status: 'error', message: error?.message || 'Could not read download progress.' }); }
    }, delay);
  }

  function applyDownload(sourceId, download = {}) {
    const state = states.get(sourceId) || { sourceId };
    if (download.status === 'ready') {
      setState(sourceId, { status: 'ready', progress: 100, message: '', localId: state.localId || download.id });
      clearTimeout(state.pollTimer);
      return;
    }
    const retryPending = ['pending', 'running', 'waiting-live', 'paused-offline'].includes(download.retryStatus);
    if (download.status === 'error' && !retryPending) {
      setState(sourceId, { status: 'error', progress: Number(download.progress) || 0, message: download.message || 'The download failed.' });
      return;
    }
    const downloading = download.status === 'downloading';
    setState(sourceId, {
      status: downloading ? 'downloading' : 'queued',
      progress: Number(download.progress) || 0,
      message: download.stage || download.message || 'Waiting for the YourTube download queue.'
    });
    schedulePoll(sourceId, downloading ? 1200 : 3000);
  }

  async function activate(control) {
    const state = states.get(control.sourceId);
    if (!state || ['submitting', 'downloading', 'queued'].includes(state.status)) return;
    if (state.status === 'ready' && state.localId) {
      try {
        const result = await sendRuntimeMessage({ type: 'yourtube:open-yahoo-local-media', videoId: state.localId });
        if (!result?.ok) throw new Error(result?.error || 'Could not open the local copy.');
      } catch (error) { setState(control.sourceId, { status: 'error', message: error?.message || 'Could not open local playback.' }); }
      return;
    }
    const captures = [...new Map((control.captures || [control.capture]).map(capture => [capture.sourceId, capture])).values()];
    setState(control.sourceId, {
      status: 'submitting', progress: 0, batchCount: captures.length,
      message: captures.length > 1 ? `Sending all ${captures.length} playlist videos to YourTube…` : 'Sending the Yahoo video to YourTube…'
    });
    try {
      const queued = [];
      const errors = [];
      for (const capture of captures) {
        try {
          const result = await sendRuntimeMessage({ type: 'yourtube:queue-yahoo-media', capture });
          if (!result?.ok) throw new Error(result?.error || 'Could not queue this Yahoo video.');
          queued.push(result);
        } catch (error) { errors.push(error?.message || 'A playlist video could not be queued.'); }
      }
      if (!queued.length) throw new Error(errors[0] || 'Could not queue the Yahoo videos.');
      const first = queued[0];
      const localIds = queued.map(result => result.id).filter(Boolean);
      if (errors.length) {
        setState(control.sourceId, {
          status: 'error', localId: first.id, batchLocalIds: localIds,
          message: `Queued ${queued.length} of ${captures.length} videos. ${errors[0]}`
        });
        return;
      }
      const allReady = queued.every(result => result.download?.status === 'ready');
      if (allReady) {
        setState(control.sourceId, { status: 'ready', localId: first.id, batchLocalIds: localIds, progress: 100, message: '' });
        const opened = await sendRuntimeMessage({ type: 'yourtube:open-yahoo-local-media', videoId: first.id });
        if (!opened?.ok) throw new Error(opened?.error || 'Could not open the local copy.');
        return;
      }
      setState(control.sourceId, { status: 'queued', localId: first.id, batchLocalIds: localIds, batchCount: captures.length, message: `Queued all ${queued.length} playlist videos.` });
      if (queued.length === 1) applyDownload(control.sourceId, first.download || {});
      else schedulePoll(control.sourceId, 800);
    } catch (error) { setState(control.sourceId, { status: 'error', message: error?.message || 'Could not queue this Yahoo video.' }); }
  }

  function position(control) {
    if (!control.host.isConnected || !control.player?.isConnected) return;
    const rect = control.player.getBoundingClientRect();
    if (rect.width < 64 || rect.height < 40 || rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) {
      control.host.style.visibility = 'hidden';
      return;
    }
    const buttonSize = Math.max(30, Math.min(48, Math.round(Math.min(rect.width, rect.height) * 0.78)));
    const hostWidth = buttonSize + 8;
    const hostHeight = buttonSize + 20;
    control.host.style.width = `${hostWidth}px`;
    control.host.style.height = `${hostHeight}px`;
    control.button.style.width = `${buttonSize}px`;
    control.button.style.height = `${buttonSize}px`;
    control.caption.style.top = `${buttonSize + 3}px`;
    control.host.style.visibility = 'visible';
    control.host.style.left = `${Math.max(4, Math.min(innerWidth - hostWidth, rect.right - buttonSize - 4))}px`;
    control.host.style.top = `${Math.max(4, Math.min(innerHeight - hostHeight, rect.top + 4))}px`;
    control.host.dataset.hovered = String(control.hovered || control.host.matches(':hover') || control.button.matches(':hover') || control.player.matches(':hover'));
  }

  function addControl(player, capture, captures = [capture]) {
    let control = controls.get(player);
    if (control?.host.isConnected) {
      control.capture = capture;
      control.captures = captures;
      control.sourceId = capture.sourceId;
      position(control);
      paint(states.get(capture.sourceId) || setState(capture.sourceId, { capture, batchCount: captures.length }));
      return;
    }
    const host = document.createElement('div');
    host.className = 'yourtube-yahoo-media-control';
    host.style.cssText = 'position:fixed;z-index:2147483647;width:64px;height:68px;pointer-events:none;visibility:hidden;';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `<style>
      :host{font-family:Arial,sans-serif}.wrap{position:relative;width:64px;height:68px;pointer-events:none}.action{position:absolute;top:0;right:4px;width:48px;height:48px;padding:0;display:grid;place-items:center;border:2px solid #ffffff80;border-radius:50%;background:conic-gradient(#fb3152 var(--progress,0%),#ffffff45 0) padding-box,#101113;box-shadow:0 3px 14px #0009;color:#fff;cursor:pointer;pointer-events:auto;opacity:0;transform:translateY(3px) scale(.94);transition:opacity .15s ease,transform .15s ease}.action::before{content:"";position:absolute;inset:4px;border-radius:50%;background:#17191cef;z-index:0}.action svg{position:relative;z-index:1;width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}.action[data-state="ready"] svg{fill:currentColor;stroke:none}.action:hover{transform:scale(1.04)}.caption{position:absolute;top:51px;right:0;max-width:200px;padding:4px 7px;border-radius:5px;background:#111e;color:#fff;font-size:11px;white-space:nowrap;pointer-events:none}:host([data-hovered="true"]) .action,:host([data-state="submitting"]) .action,:host([data-state="queued"]) .action,:host([data-state="downloading"]) .action,:host([data-state="ready"]) .action,:host([data-state="error"]) .action{opacity:1;transform:translateY(0) scale(1)}:host([data-state="ready"]) .action{border-color:#93ddb3}.caption:empty{display:none}
    </style><div class="wrap"><button class="action" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11m0 0 4-4m-4 4-4-4M5 18h14"/></svg></button><span class="caption"></span></div>`;
    const button = shadow.querySelector('button');
    control = { player, host, button, caption: shadow.querySelector('.caption'), sourceId: capture.sourceId, capture, captures, hovered: false };
    controls.set(player, control);
    liveControls.add(control);
    host.addEventListener('mouseenter', () => { control.hovered = true; host.dataset.hovered = 'true'; });
    host.addEventListener('mouseleave', () => { control.hovered = false; position(control); });
    button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); void activate(control); });
    player.addEventListener('pointerenter', () => { control.hovered = true; host.dataset.hovered = 'true'; }, { passive: true });
    player.addEventListener('pointerleave', () => { control.hovered = false; position(control); }, { passive: true });
    (document.body || document.documentElement).append(host);
    position(control);
    setState(capture.sourceId, { capture, batchCount: captures.length });
  }

  function scan() {
    scanTimer = 0;
    const captures = readCaptures();
    const collectionTargets = readCollectionCaptures(captures);
    const players = [...new Set(document.querySelectorAll('video, [data-testid="video-player"], [data-testid="videoPlayer"], [data-testid*="player"]'))]
      .filter(player => {
        const rect = player.getBoundingClientRect();
        return rect.width >= 80 && rect.height >= 70;
      })
      .sort((a, b) => {
        const first = a.getBoundingClientRect();
        const second = b.getBoundingClientRect();
        return second.width * second.height - first.width * first.height;
      });
    const targets = [];
    if (players.length) {
      if (isYahooArticleUrl(location.href) || videoPageUrl(location.href)) {
        const playerCaptures = isYahooArticleUrl(location.href)
          ? captures
          : captures.filter(capture => capture.sourceUrl === location.href);
        const playlistCaptures = readPlayerPlaylist(players[0], playerCaptures);
        if (playlistCaptures.length) targets.push({ player: players[0], capture: playlistCaptures[0], captures: playlistCaptures });
      } else if (collectionTargets.length) {
        const playerIds = new Set(idsFromPlayerData(players[0]));
        const playerTarget = collectionTargets.find(target => playerIds.has(target.capture.sourceId));
        if (playerTarget) targets.push({ player: players[0], capture: playerTarget.capture });
      }
    }
    targets.push(...readRelatedCaptures());
    targets.push(...collectionTargets);
    const targetPlayers = new Set(targets.map(target => target.player));
    for (const control of [...liveControls]) {
      if (!targetPlayers.has(control.player)) {
        control.host.remove();
        liveControls.delete(control);
        const hasSibling = [...liveControls].some(other => other.sourceId === control.sourceId);
        if (!hasSibling) clearTimeout(states.get(control.sourceId)?.pollTimer);
      }
    }
    for (const target of targets) addControl(target.player, target.capture, target.captures || [target.capture]);
    for (const control of [...liveControls]) {
      if (!control.player.isConnected) {
        control.host.remove();
        liveControls.delete(control);
        continue;
      }
      position(control);
    }
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(scan, 350);
  }

  const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

  function yahooCatalogueSignals() {
    const root = document.querySelector('.main.yf-1vf9xy') || document.querySelector('.main') || document.querySelector('main');
    const links = [...document.querySelectorAll('a[href*="/video/"], a[href*="/videos/"]')]
      .filter(link => videoPageUrl(link.href));
    return {
      rootFound: Boolean(root),
      rootTextLength: cleanText(root?.innerText || '', 5000).length,
      videoLinks: links.length,
      jsonLdVideos: readCaptures().length,
      cardCaptures: readRelatedCaptures().length,
      readyState: document.readyState
    };
  }

  async function runAutomaticYahooAcquisition(limit = 10, acquisition = {}) {
    const startedAt = Date.now();
    const acquisitionLog = (...details) => console.info(`[YourTube acquisition][Yahoo Finance][run ${acquisition.runId || 'unassigned'}][acquisition ${acquisition.acquisitionId || 'unassigned'}]`, ...details);
    if (location.hostname !== 'finance.yahoo.com' || !/^\/videos(?:\/latest)?\/?$/i.test(location.pathname)) {
      throw new Error('Automatic Yahoo acquisition must run on the Yahoo Finance video catalogue or Latest page.');
    }
    acquisitionLog('Started.', { url: location.href, readyState: document.readyState, limit });
    const capturesById = new Map();
    const scanTarget = Math.min(50, Math.max(limit, limit * 5));
    // tabs.onUpdated(status=complete) means the document loaded; Yahoo's
    // catalogue is hydrated later by its client renderer. Keep the tab alive
    // until the video rail appears or the hydration window has genuinely run.
    let previousHydrationSignature = '';
    let stableHydrationRounds = 0;
    let hydrationSignals = yahooCatalogueSignals();
    for (let round = 0; round < 36; round += 1) {
      const signature = JSON.stringify(hydrationSignals);
      stableHydrationRounds = signature === previousHydrationSignature ? stableHydrationRounds + 1 : 0;
      previousHydrationSignature = signature;
      if ((hydrationSignals.cardCaptures || hydrationSignals.jsonLdVideos) && stableHydrationRounds >= 2) break;
      if (round < 35) {
        await wait(500);
        hydrationSignals = yahooCatalogueSignals();
        if ((round + 1) % 6 === 0) {
          acquisitionLog('Still waiting for Yahoo catalogue hydration.', {
            elapsedMs: Date.now() - startedAt, round: round + 1, ...hydrationSignals
          });
        }
      }
    }
    acquisitionLog('Catalogue hydration check finished.', hydrationSignals);

    let previousSignature = '';
    let quietBottomRounds = 0;
    const scanStartedAt = Date.now();
    for (let round = 0; round < 30; round += 1) {
      const jsonLdCaptures = readCaptures();
      const domCaptures = readRelatedCaptures();
      for (const capture of jsonLdCaptures) {
        if (capture?.sourceId && !capturesById.has(capture.sourceId)) capturesById.set(capture.sourceId, capture);
      }
      for (const item of domCaptures) {
        const capture = item?.capture;
        if (capture?.sourceId && !capturesById.has(capture.sourceId)) capturesById.set(capture.sourceId, capture);
      }
      if (capturesById.size >= scanTarget) break;
      if ((round + 1) % 5 === 0) {
        acquisitionLog('Catalogue scan progress.', {
          round: round + 1, found: capturesById.size, target: scanTarget,
          domCards: domCaptures.length, jsonLdVideos: jsonLdCaptures.length,
          scrollY: window.scrollY, scrollHeight: (document.scrollingElement || document.documentElement).scrollHeight
        });
      }
      const scanSignature = JSON.stringify({
        captures: capturesById.size,
        cards: domCaptures.length,
        jsonLd: jsonLdCaptures.length,
        links: yahooCatalogueSignals().videoLinks,
        height: (document.scrollingElement || document.documentElement).scrollHeight
      });
      const pageChanged = scanSignature !== previousSignature;
      previousSignature = scanSignature;
      const root = document.scrollingElement || document.documentElement;
      const currentY = window.scrollY || root.scrollTop || 0;
      const maxScrollY = Math.max(0, root.scrollHeight - window.innerHeight);
      const atBottom = currentY >= maxScrollY - 100;
      if (atBottom) {
        quietBottomRounds = pageChanged ? 0 : quietBottomRounds + 1;
        if (quietBottomRounds >= 4 && Date.now() - scanStartedAt >= 8_000) break;
        await wait(1200);
        continue;
      }
      quietBottomRounds = 0;
      const nextY = Math.min(maxScrollY, currentY + Math.max(600, Math.floor(window.innerHeight * 0.82)));
      if (nextY <= currentY) { await wait(1200); continue; }
      window.scrollTo({ top: nextY, behavior: 'instant' });
      await wait(1100);
    }

    const collection = currentCollection();
    const candidates = [...capturesById.values()].slice(0, scanTarget).map(capture => ({ ...capture, ...collection }));
    acquisitionLog('Page scan finished.', {
      jsonLdVideos: readCaptures().length,
      domCards: readRelatedCaptures().length,
      found: capturesById.size,
      candidates: candidates.length,
      limit,
      hydrationSignals,
      ids: candidates.map(capture => capture.sourceId),
      scrollY: window.scrollY,
      scrollHeight: (document.scrollingElement || document.documentElement).scrollHeight
    });
    if (!candidates.length) {
      const pageState = { title: document.title, bodyText: cleanText(document.body?.innerText || '', 500), readyState: document.readyState };
      acquisitionLog('No video cards recognized.', pageState);
      return { ok: false, error: 'Yahoo Finance opened, but no video cards were recognized on its video catalogue. Check this tab for a consent, sign-in, or changed-layout screen.' };
    }
    let acquired = 0;
    let updated = 0;
    let alreadyKnown = 0;
    let processed = 0;
    const issues = [];
    for (const capture of candidates) {
      // The top cards can all be previously captured (the Live feed is often
      // pinned there). Keep checking the bounded candidate window until this
      // run has actually saved `limit` new stubs, rather than spending the
      // entire quota on duplicates and starving newer cards farther down.
      if (acquired >= limit) break;
      processed += 1;
      try {
        acquisitionLog('Submitting metadata-only capture.', { sourceId: capture.sourceId, sourceUrl: capture.sourceUrl });
        const result = await sendRuntimeMessage({ type: 'yourtube:queue-yahoo-media', capture: { ...capture, metadataOnly: true } });
        if (!result?.ok) throw new Error(result?.error || 'YourTube did not save the Yahoo stub.');
        if (result.duplicate) {
          alreadyKnown += 1;
          acquisitionLog('Already saved; skipped.', { sourceId: capture.sourceId });
        } else if (result.updated) {
          updated += 1;
          acquisitionLog('Existing capture enriched.', { sourceId: capture.sourceId });
        } else {
          acquired += 1;
          acquisitionLog('New capture saved.', { sourceId: capture.sourceId, localId: result.id || '' });
        }
      } catch (error) {
        const message = String(error?.message || error).slice(0, 180);
        issues.push(message);
        acquisitionLog('Capture failed.', { sourceId: capture.sourceId, message });
      }
    }
    const notes = [];
    if (alreadyKnown) notes.push(`${alreadyKnown} already-saved video${alreadyKnown === 1 ? '' : 's'} skipped`);
    if (updated) notes.push(`${updated} saved video${updated === 1 ? '' : 's'} enriched`);
    if (issues.length) notes.push(`${issues.length} item(s) could not be saved${issues[0] ? ` · ${issues[0]}` : ''}`);
    if (!notes.length) notes.push('metadata-only; no media was downloaded');
    const savedOrKnown = acquired + updated + alreadyKnown;
    const result = {
      ok: savedOrKnown > 0,
      count: acquired,
      message: notes.join(' · '),
      error: savedOrKnown > 0 ? '' : (issues[0] || 'Yahoo video cards were found, but none could be saved to YourTube.')
    };
    acquisitionLog('Finished.', { ...result, processed, updated, alreadyKnown, errors: issues.length, elapsedMs: Date.now() - startedAt });
    return result;
  }

  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type !== 'yourtube:auto-acquire' || message.provider !== 'yahoo') return;
      runAutomaticYahooAcquisition(Math.max(1, Math.min(10, Number(message.limit) || 10)), {
        runId: message.acquisitionRunId, acquisitionId: message.acquisitionId, jobId: message.acquisitionJobId
      })
        .then(sendResponse)
        .catch(error => sendResponse({ ok: false, error: error?.message || 'Automatic Yahoo acquisition failed.' }));
      return true;
    });
  } catch {}

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('scroll', () => requestAnimationFrame(() => liveControls.forEach(position)), { passive: true });
  window.addEventListener('resize', () => requestAnimationFrame(() => liveControls.forEach(position)), { passive: true });
  scheduleScan();
})();
