const initialPlayerRouteUrl = (() => {
        try { return new URL(window.__yourtubePlayerInitialPath || location.href, location.origin); }
        catch { return new URL(location.href); }
      })();
      let reconnectMediaUntil = Number(initialPlayerRouteUrl.searchParams.get('yourtubeReconnectUntil'))
        || (initialPlayerRouteUrl.searchParams.get('yourtubeReconnect') === '1' ? Date.now() + 30_000 : 0);
      const isDownloadsView = window.__yourtubePlayerRouteKind
        ? window.__yourtubePlayerRouteKind === 'downloads'
        : initialPlayerRouteUrl.pathname === '/downloads';
      const isHomeCinemaView = window.__yourtubePlayerRouteKind
        ? window.__yourtubePlayerRouteKind === 'home-cinema'
        : initialPlayerRouteUrl.pathname === '/home-cinema';
      const isUtilityView = isDownloadsView || isHomeCinemaView;
      let downloadsRouteVisible = isDownloadsView;
      let homeCinemaRouteVisible = isHomeCinemaView;
      let shortsMode = /^\/shorts\/[A-Za-z0-9_-]{11}\/?$/.test(initialPlayerRouteUrl.pathname);
      let shortsDirectSelection = initialPlayerRouteUrl.searchParams.get('yourtubeShortsSelection') === 'direct';
      const navigateApp = path => window.yourtubeNavigate?.(path) || location.assign(path);
      const initialPlayerVideoId = String(window.__yourtubePlayerInitialVideoId || '');
      const isMiniRestoreStartup = Boolean(window.__yourtubePlayerInitialMiniRestore);
      let miniRestorePending = isMiniRestoreStartup;
      let requestedResumeAt = Number.isFinite(Number(window.__yourtubePlayerInitialResumeAt))
        ? Math.max(0, Number(window.__yourtubePlayerInitialResumeAt))
        : null;
      let videoId = isUtilityView ? ''
        : /^[A-Za-z0-9_-]{11}$/.test(initialPlayerVideoId) ? initialPlayerVideoId
          : initialPlayerRouteUrl.pathname.split('/').pop();
      let activePlayerGlobalListeners = null;
      const livePlaybackSessions = new Map();
      let hlsLibraryPromise = null;
      const playbackAudioStorageKey = 'yourtube-playback-audio-v1';
      const clampPlaybackVolume = value => Math.max(0, Math.min(1, Number(value) || 0));
      const readPlaybackAudioSettings = () => {
        try {
          const saved = JSON.parse(localStorage.getItem(playbackAudioStorageKey) || 'null');
          if (saved && Number.isFinite(Number(saved.volume))) {
            const volume = clampPlaybackVolume(saved.volume);
            return {
              volume,
              muted: Boolean(saved.muted) || volume === 0,
              lastAudibleVolume: clampPlaybackVolume(saved.lastAudibleVolume) || (volume > 0 ? volume : 1)
            };
          }
        } catch {}
        return { volume: 1, muted: false, lastAudibleVolume: 1 };
      };
      const savePlaybackAudioSettings = video => {
        const previous = readPlaybackAudioSettings();
        const volume = clampPlaybackVolume(video.volume);
        const settings = {
          volume,
          muted: Boolean(video.muted) || volume === 0,
          lastAudibleVolume: volume > 0 ? volume : previous.lastAudibleVolume
        };
        try { localStorage.setItem(playbackAudioStorageKey, JSON.stringify(settings)); } catch {}
        window.__yourtubePlaybackAudioSettings = settings;
        return settings;
      };
      const releaseLivePlaybackSession = (token, { keepalive = true, reason = 'client-ended' } = {}) => {
        const session = livePlaybackSessions.get(token);
        if (!session) return;
        livePlaybackSessions.delete(token);
        try { session.hls?.destroy(); } catch {}
        fetch(`/api/live-playback/${encodeURIComponent(token)}?reason=${encodeURIComponent(reason)}`, {
          method: 'DELETE', keepalive, cache: 'no-store'
        }).catch(() => {});
      };
      let activePlayerLifecycle = null;
      const clearPlayerGlobalListeners = (liveCloseReason = 'player-replaced') => {
        activePlayerLifecycle?.abort();
        activePlayerLifecycle = null;
        if (activePlayerGlobalListeners) {
          const oldLiveToken = activePlayerGlobalListeners.liveSessionToken;
          document.removeEventListener('keydown', activePlayerGlobalListeners.keydown);
          document.removeEventListener('fullscreenchange', activePlayerGlobalListeners.fullscreenchange);
          window.removeEventListener('pagehide', activePlayerGlobalListeners.pagehide);
          activePlayerGlobalListeners = null;
          const oldLiveSession = oldLiveToken && livePlaybackSessions.get(oldLiveToken);
          if (oldLiveSession && !oldLiveSession.video?.closest('#mini-player-video-slot')) {
            releaseLivePlaybackSession(oldLiveToken, { reason: liveCloseReason });
          }
        }
      };
      window.addEventListener('pagehide', () => {
        for (const token of livePlaybackSessions.keys()) releaseLivePlaybackSession(token, { keepalive: true, reason: 'pagehide' });
      });
      const loadHlsLibrary = () => {
        if (window.Hls) return Promise.resolve(window.Hls);
        if (hlsLibraryPromise) return hlsLibraryPromise;
        hlsLibraryPromise = new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = '/vendor/hls.min.js';
          script.async = true;
          script.onload = () => window.Hls ? resolve(window.Hls) : reject(new Error('The HLS playback library did not initialize.'));
          script.onerror = () => reject(new Error('The HLS playback library could not be loaded.'));
          document.head.append(script);
        }).catch(error => {
          hlsLibraryPromise = null;
          throw error;
        });
        return hlsLibraryPromise;
      };
      let recommendationSearchId = initialPlayerRouteUrl.searchParams.get('yourtubeSearchId') || '';
      let queueItemId = initialPlayerRouteUrl.searchParams.get('yourtubeQueueItem') || '';
      let playlistId = initialPlayerRouteUrl.searchParams.get('yourtubePlaylist') || '';
      let playlistSnapshotId = initialPlayerRouteUrl.searchParams.get('yourtubePlaylistSnapshot') || '';
      let requestedPlaylistPosition = Math.max(0, Number.parseInt(initialPlayerRouteUrl.searchParams.get('yourtubePlaylistPosition') || '0', 10) || 0);
      let playlistLocalOnly = initialPlayerRouteUrl.searchParams.get('yourtubePlaylistLocal') === '1';
      let playlistQueueMode = initialPlayerRouteUrl.searchParams.get('yourtubePlaylistQueue') === '1';
      const playerRouteRoot = window.__yourtubePlayerRootForStartup || document;
      const backgroundTrafficPaused = () => Boolean(window.yourtubeBackgroundTraffic?.paused);
      const backgroundTrafficToggle = playerRouteRoot.querySelector('#background-traffic-toggle');
      const watchApp = playerRouteRoot.querySelector('#watch-app') || document.querySelector('#watch-app');
      watchApp.classList.toggle('shorts-mode', shortsMode);
      document.body.classList.toggle('yourtube-shorts-page', shortsMode);
      const stage = watchApp.querySelector('#stage');
      const shortsRail = watchApp.querySelector('#shorts-rail');
      const shortsPosition = watchApp.querySelector('#shorts-position');
      const shortsPreviousButton = watchApp.querySelector('#shorts-previous');
      const shortsNextButton = watchApp.querySelector('#shorts-next');
      const shortsUnseenButton = watchApp.querySelector('#shorts-unseen');
      const shortsLikeButton = watchApp.querySelector('#shorts-like');
      const shortsKeepButton = watchApp.querySelector('#shorts-keep');
      const shortsDeleteDismissButton = watchApp.querySelector('#shorts-delete-dismiss');
      const shortsTrendOptions = watchApp.querySelector('#shorts-trend-options');
      let shortsTrendVideoId = '';
      let shortsTrendRequest = 0;
      const shortsActionNotice = playerRouteRoot.querySelector('#shorts-action-notice');
      let shortsActionBusy = false;
      let shortsActionNoticeTimer;
      const shortsKeepLabel = watchApp.querySelector('#shorts-keep-label');
      const shortsCommentsButton = watchApp.querySelector('#shorts-comments-toggle');
      const shortsSourceToggle = document.querySelector('#watch-shorts-source-toggle');
      const homeNavLink = document.querySelector('#watch-nav-home');
      const shortsNavLink = document.querySelector('#watch-nav-shorts');
      let shortsSource = 'live';
      try { shortsSource = localStorage.getItem('yourtube-shorts-source') === 'local' ? 'local' : 'live'; } catch {}
      let shortsNetworkModeKnown = false;
      let shortsFeedPoller = null;
      let shortsFeedLoadInFlight = false;
      let shortsFeedLoadPromise = null;
      let shortsFeedCoordinatePending = false;
      let shortsFeedLoadedAt = 0;
      const shortsFeedRefreshIntervalMs = 10_000;
      let shortsAwaitingFreshItem = false;
      const shortsBatchRequestTimes = new Map();
      let shortsBatchCoordination = null;
      const shortsTerminalIds = new Set();
      const shortsDeferredIds = new Set();
      let shortsFeedItems = [];
      const fcacOwner = globalThis.crypto?.randomUUID?.() || 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, character => {
        const value = Math.floor(Math.random() * 16);
        return (character === 'x' ? value : (value & 3) | 8).toString(16);
      });
      let fcacWindowTimer = 0;
      let fcacWindowSignature = '';
      let fcacWindowSentAt = 0;
      let fcacWindowUsed = false;
      let fcacWindowRevision = 0;
      async function requestFcac(mode, ids, objectives, keepalive = false) {
        try {
          const response = await fetch('/api/fcac/requests', {
            method: 'POST', headers: { 'content-type': 'application/json' }, keepalive, signal: AbortSignal.timeout(4000),
            body: JSON.stringify({ mode, ids, objectives, owner: fcacOwner,
              ...(mode === 'passive' ? { revision: ++fcacWindowRevision } : {}) })
          });
          if (response.ok) {
            const result = await response.json();
            if (result.requests?.some(item => ['queued', 'running'].includes(item.status))) {
              window.postMessage({ type: 'yourtube:poll-metadata-capture' }, location.origin);
            }
          }
          return response.ok;
        } catch { return false; }
      }
      function scheduleFcacWindow() {
        clearTimeout(fcacWindowTimer);
        fcacWindowTimer = setTimeout(() => {
          if (!shortsMode || networkMode !== 'online' || backgroundTrafficPaused() || document.hidden) return;
          const index = shortsFeedItems.findIndex(item => item.id === videoId);
          const ids = [...new Set([videoId, ...(index >= 0 ? shortsFeedItems.slice(index + 1, index + 3).map(item => item.id) : [])])]
            .filter(id => /^[A-Za-z0-9_-]{11}$/.test(id));
          const signature = ids.join(',');
          if (signature === fcacWindowSignature && Date.now() - fcacWindowSentAt < 25_000) return;
          fcacWindowUsed = true;
          const sending = requestFcac('passive', ids, ['metadata', 'comments']);
          const revision = fcacWindowRevision;
          void sending.then(ok => {
            if (ok && revision === fcacWindowRevision) { fcacWindowSignature = signature; fcacWindowSentAt = Date.now(); }
          });
        }, 200);
      }
      function releaseFcacWindow() {
        clearTimeout(fcacWindowTimer);
        if (!fcacWindowUsed) return;
        fcacWindowUsed = false;
        fcacWindowSignature = '';
        void requestFcac('passive', [], ['metadata', 'comments'], true);
      }
      setInterval(scheduleFcacWindow, 30_000);
      window.addEventListener('pagehide', releaseFcacWindow);
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) releaseFcacWindow();
        else scheduleFcacWindow();
      });
      window.addEventListener('pageshow', event => { if (event.persisted) scheduleFcacWindow(); });
      let shortsAllItems = [];
      let shortsFeedHasLoaded = false;
      let shortsFeedLoadFailed = false;
      let shortsMediaBufferHost = null;
      const shortsMediaBuffer = new Map();
      const shortsMediaBufferLimit = 9;
      const shortsCanvasSlotCount = 10;
      const shortsCanvasActiveSlot = 4;
      let shortsPlaybackGeneration = 0;
      const shortsViewedIds = new Set();
      const isShortUnplayed = item => !item?.deferredFromShorts && !shortsDeferredIds.has(item?.id)
        && Number(item?.viewCount) === 0 && !shortsViewedIds.has(item?.id);
      const isShortFeedEligible = item => shortsSource === 'local'
        ? Number(item?.downloaded) === 1
        : isShortUnplayed(item) || (shortsMode && item?.id === videoId && shortsViewedIds.has(item.id));
      let shortsLiked = false;
      let shortsLikeSaving = false;
      let shortsLikeRequestToken = 0;
      let shortsKept = false;
      let shortsKeepSaving = false;
      let shortsKeepRequestToken = 0;
      let keptLocalPollTimer = null;
      let keptLocalPollInFlight = false;
      let shortsLiveSessionStartedAt = Number(window.__yourtubeLiveShortsSessionStartedAt) || 0;
      try {
        const storedStart = Number(sessionStorage.getItem('yourtube-live-shorts-started-at'));
        if (!shortsLiveSessionStartedAt) shortsLiveSessionStartedAt = Number.isFinite(storedStart) && storedStart > 0 ? storedStart : Date.now();
        sessionStorage.setItem('yourtube-live-shorts-started-at', String(shortsLiveSessionStartedAt));
      } catch { if (!shortsLiveSessionStartedAt) shortsLiveSessionStartedAt = Date.now(); }
      window.__yourtubeLiveShortsSessionStartedAt = shortsLiveSessionStartedAt;
      let storedLiveShortIds = [];
      try { storedLiveShortIds = JSON.parse(sessionStorage.getItem('yourtube-live-shorts-ids') || '[]'); } catch {}
      const shortsLiveSessionIds = new Set([
        ...(Array.isArray(window.__yourtubeLiveShortsSessionIds) ? window.__yourtubeLiveShortsSessionIds : []),
        ...(Array.isArray(storedLiveShortIds) ? storedLiveShortIds : [])
      ].filter(id => /^[A-Za-z0-9_-]{11}$/.test(String(id))));
      window.__yourtubeLiveShortsSessionIds = [...shortsLiveSessionIds];
      const shortsLivePlaylistStorageKey = 'yourtube-live-shorts-playlist-ids';
      let shortsLivePlaylistIds = [];
      let shortsLivePlaylistInitialized = false;
      try {
        const storedPlaylist = sessionStorage.getItem(shortsLivePlaylistStorageKey);
        if (storedPlaylist !== null) {
          const parsedPlaylist = JSON.parse(storedPlaylist);
          shortsLivePlaylistIds = Array.isArray(parsedPlaylist) ? [...new Set(parsedPlaylist.filter(id => /^[A-Za-z0-9_-]{11}$/.test(String(id))))] : [];
          shortsLivePlaylistInitialized = true;
        }
      } catch {}
      let shortsBatchGroups = [];
      try {
        const storedGroups = JSON.parse(sessionStorage.getItem('yourtube-shorts-batch-groups') || '[]');
        if (Array.isArray(storedGroups)) shortsBatchGroups = storedGroups
          .map(group => ({ ids: Array.isArray(group?.ids) ? group.ids.filter(id => /^[A-Za-z0-9_-]{11}$/.test(String(id))).slice(0, 5) : [], scheduled: group?.scheduled === true }))
          .filter(group => group.ids.length);
      } catch {}
      let shortsFeedRequest = 0;
      let shortsNavigationBusy = false;
      const title = watchApp.querySelector('#title');
      const channel = watchApp.querySelector('#channel');
      const publishedInfo = watchApp.querySelector('#published-info');
      const sourceAvailabilityInfo = watchApp.querySelector('#source-availability-info');
      const sourceAvailabilitySummary = watchApp.querySelector('#source-availability-summary');
      const sourceAvailabilityEvents = watchApp.querySelector('#source-availability-events');
      const sourceOrigin = watchApp.querySelector('#source-origin');
      const sourceOriginLink = watchApp.querySelector('#source-origin-link');
      const viewCount = watchApp.querySelector('#view-count');
      const videoDetails = watchApp.querySelector('#video-details');
      const watchVideoLikeButton = watchApp.querySelector('#watch-video-like');
      const watchVideoKeepButton = watchApp.querySelector('#watch-video-keep');
      const watchVideoLikeLabel = watchApp.querySelector('#watch-video-like-label');
      const watchVideoKeepLabel = watchApp.querySelector('#watch-video-keep-label');
      const videoSourceKicker = watchApp.querySelector('#video-source-kicker');
      const channelAvatar = watchApp.querySelector('#channel-avatar');
      const channelAvatarInitial = watchApp.querySelector('#channel-avatar-initial');
      const videoDescriptionDetails = watchApp.querySelector('#video-description-details');
      const videoDescriptionCopy = watchApp.querySelector('#video-description-copy');
      const videoExtraDetails = watchApp.querySelector('#video-extra-details');
      const autoplayToggle = watchApp.querySelector('#autoplay-toggle');
      const recommendationsList = watchApp.querySelector('#recommendations');
      const playbackQueuePanel = watchApp.querySelector('#playback-queue-panel');
      const playbackQueueKicker = watchApp.querySelector('.playback-queue-kicker');
      const playbackQueueCount = watchApp.querySelector('#playback-queue-count');
      const playbackQueueSummary = watchApp.querySelector('#playback-queue-summary');
      const playbackQueueContainer = watchApp.querySelector('#playback-queue-items');
      const clearPlaybackQueueButton = watchApp.querySelector('#clear-playback-queue');
      const playbackQueueRepeatToggle = watchApp.querySelector('#playback-queue-repeat');
      const savePlaybackQueueButton = watchApp.querySelector('#save-playback-queue');
      const savePlaybackQueueForm = watchApp.querySelector('#playback-queue-save-form');
      const savePlaybackQueueName = watchApp.querySelector('#playback-queue-playlist-name');
      const savePlaybackQueueError = watchApp.querySelector('[data-queue-save-error]');
      const savePlaybackQueueStatus = watchApp.querySelector('#playback-queue-save-status');
      let savingPlaybackQueue = false;
      const watchSide = watchApp.querySelector('.watch-side');
      const watchPlaylist = watchApp.querySelector('#watch-playlist');
      const watchPlaylistHeading = watchApp.querySelector('#watch-playlist-heading');
      const watchPlaylistItems = watchApp.querySelector('#watch-playlist-items');
      const playlistShuffleToggle = watchApp.querySelector('#playlist-shuffle-toggle');
      const subscriptionList = watchApp.querySelector('#watch-subscriptions');
      const subscriptionMore = watchApp.querySelector('#watch-sub-more');
      const navigationMore = watchApp.querySelector('#watch-nav-more');
      const navigationClips = watchApp.querySelector('#watch-nav-clips');
      navigationMore?.addEventListener('click', () => {
        if (!navigationClips) return;
        navigationClips.hidden = !navigationClips.hidden;
        navigationMore.innerHTML = `<svg class="ui-icon" aria-hidden="true"><use href="#yt-icon-chevron-${navigationClips.hidden ? 'down' : 'up'}"></use></svg><span class="watch-nav-label">${navigationClips.hidden ? 'Show more' : 'Show less'}</span>`;
      });
      const sidebarStats = {
        localFiles: watchApp.querySelector('#stat-local-files'),
        mediaBytes: watchApp.querySelector('#stat-media-bytes'),
        historicalViews: watchApp.querySelector('#stat-historical-views'),
        totalPlayback: watchApp.querySelector('#stat-total-playback'),
        adBreaksAvoided: watchApp.querySelector('#stat-ad-breaks-avoided'),
        totalContent: watchApp.querySelector('#stat-total-content'),
        extensionVideos: watchApp.querySelector('#stat-extension-videos'),
        durationBaseline: watchApp.querySelector('#stat-duration-baseline'),
        durationBaselineRow: watchApp.querySelector('#stat-duration-baseline-row')
      };
      const brandCycle = playerRouteRoot.querySelector('#brand-cycle');
      const brandDownloadCount = playerRouteRoot.querySelector('#brand-download-count');
      const brandLink = playerRouteRoot.querySelector('#brand-link');
      const downloadsPanel = watchApp.querySelector('#downloads-panel');
      const torrentAcquisitionSection = watchApp.querySelector('#torrent-acquisition-section');
      const downloadManagerContent = watchApp.querySelector('#download-manager-content');
      const downloadsHeading = watchApp.querySelector('#downloads-heading');
      const downloadsSubtitle = watchApp.querySelector('#downloads-subtitle');
      const torrentAcquisitionList = watchApp.querySelector('#torrent-acquisition-list');
      const visibleExcludedTorrentPacks = new Set();
      const expandedFilelistComments = new Set();
      const filelistSearchForm = watchApp.querySelector('#filelist-search-form');
      const filelistSearchInput = watchApp.querySelector('#filelist-search-input');
      const filelistSearchSubmit = watchApp.querySelector('#filelist-search-submit');
      const filelistSigninButton = watchApp.querySelector('#filelist-signin-button');
      const filelistSearchStatus = watchApp.querySelector('#filelist-search-status');
      const filelistSearchResults = watchApp.querySelector('#filelist-search-results');
      const filelistQueuedIds = new Set();
      let filelistSearchRequestId = 0;
      let filelistSearchConfigured = false;
      const activeDownloadsList = watchApp.querySelector('#active-downloads');
      const queuedDownloadsList = watchApp.querySelector('#queued-downloads');
      const queuedDownloadsHeadingRow = watchApp.querySelector('#queued-downloads-heading-row');
      const queuedDownloadsHeading = watchApp.querySelector('#queued-downloads-heading');
      const pausedDownloadsList = watchApp.querySelector('#paused-downloads');
      const pausedDownloadsHeadingRow = watchApp.querySelector('#paused-downloads-heading-row');
      const deletePausedDownloadsButton = watchApp.querySelector('#delete-paused-downloads');
      const recentDownloadsSection = watchApp.querySelector('#recent-downloads-section');
      const recentDownloadCarousel = watchApp.querySelector('#recent-download-carousel');
      const recentShortsSection = watchApp.querySelector('#recent-shorts-section');
      const recentShortsCarousel = watchApp.querySelector('#recent-shorts-carousel');
      const recentDownloadsStatus = watchApp.querySelector('#recent-downloads-status');
      const keptLocalSection = watchApp.querySelector('#kept-local-section');
      const keptLocalSummary = watchApp.querySelector('#kept-local-summary');
      const keptLocalList = watchApp.querySelector('#kept-local-list');
      const recentPlaylistDialog = watchApp.querySelector('#recent-playlist-dialog');
      const recentPlaylistDialogTitle = watchApp.querySelector('#recent-playlist-dialog-title');
      const recentPlaylistDialogCopy = watchApp.querySelector('#recent-playlist-dialog-copy');
      const recentPlaylistOptions = watchApp.querySelector('#recent-playlist-options');
      const recentPlaylistCreateForm = watchApp.querySelector('#recent-playlist-create');
      const recentPlaylistCreateTitle = watchApp.querySelector('#recent-playlist-title');
      const recentPlaylistDialogStatus = watchApp.querySelector('#recent-playlist-dialog-status');
      let recentPlaylistTarget = null;
      let recentPlaylistSaving = false;
      let recentDownloadsRequest = 0;
      const recentDownloadsSignatures = { videos: '', shorts: '' };
      let activeDownloadsTimer = null;
      let recentDownloadsTimer = null;
      let recommendationSearchTimer = null;
      let networkModeTimer = null;
      let autoDeleteTimer = null;
      let sidebarStatsTimer = null;
      let networkModeRefreshInFlight = false;
      let autoDeleteRefreshInFlight = false;
      let sidebarStatsRefreshInFlight = false;
      let playerStartToken = 0;
      let decodeRecoveryAttemptedFor = '';
      window.addEventListener('yourtube-mini-restore-cancelled', () => {
        if (!miniRestorePending) return;
        playerStartToken++;
        const pendingVideo = stage.querySelector('video');
        pendingVideo?.pause();
      });
      window.addEventListener('yourtube-retry-active-player', event => {
        if (String(event.detail?.id || '') !== videoId) return;
        if (event.detail?.skipDamaged) decodeRecoveryAttemptedFor = videoId;
        requestedResumeAt = Math.max(0, Number(event.detail?.resumeAt) || 0);
        void start(true);
      });
      const searchForm = playerRouteRoot.querySelector('#watch-search');
      const searchInput = playerRouteRoot.querySelector('#watch-search-input');
      const searchToggle = playerRouteRoot.querySelector('#watch-search-toggle');
      const searchDropdown = playerRouteRoot.querySelector('#search-dropdown');
      const searchDropdownStatus = playerRouteRoot.querySelector('#search-dropdown-status');
      const searchDropdownResults = playerRouteRoot.querySelector('#search-dropdown-results');
      const networkModeToggle = playerRouteRoot.querySelector('#network-mode-toggle');
      const networkModeLabel = playerRouteRoot.querySelector('#network-mode-label');
      const networkModeFeedback = playerRouteRoot.querySelector('#network-mode-feedback');
      let networkModeFeedbackTimer = null;
      let lastNetworkModeFeedback = '';
      let lastNetworkRateLimitKey = '';
      let networkRateClock = null;
      let recentDownloadsStatusTimer = null;
      const standaloneNoticeTimers = new WeakMap();
      function setNetworkModeFeedback(message, force = false, rateLimit = null) {
        const value = String(message || '').trim();
        const rateKey = `${rateLimit?.startedAt || ''}|${rateLimit?.until || ''}`;
        if (!value) {
          window.yourtubeRateLimitClock?.stop(networkRateClock);
          networkRateClock = null;
          lastNetworkRateLimitKey = '';
          window.yourtubeNoticeCountdown?.clear(networkModeFeedback);
          clearTimeout(networkModeFeedbackTimer);
          networkModeFeedbackTimer = null;
          lastNetworkModeFeedback = '';
          networkModeFeedback.textContent = '';
          delete networkModeFeedback.dataset.noticeMessage;
          networkModeFeedback.hidden = true;
          return;
        }
        if (!force && value === lastNetworkModeFeedback && rateKey === lastNetworkRateLimitKey) return;
        window.yourtubeRateLimitClock?.stop(networkRateClock);
        networkRateClock = null;
        lastNetworkRateLimitKey = rateKey;
        clearTimeout(networkModeFeedbackTimer);
        networkModeFeedbackTimer = null;
        lastNetworkModeFeedback = value;
        networkModeFeedback.dataset.noticeMessage = value;
        window.dispatchEvent(new CustomEvent('yourtube-notification', { detail: {
          title: rateLimit?.until ? 'YouTube rate limit · HTTP 429' : value, tone: 'info'
        } }));
        const icon = document.createElement('span');
        icon.className = 'app-message-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = 'i';
        const copy = document.createElement('span');
        copy.className = 'app-message-copy';
        if (value.includes('HTTP 429')) {
          const heading = document.createElement('strong');
          heading.textContent = 'YouTube requests paused';
          copy.append(heading);
        }
        const detail = document.createElement('span');
        detail.className = 'app-message-text';
        detail.textContent = rateLimit?.until ? 'New captures and downloads are paused in Local mode.' : value;
        copy.append(detail);
        if (rateLimit?.until) {
          networkRateClock = document.createElement('span');
          networkRateClock.className = 'rate-limit-clock';
          copy.append(networkRateClock);
        }
        networkModeFeedback.replaceChildren(icon, copy);
        if (networkRateClock) window.yourtubeRateLimitClock?.update(networkRateClock, rateLimit);
        networkModeFeedback.hidden = false;
        if (value.includes('HTTP 429') || value.includes('YourTube local server is unreachable')) {
          window.yourtubeNoticeCountdown?.clear(networkModeFeedback);
          return;
        }
        window.yourtubeNoticeCountdown?.start(networkModeFeedback, 5500);
        networkModeFeedbackTimer = setTimeout(() => {
          if (lastNetworkModeFeedback === value) {
            networkModeFeedback.hidden = true;
            window.yourtubeNoticeCountdown?.clear(networkModeFeedback);
          }
        }, 5500);
      }
      function autoDismissStandaloneNotice(element, duration, clearNotice) {
        if (!element) return;
        clearTimeout(standaloneNoticeTimers.get(element));
        window.yourtubeNoticeCountdown?.clear(element);
        const text = element.textContent.trim();
        if (!text || /(?:…|\.\.\.)$/.test(text)) return;
        window.yourtubeNoticeCountdown?.start(element, duration);
        const timer = setTimeout(() => {
          if (element.textContent.trim() === text) {
            clearNotice();
            window.yourtubeNoticeCountdown?.clear(element);
          }
          standaloneNoticeTimers.delete(element);
        }, duration);
        standaloneNoticeTimers.set(element, timer);
      }
      const autoDeleteToggle = playerRouteRoot.querySelector('#auto-delete-toggle');
      const backgroundStatusButton = playerRouteRoot.querySelector('#background-status');
      const backgroundStatusCopy = playerRouteRoot.querySelector('#background-status-copy');
      const backgroundStatusDot = playerRouteRoot.querySelector('#background-status-dot');
      let playbackQueueItems = [];
      let playbackQueueRequest = 0;
      const playbackQueueRepeatStorageKey = 'yourtube-playback-queue-repeat-v1';
      let playbackQueueRepeat = (() => {
        try {
          const saved = JSON.parse(localStorage.getItem(playbackQueueRepeatStorageKey) || 'null');
          const enabled = Boolean(saved?.enabled);
          if (saved && Object.prototype.hasOwnProperty.call(saved, 'items')) {
            localStorage.setItem(playbackQueueRepeatStorageKey, JSON.stringify({ enabled }));
          }
          return { enabled };
        } catch { return { enabled: false }; }
      })();
      let activeVideoInfo = null;
      let videoPreferenceRequestToken = 0;
      let videoPreferenceSaving = false;
      let publishedInfoTimer = null;
      let progressQueueActionVideoId = '';
      let progressQueueActionStatus = 'idle';
      let progressQueueActionMessage = '';
      let latestProgressResult = {};
      function readPlaybackQueue() {
        return playbackQueueItems;
      }
      function queueItemWatchUrl(item) {
        const target = new URL(`/watch/${encodeURIComponent(item.id)}`, location.origin);
        target.searchParams.set('yourtubeQueueItem', String(item.itemId));
        if (item.sourcePlaylistId) {
          target.searchParams.set('yourtubePlaylist', item.sourcePlaylistId);
          if (Number(item.sourcePlaylistPosition) >= 0) target.searchParams.set('yourtubePlaylistPosition', String(item.sourcePlaylistPosition));
          target.searchParams.set('yourtubePlaylistLocal', '1');
          target.searchParams.set('yourtubePlaylistQueue', '1');
        }
        return `${target.pathname}${target.search}`;
      }
      function selectPlaybackQueueItem(item) {
        const target = queueItemWatchUrl(item);
        // The Up Next queue belongs to this already-mounted watch view. Keep
        // selection in the player instead of routing the whole shell again.
        if (navigateWatch(target, { preserveCurrentView: true })) return;
        navigateApp(target);
      }
      function savePlaybackQueueRepeat() {
        try { localStorage.setItem(playbackQueueRepeatStorageKey, JSON.stringify({ enabled: playbackQueueRepeat.enabled })); } catch {}
        updatePlaybackQueueRepeatControl();
      }
      function updatePlaybackQueueRepeatControl() {
        if (!playbackQueueRepeatToggle) return;
        const label = `Repeat playlist ${playbackQueueRepeat.enabled ? 'on' : 'off'}`;
        playbackQueueRepeatToggle.setAttribute('aria-pressed', String(playbackQueueRepeat.enabled));
        playbackQueueRepeatToggle.setAttribute('aria-label', label);
        playbackQueueRepeatToggle.title = label;
      }
      function durationInSeconds(value) {
        const numeric = Number(value);
        if (Number.isFinite(numeric) && numeric > 0) return Math.floor(numeric);
        const label = String(value || '').trim();
        if (/^\d+(?::\d{1,2}){1,2}$/.test(label)) return label.split(':').reduce((total, part) => total * 60 + Number(part), 0);
        const units = [...label.matchAll(/(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)];
        if (!units.length) return 0;
        return Math.floor(units.reduce((total, match) => {
          const unit = match[2].toLowerCase();
          const multiplier = /^(?:h|hr|hrs|hour|hours)$/.test(unit) ? 3600 : /^(?:m|min|mins|minute|minutes)$/.test(unit) ? 60 : 1;
          return total + Number(match[1]) * multiplier;
        }, 0));
      }
      function formatQueueRuntime(seconds) {
        const total = Math.max(0, Math.floor(Number(seconds) || 0));
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor(total % 3600 / 60);
        if (hours && minutes) return `${hours} hr ${minutes} min`;
        if (hours) return `${hours} hr`;
        if (minutes) return `${minutes} min`;
        return total ? `${total} sec` : '—';
      }
      function describeQueue(items, repeating) {
        const tracks = Array.isArray(items) ? items : [];
        if (!tracks.length) return repeating ? 'Queued videos return here as playback begins' : 'Queue is empty';
        const durations = tracks.map(item => durationInSeconds(item.duration)).filter(Boolean);
        const unknown = tracks.length - durations.length;
        const runtime = formatQueueRuntime(durations.reduce((sum, duration) => sum + duration, 0));
        const count = `${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'}`;
        return `${count} · ${runtime} total${unknown ? ` · ${unknown} length${unknown === 1 ? '' : 's'} unknown` : ''}`;
      }
      async function refreshPlaybackQueue() {
        const request = ++playbackQueueRequest;
        try {
          const response = await fetch(`/api/queue?refresh=${Date.now()}`, { cache: 'no-store' });
          if (!response.ok) return playbackQueueItems;
          const items = await response.json();
          if (request === playbackQueueRequest) {
            playbackQueueItems = Array.isArray(items) ? items : [];
          }
        } catch {}
        if (request === playbackQueueRequest) {
          renderPlaybackQueue();
          syncRecentDownloadQueueButtons();
        }
        return playbackQueueItems;
      }
      function renderPlaybackQueue() {
        if (!playbackQueuePanel) return;
        const items = readPlaybackQueue();
        if (playbackQueueKicker) playbackQueueKicker.textContent = playlistQueueMode
          ? `Playing playlist · ${playlistContext?.title || 'local copies'}`
          : 'YourTube · playlist';
        playbackQueueCount.textContent = String(items.length);
        playbackQueueSummary.textContent = describeQueue(items, playbackQueueRepeat.enabled);
        playbackQueuePanel.hidden = !items.length && !playbackQueueRepeat.enabled;
        savePlaybackQueueButton.disabled = !items.length || savingPlaybackQueue;
        clearPlaybackQueueButton.disabled = !items.length;
        playbackQueueContainer.replaceChildren();
        updatePlaybackQueueRepeatControl();
        if (!items.length && playbackQueueRepeat.enabled) {
          const empty = document.createElement('div');
          empty.className = 'playback-queue-empty';
          empty.textContent = 'A queued video returns here as soon as playback begins.';
          playbackQueueContainer.append(empty);
        }
        items.forEach((item, index) => {
          const row = document.createElement('div');
          row.className = 'playback-queue-item';
          const open = document.createElement('button');
          open.type = 'button';
          open.className = 'playback-queue-open';
          open.title = item.title || item.id;
          open.addEventListener('click', () => selectPlaybackQueueItem(item));
          const thumbnailWrap = document.createElement('span');
          thumbnailWrap.className = 'playback-queue-thumb';
          const thumbnail = document.createElement('img');
          thumbnail.alt = '';
          thumbnail.loading = 'lazy';
          thumbnail.referrerPolicy = 'no-referrer';
          if (typeof item.thumbnail === 'string' && item.thumbnail) thumbnail.src = item.thumbnail;
          else thumbnail.hidden = true;
          thumbnail.addEventListener('error', () => { thumbnail.hidden = true; });
          const fallback = document.createElement('span');
          fallback.className = 'playback-queue-thumb-fallback';
          fallback.setAttribute('aria-hidden', 'true');
          fallback.textContent = '▶';
          thumbnailWrap.append(thumbnail, fallback);
          const itemDuration = durationInSeconds(item.duration) || durationInSeconds(item.progressDuration);
          if (itemDuration) {
            const durationBadge = document.createElement('span');
            durationBadge.className = 'playback-queue-duration';
            durationBadge.textContent = formatTime(itemDuration);
            thumbnailWrap.append(durationBadge);
          }
          const progressDuration = durationInSeconds(item.progressDuration) || itemDuration;
          const progress = Math.max(0, Math.min(100, progressDuration > 0 ? (Number(item.currentTime) || 0) / progressDuration * 100 : 0));
          if (progress > 0 && progress < 100) {
            const track = document.createElement('span');
            track.className = 'playback-queue-progress';
            const fill = document.createElement('span');
            fill.style.width = `${progress}%`;
            track.append(fill);
            thumbnailWrap.append(track);
          }
          const copy = document.createElement('span');
          copy.className = 'playback-queue-copy';
          const queueTitle = document.createElement('span');
          queueTitle.className = 'playback-queue-title';
          queueTitle.textContent = item.title || item.id;
          const queueChannel = document.createElement('span');
          queueChannel.className = 'playback-queue-channel';
          queueChannel.textContent = [item.channel || 'Channel unavailable', item.downloaded ? 'Ready locally' : 'Queued locally'].join(' · ');
          copy.append(queueTitle, queueChannel);
          open.append(thumbnailWrap, copy);
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'playback-queue-remove';
          remove.textContent = '×';
          remove.setAttribute('aria-label', `Remove ${item.title || 'video'} from queue`);
          remove.addEventListener('click', async () => {
            playbackQueueRequest++;
            playbackQueueItems = playbackQueueItems.filter(queued => String(queued.itemId) !== String(item.itemId));
            renderPlaybackQueue();
            try {
              const response = await fetch(`/api/queue/${encodeURIComponent(item.itemId)}`, { method: 'DELETE' });
              if (!response.ok) await refreshPlaybackQueue();
            } catch { await refreshPlaybackQueue(); }
            window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
          });
          row.append(open, remove);
          playbackQueueContainer.append(row);
        });
        syncMiniActionButtons();
      }
      async function consumeQueuedVideoForPlayback(itemId, repeat) {
        if (!/^\d{1,12}$/.test(String(itemId || ''))) return false;
        try {
          const response = await fetch(`/api/queue/${encodeURIComponent(itemId)}/start`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ repeat: Boolean(repeat) })
          });
          if (!response.ok) return false;
          const result = await response.json().catch(() => ({}));
          window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
          return result.consumed === true;
        } catch { return false; }
      }
      playbackQueueRepeatToggle?.addEventListener('click', () => {
        playbackQueueRepeat = { enabled: !playbackQueueRepeat.enabled };
        savePlaybackQueueRepeat();
        renderPlaybackQueue();
      });
      savePlaybackQueueButton?.addEventListener('click', () => {
        savePlaybackQueueStatus.hidden = true;
        savePlaybackQueueError.hidden = true;
        savePlaybackQueueForm.hidden = false;
        savePlaybackQueueName.focus();
      });
      watchApp.querySelector('#playback-queue-save-cancel')?.addEventListener('click', () => {
        savePlaybackQueueForm.hidden = true;
        savePlaybackQueueError.hidden = true;
      });
      savePlaybackQueueForm?.addEventListener('submit', async event => {
        event.preventDefault();
        const playlistName = savePlaybackQueueName.value.trim();
        if (!playlistName) {
          savePlaybackQueueError.textContent = 'Enter a playlist name.';
          savePlaybackQueueError.hidden = false;
          savePlaybackQueueName.focus();
          return;
        }
        savingPlaybackQueue = true;
        savePlaybackQueueError.hidden = true;
        savePlaybackQueueStatus.hidden = true;
        const submit = savePlaybackQueueForm.querySelector('[type="submit"]');
        submit.disabled = true;
        renderPlaybackQueue();
        try {
          const response = await fetch('/api/playlists', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: playlistName, fromQueue: true })
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'The queue could not be saved as a playlist.');
          savePlaybackQueueForm.hidden = true;
          savePlaybackQueueName.value = '';
          savePlaybackQueueStatus.replaceChildren(document.createTextNode(`Playlist saved · ${result.capturedCount || 0} videos.`));
          const open = document.createElement('a');
          open.href = `/?view=playlists&playlist=${encodeURIComponent(result.id)}`;
          open.textContent = 'Open playlist';
          savePlaybackQueueStatus.append(open);
          savePlaybackQueueStatus.hidden = false;
          autoDismissStandaloneNotice(savePlaybackQueueStatus, 7000, () => { savePlaybackQueueStatus.hidden = true; savePlaybackQueueStatus.replaceChildren(); });
        } catch (error) {
          savePlaybackQueueError.textContent = error.message || 'The queue could not be saved as a playlist.';
          savePlaybackQueueError.hidden = false;
          autoDismissStandaloneNotice(savePlaybackQueueError, 9000, () => { savePlaybackQueueError.hidden = true; savePlaybackQueueError.textContent = ''; });
        } finally {
          savingPlaybackQueue = false;
          submit.disabled = false;
          renderPlaybackQueue();
        }
      });
      function syncMiniActionButtons() {
        const ids = new Set(readPlaybackQueue().map(item => item.id));
        playerRouteRoot.querySelectorAll('[data-download-video-id]').forEach(button => paintSidebarDownloadButton(button, button.dataset.downloadVideoId || ''));
        playerRouteRoot.querySelectorAll('[data-mini-queue-video-id]').forEach(button => {
          const id = button.dataset.miniQueueVideoId || '';
          const queued = ids.has(id);
          const current = id === videoId;
          const local = button.dataset.localAvailable === 'true';
          button.textContent = queued ? '✓' : '+';
          button.disabled = current || queued || (!local && networkMode !== 'online');
          button.title = current ? 'This video is already playing' : queued ? 'Already in your playback queue' : local ? 'Add to queue' : networkMode !== 'online' ? 'Go online to queue and download' : 'Add to queue and start download';
          button.setAttribute('aria-label', button.title);
        });
      }
      async function addToPlaybackQueue(video) {
        const id = String(video?.id || '');
        if (!/^[A-Za-z0-9_-]{11}$/.test(id) || id === videoId) return false;
        if (readPlaybackQueue().some(item => item.id === id)) return true;
        try {
          const response = await fetch('/api/queue', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ videoId: id })
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'Could not add this video to the queue.');
          window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
          return true;
        } catch (error) {
          console.warn('[YourTube playback queue]', error);
          return false;
        }
      }
      function updateShortsControls() {
        if (!shortsMode || !shortsRail) return;
        const index = shortsFeedItems.findIndex(item => item.id === videoId);
        const nextUnseenIndex = shortsFeedItems.findIndex((item, itemIndex) => itemIndex > index && isShortUnplayed(item));
        if (!shortsFeedHasLoaded) {
          shortsPosition.textContent = 'Loading…';
          shortsPosition.title = 'Loading your captured Shorts stubs';
          shortsPosition.setAttribute('aria-label', shortsPosition.title);
          shortsPreviousButton.disabled = true;
          shortsNextButton.disabled = true;
          shortsUnseenButton.disabled = true;
          return;
        }
        if (shortsFeedLoadFailed) {
          shortsPosition.textContent = 'Unavailable';
          shortsPosition.title = 'Could not load the captured Shorts stubs';
          shortsPosition.setAttribute('aria-label', shortsPosition.title);
          shortsPreviousButton.disabled = true;
          shortsNextButton.disabled = true;
          shortsUnseenButton.disabled = true;
          return;
        }
        const eligibleShorts = shortsAllItems.filter(item => window.yourtubeShortsSources?.allows(item) !== false
          && (shortsSource !== 'live' || Number(item.hasBlockedXTrend) !== 1)
          && !item.deferredFromShorts && !shortsDeferredIds.has(item.id));
        const totalShorts = eligibleShorts.length;
        const unplayedShorts = eligibleShorts.filter(isShortUnplayed).length;
        shortsPosition.textContent = `${unplayedShorts.toLocaleString()} / ${totalShorts.toLocaleString()}`;
        shortsPosition.title = `${unplayedShorts.toLocaleString()} not yet played · ${totalShorts.toLocaleString()} captured Shorts`;
        shortsPosition.setAttribute('aria-label', shortsPosition.title);
        shortsPreviousButton.disabled = index <= 0;
        shortsNextButton.disabled = !shortsFeedItems.length || (index >= 0 && index >= shortsFeedItems.length - 1);
        shortsUnseenButton.disabled = nextUnseenIndex < 0;
      }
      function setShortsLikeState(liked, disabled = false, updateCachedVideo = true) {
        shortsLiked = Boolean(liked);
        shortsLikeButton?.setAttribute('aria-pressed', String(shortsLiked));
        shortsLikeButton?.setAttribute('aria-label', shortsLiked ? 'Unlike Short' : 'Like Short');
        if (shortsLikeButton) {
          shortsLikeButton.title = shortsLiked ? 'Unlike Short' : 'Like Short';
          shortsLikeButton.disabled = Boolean(disabled) || shortsLikeSaving;
        }
        if (updateCachedVideo) {
          const feedItem = shortsAllItems.find(item => item.id === videoId) || shortsFeedItems.find(item => item.id === videoId);
          if (feedItem) feedItem.liked = shortsLiked ? 1 : 0;
          if (activeVideoInfo?.id === videoId) activeVideoInfo.liked = shortsLiked ? 1 : 0;
        }
      }
      function keptLocalStatusTitle(kept, state = {}) {
        if (!kept) return 'Keep a verified local copy on this computer and protect the media from auto-delete.';
        if (state.status === 'ready') return 'Kept and available as a local copy on this computer.';
        if (state.status === 'copying') {
          const size = Number(state.sizeBytes) || 0;
          const copied = Number(state.copiedBytes) || 0;
          const progress = size > 0 ? ` · ${Math.min(100, Math.floor(copied * 100 / size))}%` : '';
          return `${state.message || 'YourTube is preparing a local copy.'}${progress}`;
        }
        if (state.status === 'queued' || state.status === 'retry') return state.message || 'YourTube is preparing a local copy.';
        if (state.status === 'waiting-drive') return state.message || 'Waiting for the external drive to reconnect.';
        if (state.status === 'waiting-media') return state.message || 'Waiting for the media to become available.';
        if (state.status === 'conflict') return state.message || 'A different local file exists; YourTube preserved both.';
        if (state.status === 'failed') return state.message || 'The local copy could not be completed.';
        if (state.status === 'released') return 'Keep is enabled; waiting to prepare the local copy.';
        return 'Kept safe from auto-delete; preparing a local copy on this computer.';
      }
      function shouldPollKeptLocal(state) {
        return ['queued', 'copying', 'retry', 'waiting-drive', 'waiting-media'].includes(String(state?.status || ''));
      }
      function scheduleKeptLocalStatusRefresh(id, delay = 1800) {
        clearTimeout(keptLocalPollTimer);
        if (!id || !activeVideoInfo || activeVideoInfo.id !== id || !activeVideoInfo.kept || !shouldPollKeptLocal(activeVideoInfo.keptLocal)) return;
        keptLocalPollTimer = setTimeout(async () => {
          if (keptLocalPollInFlight || videoId !== id || activeVideoInfo?.id !== id) return;
          keptLocalPollInFlight = true;
          try {
            const response = await fetch(`/api/videos/${encodeURIComponent(id)}?refresh=${Date.now()}`, { cache: 'no-store' });
            if (response.ok && videoId === id && activeVideoInfo?.id === id) {
              const info = await response.json();
              activeVideoInfo.keptLocal = info.keptLocal || activeVideoInfo.keptLocal;
              setShortsKeepState(activeVideoInfo.kept, false);
              setWatchPreferenceState(activeVideoInfo);
            }
          } catch {} finally {
            keptLocalPollInFlight = false;
          }
          scheduleKeptLocalStatusRefresh(id, 2400);
        }, delay);
      }
      function setShortsKeepState(kept, disabled = false, updateCachedVideo = true) {
        shortsKept = Boolean(kept);
        const status = activeVideoInfo?.id === videoId ? activeVideoInfo.keptLocal : null;
        shortsKeepButton?.setAttribute('aria-pressed', String(shortsKept));
        shortsKeepButton?.setAttribute('aria-label', shortsKept ? 'Remove Short from Kept' : 'Keep Short on this computer');
        if (shortsKeepButton) {
          shortsKeepButton.title = shortsKept ? keptLocalStatusTitle(true, status) : keptLocalStatusTitle(false);
          shortsKeepButton.disabled = Boolean(disabled) || shortsKeepSaving;
        }
        if (shortsKeepLabel) shortsKeepLabel.textContent = shortsKept && ['queued', 'copying', 'retry', 'waiting-drive', 'waiting-media'].includes(status?.status)
          ? 'Saving' : shortsKept ? 'Kept' : 'Keep';
        if (updateCachedVideo) {
          const feedItem = shortsAllItems.find(item => item.id === videoId) || shortsFeedItems.find(item => item.id === videoId);
          if (feedItem) {
            feedItem.kept = shortsKept ? 1 : 0;
            if (activeVideoInfo?.id === videoId) feedItem.keptLocal = activeVideoInfo.keptLocal || null;
          }
          if (activeVideoInfo?.id === videoId) activeVideoInfo.kept = shortsKept ? 1 : 0;
        }
        scheduleKeptLocalStatusRefresh(videoId);
        updateShortsActionControls();
      }
      function updateShortsActionControls() {
        const info = activeVideoInfo?.id === videoId ? activeVideoInfo : null;
        const canDelete = Boolean(info && ['ready', 'paused', 'paused-offline', 'paused-limit', 'error'].includes(info.downloadStatus));
        if (shortsDeleteDismissButton) {
          shortsDeleteDismissButton.disabled = !shortsMode || !canDelete || Boolean(info?.kept) || shortsActionBusy;
          shortsDeleteDismissButton.title = info?.kept ? 'Remove Keep before deleting media' : 'Delete media and dismiss automatic downloads';
        }
        const trendVideoId = shortsMode && info?.sourceProvider === 'x' ? info.id : '';
        if (trendVideoId !== shortsTrendVideoId) {
          shortsTrendVideoId = trendVideoId;
          const request = ++shortsTrendRequest;
          if (shortsTrendOptions) { shortsTrendOptions.replaceChildren(); shortsTrendOptions.hidden = true; }
          if (trendVideoId) void loadShortTrendButtons(trendVideoId, request);
        }
        shortsTrendOptions?.querySelectorAll('button').forEach(button => { button.disabled = shortsActionBusy; });
      }
      function showShortsActionNotice(message, tone = 'success') {
        if (!shortsActionNotice || !message) return;
        clearTimeout(shortsActionNoticeTimer);
        shortsActionNotice.classList.toggle('is-success', tone === 'success');
        shortsActionNotice.classList.toggle('is-error', tone === 'error');
        shortsActionNotice.querySelector('.app-message-icon').textContent = tone === 'error' ? '!' : '✓';
        shortsActionNotice.querySelector('.app-message-text').textContent = message;
        shortsActionNotice.hidden = false;
        window.yourtubeNoticeCountdown?.start(shortsActionNotice, tone === 'error' ? 10000 : 6000);
        window.dispatchEvent(new CustomEvent('yourtube-notification', { detail: { title: message, tone } }));
        shortsActionNoticeTimer = setTimeout(() => {
          shortsActionNotice.hidden = true;
          window.yourtubeNoticeCountdown?.clear(shortsActionNotice);
        }, tone === 'error' ? 10000 : 6000);
      }
      async function deleteAndDismissShort() {
        if (!shortsMode || shortsActionBusy || shortsDeleteDismissButton?.disabled || !activeVideoInfo) return;
        const id = videoId;
        shortsActionBusy = true; updateShortsActionControls();
        try {
          const response = await fetch('/api/downloads/delete-and-dismiss', { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoIds: [id] }) });
          const result = await response.json();
          const item = result.results?.[0];
          if (!response.ok || item?.outcome !== 'dismissed') throw new Error(item?.reason || result.error || 'Could not delete and dismiss this Short.');
          if (videoId !== id) return;
          if (activeVideoInfo?.id === id) activeVideoInfo.downloadStatus = 'deleted';
          const index = shortsFeedItems.findIndex(item => item.id === id);
          const next = index >= 0 ? shortsFeedItems.slice(index + 1).find(item => item.id !== id) : null;
          shortsAllItems = shortsAllItems.filter(item => item.id !== id);
          shortsFeedItems = shortsFeedItems.filter(item => item.id !== id);
          stage.querySelector('video')?.pause();
          if (next) navigateToShort(next, 'delete-and-dismiss');
          showShortsActionNotice('Media dismissed. The stub and comments were kept.');
        } catch (error) { showShortsActionNotice(error.message, 'error'); }
        finally { shortsActionBusy = false; updateShortsActionControls(); }
      }
      async function loadShortTrendButtons(id, request) {
        if (!shortsTrendOptions) return;
        try {
          const response = await fetch(`/api/videos/${encodeURIComponent(id)}/x-trends`, { cache: 'no-store' });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not load X trend history.');
          if (request !== shortsTrendRequest || videoId !== id || !shortsMode) return;
          const topics = result.topics || [];
          shortsTrendOptions.replaceChildren();
          for (const topic of topics) {
            if (topic.blocked) {
              shortsTrendOptions.append(blockedTrendLabel(topic.label));
              continue;
            }
            const button = document.createElement('button');
            button.type = 'button'; button.className = 'shorts-block-trend-button';
            button.textContent = 'Block ' + topic.label;
            button.title = 'Stop acquiring Shorts from this X trend and remove them from Live. Saved media and stubs are kept.';
            button.setAttribute('aria-description', button.title);
            button.disabled = shortsActionBusy;
            button.addEventListener('click', async () => {
              if (shortsActionBusy || videoId !== id) return;
              shortsActionBusy = true; updateShortsActionControls();
              try {
                const response = await fetch('/api/x-trend-blacklist', { method: 'PUT',
                  headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topicKey: topic.topicKey, blocked: true }) });
                const saved = await response.json();
                if (!response.ok) throw new Error(saved.error || 'Could not blacklist this trend.');
                if (videoId === id && request === shortsTrendRequest) button.replaceWith(blockedTrendLabel(topic.label));
                shortsTrendOptions.hidden = !shortsTrendOptions.childElementCount;
                try { localStorage.setItem('yourtube-x-trend-change', JSON.stringify({ key: topic.topicKey, at: Date.now() })); } catch {}
                showShortsActionNotice('Blocked X trend · ' + topic.label);
                refreshShortsAfterTrendChange();
              } catch (error) { showShortsActionNotice(error.message, 'error'); }
              finally { shortsActionBusy = false; updateShortsActionControls(); }
            });
            shortsTrendOptions.append(button);
          }
          shortsTrendOptions.hidden = !topics.length;
        } catch {
          if (request === shortsTrendRequest) setTimeout(() => {
            if (request === shortsTrendRequest && videoId === id && shortsMode) void loadShortTrendButtons(id, request);
          }, 10000);
        }
      }
      function blockedTrendLabel(label) {
        const status = document.createElement('span');
        status.className = 'shorts-trend-blocked';
        status.textContent = `Trend blocked · ${label}`;
        status.title = 'This trend is already blocked. Manage blocked trends in settings.';
        return status;
      }
      function updateShortsSourceToggle() {
        if (!shortsSourceToggle) return;
        const localOnly = networkMode !== 'online';
        const useLive = !localOnly && shortsSource === 'live';
        shortsSourceToggle.disabled = localOnly;
        shortsSourceToggle.setAttribute('aria-checked', String(useLive));
        shortsSourceToggle.setAttribute('aria-label', localOnly ? 'Shorts source is local while Offline' : `Browse ${useLive ? 'Live' : 'local'} Shorts. Switch source`);
        shortsSourceToggle.querySelectorAll('.shorts-source-label').forEach((label, index) => {
          label.classList.toggle('is-active', localOnly ? index === 0 : index === (useLive ? 1 : 0));
        });
      }
      function setShortsSource(source, { persist = true, dispatch = true } = {}) {
        if (source === 'youtube') source = 'live';
        if (source !== 'local' && source !== 'live') return;
        const previousSource = shortsSource;
        shortsSource = networkMode === 'online' ? source : 'local';
        const sourceChanged = shortsSource !== previousSource;
        if (sourceChanged) {
          clearLiveShortsPlaylist();
          shortsAwaitingFreshItem = shortsMode && shortsSource === 'live';
        }
        if (persist && networkMode === 'online') {
          try { localStorage.setItem('yourtube-shorts-source', shortsSource); } catch {}
        }
        updateShortsSourceToggle();
        if (dispatch) window.dispatchEvent(new CustomEvent('yourtube-shorts-source-change', { detail: { source: shortsSource } }));
        syncShortsFeedPolling();
        if (shortsMode) void loadShortsFeed({ force: true });
      }
      function syncShortsSourceToNetwork(previousMode) {
        shortsNetworkModeKnown = true;
        const previousSource = shortsSource;
        if (networkMode !== 'online') shortsSource = 'local';
        else if (previousMode !== 'online') {
          try { shortsSource = localStorage.getItem('yourtube-shorts-source') === 'local' ? 'local' : 'live'; } catch { shortsSource = 'live'; }
        }
        if (shortsSource !== previousSource) {
          clearLiveShortsPlaylist();
          // Network-mode polling is background work. It may resume a feed
          // that is visibly caught up, but must not replace a selected Short
          // (or one whose media is still starting) when the mode reconnects.
          shortsAwaitingFreshItem = shortsMode && shortsSource === 'live'
            && Boolean(stage.querySelector('.shorts-caught-up'));
        } else if (shortsSource !== 'live' && shortsLivePlaylistInitialized) {
          clearLiveShortsPlaylist();
        }
        updateShortsSourceToggle();
        syncShortsFeedPolling();
      }
      function persistShortsBatchGroups() {
        try { sessionStorage.setItem('yourtube-shorts-batch-groups', JSON.stringify(shortsBatchGroups)); } catch {}
      }
      function persistLiveShortsPlaylist() {
        try {
          if (shortsLivePlaylistInitialized) sessionStorage.setItem(shortsLivePlaylistStorageKey, JSON.stringify(shortsLivePlaylistIds));
          else sessionStorage.removeItem(shortsLivePlaylistStorageKey);
        } catch {}
        window.dispatchEvent(new CustomEvent('yourtube-shorts-live-playlist-update', {
          detail: { ids: shortsLivePlaylistIds.slice(), active: shortsLivePlaylistInitialized }
        }));
      }
      function clearLiveShortsPlaylist() {
        shortsLivePlaylistIds = [];
        shortsLivePlaylistInitialized = false;
        shortsBatchGroups = [];
        shortsBatchRequestTimes.clear();
        shortsTerminalIds.clear();
        shortsDeferredIds.clear();
        window.yourtubeResetDeferredShortsSession?.();
        try {
          sessionStorage.removeItem(shortsLivePlaylistStorageKey);
          sessionStorage.removeItem('yourtube-shorts-batch-groups');
        } catch {}
        persistLiveShortsPlaylist();
      }
      function isLiveShortPlaylistCandidate(item) {
        if (Number(item?.hasBlockedXTrend) === 1) return false;
        if (window.yourtubeShortsAcquisitionWindow?.isExcludedFromLive(item)) return false;
        if (!isShortUnplayed(item)) return false;
        if (Number(item?.downloaded) !== 1) return true;
        const acquiredAt = Date.parse(item?.lastAcquiredAt || item?.acquiredAt || '');
        return shortsLiveSessionIds.has(item?.id) && Number.isFinite(acquiredAt) && acquiredAt >= shortsLiveSessionStartedAt;
      }
      function reconcileShortsBatchGroups() {
        const availableIds = new Set(shortsFeedItems.map(item => item.id));
        const groups = shortsBatchGroups
          .map(group => ({ ids: group.ids.filter(id => availableIds.has(id)), scheduled: group.scheduled }))
          .filter(group => group.ids.length);
        const knownIds = new Set(groups.flatMap(group => group.ids));
        const lastReserved = groups.reduce((last, group, index) => group.scheduled ? index : last, -1);
        const reserved = groups.slice(0, lastReserved + 1);
        const pendingIds = [
          ...shortsFeedItems.filter(item => !knownIds.has(item.id)).map(item => item.id),
          ...groups.slice(lastReserved + 1).flatMap(group => group.ids)
        ];
        const pendingGroups = [];
        for (let index = 0; index < pendingIds.length; index += 5) {
          pendingGroups.push({ ids: pendingIds.slice(index, index + 5), scheduled: false });
        }
        shortsBatchGroups = [...reserved, ...pendingGroups];
        persistShortsBatchGroups();
      }
      function shortsBatchItems(batchIndex) {
        const group = shortsBatchGroups[batchIndex];
        if (!group) return [];
        const byId = new Map(shortsFeedItems.map(item => [item.id, item]));
        return group.ids.map(id => byId.get(id)).filter(Boolean);
      }
      async function queueShortsBatch(batchIndex, extraItems = null) {
        const group = extraItems ? null : shortsBatchGroups[batchIndex];
        const batch = extraItems || shortsBatchItems(batchIndex);
        const alreadyHandledRetryStates = new Set(['pending', 'waiting-live', 'running', 'paused', 'paused-offline', 'paused-limit', 'exhausted']);
        const terminalDownloadStates = new Set(['paused', 'deleted', 'expired']);
        const ids = batch.filter(item => Number(item.downloaded) !== 1
          && !shortsTerminalIds.has(item.id)
          && !window.yourtubeShortsAcquisitionWindow?.isExcludedFromLive(item)
          && !alreadyHandledRetryStates.has(item.retryStatus)
          && !terminalDownloadStates.has(item.downloadStatus))
          .map(item => item.id).filter(Boolean);
        if (!ids.length || backgroundTrafficPaused()) return { status: 'empty' };
        const batchKey = ids.join(',');
        const lastRequest = shortsBatchRequestTimes.get(batchKey) || 0;
        if (Date.now() - lastRequest < 60_000) return { status: 'cooldown' };
        if (group) { group.scheduled = true; persistShortsBatchGroups(); }
        shortsBatchRequestTimes.set(batchKey, Date.now());
        try {
          const response = await fetch('/api/shorts/download-batch', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids })
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'Shorts batch could not be queued.');
          for (const item of result.skipped || []) {
            if (item?.id && ['removed', 'excluded', 'dismissed'].includes(item.code)) shortsTerminalIds.add(item.id);
          }
          console.info('[YourTube Shorts batch] Submitted', {
            batch: batchIndex + 1, requested: ids.length,
            queued: result.queued?.length || 0, already: result.already?.length || 0,
            skipped: result.skipped?.length || 0
          });
          void loadShortsFeed({ coordinate: false, force: true, background: true, coordinated: true });
          return { status: 'submitted', ...result };
        } catch (error) {
          shortsBatchRequestTimes.delete(batchKey);
          console.warn(`[YourTube Shorts batch] Batch ${batchIndex + 1} submission failed; it can retry on the next feed refresh.`, error);
          return { status: 'failed', error };
        }
      }
      async function coordinateShortsBatches() {
        if (shortsBatchCoordination) return shortsBatchCoordination;
        shortsBatchCoordination = coordinateShortsBatchesOnce();
        try { return await shortsBatchCoordination; }
        finally { shortsBatchCoordination = null; }
      }
      async function coordinateShortsBatchesOnce() {
        if (backgroundTrafficPaused() || !shortsMode || shortsDirectSelection || !shortsNetworkModeKnown || networkMode !== 'online' || shortsSource !== 'live' || !shortsFeedItems.length) return;
        // Deferred X items are outside the visible playlist. Retry only a
        // bounded set for this session rather than draining the entire library.
        void window.yourtubeRetryDeferredShorts?.(shortsAllItems.filter(item => item.deferredFromShorts && Number(item.hasBlockedXTrend) !== 1
          && window.yourtubeShortsSources?.allows(item) !== false).slice(0, 15));
        let currentBatch = shortsBatchGroups.findIndex(group => group.ids.includes(videoId));
        if (currentBatch < 0) currentBatch = 0;
        // Keep a rolling three-batch window: the batch around the viewer and
        // two batches ahead. Waiting for all five current items to finish
        // before queueing ahead made the feed stop between every batch.
        const windowEnd = Math.min(shortsBatchGroups.length, currentBatch + 3);
        for (let batchIndex = currentBatch; batchIndex < windowEnd; batchIndex += 1) {
          if (backgroundTrafficPaused()) break;
          await queueShortsBatch(batchIndex);
        }
      }
      function skipUnavailableXShort(result, provider = activeVideoInfo?.sourceProvider) {
        if (!shortsMode || shortsDirectSelection || shortsSource !== 'live'
          || String(provider || '').toLowerCase() !== 'x'
          || !/X did not expose a downloadable video for this post on the latest request/i.test(`${result?.retryError || ''} ${result?.message || ''}`)) return false;
        const index = shortsFeedItems.findIndex(item => item.id === videoId);
        const next = shortsFeedItems.slice(index + 1).find(isShortUnplayed);
        shortsDeferredIds.add(videoId);
        shortsFeedItems = shortsFeedItems.filter(item => item.id !== videoId);
        shortsLivePlaylistIds = shortsLivePlaylistIds.filter(id => id !== videoId);
        reconcileShortsBatchGroups();
        persistLiveShortsPlaylist();
        updateShortsControls();
        const failedId = videoId;
        if (!next) showShortsCaughtUp();
        else if (!navigateToShort(next, 'deferred-unavailable-short')) {
          setTimeout(() => { if (videoId === failedId && shortsMode) navigateToShort(next, 'deferred-unavailable-short'); }, 150);
        }
        return true;
      }
      function ensureShortsMediaBufferHost() {
        if (shortsMediaBufferHost?.isConnected) return shortsMediaBufferHost;
        shortsMediaBufferHost = document.createElement('div');
        shortsMediaBufferHost.className = 'shorts-media-buffer';
        shortsMediaBufferHost.setAttribute('aria-hidden', 'true');
        shortsMediaBufferHost.inert = true;
        watchApp.append(shortsMediaBufferHost);
        return shortsMediaBufferHost;
      }
      function findShortsVideoTrack() {
        return stage.querySelector('.shorts-video-track') || shortsMediaBufferHost?.querySelector('.shorts-video-track') || null;
      }
      function disposeBufferedShort(video) {
        if (!video) return;
        video.pause();
        video.removeAttribute('src');
        video.querySelectorAll('track').forEach(track => track.remove());
        video.load();
        video.remove();
      }
      function clearShortsMediaBuffer() {
        const videos = new Set(shortsMediaBuffer.values());
        stage.querySelectorAll('.shorts-video-track video').forEach(video => videos.add(video));
        shortsMediaBufferHost?.querySelectorAll('.shorts-video-track video').forEach(video => videos.add(video));
        for (const video of videos) disposeBufferedShort(video);
        shortsMediaBuffer.clear();
        shortsMediaBufferHost?.replaceChildren();
      }
      function trimShortsMediaBuffer() {
        while (shortsMediaBuffer.size > shortsMediaBufferLimit) {
          const oldestId = shortsMediaBuffer.keys().next().value;
          disposeBufferedShort(shortsMediaBuffer.get(oldestId));
          shortsMediaBuffer.delete(oldestId);
        }
      }
      function createBufferedShort(item) {
        const video = document.createElement('video');
        video.preload = 'metadata';
        video.autoplay = false;
        video.muted = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        video.dataset.yourtubeBufferedShortId = item.id;
        video.dataset.yourtubeVideoId = item.id;
        return video;
      }
      function configureShortsVideoCanvas(track, activeId, activeVideo, { deferTransform = false, recenter = false } = {}) {
        if (!track) return null;
        const centerIndex = shortsFeedItems.findIndex(item => item.id === activeId);
        const previousStart = Number.parseInt(track.dataset.yourtubeWindowStart || '', 10);
        const previousFocus = Number.parseInt(track.dataset.yourtubeFocusSlot || '', 10);
        const previousTransform = track.style.transform || (Number.isInteger(previousFocus) ? `translateY(-${previousFocus * 10}%)` : '');
        const canKeepWindow = Number.isInteger(centerIndex) && centerIndex >= previousStart
          && centerIndex < previousStart + shortsCanvasSlotCount;
        const keptFocus = canKeepWindow ? centerIndex - previousStart : shortsCanvasActiveSlot;
        const shouldRecenter = recenter || (canKeepWindow && (keptFocus <= 2 || keptFocus >= 7));
        const firstIndex = centerIndex < 0 ? 0
          : canKeepWindow && !shouldRecenter ? previousStart : centerIndex - shortsCanvasActiveSlot;
        const activeSlot = centerIndex < 0 ? shortsCanvasActiveSlot : centerIndex - firstIndex;
        const windowItems = Array.from({ length: shortsCanvasSlotCount }, (_, slotIndex) =>
          centerIndex < 0 ? null : shortsFeedItems[firstIndex + slotIndex] || null);
        const wantedIds = new Set(windowItems
          .filter(item => item && item.id !== activeId && Number(item.downloaded) === 1)
          .map(item => item.id));
        for (const [id, video] of shortsMediaBuffer) {
          if (!wantedIds.has(id) || id === activeId) {
            if (video !== activeVideo) disposeBufferedShort(video);
            shortsMediaBuffer.delete(id);
          }
        }
        const nextBuffer = new Map();
        const slots = windowItems.map((item, slotIndex) => {
          const slot = document.createElement('div');
          slot.className = 'shorts-video-slot';
          let video = null;
          if (slotIndex === activeSlot) {
            video = activeVideo;
            if (video) {
              video.dataset.yourtubeVideoId = activeId;
              delete video.dataset.yourtubeBufferedShortId;
            }
          } else if (item && item.id !== activeId && Number(item.downloaded) === 1) {
            video = shortsMediaBuffer.get(item.id) || createBufferedShort(item);
            // Keep every locally available item in this ten-slot canvas warm;
            // the browser may still limit how much media it buffers.
            video.preload = 'auto';
            video.autoplay = false;
            video.muted = true;
            video.playsInline = true;
            video.dataset.yourtubeBufferedShortId = item.id;
            video.dataset.yourtubeVideoId = item.id;
            const mediaUrl = new URL(`/media/${encodeURIComponent(item.id)}`, location.origin).href;
            if (video.error || video.src !== mediaUrl) {
              video.removeAttribute('src');
              video.src = mediaUrl;
              video.load();
            }
            nextBuffer.set(item.id, video);
          }
          if (video) slot.append(video);
          return slot;
        });
        track.replaceChildren(...slots);
        const targetTransform = `translateY(-${activeSlot * 10}%)`;
        track.dataset.yourtubeWindowStart = String(firstIndex);
        track.dataset.yourtubeFocusSlot = String(activeSlot);
        const canAnimateStep = deferTransform && !shouldRecenter && previousTransform
          && previousStart === firstIndex && Math.abs(activeSlot - previousFocus) === 1;
        if (!canAnimateStep) {
          track.style.transform = targetTransform;
        }
        shortsMediaBuffer.clear();
        for (const [id, video] of nextBuffer) shortsMediaBuffer.set(id, video);
        trimShortsMediaBuffer();
        return canAnimateStep
          ? { track, from: previousTransform, to: targetTransform }
          : null;
      }
      function refreshShortsMediaBuffer() {
        if (!shortsMode) {
          clearShortsMediaBuffer();
          return;
        }
        const activeVideo = stage.querySelector('.player-shell video[data-yourtube-media-kind="short"]');
        const track = findShortsVideoTrack();
        if (activeVideo && track) configureShortsVideoCanvas(track, activeVideo.dataset.yourtubeVideoId || videoId, activeVideo);
      }
      function takeBufferedShort(id) {
        const video = shortsMediaBuffer.get(id) || null;
        if (video) shortsMediaBuffer.delete(id);
        return video;
      }
      function parkShortsVideo(video) {
        const id = String(video?.dataset.yourtubeVideoId || '');
        if (!video || !/^[A-Za-z0-9_-]{11}$/.test(id)) return;
        video.autoplay = false;
        video.removeAttribute('autoplay');
        video.pause();
        try { video.currentTime = 0; } catch {}
        video.dataset.yourtubeBufferedShortId = id;
        shortsMediaBuffer.delete(id);
        shortsMediaBuffer.set(id, video);
        trimShortsMediaBuffer();
      }
      function preserveOutgoingShort() {
        const video = shortsMode
          ? stage.querySelector('.player-shell video[data-yourtube-media-kind="short"]')
          : null;
        if (!video || video.dataset.yourtubeVideoId === videoId) return;
        video.pause();
        parkShortsVideo(video);
        const track = findShortsVideoTrack();
        if (track) ensureShortsMediaBufferHost().replaceChildren(track);
        else ensureShortsMediaBufferHost().append(video);
      }
      function applyShortsPlatformFilter() {
        const allShorts = shortsAllItems;
        const selectedShorts = allShorts.filter(item => window.yourtubeShortsSources?.allows(item) !== false);
        for (const item of allShorts) {
          if (Number(item.downloaded) === 1) shortsDeferredIds.delete(item.id);
          else if (item.deferredFromShorts) shortsDeferredIds.add(item.id);
        }
        if (networkMode === 'online' && shortsSource === 'live') {
          const currentSessionIds = new Set();
          for (const item of allShorts) {
            if (Number(item.hasBlockedXTrend) === 1) continue;
            if (!isShortUnplayed(item)) continue;
            const acquiredAt = Date.parse(item.lastAcquiredAt || item.acquiredAt || '');
            const downloadedThisSession = Number(item.downloaded) === 1 && Number.isFinite(acquiredAt) && acquiredAt >= shortsLiveSessionStartedAt;
            if (downloadedThisSession) currentSessionIds.add(item.id);
          }
          const sessionIdsChanged = currentSessionIds.size !== shortsLiveSessionIds.size || [...currentSessionIds].some(id => !shortsLiveSessionIds.has(id));
          shortsLiveSessionIds.clear();
          currentSessionIds.forEach(id => shortsLiveSessionIds.add(id));
          window.__yourtubeLiveShortsSessionIds = [...shortsLiveSessionIds];
          if (sessionIdsChanged) {
            try { sessionStorage.setItem('yourtube-live-shorts-ids', JSON.stringify([...shortsLiveSessionIds])); } catch {}
            window.dispatchEvent(new CustomEvent('yourtube-shorts-live-session-update', { detail: { ids: [...shortsLiveSessionIds] } }));
          }
          const candidates = allShorts.filter(isLiveShortPlaylistCandidate).sort((a, b) => {
            const seenAt = item => Date.parse(Number(item.downloaded) === 1 ? item.lastAcquiredAt || item.acquiredAt || '' : item.seenAt || item.sourceSeenAt || '') || 0;
            return seenAt(b) - seenAt(a) || String(a.id).localeCompare(String(b.id));
          });
          const previousPlaylist = shortsLivePlaylistIds.join(',');
          const wasInitialized = shortsLivePlaylistInitialized;
          const availableById = new Map(allShorts.filter(item => !item.deferredFromShorts && !shortsDeferredIds.has(item.id)
            && Number(item.hasBlockedXTrend) !== 1
            && !window.yourtubeShortsAcquisitionWindow?.isExcludedFromLive(item)).map(item => [item.id, item]));
          if (!shortsLivePlaylistInitialized) {
            shortsLivePlaylistIds = candidates.map(item => item.id);
            shortsLivePlaylistInitialized = true;
          } else {
            shortsLivePlaylistIds = shortsLivePlaylistIds.filter(id => availableById.has(id));
            const knownIds = new Set(shortsLivePlaylistIds);
            for (const item of candidates) {
              if (!knownIds.has(item.id)) {
                shortsLivePlaylistIds.push(item.id);
                knownIds.add(item.id);
              }
            }
          }
          if (!wasInitialized || previousPlaylist !== shortsLivePlaylistIds.join(',')) persistLiveShortsPlaylist();
          shortsFeedItems = shortsLivePlaylistIds.map(id => availableById.get(id))
            .filter(item => item && window.yourtubeShortsSources?.allows(item) !== false);
          reconcileShortsBatchGroups();
        } else {
          shortsFeedItems = selectedShorts.filter(item => isShortFeedEligible(item) && Number(item.downloaded) === 1).sort((a, b) => {
            const acquiredAt = item => Date.parse(item.acquiredAt || item.seenAt || '') || 0;
            return acquiredAt(b) - acquiredAt(a) || String(a.id).localeCompare(String(b.id));
          });
        }
      }
      function loadShortsFeed({ coordinate = true, force = false, background = false, coordinated = false } = {}) {
        if (background && !coordinated && window.yourtubeBackgroundTraffic?.run) {
          return window.yourtubeBackgroundTraffic.run('shorts-feed', () =>
            loadShortsFeed({ coordinate, force, background: true, coordinated: true }), {
            background: true, cooldownMs: shortsFeedRefreshIntervalMs
          });
        }
        if (!force && shortsFeedHasLoaded && Date.now() - shortsFeedLoadedAt < shortsFeedRefreshIntervalMs) {
          if (coordinate) void coordinateShortsBatches();
          return Promise.resolve();
        }
        if (shortsFeedLoadInFlight) {
          shortsFeedCoordinatePending ||= coordinate;
          return shortsFeedHasLoaded ? Promise.resolve() : shortsFeedLoadPromise || Promise.resolve();
        }
        shortsFeedLoadInFlight = true;
        const request = ++shortsFeedRequest;
        shortsFeedLoadPromise = (async () => {
          try {
            const response = await fetch(`/api/shorts?refresh=${Date.now()}`, { cache: 'no-store' });
            const items = await response.json();
            if (!response.ok) throw new Error('Shorts stubs could not be loaded.');
            if (request !== shortsFeedRequest) return;
            shortsAllItems = Array.isArray(items) ? items.filter(item => item?.id) : [];
            shortsFeedHasLoaded = true;
            shortsFeedLoadFailed = false;
            shortsFeedLoadedAt = Date.now();
            const previousFeed = shortsFeedItems;
            applyShortsPlatformFilter();
            if (shortsMode && !shortsDirectSelection && shortsSource === 'live'
              && shortsAllItems.some(item => item.id === videoId && Number(item.hasBlockedXTrend) === 1)) {
              const index = previousFeed.findIndex(item => item.id === videoId);
              const available = new Set(shortsFeedItems.map(item => item.id));
              const next = [...previousFeed.slice(index + 1), ...previousFeed.slice(0, Math.max(0, index)), ...shortsFeedItems]
                .find(item => available.has(item.id) && isShortUnplayed(item));
              if (next) navigateToShort(next, 'blocked-x-trend');
              else { stage.querySelector('video')?.pause(); showShortsCaughtUp(); }
            }
          } catch {
            if (request === shortsFeedRequest) {
              if (!shortsFeedHasLoaded) {
                shortsFeedHasLoaded = true;
                shortsFeedLoadFailed = true;
                shortsAllItems = [];
                shortsFeedItems = [];
              }
            }
          } finally {
            shortsFeedLoadInFlight = false;
            if (request === shortsFeedRequest) {
              scheduleFcacWindow();
              updateShortsControls();
              // A feed response may arrive while a Short is playing. Do not
              // rebuild the masked video canvas underneath it; the next
              // explicit navigation lays out the updated feed before playback.
              if (!stage.querySelector('.player-shell video[data-yourtube-media-kind="short"]')) refreshShortsMediaBuffer();
              if (shortsAwaitingFreshItem && shortsMode && shortsSource === 'live' && !shortsFeedLoadFailed) {
                const nextFreshShort = shortsFeedItems.find(isShortUnplayed);
                if (nextFreshShort) {
                  shortsAwaitingFreshItem = false;
                  navigateToShort(nextFreshShort, 'feed-refresh-selected-fresh-item');
                } else {
                  showShortsCaughtUp();
                }
              }
              const shouldCoordinate = coordinate || shortsFeedCoordinatePending;
              shortsFeedCoordinatePending = false;
              if (shouldCoordinate) {
                if (background && coordinated) await coordinateShortsBatches({ coordinated: true });
                else void coordinateShortsBatches();
              }
            }
          }
        })();
        return shortsFeedLoadPromise;
      }
      function refreshShortsAfterTrendChange() {
        if (!shortsMode) return;
        if (shortsFeedLoadInFlight) {
          void Promise.resolve(shortsFeedLoadPromise).then(() => loadShortsFeed({ force: true }));
        } else void loadShortsFeed({ force: true });
      }
      function syncShortsMode({ refreshFeed = false } = {}) {
        watchApp.classList.toggle('shorts-mode', shortsMode);
        document.body.classList.toggle('yourtube-shorts-page', shortsMode);
        syncShortsConnectionNotice();
        homeNavLink?.classList.toggle('selected', !shortsMode);
        shortsNavLink?.classList.toggle('selected', shortsMode);
        updateShortsSourceToggle();
        if (!shortsMode) {
          watchApp.classList.remove('shorts-comments-open');
          document.body.classList.remove('yourtube-shorts-comments-open');
          const comments = watchApp.querySelector('#watch-comments');
          if (comments) Object.assign(comments.style, { left: '', top: '', right: '' });
          if (shortsCommentsButton) shortsCommentsButton.setAttribute('aria-pressed', 'false');
        }
        if (shortsRail) shortsRail.hidden = !shortsMode;
        if (shortsMode) {
          if (refreshFeed && !shortsDirectSelection) void loadShortsFeed();
          updateShortsControls();
          document.title = `${activeVideoInfo?.title || videoId} · Shorts · YourTube`;
        } else {
          clearShortsMediaBuffer();
          document.title = 'YourTube';
        }
        syncShortsFeedPolling();
      }
      function syncShortsFeedPolling() {
        // Local Shorts are a fixed library snapshot for this session. Polling
        // the entire library every 10 seconds is unnecessary and can collide
        // with a user's next/previous gesture. Only the Live feed needs new
        // acquisition results while it is open.
        const shouldPoll = shortsMode && !shortsDirectSelection && shortsSource === 'live' && networkMode === 'online' && !backgroundTrafficPaused();
        const traffic = window.yourtubeBackgroundTraffic;
        if (!traffic?.schedule) return;
        if (!shortsFeedPoller) {
          shortsFeedPoller = traffic.schedule('player:shorts-feed', () => {
            if (!shortsNavigationBusy) return loadShortsFeed({ force: true, background: true, coordinated: true });
          }, {
            key: 'shorts-feed',
            intervalMs: shortsFeedRefreshIntervalMs,
            cooldownMs: shortsFeedRefreshIntervalMs,
            enabled: false,
            resumeDelayMs: 1200
          });
        }
        shortsFeedPoller.setEnabled(shouldPoll);
      }
      shortsSourceToggle?.addEventListener('click', () => setShortsSource(shortsSource === 'live' ? 'local' : 'live'));
      window.addEventListener('yourtube-shorts-source-change', event => {
        const source = event.detail?.source;
        if (source === 'local' || source === 'live' || source === 'youtube') setShortsSource(source, { persist: false, dispatch: false });
      });
      window.addEventListener('yourtube-shorts-platforms-change', () => {
        if (!shortsMode || !shortsFeedHasLoaded || shortsFeedLoadFailed) return;
        applyShortsPlatformFilter();
        scheduleFcacWindow();
        updateShortsControls();
        if (shortsFeedHasLoaded) void coordinateShortsBatches();
      });
      window.addEventListener('storage', event => {
        if (event.key === 'yourtube-shorts-source') setShortsSource(event.newValue === 'local' ? 'local' : 'live', { persist: false, dispatch: false });
        if (event.key === 'yourtube-x-trend-change') refreshShortsAfterTrendChange();
      });
      window.addEventListener('yourtube-shorts-live-session-set', event => {
        const incoming = Array.isArray(event.detail?.ids) ? event.detail.ids : [];
        const nextIds = new Set(incoming.filter(id => /^[A-Za-z0-9_-]{11}$/.test(String(id))));
        const changed = nextIds.size !== shortsLiveSessionIds.size || [...nextIds].some(id => !shortsLiveSessionIds.has(id));
        shortsLiveSessionIds.clear();
        nextIds.forEach(id => shortsLiveSessionIds.add(id));
        window.__yourtubeLiveShortsSessionIds = [...shortsLiveSessionIds];
        if (changed) { try { sessionStorage.setItem('yourtube-live-shorts-ids', JSON.stringify([...shortsLiveSessionIds])); } catch {} }
        if (changed && shortsMode) void loadShortsFeed({ coordinate: false, force: true, background: true });
      });
      window.addEventListener('yourtube-shorts-live-playlist-update', event => {
        const incoming = Array.isArray(event.detail?.ids) ? event.detail.ids : [];
        shortsLivePlaylistIds = [...new Set(incoming.filter(id => /^[A-Za-z0-9_-]{11}$/.test(String(id))))];
        shortsLivePlaylistInitialized = Boolean(event.detail?.active);
      });
      function navigateShort(offset, reason = 'manual-navigation') {
        if (!shortsMode || shortsNavigationBusy || !shortsFeedItems.length) return false;
        let index = shortsFeedItems.findIndex(item => item.id === videoId);
        if (index < 0) index = offset > 0 ? -1 : shortsFeedItems.length;
        const next = shortsFeedItems[index + offset];
        if (!next) return false;
        return navigateToShort(next, reason);
      }
      function navigateToShort(next, reason = 'manual-navigation') {
        if (!shortsMode || shortsNavigationBusy || !next) return false;
        shortsAwaitingFreshItem = false;
        if (next.id === videoId) return true;
        console.debug('[YourTube Shorts route]', { from: videoId, to: next.id, reason, source: shortsSource, networkMode });
        // A feed gesture owns progression. Stop the outgoing player before the
        // route changes so it cannot keep audibly running during the transition.
        const outgoingShort = stage.querySelector('.player-shell video[data-yourtube-media-kind="short"]');
        if (outgoingShort && !outgoingShort.paused) outgoingShort.pause();
        if (networkMode === 'online' && shortsSource === 'live') reconcileShortsBatchGroups();
        window.__yourtubePrefetchedLocalMedia = Number(next.downloaded) === 1 ? next : null;
        shortsNavigationBusy = true;
        const nextPath = `/shorts/${encodeURIComponent(next.id)}`;
        if (!window.yourtubeWatchNavigate?.(nextPath, { shortsNavigationReason: reason })) navigateApp(nextPath);
        setTimeout(() => { shortsNavigationBusy = false; }, 120);
        return true;
      }
      function navigateToNextUnseenShort() {
        const index = shortsFeedItems.findIndex(item => item.id === videoId);
        const next = shortsFeedItems.find((item, itemIndex) => itemIndex > index
          && Number(item.viewCount) === 0 && !shortsViewedIds.has(item.id));
        return navigateToShort(next);
      }
      async function toggleShortsLike() {
        if (!shortsMode || !shortsLikeButton || shortsLikeButton.disabled || shortsLikeSaving) return;
        const targetId = videoId;
        const requestToken = ++shortsLikeRequestToken;
        const nextLiked = !shortsLiked;
        shortsLikeSaving = true;
        setShortsLikeState(nextLiked);
        try {
          const response = await fetch('/api/video-feedback', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ videoId: targetId, action: 'like', liked: nextLiked })
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'Your like could not be saved.');
          if (requestToken !== shortsLikeRequestToken || targetId !== videoId) return;
          setShortsLikeState(result.liked);
        } catch {
          if (requestToken !== shortsLikeRequestToken || targetId !== videoId) return;
          setShortsLikeState(!nextLiked);
          shortsLikeButton.title = 'Could not save your like. Try again.';
        } finally {
          if (requestToken === shortsLikeRequestToken && targetId === videoId) {
            shortsLikeSaving = false;
            shortsLikeButton.disabled = false;
          }
        }
      }
      async function toggleShortsKeep() {
        if (!shortsMode || !shortsKeepButton || shortsKeepButton.disabled || shortsKeepSaving || !activeVideoInfo?.id) return;
        const targetId = videoId;
        const requestToken = ++shortsKeepRequestToken;
        const nextKept = !shortsKept;
        const previousState = activeVideoInfo.keptLocal;
        shortsKeepSaving = true;
        setShortsKeepState(nextKept);
        try {
          const response = await fetch('/api/video-feedback', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ videoId: targetId, action: 'keep', kept: nextKept })
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'Your Short could not be kept locally.');
          if (requestToken !== shortsKeepRequestToken || targetId !== videoId || activeVideoInfo?.id !== targetId) return;
          activeVideoInfo.keptLocal = result.keptLocal || null;
          setShortsKeepState(result.kept);
        } catch (error) {
          if (requestToken !== shortsKeepRequestToken || targetId !== videoId || activeVideoInfo?.id !== targetId) return;
          activeVideoInfo.keptLocal = previousState;
          setShortsKeepState(!nextKept);
          shortsKeepButton.title = error.message || 'Could not save this Keep action. Try again.';
        } finally {
          if (requestToken === shortsKeepRequestToken && targetId === videoId && activeVideoInfo?.id === targetId) {
            shortsKeepSaving = false;
            shortsKeepButton.disabled = false;
          }
        }
      }
      shortsPreviousButton?.addEventListener('click', () => navigateShort(-1));
      shortsNextButton?.addEventListener('click', () => navigateShort(1));
      shortsUnseenButton?.addEventListener('click', navigateToNextUnseenShort);
      shortsLikeButton?.addEventListener('click', toggleShortsLike);
      shortsKeepButton?.addEventListener('click', toggleShortsKeep);
      shortsDeleteDismissButton?.addEventListener('click', () => void deleteAndDismissShort());
      watchVideoLikeButton?.addEventListener('click', () => void toggleWatchVideoPreference('like'));
      watchVideoKeepButton?.addEventListener('click', () => void toggleWatchVideoPreference('keep'));
      const shortsCommentsPanel = watchApp.querySelector('#watch-comments');
      const shortsCommentsHandle = shortsCommentsPanel?.querySelector('.shorts-comments-drag');
      shortsCommentsPanel?.querySelector('.shorts-comments-close')?.addEventListener('click', () => shortsCommentsButton?.click());
      const commentsPositionKey = 'yourtube-shorts-comments-position-v1';
      let commentsPosition = null;
      let commentsDrag = null;
      try {
        const saved = JSON.parse(localStorage.getItem(commentsPositionKey));
        if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) commentsPosition = saved;
      } catch {}
      function placeShortsComments(x, y) {
        if (!shortsCommentsPanel) return;
        const { width, height } = shortsCommentsPanel.getBoundingClientRect();
        const left = Math.max(0, Math.min(x, Math.max(0, window.innerWidth - width)));
        const maxTop = Math.max(0, window.innerHeight - height);
        const top = Math.max(Math.min(64, maxTop), Math.min(y, maxTop));
        Object.assign(shortsCommentsPanel.style, { left: `${left}px`, top: `${top}px`, right: 'auto' });
        return { x: left, y: top };
      }
      function positionShortsComments() {
        if (!document.body.classList.contains('yourtube-shorts-comments-open') || commentsDrag || !commentsPosition) return;
        placeShortsComments(commentsPosition.x, commentsPosition.y);
      }
      function saveShortsCommentsPosition(position) {
        if (!position) return;
        commentsPosition = position;
        try { localStorage.setItem(commentsPositionKey, JSON.stringify(position)); } catch {}
      }
      shortsCommentsHandle?.addEventListener('pointerdown', event => {
        if (event.button !== 0 || commentsDrag) return;
        const rect = shortsCommentsPanel.getBoundingClientRect();
        commentsDrag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, x: rect.left, y: rect.top, position: null };
        shortsCommentsHandle.setPointerCapture(event.pointerId);
        event.preventDefault();
      });
      shortsCommentsHandle?.addEventListener('pointermove', event => {
        if (!commentsDrag || event.pointerId !== commentsDrag.id) return;
        commentsDrag.position = placeShortsComments(commentsDrag.x + event.clientX - commentsDrag.startX, commentsDrag.y + event.clientY - commentsDrag.startY);
      });
      function finishCommentsDrag(event) {
        if (!commentsDrag || event.pointerId !== commentsDrag.id) return;
        if (commentsDrag.position) saveShortsCommentsPosition(commentsDrag.position);
        commentsDrag = null;
      }
      shortsCommentsHandle?.addEventListener('pointerup', finishCommentsDrag);
      shortsCommentsHandle?.addEventListener('pointercancel', finishCommentsDrag);
      shortsCommentsHandle?.addEventListener('lostpointercapture', finishCommentsDrag);
      shortsCommentsHandle?.addEventListener('keydown', event => {
        if (event.key === 'Home') {
          event.preventDefault();
          commentsPosition = null;
          try { localStorage.removeItem(commentsPositionKey); } catch {}
          Object.assign(shortsCommentsPanel.style, { left: '', top: '', right: '' });
          return;
        }
        const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
        if (!direction) return;
        event.preventDefault();
        const rect = shortsCommentsPanel.getBoundingClientRect();
        const step = event.shiftKey ? 40 : 10;
        saveShortsCommentsPosition(placeShortsComments(rect.left + direction[0] * step, rect.top + direction[1] * step));
      });
      shortsCommentsButton?.addEventListener('click', () => {
        const opened = !document.body.classList.contains('yourtube-shorts-comments-open');
        document.body.classList.toggle('yourtube-shorts-comments-open', opened);
        watchApp.classList.toggle('shorts-comments-open', opened);
        shortsCommentsButton.setAttribute('aria-pressed', String(opened));
        shortsCommentsButton.setAttribute('aria-label', opened ? 'Hide comments' : 'Show comments');
        shortsCommentsButton.title = opened ? 'Hide comments' : 'Show comments';
        fitShortsStageToVideo();
        if (opened) {
          positionShortsComments();
          if (shortsCommentsLoadedFor !== videoId) void loadComments();
        }
      });
      const shortsStage = watchApp.querySelector('#watch-stage');
      function syncShortsConnectionNotice(reachable = window.yourtubeConnectionNotice?.getState()) {
        if (!shortsStage) return;
        const existing = shortsStage.querySelector('.shorts-connection-overlay');
        const visible = shortsMode && reachable === false && playerRouteRoot.isConnected
          && (playerRouteRoot === document || !playerRouteRoot.hidden);
        if (!visible) { existing?.remove(); return; }
        if (existing) return;
        const overlay = document.createElement('div');
        overlay.className = 'shorts-connection-overlay';
        const container = document.createElement('div');
        container.className = 'notification-live-status player-connection-notice';
        const notice = window.yourtubeConnectionNotice?.create(false);
        if (notice) container.append(notice);
        else {
          container.setAttribute('role', 'status');
          container.textContent = 'Local server disconnected. Reconnecting automatically when the server returns.';
        }
        overlay.append(container);
        shortsStage.append(overlay);
      }
      window.addEventListener('yourtube-connection-observed', event => syncShortsConnectionNotice(event.detail?.reachable));
      window.addEventListener('yourtube-local-status', event => {
        if (event.detail?.kind === 'connection') syncShortsConnectionNotice(event.detail.value?.reachable);
      });
      window.addEventListener('yourtube-route-change', () => syncShortsConnectionNotice());
      // Fit the player to the largest available rectangle while preserving each Short's native aspect ratio.
      function fitShortsStageToVideo(video = shortsStage?.querySelector('video')) {
        if (!shortsMode || !video?.videoWidth || !video?.videoHeight || !shortsStage) return;
        const main = watchApp.querySelector('.watch-main');
        if (!main) return;
        const ratio = video.videoWidth / video.videoHeight;
        if (!Number.isFinite(ratio) || ratio <= 0) return;
        const margins = getComputedStyle(shortsStage);
        const horizontalMargins = (parseFloat(margins.marginLeft) || 0) + (parseFloat(margins.marginRight) || 0);
        const maxWidth = Math.max(0, main.clientWidth - horizontalMargins);
        const maxHeight = Math.max(0, main.clientHeight);
        if (maxWidth < 80 || maxHeight < 80) return;
        const width = Math.min(maxWidth, maxHeight * ratio);
        shortsStage.style.width = `${width}px`;
        shortsStage.style.height = `${width / ratio}px`;
        shortsStage.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
        stage.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
      }
      const shortsMain = watchApp.querySelector('.watch-main');
      if (shortsMain && 'ResizeObserver' in window) {
        const shortsLayoutObserver = new ResizeObserver(() => {
          fitShortsStageToVideo();
          positionShortsComments();
        });
        shortsLayoutObserver.observe(shortsMain);
        if (shortsStage) shortsLayoutObserver.observe(shortsStage);
      }
      window.addEventListener('resize', () => {
        fitShortsStageToVideo();
        positionShortsComments();
      }, { passive: true });
      let shortsTouchStartY = null;
      let shortsTouchPaused = false;
      let shortsWheelGestureNavigated = false;
      let shortsWheelGestureTimer = null;
      shortsStage?.addEventListener('wheel', event => {
        if (!shortsMode || (event.target instanceof Element && event.target.closest('#shorts-rail'))) return;
        clearTimeout(shortsWheelGestureTimer);
        shortsWheelGestureTimer = setTimeout(() => { shortsWheelGestureNavigated = false; }, 650);
        if (Math.abs(event.deltaY) < 42) return;
        event.preventDefault();
        if (shortsWheelGestureNavigated) return;
        shortsWheelGestureNavigated = true;
        navigateShort(event.deltaY > 0 ? 1 : -1, 'wheel-gesture');
      }, { passive: false });
      shortsStage?.addEventListener('touchstart', event => {
        if (shortsMode && !(event.target instanceof Element && event.target.closest('#shorts-rail'))) {
          shortsTouchStartY = event.touches[0]?.clientY ?? null;
          shortsTouchPaused = false;
        }
      }, { passive: true });
      shortsStage?.addEventListener('touchmove', event => {
        if (!shortsMode || shortsTouchStartY === null || shortsTouchPaused) return;
        const currentY = event.touches[0]?.clientY ?? shortsTouchStartY;
        if (Math.abs(currentY - shortsTouchStartY) < 14) return;
        shortsTouchPaused = true;
        const activeShort = stage.querySelector('.player-shell video[data-yourtube-media-kind="short"]');
        if (activeShort && !activeShort.paused) activeShort.pause();
      }, { passive: true });
      shortsStage?.addEventListener('touchend', event => {
        if (!shortsMode || shortsTouchStartY === null) return;
        const delta = shortsTouchStartY - (event.changedTouches[0]?.clientY ?? shortsTouchStartY);
        shortsTouchStartY = null;
        shortsTouchPaused = false;
        if (Math.abs(delta) > 55) navigateShort(delta > 0 ? 1 : -1, 'touch-swipe');
      }, { passive: true });
      window.yourtubeIsShortsMode = () => shortsMode;
      window.yourtubeEndShortsPlayback = () => {
        if (!shortsMode) return false;
        stage.querySelector('video')?.pause();
        shortsMode = false;
        syncShortsMode();
        return true;
      };
      window.addEventListener('yourtube-queue-updated', async () => {
        const items = await refreshPlaybackQueue();
        if (stage.classList.contains('is-acquiring') && progressQueueActionStatus === 'queued' && progressQueueActionVideoId === videoId && !items.some(item => item.id === videoId)) {
          progressQueueActionStatus = 'idle';
          progressQueueActionMessage = '';
          showProgress(latestProgressResult);
        }
      });
      clearPlaybackQueueButton?.addEventListener('click', async () => {
        playbackQueueRepeat = { enabled: false };
        savePlaybackQueueRepeat();
        try { await fetch('/api/queue', { method: 'DELETE' }); } catch {}
        window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
      });
      void refreshPlaybackQueue();
      function navigateWatch(path, options = {}) {
        if (isUtilityView) return false;
        let target;
        try { target = new URL(path, location.origin); } catch { return false; }
        if (target.origin !== location.origin) return false;
        const match = target.pathname.match(/^\/(?:watch|shorts)\/([A-Za-z0-9_-]{11})\/?$/);
        if (!match) return false;
        const nextId = decodeURIComponent(match[1]);
        const nextShortsMode = target.pathname.startsWith('/shorts/');
        shortsDirectSelection = nextShortsMode && target.searchParams.get('yourtubeShortsSelection') === 'direct';
        if (nextShortsMode && nextId !== videoId) {
          console.debug('[YourTube Shorts route]', {
            from: videoId, to: nextId,
            reason: options.shortsNavigationReason || (options.fromPopstate ? 'browser-popstate' : options.fromRouter ? 'app-router' : 'direct-navigation'),
            source: shortsSource, networkMode
          });
        }
        // A pending feed refresh may be waiting to select the first fresh
        // Short. Once a route explicitly selects a Short, that older request
        // must not replace the user's selection when it completes.
        if (nextShortsMode) shortsAwaitingFreshItem = false;
        if (shortsMode || nextShortsMode) shortsPlaybackGeneration += 1;
        const shortsModeChanged = nextShortsMode !== shortsMode;
        if (target.searchParams.get('yourtubeReconnect') === '1') {
          target.searchParams.delete('yourtubeReconnect');
          target.searchParams.set('yourtubeReconnectUntil', String(Date.now() + 30_000));
        }
        const targetQueueItemId = target.searchParams.get('yourtubeQueueItem') || '';
        const targetResumeAt = Number(target.searchParams.get('yourtubeResumeAt'));
      reconnectMediaUntil = Number(target.searchParams.get('yourtubeReconnectUntil')) || 0;
        if (!options.preserveUrl && !options.fromPopstate && !options.fromRouter && target.href !== location.href) {
          history.pushState({}, '', `${target.pathname}${target.search}${target.hash}`);
        }
        const currentPlayer = stage.querySelector('video') || document.querySelector('#mini-player-video-slot video');
        const preserveCurrentView = options.preserveCurrentView === true
          && !nextShortsMode
          && stage.querySelector('.player-shell video')?.dataset.yourtubeMediaKind !== 'short';
        if (currentPlayer && (nextId !== videoId || targetQueueItemId)) {
          if (currentPlayer.dataset.yourtubeMediaKind === 'short') {
            currentPlayer.autoplay = false;
            currentPlayer.removeAttribute('autoplay');
          }
          currentPlayer.pause();
        }
        if (nextId === videoId && !targetQueueItemId && shortsModeChanged) {
          shortsMode = nextShortsMode;
          syncShortsMode({ refreshFeed: nextShortsMode });
          return true;
        }
        if (nextId !== videoId) {
          activeVideoInfo = null;
          updateSourceIdentity(null);
          decodeRecoveryAttemptedFor = '';
        }
        videoId = nextId;
        shortsMode = nextShortsMode;
        syncShortsMode({ refreshFeed: shortsModeChanged && nextShortsMode });
        requestedResumeAt = Number.isFinite(targetResumeAt) && target.searchParams.has('yourtubeResumeAt')
          ? Math.max(0, targetResumeAt)
          : isMiniRestoreStartup && nextId === initialPlayerVideoId ? requestedResumeAt : null;
        const params = target.searchParams;
        recommendationSearchId = params.get('yourtubeSearchId') || '';
        queueItemId = targetQueueItemId;
        playlistId = params.get('yourtubePlaylist') || '';
        playlistSnapshotId = params.get('yourtubePlaylistSnapshot') || '';
        requestedPlaylistPosition = Math.max(0, Number.parseInt(params.get('yourtubePlaylistPosition') || '0', 10) || 0);
        playlistLocalOnly = params.get('yourtubePlaylistLocal') === '1';
        playlistQueueMode = params.get('yourtubePlaylistQueue') === '1';
        watchApp.classList.remove('expanded');
        watchPlaylist.hidden = true;
        document.title = shortsMode ? `${activeVideoInfo?.title || videoId} · Shorts · YourTube` : 'YourTube';
        start(false, { preserveCurrentView });
        if (/^[a-f0-9-]{36}$/i.test(recommendationSearchId)) refreshSearchRecommendations();
        return true;
      }
      if (!isUtilityView) window.yourtubeWatchNavigate = navigateWatch;
      let networkMode = 'online';
      let serverReachable = true;
      let serverFailureCount = 0;
      let autoDeleteEnabled = false;
      let activeVideoChannelKey = '';
      let autoDeleteUpdatedAt = '';
      let offlinePreparation = { phase: 'comments', completed: 0, total: 0 };
      let currentSidebarStats = {};
      let commentsRequestToken = 0;
      let shortsCommentsLoadedFor = '';
      let playlistContextRequestToken = 0;
      let recommendationsRequestToken = 0;
      function updateBackgroundStatus(stats = currentSidebarStats) {
        if (!backgroundStatusButton || !backgroundStatusCopy || !backgroundStatusDot) return;
        let message = 'Background queue idle · local library ready';
        if (networkMode === 'preparing') {
          const progress = Number(offlinePreparation.total) > 0 ? ` · ${Math.max(Number(offlinePreparation.completed) || 0, Number(offlinePreparation.current) || 0)}/${offlinePreparation.total}` : '';
          const base = offlinePreparation.message || 'Preparing your local library';
          message = progress && !/\b\d+\s*\/\s*\d+\b/.test(base) ? `${base}${progress}` : base;
        } else if (offlinePreparation.status === 'paused') message = 'Preparation paused · resumes next time you switch Online';
        else if (networkMode === 'online' && ['queued', 'running'].includes(offlinePreparation.status)) {
          const progress = Number(offlinePreparation.total) > 0 ? ` · ${Math.max(Number(offlinePreparation.completed) || 0, Number(offlinePreparation.current) || 0)}/${offlinePreparation.total}` : '';
          const base = offlinePreparation.message || `Preparing ${offlinePreparation.phase || 'your local library'} in the background`;
          message = progress && !/\b\d+\s*\/\s*\d+\b/.test(base) ? `${base}${progress}` : base;
        } else if (networkMode === 'offline' && Number(stats.activeChannelCaptures) > 0) message = `${stats.activeChannelCaptures} channel ${Number(stats.activeChannelCaptures) === 1 ? 'section is' : 'sections are'} paused until Online`;
        else if (networkMode === 'offline' && Number(stats.queuedDownloads) > 0) message = `${stats.queuedDownloads} download ${Number(stats.queuedDownloads) === 1 ? 'retry is' : 'retries are'} paused until Online`;
        else if (networkMode === 'offline' && Number(stats.downloadMetadata?.pending) > 0) message = `${stats.downloadMetadata.pending} downloaded video metadata ${Number(stats.downloadMetadata.pending) === 1 ? 'item is' : 'items are'} waiting for Online`;
        else if (networkMode === 'offline') message = autoDeleteEnabled ? 'Offline · local library ready · 24-hour cleanup active' : 'Offline · local library ready';
        else if (Number(stats.activeDownloads) > 0) message = `${stats.activeDownloads} media ${Number(stats.activeDownloads) === 1 ? 'download is' : 'downloads are'} active`;
        else if (Number(stats.activeChannelCaptures) > 0) message = `Collecting ${stats.activeChannelCaptures} channel ${Number(stats.activeChannelCaptures) === 1 ? 'section' : 'sections'}`;
        else if (stats.durationLookupActive) message = 'Preparing video lengths · one lookup in progress';
        else if (stats.downloadMetadata?.active) message = stats.downloadMetadata.message || 'Preparing local media metadata';
        else if (Number(stats.downloadMetadata?.pending) > 0) message = `Preparing local media metadata · ${stats.downloadMetadata.ready}/${stats.downloadMetadata.total}`;
        else if (Number(stats.queuedDownloads) > 0) message = `${stats.queuedDownloads} media ${Number(stats.queuedDownloads) === 1 ? 'download is' : 'downloads are'} queued for retry`;
        else if (Number(stats.pendingDurations) > 0) message = `Preparing video lengths · ${stats.pendingDurations} waiting`;
        else if (autoDeleteEnabled) message = 'Monitoring local media · 24-hour cleanup active';
        backgroundStatusCopy.textContent = message;
        backgroundStatusButton.title = `Open system status · ${message}`;
        backgroundStatusButton.setAttribute('aria-label', `Open YourTube system status. ${message}`);
        const busy = networkMode === 'preparing' || (networkMode === 'online' && ['queued', 'running'].includes(offlinePreparation.status)) || Number(stats.activeDownloads) > 0 || Number(stats.queuedDownloads) > 0 || (networkMode === 'online' && Number(stats.activeChannelCaptures) > 0) || stats.durationLookupActive || Number(stats.downloadMetadata?.pending) > 0 || (networkMode === 'online' && Number(stats.pendingDurations) > 0);
        backgroundStatusDot.classList.toggle('active', busy && networkMode !== 'preparing');
        backgroundStatusDot.classList.toggle('switching', networkMode === 'preparing');
      }
      backgroundStatusButton?.addEventListener('click', () => navigateApp('/?view=status'));
      function attachThumbnailFallback(image, video) {
        image.addEventListener('error', () => {
          if (image.dataset.placeholderTried) image.remove();
          else { image.dataset.placeholderTried = 'true'; image.src = '/image-placeholder.svg'; }
        });
      }
      async function refreshAutoDelete(background = false) {
        if (autoDeleteRefreshInFlight) return;
        autoDeleteRefreshInFlight = true;
        try {
          const response = await fetch(new URL(`/api/auto-delete?refresh=${Date.now()}`, window.location.origin), { cache: 'no-store' });
          if (background && backgroundTrafficPaused()) return;
          if (!response.ok) return;
          const state = await response.json();
          const previous = autoDeleteEnabled;
          autoDeleteEnabled = Boolean(state.enabled);
          autoDeleteUpdatedAt = state.updatedAt || '';
          autoDeleteToggle.setAttribute('aria-checked', String(autoDeleteEnabled));
          updateBackgroundStatus();
          if (previous !== autoDeleteEnabled) loadRecommendations();
        } catch {} finally { autoDeleteRefreshInFlight = false; }
      }
      async function refreshNetworkMode(background = false) {
        if (networkModeRefreshInFlight) return;
        networkModeRefreshInFlight = true;
        try {
          const response = await fetch(new URL(`/api/mode?refresh=${Date.now()}`, window.location.origin), { cache: 'no-store', signal: globalThis.AbortSignal?.timeout?.(3000) });
          if (background && backgroundTrafficPaused()) return;
          if (!response.ok) throw new Error('Local server unavailable');
          const state = await response.json();
          serverReachable = true;
          serverFailureCount = 0;
          window.yourtubeBackgroundTraffic?.markConnection(true);
          const previousMode = networkMode;
          networkMode = state.mode;
          if (previousMode !== networkMode) lastNetworkModeFeedback = '';
          syncShortsSourceToNetwork(previousMode);
          syncMiniActionButtons();
          offlinePreparation = state.preparation || offlinePreparation;
          updateBackgroundStatus();
          setNetworkModeFeedback(state.connectivityNotice || '', false, state.youtubeRateLimit || (state.youtubeRateLimitedUntil ? { until: state.youtubeRateLimitedUntil } : null));
          networkModeLabel.textContent = networkMode === 'preparing' ? `Preparing ${offlinePreparation.phase} ${offlinePreparation.completed}/${offlinePreparation.total}` : networkMode === 'offline' ? 'Offline' : 'Online';
          networkModeToggle.setAttribute('aria-checked', String(networkMode === 'online'));
          networkModeToggle.classList.toggle('is-transitioning', networkMode === 'preparing');
          networkModeToggle.classList.toggle('is-transitioning-to-offline', networkMode === 'preparing');
          networkModeToggle.classList.remove('is-transitioning-to-online');
          networkModeToggle.title = networkMode === 'preparing' ? 'Changing connection mode' : networkMode === 'online' ? 'Online mode · switch offline' : 'Offline mode · switch online';
          networkModeToggle.setAttribute('aria-label', networkModeToggle.title);
          networkModeToggle.disabled = networkMode === 'preparing';
          if (['online', 'offline'].includes(networkMode) && previousMode !== networkMode) window.postMessage({ type: 'yourtube:mode-change', mode: networkMode }, location.origin);
          if (networkMode === 'offline' && previousMode !== 'offline') {
            updateSearchMode();
            if (searchInput.value.trim().length >= 2) beginTypedSearch(searchInput.value.trim());
            loadRecommendations();
          }
          if (shortsMode && previousMode !== networkMode) void loadShortsFeed({ force: true, background, coordinated: background });
        } catch {
          if (background && backgroundTrafficPaused()) return;
          serverFailureCount += 1;
          const reachable = await window.yourtubeBackgroundTraffic?.checkConnection();
          if (typeof reachable === 'boolean') serverReachable = reachable;
        } finally { networkModeRefreshInFlight = false; }
      }
      window.addEventListener('yourtube-local-status', event => {
        if (!backgroundTrafficPaused() && event.detail?.kind === 'connection' && typeof event.detail.value?.reachable === 'boolean'
          && event.detail.value.reachable !== serverReachable) void refreshNetworkMode();
      });
      networkModeToggle.addEventListener('click', async () => {
        const mode = networkMode === 'online' ? 'offline' : 'online';
        networkModeToggle.disabled = true;
        networkModeToggle.classList.add('is-transitioning', mode === 'offline' ? 'is-transitioning-to-offline' : 'is-transitioning-to-online');
        try {
          const response = await fetch(new URL('/api/mode', window.location.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) });
          const state = await response.json();
          if (!response.ok && response.status !== 202) throw new Error(state.error || 'Could not change mode.');
          networkMode = state.mode;
          syncShortsSourceToNetwork(networkMode === 'online' ? 'offline' : 'online');
          if (shortsMode) void loadShortsFeed({ force: true });
          syncMiniActionButtons();
          offlinePreparation = state.preparation || offlinePreparation;
          window.postMessage({ type: 'yourtube:mode-change', mode }, location.origin);
          refreshNetworkMode();
        } catch (error) {
          setNetworkModeFeedback(error.message, true);
          networkModeToggle.classList.remove('is-transitioning', 'is-transitioning-to-offline', 'is-transitioning-to-online');
          networkModeToggle.disabled = false;
        }
      });
      autoDeleteToggle.addEventListener('click', async () => {
        autoDeleteToggle.disabled = true;
        try {
          const response = await fetch(new URL('/api/auto-delete', window.location.origin), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: !autoDeleteEnabled, expectedUpdatedAt: autoDeleteUpdatedAt }) });
          const state = await response.json();
          if (typeof state.enabled === 'boolean') {
            autoDeleteEnabled = state.enabled;
            autoDeleteUpdatedAt = state.updatedAt || autoDeleteUpdatedAt;
            autoDeleteToggle.setAttribute('aria-checked', String(autoDeleteEnabled));
          }
          if (!response.ok) throw new Error(state.error || 'Could not change auto-delete setting.');
          autoDeleteEnabled = Boolean(state.enabled);
          autoDeleteUpdatedAt = state.updatedAt || '';
          autoDeleteToggle.setAttribute('aria-checked', String(autoDeleteEnabled));
          loadRecommendations();
        } catch (error) {
          autoDeleteToggle.title = error.message;
        } finally { autoDeleteToggle.disabled = false; }
      });
      backgroundTrafficToggle?.addEventListener('click', () => {
        window.yourtubeBackgroundTraffic?.setPaused(!backgroundTrafficPaused());
      });
      function startPlayerPolling({ forceInitial = false, refreshNow = true } = {}) {
        const paused = backgroundTrafficPaused();
        if (paused && !forceInitial) return;
        if (refreshNow) {
          refreshNetworkMode();
          refreshAutoDelete();
          refreshSidebarStats();
        }
        const traffic = window.yourtubeBackgroundTraffic;
        if (!traffic?.schedule) return;
        traffic.schedule('player:auto-delete', () => refreshAutoDelete(true), {
          key: 'auto-delete', intervalMs: 15000, cooldownMs: 14000, enabled: !paused, resumeDelayMs: 1300
        });
        traffic.schedule('player:sidebar-stats', () => refreshSidebarStats(true), {
          key: 'sidebar-stats', intervalMs: 10000, cooldownMs: 9000, enabled: !paused, resumeDelayMs: 1600
        });
        if (!publishedInfoTimer) publishedInfoTimer = setInterval(() => {
          if (activeVideoInfo && (!shortsMode || ['x', 'yahoo'].includes(String(activeVideoInfo.sourceProvider || '').toLowerCase()))) setPublishedInfo(activeVideoInfo);
        }, 60_000);
      }
      function stopPlayerPolling() {
        window.yourtubeBackgroundTraffic?.cancel('player:network-mode');
        window.yourtubeBackgroundTraffic?.cancel('player:auto-delete');
        window.yourtubeBackgroundTraffic?.cancel('player:sidebar-stats');
        clearInterval(publishedInfoTimer);
        publishedInfoTimer = null;
      }
      startPlayerPolling({ forceInitial: true });
      // The shell owns the visible toggle. Its mode monitor also works while
      // background refresh is paused; cached player routes follow its changes.
      window.addEventListener('message', event => {
        if (event.source === window && event.origin === location.origin && event.data?.type === 'yourtube:mode-change'
          && !playerRouteRoot.hidden && playerRouteRoot.isConnected && event.data.mode !== networkMode) void refreshNetworkMode();
      });
      window.addEventListener('yourtube-route-change', () => {
        if (!playerRouteRoot.hidden && playerRouteRoot.isConnected) void refreshNetworkMode();
      });
      if (playerRouteRoot === document) {
        networkModeTimer = setInterval(() => { if (!document.hidden) void refreshNetworkMode(); }, 3000);
      }
      let searchSource = 'youtube';
      let searchRequestToken = 0;
      let searchPollTimer = null;
      let searchDebounceTimer = null;
      let searchCollectionTimer = null;
      let searchSessionComplete = false;
      let searchSessionAcknowledged = false;
      let searchSessionVideos = [];
      let searchOffset = 0;
      let searchTotal = 0;
      let searchHasMore = false;
      let searchResultsReady = false;
      let searchLoading = false;
      let searchStableCount = 0;
      let searchLastSignature = '';
      let cachedSearchVideos = [];
      let searchVisibleCount = 4;
      let searchDropdownLastScrollTop = 0;
      let activeSearchId = '';
      let searchSelectionRecorded = false;
      try { searchSource = localStorage.getItem('yourtube-search-source') === 'local' ? 'local' : 'youtube'; } catch {}

      function updateSearchMode() {
        const isLocal = searchSource === 'local';
        const youtubeSelected = !isLocal;
        searchToggle.disabled = false;
        searchToggle.setAttribute('aria-checked', String(youtubeSelected));
        searchToggle.setAttribute('aria-label', `Search ${isLocal ? 'local downloads' : 'all stubs'}`);
        searchToggle.querySelectorAll('.mode-label').forEach((label, index) => label.classList.toggle('active', index === (isLocal ? 0 : 1)));
        searchInput.placeholder = isLocal ? 'Search downloaded videos' : 'Search all stubs';
      }
      searchToggle.addEventListener('click', () => {
        searchSource = searchSource === 'youtube' ? 'local' : 'youtube';
        try { localStorage.setItem('yourtube-search-source', searchSource); } catch {}
        updateSearchMode();
        clearTimeout(searchDebounceTimer);
        const query = searchInput.value.trim();
        if (query.length >= 2) beginTypedSearch(query);
        searchInput.focus();
      });
      updateSearchMode();

      function showSearchDropdown(query) {
        searchDropdown.hidden = false;
        searchDropdownStatus.textContent = `${searchSource === 'local' ? 'Local' : 'All stubs'} · “${query}”`;
      }
      function searchCacheKey(query, source = searchSource) {
        return `${source}:${String(query || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase()}`;
      }
      function readSearchCache(query, source = searchSource) {
        try {
          let raw = '{}';
          try { raw = localStorage.getItem('yourtube-search-results-v2') || sessionStorage.getItem('yourtube-search-results-v2') || '{}'; } catch {}
          const entries = JSON.parse(raw) || {};
          const cached = entries[searchCacheKey(query, source)];
          return cached && Array.isArray(cached.videos) && Date.now() - Number(cached.savedAt || 0) <= 15000 ? cached : null;
        } catch { return null; }
      }
      function saveSearchCache() {
        if (!activeSearchQuery || !activeSearchId) return;
        try {
          let raw = '{}';
          try { raw = localStorage.getItem('yourtube-search-results-v2') || sessionStorage.getItem('yourtube-search-results-v2') || '{}'; } catch {}
          const entries = JSON.parse(raw) || {};
          const key = searchCacheKey(activeSearchQuery);
          const previous = entries[key] || {};
          const entry = {
            searchId: activeSearchId, videos: cachedSearchVideos.slice(0, 80),
            offset: Math.min(searchOffset, 80), total: searchTotal, hasMore: searchHasMore, complete: searchSessionComplete,
            localVideos: previous.localVideos || [], localTotal: Number(previous.localTotal) || 0
          };
          if (entries[key] && Object.keys(entry).every(field => JSON.stringify(entries[key][field]) === JSON.stringify(entry[field]))) return;
          entries[key] = { savedAt: Date.now(), ...entry };
          const recent = Object.entries(entries).sort((a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0)).slice(0, 12);
          const serialized = JSON.stringify(Object.fromEntries(recent));
          try { localStorage.setItem('yourtube-search-results-v2', serialized); } catch {}
          sessionStorage.setItem('yourtube-search-results-v2', serialized);
        } catch {}
      }
      function renderSearchResults(videos) {
        const previousScrollTop = searchDropdownResults.scrollTop;
        const seen = new Set();
        cachedSearchVideos = (Array.isArray(videos) ? videos : []).filter(video => video?.id && !seen.has(video.id) && seen.add(video.id));
        searchDropdownResults.replaceChildren();
        if (!cachedSearchVideos.length) {
          const empty = document.createElement('div');
          empty.className = 'search-dropdown-empty';
          empty.textContent = 'No matching videos.';
          searchDropdownResults.append(empty);
          return;
        }
        for (const video of cachedSearchVideos.slice(0, searchVisibleCount)) {
          const row = document.createElement('div');
          row.className = 'search-result';
          const href = `/${video.kind === 'short' ? 'shorts' : 'watch'}/${encodeURIComponent(video.id)}`;
          const media = document.createElement('div');
          media.className = 'recommendation-media search-result-media';
          const mediaLink = document.createElement('a');
          mediaLink.className = 'recommendation-media-link search-result-media-link';
          mediaLink.href = href;
          mediaLink.dataset.videoId = video.id;
          if (searchSource === 'youtube' && activeSearchId) mediaLink.dataset.searchId = activeSearchId;
          const thumb = document.createElement('div');
          thumb.className = 'search-result-thumb';
          const image = document.createElement('img');
          image.loading = 'lazy';
          image.alt = '';
          image.src = video.thumbnail || '/image-placeholder.svg';
          attachThumbnailFallback(image, video);
          thumb.append(image);
          if (video.duration) {
            const duration = document.createElement('span');
            duration.className = 'search-result-duration';
            duration.textContent = video.duration;
            thumb.append(duration);
          }
          mediaLink.append(thumb);
          media.append(mediaLink);
          createSidebarMiniActions(video, media, mediaLink, true);
          const detailsLink = document.createElement('a');
          detailsLink.className = 'search-result-copy search-result-text-link';
          detailsLink.href = href;
          if (searchSource === 'youtube' && activeSearchId) detailsLink.dataset.searchId = activeSearchId;
          const details = document.createElement('div');
          const titleText = document.createElement('div');
          titleText.className = 'search-result-title';
          titleText.textContent = video.title || 'Untitled video';
          const channelText = document.createElement('div');
          channelText.className = 'search-result-channel';
          channelText.textContent = video.channel || 'Channel unavailable';
          details.append(titleText, channelText);
          const provider = String(video.sourceProvider || 'youtube').toLowerCase();
          const source = document.createElement('div');
          source.className = 'search-result-meta';
          source.textContent = ({ youtube: 'YouTube', x: 'X', yahoo: 'Yahoo Finance', torrent: 'Torrent' })[provider] || provider;
          details.append(source);
          const published = publishedLabel(video);
          if (published) {
            const age = document.createElement('div');
            age.className = 'search-result-meta';
            age.textContent = published;
            details.append(age);
          }
          if (video.meta) {
            const meta = document.createElement('div');
            meta.className = 'search-result-meta';
            meta.textContent = video.meta;
            details.append(meta);
          }
          if (video.searchFallback) {
            const source = document.createElement('div');
            source.className = 'search-result-meta';
            source.textContent = 'More from your collected feed';
            details.append(source);
          }
          detailsLink.append(details);
          row.append(media, detailsLink);
          searchDropdownResults.append(row);
        }
        searchDropdownResults.scrollTop = previousScrollTop;
      }
      document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !searchDropdown.hidden) {
          searchDropdown.hidden = true;
          searchInput.blur();
        }
      });
      document.addEventListener('pointerdown', event => {
        if (!searchForm.contains(event.target)) searchDropdown.hidden = true;
      });
      function setSearchStatus(message, spinning = false) {
        searchDropdownStatus.replaceChildren();
        if (spinning) {
          const spinner = document.createElement('span');
          spinner.className = 'small-spinner';
          spinner.setAttribute('aria-hidden', 'true');
          searchDropdownStatus.append(spinner);
        }
        const label = document.createElement('span');
        label.textContent = message;
        searchDropdownStatus.append(label);
      }
      async function requestSearchBatch(offset, token) {
        const params = new URLSearchParams({ q: activeSearchQuery, source: searchSource, offset: String(offset), limit: '4', refresh: String(Date.now()) });
        const response = await fetch(`/api/search?${params}`, { cache: 'no-store' });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Search is temporarily unavailable.');
        if (token !== searchRequestToken) return null;
        return result;
      }
      async function pollFirstSearchBatch(token) {
        if (token !== searchRequestToken || searchResultsReady) return;
        try {
          const result = await requestSearchBatch(0, token);
          if (!result || token !== searchRequestToken) return;
          const batch = Array.isArray(result.videos) ? result.videos : [];
          searchTotal = Number(result.total) || 0;
          if (searchSource === 'local') {
            renderSearchResults(batch);
            searchOffset = batch.length;
            searchHasMore = Boolean(result.hasMore);
            searchResultsReady = true;
            searchLoading = false;
            searchSessionComplete = true;
            saveSearchCache();
            setSearchStatus(`${searchTotal} downloaded ${searchTotal === 1 ? 'video' : 'videos'}`);
            return;
          }
          renderSearchResults(batch);
          searchOffset = batch.length;
          searchHasMore = Boolean(result.hasMore) || batch.length > searchVisibleCount || !searchSessionComplete;
          searchResultsReady = true;
          searchLoading = false;
          saveSearchCache();
          setSearchStatus(`${searchTotal} saved stubs match${networkMode === 'online' ? ' · YouTube discovery may add more' : ''}`);
        } catch (error) {
          if (token !== searchRequestToken) return;
          searchLoading = false;
          searchResultsReady = true;
          searchHasMore = false;
          setSearchStatus(`${error.message} Scroll down to retry.`, false);
        }
      }
      function beginTypedSearch(query) {
        clearTimeout(searchDebounceTimer);
        clearTimeout(searchPollTimer);
        clearTimeout(searchCollectionTimer);
        searchRequestToken += 1;
        const token = searchRequestToken;
        activeSearchQuery = query;
        const cached = readSearchCache(query);
        activeSearchId = cached?.searchId || crypto.randomUUID();
        searchSelectionRecorded = false;
        searchSessionComplete = cached ? Boolean(cached.complete) || networkMode !== 'online' : searchSource !== 'youtube' || networkMode !== 'online';
        searchSessionAcknowledged = Boolean(cached?.complete);
        searchSessionVideos = cached?.videos?.slice() || [];
        searchVisibleCount = 4;
        searchDropdownLastScrollTop = 0;
        searchOffset = Number(cached?.offset) || 0;
        searchTotal = Number(cached?.total) || 0;
        searchHasMore = Boolean(cached?.hasMore) || searchSessionVideos.length > searchVisibleCount || Boolean(cached && !cached.complete);
        searchResultsReady = Boolean(cached?.complete) || searchSessionVideos.length >= 4;
        searchLoading = !cached || !cached.complete;
        searchStableCount = 0;
        searchLastSignature = '';
        renderSearchResults(searchSessionVideos);
        searchDropdownResults.scrollTop = 0;
        showSearchDropdown(query);
        if (cached?.complete) {
          searchLoading = false;
          setSearchStatus(`${searchTotal || cachedSearchVideos.length} cached ${searchSource === 'local' ? 'local results' : 'library results'} · scroll for more`);
        } else if (cached) {
          setSearchStatus('Resuming saved results…', true);
          searchPollTimer = setTimeout(() => pollTypedSearchSession(token), 0);
        } else {
          setSearchStatus(searchSource === 'youtube' ? 'Searching saved stubs from all sources…' : 'Searching downloaded videos…', true);
          searchDebounceTimer = setTimeout(() => pollFirstSearchBatch(token), 250);
          if (searchSource === 'youtube' && networkMode === 'online') searchCollectionTimer = setTimeout(() => startTypedSearchCollection(token), 1000);
        }
      }
      async function startTypedSearchCollection(token, { background = false, coordinated = false } = {}) {
        if (backgroundTrafficPaused() || networkMode !== 'online' || token !== searchRequestToken || searchSource !== 'youtube') return;
        if (!coordinated && window.yourtubeBackgroundTraffic?.run) {
          const searchId = activeSearchId;
          const result = await window.yourtubeBackgroundTraffic.run(`search-collection:${searchId}`, () =>
            startTypedSearchCollection(token, { coordinated: true }), {
            background, cooldownMs: 60_000
          });
          if (result.status === 'skipped' && background && !backgroundTrafficPaused() && token === searchRequestToken
            && ['poll-lane-busy', 'another-tab'].includes(result.reason)) {
            clearTimeout(searchCollectionTimer);
            searchCollectionTimer = setTimeout(() => startTypedSearchCollection(token, { background: true }), 1200);
          }
          return;
        }
        try {
          const response = await fetch('/api/search-sessions', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ searchId: activeSearchId, query: activeSearchQuery })
          });
          if (!response.ok) throw new Error('Could not start background YouTube search.');
          if (token !== searchRequestToken) return;
          window.postMessage({ type: 'yourtube:collect-search', searchId: activeSearchId, query: activeSearchQuery }, location.origin);
          clearTimeout(searchPollTimer);
          searchPollTimer = setTimeout(() => pollTypedSearchSession(token), 900);
        } catch (error) {
          if (token === searchRequestToken) {
            searchSessionComplete = true;
            searchResultsReady = true;
            searchLoading = false;
            searchHasMore = searchVisibleCount < cachedSearchVideos.length || searchOffset < searchTotal;
            saveSearchCache();
            setSearchStatus(`${error.message} Showing saved local matches.`);
          }
        }
      }
      async function pollTypedSearchSession(token) {
        if (backgroundTrafficPaused() || token !== searchRequestToken || !activeSearchId) return;
        try {
          const searchId = activeSearchId;
          let pollResult;
          const traffic = window.yourtubeBackgroundTraffic;
          if (traffic?.run) {
            pollResult = await traffic.run(`search-session:${searchId}`, async () => {
              const response = await fetch(`/api/search-sessions/${encodeURIComponent(searchId)}?refresh=${Date.now()}`, { cache: 'no-store' });
              if (!response.ok && response.status === 404) return { missing: true };
              if (!response.ok) throw new Error('Search capture status is unavailable.');
              return { session: await response.json() };
            }, { background: true, cooldownMs: 900 });
            if (pollResult.status === 'skipped') {
              if (!['paused', 'hidden'].includes(pollResult.reason) && token === searchRequestToken && !searchSessionComplete) {
                clearTimeout(searchPollTimer);
                searchPollTimer = setTimeout(() => pollTypedSearchSession(token), Math.max(900, Number(pollResult.retryAfterMs) || 1000));
              }
              return;
            }
            if (pollResult.status === 'failed') throw pollResult.error;
            pollResult = pollResult.value;
          } else {
            const response = await fetch(`/api/search-sessions/${encodeURIComponent(searchId)}?refresh=${Date.now()}`, { cache: 'no-store' });
            if (!response.ok && response.status === 404) pollResult = { missing: true };
            else {
              if (!response.ok) throw new Error('Search capture status is unavailable.');
              pollResult = { session: await response.json() };
            }
          }
          if (token !== searchRequestToken) return;
          if (pollResult?.missing) {
            searchSessionComplete = true;
            searchResultsReady = true;
            searchLoading = false;
            searchHasMore = searchVisibleCount < cachedSearchVideos.length || searchOffset < searchTotal;
            saveSearchCache();
            setSearchStatus(cachedSearchVideos.length ? `${searchTotal || cachedSearchVideos.length} cached library results · scroll for more` : 'No matching saved stubs.');
            return;
          }
          const session = pollResult.session;
          if (token !== searchRequestToken) return;
          searchSessionComplete = ['ready', 'displayed', 'stale'].includes(session?.status);
          if (searchSessionComplete && searchOffset <= 4) {
            const page = await requestSearchBatch(0, token);
            if (!page || token !== searchRequestToken) return;
            const videos = Array.isArray(page.videos) ? page.videos : [];
            renderSearchResults(videos);
            searchOffset = videos.length;
            searchTotal = Number(page.total) || 0;
          }
          const totalVisible = cachedSearchVideos.length;
          searchHasMore = searchVisibleCount < cachedSearchVideos.length || searchOffset < searchTotal || !searchSessionComplete;
          if (totalVisible >= 4 || searchSessionComplete) {
            searchResultsReady = true;
            searchLoading = false;
            setSearchStatus(totalVisible ? `${searchTotal} saved library results · scroll for more` : 'No matching saved stubs.');
          }
          saveSearchCache();
          if (!backgroundTrafficPaused() && searchSessionComplete && !searchSessionAcknowledged) {
            searchSessionAcknowledged = true;
            fetch(`/api/search-sessions/${encodeURIComponent(activeSearchId)}`, { method: 'POST' }).catch(() => {});
          }
          if (!backgroundTrafficPaused() && !searchSessionComplete) {
            clearTimeout(searchPollTimer);
            searchPollTimer = setTimeout(() => pollTypedSearchSession(token), 1200);
          }
        } catch {
          if (!backgroundTrafficPaused() && token === searchRequestToken) {
            clearTimeout(searchPollTimer);
            searchPollTimer = setTimeout(() => pollTypedSearchSession(token), 1800);
          }
        }
      }
      async function loadMoreSearchResults() {
        if (!searchResultsReady || !searchHasMore || searchLoading) return;
        const token = searchRequestToken;
        searchLoading = true;
        try {
          if (searchVisibleCount < cachedSearchVideos.length) {
            searchVisibleCount += 4;
            renderSearchResults(cachedSearchVideos);
            searchLoading = false;
            searchHasMore = searchVisibleCount < cachedSearchVideos.length || searchOffset < searchTotal || !searchSessionComplete;
            saveSearchCache();
            setSearchStatus(`Showing ${Math.min(searchVisibleCount, cachedSearchVideos.length)} of ${Math.max(searchTotal, cachedSearchVideos.length)} results · scroll for 4 more`);
            return;
          }
          const result = await requestSearchBatch(searchOffset, token);
          if (!result || token !== searchRequestToken) return;
          const existingIds = new Set(cachedSearchVideos.map(video => video.id));
          const batch = (Array.isArray(result.videos) ? result.videos : []).filter(video => video?.id && !existingIds.has(video.id) && existingIds.add(video.id));
          searchVisibleCount += 4;
          renderSearchResults([...cachedSearchVideos, ...batch]);
          searchOffset += Array.isArray(result.videos) ? result.videos.length : 0;
          searchTotal = Number(result.total) || searchTotal;
          searchHasMore = Boolean(result.hasMore) || searchVisibleCount < cachedSearchVideos.length || !searchSessionComplete;
          searchLoading = false;
          saveSearchCache();
          setSearchStatus(batch.length ? `Showing ${Math.min(searchVisibleCount, cachedSearchVideos.length)} of ${Math.max(searchTotal, cachedSearchVideos.length)} results · scroll for 4 more` : searchSessionComplete ? 'No more matching results.' : 'Waiting for the next YouTube results…', !batch.length && !searchSessionComplete);
        } catch (error) {
          if (token === searchRequestToken) {
            searchLoading = false;
            setSearchStatus(`${error.message} Scroll to retry.`, false);
          }
        }
      }
      searchDropdownResults.addEventListener('scroll', () => {
        const movedDown = searchDropdownResults.scrollTop > searchDropdownLastScrollTop;
        searchDropdownLastScrollTop = searchDropdownResults.scrollTop;
        if (movedDown && searchDropdownResults.scrollTop + searchDropdownResults.clientHeight >= searchDropdownResults.scrollHeight - 60) loadMoreSearchResults();
      }, { passive: true });
      searchDropdownResults.addEventListener('wheel', event => {
        if (event.deltaY <= 0 || searchLoading || !searchHasMore) return;
        const atBottom = searchDropdownResults.scrollHeight <= searchDropdownResults.clientHeight ||
          searchDropdownResults.scrollTop + searchDropdownResults.clientHeight >= searchDropdownResults.scrollHeight - 60;
        if (atBottom) {
          event.preventDefault();
          loadMoreSearchResults();
        }
      }, { passive: false });
      searchDropdownResults.addEventListener('click', async event => {
        const link = event.target.closest('a.search-result-media-link, a.search-result-text-link');
        if (!link || searchSource !== 'youtube' || searchSelectionRecorded || !activeSearchId) return;
        event.preventDefault();
        searchSelectionRecorded = true;
        const selectedVideoId = decodeURIComponent(link.pathname.split('/').pop() || '');
        const targetUrl = new URL(link.href, location.origin);
        targetUrl.searchParams.set('yourtubeSearchId', activeSearchId);
        try {
          await fetch('/api/search-history', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ searchId: activeSearchId, query: activeSearchQuery, source: 'youtube', selectedVideoId }),
            keepalive: true
          });
        } catch {}
        window.yourtubeNavigate?.(targetUrl.href) || location.assign(targetUrl.href);
      });
      searchInput.addEventListener('input', () => {
        const query = searchInput.value.trim().slice(0, 200);
        if (query.length < 2) {
          searchRequestToken += 1;
          clearTimeout(searchDebounceTimer);
          clearTimeout(searchPollTimer);
          searchDropdown.hidden = true;
          searchLoading = false;
          searchResultsReady = false;
          renderSearchResults([]);
          return;
        }
        beginTypedSearch(query);
      });
      searchForm.addEventListener('submit', event => event.preventDefault());
      let watchSubscriptions = [];
      let subscriptionsExpanded = false;
      const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
      let startedAt = 0;
      let autoplayEnabled = true;
      let playlistContext = null;
      let playlistCurrentItemId = '';
      let playlistShuffleEnabled = false;
      let downloadedLocalOnly = false;
      const downloadedLocalOnlyStorageKey = 'yourtube-downloaded-unwatched-local-only';
      try { downloadedLocalOnly = localStorage.getItem(downloadedLocalOnlyStorageKey) === 'true'; } catch {}
      let acquisitionStopPending = false;
      let acquisitionStopMessage = '';
      let recommendationsLoadCount = 0;
      let advanceEndedPlayback = null;
      try { autoplayEnabled = localStorage.getItem('yourtube-autoplay') !== 'false'; } catch {}
      try { playlistShuffleEnabled = localStorage.getItem('yourtube-playlist-shuffle') === 'true'; } catch {}

      const upNextStorageKey = 'yourtube-up-next-sections';
      const upNextSectionDefaults = { downloaded: true, deleting: true, searched: true, homepage: true };
      let upNextSectionsEnabled = { ...upNextSectionDefaults };
      let homepageVisibleCount = 6;
      let homepageRecommendationOrder = [];
      let homepageAutoMoreTimer = null;
      try {
        const storedSections = JSON.parse(localStorage.getItem(upNextStorageKey) || '{}');
        for (const key of Object.keys(upNextSectionDefaults)) {
          if (typeof storedSections[key] === 'boolean') upNextSectionsEnabled[key] = storedSections[key];
        }
      } catch {}

      function setUpNextSectionEnabled(key, enabled) {
        if (!(key in upNextSectionDefaults)) return;
        upNextSectionsEnabled[key] = Boolean(enabled);
        try { localStorage.setItem(upNextStorageKey, JSON.stringify(upNextSectionsEnabled)); } catch {}
        loadRecommendations();
      }

      function updateAutoplayToggle() {
        autoplayToggle.setAttribute('aria-pressed', String(autoplayEnabled));
        autoplayToggle.setAttribute('aria-label', `Autoplay ${autoplayEnabled ? 'on' : 'off'}`);
      }
      autoplayToggle.addEventListener('click', () => {
        autoplayEnabled = !autoplayEnabled;
        try { localStorage.setItem('yourtube-autoplay', String(autoplayEnabled)); } catch {}
        updateAutoplayToggle();
        if (autoplayEnabled) advanceEndedPlayback?.();
      });
      updateAutoplayToggle();

      function updatePlaylistShuffleToggle() {
        playlistShuffleToggle.setAttribute('aria-pressed', String(playlistShuffleEnabled));
        playlistShuffleToggle.setAttribute('aria-label', `Shuffle ${playlistShuffleEnabled ? 'on' : 'off'}`);
      }
      playlistShuffleToggle.addEventListener('click', () => {
        playlistShuffleEnabled = !playlistShuffleEnabled;
        try { localStorage.setItem('yourtube-playlist-shuffle', String(playlistShuffleEnabled)); } catch {}
        updatePlaylistShuffleToggle();
        if (playlistContext) renderPlaylistPanel(playlistContext);
      });
      updatePlaylistShuffleToggle();

      function renderSubscriptions() {
        subscriptionList.replaceChildren();
        const shown = subscriptionsExpanded ? watchSubscriptions : watchSubscriptions.slice(0, 7);
        for (const subscription of shown) {
          const link = document.createElement('a');
          link.className = 'watch-nav-link watch-subscription';
          link.href = localChannelUrl(subscription.key);
          link.title = subscription.name;
          const avatar = document.createElement('span');
          avatar.className = 'watch-sub-avatar';
          if (subscription.avatar) {
            const image = document.createElement('img');
            image.src = subscription.avatar;
            image.alt = '';
            image.loading = 'lazy';
            avatar.append(image);
          } else avatar.textContent = String(subscription.name || '•').trim().slice(0, 1).toUpperCase();
          const name = document.createElement('span');
          name.className = 'watch-nav-label watch-sub-name';
          name.textContent = subscription.name;
          link.append(avatar, name);
          subscriptionList.append(link);
        }
        subscriptionMore.hidden = watchSubscriptions.length <= 7;
        subscriptionMore.innerHTML = `<svg class="ui-icon" aria-hidden="true"><use href="#yt-icon-chevron-${subscriptionsExpanded ? 'up' : 'down'}"></use></svg><span>${subscriptionsExpanded ? 'Show less' : 'Show more'}</span>`;
      }
      subscriptionMore.addEventListener('click', () => { subscriptionsExpanded = !subscriptionsExpanded; renderSubscriptions(); });
      fetch('/api/subscriptions').then(response => response.ok ? response.json() : []).then(rows => { watchSubscriptions = rows; renderSubscriptions(); }).catch(() => {});

      function formatStatCount(value) { return new Intl.NumberFormat().format(Number(value) || 0); }
      function formatPlaybackTotal(value) {
        const totalSeconds = Math.floor(Math.max(0, Number(value) || 0) / 1000);
        if (totalSeconds < 60) return totalSeconds ? `${totalSeconds}s` : '0s';
        const totalMinutes = Math.floor(totalSeconds / 60);
        const days = Math.floor(totalMinutes / 1440);
        const hours = Math.floor(totalMinutes % 1440 / 60);
        const minutes = totalMinutes % 60;
        if (days) return `${days}d ${hours}h`;
        if (hours) return `${hours}h ${minutes}m`;
        return `${totalMinutes}m`;
      }
      function formatAdAvoidedTime(value) {
        const format = seconds => {
          const whole = Math.max(0, Math.floor(Number(seconds) || 0));
          if (whole < 60) return `${whole}s`;
          const minutes = Math.floor(whole / 60);
          const remainder = whole % 60;
          return remainder ? `${minutes}m${remainder}s` : `${minutes}m`;
        };
        const low = Math.max(0, Number(value?.secondsLow) || 0);
        const high = Math.max(low, Number(value?.secondsHigh) || 0);
        return low === high ? format(low) : `${format(low)}–${format(high)}`;
      }
      function formatAdAvoidedEndpoint(seconds) {
        return formatAdAvoidedTime({ secondsLow: seconds, secondsHigh: seconds });
      }
      function adAvoidanceTooltip(value) {
        return `This is an estimate, not a measured YouTube ad count. It assumes about 3 breaks (2–3 minutes of ads) per 10 minutes of playback. Actual ad load varies by video, viewer, device, and region. Mini-player and simultaneous browser playback are included.`;
      }
      function formatStatBytes(value) {
        const bytes = Math.max(0, Number(value) || 0);
        if (bytes < 1024) return `${bytes} B`;
        const units = ['KB', 'MB', 'GB', 'TB'];
        let size = bytes / 1024;
        let unit = units[0];
        for (let index = 1; size >= 1024 && index < units.length; index++) { size /= 1024; unit = units[index]; }
        return `${size.toFixed(size >= 100 ? 0 : 1)} ${unit}`;
      }
      async function refreshSidebarStats(background = false) {
        if (sidebarStatsRefreshInFlight) return;
        sidebarStatsRefreshInFlight = true;
        try {
          const response = await fetch(`/api/stats?refresh=${Date.now()}`, { cache: 'no-store' });
          if (background && backgroundTrafficPaused()) return;
          if (!response.ok) return;
          const stats = await response.json();
          currentSidebarStats = stats;
          updateBackgroundStatus(stats);
          sidebarStats.localFiles.textContent = formatStatCount(stats.localFiles);
          sidebarStats.mediaBytes.textContent = formatStatBytes(stats.mediaBytes);
          sidebarStats.historicalViews.textContent = formatStatCount(stats.historicalViews);
          sidebarStats.totalPlayback.textContent = formatPlaybackTotal(stats.totalPlaybackMs);
          sidebarStats.adBreaksAvoided.textContent = formatStatCount(stats.adAvoidanceEstimate?.breaks);
          const adInfo = watchApp.querySelector('.watch-stats-info');
          adInfo?.setAttribute('data-estimate-lower', formatAdAvoidedEndpoint(stats.adAvoidanceEstimate?.secondsLow));
          adInfo?.setAttribute('data-estimate-higher', formatAdAvoidedEndpoint(stats.adAvoidanceEstimate?.secondsHigh));
          adInfo?.setAttribute('data-info-tooltip', adAvoidanceTooltip(stats.adAvoidanceEstimate));
          sidebarStats.totalContent.textContent = formatPlaybackTotal(stats.totalContentMs);
          sidebarStats.extensionVideos.textContent = formatStatCount(stats.extensionVideos);
          const baseline = stats.durationBaseline;
          sidebarStats.durationBaseline.textContent = baseline ? `${baseline.firstWithDuration}/${baseline.sampled} · ${baseline.firstRatePercent}%` : '—';
          sidebarStats.durationBaselineRow.title = baseline
            ? `Extension ${baseline.version}: duration present on first capture for ${baseline.firstWithDuration} of ${baseline.sampled} unique stubs (${baseline.firstRatePercent}%). Latest capture coverage: ${baseline.latestWithDuration}/${baseline.sampled} (${baseline.latestRatePercent}%). ${baseline.filledLater} stubs gained duration in a later capture.`
            : 'Waiting for extension 0.4.0 captures. Existing video rows are excluded from this baseline.';
          const activeDownloads = Math.max(0, Number(stats.activeDownloads) || 0);
          const pausedDownloads = Math.max(0, Number(stats.pausedDownloads) || 0);
          brandDownloadCount.textContent = formatStatCount(activeDownloads || pausedDownloads);
          brandCycle.classList.toggle('is-downloading', activeDownloads > 0);
          brandLink.href = activeDownloads || pausedDownloads ? '/downloads' : '/';
          brandLink.setAttribute('aria-label', activeDownloads ? `View ${activeDownloads} media downloads in progress` : pausedDownloads ? `View ${pausedDownloads} paused downloads` : 'YourTube home');
        } catch {} finally { sidebarStatsRefreshInFlight = false; }
      }
      function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
      }

      function retryCountdown(retryAt) {
        const seconds = retryAt ? Math.max(0, Math.ceil((Date.parse(retryAt) - Date.now()) / 1000)) : 0;
        if (!seconds) return 'now';
        if (seconds < 60) return `in ${seconds}s`;
        return `in ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
      }

      function activeYoutubeCooldown(rows = []) {
        const until = rows.reduce((latest, item) => {
          const candidate = Date.parse(item.youtubeCooldownUntil || '');
          return Number.isFinite(candidate) ? Math.max(latest, candidate) : latest;
        }, 0);
        return until > Date.now() ? new Date(until).toISOString() : '';
      }

      function acquisitionLibraryFacts(info, locationLabel = '') {
        const context = info?.libraryContext;
        const savedAt = context?.firstDownloadedAt;
        const date = savedAt ? new Date(savedAt) : null;
        const validDate = date && Number.isFinite(date.getTime());
        const views = context?.viewCount ?? info?.viewCount;
        const facts = [
          locationLabel,
          validDate ? `First saved ${date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}` : '',
          views !== undefined && views !== null ? `Viewed ${Math.max(0, Number(views) || 0)} ${Number(views) === 1 ? 'time' : 'times'}` : ''
        ].filter(Boolean);
        const seconds = durationInSeconds(info?.duration);
        if (seconds) facts.push(`Length ${formatTime(seconds)}`);
        return facts.map(fact => `<span class="acquisition-fact">${escapeHtml(fact)}</span>`).join('');
      }

      // Download status and video metadata are separate responses. Refresh only
      // the display fields while the acquisition card is visible.
      async function refreshAcquisitionTitle(id, startToken) {
        try {
          const response = await fetch(`/api/videos/${encodeURIComponent(id)}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
          if (!response.ok) return;
          const fresh = await response.json();
          if (startToken !== playerStartToken || videoId !== id || activeVideoInfo?.id !== id) return;
          const title = String(fresh.title || '').trim();
          if (!title || title.toLowerCase() === id.toLowerCase()) return;
          activeVideoInfo = { ...activeVideoInfo, title,
            ...(fresh.channel ? { channel: fresh.channel } : {}),
            ...(fresh.thumbnail ? { thumbnail: fresh.thumbnail } : {}),
            ...(fresh.avatar ? { avatar: fresh.avatar } : {}),
            ...(fresh.duration ? { duration: durationInSeconds(fresh.duration) } : {}) };
          setPublishedInfo(activeVideoInfo);
          const heading = stage.querySelector('.acquisition-title');
          if (heading) heading.textContent = title;
          const author = stage.querySelector('.acquisition-author > span:last-child, .acquisition-reconnect-card .acquisition-author > span');
          if (author && fresh.channel) author.textContent = fresh.channel;
        } catch { /* The next progress poll can retry. */ }
      }

      function showProgress(result = {}) {
        preserveOutgoingShort();
        clearPlayerGlobalListeners();
        stage.removeAttribute('aria-busy');
        const percent = result.playableDuringIntegrity ? 100 : Math.max(0, Math.min(99, Number(result.progress) || 0));
        const known = percent > 0;
        const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        const timeText = elapsed < 60 ? `${elapsed}s elapsed` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s elapsed`;
        const retrying = !['downloading', 'importing'].includes(result.status) && ['pending', 'running'].includes(result.retryStatus);
        const attempts = Math.max(0, Number(result.retryAttempts) || 0);
        const feedback = retrying
          ? [result.retryError || result.message, attempts ? `${attempts} ${attempts === 1 ? 'attempt' : 'attempts'} failed; next retry ${retryCountdown(result.retryAt)}.` : 'Waiting for an available download slot.']
              .filter(Boolean).join(' ')
          : '';
        latestProgressResult = result;
        stage.classList.remove('playing');
        stage.classList.add('is-acquiring');
        const info = activeVideoInfo?.id === videoId ? activeVideoInfo : null;
        const videoTitle = info?.title || videoId || 'Your video';
        const author = info?.channel || 'Channel details syncing';
        const avatarInitial = String(author || '•').trim().slice(0, 1).toUpperCase() || '•';
        const durationSeconds = durationInSeconds(info?.duration);
        const queueHasVideo = readPlaybackQueue().some(item => item.id === videoId);
        const isQueued = progressQueueActionStatus === 'queued' || queueHasVideo;
        const queueBusy = progressQueueActionStatus === 'adding';
        const queueFailed = progressQueueActionStatus === 'error' && !isQueued;
        const queueLabel = queueBusy ? 'Adding…' : isQueued ? 'In Up next' : queueFailed ? 'Try again' : 'Add to Up next';
        const queueIcon = queueBusy ? '…' : isQueued ? '✓' : queueFailed ? '↻' : '+';
        const statusLabel = retrying ? 'Retry scheduled' : result.playableDuringIntegrity ? 'Playing · integrity check' : result.integrityChecking && percent >= 99 ? 'Verifying local copy' : result.status === 'downloading' || known ? 'Downloading locally' : ['queued', 'pending'].includes(result.status) ? 'In download queue' : 'Preparing local copy';
        const statusClass = retrying ? 'is-retrying' : result.status === 'downloading' || known ? 'is-active' : '';
        const phaseText = String(result.stage || (known ? 'Saving the video to your library…' : 'Preparing the local copy…'));
        const integrityActive = Boolean(result.integrityChecking || result.integrityQueued);
        const integrityKnown = result.integrityProgress !== null && result.integrityProgress !== undefined && Number.isFinite(Number(result.integrityProgress));
        const integrityPercent = integrityKnown ? Math.max(0, Math.min(100, Number(result.integrityProgress))) : 0;
        const integrityPhase = String(result.integrityPhase || (result.integrityQueued ? 'Waiting for an integrity check slot…' : 'Checking local media integrity…'));
        const queueMessage = progressQueueActionMessage || (isQueued && progressQueueActionStatus !== 'queued' ? 'This clip is already in Up next.' : '');
        stage.innerHTML = `
          <section class="acquisition-card" aria-label="Local video download progress">
            <div class="acquisition-art${info?.thumbnail ? '' : ''}">
              ${info?.thumbnail ? `<img class="acquisition-art-image" src="${escapeHtml(info.thumbnail)}" alt="" referrerpolicy="no-referrer">` : ''}
              <div class="acquisition-art-placeholder" aria-hidden="true">▶</div>
              <span class="acquisition-art-kicker">LOCAL ACQUISITION</span>
              <button class="acquisition-queue-button${isQueued ? ' is-queued' : ''}${queueFailed ? ' is-error' : ''}" type="button" data-acquisition-queue ${isQueued || queueBusy ? 'disabled' : ''} aria-label="${escapeHtml(queueLabel)}" title="${escapeHtml(queueLabel)}">
                <span class="acquisition-queue-icon" aria-hidden="true">${queueIcon}</span><span>${escapeHtml(queueLabel)}</span>
              </button>
              ${durationSeconds ? `<span class="acquisition-duration">${formatTime(durationSeconds)}</span>` : ''}
            </div>
            <div class="acquisition-copy">
              <div class="acquisition-eyebrow">YOURTUBE <span class="acquisition-status ${statusClass}">${escapeHtml(statusLabel)}</span></div>
              <h2 class="acquisition-title">${escapeHtml(videoTitle)}</h2>
              <div class="acquisition-author">
                <span class="acquisition-author-avatar"><span>${escapeHtml(avatarInitial)}</span>${info?.avatar ? `<img src="${escapeHtml(info.avatar)}" alt="" referrerpolicy="no-referrer">` : ''}</span>
                <span>${escapeHtml(author)}</span>
              </div>
              <div class="acquisition-facts">${acquisitionLibraryFacts(info, result.playableDuringIntegrity ? 'Local copy ready' : result.integrityChecking ? 'Checking local copy' : 'Local copy in progress')}</div>
              <div class="acquisition-progress">
                <div class="acquisition-progress-top"><span class="acquisition-progress-stage" title="${escapeHtml(phaseText)}">${escapeHtml(phaseText)}</span><strong class="acquisition-percent">${known ? `${Math.floor(percent)}%` : '···'}</strong></div>
                <div class="acquisition-meter progress-track ${known ? '' : 'indeterminate'}" role="progressbar" aria-label="Download progress" ${known ? `aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.floor(percent)}"` : 'aria-valuetext="Preparing download"'}><div class="progress-fill" style="width:${known ? percent : 0}%"></div></div>
                <div class="acquisition-progress-meta"><span>${result.playableDuringIntegrity ? 'Download complete' : known ? 'Video transfer' : 'Transfer starts when a download slot is available'}</span><span>${timeText}</span></div>
                ${integrityActive ? `<div class="acquisition-integrity"><div class="acquisition-progress-top"><span class="acquisition-progress-stage" title="${escapeHtml(integrityPhase)}">${escapeHtml(integrityPhase)}</span><strong class="acquisition-integrity-percent">${integrityKnown ? `${Math.floor(integrityPercent)}%` : 'Checking…'}</strong></div><div class="acquisition-meter acquisition-integrity-meter progress-track ${integrityKnown ? '' : 'indeterminate'}" role="progressbar" aria-label="Media integrity check" ${integrityKnown ? `aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.floor(integrityPercent)}"` : 'aria-valuetext="Checking local media integrity"'}><div class="progress-fill" style="width:${integrityKnown ? integrityPercent : 0}%"></div></div></div>` : ''}
              </div>
              <p class="acquisition-note">${result.playableDuringIntegrity ? 'Playback starts now. YourTube is checking the completed file before adding it to your saved library.' : 'Playback will start here automatically when the local copy is ready.'}</p>
              ${feedback ? `<p class="acquisition-feedback">${escapeHtml(feedback)}</p>` : ''}
              <div class="acquisition-stop-row"><button class="acquisition-stop-button" type="button" data-acquisition-stop ${acquisitionStopPending ? 'disabled' : ''}>${acquisitionStopPending ? 'Stopping…' : 'Stop & skip'}</button><span class="acquisition-stop-hint">Stops the video transfer, saves the captured portion with matching audio in the background, and advances to the next item.</span></div>
              ${acquisitionStopMessage ? `<p class="acquisition-feedback is-error" role="status">${escapeHtml(acquisitionStopMessage)}</p>` : ''}
              <div class="acquisition-queue-message${queueFailed ? ' is-error' : ''}" aria-live="polite">${escapeHtml(queueMessage)}</div>
            </div>
          </section>`;
        const artwork = stage.querySelector('.acquisition-art');
        const artworkImage = stage.querySelector('.acquisition-art-image');
        if (artworkImage) {
          const markArtwork = () => artwork.classList.add('has-image');
          artworkImage.addEventListener('load', markArtwork, { once: true });
          artworkImage.addEventListener('error', () => artworkImage.remove(), { once: true });
          if (artworkImage.complete && artworkImage.naturalWidth) markArtwork();
        }
        const avatarImage = stage.querySelector('.acquisition-author-avatar img');
        avatarImage?.addEventListener('error', () => avatarImage.remove(), { once: true });
        stage.querySelector('[data-acquisition-queue]')?.addEventListener('click', () => { void addProgressVideoToQueue(); });
        stage.querySelector('[data-acquisition-stop]')?.addEventListener('click', () => { void stopAcquisitionAndAdvance(); });
      }

      function showDriveReconnectPrompt(remainingSeconds) {
        preserveOutgoingShort();
        clearPlayerGlobalListeners();
        stage.removeAttribute('aria-busy');
        stage.classList.remove('playing');
        stage.classList.add('is-acquiring');
        const info = activeVideoInfo?.id === videoId ? activeVideoInfo : null;
        const title = info?.title || videoId || 'Saved video';
        const author = info?.channel || 'Your library';
        const countdown = `Checking for the drive · ${Math.max(0, Math.ceil(Number(remainingSeconds) || 0))} seconds`;
        const existing = stage.querySelector('.acquisition-reconnect-card');
        if (existing?.dataset.videoId === videoId) {
          existing.querySelector('.acquisition-reconnect-countdown').textContent = countdown;
          return;
        }
        const lastMove = info?.libraryContext?.lastExternalMove;
        const moveDate = lastMove?.movedAt ? new Date(lastMove.movedAt) : null;
        const locationLabel = lastMove ? 'Last recorded on external drive' : 'Previously saved · location unconfirmed';
        stage.innerHTML = `<section class="acquisition-card acquisition-reconnect-card" data-video-id="${escapeHtml(videoId)}" aria-label="Reconnect external media drive">
          <div class="acquisition-art">${info?.thumbnail ? `<img class="acquisition-art-image has-image" src="${escapeHtml(info.thumbnail)}" alt="" referrerpolicy="no-referrer">` : '<div class="acquisition-art-placeholder" aria-hidden="true">▶</div>'}<span class="acquisition-art-kicker">YOUR SAVED COPY</span></div>
          <div class="acquisition-copy"><div class="acquisition-eyebrow">LIBRARY DRIVE <span class="acquisition-status is-retrying">WAITING</span></div>
          <h2 class="acquisition-title">${escapeHtml(title)}</h2><div class="acquisition-author"><span>${escapeHtml(author)}</span></div>
          <div class="acquisition-facts">${acquisitionLibraryFacts(info, locationLabel)}</div>
          <p class="acquisition-reconnect-copy">${lastMove ? `Last moved to ${escapeHtml(lastMove.path)}${moveDate && Number.isFinite(moveDate.getTime()) ? ` on ${escapeHtml(moveDate.toLocaleDateString())}` : ''}. Reconnect the drive to use that copy.` : 'This video was saved before. Reconnect your library drive so YourTube can check for it before downloading another copy.'}</p>
          <div class="acquisition-reconnect-countdown" role="status">${escapeHtml(countdown)}</div>
          ${acquisitionStopMessage ? `<p class="acquisition-feedback" role="status">${escapeHtml(acquisitionStopMessage)}</p>` : ''}
          <div class="acquisition-stop-row"><button class="acquisition-stop-button" type="button" data-acquisition-skip>Skip to next</button><button class="acquisition-stop-button" type="button" data-acquisition-download>Download now</button><span class="acquisition-stop-hint">A new download starts when the 30-second window ends.</span></div></div></section>`;
        const image = stage.querySelector('.acquisition-art-image');
        image?.addEventListener('error', () => image.remove(), { once: true });
        stage.querySelector('[data-acquisition-skip]')?.addEventListener('click', () => { void stopAcquisitionAndAdvance({ noServerAction: true }); });
        stage.querySelector('[data-acquisition-download]')?.addEventListener('click', () => { reconnectMediaUntil = 0; });
      }

      function nextAcquisitionPlaylistTarget() {
        const queued = readPlaybackQueue();
        const currentQueueIndex = queued.findIndex(item => String(item.itemId) === String(queueItemId));
        const nextQueued = currentQueueIndex >= 0 ? queued[currentQueueIndex + 1] : queued[0];
        if (nextQueued) return queueItemWatchUrl(nextQueued);

        if (playlistId) {
          const playlistLinks = [...watchPlaylistItems.querySelectorAll('a.recommendation-link')];
          const currentIndex = playlistLinks.findIndex(link => { try { return new URL(link.href, location.origin).pathname.split('/').pop() === videoId; } catch { return false; } });
          const next = currentIndex >= 0
            ? playlistLinks.slice(currentIndex + 1).find(link => { try { return new URL(link.href, location.origin).pathname.split('/').pop() !== videoId; } catch { return false; } })
            : playlistLinks.find(link => link.getAttribute('aria-current') !== 'true');
          if (next) return next.href;
        }

        const links = [...recommendationsList.querySelectorAll('a.recommendation-link')];
        const currentIndex = links.findIndex(link => {
          try { return new URL(link.href, location.origin).pathname.split('/').pop() === videoId; } catch { return false; }
        });
        const next = currentIndex >= 0
          ? links.slice(currentIndex + 1).find(link => { try { return new URL(link.href, location.origin).pathname.split('/').pop() !== videoId; } catch { return false; } })
          : links.find(link => { try { return new URL(link.href, location.origin).pathname.split('/').pop() !== videoId; } catch { return false; } });
        return next?.href || '';
      }

      async function stopAcquisitionAndAdvance({ noServerAction = false } = {}) {
        if (acquisitionStopPending) return;
        const stoppedVideoId = videoId;
        const nextTarget = nextAcquisitionPlaylistTarget();
        acquisitionStopPending = !noServerAction;
        acquisitionStopMessage = '';
        if (!noServerAction) showProgress(latestProgressResult);
        try {
          if (!noServerAction) {
            const response = await fetch(`/api/downloads/${encodeURIComponent(stoppedVideoId)}/stop`, { method: 'POST' });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(result.error || 'Could not stop this acquisition.');
          }
          if (stoppedVideoId !== videoId) return;
          if (noServerAction && !nextTarget) {
            acquisitionStopMessage = 'There is no next playlist item. The reconnect window will continue.';
            showDriveReconnectPrompt(Math.max(0, (reconnectMediaUntil - Date.now()) / 1000));
            return;
          }
          playerStartToken += 1;
          acquisitionStopPending = false;
          if (nextTarget) {
            navigateWatch(nextTarget) || navigateApp(nextTarget);
            return;
          }
          acquisitionStopMessage = 'Acquisition stopped. There is no next item in this playlist.';
          showProgress({ ...latestProgressResult, status: 'paused', stage: 'Acquisition stopped' });
        } catch (error) {
          acquisitionStopPending = false;
          acquisitionStopMessage = error.message || 'Could not stop this acquisition.';
          if (stoppedVideoId === videoId) showProgress(latestProgressResult);
        }
      }

      async function addProgressVideoToQueue() {
        const id = progressQueueActionVideoId;
        if (!/^[A-Za-z0-9_-]{11}$/.test(id) || id !== videoId || ['adding', 'queued'].includes(progressQueueActionStatus)) return;
        progressQueueActionStatus = 'adding';
        progressQueueActionMessage = '';
        showProgress(latestProgressResult);
        try {
          const response = await fetch('/api/queue', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ videoId: id })
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'Could not add this clip to Up next.');
          if (id !== videoId || id !== progressQueueActionVideoId) return;
          progressQueueActionStatus = 'queued';
          progressQueueActionMessage = result.alreadyQueued ? 'This clip is already in Up next.' : 'Added to Up next.';
          showProgress(latestProgressResult);
          window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
        } catch (error) {
          if (id !== videoId || id !== progressQueueActionVideoId) return;
          progressQueueActionStatus = 'error';
          progressQueueActionMessage = error.message || 'Could not add this clip to Up next.';
          showProgress(latestProgressResult);
        }
      }

      function showError(message, { recoveryAt = null, failedAt = null, inMiniPlayer = false, heading: errorHeading = 'Local playback unavailable' } = {}) {
        window.dispatchEvent(new CustomEvent('yourtube-notification', { detail: {
          title: errorHeading, detail: message, tone: 'error',
          href: /^[A-Za-z0-9_-]{11}$/.test(videoId || '')
            ? (shortsMode ? `/shorts/${videoId}?yourtubeShortsSelection=direct` : `/watch/${videoId}`) : ''
        } }));
        preserveOutgoingShort();
        clearPlayerGlobalListeners('player-error');
        stage.removeAttribute('aria-busy');
        if ((isMiniRestoreStartup && videoId === initialPlayerVideoId) || inMiniPlayer) {
          window.dispatchEvent(new CustomEvent('yourtube-mini-restore-failed', { detail: { id: videoId, message, recoveryAt, failedAt } }));
        }
        stage.classList.remove('playing', 'is-acquiring');
        stage.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'error';
        const heading = document.createElement('h2');
        heading.textContent = errorHeading;
        const detail = document.createElement('p');
        detail.className = 'muted';
        detail.textContent = message;
        if (Number.isFinite(recoveryAt)) {
          const recover = document.createElement('button');
          recover.className = 'retry';
          recover.textContent = `Skip damaged section · continue at ${formatTime(recoveryAt)}`;
          recover.addEventListener('click', () => {
            decodeRecoveryAttemptedFor = videoId;
            requestedResumeAt = recoveryAt;
            void start(true);
          });
          box.append(heading, detail, recover);
        } else box.append(heading, detail);
        const retry = document.createElement('button');
        retry.className = 'retry';
        retry.textContent = 'Try again';
        retry.addEventListener('click', () => start(true));
        box.append(retry);
        stage.append(box);
      }

      function showExcludedAcquisitionError(message) {
        const excludedVideoId = videoId;
        clearPlayerGlobalListeners();
        stage.removeAttribute('aria-busy');
        stage.classList.remove('playing', 'is-acquiring');
        stage.replaceChildren();
        const box = document.createElement('div');
        box.className = 'error';
        const heading = document.createElement('h2');
        heading.textContent = 'Acquisition decision needs review';
        const detail = document.createElement('p');
        detail.className = 'muted';
        detail.textContent = `${message} YourTube has recorded the exclusion decision and its rule in the system ledger.`;
        const restore = document.createElement('button');
        restore.className = 'retry';
        restore.type = 'button';
        restore.textContent = 'Restore this video and retry';
        restore.addEventListener('click', async () => {
          if (videoId !== excludedVideoId) return;
          restore.disabled = true;
          restore.textContent = 'Restoring…';
          try {
            const response = await fetch(`/api/videos/${excludedVideoId}/restore-exclusion`, { method: 'POST' });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(result.error || 'The exclusion could not be reversed.');
            if (videoId === excludedVideoId) void start(true);
          } catch (error) {
            if (videoId === excludedVideoId) showError(error.message || 'The exclusion could not be reversed.');
          }
        });
        const ledger = document.createElement('a');
        ledger.className = 'retry';
        ledger.href = `/api/system-ledger?videoId=${encodeURIComponent(excludedVideoId)}`;
        ledger.target = '_blank';
        ledger.rel = 'noopener';
        ledger.textContent = 'Inspect decision ledger';
        box.append(heading, detail, restore, ledger);
        stage.append(box);
      }

      function showLiveVerification() {
        stage.removeAttribute('aria-busy');
        stage.classList.remove('playing', 'is-acquiring');
        stage.replaceChildren();
        const loading = document.createElement('div');
        loading.className = 'loading';
        loading.setAttribute('role', 'status');
        const spinner = document.createElement('div');
        spinner.className = 'spinner';
        const message = document.createElement('span');
        message.textContent = 'Checking whether this broadcast is still live…';
        loading.append(spinner, message);
        stage.append(loading);
      }

      function showShortsCaughtUp() {
        shortsAwaitingFreshItem = true;
        preserveOutgoingShort();
        clearPlayerGlobalListeners();
        stage.removeAttribute('aria-busy');
        stage.classList.remove('playing', 'is-acquiring');
        stage.replaceChildren();
        const box = document.createElement('div');
        box.className = 'shorts-caught-up';
        const heading = document.createElement('h2');
        heading.textContent = 'You’re caught up';
        const detail = document.createElement('p');
        detail.className = 'muted';
        detail.textContent = shortsSource === 'live'
          ? 'There are no unplayed Shorts in this feed. New unplayed Shorts will appear here as they’re captured.'
          : 'You’ve watched every Short saved locally. New unplayed Shorts will appear here when available.';
        box.append(heading, detail);
        stage.append(box);
      }

      async function localServerResponding() {
        if (window.yourtubeBackgroundTraffic?.checkConnection) return window.yourtubeBackgroundTraffic.checkConnection();
        try {
          const response = await fetch('/healthz', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
          return response.ok;
        } catch { return false; }
      }

      function reportLocalConnection(reachable) {
        window.yourtubeBackgroundTraffic?.markConnection(reachable);
      }

      async function recoverPlayerConnection(error, startToken, explicitRetry, options) {
        // Fetch errors can also come from a single endpoint. Confirm the local
        // server is down before treating a playback error as a disconnection.
        if (!/^(?:load failed|failed to fetch|networkerror(?: when attempting to fetch resource\.?|:.*)?|network request failed)$/i.test(String(error?.message || '').trim())) return false;
        let reachable = await localServerResponding();
        if (startToken !== playerStartToken) return true;
        if (reachable && options.connectionRetry) return false;
        if (!reachable) {
          reportLocalConnection(false);
          if (!shortsMode && !stage.querySelector('video')) {
            stage.classList.remove('playing', 'is-acquiring');
            stage.removeAttribute('aria-busy');
            stage.replaceChildren();
            const container = document.createElement('div');
            container.className = 'notification-live-status player-connection-notice';
            const notice = window.yourtubeConnectionNotice?.create(false);
            if (notice) container.append(notice);
            else {
              container.setAttribute('role', 'status');
              container.textContent = 'Local server disconnected. Reconnecting automatically when the server returns.';
            }
            stage.append(container);
          }
          let delay = 1000;
          while (!reachable && startToken === playerStartToken && playerRouteRoot.isConnected
            && (playerRouteRoot === document || !playerRouteRoot.hidden)) {
            await wait(delay);
            if (startToken !== playerStartToken) return true;
            reachable = await localServerResponding();
            delay = Math.min(8000, delay * 2);
          }
          if (!reachable || startToken !== playerStartToken) return true;
          reportLocalConnection(true);
          void refreshNetworkMode();
        }
        if (startToken === playerStartToken) void start(explicitRetry, { ...options, connectionRetry: true });
        return true;
      }

      async function start(explicitRetry = false, { preserveCurrentView = false, connectionRetry = false } = {}) {
        const startToken = ++playerStartToken;
        if (shortsMode) shortsPlaybackGeneration += 1;
        videoPreferenceRequestToken++;
        videoPreferenceSaving = false;
        const activeVideoId = videoId;
        if (!shortsMode) releaseFcacWindow();
        scheduleFcacWindow();
        const activeQueueItemId = queueItemId;
        const retainedShortsPlayer = shortsMode
          ? stage.querySelector('.player-shell video[data-yourtube-media-kind="short"]')
          : null;
        if (retainedShortsPlayer && retainedShortsPlayer.dataset.yourtubeVideoId !== activeVideoId) retainedShortsPlayer.pause();
        if (!preserveCurrentView) {
          setPublishedInfo(null);
          videoDetails.hidden = true;
          stage.removeAttribute('aria-busy');
        } else {
          stage.setAttribute('aria-busy', 'true');
        }
        if (shortsMode) {
          // Direct selections start from the selected record. The full feed can
          // perform many filesystem checks, so defer it until playback starts.
          if (!shortsFeedHasLoaded && !shortsDirectSelection) await loadShortsFeed({ coordinate: false });
          if (startToken !== playerStartToken) return;
          const activeStub = shortsAllItems.find(item => item.id === activeVideoId);
          if (!shortsDirectSelection && shortsSource === 'live' && Number(activeStub?.hasBlockedXTrend) === 1) {
            const next = shortsFeedItems.find(isShortUnplayed);
            if (next) navigateToShort(next, 'blocked-x-trend');
            else { stage.querySelector('video')?.pause(); showShortsCaughtUp(); }
            return;
          }
          if (activeStub?.deferredFromShorts && skipUnavailableXShort({ message: 'X did not expose a downloadable video for this post on the latest request' }, activeStub.sourceProvider)) return;
          if (!shortsDirectSelection && activeStub && shortsSource === 'live' && !isShortUnplayed(activeStub) && !shortsLivePlaylistIds.includes(activeVideoId)) {
            const nextFreshShort = shortsFeedItems.find(item => item.id !== activeVideoId && isShortUnplayed(item));
            if (nextFreshShort) {
              navigateToShort(nextFreshShort, 'watched-item-outside-live-playlist');
              return;
            }
            showShortsCaughtUp();
            return;
          }
        }
        shortsLikeRequestToken++;
        shortsLikeSaving = false;
        setShortsLikeState(false, true, false);
        shortsKeepRequestToken++;
        shortsKeepSaving = false;
        clearTimeout(keptLocalPollTimer);
        setShortsKeepState(false, true, false);
        const requestedResumeForStart = shortsMode ? null : requestedResumeAt;
        if (shortsMode) requestedResumeAt = null;
        if (progressQueueActionVideoId !== activeVideoId) {
          progressQueueActionVideoId = activeVideoId;
          progressQueueActionStatus = 'idle';
          progressQueueActionMessage = '';
          latestProgressResult = {};
          acquisitionStopPending = false;
          acquisitionStopMessage = '';
        }
        startedAt = Date.now();
        if (retainedShortsPlayer) {
          stage.classList.remove('is-acquiring');
        } else {
          shortsStage.style.removeProperty('width');
          shortsStage.style.removeProperty('height');
          shortsStage.style.removeProperty('aspect-ratio');
          stage.style.removeProperty('aspect-ratio');
          if (!preserveCurrentView) {
            stage.classList.remove('playing', 'is-acquiring');
            stage.replaceChildren();
          }
        }
        try {
          let prefetchedLocal = window.__yourtubePrefetchedLocalMedia;
          const hasMatchingPrefetchedLocal = prefetchedLocal?.id === activeVideoId && Number(prefetchedLocal.downloaded) === 1;
          if (shortsMode && !hasMatchingPrefetchedLocal) {
            const feedLocalShort = shortsAllItems.find(item => item.id === activeVideoId && Number(item.downloaded) === 1);
            if (feedLocalShort) {
              prefetchedLocal = feedLocalShort;
              window.__yourtubePrefetchedLocalMedia = feedLocalShort;
            }
          }
          if (prefetchedLocal?.id === activeVideoId && Number(prefetchedLocal.downloaded) === 1) {
            window.__yourtubePrefetchedLocalMedia = null;
            const info = prefetchedLocal;
            if (networkMode === 'online' && (!shortsMode || shortsDirectSelection)) {
              void requestFcac('active', [activeVideoId], ['metadata']);
            }
            activeVideoInfo = {
              id: activeVideoId, title: info.title || activeVideoId, channel: info.channel || '',
              thumbnail: info.thumbnail || '', avatar: info.avatar || '', duration: durationInSeconds(info.duration),
              sourceAvailability: info.sourceAvailability || null, liked: Number(info.liked) === 1, kept: Number(info.kept) === 1, keptLocal: info.keptLocal || null, sourceProvider: info.sourceProvider || '', sourceId: info.sourceId || '', sourceUrl: info.sourceUrl || '',
              sourceDiscoveryLabel: info.sourceDiscoveryLabel || '', sourceViewCount: info.sourceViewCount ?? null, sourceLikeCount: info.sourceLikeCount ?? null,
              sourceCommentCount: info.sourceCommentCount ?? null, trendContext: info.trendContext || null,
              downloadStatus: info.downloadStatus || (Number(info.downloaded) === 1 ? 'ready' : ''),
              publishedAt: info.publishedAt || '', publishedAtPrecision: info.publishedAtPrecision || '', publishedAge: info.publishedAge || '',
              viewCount: Number(info.viewCount) || 0, channelKey: info.channelKey || '', details: info.details || null,
              subtitles: Array.isArray(info.subtitles) ? info.subtitles : []
            };
            setPublishedInfo(activeVideoInfo);
            updateSourceIdentity(activeVideoInfo);
            renderVideoDetails(activeVideoInfo);
            if (!activeVideoInfo.details) void hydratePrefetchedVideoDetails(activeVideoId, startToken);
            setShortsLikeState(activeVideoInfo.liked, !shortsMode);
            setShortsKeepState(activeVideoInfo.kept, !shortsMode);
            if (shortsMode) document.title = `${activeVideoInfo.title} · Shorts · YourTube`;
            activeVideoChannelKey = info.channelKey || '';
            if (!shortsMode || document.body.classList.contains('yourtube-shorts-comments-open')) loadComments();
            if (!shortsMode) {
              loadPlaylistContext();
              loadRecommendations();
            }
            let resumePromise = null;
            if (!shortsMode) {
              if (Number.isFinite(requestedResumeForStart)) resumePromise = Promise.resolve(requestedResumeForStart);
              else if (Number.isFinite(Number(info.currentTime))) resumePromise = Promise.resolve(Number(info.currentTime));
              else {
                const resumeAbort = new AbortController();
                const resumeTimeout = setTimeout(() => resumeAbort.abort(), 1500);
                resumePromise = fetch(`/api/progress/${activeVideoId}?refresh=${Date.now()}`, { cache: 'no-store', signal: resumeAbort.signal })
                  .then(response => response.ok ? response.json() : { currentTime: 0 })
                  .then(progress => Number(progress.currentTime) || 0)
                  .catch(() => 0)
                  .finally(() => clearTimeout(resumeTimeout));
              }
            }
            if (Number.isFinite(requestedResumeForStart) && requestedResumeAt === requestedResumeForStart) requestedResumeAt = null;
            const mediaExtension = String(info.mediaExtension || 'webm').toLowerCase() === 'mp4' ? 'mp4' : 'webm';
            buildPlayer(`/media/${activeVideoId}`, activeVideoInfo.title, Number.isFinite(requestedResumeForStart) ? requestedResumeForStart : 0, mediaExtension, resumePromise);
            if (activeQueueItemId) void consumeQueuedVideoForPlayback(activeQueueItemId, playbackQueueRepeat.enabled);
            return;
          }
          let infoResponse = await fetch(`/api/videos/${activeVideoId}`);
          let info = await infoResponse.json();
          if (infoResponse.status === 404) {
            infoResponse = await fetch('/api/videos/resolve', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ videoId: activeVideoId })
            });
            info = await infoResponse.json();
          }
          if (startToken !== playerStartToken) return;
          if (!infoResponse.ok) {
            const error = new Error(info.error || 'This video ID could not be added to YourTube.');
            error.code = info.code || '';
            throw error;
          }
          // Resolve may have just created the stub. Request only after it exists.
          if (networkMode === 'online' && (!shortsMode || shortsDirectSelection)) {
            void requestFcac('active', [activeVideoId], ['metadata']);
          }
          activeVideoInfo = { ...info, id: activeVideoId, title: info.title || activeVideoId, channel: info.channel || '', thumbnail: info.thumbnail || '', avatar: info.avatar || '', duration: durationInSeconds(info.duration), liked: Number(info.liked) === 1, kept: Number(info.kept) === 1, keptLocal: info.keptLocal || null, sourceProvider: info.sourceProvider || '', sourceId: info.sourceId || '', sourceUrl: info.sourceUrl || '', publishedAt: info.publishedAt || '', publishedAtPrecision: info.publishedAtPrecision || '', publishedAge: info.publishedAge || '', viewCount: Number(info.viewCount) || 0, channelKey: info.channelKey || '', details: info.details || null, subtitles: Array.isArray(info.subtitles) ? info.subtitles : [] };
          setPublishedInfo(activeVideoInfo);
          updateSourceIdentity(activeVideoInfo);
          renderVideoDetails(activeVideoInfo);
          let nextTitleCheckAt = 0;
          let titleCheckPending = false;
          const checkAcquisitionTitle = () => {
            const title = String(activeVideoInfo?.title || '').trim();
            if (activeVideoInfo?.id !== activeVideoId || (title && title.toLowerCase() !== activeVideoId.toLowerCase())
              || titleCheckPending || Date.now() < nextTitleCheckAt) return;
            nextTitleCheckAt = Date.now() + 5000;
            titleCheckPending = true;
            void refreshAcquisitionTitle(activeVideoId, startToken).finally(() => { titleCheckPending = false; });
          };
          setShortsLikeState(activeVideoInfo.liked, !shortsMode);
          setShortsKeepState(activeVideoInfo.kept, !shortsMode);
          if (shortsMode) document.title = `${activeVideoInfo.title} · Shorts · YourTube`;
          activeVideoChannelKey = info.channelKey || '';
          if (!shortsMode || document.body.classList.contains('yourtube-shorts-comments-open')) loadComments();
          if (!shortsMode) {
            loadPlaylistContext();
            loadRecommendations();
          }

          // A missing download row is the normal starting state for a saved
          // stub, not an error. Do not poll /api/downloads here: it produced
          // distracting 404s before Live playback or ordinary acquisition
          // had even begun. The POST below is the idempotent operation that
          // either returns its known state or starts local acquisition.
          let result = info.downloadStatus === 'ready' && info.localMediaAvailable
            ? { status: 'ready', mediaExtension: info.mediaExtension || 'webm' }
            : {};
          const storedLiveStatus = String(info.liveStatus || info.live_status || '').trim().toLowerCase();
          const sourceProvider = String(info.sourceProvider || 'youtube').trim().toLowerCase();
          const supportsLivePlayback = sourceProvider === 'youtube' || sourceProvider === 'yahoo';
          const liveBroadcastCandidate = !shortsMode && supportsLivePlayback && networkMode === 'online'
            && (Number(info.isLiveFeed) === 1 || String(info.duration || '').trim().toUpperCase() === 'LIVE'
              || info.isLive === true || storedLiveStatus === 'is_live');
          if (liveBroadcastCandidate && (result.status !== 'ready' || sourceProvider === 'yahoo')) {
            showLiveVerification();
            let liveResponse;
            try {
              liveResponse = await fetch(`/api/live-playback/${encodeURIComponent(activeVideoId)}`, { method: 'POST' });
            } catch (error) {
              error.livePlayback = true;
              throw error;
            }
            const liveResult = await liveResponse.json().catch(() => ({}));
            if (startToken !== playerStartToken) return;
            if (liveResponse.ok && liveResult.live && liveResult.sessionToken && liveResult.manifestUrl) {
              activeVideoInfo = { ...activeVideoInfo, title: liveResult.title || activeVideoInfo.title };
              buildPlayer(liveResult.manifestUrl, activeVideoInfo.title, 0, '', null, {
                live: true, sessionToken: liveResult.sessionToken
              });
              if (activeQueueItemId) void consumeQueuedVideoForPlayback(activeQueueItemId, playbackQueueRepeat.enabled);
              return;
            }
            if (liveResult.code !== 'not_live') {
              const liveError = new Error(liveResult.error || 'YourTube could not open this live broadcast.');
              liveError.livePlayback = true;
              throw liveError;
            }
          }
        // Direct Shorts, History and queue navigation can all reach a previously
        // saved file without the recommendation link's reconnect parameter.
        if (!reconnectMediaUntil && info.waitForExternalDrive) reconnectMediaUntil = Date.now() + 30_000;
        if (reconnectMediaUntil > Date.now() && (info.downloadStatus === 'ready' || info.previouslyDownloaded) && !info.localMediaAvailable) {
          while (Date.now() < reconnectMediaUntil) {
            if (startToken !== playerStartToken) return;
            showDriveReconnectPrompt((reconnectMediaUntil - Date.now()) / 1000);
              checkAcquisitionTitle();
            await wait(Math.min(1000, Math.max(100, reconnectMediaUntil - Date.now())));
            if (startToken !== playerStartToken) return;
            try {
              const availabilityResponse = await fetch(`/api/videos/${encodeURIComponent(activeVideoId)}?refresh=${Date.now()}`, { cache: 'no-store' });
              const availability = availabilityResponse.ok ? await availabilityResponse.json() : null;
              if (availability?.localMediaAvailable) {
                info.localMediaAvailable = true;
                info.mediaExtension = availability.mediaExtension || info.mediaExtension;
                activeVideoInfo = { ...activeVideoInfo, ...availability };
                result = { status: 'ready', mediaExtension: info.mediaExtension || 'webm' };
                reconnectMediaUntil = 0;
                break;
              }
            } catch {}
          }
          if (startToken !== playerStartToken) return;
          if (reconnectMediaUntil && Date.now() >= reconnectMediaUntil && !info.localMediaAvailable) {
            reconnectMediaUntil = 0;
            showProgress({ status: 'pending', stage: 'Reconnect window ended · preparing a new local copy' });
          }
        }
          let response;
          if (result.status !== 'ready') {
            response = await fetch(`/api/downloads/${activeVideoId}${explicitRetry ? '?retry=1' : ''}`, { method: 'POST' });
            result = await response.json();
            if (startToken !== playerStartToken) return;
            if (skipUnavailableXShort(result)) return;
            if (!response.ok && response.status !== 202) throw new Error(result.error || 'Could not start the local acquisition.');
          }
          if (result.status !== 'ready') showProgress(result);
          const progressClock = setInterval(() => {
            if (startToken !== playerStartToken) return;
            const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
            const label = stage.querySelector('.acquisition-progress-meta span:last-child');
            if (label) label.textContent = elapsed < 60 ? `${elapsed}s elapsed` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s elapsed`;
          }, 1000);
          try {
            let pollFailures = 0;
            let renderedProgress = null;
            while (result.status !== 'ready' && !result.playableDuringIntegrity &&
              (['downloading', 'importing'].includes(result.status) || ['pending', 'running'].includes(result.retryStatus))) {
              const retrying = !['downloading', 'importing'].includes(result.status) && ['pending', 'running'].includes(result.retryStatus);
              if (renderedProgress !== result) {
                showProgress(retrying ? { ...result, stage: Number(result.retryAttempts) > 0
                  ? `Retry scheduled · attempt ${Number(result.retryAttempts) + 1} of 10`
                  : result.stage || 'Waiting in the download queue…' } : result);
                renderedProgress = result;
              }
              checkAcquisitionTitle();
              await wait(pollFailures ? Math.min(8000, 1000 * 2 ** Math.min(pollFailures, 3)) : 1000);
              if (startToken !== playerStartToken) return;
              const controller = new AbortController();
              const timeout = setTimeout(() => controller.abort(), 10000);
              try {
                response = await fetch(`/api/downloads/${activeVideoId}`, { cache: 'no-store', signal: controller.signal });
                if (response.status >= 500) throw new Error('Local server temporarily unavailable');
                const next = await response.json();
                if (startToken !== playerStartToken) return;
                if (!response.ok) throw Object.assign(new Error(next.error || 'Download status is unavailable.'), { terminal: true });
                result = next;
                pollFailures = 0;
                if (skipUnavailableXShort(result)) return;
              } catch (error) {
                if (startToken !== playerStartToken) return;
                if (error.terminal) throw error;
                pollFailures += 1;
                const label = stage.querySelector('.acquisition-progress-stage');
                if (label) label.textContent = 'Waiting for updated download progress…';
              } finally { clearTimeout(timeout); }
            }
          } finally { clearInterval(progressClock); }
          if (startToken !== playerStartToken) return;
          if (result.status !== 'ready' && !result.playableDuringIntegrity) throw new Error(result.message || 'The local video could not be prepared.');
          if (shortsMode && result.status === 'ready' && activeVideoInfo?.id === activeVideoId) {
            activeVideoInfo.downloadStatus = 'ready';
            updateShortsActionControls();
          }
          preserveOutgoingShort();
          if (!preserveCurrentView) {
            stage.classList.remove('playing', 'is-acquiring');
            stage.replaceChildren();
          }

          let resumeAt = 0;
          if (!shortsMode) {
            const progressAbort = new AbortController();
            const progressTimeout = setTimeout(() => progressAbort.abort(), 2500);
            try {
              const progressResponse = await fetch(`/api/progress/${activeVideoId}?refresh=${Date.now()}`, { cache: 'no-store', signal: progressAbort.signal });
              if (progressResponse.ok) resumeAt = Number((await progressResponse.json()).currentTime) || 0;
            } catch {} finally { clearTimeout(progressTimeout); }
          }
          if (startToken !== playerStartToken) return;
          if (Number.isFinite(requestedResumeForStart)) {
            resumeAt = requestedResumeForStart;
            if (requestedResumeAt === requestedResumeForStart) requestedResumeAt = null;
          }
          const mediaExtension = String(result.mediaExtension || 'webm').toLowerCase() === 'mp4' ? 'mp4' : 'webm';
          buildPlayer(`/media/${activeVideoId}.${mediaExtension}`, info.title, resumeAt, mediaExtension);
          // Queue bookkeeping must not delay local playback or mini-player restore.
          // Start consumption as soon as the player is built, then let it finish in the background.
          if (activeQueueItemId) void consumeQueuedVideoForPlayback(activeQueueItemId, playbackQueueRepeat.enabled);
        } catch (error) {
          if (startToken === playerStartToken) {
            if (await recoverPlayerConnection(error, startToken, explicitRetry, { preserveCurrentView, connectionRetry })) return;
            if (startToken !== playerStartToken) return;
            if (error.code === 'acquisition_excluded') showExcludedAcquisitionError(error.message);
            else showError(error.message, error.livePlayback ? { heading: 'Live playback unavailable' } : {});
          }
        }
      }

      function renderKeptLocalMedia(payload = {}) {
        const items = Array.isArray(payload.items) ? payload.items : [];
        const summary = payload.summary || {};
        const inProgress = Math.max(0, Number(summary.inProgress) || 0);
        const attention = Math.max(0, Number(summary.attention) || 0);
        const ready = Math.max(0, Number(summary.ready) || 0);
        keptLocalSection.hidden = items.length === 0;
        keptLocalSummary.textContent = [
          inProgress ? `${inProgress} saving` : '',
          attention ? `${attention} need attention` : '',
          ready ? `${ready} ready on this computer${ready > 8 ? ' · latest 8 shown' : ''}` : ''
        ].filter(Boolean).join(' · ');
        keptLocalList.replaceChildren();
        const labels = {
          queued: 'Queued', copying: 'Saving copy', 'waiting-drive': 'Waiting for drive',
          'waiting-media': 'Waiting for media', retry: 'Retry scheduled', failed: 'Needs attention',
          conflict: 'Copy conflict', ready: 'Ready here'
        };
        for (const item of items) {
          const row = document.createElement('article');
          row.className = `active-download kept-local-download${item.status === 'conflict' ? ' is-conflict' : ''}${['failed', 'retry'].includes(item.status) ? ' is-attention' : ''}`;
          const thumb = document.createElement('div');
          thumb.className = 'active-download-thumb';
          const image = document.createElement('img');
          image.src = item.thumbnail || '/image-placeholder.svg';
          image.alt = '';
          image.loading = 'lazy';
          image.referrerPolicy = 'no-referrer';
          attachThumbnailFallback(image, item);
          thumb.append(image);
          if (item.duration) {
            const duration = document.createElement('span');
            duration.className = 'active-download-duration';
            duration.textContent = item.duration;
            thumb.append(duration);
          }

          const info = document.createElement('div');
          const title = document.createElement('h3');
          title.className = 'active-download-title';
          title.textContent = item.title || 'Untitled video';
          const state = document.createElement('span');
          state.className = 'kept-local-copy-state';
          state.textContent = labels[item.status] || 'Keep copy';
          const titleRow = document.createElement('div');
          titleRow.className = 'active-download-title-row';
          titleRow.append(title, state);
          const detail = document.createElement('div');
          detail.className = 'active-download-detail';
          detail.textContent = [item.channel || 'Channel unavailable', item.sourceLabel].filter(Boolean).join(' · ');
          const size = document.createElement('div');
          size.className = 'active-download-size';
          const totalBytes = Math.max(0, Number(item.sizeBytes) || 0);
          const copiedBytes = Math.max(0, Number(item.copiedBytes) || 0);
          size.textContent = item.status === 'ready'
            ? `Verified local copy · ${formatBytes(totalBytes)}`
            : item.status === 'copying'
              ? `${formatBytes(Math.min(copiedBytes, totalBytes || copiedBytes))} of ${formatBytes(totalBytes)} copied`
              : totalBytes ? `Copy size · ${formatBytes(totalBytes)}` : 'Preparing a local playback copy';

          const progress = document.createElement('div');
          const isReady = item.status === 'ready';
          const isCopying = item.status === 'copying';
          const percent = isReady ? 100 : totalBytes > 0 ? Math.max(0, Math.min(99, copiedBytes / totalBytes * 100)) : 0;
          progress.className = `kept-local-progress${isReady ? ' is-ready' : ''}${isCopying && !totalBytes ? ' is-indeterminate' : ''}`;
          progress.setAttribute('role', 'progressbar');
          progress.setAttribute('aria-label', `${labels[item.status] || 'Keep copy'} for ${item.title || 'video'}`);
          progress.setAttribute('aria-valuemin', '0');
          progress.setAttribute('aria-valuemax', '100');
          progress.setAttribute('aria-valuenow', String(Math.round(percent)));
          const fill = document.createElement('div');
          fill.className = 'kept-local-progress-fill';
          fill.style.width = `${percent}%`;
          progress.append(fill);
          const progressStatus = document.createElement('div');
          progressStatus.className = 'kept-local-progress-status';
          const message = document.createElement('span');
          message.textContent = item.status === 'ready' ? 'SHA-256 verified' : item.message || labels[item.status] || 'Preparing copy';
          const percentage = document.createElement('span');
          percentage.textContent = isReady ? '100%' : isCopying && !totalBytes ? 'Copying…' : `${Math.round(percent)}%`;
          progressStatus.append(message, percentage);
          info.append(titleRow, detail, size, progress, progressStatus);

          if (item.status !== 'ready' && item.message && item.message !== message.textContent) {
            const explanation = document.createElement('div');
            explanation.className = 'kept-local-message';
            explanation.textContent = item.message;
            info.append(explanation);
          }
          const release = document.createElement('button');
          release.className = 'kept-local-release';
          release.type = 'button';
          release.textContent = 'Release';
          release.title = 'Turn off Keep. YourTube removes only a verified local copy it created; other files are left untouched.';
          release.setAttribute('aria-label', `Release Keep for ${item.title || item.id}`);
          release.addEventListener('click', async () => {
            release.disabled = true;
            release.textContent = 'Releasing…';
            try {
              const response = await fetch('/api/video-feedback', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ videoId: item.id, action: 'keep', kept: false })
              });
              const result = await response.json();
              if (!response.ok) throw new Error(result.error || 'Could not release this Keep copy.');
              await refreshActiveDownloads();
            } catch (error) {
              release.disabled = false;
              release.textContent = 'Release';
              release.title = error.message || 'Could not release this Keep copy.';
            }
          });
          titleRow.append(release);
          row.append(thumb, info);
          keptLocalList.append(row);
        }
      }

      function renderActiveDownloads(rows) {
        const youtubeCooldownUntil = activeYoutubeCooldown(rows);
        const youtubeCooldownActive = Boolean(youtubeCooldownUntil);
        const activeRows = rows.filter(item => !['paused', 'pending', 'waiting-live'].includes(item.retryStatus));
        const queuedRows = rows.filter(item => ['pending', 'waiting-live'].includes(item.retryStatus));
        const pausedRows = rows.filter(item => ['paused', 'paused-offline'].includes(item.retryStatus));
        const orderRows = items => [...items].sort((a, b) => (Number(b.progress) || 0) - (Number(a.progress) || 0) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
        const orderedRows = orderRows(activeRows);
        const orderedQueuedRows = orderRows(queuedRows);
        const orderedPausedRows = orderRows(pausedRows);
        const integrityImports = orderedRows.filter(item => item.isIntegrityImport).length;
        const torrentImports = orderedRows.filter(item => item.isTorrentImport).length;
        const stoppedTorrentImports = orderedRows.filter(item => item.isTorrentImportStopped).length;
        const staleTorrentImports = orderedRows.filter(item => item.isTorrentImportStale && !item.isTorrentImportStopped).length;
        const preparingTorrentImports = torrentImports - stoppedTorrentImports - staleTorrentImports;
        const torrentSummary = [
          preparingTorrentImports ? `${preparingTorrentImports} torrent ${preparingTorrentImports === 1 ? 'import preparing' : 'imports preparing'}` : '',
          staleTorrentImports ? `${staleTorrentImports} torrent ${staleTorrentImports === 1 ? 'import needs' : 'imports need'} attention` : '',
          stoppedTorrentImports ? `${stoppedTorrentImports} stopped · resume or dismiss from its card` : ''
        ].filter(Boolean).join(' · ');
        const integrityQueued = orderedRows.filter(item => item.integrityQueued).length;
        const networkDownloads = orderedRows.length - integrityImports - torrentImports;
        watchApp.querySelector('#downloads-subtitle').textContent = integrityImports && !networkDownloads
          ? `${integrityImports} local ${integrityImports === 1 ? 'file is' : 'files are'} in the integrity queue${integrityQueued ? ` · ${integrityQueued} waiting` : ''}.`
          : integrityImports
            ? `${networkDownloads} media ${networkDownloads === 1 ? 'download' : 'downloads'} active · ${integrityImports} local ${integrityImports === 1 ? 'file is' : 'files are'} in the integrity queue${integrityQueued ? ` · ${integrityQueued} waiting` : ''}.`
            : torrentImports && !networkDownloads
              ? `${torrentSummary}.`
              : torrentImports
                ? `${torrentSummary} · ${networkDownloads} media ${networkDownloads === 1 ? 'download' : 'downloads'} active.`
            : networkDownloads
              ? `${networkDownloads} ${networkDownloads === 1 ? 'video is' : 'videos are'} being added to your local library, ordered by progress.`
              : 'No videos are downloading right now.';
        const pausedHeading = watchApp.querySelector('#paused-downloads-heading');
        const pausedSubtitle = watchApp.querySelector('#paused-downloads-subtitle');
        queuedDownloadsHeadingRow.hidden = !orderedQueuedRows.length;
        queuedDownloadsHeading.textContent = `Queued for download · ${orderedQueuedRows.length}`;
        pausedDownloadsHeadingRow.hidden = !orderedPausedRows.length;
        pausedSubtitle.hidden = !orderedPausedRows.length;
        pausedHeading.textContent = `Paused downloads · ${orderedPausedRows.length}`;
        pausedSubtitle.textContent = youtubeCooldownActive
          ? `YouTube sign-in cooldown is active for ${retryCountdown(youtubeCooldownUntil)}. Manual retries and new downloads are paused to avoid more blocked requests; retry after it ends.`
          : 'Each paused item shows why it stopped. Retry after fixing the issue; Online mode is required.';
        activeDownloadsList.replaceChildren();
        queuedDownloadsList.replaceChildren();
        pausedDownloadsList.replaceChildren();
        if (!orderedRows.length && !orderedQueuedRows.length && !orderedPausedRows.length) {
          const empty = document.createElement('div');
          empty.className = 'downloads-empty';
          empty.textContent = 'New downloads will appear here as soon as they start.';
          activeDownloadsList.append(empty);
          return;
        }
        const renderRows = (items, list, paused = false, queued = false) => items.forEach(item => {
          const row = document.createElement('article');
          row.className = `active-download${paused ? ' is-paused' : ''}`;
          const thumb = document.createElement('div');
          thumb.className = 'active-download-thumb';
          const image = document.createElement('img');
          const fallbackThumbnail = item.thumbnail || '/image-placeholder.svg';
          image.src = item.thumbnail || fallbackThumbnail;
          image.alt = '';
          image.loading = 'lazy';
          image.referrerPolicy = 'no-referrer';
          attachThumbnailFallback(image, item);
          thumb.append(image);
          if (item.duration) {
            const duration = document.createElement('span');
            duration.className = 'active-download-duration';
            duration.textContent = item.duration;
            thumb.append(duration);
          }
          if (paused) {
            const overlay = document.createElement('div');
            overlay.className = 'active-download-paused-overlay';
            overlay.textContent = 'PAUSED';
            thumb.append(overlay);
          } else if (!queued && !item.integrityQueued && !item.isTorrentImport) {
            const actions = document.createElement('div');
            actions.className = 'active-download-thumb-actions';
            const pauseButton = document.createElement('button');
            pauseButton.className = 'active-download-thumb-action';
            pauseButton.type = 'button';
            pauseButton.title = item.pauseRequested ? 'Pausing…' : item.isIntegrityImport ? 'Pause integrity check' : 'Pause download';
            pauseButton.setAttribute('aria-label', pauseButton.title);
            pauseButton.disabled = item.pauseRequested || item.finishRequested || item.endRequested || item.discardRequested;
            pauseButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5v14M15 5v14"/></svg>';
            pauseButton.addEventListener('click', () => pauseDownload(item.id, pauseButton));
            actions.append(pauseButton);
            if (item.finishAvailable) {
              const finishButton = document.createElement('button');
              finishButton.className = 'active-download-thumb-action finish';
              finishButton.type = 'button';
              finishButton.title = item.finishRequested || item.endRequested
                ? (item.stage || 'Finishing and saving…')
                : item.isLive ? 'End live stream and save the available audio and video' : 'Save the captured video with audio trimmed to its length';
              finishButton.setAttribute('aria-label', finishButton.title);
              finishButton.disabled = item.finishRequested || item.endRequested || item.discardRequested || item.pauseRequested;
              finishButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v13m0 0 5-5m-5 5-5-5M5 21h14"/></svg>';
              finishButton.addEventListener('click', () => finishDownload(item.id, finishButton));
              actions.append(finishButton);
            }
            thumb.append(actions);
          }
          const info = document.createElement('div');
          const heading = document.createElement('h2');
          heading.className = 'active-download-title';
          heading.textContent = item.title || 'Untitled video';
          const titleRow = document.createElement('div');
          titleRow.className = 'active-download-title-row';
          titleRow.append(heading);
          if (queued || paused) {
            const dismissButton = document.createElement('button');
            dismissButton.className = 'active-download-dismiss';
            dismissButton.type = 'button';
            dismissButton.textContent = 'Dismiss';
            dismissButton.title = queued ? 'Remove this video from the download queue' : 'Dismiss this paused download';
            dismissButton.setAttribute('aria-label', dismissButton.title);
            dismissButton.addEventListener('click', () => dismissQueuedDownload(item.id, dismissButton));
            titleRow.append(dismissButton);
          }
          const detail = document.createElement('div');
          detail.className = 'active-download-detail';
          detail.textContent = item.isTorrentImport
            ? item.torrentCollectionTitle
              ? `Torrent collection · Episode ${Math.max(1, (Number(item.torrentEpisodePosition) || 0) + 1)} of ${Math.max(1, Number(item.torrentEpisodeCount) || 1)} · ${item.torrentCollectionTitle}`
              : 'Single-file torrent import'
            : item.channel || 'Channel unavailable';
          const fileSize = document.createElement('div');
          fileSize.className = 'active-download-size';
          fileSize.textContent = item.isTorrentImport
            ? `Torrent payload · ${formatBytes(item.sourceFileBytes)}`
            : `Current file size · ${formatBytes(item.fileBytes)}`;
          const progress = Math.max(0, Math.min(100, Number(item.progress) || 0));
          const track = document.createElement('div');
          track.className = `active-download-progress${!paused && !queued && !item.isTorrentImportStopped && !item.isTorrentImportStale && progress === 0 ? ' indeterminate' : ''}`;
          track.hidden = Boolean(item.isIntegrityImport);
          if (item.isIntegrityImport) track.style.display = 'none';
          track.setAttribute('role', 'progressbar');
          track.setAttribute('aria-label', item.isIntegrityImport
            ? `Integrity check for ${item.title || 'video'}`
            : `Download progress for ${item.title || 'video'}`);
          track.setAttribute('aria-valuemin', '0');
          track.setAttribute('aria-valuemax', '100');
          track.setAttribute('aria-valuenow', String(Math.round(progress)));
          const fill = document.createElement('div');
          fill.className = 'active-download-progress-fill';
          fill.style.width = `${progress}%`;
          track.append(fill);
          const status = document.createElement('div');
          status.className = 'active-download-status';
          const stageText = document.createElement('span');
          const attempts = Math.max(0, Number(item.retryAttempts) || 0);
          stageText.textContent = paused ? item.stage || 'Paused' : item.integrityQueued
            ? 'Queued for integrity check'
            : queued
            ? attempts ? `Retry scheduled · attempt ${attempts + 1} of 10` : item.stage || 'Queued for download'
            : item.stage || 'Preparing download…';
          const percentage = document.createElement('span');
          percentage.textContent = item.isTorrentImportStale ? 'Needs action' : item.isTorrentImportStopped ? 'Stopped' : item.integrityQueued ? 'Queued' : item.isIntegrityImport ? 'Checking' : paused ? 'Paused' : queued
            ? attempts ? `Next ${retryCountdown(item.retryAt)}` : 'Queued'
            : item.isLive ? 'LIVE' : progress > 0 ? `${Math.round(progress)}%` : 'Working…';
          status.append(stageText, percentage);
          info.append(titleRow, detail, fileSize, track, status);
          if (item.integrityChecking) {
            const integrityKnown = item.integrityProgress !== null && item.integrityProgress !== undefined && Number.isFinite(Number(item.integrityProgress));
            const integrityProgress = integrityKnown ? Math.max(0, Math.min(100, Number(item.integrityProgress))) : 0;
            const integrity = document.createElement('div');
            integrity.className = 'active-download-integrity';
            const integrityTrack = document.createElement('div');
            integrityTrack.className = `active-download-integrity-progress${integrityKnown ? '' : ' indeterminate'}`;
            integrityTrack.setAttribute('role', 'progressbar');
            integrityTrack.setAttribute('aria-label', `Media integrity check for ${item.title || 'video'}`);
            if (integrityKnown) {
              integrityTrack.setAttribute('aria-valuemin', '0');
              integrityTrack.setAttribute('aria-valuemax', '100');
              integrityTrack.setAttribute('aria-valuenow', String(Math.floor(integrityProgress)));
            } else integrityTrack.setAttribute('aria-valuetext', 'Checking local media integrity');
            const integrityFill = document.createElement('div');
            integrityFill.className = 'active-download-integrity-fill';
            integrityFill.style.width = `${integrityKnown ? integrityProgress : 0}%`;
            integrityTrack.append(integrityFill);
            const integrityStatus = document.createElement('div');
            integrityStatus.className = 'active-download-integrity-status';
            const integrityPhase = document.createElement('span');
            integrityPhase.textContent = item.integrityPhase || 'Checking local media integrity…';
            const integrityPercentage = document.createElement('span');
            integrityPercentage.textContent = integrityKnown ? `${Math.floor(integrityProgress)}%` : 'Checking…';
            integrityStatus.append(integrityPhase, integrityPercentage);
            integrity.append(integrityStatus, integrityTrack);
            info.append(integrity);
          }
          if (paused && item.message) {
            const pauseMessage = document.createElement('div');
            pauseMessage.className = 'active-download-paused-message';
            pauseMessage.textContent = item.message;
            info.append(pauseMessage);
          }
          const failureDetail = queued && attempts > 0
            ? item.retryError || item.message
            : paused && item.retryError && item.retryError !== item.message && attempts > 0
              ? `Last download issue: ${item.retryError}`
              : queued && item.message ? item.message : '';
          if (failureDetail && !(paused && failureDetail === item.message)) {
            const feedback = document.createElement('div');
            feedback.className = 'active-download-feedback';
            feedback.textContent = failureDetail;
            if (queued && attempts > 0) {
              const timing = document.createElement('span');
              timing.className = 'retry-timing';
              timing.textContent = `${attempts} ${attempts === 1 ? 'attempt' : 'attempts'} failed · next retry ${retryCountdown(item.retryAt)}.`;
              feedback.append(timing);
            }
            info.append(feedback);
          }
          if (item.isTorrentImportStale) {
            const controller = document.createElement('div');
            controller.className = 'active-download-controller';
            const recoverButton = document.createElement('button');
            recoverButton.className = 'active-download-retry active-download-controller-primary';
            recoverButton.type = 'button';
            recoverButton.textContent = item.localMediaAvailable ? 'Recheck local file' : 'Resume import';
            recoverButton.disabled = !item.torrentRecoveryAvailable;
            recoverButton.title = item.torrentRecoveryBlockedReason || (item.localMediaAvailable
              ? 'Run the local integrity check again and restore this item to the library.'
              : 'Resume this episode through its saved torrent source.');
            recoverButton.addEventListener('click', () => recoverStaleTorrentImport(item, recoverButton));
            controller.append(recoverButton);
            const dismissButton = document.createElement('button');
            dismissButton.className = 'active-download-dismiss';
            dismissButton.type = 'button';
            dismissButton.textContent = 'Dismiss';
            dismissButton.disabled = !item.torrentDismissAvailable;
            dismissButton.title = item.torrentDismissAvailable
              ? 'Remove this stale item from Downloads and exclude only this episode from its torrent plan.'
              : item.localMediaAvailable
                ? 'A local media file is present; recheck it instead of dismissing this import.'
                : item.torrentRecoveryBlockedReason || 'This torrent import cannot be safely dismissed right now.';
            dismissButton.addEventListener('click', () => dismissQueuedDownload(item.id, dismissButton));
            controller.append(dismissButton);
            info.append(controller);
            if (item.torrentRecoveryBlockedReason) {
              const blocked = document.createElement('div');
              blocked.className = 'active-download-paused-message';
              blocked.textContent = item.torrentRecoveryBlockedReason;
              info.append(blocked);
            }
          }
          if (item.isLive && !paused) {
            const actions = document.createElement('div');
            actions.className = 'active-download-live-actions';
            const discardButton = document.createElement('button');
            discardButton.className = 'discard-live-button';
            discardButton.type = 'button';
            discardButton.textContent = item.discardRequested ? 'Discarding…' : 'Discard';
            discardButton.disabled = item.endRequested || item.finishRequested || item.discardRequested || item.pauseRequested;
            discardButton.addEventListener('click', () => controlLiveCapture(item.id, 'discard', discardButton));
            actions.append(discardButton);
            info.append(actions);
          }
          if (paused) {
            const retryButton = document.createElement('button');
            retryButton.className = 'active-download-retry';
            retryButton.type = 'button';
            retryButton.textContent = youtubeCooldownActive ? `Retry ${retryCountdown(youtubeCooldownUntil)}` : 'Retry';
            retryButton.disabled = networkMode !== 'online' || youtubeCooldownActive;
            if (youtubeCooldownActive) retryButton.title = `YouTube is asking for sign-in. Retry after ${new Date(youtubeCooldownUntil).toLocaleTimeString()}.`;
            else if (retryButton.disabled) retryButton.title = 'Available when Online.';
            retryButton.addEventListener('click', async () => {
              retryButton.disabled = true;
              retryButton.textContent = 'Retrying…';
              try {
                const response = await fetch(`/api/downloads/${item.id}?retry=1`, { method: 'POST' });
                if (!response.ok) {
                  const result = await response.json();
                  if (response.status === 429) await refreshActiveDownloads();
                  throw new Error(result.error || 'Could not retry this download.');
                }
                await refreshActiveDownloads();
              } catch (error) {
                pausedSubtitle.textContent = error.message;
              } finally {
                retryButton.disabled = networkMode !== 'online' || youtubeCooldownActive;
                retryButton.textContent = youtubeCooldownActive ? `Retry ${retryCountdown(youtubeCooldownUntil)}` : 'Retry';
              }
            });
            info.append(retryButton);
          }
          row.append(thumb, info);
          list.append(row);
        });
        const showDownloadRow = item => !item.isTorrentPackEpisode || downloadsRouteVisible;
        renderRows(orderedRows.filter(showDownloadRow), activeDownloadsList);
        renderRows(orderedQueuedRows.filter(showDownloadRow), queuedDownloadsList, false, true);
        renderRows(orderedPausedRows.filter(showDownloadRow), pausedDownloadsList, true);
      }

      deletePausedDownloadsButton.addEventListener('click', async () => {
        const count = pausedDownloadsList.querySelectorAll('.active-download').length;
        if (!count) return;
        deletePausedDownloadsButton.disabled = true;
        try {
          const response = await fetch('/api/downloads/paused', { method: 'DELETE' });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not delete paused downloads.');
          await refreshActiveDownloads();
          setRecentDownloadsStatus('Paused downloads dismissed. Saved stubs were kept.');
        } catch (error) {
          watchApp.querySelector('#paused-downloads-subtitle').textContent = error.message;
        } finally {
          deletePausedDownloadsButton.disabled = false;
        }
      });

      function formatBytes(bytes) {
        const value = Math.max(0, Number(bytes) || 0);
        if (value < 1024) return `${value} B`;
        const units = ['KB', 'MB', 'GB', 'TB'];
        let size = value / 1024;
        let unit = units[0];
        for (let index = 1; size >= 1024 && index < units.length; index++) { size /= 1024; unit = units[index]; }
        return `${size.toFixed(size >= 100 ? 0 : 1)} ${unit}`;
      }

      async function pauseDownload(id, button) {
        button.disabled = true;
        button.title = 'Pausing download…';
        button.setAttribute('aria-label', button.title);
        try {
          const response = await fetch(`/api/downloads/${id}/pause`, { method: 'POST' });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not pause the download.');
          await refreshActiveDownloads();
        } catch (error) {
          button.disabled = false;
          button.title = error.message;
          button.setAttribute('aria-label', error.message);
        }
      }

      async function dismissQueuedDownload(id, button) {
        button.disabled = true;
        button.textContent = 'Removing…';
        try {
          const response = await fetch(`/api/downloads/${id}/dismiss`, { method: 'POST' });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not dismiss this queued download.');
          await refreshActiveDownloads();
        } catch (error) {
          button.disabled = false;
          button.textContent = 'Dismiss';
          button.title = error.message;
          button.setAttribute('aria-label', error.message);
          watchApp.querySelector('#downloads-subtitle').textContent = error.message;
        }
      }

      async function recoverStaleTorrentImport(item, button) {
        button.disabled = true;
        const originalLabel = button.textContent;
        button.textContent = item.localMediaAvailable ? 'Rechecking…' : 'Resuming…';
        try {
          const response = item.localMediaAvailable
            ? await fetch(`/api/downloads/${item.id}`, { method: 'POST' })
            : await fetch(`/api/torrents/${encodeURIComponent(item.torrentInfoHash)}/redownload`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ videoId: item.id, retryNow: true })
            });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not resume this torrent import.');
          await refreshActiveDownloads();
        } catch (error) {
          button.disabled = false;
          button.textContent = originalLabel;
          button.title = error.message;
          button.setAttribute('aria-label', error.message);
          watchApp.querySelector('#downloads-subtitle').textContent = error.message;
        }
      }

      async function finishDownload(id, button) {
        button.disabled = true;
        button.title = 'Stopping the current transfer…';
        button.setAttribute('aria-label', button.title);
        try {
          const response = await fetch(`/api/downloads/${id}/finish`, { method: 'POST' });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not finish and save this download.');
          button.title = result.stage || 'Stopping the current transfer…';
          button.setAttribute('aria-label', button.title);
          await refreshActiveDownloads();
        } catch (error) {
          button.disabled = false;
          button.title = error.message;
          button.setAttribute('aria-label', error.message);
        }
      }

      async function controlLiveCapture(id, action, button) {
        button.disabled = true;
        if (action === 'end') {
          button.title = 'Saving live capture…';
          button.setAttribute('aria-label', button.title);
        } else button.textContent = 'Discarding…';
        try {
          const response = await fetch(`/api/downloads/${id}/${action}`, { method: 'POST' });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not control the live capture.');
          await refreshActiveDownloads();
        } catch (error) {
          button.disabled = false;
          button.title = error.message;
          if (action === 'discard') button.textContent = 'Discard';
          button.setAttribute('aria-label', error.message);
        }
      }

      async function refreshActiveDownloads(background = false) {
        if (background && backgroundTrafficPaused()) return;
        try {
          const [activeResult, keptResult] = await Promise.allSettled([
            fetch(`/api/downloads/active?refresh=${Date.now()}`, { cache: 'no-store' }),
            fetch(`/api/downloads/kept-local?refresh=${Date.now()}`, { cache: 'no-store' })
          ]);
          if (background && backgroundTrafficPaused()) return;
          if (activeResult.status === 'rejected') throw activeResult.reason;
          if (!activeResult.value.ok) throw new Error('Could not load active downloads.');
          renderActiveDownloads(await activeResult.value.json());
          if (keptResult.status === 'fulfilled' && keptResult.value.ok) {
            try { renderKeptLocalMedia(await keptResult.value.json()); } catch {}
          }
        } catch (error) {
          activeDownloadsList.textContent = error.message || 'Active downloads could not be loaded.';
        }
      }

      function torrentActionButton({ label, icon, action, infoHash, episodeNumber, className = '' }) {
        const button = document.createElement('button');
        button.className = `torrent-episode-action ${className}`.trim();
        button.type = 'button';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.innerHTML = icon;
        button.addEventListener('click', () => submitTorrentPlan(infoHash, action, episodeNumber, button));
        return button;
      }

      function torrentUtilityButton({ label, icon, className = '', onClick }) {
        const button = document.createElement('button');
        button.className = `torrent-pack-action ${className}`.trim();
        button.type = 'button';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.innerHTML = icon;
        button.addEventListener('click', () => void onClick(button));
        return button;
      }

      function setTorrentPackMessage(packElement, message, isError = false) {
        if (!packElement) return;
        let element = packElement.querySelector('.torrent-pack-message');
        if (!element) {
          element = document.createElement('p');
          packElement.append(element);
        }
        element.className = `torrent-pack-message${isError ? ' is-error' : ''}`;
        element.textContent = message;
      }

      async function playTorrentPack(pack, button) {
        const packElement = button.closest('.torrent-pack');
        const episodes = (Array.isArray(pack.episodes) ? pack.episodes : []).filter(episode => episode.id && episode.state === 'saved');
        if (!episodes.length || button.disabled) return;
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        try {
          const response = await fetch('/api/downloads/play-group', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              groupKey: `torrent:${pack.infoHash}`,
              title: pack.title || pack.torrentName || 'Torrent collection',
              items: episodes.map(episode => ({ videoId: episode.id }))
            })
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok || !result.items?.length) throw new Error(result.error || 'No locally playable episodes were found.');
          const first = result.items[0];
          const target = new URL(`/watch/${encodeURIComponent(first.id)}`, location.origin);
          target.searchParams.set('yourtubePlaylist', result.playlistId);
          target.searchParams.set('yourtubePlaylistPosition', '0');
          target.searchParams.set('yourtubePlaylistLocal', '1');
          target.searchParams.set('yourtubePlaylistQueue', '1');
          target.searchParams.set('yourtubeQueueItem', String(first.queueItemId));
          window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
          navigateApp(`${target.pathname}${target.search}`);
        } catch (error) {
          setTorrentPackMessage(packElement, error.message || 'Could not start this torrent collection.', true);
          button.disabled = false;
          button.removeAttribute('aria-busy');
        }
      }

      async function deleteTorrentMedia(videoIds, button, packElement) {
        const ids = [...new Set(videoIds.filter(id => /^[A-Za-z0-9_-]{11}$/.test(String(id || ''))))];
        if (!ids.length || button.disabled) return;
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        try {
          const response = await fetch('/api/downloads/delete-group', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ videoIds: ids, removeFromQueue: true })
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'The local torrent media could not be removed.');
          if (Number(result.deleted) < 1) throw new Error('No local episode files could be removed. An episode may still be active.');
          window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
          await refreshTorrentAcquisition();
        } catch (error) {
          setTorrentPackMessage(packElement, error.message || 'The local torrent media could not be removed.', true);
          button.disabled = false;
          button.removeAttribute('aria-busy');
        }
      }

      async function removeTorrentCollection(pack, button) {
        const packElement = button.closest('.torrent-pack');
        if (!pack?.infoHash || pack.active || button.disabled) return;
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        try {
          const response = await fetch(`/api/torrents/${encodeURIComponent(pack.infoHash)}`, { method: 'DELETE' });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'This torrent collection could not be removed.');
          window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
          await refreshTorrentAcquisition();
        } catch (error) {
          setTorrentPackMessage(packElement, error.message || 'This torrent collection could not be removed.', true);
          button.disabled = false;
          button.removeAttribute('aria-busy');
        }
      }

      function playTorrentEpisode(episode) {
        if (!episode?.id || episode.state !== 'saved') return;
        navigateApp(`/watch/${encodeURIComponent(episode.id)}`);
      }

      async function submitTorrentPlan(infoHash, action, episodeNumber, button) {
        const pack = button.closest('.torrent-pack');
        button.disabled = true;
        try {
          const response = await fetch('/api/torrents/plan', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ infoHash, action, episodeNumber })
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not update this torrent pack.');
          await Promise.all([refreshActiveDownloads(), refreshTorrentAcquisition()]);
        } catch (error) {
          const message = pack?.querySelector('.torrent-pack-message') || document.createElement('p');
          message.className = 'torrent-pack-message is-error';
          message.textContent = error.message || 'Could not update this torrent pack.';
          if (!message.parentNode && pack) pack.append(message);
          button.disabled = false;
        }
      }

      async function redownloadTorrentPack(infoHash, button) {
        const pack = button.closest('.torrent-pack');
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        button.innerHTML = '<span class="small-spinner" aria-hidden="true"></span>';
        try {
          const response = await fetch(`/api/torrents/${encodeURIComponent(infoHash)}/redownload`, { method: 'POST' });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Could not queue this torrent again.');
          if (!result.queued) {
            const message = pack?.querySelector('.torrent-pack-message') || document.createElement('p');
            message.className = 'torrent-pack-message';
            message.textContent = result.message || 'All episodes are already available locally.';
            if (!message.parentNode && pack) pack.append(message);
            button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0 2 5.3"/><path d="M20 4v7h-7"/><path d="M12 8v8m0 0 3-3m-3 3-3-3"/></svg>';
            button.removeAttribute('aria-busy');
            return;
          }
          await refreshActiveDownloads();
        } catch (error) {
          const message = pack?.querySelector('.torrent-pack-message') || document.createElement('p');
          message.className = 'torrent-pack-message is-error';
          message.textContent = error.message || 'Could not queue this torrent again.';
          if (!message.parentNode && pack) pack.append(message);
          button.disabled = false;
          button.removeAttribute('aria-busy');
          button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0 2 5.3"/><path d="M20 4v7h-7"/><path d="M12 8v8m0 0 3-3m-3 3-3-3"/></svg>';
        }
      }

      function updateTorrentExcludedToggle(button, visible, count) {
        const label = `${visible ? 'Hide' : 'Show'} ${count} excluded ${count === 1 ? 'episode' : 'episodes'}`;
        button.title = label;
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-pressed', String(visible));
        button.innerHTML = visible
          ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-7 9.5-7 9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7Z"/><circle cx="12" cy="12" r="3"/></svg>'
          : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 3 18 18"/><path d="M10.6 5.2A10.8 10.8 0 0 1 12 5c6 0 9.5 7 9.5 7a16 16 0 0 1-3.1 3.8M6.2 6.3C3.9 8 2.5 12 2.5 12s3.5 7 9.5 7a9 9 0 0 0 3-.5"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
      }

      function renderTorrentCollections(collections) {
        const packs = Array.isArray(collections) ? collections : [];
        torrentAcquisitionSection.hidden = isDownloadsView || (!packs.length && !isHomeCinemaView);
        torrentAcquisitionList.replaceChildren();
        if (!packs.length && isHomeCinemaView) {
          const empty = document.createElement('div');
          empty.className = 'downloads-empty torrent-packs-empty';
          empty.textContent = 'No torrent collections yet. Add a .torrent file to your watched folder to start a collection.';
          torrentAcquisitionList.append(empty);
          return;
        }
        for (const pack of packs) {
          const card = document.createElement('article');
          card.className = 'torrent-pack';
          const header = document.createElement('header');
          header.className = 'torrent-pack-header';
          const mark = document.createElement('div');
          mark.className = 'torrent-pack-mark';
          mark.setAttribute('aria-hidden', 'true');
          mark.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5z"/><path d="M4 6h13M8 10h8M8 14h7M8 18h5"/></svg>';
          const titleBlock = document.createElement('div');
          const title = document.createElement('h3');
          title.className = 'torrent-pack-title';
          title.textContent = pack.title || pack.torrentName || 'Torrent collection';
          const summary = document.createElement('div');
          summary.className = 'torrent-pack-summary';
          const episodes = Array.isArray(pack.episodes) ? pack.episodes : [];
          const total = Math.max(Number(pack.episodeCount) || 0, episodes.length);
          const selectedCount = episodes.filter(episode => episode.included && episode.state !== 'saved').length;
          const savedCount = Number(pack.downloadedCount) || episodes.filter(episode => episode.state === 'saved').length;
          const summaryParts = [`${savedCount} of ${total} saved`, `${selectedCount} selected`];
          if (pack.state === 'cooldown' && pack.cooldownUntil && Date.parse(pack.cooldownUntil) > Date.now()) {
            summaryParts.push(`Selection closes in ${retryCountdown(pack.cooldownUntil)}`);
          } else if (pack.state === 'queued') {
            summaryParts.push('Queued');
          } else if (pack.paused || pack.state === 'paused') summaryParts.push('Paused');
          else if (pack.state === 'complete') summaryParts.push('Complete');
          if (Number(pack.torrentPayloadBytesTotal) > 0) {
            const payloadPercent = Math.max(0, Math.min(100, Number(pack.torrentPayloadProgress) || 0));
            const payloadState = String(pack.torrentPayloadState || '').toLowerCase();
            const payloadLabel = payloadState === 'complete' ? 'Torrent payload complete'
              : payloadState === 'downloading' ? `Torrent payload ${payloadPercent.toFixed(1)}% · downloading in qBittorrent`
                : payloadState === 'paused' ? `Torrent payload ${payloadPercent.toFixed(1)}% · paused in qBittorrent`
                  : payloadState === 'stalled' ? `Torrent payload ${payloadPercent.toFixed(1)}% · waiting for peers`
                    : `Torrent payload ${payloadPercent.toFixed(1)}%`;
            summaryParts.push(payloadLabel);
          }
          summary.textContent = summaryParts.join(' · ');
          titleBlock.append(title, summary);
          const groupActions = document.createElement('div');
          groupActions.className = 'torrent-pack-actions';
          const canControl = Boolean(pack.controlAvailable);
          const playableEpisodes = episodes.filter(episode => episode.id && episode.state === 'saved');
          const playAll = torrentUtilityButton({
            label: `Play all ${playableEpisodes.length} saved episodes`, className: 'primary',
            icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7z"/></svg>',
            onClick: button => playTorrentPack(pack, button)
          });
          playAll.disabled = !playableEpisodes.length;
          groupActions.append(playAll);
          const downloadAll = document.createElement('button');
          downloadAll.className = 'torrent-pack-action primary';
          downloadAll.type = 'button';
          downloadAll.title = 'Download all episodes';
          downloadAll.setAttribute('aria-label', downloadAll.title);
          downloadAll.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 17v3h14v-3"/></svg>';
          downloadAll.disabled = !canControl;
          downloadAll.addEventListener('click', () => submitTorrentPlan(pack.infoHash, 'download-all', undefined, downloadAll));
          groupActions.append(downloadAll);
          const pauseResume = document.createElement('button');
          pauseResume.className = 'torrent-pack-action';
          pauseResume.type = 'button';
          const isPaused = Boolean(pack.paused || pack.state === 'paused');
          const groupAction = isPaused ? 'resume-all' : 'pause-all';
          pauseResume.title = isPaused ? 'Resume all episodes' : 'Pause all episodes';
          pauseResume.setAttribute('aria-label', pauseResume.title);
          pauseResume.innerHTML = isPaused
            ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7z"/></svg>'
            : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14"/></svg>';
          pauseResume.disabled = !canControl;
          pauseResume.addEventListener('click', () => submitTorrentPlan(pack.infoHash, groupAction, undefined, pauseResume));
          groupActions.append(pauseResume);
          if (pack.redownloadAvailable) {
            const redownload = document.createElement('button');
            redownload.className = 'torrent-pack-action';
            redownload.type = 'button';
            redownload.title = Number(pack.missingCount) > 0
              ? `Redownload ${pack.missingCount} missing ${pack.missingCount === 1 ? 'episode' : 'episodes'}`
              : 'All episodes are already available locally';
            redownload.setAttribute('aria-label', redownload.title);
            redownload.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0 2 5.3"/><path d="M20 4v7h-7"/><path d="M12 8v8m0 0 3-3m-3 3-3-3"/></svg>';
            redownload.disabled = Boolean(pack.active) || Number(pack.missingCount) < 1;
            redownload.addEventListener('click', () => redownloadTorrentPack(pack.infoHash, redownload));
            groupActions.append(redownload);
          }
          const removeCollection = torrentUtilityButton({
            label: 'Remove entire torrent collection; keep metadata and subtitles', className: 'torrent-pack-remove',
            icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3"/></svg>',
            onClick: button => removeTorrentCollection(pack, button)
          });
          removeCollection.disabled = Boolean(pack.active);
          removeCollection.title = pack.active ? 'Wait for the active episode to finish before removing this collection' : removeCollection.title;
          removeCollection.setAttribute('aria-label', removeCollection.title);
          groupActions.append(removeCollection);
          header.append(mark, titleBlock, groupActions);
          card.append(header);

          if (pack.filelistId) {
            const metadata = pack.filelistMetadata && typeof pack.filelistMetadata === 'object' ? pack.filelistMetadata : {};
            const comments = Array.isArray(pack.filelistComments) ? pack.filelistComments : [];
            const enrichment = document.createElement('section');
            enrichment.className = `torrent-filelist-enrichment${metadata.poster ? ' has-poster' : ''}`;
            if (metadata.poster) {
              const poster = document.createElement('img');
              poster.className = 'torrent-filelist-poster';
              poster.src = metadata.poster;
              poster.alt = metadata.title ? `${metadata.title} artwork` : 'Torrent artwork from FileList';
              poster.loading = 'lazy';
              poster.decoding = 'async';
              poster.referrerPolicy = 'no-referrer';
              enrichment.append(poster);
            }
            const detailBlock = document.createElement('div');
            detailBlock.className = 'torrent-filelist-detail';
            const detailTopline = document.createElement('div');
            detailTopline.className = 'torrent-filelist-topline';
            const sourceBadge = document.createElement('span');
            sourceBadge.className = 'torrent-source-badge is-filelist';
            sourceBadge.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3.75h14v16.5H5zM8 8h8M8 12h8M8 16h5"/></svg><span>FileList</span>';
            detailTopline.append(sourceBadge);
            if (pack.filelistDetailsUrl) {
              const sourceLink = document.createElement('a');
              sourceLink.className = 'torrent-filelist-source-link';
              sourceLink.href = pack.filelistDetailsUrl;
              sourceLink.target = '_blank';
              sourceLink.rel = 'noopener noreferrer';
              sourceLink.textContent = 'Source page ↗';
              detailTopline.append(sourceLink);
            }
            {
              const refreshDetails = document.createElement('button');
              refreshDetails.className = 'torrent-pack-action torrent-filelist-refresh';
              refreshDetails.type = 'button';
              refreshDetails.title = pack.metadataStatus === 'needs-session'
                ? 'Retry FileList details with the saved signed-in session'
                : 'Refresh FileList details and comments';
              refreshDetails.setAttribute('aria-label', refreshDetails.title);
              refreshDetails.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4.5 10a7.5 7.5 0 0 1 13-3L20 12M4 17v-5h5m10.5 2a7.5 7.5 0 0 1-13 3L4 12"/></svg>';
              refreshDetails.addEventListener('click', async () => {
                refreshDetails.disabled = true;
                refreshDetails.title = 'Refreshing FileList details…';
                try {
                  const result = await fetch(`/api/torrents/collections/${encodeURIComponent(pack.infoHash)}/filelist/refresh`, { method: 'POST' });
                  const body = await result.json().catch(() => ({}));
                  if (!result.ok) throw new Error(body.error || 'FileList details could not be refreshed.');
                  refreshDetails.title = 'FileList details refresh queued';
                  setTimeout(() => refreshTorrentAcquisition(), 800);
                } catch (error) {
                  refreshDetails.title = String(error.message || 'Refresh failed');
                } finally {
                  refreshDetails.disabled = false;
                  refreshDetails.setAttribute('aria-label', refreshDetails.title);
                }
              });
              detailTopline.append(refreshDetails);
            }
            detailBlock.append(detailTopline);
            if (metadata.title && metadata.title !== pack.title) {
              const detailTitle = document.createElement('h4');
              detailTitle.className = 'torrent-filelist-title';
              detailTitle.textContent = metadata.title;
              detailBlock.append(detailTitle);
            }
            const facts = [metadata.category, metadata.releaseDate, metadata.size && `Pack · ${metadata.size}`,
              metadata.uploadedBy && `Uploaded by ${metadata.uploadedBy}`,
              metadata.uploadedAt && `Uploaded ${metadata.uploadedAt}`,
              Number(metadata.snatches) > 0 && `${metadata.snatches} snatches`,
              Number(metadata.seeders) > 0 && `${metadata.seeders} seeders`,
              Number(metadata.leechers) > 0 && `${metadata.leechers} leechers`].filter(Boolean);
            if (facts.length) {
              const factRow = document.createElement('div');
              factRow.className = 'torrent-filelist-facts';
              for (const fact of facts) {
                const factItem = document.createElement('span');
                factItem.textContent = fact;
                factRow.append(factItem);
              }
              detailBlock.append(factRow);
            }
            if (metadata.description) {
              const description = document.createElement('p');
              description.className = 'torrent-filelist-description';
              description.textContent = metadata.description;
              detailBlock.append(description);
            } else if (pack.metadataStatus !== 'ready') {
              const status = document.createElement('p');
              status.className = `torrent-filelist-status${pack.metadataStatus === 'needs-session' ? ' is-error' : ''}`;
              status.textContent = pack.metadataMessage || (pack.metadataStatus === 'needs-session'
                ? 'Sign in to FileList to load collection details and comments.'
                : 'Loading artwork, collection details, and comments from FileList.');
              detailBlock.append(status);
            }
            const commentsDisclosure = document.createElement('details');
            commentsDisclosure.className = 'torrent-filelist-comments';
            commentsDisclosure.open = expandedFilelistComments.has(pack.infoHash);
            commentsDisclosure.addEventListener('toggle', () => {
              if (commentsDisclosure.open) expandedFilelistComments.add(pack.infoHash);
              else expandedFilelistComments.delete(pack.infoHash);
            });
            const commentsSummary = document.createElement('summary');
            commentsSummary.textContent = `FileList comments · ${comments.length}${pack.commentsVersion ? ` · snapshot ${pack.commentsVersion}` : ''}`;
            commentsDisclosure.append(commentsSummary);
            if (comments.length) {
              const commentList = document.createElement('div');
              commentList.className = 'torrent-filelist-comment-list';
              for (const comment of comments) {
                const commentArticle = document.createElement('article');
                commentArticle.className = 'torrent-filelist-comment';
                const commentHeader = document.createElement('div');
                commentHeader.className = 'torrent-filelist-comment-header';
                const author = document.createElement('strong');
                author.textContent = comment.author || 'FileList member';
                const posted = document.createElement('time');
                posted.textContent = comment.postedAt || '';
                commentHeader.append(author, posted);
                const commentText = document.createElement('p');
                commentText.textContent = comment.text || '';
                commentArticle.append(commentHeader, commentText);
                commentList.append(commentArticle);
              }
              commentsDisclosure.append(commentList);
            } else {
              const emptyComments = document.createElement('p');
              emptyComments.className = 'torrent-filelist-status';
              emptyComments.textContent = pack.commentsMessage || (pack.commentsStatus === 'ready'
                ? 'No comments were visible on the latest FileList capture.'
                : 'Comments will appear here when the FileList page is captured.');
              commentsDisclosure.append(emptyComments);
            }
            if (pack.commentsTruncated) {
              const truncated = document.createElement('p');
              truncated.className = 'torrent-filelist-status';
              truncated.textContent = 'Showing the comments visible in the captured page. More may be available on FileList.';
              commentsDisclosure.append(truncated);
            }
            detailBlock.append(commentsDisclosure);
            const provenance = document.createElement('div');
            provenance.className = 'torrent-filelist-provenance';
            const updated = pack.commentsUpdatedAt || pack.metadataUpdatedAt;
            provenance.textContent = [
              pack.metadataVersion ? `Details v${pack.metadataVersion}` : '',
              updated ? `Captured ${new Date(updated).toLocaleString()}` : '',
              'Saved locally'
            ].filter(Boolean).join(' · ');
            detailBlock.append(provenance);
            enrichment.append(detailBlock);
            card.append(enrichment);
          }

          const isExcludedFromPack = episode => episode.included === false
            || String(episode.state || '').toLowerCase() === 'excluded';
          const excludedCount = episodes.filter(isExcludedFromPack).length;
          const showExcluded = visibleExcludedTorrentPacks.has(pack.infoHash);
          let excludedToggle = null;
          if (excludedCount) {
            const toggleRow = document.createElement('div');
            toggleRow.className = 'torrent-excluded-toggle-row';
            excludedToggle = document.createElement('button');
            excludedToggle.className = 'torrent-excluded-toggle';
            excludedToggle.type = 'button';
            updateTorrentExcludedToggle(excludedToggle, showExcluded, excludedCount);
            toggleRow.append(excludedToggle);
            card.append(toggleRow);
          }

          const episodeList = document.createElement('div');
          episodeList.className = 'torrent-episode-list';
          const excludedRows = [];
          for (const episode of episodes) {
            const number = Number(episode.number) || 0;
            const state = String(episode.state || 'queued').toLowerCase();
            const row = document.createElement('div');
            row.className = `torrent-episode is-${state}`;
            const excludedFromPack = isExcludedFromPack(episode);
            if (excludedFromPack) {
              row.hidden = !showExcluded;
              row.classList.add('is-excluded-from-pack');
              excludedRows.push(row);
            }
            const copy = document.createElement('div');
            copy.className = 'torrent-episode-copy';
            const episodeNumber = document.createElement('span');
            episodeNumber.className = 'torrent-episode-number';
            episodeNumber.textContent = String(number).padStart(2, '0');
            episodeNumber.setAttribute('aria-label', `Episode ${number}`);
            const localActions = document.createElement('span');
            localActions.className = 'torrent-episode-local-actions';
            const canPlayEpisode = Boolean(episode.id) && state === 'saved';
            const playEpisode = torrentUtilityButton({
              label: `Play episode ${number}`,
              icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7z"/></svg>',
              onClick: () => playTorrentEpisode(episode)
            });
            playEpisode.className = 'torrent-episode-action';
            playEpisode.disabled = !canPlayEpisode;
            const deleteEpisode = torrentUtilityButton({
              label: `Delete local file for episode ${number}`,
              icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3"/></svg>',
              onClick: button => deleteTorrentMedia([episode.id], button, card)
            });
            deleteEpisode.className = 'torrent-episode-action torrent-episode-delete';
            deleteEpisode.disabled = !canPlayEpisode;
            localActions.append(playEpisode, deleteEpisode);
            const text = document.createElement('div');
            text.style.minWidth = '0';
            const episodeTitle = document.createElement('div');
            episodeTitle.className = 'torrent-episode-title';
            episodeTitle.textContent = episode.title || episode.path || `Episode ${number}`;
            episodeTitle.title = episode.path || episode.title || '';
            const meta = document.createElement('div');
            meta.className = 'torrent-episode-meta';
            const stateLabel = document.createElement('span');
            stateLabel.className = 'torrent-episode-state';
            const labels = {
              queued: episode.included ? 'Selected · queued' : 'Excluded',
              cooldown: episode.included ? 'Selected · queued' : 'Excluded',
              connecting: 'Connecting to peers', preparing: 'Starting torrent', restarting: 'Reconnecting', stale: 'Progress delayed',
              downloading: 'Downloading', verifying: 'Preparing locally', saved: 'Saved locally',
              excluded: 'Excluded', paused: 'Paused', stalled: 'Waiting for peers'
            };
            stateLabel.textContent = excludedFromPack && state === 'saved'
              ? 'Saved locally · excluded from acquisition'
              : labels[state] || (episode.included ? 'Selected · queued' : 'Excluded');
            meta.append(stateLabel);
            if (Number(episode.fileSizeBytes) > 0) {
              const size = document.createElement('span');
              size.textContent = formatBytes(episode.fileSizeBytes);
              meta.append(size);
            }
            if (state === 'downloading' && Number(pack.downloadSpeed) > 0) {
              const speed = document.createElement('span');
              speed.textContent = `${formatBytes(pack.downloadSpeed)}/s`;
              meta.append(speed);
            }
            const torrentPayloadProgress = Number(episode.torrentPayloadProgress);
            const torrentPayloadState = String(episode.torrentPayloadState || '').toLowerCase();
            if (torrentPayloadProgress > 0 && (torrentPayloadProgress < 100 || state !== 'saved')) {
              const payloadState = document.createElement('span');
              payloadState.className = 'torrent-episode-payload-state';
              const payloadActivity = torrentPayloadState === 'downloading' ? ' · downloading in qBittorrent'
                : torrentPayloadState === 'paused' ? ' · paused in qBittorrent'
                  : torrentPayloadState === 'stalled' ? ' · waiting for peers'
                    : torrentPayloadState === 'unselected' ? ' · not selected in qBittorrent'
                      : torrentPayloadState === 'complete' ? ' · complete in qBittorrent' : '';
              payloadState.textContent = `Torrent file ${torrentPayloadProgress.toFixed(1)}%${payloadActivity}`;
              meta.append(payloadState);
            }
            text.append(episodeTitle, meta);
            copy.append(episodeNumber, localActions, text);
            row.append(copy);

            const actions = document.createElement('div');
            actions.className = 'torrent-episode-actions';
            const episodeDone = state === 'saved';
            const onlyThis = torrentActionButton({
              label: 'Download only this episode', infoHash: pack.infoHash, episodeNumber: number,
              action: 'download-only', className: 'primary',
              icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 17v3h14v-3"/><path d="M9 20h6"/></svg>'
            });
            const thisFirst = torrentActionButton({
              label: 'Download this episode first', infoHash: pack.infoHash, episodeNumber: number,
              action: 'download-first',
              icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V7m0 0-4 4m4-4 4 4M5 4h14"/></svg>'
            });
            const exclude = torrentActionButton({
              label: 'Exclude this episode', infoHash: pack.infoHash, episodeNumber: number,
              action: 'exclude-episode', className: 'exclude',
              icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>'
            });
            for (const button of [onlyThis, thisFirst, exclude]) button.disabled = !canControl || episodeDone;
            actions.append(onlyThis, thisFirst, exclude);
            row.append(actions);

            const indeterminate = ['connecting', 'preparing', 'restarting', 'stale', 'verifying'].includes(state);
            const showProgress = ['connecting', 'preparing', 'restarting', 'stale', 'downloading', 'verifying', 'saved'].includes(state);
            const progress = document.createElement('div');
            progress.className = `torrent-episode-progress${indeterminate ? ' indeterminate' : ''}`;
            progress.hidden = !showProgress;
            if (state === 'saved') {
              progress.setAttribute('role', 'progressbar');
              progress.setAttribute('aria-label', `Episode ${number} saved`);
              progress.setAttribute('aria-valuemin', '0');
              progress.setAttribute('aria-valuemax', '100');
              progress.setAttribute('aria-valuenow', '100');
            } else if (state === 'downloading') {
              progress.setAttribute('role', 'progressbar');
              progress.setAttribute('aria-label', `Episode ${number} download progress`);
              progress.setAttribute('aria-valuemin', '0');
              progress.setAttribute('aria-valuemax', '100');
              progress.setAttribute('aria-valuenow', String(Math.round(Number(episode.progress) || 0)));
            } else if (indeterminate) progress.setAttribute('aria-valuetext', labels[state] || 'Working on this episode');
            const progressFill = document.createElement('div');
            progressFill.className = 'torrent-episode-progress-fill';
            progressFill.style.width = `${state === 'saved' ? 100 : Math.max(0, Math.min(100, Number(episode.progress) || 0))}%`;
            progress.append(progressFill);
            row.append(progress);
            if (torrentPayloadProgress > 0 && (torrentPayloadProgress < 100 || state !== 'saved')) {
              const payloadProgress = document.createElement('div');
              payloadProgress.className = 'torrent-episode-progress torrent-episode-payload-progress';
              payloadProgress.setAttribute('role', 'progressbar');
              payloadProgress.setAttribute('aria-label', `Episode ${number} torrent payload progress`);
              payloadProgress.setAttribute('aria-valuemin', '0');
              payloadProgress.setAttribute('aria-valuemax', '100');
              payloadProgress.setAttribute('aria-valuenow', String(Math.round(torrentPayloadProgress)));
              const payloadFill = document.createElement('div');
              payloadFill.className = 'torrent-episode-progress-fill';
              payloadFill.style.width = `${Math.max(0, Math.min(100, torrentPayloadProgress))}%`;
              payloadProgress.append(payloadFill);
              row.append(payloadProgress);
            }
            episodeList.append(row);
          }
          if (excludedToggle) {
            excludedToggle.addEventListener('click', () => {
              const shouldShow = !visibleExcludedTorrentPacks.has(pack.infoHash);
              if (shouldShow) visibleExcludedTorrentPacks.add(pack.infoHash);
              else visibleExcludedTorrentPacks.delete(pack.infoHash);
              excludedRows.forEach(row => { row.hidden = !shouldShow; });
              updateTorrentExcludedToggle(excludedToggle, shouldShow, excludedCount);
            });
          }
          card.append(episodeList);
          if (pack.active && (pack.stage || pack.totalBytes > 0 || pack.message)) {
            const message = document.createElement('p');
            message.className = 'torrent-pack-message';
            const details = [pack.stage || 'Acquiring torrent'];
            if (Number(pack.totalBytes) > 0) details.push(`${formatBytes(pack.bytesDone)} of ${formatBytes(pack.totalBytes)}`);
            if (Number(pack.peerCount) > 0) details.push(`${pack.peerCount} ${pack.peerCount === 1 ? 'peer' : 'peers'}`);
            if (Number(pack.downloadSpeed) > 0) details.push(`${formatBytes(pack.downloadSpeed)}/s`);
            message.textContent = [details.join(' · '), pack.message].filter(Boolean).join(' — ');
            card.append(message);
          } else if (pack.workerMessage) {
            const message = document.createElement('p');
            message.className = 'torrent-pack-message';
            message.textContent = pack.workerMessage;
            card.append(message);
          }
          torrentAcquisitionList.append(card);
        }
      }

      async function refreshTorrentAcquisition() {
        try {
          const response = await fetch(`/api/torrents/collections?refresh=${Date.now()}`, { cache: 'no-store' });
          if (!response.ok) throw new Error('Torrent pack progress is temporarily unavailable.');
          renderTorrentCollections(await response.json());
        } catch {
          torrentAcquisitionSection.hidden = !isHomeCinemaView;
          if (isHomeCinemaView) {
            torrentAcquisitionList.replaceChildren();
            const message = document.createElement('div');
            message.className = 'downloads-empty';
            message.textContent = 'Torrent collections are temporarily unavailable.';
            torrentAcquisitionList.append(message);
          }
        }
      }

      function setFilelistSearchStatus(message, isError = false) {
        if (!filelistSearchStatus) return;
        filelistSearchStatus.textContent = message || '';
        filelistSearchStatus.classList.toggle('is-error', Boolean(isError));
      }

      filelistSigninButton?.addEventListener('click', () => {
        filelistSigninButton.disabled = true;
        setFilelistSearchStatus('Opening FileList sign-in…');
        window.postMessage({ type: 'yourtube:filelist-signin' }, location.origin);
        setTimeout(() => { if (filelistSigninButton.isConnected) filelistSigninButton.disabled = false; }, 10_000);
      });

      window.addEventListener('message', event => {
        if (event.source !== window || event.origin !== location.origin || event.data?.type !== 'yourtube:filelist-signin-state') return;
        const { state, error } = event.data;
        if (filelistSigninButton) filelistSigninButton.disabled = false;
        if (state === 'saved') {
          void refreshFilelistSettings().then(() => setFilelistSearchStatus('FileList session saved. Search to confirm it is still accepted.'));
        } else if (state === 'error') {
          setFilelistSearchStatus(error || 'FileList sign-in could not be saved.', true);
        } else if (state === 'waiting') {
          setFilelistSearchStatus(error || 'Finish signing in to FileList in the browser tab.');
        } else if (state === 'opened') {
          setFilelistSearchStatus(error || 'Sign in to FileList in the tab that just opened.');
        } else if (state === 'permission') {
          setFilelistSearchStatus(error || 'Confirm FileList access in the tab that just opened.');
        } else if (state === 'cancelled') {
          setFilelistSearchStatus(error || 'FileList sign-in was cancelled.');
        }
      });

      async function refreshFilelistSettings() {
        if (!filelistSearchForm || !filelistSearchSubmit) return;
        try {
          const response = await fetch('/api/torrents/filelist/status', { cache: 'no-store' });
          const status = await response.json();
          if (!response.ok) throw new Error(status.error || 'FileList settings could not be loaded.');
          const configured = Boolean(status.configured);
          filelistSearchConfigured = configured;
          filelistSearchInput.disabled = !configured;
          filelistSearchSubmit.disabled = !configured;
          setFilelistSearchStatus(configured
            ? 'FileList session saved. A search will confirm whether it is still accepted.'
            : 'Use “Sign in here” to connect FileList and enable search.');
        } catch (error) {
          filelistSearchConfigured = false;
          filelistSearchInput.disabled = true;
          filelistSearchSubmit.disabled = true;
          setFilelistSearchStatus(error.message || 'FileList settings could not be loaded.', true);
        }
      }

      function renderFilelistResults(results) {
        filelistSearchResults.replaceChildren();
        if (!results.length) {
          const empty = document.createElement('li');
          empty.className = 'filelist-search-status';
          empty.textContent = 'No matching torrents found.';
          filelistSearchResults.append(empty);
          return;
        }
        for (const result of results) {
          const item = document.createElement('li');
          item.className = 'filelist-search-result';
          const title = document.createElement('span');
          title.className = 'filelist-search-result-title';
          title.textContent = result.title;
          title.title = result.title;
          const queue = document.createElement('button');
          queue.type = 'button';
          queue.className = 'filelist-result-queue';
          queue.textContent = filelistQueuedIds.has(result.id) ? 'Queued' : 'Queue torrent';
          queue.disabled = filelistQueuedIds.has(result.id);
          if (queue.disabled) queue.classList.add('filelist-search-result-queued');
          queue.addEventListener('click', async () => {
            queue.disabled = true;
            queue.textContent = 'Queuing…';
            try {
              const response = await fetch('/api/torrents/filelist/queue', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: result.id })
              });
              const payload = await response.json();
              if (!response.ok) throw new Error(payload.error || 'This torrent could not be queued.');
              filelistQueuedIds.add(result.id);
              queue.classList.add('filelist-search-result-queued');
              queue.textContent = payload.alreadyQueued ? 'Already queued' : 'Queued';
              setFilelistSearchStatus(`${payload.torrentName || result.title} added to Home Cinema · ${payload.videoCount} video${payload.videoCount === 1 ? '' : 's'}.`);
              void refreshTorrentAcquisition();
            } catch (error) {
              queue.disabled = false;
              queue.textContent = 'Queue torrent';
              setFilelistSearchStatus(error.message || 'This torrent could not be queued.', true);
            }
          });
          item.append(title, queue);
          filelistSearchResults.append(item);
        }
      }

      filelistSearchForm?.addEventListener('submit', async event => {
        event.preventDefault();
        const query = String(filelistSearchInput?.value || '').trim();
        if (query.length < 2) return;
        const requestId = ++filelistSearchRequestId;
        filelistSearchSubmit.disabled = true;
        filelistSearchSubmit.textContent = 'Searching…';
        filelistSearchResults.replaceChildren();
        setFilelistSearchStatus('Searching FileList…');
        try {
          const response = await fetch('/api/torrents/filelist/search', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ query })
          });
          const payload = await response.json();
          if (!response.ok) throw new Error(payload.error || 'FileList search failed.');
          if (requestId !== filelistSearchRequestId) return;
          renderFilelistResults(Array.isArray(payload.results) ? payload.results : []);
          setFilelistSearchStatus(`${payload.count || 0} result${payload.count === 1 ? '' : 's'} for “${payload.query || query}”.`);
        } catch (error) {
          if (requestId !== filelistSearchRequestId) return;
          setFilelistSearchStatus(error.message || 'FileList search failed.', true);
        } finally {
          if (requestId === filelistSearchRequestId) {
            filelistSearchSubmit.disabled = !filelistSearchConfigured;
            filelistSearchSubmit.textContent = 'Search';
          }
        }
      });

      function recentDownloadAge(value) {
        const timestamp = Date.parse(value || '');
        if (!Number.isFinite(timestamp)) return 'Recently added';
        const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
        if (minutes < 1) return 'Just now';
        if (minutes < 60) return `${minutes}m ago`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `${hours}h ago`;
        const days = Math.floor(hours / 24);
        return days < 7 ? `${days}d ago` : new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(timestamp);
      }

      function setRecentDownloadsStatus(message, isError = false) {
        clearTimeout(recentDownloadsStatusTimer);
        window.yourtubeNoticeCountdown?.clear(recentDownloadsStatus);
        recentDownloadsStatus.textContent = message || '';
        recentDownloadsStatus.classList.toggle('is-error', Boolean(isError));
        if (!message) return;
        const expected = String(message);
        window.yourtubeNoticeCountdown?.start(recentDownloadsStatus, isError ? 9000 : 5500);
        recentDownloadsStatusTimer = setTimeout(() => {
          if (recentDownloadsStatus.textContent === expected) {
            recentDownloadsStatus.textContent = '';
            window.yourtubeNoticeCountdown?.clear(recentDownloadsStatus);
          }
        }, isError ? 9000 : 5500);
      }

      function renderRecentDownloads(rows, kind) {
        const isShorts = kind === 'shorts';
        const section = isShorts ? recentShortsSection : recentDownloadsSection;
        const carousel = isShorts ? recentShortsCarousel : recentDownloadCarousel;
        const items = (Array.isArray(rows) ? rows : []).filter(item =>
          /^[A-Za-z0-9_-]{11}$/.test(String(item.id || '')) && (item.kind === 'short') === isShorts
        ).slice(0, 12);
        const signature = JSON.stringify(items.map(item => [item.id, item.title, item.channel, item.thumbnail, item.duration, item.acquiredAt]));
        if (signature === recentDownloadsSignatures[kind]) {
          carousel.querySelectorAll('[data-recent-acquired-at]').forEach(age => { age.textContent = recentDownloadAge(age.dataset.recentAcquiredAt); });
          section.hidden = !items.length;
          return;
        }
        recentDownloadsSignatures[kind] = signature;
        carousel.replaceChildren();
        section.hidden = !items.length;
        for (const item of items) {
          const id = String(item.id);
          const card = document.createElement('article');
          card.className = 'recent-download-card';
          card.dataset.mediaKind = isShorts ? 'short' : 'video';
          const thumb = document.createElement('div');
          thumb.className = 'recent-download-thumb';
          const image = document.createElement('img');
          image.alt = '';
          image.loading = 'lazy';
          image.referrerPolicy = 'no-referrer';
          image.src = item.thumbnail || '/image-placeholder.svg';
          attachThumbnailFallback(image, item);
          thumb.append(image);
          const durationSeconds = durationInSeconds(item.duration);
          if (durationSeconds) {
            const duration = document.createElement('span');
            duration.className = 'recent-download-duration';
            duration.textContent = formatTime(durationSeconds);
            thumb.append(duration);
          }
          const actions = document.createElement('div');
          actions.className = 'recent-download-actions';
          const makeAction = (label, icon, className, handler, disabled = false) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `recent-download-action${className ? ` ${className}` : ''}`;
            button.title = label;
            button.setAttribute('aria-label', `${label}: ${item.title || id}`);
            button.innerHTML = icon;
            button.disabled = disabled;
            button.addEventListener('click', event => { event.stopPropagation(); void handler(button); });
            return button;
          };
          const playPath = isShorts ? `/shorts/${encodeURIComponent(id)}` : `/watch/${encodeURIComponent(id)}`;
          const playButton = makeAction('Play locally', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10-6.5z"/></svg>', 'play', () => navigateApp(playPath));
          actions.append(playButton);
          if (!isShorts) {
            const queued = readPlaybackQueue().some(queuedItem => queuedItem.id === id);
            const queueButton = makeAction(queued ? 'Already in Up next' : 'Add to Up next', queued
              ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>'
              : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>', '', async button => {
              button.disabled = true;
              button.dataset.recentQueueBusy = 'true';
              button.title = 'Adding to Up next…';
              try {
                const response = await fetch('/api/queue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: id }) });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(result.error || 'Could not add this video to Up next.');
                const alreadyQueued = Boolean(result.alreadyQueued);
                button.title = alreadyQueued ? 'Already in Up next' : 'Added to Up next';
                button.setAttribute('aria-label', `${button.title}: ${item.title || id}`);
                button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>';
                delete button.dataset.recentQueueBusy;
                setRecentDownloadsStatus(`${alreadyQueued ? 'Already in Up next' : 'Added to Up next'} · ${item.title || id}`);
                window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
              } catch (error) {
                delete button.dataset.recentQueueBusy;
                button.disabled = false;
                button.title = error.message || 'Could not add this video to Up next.';
                button.setAttribute('aria-label', button.title);
                setRecentDownloadsStatus(button.title, true);
              }
            }, queued);
            queueButton.dataset.recentQueueId = id;
            const playlistButton = makeAction('Add to playlist', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h12M4 11h12M4 16h8M19 13v8m-4-4h8"/></svg>', '', () => openRecentPlaylistDialog(item));
            actions.append(queueButton, playlistButton);
          }
          thumb.append(actions);
          const copy = document.createElement('div');
          copy.className = 'recent-download-card-copy';
          const heading = document.createElement('h3');
          heading.className = 'recent-download-card-title';
          heading.textContent = item.title || id;
          const meta = document.createElement('div');
          meta.className = 'recent-download-card-meta';
          const author = document.createElement('span');
          author.className = 'recent-download-card-channel';
          author.textContent = item.channel || 'Channel unavailable';
          const age = document.createElement('span');
          age.className = 'recent-download-card-age';
          age.textContent = recentDownloadAge(item.lastAcquiredAt || item.acquiredAt);
          age.dataset.recentAcquiredAt = item.lastAcquiredAt || item.acquiredAt || '';
          meta.append(author, age);
          copy.append(heading, meta);
          card.append(thumb, copy);
          carousel.append(card);
        }
      }

      function syncRecentDownloadQueueButtons() {
        recentDownloadCarousel.querySelectorAll('[data-recent-queue-id]').forEach(button => {
          if (button.dataset.recentQueueBusy === 'true') return;
          const id = button.dataset.recentQueueId;
          const queued = readPlaybackQueue().some(item => item.id === id);
          button.disabled = queued;
          button.title = queued ? 'Already in Up next' : 'Add to Up next';
          button.setAttribute('aria-label', `${button.title}: ${button.closest('.recent-download-card')?.querySelector('.recent-download-card-title')?.textContent || id}`);
          button.innerHTML = queued
            ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>'
            : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
        });
      }

      async function refreshRecentDownloads(background = false) {
        if (background && backgroundTrafficPaused()) return;
        const request = ++recentDownloadsRequest;
        try {
          const response = await fetch(`/api/downloads/recent?kind=split&refresh=${Date.now()}`, { cache: 'no-store' });
          if (background && backgroundTrafficPaused()) return;
          if (!response.ok) return;
          const recent = await response.json();
          if (request === recentDownloadsRequest) {
            renderRecentDownloads(recent.videos, 'videos');
            renderRecentDownloads(recent.shorts, 'shorts');
          }
        } catch {}
      }

      async function openRecentPlaylistDialog(video) {
        recentPlaylistTarget = video;
        recentPlaylistDialogTitle.textContent = 'Add to a playlist';
        recentPlaylistDialogCopy.textContent = video.title || video.id;
        recentPlaylistDialogStatus.textContent = '';
        recentPlaylistDialogStatus.classList.remove('is-error');
        recentPlaylistOptions.textContent = 'Loading your playlists…';
        recentPlaylistCreateTitle.value = '';
        if (typeof recentPlaylistDialog.showModal === 'function') recentPlaylistDialog.showModal();
        else recentPlaylistDialog.setAttribute('open', '');
        try {
          const response = await fetch(`/api/playlists?refresh=${Date.now()}`, { cache: 'no-store' });
          const rows = await response.json().catch(() => []);
          if (!response.ok) throw new Error(rows.error || 'Could not load your playlists.');
          if (recentPlaylistTarget !== video || !recentPlaylistDialog.open) return;
          const playlists = (Array.isArray(rows) ? rows : []).filter(playlist => playlist.source === 'local' && !['daily-mix', 'smart'].includes(playlist.kind));
          recentPlaylistOptions.replaceChildren();
          if (!playlists.length) {
            const empty = document.createElement('div');
            empty.className = 'recent-playlist-dialog-copy';
            empty.textContent = 'No saved playlists yet. Create one below.';
            recentPlaylistOptions.append(empty);
          }
          for (const playlist of playlists) {
            const option = document.createElement('button');
            option.type = 'button';
            option.className = 'recent-playlist-option';
            const icon = document.createElement('span');
            icon.className = 'recent-playlist-option-icon';
            icon.textContent = playlist.kind === 'watch-later' ? '◷' : '▤';
            const copy = document.createElement('span');
            copy.className = 'recent-playlist-option-copy';
            const name = document.createElement('strong');
            name.textContent = playlist.title || 'Untitled playlist';
            const count = document.createElement('small');
            const capturedCount = Number(playlist.capturedCount) || 0;
            count.textContent = `${capturedCount} ${capturedCount === 1 ? 'video' : 'videos'}`;
            copy.append(name, count);
            option.append(icon, copy);
            option.addEventListener('click', () => { void addRecentVideoToPlaylist(video, playlist); });
            recentPlaylistOptions.append(option);
          }
        } catch (error) {
          recentPlaylistOptions.textContent = error.message || 'Could not load your playlists.';
          recentPlaylistDialogStatus.textContent = 'You can still create a new playlist below.';
        }
      }

      async function addRecentVideoToPlaylist(video, playlist) {
        if (recentPlaylistSaving) return;
        recentPlaylistSaving = true;
        recentPlaylistDialogStatus.textContent = `Adding to ${playlist.title}…`;
        recentPlaylistOptions.querySelectorAll('button').forEach(button => { button.disabled = true; });
        recentPlaylistCreateForm.querySelector('button[type="submit"]').disabled = true;
        try {
          const response = await fetch(`/api/playlists/${encodeURIComponent(playlist.id)}/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: video.id }) });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'Could not add this video to the playlist.');
          const message = `Added to ${playlist.title}.`;
          setRecentDownloadsStatus(message);
          recentPlaylistDialog.close();
          recentPlaylistTarget = null;
        } catch (error) {
          recentPlaylistDialogStatus.textContent = error.message || 'Could not add this video to the playlist.';
          recentPlaylistDialogStatus.classList.add('is-error');
          recentPlaylistOptions.querySelectorAll('button').forEach(button => { button.disabled = false; });
        } finally {
          recentPlaylistSaving = false;
          recentPlaylistCreateForm.querySelector('button[type="submit"]').disabled = false;
        }
      }

      recentPlaylistDialog.querySelector('[data-close-recent-playlist]')?.addEventListener('click', () => recentPlaylistDialog.close());
      recentPlaylistDialog.addEventListener('close', () => { recentPlaylistTarget = null; });
      recentPlaylistDialog.addEventListener('click', event => { if (event.target === recentPlaylistDialog) recentPlaylistDialog.close(); });
      recentPlaylistCreateForm.addEventListener('submit', async event => {
        event.preventDefault();
        const video = recentPlaylistTarget;
        const playlistName = recentPlaylistCreateTitle.value.trim();
        if (!video || !playlistName || recentPlaylistSaving) return;
        recentPlaylistSaving = true;
        const submit = recentPlaylistCreateForm.querySelector('button[type="submit"]');
        submit.disabled = true;
        submit.textContent = 'Creating…';
        recentPlaylistDialogStatus.textContent = 'Creating playlist and adding video…';
        try {
          const createResponse = await fetch('/api/playlists', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: playlistName }) });
          const playlist = await createResponse.json().catch(() => ({}));
          if (!createResponse.ok) throw new Error(playlist.error || 'Could not create the playlist.');
          const addResponse = await fetch(`/api/playlists/${encodeURIComponent(playlist.id)}/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: video.id }) });
          const added = await addResponse.json().catch(() => ({}));
          if (!addResponse.ok) throw new Error(added.error || 'Playlist was created, but the video could not be added.');
          setRecentDownloadsStatus(`Added to ${playlist.title}.`);
          recentPlaylistDialog.close();
          recentPlaylistTarget = null;
        } catch (error) {
          recentPlaylistDialogStatus.textContent = error.message || 'Could not create the playlist.';
          recentPlaylistDialogStatus.classList.add('is-error');
        } finally {
          recentPlaylistSaving = false;
          submit.disabled = false;
          submit.textContent = 'Create & add';
        }
      });

      function getCommentHandle(comment) {
        const candidates = [comment?.authorUrl, comment?.author, comment?.authorId];
        for (const candidate of candidates) {
          const value = String(candidate || '').trim();
          const match = value.match(/(?:^|\/)@([a-z0-9._-]+)/i);
          if (match) return match[1].toLocaleLowerCase();
        }
        return '';
      }

      function leadingCommentMention(comment) {
        const match = String(comment?.text || '').match(/^\s*(?:[\u200e\u200f])?@([a-z0-9._-]+)(?=$|[\s,:;.!?])/i);
        return match ? match[1].toLocaleLowerCase() : '';
      }

      function getCommentDepth(entry) {
        let depth = 0;
        let parent = entry.parent;
        while (parent && depth < 50) {
          depth += 1;
          parent = parent.parent;
        }
        return depth;
      }

      function wouldCreateCommentCycle(entry, candidate) {
        let current = candidate;
        let steps = 0;
        while (current && steps < 50) {
          if (current === entry) return true;
          current = current.parent;
          steps += 1;
        }
        return steps >= 50;
      }

      function buildCommentThreads(comments, { allowMentionRefinement = true, xRootId = '' } = {}) {
        const entries = comments.map((comment, index) => ({
          comment,
          index,
          handle: getCommentHandle(comment),
          mention: leadingCommentMention(comment),
          parentId: String(comment?.parent || '').trim(),
          parent: null,
          children: []
        }));
        const byId = new Map();
        for (const entry of entries) {
          const id = String(entry.comment?.id || '').trim();
          if (id && !byId.has(id)) byId.set(id, entry);
        }

        for (const entry of entries) {
          const parentId = entry.parentId;
          const explicitParent = parentId && parentId.toLowerCase() !== 'root' ? byId.get(parentId) : null;
          if (explicitParent && explicitParent !== entry && !wouldCreateCommentCycle(entry, explicitParent)) entry.parent = explicitParent;
        }
        if (xRootId) {
          const inferred = window.yourtubeXCommentParents?.inferParents(comments, xRootId) || new Map();
          for (const entry of entries) {
            const parent = byId.get(inferred.get(String(entry.comment?.id || '')));
            if (parent && parent !== entry && !wouldCreateCommentCycle(entry, parent)) {
              entry.parent = parent;
              entry.inferredParent = true;
            }
          }
        }

        const threadRoot = entry => {
          let current = entry;
          let steps = 0;
          while (current?.parent && steps < 50) {
            current = current.parent;
            steps += 1;
          }
          return current;
        };
        if (allowMentionRefinement) for (const entry of entries) {
          // A YouTube thread parent ID often points at the thread root even when
          // the reply text addresses another commenter. Keep explicit top-level
          // comments at the root, but let a matching handle refine a root reply.
          if (!entry.mention || entry.parentId.toLowerCase() === 'root') continue;
          const matches = entries.filter(candidate => candidate !== entry && candidate.index < entry.index && candidate.handle === entry.mention);
          for (let index = matches.length - 1; index >= 0; index -= 1) {
            const candidate = matches[index];
            if (!candidate || wouldCreateCommentCycle(entry, candidate)) continue;
            const currentParent = entry.parent;
            if (currentParent) {
              const root = threadRoot(currentParent);
              if (threadRoot(candidate) !== root) continue;
              if (currentParent !== root && currentParent !== candidate) continue;
            }
            if (candidate) {
              entry.parent = candidate;
              break;
            }
          }
        }

        for (const entry of entries) {
          if (entry.parent) entry.parent.children.push(entry);
        }
        return entries.filter(entry => !entry.parent);
      }

      function renderCommentTree(entry, depth = 0, provider = '') {
        const wrapper = document.createElement('div');
        wrapper.className = 'comment-node';
        wrapper.dataset.depth = String(depth);
        wrapper.dataset.commentId = String(entry.comment?.id || '');
        wrapper.style.setProperty('--comment-indent', depth > 0 && depth <= 4 ? '12px' : '0px');
        if (entry.children.length) wrapper.classList.add('has-descendants');
        wrapper.setAttribute('role', 'listitem');
        const comment = entry.comment || {};
        const article = document.createElement('article');
        article.className = 'comment';
        article.dataset.depth = String(depth);
        article.dataset.commentId = String(comment.id || '');
        if (entry.parent) {
          const parentComment = entry.parent.comment || {};
          article.setAttribute('aria-description', `Reply to ${entry.parent.handle ? `@${entry.parent.handle}` : parentComment.author || 'commenter'}${entry.inferredParent ? ' (inferred from the conversation)' : ''}`);
        } else article.setAttribute('aria-description', entry.isOriginal ? 'Original X post' : 'Top-level comment');
        if (entry.children.length) article.classList.add('has-replies');
        if (depth > 0) article.classList.add('is-reply');
        article.style.setProperty('--comment-index', String(entry.index));
        article.style.setProperty('--comment-depth', String(depth));

        const avatar = document.createElement('div');
        avatar.className = 'comment-avatar';
        const initial = document.createElement('span');
        initial.className = 'comment-avatar-initial';
        initial.textContent = (comment.author || '?').trim().charAt(0).toUpperCase() || '?';
        avatar.append(initial);
        if (comment.authorThumbnail) {
          const image = document.createElement('img');
          image.src = comment.authorThumbnail;
          image.alt = '';
          image.loading = 'lazy';
          image.addEventListener('error', () => {
            image.remove();
            avatar.classList.add('is-fallback');
          }, { once: true });
          avatar.append(image);
        } else avatar.classList.add('is-fallback');

        const body = document.createElement('div');
        body.className = 'comment-body';
        const meta = document.createElement('div');
        meta.className = 'comment-meta';
        if (entry.isOriginal) {
          const label = document.createElement('span');
          label.className = 'comment-time';
          label.textContent = 'Original post';
          meta.append(label);
        }
        const author = document.createElement('span');
        author.className = 'comment-author';
        const xHandle = provider === 'x' ? String(comment.authorId || '').replace(/^@/, '').trim() : '';
        const xName = String(comment.author || '').trim();
        const hasXName = xName && xName !== 'X user' && !xName.startsWith('@');
        author.textContent = provider === 'x'
          ? hasXName ? xName : xHandle ? `@${xHandle}` : xName || 'X user'
          : comment.author || 'YouTube user';
        meta.append(author);
        if (provider === 'x' && xHandle && hasXName) {
          const handle = document.createElement('span');
          handle.className = 'comment-handle';
          handle.textContent = `@${xHandle}`;
          meta.append(handle);
        }
        if (comment.published) {
          const published = document.createElement('time');
          published.className = 'comment-time';
          published.textContent = comment.published;
          meta.append(published);
        }
        body.append(meta);
        const text = document.createElement('p');
        text.className = 'comment-text';
        text.textContent = comment.text || '';
        body.append(text);
        const likesCount = Number(comment.likes) || 0;
        if (likesCount > 0) {
          const footer = document.createElement('div');
          footer.className = 'comment-footer';
          const likes = document.createElement('span');
          likes.className = 'comment-likes';
          likes.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.8 4.7a5.5 5.5 0 0 0-7.8 0L12 5.8l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21l7.8-7.4 1.1-1.1a5.5 5.5 0 0 0-.1-7.8Z"/></svg>';
          likes.append(document.createTextNode(likesCount.toLocaleString()));
          footer.append(likes);
          body.append(footer);
        }
        article.append(avatar, body);
        wrapper.append(article);

        if (entry.children.length) {
          const thread = document.createElement('div');
          thread.className = 'comment-thread';
          thread.dataset.depth = String(depth + 1);
          thread.setAttribute('role', 'list');
          thread.setAttribute('aria-label', `${entry.children.length} ${entry.children.length === 1 ? 'reply' : 'replies'}`);
          for (const child of entry.children) thread.append(renderCommentTree(child, depth + 1, provider));
          wrapper.append(thread);
        }
        return wrapper;
      }

      const commentsScrollport = watchApp.querySelector('#comments-scrollport');
      const commentsSnapshotCache = new Map();
      function rememberCommentsSnapshot(id, data) {
        commentsSnapshotCache.delete(id);
        commentsSnapshotCache.set(id, data);
        while (commentsSnapshotCache.size > 8) commentsSnapshotCache.delete(commentsSnapshotCache.keys().next().value);
      }
      async function fetchCommentsSnapshot(activeVideoId, isCurrent = () => true) {
        let failures = 0;
        while (isCurrent() && !backgroundTrafficPaused()) {
          try {
            const result = await requestCommentsSnapshot(activeVideoId, isCurrent);
            if (failures && isCurrent()) {
              const state = watchApp.querySelector('#comments-state');
              if (state.dataset.state === 'reconnecting') {
                state.dataset.state = 'loading';
                state.innerHTML = '<div class="comments-loading"><span class="small-spinner" aria-hidden="true"></span><span class="comments-loading-copy"><strong>Gathering the conversation</strong></span></div>';
              }
            }
            return result;
          } catch (error) {
            if (!isCurrent() || backgroundTrafficPaused()) return null;
            if (!error.transient) throw error;
            const state = watchApp.querySelector('#comments-state');
            state.hidden = false;
            state.dataset.state = 'reconnecting';
            state.textContent = 'Local server disconnected. Reconnecting to your comments…';
            failures += 1;
            await wait(Math.min(15000, 1500 * 2 ** Math.min(failures - 1, 4)));
          }
        }
        return null;
      }
      async function requestCommentsSnapshot(activeVideoId, isCurrent) {
        const traffic = window.yourtubeBackgroundTraffic;
        const request = async () => {
          let response;
          try { response = await fetch(`/api/videos/${activeVideoId}/comments`, { signal: globalThis.AbortSignal?.timeout?.(10000) }); }
          catch (error) { error.transient = true; throw error; }
          if (response.status >= 500) throw Object.assign(new Error('Local server is restarting.'), { transient: true });
          let data;
          try { data = await response.json(); }
          catch (error) {
            if (!response.ok) throw new Error('Comments could not be loaded.');
            throw Object.assign(new Error('The local server returned an incomplete response.'), { transient: true });
          }
          if (!response.ok) throw new Error(data.error || 'Comments could not be loaded.');
          return data;
        };
        while (isCurrent() && !backgroundTrafficPaused()) {
          if (!traffic?.run) {
            const data = await request();
            rememberCommentsSnapshot(activeVideoId, data);
            return data;
          }
          const result = await traffic.run(`comments:${activeVideoId}`, request, { background: true, cooldownMs: 1100 });
          if (result.status === 'ran') {
            rememberCommentsSnapshot(activeVideoId, result.value);
            return result.value;
          }
          if (result.status === 'failed') throw result.error;
          if (result.reason === 'cooldown' && commentsSnapshotCache.has(activeVideoId)) {
            return commentsSnapshotCache.get(activeVideoId);
          }
          if (['paused', 'hidden'].includes(result.reason) || !isCurrent()) return null;
          await wait(Math.max(800, Number(result.retryAfterMs) || 900));
        }
        return null;
      }
      let manualCommentsRefreshId = '';
      function updateCommentsProvenance(data) {
        const provider = String(data?.provider || '');
        const isTvmaze = provider === 'tvmaze';
        const isX = provider === 'x';
        const label = watchApp.querySelector('#comments-kicker-label');
        const summary = watchApp.querySelector('#comments-summary');
        const sourceLink = watchApp.querySelector('#comments-source-link');
        const fetchButton = watchApp.querySelector('#comments-fetch-now');
        const fetchStatus = watchApp.querySelector('#comments-fetch-status');
        const supportsFetch = isX || provider === 'youtube';
        const retryTime = Date.parse(data?.nextAttemptAt || '');
        const retryLabel = Number.isFinite(retryTime) && retryTime > Date.now()
          ? ` after ${new Date(retryTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
        fetchButton.hidden = !supportsFetch;
        fetchButton.disabled = supportsFetch && data?.status === 'loading' && data?.captureStatus !== 'retry';
        fetchButton.textContent = fetchButton.disabled ? 'Fetching…' : 'Fetch now';
        if (manualCommentsRefreshId && manualCommentsRefreshId !== videoId) {
          manualCommentsRefreshId = '';
          fetchStatus.textContent = '';
        }
        if (supportsFetch && manualCommentsRefreshId === videoId && data?.status !== 'loading') {
          fetchStatus.textContent = data?.captureStatus === 'failed' ? data.message || 'Capture did not finish.'
            : data?.captureStatus === 'retry' ? 'Capture incomplete. Retry scheduled.' : 'Capture finished.';
          manualCommentsRefreshId = '';
        }
        if (!supportsFetch) fetchStatus.textContent = '';
        fetchButton.onclick = async () => {
          const requestedId = videoId;
          fetchButton.disabled = true;
          fetchButton.textContent = 'Fetching…';
          fetchStatus.textContent = '';
          try {
            const response = await fetch(`/api/videos/${requestedId}/comments/refresh`, { method: 'POST' });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Could not queue comments.');
            if (videoId !== requestedId) return;
            manualCommentsRefreshId = requestedId;
            commentsSnapshotCache.delete(requestedId);
            fetchStatus.textContent = 'Snapshot queued.';
            window.postMessage({ type: 'yourtube:poll-metadata-capture' }, location.origin);
            if (!backgroundTrafficPaused()) void loadComments();
          } catch (error) {
            if (videoId !== requestedId) return;
            fetchStatus.textContent = error.message || 'Could not queue comments.';
            fetchButton.disabled = false;
            fetchButton.textContent = 'Fetch now';
          }
        };
        label.textContent = isTvmaze ? 'Episode discussion' : isX ? 'X conversation' : 'Local conversation';
        summary.textContent = isTvmaze
          ? (Number(data?.version) > 0 ? `TVmaze discussion · saved snapshot ${Number(data.version)}.` : 'TVmaze discussion is being collected and versioned locally.')
          : isX
            ? (data?.captureStatus === 'retry' ? `X reply capture will retry automatically${retryLabel}.${Number(data?.version) > 0 ? ` Showing saved snapshot ${Number(data.version)}.` : ''}`
              : data?.status === 'loading' && Number(data?.version) > 0 ? `Fetching X replies · showing saved snapshot ${Number(data.version)}.`
              : data?.partial ? `Partial X thread saved · snapshot ${Number(data.version) || 1}. Use Fetch now for more replies.`
              : Number(data?.version) > 0 ? `Loaded replies captured from X · saved snapshot ${Number(data.version)}.`
                : data?.status === 'loading' ? 'X reply capture is queued through the browser metadata pipeline.'
                  : 'Replies are not saved yet. YourTube queues browser capture when this view opens while Online.')
            : 'A conversation snapshot kept with this video.';
        let sourceUrl = isTvmaze ? String(data?.sourceUrl || data?.tvmaze?.metadata?.sourceUrl || '') : isX ? String(data?.sourceUrl || '') : '';
        try {
          const parsed = new URL(sourceUrl);
          const validTvmaze = parsed.protocol === 'https:' && parsed.hostname === 'www.tvmaze.com' && /^\/episodes\/\d+(?:\/|$)/.test(parsed.pathname);
          const validX = parsed.protocol === 'https:' && ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(parsed.hostname)
            && /^\/(?:@?[\p{L}\p{N}._-]{1,100}\/status\/|i\/(?:web\/)?status\/)\d+(?:\/video\/\d+)?\/?$/u.test(parsed.pathname);
          if (!(isTvmaze ? validTvmaze : isX && validX)) sourceUrl = '';
        } catch { sourceUrl = ''; }
        sourceLink.hidden = !sourceUrl;
        if (sourceUrl) {
          sourceLink.href = sourceUrl.split('#')[0];
          sourceLink.textContent = `${isTvmaze ? 'TVmaze episode discussion' : 'Open original X post'}${Number(data?.version) > 0 ? ` · snapshot ${Number(data.version)}` : ''} ↗`;
        } else sourceLink.removeAttribute('href');
      }

      async function loadComments() {
        const requestToken = ++commentsRequestToken;
        const activeVideoId = videoId;
        let requestedMetadataCapturePoll = false;
        const isCurrent = () => requestToken === commentsRequestToken && activeVideoId === videoId;
        const state = watchApp.querySelector('#comments-state');
        const list = watchApp.querySelector('#comments-list');
        const count = watchApp.querySelector('#comments-count');
        if (commentsScrollport) commentsScrollport.scrollTop = 0;
        state.dataset.state = 'loading';
        state.hidden = false;
        count.textContent = '';
        state.innerHTML = '<div class="comments-loading"><span class="small-spinner" aria-hidden="true"></span><span class="comments-loading-copy"><strong>Gathering the conversation</strong><span class="comments-skeleton-line"></span><span class="comments-skeleton-line short"></span></span></div>';
        list.setAttribute('aria-busy', 'true');
        list.replaceChildren();
        // Opening the conversation promotes missing or partial comments to
        // interactive work. Polling below only reads the resulting snapshot.
        if (networkMode === 'online') await requestFcac('active', [activeVideoId], ['comments']);
        if (!isCurrent()) return;
        const paintComments = (comments, refreshing = false, provider = '', sourceUrl = '') => {
          const rootId = provider === 'x' ? String(sourceUrl).match(/\/status\/(\d+)/)?.[1] : '';
          const replyCount = comments.filter(comment => !rootId || String(comment.id) !== rootId).length;
          count.textContent = replyCount ? replyCount.toLocaleString() : '';
          list.setAttribute('aria-label', `${replyCount} comments`);
          list.setAttribute('aria-busy', 'false');
          state.hidden = comments.length > 0;
          state.dataset.state = comments.length ? 'ready' : 'empty';
          state.textContent = comments.length ? '' : 'No comments are available for this video.';
          list.replaceChildren();
          buildCommentThreads(comments, { allowMentionRefinement: provider !== 'x', xRootId: rootId }).forEach(entry => {
            entry.isOriginal = Boolean(rootId && String(entry.comment?.id) === rootId);
            list.append(renderCommentTree(entry, 0, provider));
          });
        };
        try {
          let data = await fetchCommentsSnapshot(activeVideoId, isCurrent);
          if (!data) return;
          if (!isCurrent()) return;
          updateCommentsProvenance(data);
          if (!requestedMetadataCapturePoll && data.provider === 'x' && data.status === 'loading') {
            requestedMetadataCapturePoll = true;
            window.postMessage({ type: 'yourtube:poll-metadata-capture' }, location.origin);
          }
          updateChannel(data);
          pollChannel(data, activeVideoId, requestToken);
          if (data.status === 'loading' && Array.isArray(data.comments) && data.comments.length) paintComments(data.comments, true, data.provider, data.sourceUrl);
          const watchingRetry = value => value?.provider === 'x' && value.captureStatus === 'retry'
            && Boolean(value.nextAttemptAt) && networkMode === 'online'
            && (!shortsMode || document.body.classList.contains('yourtube-shorts-comments-open'));
          while (data.status === 'loading' || watchingRetry(data)) {
            if (watchingRetry(data) && data.status !== 'loading') {
              const saved = Array.isArray(data.comments) ? data.comments : [];
              paintComments(saved, false, data.provider, data.sourceUrl);
              if (!saved.length && data.message) state.textContent = data.message;
            }
            const retryAt = Date.parse(data.nextAttemptAt || '');
            await wait(data.captureStatus === 'retry'
              ? Math.max(15000, Math.min(60000, Number.isFinite(retryAt) ? retryAt - Date.now() : 15000)) : 1500);
            if (!isCurrent() || backgroundTrafficPaused()) return;
            if (shortsMode && !document.body.classList.contains('yourtube-shorts-comments-open')) return;
            data = await fetchCommentsSnapshot(activeVideoId, isCurrent);
            if (!data) return;
            if (!isCurrent()) return;
            updateCommentsProvenance(data);
            if (!requestedMetadataCapturePoll && data.provider === 'x' && data.status === 'loading') {
              requestedMetadataCapturePoll = true;
              window.postMessage({ type: 'yourtube:poll-metadata-capture' }, location.origin);
            }
            updateChannel(data);
            if (data.status === 'loading' && Array.isArray(data.comments) && data.comments.length) paintComments(data.comments, true, data.provider, data.sourceUrl);
          }
          if (data.status === 'error') throw new Error(data.message || 'Comments could not be loaded.');
          const comments = Array.isArray(data.comments) ? data.comments : [];
          if (shortsMode) shortsCommentsLoadedFor = activeVideoId;
          paintComments(comments, false, data.provider, data.sourceUrl);
          if (!comments.length && data.message) state.textContent = data.message;
        } catch (error) {
          if (isCurrent()) {
            state.hidden = false;
            state.dataset.state = 'error';
            state.replaceChildren();
            const icon = document.createElement('span');
            icon.className = 'comments-state-icon';
            icon.textContent = '!';
            const message = document.createElement('span');
            message.textContent = error.message || 'Comments could not be loaded.';
            state.append(icon, message);
            list.setAttribute('aria-busy', 'false');
          }
        }
      }

      function updateChannel(data) {
        if (data.channel) setChannelContent(channel, data.channel, activeVideoChannelKey);
        else if (data.channelStatus === 'loading') channel.textContent = 'Loading channel…';
        else channel.textContent = 'Channel unavailable';
      }

      async function pollChannel(data, activeVideoId, requestToken) {
        let status = data.channelStatus;
        while (!backgroundTrafficPaused() && requestToken === commentsRequestToken && activeVideoId === videoId && !data.channel && status === 'loading') {
          await wait(1500);
          if (backgroundTrafficPaused() || requestToken !== commentsRequestToken || activeVideoId !== videoId) return;
          try {
            data = await fetchCommentsSnapshot(activeVideoId, () => requestToken === commentsRequestToken && activeVideoId === videoId);
            if (!data) return;
            if (requestToken !== commentsRequestToken || activeVideoId !== videoId) return;
            updateChannel(data);
            status = data.channelStatus;
          } catch { break; }
        }
      }

      const sidebarDownloadStates = new Map();
      const sidebarDownloadIcons = {
        arrow: '<svg class="download-control-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M5 20h14" /></svg>',
        check: '<svg class="download-control-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>'
      };

      function paintSidebarDownloadButton(button, videoId) {
        const state = sidebarDownloadStates.get(videoId) || { status: 'idle', progress: 0 };
        const active = ['starting', 'downloading'].includes(state.status);
        const offlineDisabled = button.dataset.requiresOnline === 'true' && networkMode !== 'online';
        button.disabled = active || state.status === 'complete' || offlineDisabled;
        button.classList.toggle('is-downloading', active);
        button.classList.toggle('is-complete', state.status === 'complete');
        button.classList.toggle('is-error', state.status === 'error');
        button.style.setProperty('--download-progress', `${Math.max(0, Math.min(100, Number(state.progress) || 0))}%`);
        button.innerHTML = state.status === 'complete' ? sidebarDownloadIcons.check : sidebarDownloadIcons.arrow;
        const label = active
          ? `${state.stage || 'Downloading'}${state.progress > 0 ? ` · ${Math.floor(state.progress)}%` : ''}`
          : state.status === 'error'
            ? state.message || 'Download failed; click to retry'
            : state.status === 'complete'
              ? 'Downloaded and added to Up next'
              : offlineDisabled ? 'Go online to download' : 'Download this video';
        button.title = label;
        button.setAttribute('aria-label', label);
      }

      function syncSidebarDownloadButtons(videoId) {
        playerRouteRoot.querySelectorAll(`[data-download-video-id="${videoId}"]`).forEach(button => paintSidebarDownloadButton(button, videoId));
      }

      function createSidebarDownloadControl(video, media) {
        const id = String(video?.id || '');
        if (!/^[A-Za-z0-9_-]{11}$/.test(id) || video?.kind === 'short' || video.downloaded || id === videoId) return null;
        const button = document.createElement('button');
        button.className = 'recommendation-download';
        button.type = 'button';
        button.dataset.downloadVideoId = id;
        button.dataset.requiresOnline = 'true';
        button.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          if (button.disabled) return;
          acquireSidebarVideo(video);
        });
        paintSidebarDownloadButton(button, id);
        media.append(button);
        return button;
      }

      function createSidebarMiniActions(video, media, mediaLink, allowShort = false) {
        const id = String(video?.id || '');
        if (!/^[A-Za-z0-9_-]{11}$/.test(id) || (video?.kind === 'short' && !allowShort)) return null;
        const local = video.downloaded === true || Number(video.downloaded) === 1;
        const actions = document.createElement('div');
        actions.className = 'recommendation-mini-actions';
        actions.setAttribute('role', 'group');
        actions.setAttribute('aria-label', `Actions for ${video.title || 'video'}`);
        if (local) {
          const play = document.createElement('button');
          play.className = 'recommendation-mini-action';
          play.type = 'button';
          play.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" stroke="none" d="M8 5v14l11-7z" /></svg>';
          play.title = 'Play locally';
          play.setAttribute('aria-label', `Play ${video.title || 'video'} locally`);
          play.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); void navigateToRecommendation(mediaLink); });
          actions.append(play);
        } else {
          const download = document.createElement('button');
          download.className = 'recommendation-mini-action recommendation-mini-download';
          download.type = 'button';
          download.dataset.downloadVideoId = id;
          download.dataset.requiresOnline = 'true';
          download.innerHTML = sidebarDownloadIcons.arrow;
          download.title = 'Download locally';
          download.setAttribute('aria-label', `Download ${video.title || 'video'} locally`);
          download.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (download.disabled || networkMode !== 'online') return;
            void acquireSidebarVideo(video, { queueWhenReady: false, advancePlayback: false });
          });
          paintSidebarDownloadButton(download, id);
          actions.append(download);
        }
        if (video?.kind !== 'short') {
          const queue = document.createElement('button');
          queue.className = 'recommendation-mini-action recommendation-mini-queue';
          queue.type = 'button';
          queue.dataset.miniQueueVideoId = id;
          queue.dataset.localAvailable = String(local);
          queue.textContent = '+';
          queue.title = local ? 'Add to Up next' : 'Add to Up next and download';
          queue.setAttribute('aria-label', local ? `Add ${video.title || 'video'} to Up next` : `Add ${video.title || 'video'} to Up next and download`);
          queue.addEventListener('click', async event => {
            event.preventDefault();
            event.stopPropagation();
            if (queue.disabled) return;
            queue.disabled = true;
            queue.textContent = '…';
            const added = await addToPlaybackQueue(video);
            if (added && !local && networkMode === 'online') void acquireSidebarVideo(video, { queueWhenReady: false, advancePlayback: false });
            syncMiniActionButtons();
          });
          actions.append(queue);
        }
        media.append(actions);
        syncMiniActionButtons();
        return actions;
      }

      async function queueSidebarDownload(videoId) {
        const response = await fetch(`/api/queue?refresh=${Date.now()}`, { cache: 'no-store' });
        if (!response.ok) throw new Error('The download finished, but the existing Up next order could not be checked.');
        const queued = await response.json();
        if (Array.isArray(queued) && queued.some(item => item.id === videoId)) return;
        const added = await fetch('/api/queue', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ videoId })
        });
        const result = await added.json();
        if (!added.ok) throw new Error(result.error || 'The local copy was saved, but could not be added to Up next.');
        window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
      }

      async function acquireSidebarVideo(video, { queueWhenReady = true, advancePlayback = true } = {}) {
        const id = String(video.id);
        if (sidebarDownloadStates.has(id)) return false;
        const state = { status: 'starting', progress: 0, stage: 'Starting download…', message: '' };
        sidebarDownloadStates.set(id, state);
        syncSidebarDownloadButtons(id);
        try {
          let response = await fetch(`/api/downloads/${id}?retry=1`, { method: 'POST' });
          let result = await response.json();
          if (!response.ok && response.status !== 202) throw new Error(result.error || 'Could not start the download.');
          while (result.status !== 'ready') {
            state.status = 'downloading';
            state.progress = Number(result.progress) || 0;
            state.stage = result.stage || (result.retryStatus === 'pending' ? 'Queued for download…' : 'Preparing download…');
            syncSidebarDownloadButtons(id);
            const retryable = ['pending', 'running', 'waiting-live'].includes(result.retryStatus);
            const active = ['downloading', 'pending', 'running', 'queued'].includes(result.status);
            if (!retryable && !active) throw new Error(result.retryError || result.message || 'The local download did not complete.');
            await wait(900);
            response = await fetch(`/api/downloads/${id}?refresh=${Date.now()}`, { cache: 'no-store' });
            if (!response.ok) throw new Error('Download status could not be read.');
            result = await response.json();
          }

          state.status = 'complete';
          state.progress = 100;
          state.stage = 'Downloaded';
          video.downloaded = 1;
          if (cachedSearchVideos.some(item => item.id === id)) {
            renderSearchResults(cachedSearchVideos);
            saveSearchCache();
          }
          syncSidebarDownloadButtons(id);
          await wait(900);
          if (queueWhenReady) await queueSidebarDownload(id);
          sidebarDownloadStates.delete(id);
          await Promise.all([loadPlaylistContext(), loadRecommendations()]);
          if (advancePlayback && autoplayEnabled) advanceEndedPlayback?.();
          return true;
        } catch (error) {
          state.status = 'error';
          state.message = error.message || 'The local download failed.';
          state.stage = '';
          syncSidebarDownloadButtons(id);
          return false;
        }
      }

      function renderPlaylistPanel(playlist) {
        playlistContext = playlist;
        watchPlaylistItems.replaceChildren();
        if (playlistQueueMode) {
          watchPlaylist.hidden = true;
          renderPlaybackQueue();
          return;
        }
        if (!playlist?.items?.length) {
          watchPlaylist.hidden = true;
          return;
        }
        const items = playlist.items.filter(item => !playlistLocalOnly || Number(item.downloaded) === 1);
        if (!items.length) {
          watchPlaylist.hidden = true;
          return;
        }
        watchPlaylist.hidden = false;
        watchPlaylistHeading.textContent = playlistLocalOnly ? `${playlist.title || 'Playlist'} · Local copies` : playlist.title || 'Playlist';
        let currentIndex = items.findIndex(item => Number(item.position) === requestedPlaylistPosition);
        if (currentIndex < 0) currentIndex = items.findIndex(item => item.id === videoId);
        if (currentIndex < 0) currentIndex = 0;
        playlistCurrentItemId = String(items[currentIndex].itemId);

        let ordered = items;
        const storageKey = `yourtube-playlist-order:${playlist.id}:${playlistLocalOnly ? 'local' : 'all'}`;
        if (playlistShuffleEnabled) {
          let savedOrder = [];
          try { savedOrder = JSON.parse(sessionStorage.getItem(storageKey) || '[]'); } catch {}
          const byId = new Map(items.map(item => [String(item.itemId), item]));
          const validSavedOrder = Array.isArray(savedOrder) && savedOrder.length === items.length && savedOrder.every(id => byId.has(String(id)))
            ? savedOrder.map(id => byId.get(String(id))) : null;
          if (validSavedOrder) ordered = validSavedOrder;
          else {
            ordered = [...items];
            for (let index = ordered.length - 1; index > 0; index--) {
              const swap = Math.floor(Math.random() * (index + 1));
              [ordered[index], ordered[swap]] = [ordered[swap], ordered[index]];
            }
            try { sessionStorage.setItem(storageKey, JSON.stringify(ordered.map(item => item.itemId))); } catch {}
          }
        } else {
          try { sessionStorage.removeItem(storageKey); } catch {}
        }
        const orderedCurrentIndex = ordered.findIndex(item => String(item.itemId) === playlistCurrentItemId);
        const queue = ordered.slice(Math.max(0, orderedCurrentIndex));
        queue.forEach((item, offset) => {
          const localOnlyQuery = playlistLocalOnly ? '&yourtubePlaylistLocal=1' : '';
          const snapshotQuery = ['smart', 'magic'].includes(playlist.kind) && playlistSnapshotId ? `&yourtubePlaylistSnapshot=${encodeURIComponent(playlistSnapshotId)}` : '';
          const href = `/watch/${encodeURIComponent(item.id)}?yourtubePlaylist=${encodeURIComponent(playlist.id)}&yourtubePlaylistPosition=${encodeURIComponent(item.position)}${localOnlyQuery}${snapshotQuery}`;
          const card = document.createElement('div');
          card.className = 'recommendation';
          if (offset === 0) {
            card.setAttribute('aria-current', 'true');
          }
          const media = document.createElement('div');
          media.className = 'recommendation-media';
          const mediaLink = document.createElement('a');
          mediaLink.className = 'recommendation-media-link recommendation-link';
          mediaLink.href = href;
          mediaLink.dataset.playlistItemId = String(item.itemId);
          if (offset === 0) { mediaLink.setAttribute('aria-current', 'true'); mediaLink.setAttribute('aria-label', `Now playing: ${item.title || 'Untitled video'}`); }
          const thumbnail = document.createElement('div');
          thumbnail.className = 'recommendation-thumb';
          const image = document.createElement('img');
          image.src = item.thumbnail || '/image-placeholder.svg';
          image.alt = '';
          image.loading = 'lazy';
          image.referrerPolicy = 'no-referrer';
          attachThumbnailFallback(image, item);
          thumbnail.append(image);
          if (item.duration) {
            const duration = document.createElement('span');
            duration.className = 'recommendation-duration';
            duration.textContent = cleanRepeatedLabel(item.duration);
            thumbnail.append(duration);
          }
          mediaLink.append(thumbnail);
          media.append(mediaLink);
          createSidebarDownloadControl(item, media);
          createSidebarMiniActions(item, media, mediaLink);
          const text = document.createElement('div');
          if (offset === 0) {
            const nowPlaying = document.createElement('div');
            nowPlaying.className = 'playlist-now-playing';
            nowPlaying.textContent = 'Now playing';
            text.append(nowPlaying);
          }
          const itemTitle = document.createElement('div');
          itemTitle.className = 'recommendation-title';
          itemTitle.textContent = item.title || 'Untitled video';
          const itemChannel = document.createElement(item.channelKey ? 'span' : 'div');
          itemChannel.className = `recommendation-channel${item.channelKey ? ' recommendation-channel-link' : ''}`;
          if (item.channelKey) { itemChannel.setAttribute('role', 'link'); itemChannel.tabIndex = 0; itemChannel.dataset.channelKey = item.channelKey; }
          itemChannel.textContent = cleanChannelLabel(item.channel) || 'Channel unavailable';
          text.append(itemTitle, itemChannel);
          const textLink = document.createElement('a');
          textLink.className = 'recommendation-text-link recommendation-link';
          textLink.href = href;
          textLink.dataset.playlistItemId = String(item.itemId);
          if (offset === 0) textLink.setAttribute('aria-current', 'true');
          textLink.append(text);
          card.append(media, textLink);
          watchPlaylistItems.append(card);
        });
        if (queue.length <= 1) {
          const end = document.createElement('div');
          end.className = 'recommendations-state';
          end.textContent = 'End of playlist';
          watchPlaylistItems.append(end);
        }
      }

      async function loadPlaylistContext() {
        const requestToken = ++playlistContextRequestToken;
        const activePlaylistId = playlistId;
        if (!activePlaylistId) return;
        try {
          const snapshotQuery = playlistSnapshotId ? `?snapshot=${encodeURIComponent(playlistSnapshotId)}` : '';
          const response = await fetch(`/api/playlists/${encodeURIComponent(activePlaylistId)}${snapshotQuery}`);
          const data = response.ok ? await response.json() : null;
          if (requestToken === playlistContextRequestToken && activePlaylistId === playlistId && data) {
            if (['smart', 'magic'].includes(data.kind) && data.snapshotId) playlistSnapshotId = data.snapshotId;
            renderPlaylistPanel(data);
          }
        } catch {}
      }

      async function loadRecommendations() {
        const requestToken = ++recommendationsRequestToken;
        const activeVideoId = videoId;
        const list = watchApp.querySelector('#recommendations');
        recommendationsLoadCount += 1;
        try {
          let recommendationId = activeVideoId;
          if (isUtilityView) {
            const videosResponse = await fetch('/api/videos');
            const videos = videosResponse.ok ? await videosResponse.json() : [];
            if (requestToken !== recommendationsRequestToken || activeVideoId !== videoId) return;
            recommendationId = videos[0]?.id || '';
          }
          if (!recommendationId) throw new Error('Save some videos from your homepage to populate Up next.');
          const response = await fetch(`/api/videos/${recommendationId}/recommendations${downloadedLocalOnly ? '?localOnly=1' : ''}`);
          const data = await response.json();
          if (requestToken !== recommendationsRequestToken || activeVideoId !== videoId) return;
          if (!response.ok) throw new Error(data.error || 'Saved videos could not be loaded.');
          const queueResponse = await fetch(`/api/queue?refresh=${Date.now()}`, { cache: 'no-store' });
          const queueRows = queueResponse.ok ? await queueResponse.json() : [];
          if (requestToken !== recommendationsRequestToken || activeVideoId !== videoId) return;
          const queuedVideos = (Array.isArray(queueRows) ? queueRows : [])
            .filter(item => networkMode !== 'offline' || item.downloaded)
            .map(item => ({ ...item, queueItemId: item.itemId }));
          list.replaceChildren();
          const queuedIds = new Set(queuedVideos.map(item => item.id));
          const downloadedUnwatchedAll = Array.isArray(data.downloadedUnwatched) ? data.downloadedUnwatched.filter(item => item.kind !== 'short' && !queuedIds.has(item.id)) : [];
          const downloadedUnwatched = downloadedLocalOnly
            ? downloadedUnwatchedAll.filter(item => item.localMediaAvailable)
            : downloadedUnwatchedAll;
          const deletingSoon = Array.isArray(data.deletingSoon) ? data.deletingSoon.filter(item => item.kind !== 'short' && !queuedIds.has(item.id)).slice(0, 12) : [];
          const searchRecommendations = Array.isArray(data.searchRecommendations) ? data.searchRecommendations.filter(item => item.kind !== 'short' && !queuedIds.has(item.id)).slice(0, 12) : [];
          const incomingHomepageStubs = (Array.isArray(data.homepageStubs) ? data.homepageStubs : []).filter(item => item.kind !== 'short' && !queuedIds.has(item.id));
          const homepageById = new Map(incomingHomepageStubs.map(video => [video.id, video]));
          const availableHomepageIds = new Set(homepageById.keys());
          homepageRecommendationOrder = homepageRecommendationOrder.filter(id => availableHomepageIds.has(id));
          const knownHomepageIds = new Set(homepageRecommendationOrder);
          const newHomepageStubs = incomingHomepageStubs.filter(video => !knownHomepageIds.has(video.id));
          if (!homepageRecommendationOrder.length) {
            for (let index = newHomepageStubs.length - 1; index > 0; index--) {
              const swapIndex = Math.floor(Math.random() * (index + 1));
              [newHomepageStubs[index], newHomepageStubs[swapIndex]] = [newHomepageStubs[swapIndex], newHomepageStubs[index]];
            }
          }
          homepageRecommendationOrder.push(...newHomepageStubs.map(video => video.id));
          const homepageStubs = homepageRecommendationOrder.map(id => homepageById.get(id)).filter(Boolean);
          const appendRecommendation = (video, target, sectionKey = '') => {
            let href = `${video.kind === 'short' ? '/shorts/' : '/watch/'}${encodeURIComponent(video.id)}`;
            const targetUrl = new URL(href, location.origin);
            if (video.queueItemId) targetUrl.searchParams.set('yourtubeQueueItem', String(video.queueItemId));
            if (sectionKey === 'downloaded' && video.downloaded && !video.localMediaAvailable) {
              targetUrl.searchParams.set('yourtubeReconnect', '1');
            }
            href = `${targetUrl.pathname}${targetUrl.search}`;
            const card = document.createElement('div');
            card.className = 'recommendation';
            const media = document.createElement('div');
            media.className = 'recommendation-media';
            const mediaLink = document.createElement('a');
            mediaLink.className = 'recommendation-media-link recommendation-link';
            mediaLink.href = href;
            if (video.searchId) mediaLink.dataset.searchId = video.searchId;
            if (video.queueItemId) mediaLink.dataset.queueItemId = String(video.queueItemId);
            const thumbnail = document.createElement('div');
            thumbnail.className = 'recommendation-thumb';
            const fallbackThumbnail = video.thumbnail || '/image-placeholder.svg';
            const image = document.createElement('img');
            image.src = video.thumbnail || fallbackThumbnail;
            image.alt = '';
            image.loading = 'lazy';
            image.referrerPolicy = 'no-referrer';
            attachThumbnailFallback(image, video);
            thumbnail.append(image);
            const progressDuration = Number(video.progressDuration) || 0;
            const currentTime = Number(video.currentTime) || 0;
            if (progressDuration > 0 && currentTime > 0) {
              const progressTrack = document.createElement('div');
              progressTrack.className = 'recommendation-progress-track';
              progressTrack.setAttribute('role', 'progressbar');
              progressTrack.setAttribute('aria-label', `Playback progress ${Math.floor(currentTime / progressDuration * 100)}%`);
              progressTrack.setAttribute('aria-valuemin', '0');
              progressTrack.setAttribute('aria-valuemax', '100');
              progressTrack.setAttribute('aria-valuenow', String(Math.floor(currentTime / progressDuration * 100)));
              const progressFill = document.createElement('div');
              progressFill.className = 'recommendation-progress-fill';
              progressFill.style.width = `${Math.max(0, Math.min(100, currentTime / progressDuration * 100))}%`;
              progressTrack.append(progressFill);
              thumbnail.append(progressTrack);
            }
            if (video.duration) {
              const duration = document.createElement('span');
              duration.className = 'recommendation-duration';
              duration.textContent = cleanRepeatedLabel(video.duration);
              thumbnail.append(duration);
            }
            mediaLink.append(thumbnail);
            media.append(mediaLink);
            createSidebarDownloadControl(video, media);
            createSidebarMiniActions(video, media, mediaLink);
            const text = document.createElement('div');
            if (video.searchQuery) {
              const reason = document.createElement('div');
              reason.className = 'recommendation-reason';
              reason.textContent = `Because you searched “${video.searchQuery}”`;
              text.append(reason);
            }
            const videoTitle = document.createElement('div');
            videoTitle.className = 'recommendation-title';
            videoTitle.textContent = video.title || 'Untitled video';
            const videoChannel = document.createElement(video.channelKey ? 'span' : 'div');
            videoChannel.className = `recommendation-channel${video.channelKey ? ' recommendation-channel-link' : ''}`;
            if (video.channelKey) { videoChannel.setAttribute('role', 'link'); videoChannel.tabIndex = 0; videoChannel.dataset.channelKey = video.channelKey; }
            videoChannel.textContent = cleanChannelLabel(video.channel) || 'Channel unavailable';
            text.append(videoTitle, videoChannel);
            const published = publishedLabel(video);
            if (published) {
              const publishedText = document.createElement('div');
              publishedText.className = 'recommendation-channel';
              publishedText.textContent = published;
              text.append(publishedText);
            }
            if (video.viewCount > 0) {
              const views = document.createElement('div');
              views.className = 'recommendation-channel';
              views.textContent = viewedLabel(video.viewCount);
              text.append(views);
            }
            const textLink = document.createElement('a');
            textLink.className = 'recommendation-text-link recommendation-link';
            textLink.href = href;
            if (video.searchId) textLink.dataset.searchId = video.searchId;
            if (video.queueItemId) textLink.dataset.queueItemId = String(video.queueItemId);
            textLink.append(text);
            card.append(media, textLink);
            target.append(card);
          };
          if (queuedVideos.length) {
            const queuedSection = document.createElement('section');
            queuedSection.className = 'recommendation-section';
            const queuedHeading = document.createElement('h3');
            queuedHeading.className = 'recommendation-section-title';
            queuedHeading.textContent = 'Queued';
            queuedSection.append(queuedHeading);
            const queuedBody = document.createElement('div');
            queuedBody.className = 'recommendation-section-body';
            queuedVideos.forEach(item => appendRecommendation(item, queuedBody));
            queuedSection.append(queuedBody);
            list.append(queuedSection);
          }
          const allSections = [
            { key: 'downloaded', title: 'Downloaded & unwatched', videos: downloadedUnwatched, empty: 'No unfinished downloaded videos.' },
            { key: 'deleting', title: 'Deleting soon', videos: deletingSoon, empty: data.autoDeleteEnabled ? 'No files are due to be deleted within the next hour.' : 'Auto-delete is off.' },
            { key: 'searched', title: 'Because you searched', videos: searchRecommendations, empty: 'Search for a video and open a result to build this list.' },
            { key: 'homepage', title: 'From your homepage', videos: homepageStubs, empty: 'No homepage suggestions have been collected yet.' }
          ];
          const sections = networkMode === 'offline' ? allSections.filter(section => ['downloaded', 'deleting'].includes(section.key)) : allSections;
          const sectionEnabled = key => networkMode === 'offline' ? ['downloaded', 'deleting'].includes(key) : upNextSectionsEnabled[key];
          const enabledSections = sections.filter(section => sectionEnabled(section.key));
          const allocations = new Map(sections.map(section => [section.key, 0]));
          let remainingSlots = 12;
          for (const section of enabledSections) {
            const baseCount = Math.min(3, section.videos.length);
            allocations.set(section.key, baseCount);
            remainingSlots -= baseCount;
          }
          for (const section of enabledSections) {
            if (remainingSlots <= 0) break;
            const currentCount = allocations.get(section.key) || 0;
            const extraCount = Math.min(remainingSlots, Math.max(0, section.videos.length - currentCount));
            allocations.set(section.key, currentCount + extraCount);
            remainingSlots -= extraCount;
          }
          sections.forEach((section, index) => {
            if (index > 0) {
              const separator = document.createElement('div');
              separator.className = 'recommendation-separator';
              separator.setAttribute('role', 'separator');
              list.append(separator);
            }
            const sectionRoot = document.createElement('section');
            sectionRoot.className = 'recommendation-section';
            const headingRow = document.createElement('div');
            headingRow.className = 'recommendation-section-heading';
            const heading = document.createElement('h3');
            heading.className = 'recommendation-section-title';
            heading.textContent = section.title;
            const actions = document.createElement('div');
            actions.className = 'recommendation-section-actions';
            const toggle = document.createElement('button');
            toggle.className = 'recommendation-section-toggle';
            toggle.type = 'button';
            toggle.setAttribute('role', 'switch');
            toggle.setAttribute('aria-pressed', String(sectionEnabled(section.key)));
            toggle.setAttribute('aria-label', `${sectionEnabled(section.key) ? 'Disable' : 'Enable'} ${section.title}`);
            toggle.disabled = networkMode === 'offline';
            toggle.addEventListener('click', () => setUpNextSectionEnabled(section.key, !upNextSectionsEnabled[section.key]));
            actions.append(toggle);
            if (section.key === 'downloaded') {
              const localFilter = document.createElement('button');
              localFilter.className = 'recommendation-section-local-filter';
              localFilter.type = 'button';
              localFilter.setAttribute('aria-pressed', String(downloadedLocalOnly));
              localFilter.setAttribute('aria-label', downloadedLocalOnly ? 'Show all downloaded and unwatched videos' : 'Show locally available videos only');
              localFilter.title = downloadedLocalOnly ? 'Show all downloaded & unwatched' : 'Locally available only';
              localFilter.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5zM4 9h16M8 16h.01M12 16h.01M16 16h.01"/></svg>';
              localFilter.addEventListener('click', () => {
                downloadedLocalOnly = !downloadedLocalOnly;
                try { localStorage.setItem(downloadedLocalOnlyStorageKey, String(downloadedLocalOnly)); } catch {}
                loadRecommendations();
              });
              actions.append(localFilter);
            }
            const expand = document.createElement('button');
            expand.className = 'recommendation-section-expand';
            expand.type = 'button';
            expand.textContent = '›';
            expand.hidden = sectionEnabled(section.key);
            expand.setAttribute('aria-label', `Expand ${section.title}`);
            expand.addEventListener('click', () => setUpNextSectionEnabled(section.key, true));
            actions.append(expand);
            headingRow.append(heading, actions);
            sectionRoot.append(headingRow);
            const sectionBody = document.createElement('div');
            sectionBody.className = 'recommendation-section-body';
            sectionBody.hidden = !sectionEnabled(section.key);
            const allocation = allocations.get(section.key) || 0;
            const videos = section.key === 'homepage' ? section.videos : section.videos.slice(0, allocation);
            if (sectionEnabled(section.key)) {
              if (videos.length) {
                let shownCount = section.key === 'homepage' ? Math.min(homepageVisibleCount, videos.length) : videos.length;
                videos.slice(0, shownCount).forEach(video => appendRecommendation(video, sectionBody, section.key));
                if (section.key === 'homepage' && shownCount < videos.length) {
                  const showMore = document.createElement('button');
                  showMore.className = 'recommendation-show-more';
                  showMore.type = 'button';
                  showMore.textContent = 'Show more';
                  showMore.addEventListener('click', () => {
                    const previousCount = shownCount;
                    shownCount = Math.min(shownCount + 6, videos.length);
                    homepageVisibleCount = shownCount;
                    showMore.remove();
                    videos.slice(previousCount, shownCount).forEach(video => appendRecommendation(video, sectionBody, section.key));
                    if (shownCount < videos.length) sectionBody.append(showMore);
                  });
                  showMore.id = 'homepage-show-more';
                  sectionBody.append(showMore);
                }
              }
              else {
                const empty = document.createElement('div');
                empty.className = 'recommendations-state';
                empty.textContent = section.empty;
                sectionBody.append(empty);
              }
            }
            sectionRoot.append(sectionBody);
            list.append(sectionRoot);
          });
        } catch (error) {
          if (requestToken !== recommendationsRequestToken || activeVideoId !== videoId) return;
          list.innerHTML = '';
          const message = document.createElement('div');
          message.className = 'recommendations-state';
          message.textContent = error.message || 'Saved videos could not be loaded.';
          list.append(message);
        } finally {
          recommendationsLoadCount = Math.max(0, recommendationsLoadCount - 1);
        }
      }

      watchSide.addEventListener('scroll', () => {
        const showMore = watchApp.querySelector('#homepage-show-more');
        if (!showMore || watchSide.scrollTop + watchSide.clientHeight < watchSide.scrollHeight - 90) return;
        clearTimeout(homepageAutoMoreTimer);
        homepageAutoMoreTimer = setTimeout(() => {
          if (showMore.isConnected && watchSide.scrollTop + watchSide.clientHeight >= watchSide.scrollHeight - 90) showMore.click();
        }, 180);
      }, { passive: true });

      async function refreshSearchRecommendations(deadline = Date.now() + 30000, knownCount = -1, coordinated = false) {
        if (backgroundTrafficPaused() || !recommendationSearchId || Date.now() >= deadline || isUtilityView) return;
        if (!coordinated && window.yourtubeBackgroundTraffic?.run) {
          const searchId = recommendationSearchId;
          const result = await window.yourtubeBackgroundTraffic.run(`search-recommendations:${searchId}`, () =>
            refreshSearchRecommendations(deadline, knownCount, true), {
            background: true, cooldownMs: 1100
          });
          if (result.status === 'skipped' && !backgroundTrafficPaused() && Date.now() < deadline
            && !['paused', 'hidden'].includes(result.reason)) {
            clearTimeout(recommendationSearchTimer);
            recommendationSearchTimer = setTimeout(() => refreshSearchRecommendations(deadline, knownCount), 1400);
          }
          return;
        }
        try {
          const response = await fetch(`/api/search-sessions/${encodeURIComponent(recommendationSearchId)}?refresh=${Date.now()}`, { cache: 'no-store' });
          if (response.ok) {
            const session = await response.json();
            const count = Array.isArray(session.videos) ? session.videos.length : 0;
            if (count !== knownCount && count > 0) {
              await loadRecommendations();
              knownCount = count;
            }
            if (session.status === 'ready' || session.status === 'displayed') return;
          }
        } catch {}
        if (!backgroundTrafficPaused()) recommendationSearchTimer = setTimeout(() => refreshSearchRecommendations(deadline, knownCount), 1300);
      }

      async function recordSearchRecommendationClick(link) {
        const searchId = link?.dataset.searchId;
        if (!searchId) return;
        const videoId = decodeURIComponent(new URL(link.href, location.origin).pathname.split('/').pop() || '');
        if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return;
        try {
          await fetch('/api/search-history-click', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ searchId, videoId }),
            keepalive: true
          });
        } catch {}
      }

      async function navigateToRecommendation(link) {
        try {
          const target = new URL(link.href, location.origin);
          if (target.searchParams.get('yourtubeReconnect') === '1') {
            target.searchParams.delete('yourtubeReconnect');
            target.searchParams.set('yourtubeReconnectUntil', String(Date.now() + 30_000));
            link.href = `${target.pathname}${target.search}${target.hash}`;
          }
        } catch {}
        await recordSearchRecommendationClick(link);
        navigateWatch(link.href, { preserveUrl: !window.yourtubeIsWatchVisible?.() }) || navigateApp(link.href);
      }

      recommendationsList.addEventListener('click', async event => {
        if (event.target.closest('[data-channel-key]')) return;
        const link = event.target.closest('a.recommendation-link');
        if (!link || event.defaultPrevented || event.button !== 0) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          recordSearchRecommendationClick(link);
          return;
        }
        event.preventDefault();
        await navigateToRecommendation(link);
      });
      recommendationsList.addEventListener('auxclick', event => {
        if (event.target.closest('[data-channel-key]')) return;
        if (event.button !== 1) return;
        const link = event.target.closest('a.recommendation-link');
        if (link) recordSearchRecommendationClick(link);
      });
      watchApp.addEventListener('click', event => {
        const target = event.target.closest('[data-channel-key]');
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        navigateApp(localChannelUrl(target.dataset.channelKey));
      });
      watchApp.addEventListener('keydown', event => {
        const target = event.target.closest('[data-channel-key]');
        if (!target || !['Enter', ' '].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        navigateApp(localChannelUrl(target.dataset.channelKey));
      });

      function formatTime(seconds) {
        if (!Number.isFinite(seconds)) return '0:00';
        const value = Math.max(0, Math.floor(seconds));
        const hours = Math.floor(value / 3600);
        const minutes = Math.floor(value % 3600 / 60);
        const secs = value % 60;
        return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}` : `${minutes}:${String(secs).padStart(2, '0')}`;
      }

      function viewedLabel(count) {
        const value = Number(count) || 0;
        return `Viewed ${value} ${value === 1 ? 'time' : 'times'}`;
      }

      function publishedLabel(video, now = Date.now()) {
        const platform = video?.sourceProvider === 'yahoo' ? 'Yahoo Finance' : video?.sourceProvider === 'x' ? 'X' : 'YouTube';
        const context = Array.isArray(video?.details?.context) ? video.details.context : [];
        const publicationContext = context.find(item => ['uploaded', 'upload date', 'published', 'publication date', 'released', 'release date'].includes(String(item?.label || '').trim().toLowerCase()));
        const contextDate = publicationContext?.value;
        let raw = String(video?.publishedAt || video?.details?.publishedAt || contextDate || '');
        if (/^\d{8}$/.test(raw)) raw = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
        const precision = video?.publishedAtPrecision || video?.details?.publishedAtPrecision || (/T/.test(raw) ? 'exact' : 'date');
        const exactTime = precision === 'exact' ? Date.parse(raw) : NaN;
        let publishedValue = '';
        if (Number.isFinite(exactTime) && exactTime <= now) {
          const elapsed = now - exactTime;
          if (elapsed < 86_400_000) {
            const minutes = Math.max(1, Math.floor(elapsed / 60_000));
            publishedValue = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')} ago`;
          } else publishedValue = new Date(exactTime).toLocaleString();
        } else if (precision === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
          const date = new Date(`${raw}T00:00:00`);
          if (Number.isFinite(date.getTime())) publishedValue = date.toLocaleDateString();
        }
        const age = String(video?.publishedAge || video?.details?.publishedAge || '').trim()
          || String(video?.meta || '').match(/\b(?:\d+\s+)?(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s+ago\b/i)?.[0]
          || String(contextDate || '').match(/\b(?:\d+\s+)?(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s+ago\b/i)?.[0]
          || '';
        const value = publishedValue || age;
        return value ? `First published on ${platform} ${value}` : '';
      }

      function publishedMetadataValue(video) {
        const label = publishedLabel(video);
        return label ? label.replace(/^First published on\s+/, '') : '';
      }

      function setPublishedInfo(video) {
        const externalSource = ['x', 'yahoo'].includes(String(video?.sourceProvider || '').toLowerCase());
        const label = (!shortsMode || externalSource) && video ? publishedLabel(video) : '';
        publishedInfo.textContent = label;
        publishedInfo.hidden = !label;
      }

      function setSourceAvailabilityInfo(video) {
        const availability = video?.sourceAvailability || {};
        const publicStatus = availability.status === 'private' ? 'Public check: private' : availability.status === 'removed' ? 'YouTube reports removed' : availability.status === 'unavailable' ? 'Public check: uncertain' : availability.status === 'available' && availability.firstUnavailableAt ? 'Public access restored' : '';
        const browserStatus = availability.browserStatus === 'accessible' ? 'Signed-in browser: accessible' : availability.browserStatus === 'blocked' ? 'Signed-in browser: unavailable' : '';
        const recheckStatus = availability.recheck?.status === 'queued' || availability.recheck?.status === 'running' ? 'Checking source access' : availability.recheck?.status === 'waiting-extension' ? 'Waiting for signed-in browser' : availability.recheck?.status === 'complete' ? 'Source access check complete' : availability.recheck?.status === 'failed' ? 'Source access check failed' : '';
        const observedAt = Date.parse(availability.firstUnavailableAt || availability.lastCheckedAt || '');
        const observation = publicStatus && Number.isFinite(observedAt) ? ` · first observed ${new Date(observedAt).toLocaleString()}` : '';
        sourceAvailabilitySummary.textContent = [publicStatus && `${publicStatus}${observation}`, browserStatus, recheckStatus].filter(Boolean).join(' · ') || 'Source access history';
        const lastAvailableAt = Date.parse(availability.lastAvailableAt || '');
        const nextCheckAt = Date.parse(availability.nextCheckAt || '');
        const browserCheckedAt = Date.parse(availability.browserCheckedAt || '');
        sourceAvailabilityInfo.title = `Public server check · ${availability.confidence || 'not checked'} confidence. Last confirmed publicly available: ${Number.isFinite(lastAvailableAt) ? new Date(lastAvailableAt).toLocaleString() : 'not confirmed'}.${nextCheckAt > Date.now() ? ` Next public check: ${new Date(nextCheckAt).toLocaleString()}.` : ''}${browserStatus ? ` Signed-in browser checked: ${Number.isFinite(browserCheckedAt) ? new Date(browserCheckedAt).toLocaleString() : 'unknown'}.` : ''} ${availability.reason || availability.browserReason || ''}`;
        sourceAvailabilityEvents.replaceChildren();
        for (const event of availability.events || []) {
          const item = document.createElement('li');
          const summary = document.createElement('span');
          const method = String(event.accessMethod || '').replaceAll('-', ' ');
          summary.textContent = `${String(event.status || 'check').replaceAll('-', ' ')}${method ? ` · ${method}` : ''}${event.confidence ? ` · ${event.confidence} confidence` : ''}`;
          item.append(summary);
          if (event.reason) {
            const reason = document.createElement('div');
            reason.textContent = event.reason;
            item.append(reason);
          }
          const time = Date.parse(event.observedAt || '');
          if (Number.isFinite(time)) {
            const timestamp = document.createElement('div');
            timestamp.className = 'source-availability-event-time';
            timestamp.textContent = new Date(time).toLocaleString();
            item.append(timestamp);
          }
          sourceAvailabilityEvents.append(item);
        }
        sourceAvailabilityInfo.hidden = !publicStatus && !browserStatus && !recheckStatus;
      }

      // Panopticon layouts are reused when a Short is revisited or hydrated.
      const panopticonLayouts = new Map();
      let renderedPanopticonKey = '';
      function renderShortsWallpaper(info) {
        const wallpaper = watchApp.querySelector('#shorts-wallpaper');
        if (!wallpaper || !shortsMode) return;
        const key = JSON.stringify([info?.id || '', info?.publishedAt || '',
          info?.sourceDiscoveryLabel || '', info?.sourceViewCount ?? null,
          info?.sourceLikeCount ?? null, info?.sourceCommentCount ?? null, info?.sourceProvider || '', info?.trendContext || null]);
        if (key === renderedPanopticonKey) return;
        renderedPanopticonKey = key;
        const cached = panopticonLayouts.get(key);
        if (cached) {
          wallpaper.replaceChildren(cached.cloneNode(true));
          return;
        }
        const labels = [];
        const date = String(info?.publishedAt || '').trim();
        if (date && /^\d{4}-\d{2}-\d{2}/.test(date)) {
          const parsed = new Date(date);
          if (Number.isFinite(parsed.getTime())) {
            const exact = date.includes('T');
            labels.push('Published ' + new Intl.DateTimeFormat(undefined, {
              day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
              ...(exact ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : {})
            }).format(parsed) + (exact ? ' UTC' : ''));
          }
        }
        const trend = info?.trendContext;
        const rawDiscovery = String(info?.sourceDiscoveryLabel || '').trim();
        const discovery = rawDiscovery.replace(/^(?:X Explore|YouTube|Yahoo Finance)\s*[·›-]\s*/i, '').replace(/^YouTube\s+/i, '');
        if (trend?.label) labels.push(`X trend · ${String(trend.label).slice(0, 100)}`);
        if (discovery && discovery !== trend?.label && !/^(?:x|youtube|yahoo finance|bittorrent)(?: post)?$/i.test(discovery)) {
          labels.push((/^X Explore\s*[·›-]/i.test(rawDiscovery) ? 'Discovery · ' : '') + discovery.slice(0, 100));
        }
        if (Array.isArray(trend?.lines)) for (const line of trend.lines) {
          if (typeof line === 'string' && line.trim() && line !== discovery) labels.push(line.slice(0, 120));
        }
        if (trend?.observedAt && Number.isFinite(Date.parse(trend.observedAt))) {
          labels.push('Trend observed ' + new Intl.DateTimeFormat(undefined, {
            day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
          }).format(new Date(trend.observedAt)) + ' UTC');
        }
        const formatCount = value => {
          if (value === null || value === undefined || value === '') return null;
          const number = Number(value);
          return Number.isFinite(number) && number >= 0
            ? new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(number) : null;
        };
        const views = formatCount(info?.sourceViewCount);
        const likes = formatCount(info?.sourceLikeCount);
        const comments = formatCount(info?.sourceCommentCount);
        if (views !== null) labels.push(views + ' views');
        if (likes !== null) labels.push(likes + ' likes');
        if (comments !== null) labels.push(comments + (info?.sourceProvider === 'x' ? ' replies' : ' comments'));
        const provider = String(info?.sourceProvider || '').toLowerCase();
        const platforms = { youtube: 'YouTube', x: 'X', yahoo: 'Yahoo Finance', torrent: 'BitTorrent' };
        if (provider) labels.push(platforms[provider] || provider);
        wallpaper.replaceChildren();
        if (!labels.length) return;
        // Stable per-video variation avoids the background jumping on refresh.
        let seed = 2166136261;
        for (const char of String(info?.id || '')) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619) >>> 0;
        const random = () => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return seed / 4294967296;
        };
        const inks = ['#292b2e', '#34363a', '#414349', '#303236'];
        const fragment = document.createDocumentFragment();
        for (let row = 0; row < 7; row++) {
          for (let side = 0; side < 2; side++) {
            const span = document.createElement('span');
            span.textContent = labels[(row * 2 + side) % labels.length];
            span.style.top = `${8 + row * 14 + random() * 3}%`;
            span.style[side ? 'right' : 'left'] = `${2 + random() * 7}%`;
            span.style.setProperty('--wallpaper-size', `clamp(14px, ${1.15 + random() * 1.65}vw, 44px)`);
            span.style.setProperty('--wallpaper-ink', inks[Math.floor(random() * inks.length)]);
            fragment.append(span);
          }
        }
        panopticonLayouts.set(key, fragment.cloneNode(true));
        if (panopticonLayouts.size > 256) panopticonLayouts.delete(panopticonLayouts.keys().next().value);
        wallpaper.append(fragment);
      }

      function renderVideoDetails(info, resetDisclosure = true) {
        renderShortsWallpaper(info);
        if (!videoDetails || !info) { if (videoDetails) videoDetails.hidden = true; return; }
        const descriptionWasOpen = videoDescriptionDetails.open;
        const metadataWasOpen = videoExtraDetails.open;
        videoDetails.hidden = false;
        title.textContent = info.title || info.id || '';
        setSourceAvailabilityInfo(info);
        setChannelContent(channel, info.channel, info.channelKey || '');
        const avatarUrl = String(info.avatar || '').trim();
        channelAvatar.hidden = !avatarUrl;
        channelAvatarInitial.hidden = Boolean(avatarUrl);
        channelAvatarInitial.textContent = String(info.channel || 'YT').trim().split(/\s+/).map(part => part[0]).join('').slice(0, 2).toUpperCase() || 'YT';
        if (avatarUrl) {
          channelAvatar.onerror = () => { channelAvatar.hidden = true; channelAvatarInitial.hidden = false; };
          channelAvatar.src = avatarUrl;
        } else channelAvatar.removeAttribute('src');
        const details = info.details && typeof info.details === 'object' ? info.details : {};
        const setFact = (factId, valueId, value) => {
          const fact = watchApp.querySelector(`#${factId}`);
          const target = watchApp.querySelector(`#${valueId}`);
          const present = value !== null && value !== undefined && value !== '';
          fact.hidden = !present;
          target.textContent = present ? String(value) : '';
        };
        const duration = Number(info.duration) > 0 ? formatTime(Number(info.duration)) : String(info.duration || '').trim();
        setFact('detail-duration-fact', 'detail-duration', duration);
        setFact('detail-views-fact', 'detail-views', details.sourceViews == null ? '' : formatStatCount(details.sourceViews));
        setFact('detail-likes-fact', 'detail-likes', details.likes == null ? '' : formatStatCount(details.likes));
        setFact('detail-comments-fact', 'detail-comments', details.comments == null ? '' : formatStatCount(details.comments));
        setLocalPlayCount(info.viewCount);
        videoDescriptionCopy.textContent = String(details.description || '').trim();
        videoDescriptionDetails.hidden = !videoDescriptionCopy.textContent;
        videoDescriptionDetails.open = resetDisclosure ? false : descriptionWasOpen;

        const renderChips = (containerId, groupId, values) => {
          const container = watchApp.querySelector(`#${containerId}`);
          const group = watchApp.querySelector(`#${groupId}`);
          container.replaceChildren();
          const uniqueValues = [...new Set((Array.isArray(values) ? values : []).map(value => String(value || '').trim()).filter(Boolean))];
          group.hidden = uniqueValues.length === 0;
          for (const value of uniqueValues) {
            const chip = document.createElement('span');
            chip.className = 'video-metadata-chip';
            chip.textContent = value;
            container.append(chip);
          }
          return uniqueValues.length;
        };
        const renderMetadataGrid = (containerId, groupId, entries, formatValue = item => String(item.value)) => {
          const container = watchApp.querySelector(`#${containerId}`);
          const group = watchApp.querySelector(`#${groupId}`);
          container.replaceChildren();
          const rows = (Array.isArray(entries) ? entries : []).filter(item => item?.label && item.value !== null && item.value !== undefined && item.value !== '');
          group.hidden = rows.length === 0;
          for (const item of rows) {
            const cell = document.createElement('div');
            cell.className = 'video-metadata-item';
            const label = document.createElement('span');
            label.textContent = item.label;
            const value = document.createElement('strong');
            value.textContent = formatValue(item);
            cell.append(label, value);
            container.append(cell);
          }
          return rows.length;
        };
        let groupCount = 0;
        groupCount += Number(renderChips('video-categories', 'video-categories-group', details.categories) > 0);
        groupCount += Number(renderChips('video-tags', 'video-tags-group', details.tags) > 0);
        const provenanceLabels = [...new Set((Array.isArray(info.provenance) ? info.provenance : []).map(item => String(item?.sourceLabel || item?.sourceType || '').trim()).filter(Boolean))];
        groupCount += Number(renderChips('video-provenance', 'video-provenance-group', provenanceLabels) > 0);
        groupCount += Number(renderMetadataGrid('video-technical', 'video-technical-group', details.technical, item =>
          item.label === 'Estimated source size' ? formatBytes(item.value) : String(item.value)) > 0);
        let contextRows = Array.isArray(details.context) ? [...details.context] : [];
        const firstPublished = publishedMetadataValue(info);
        if (firstPublished) {
          contextRows = contextRows.filter(item => !['uploaded', 'upload date', 'published', 'publication date', 'released', 'release date'].includes(String(item?.label || '').trim().toLowerCase()));
          contextRows.unshift({ label: 'First published on', value: firstPublished });
        }
        if (info.id) contextRows.push({ label: 'Video ID', value: info.id });
        if (info.topic) contextRows.push({ label: 'YourTube topic', value: info.topic });
        if (details.channelFollowers != null) contextRows.push({ label: 'Channel subscribers', value: formatStatCount(details.channelFollowers) });
        if (info.downloadStatus === 'ready' && Number(info.localFileSizeBytes) > 0) {
          contextRows.push({ label: 'Local copy', value: formatBytes(info.localFileSizeBytes) });
          if (info.partialVideoSeconds > 0) contextRows.push({ label: 'Saved partial', value: formatTime(info.partialVideoSeconds) });
          const integrityLabels = { verified: 'Verified', 'container-checked': 'Container checked', failed: 'Check failed', unchecked: 'Not checked' };
          contextRows.push({ label: 'Integrity', value: integrityLabels[info.integrityStatus] || 'Pending check' });
        }
        const capturedAt = Date.parse(details.capturedAt || '');
        if (Number.isFinite(capturedAt)) contextRows.push({ label: 'Metadata captured', value: new Date(capturedAt).toLocaleString() });
        if (details.metadataSource) contextRows.push({ label: 'Metadata source', value: details.metadataSource });
        groupCount += Number(renderMetadataGrid('video-context', 'video-context-group', contextRows) > 0);
        const chapterRows = (Array.isArray(details.chapters) ? details.chapters : []).map(chapter => ({
          label: formatTime(Number(chapter.start) || 0), value: String(chapter.title || '').trim()
        }));
        groupCount += Number(renderMetadataGrid('video-chapters', 'video-chapters-group', chapterRows) > 0);
        videoExtraDetails.hidden = groupCount === 0;
        watchApp.querySelector('#video-extra-summary-count').textContent = groupCount ? `${groupCount} ${groupCount === 1 ? 'group' : 'groups'}` : '';
        videoExtraDetails.open = resetDisclosure ? false : metadataWasOpen;
        setWatchPreferenceState(info);
      }

      function setWatchPreferenceState(info = activeVideoInfo) {
        if (!watchVideoLikeButton || !watchVideoKeepButton) return;
        const hasVideo = Boolean(info?.id) && !shortsMode;
        const actions = watchVideoLikeButton.closest('.video-preference-actions');
        if (actions) actions.hidden = !hasVideo;
        const liked = Number(info?.liked) === 1 || info?.liked === true;
        const kept = Number(info?.kept) === 1 || info?.kept === true;
        watchVideoLikeButton.hidden = !hasVideo;
        watchVideoKeepButton.hidden = !hasVideo;
        watchVideoLikeButton.disabled = !hasVideo || videoPreferenceSaving;
        watchVideoKeepButton.disabled = !hasVideo || videoPreferenceSaving;
        watchVideoLikeButton.setAttribute('aria-pressed', String(liked));
        watchVideoKeepButton.setAttribute('aria-pressed', String(kept));
        watchVideoLikeButton.setAttribute('aria-label', liked ? 'Unlike this video' : 'Like this video');
        watchVideoKeepButton.setAttribute('aria-label', kept ? 'Remove this video from Kept' : 'Keep this video');
        watchVideoLikeButton.title = liked ? 'Unlike this video' : 'Like this video';
        watchVideoKeepButton.title = kept ? keptLocalStatusTitle(true, info.keptLocal) : keptLocalStatusTitle(false);
        watchVideoLikeLabel.textContent = liked ? 'Liked' : 'Like';
        watchVideoKeepLabel.textContent = kept && ['queued', 'copying', 'retry', 'waiting-drive', 'waiting-media'].includes(info.keptLocal?.status)
          ? 'Saving' : kept ? 'Kept' : 'Keep';
        scheduleKeptLocalStatusRefresh(info.id);
      }

      async function toggleWatchVideoPreference(action) {
        const info = activeVideoInfo;
        if (!info?.id || shortsMode || videoPreferenceSaving || !['like', 'keep'].includes(action)) return;
        const targetId = info.id;
        const field = action === 'like' ? 'liked' : 'kept';
        const current = Number(info[field]) === 1 || info[field] === true;
        const previousKeptLocal = info.keptLocal;
        const next = !current;
        const requestToken = ++videoPreferenceRequestToken;
        let failureMessage = '';
        videoPreferenceSaving = true;
        info[field] = next ? 1 : 0;
        setWatchPreferenceState(info);
        try {
          const response = await fetch('/api/video-feedback', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ videoId: targetId, action, [action === 'like' ? 'liked' : 'kept']: next })
          });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error || 'Your video preference could not be saved.');
          if (requestToken !== videoPreferenceRequestToken || targetId !== videoId || activeVideoInfo !== info) return;
          info[field] = result[field] ? 1 : 0;
          if (action === 'keep') info.keptLocal = result.keptLocal || info.keptLocal;
        } catch (error) {
          if (requestToken !== videoPreferenceRequestToken || targetId !== videoId || activeVideoInfo !== info) return;
          info[field] = current ? 1 : 0;
          if (action === 'keep') info.keptLocal = previousKeptLocal;
          failureMessage = error.message || 'Could not save this preference. Try again.';
        } finally {
          if (requestToken === videoPreferenceRequestToken && targetId === videoId && activeVideoInfo === info) {
            videoPreferenceSaving = false;
            setWatchPreferenceState(info);
            if (action === 'keep') setShortsKeepState(info.kept, false);
            if (failureMessage) (action === 'like' ? watchVideoLikeButton : watchVideoKeepButton).title = failureMessage;
          }
        }
      }

      function setLocalPlayCount(count) {
        viewCount.textContent = formatStatCount(count);
      }

      async function hydratePrefetchedVideoDetails(id, startToken) {
        try {
          const response = await fetch(`/api/videos/${encodeURIComponent(id)}`, { cache: 'no-store' });
          if (!response.ok) return;
          const info = await response.json();
          if (startToken !== playerStartToken || videoId !== id || !activeVideoInfo) return;
          activeVideoInfo = { ...activeVideoInfo, ...info };
          setPublishedInfo(activeVideoInfo);
          updateSourceIdentity(activeVideoInfo);
          renderVideoDetails(activeVideoInfo, false);
          setShortsKeepState(activeVideoInfo.kept, !shortsMode);
        } catch {}
      }

      function setChannelContent(element, name, channelKey = '') {
        const label = cleanChannelLabel(name) || 'Channel unavailable';
        const localUrl = localChannelUrl(channelKey);
        if (localUrl !== '/') {
          const link = document.createElement('a');
          link.className = 'watch-channel-link';
          link.href = localUrl;
          link.textContent = label;
          element.replaceChildren(link);
        } else element.textContent = label;
      }

      function localChannelUrl(input) {
        let key = String(input || '').trim().replace(/^\/+|\/+$/g, '');
        const parts = key.split('/').filter(Boolean);
        key = parts[0]?.startsWith('@') ? parts[0] : parts.length > 1 && ['channel', 'user', 'c'].includes(parts[0]) ? `${parts[0]}/${parts[1]}` : key;
        if (!/^(?:@[\p{L}\p{N}._-]{3,100}|channel\/UC[A-Za-z0-9_-]{20,32}|(?:user|c)\/[\p{L}\p{N}._-]{1,100})$/u.test(key)) return '/';
        const path = key.startsWith('@') ? `@${encodeURIComponent(key.slice(1))}` : key.split('/').map(encodeURIComponent).join('/');
        return `/channel/${path}/videos`;
      }

      function cleanRepeatedLabel(value) {
        const normalized = String(value || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
        const words = normalized ? normalized.split(' ') : [];
        for (let phraseLength = 1; phraseLength <= Math.floor(words.length / 2); phraseLength++) {
          if (words.length % phraseLength !== 0) continue;
          const phrase = words.slice(0, phraseLength);
          if (phraseLength === 1 && phrase[0].length < 7) continue;
          if (words.every((word, index) => word.toLocaleLowerCase() === phrase[index % phraseLength].toLocaleLowerCase())) {
            return phrase.join(' ');
          }
        }
        return normalized;
      }

      function cleanChannelLabel(value) {
        return cleanRepeatedLabel(String(value || '').replace(/(?:\s*[·•]\s*)+$/u, ''));
      }

      function updateSourceIdentity(info) {
        const provider = info?.sourceProvider || '';
        const isX = provider === 'x';
        const isYahoo = provider === 'yahoo';
        const isYouTube = !isX && !isYahoo;
        videoSourceKicker.textContent = isX ? 'X video' : isYahoo ? 'Yahoo Finance video' : 'YouTube video';
        if (isYouTube && !info?.id) {
          sourceOrigin.hidden = true;
          sourceOriginLink.removeAttribute('href');
          return;
        }
        let href = '';
        if (isYouTube && /^[A-Za-z0-9_-]{11}$/.test(String(info.id || ''))) href = `https://www.youtube.com/watch?v=${encodeURIComponent(info.id)}`;
        else try {
          const source = new URL(info.sourceUrl || '');
          const allowedHost = isX
            ? ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(source.hostname)
            : source.hostname === 'yahoo.com' || source.hostname.endsWith('.yahoo.com');
          if (source.protocol === 'https:' && allowedHost) href = source.href;
        } catch {}
        const mark = sourceOrigin.querySelector('.source-origin-mark');
        mark.classList.toggle('is-youtube', isYouTube);
        mark.textContent = isX ? '𝕏' : isYahoo ? 'Y!' : '▶';
        mark.setAttribute('aria-label', isX ? 'Source X' : isYahoo ? 'Source Yahoo Finance' : 'Source YouTube');
        sourceOriginLink.textContent = isX ? 'Original post on X' : isYahoo ? 'Original video on Yahoo Finance' : 'Original video on YouTube';
        if (href) sourceOriginLink.href = href;
        else sourceOriginLink.removeAttribute('href');
        sourceOrigin.hidden = !href;
      }

      function buildPlayer(source, videoTitle, resumeAt = 0, mediaExtension = 'webm', resumePositionPromise = null, playbackOptions = {}) {
        clearPlayerGlobalListeners();
        stage.removeAttribute('aria-busy');
        stage.classList.remove('is-acquiring');
        const activeVideoId = videoId;
        const activeShortsPlaybackGeneration = shortsMode ? shortsPlaybackGeneration : null;
        const mountedShortVideo = shortsMode
          ? stage.querySelector('.player-shell video[data-yourtube-media-kind="short"]')
          : null;
        const existingShortsTrack = shortsMode ? findShortsVideoTrack() : null;
        const bufferedShortVideo = shortsMode ? takeBufferedShort(activeVideoId) : null;
        let shortsCanvasMotion = null;
        if (mountedShortVideo && mountedShortVideo !== bufferedShortVideo
          && mountedShortVideo.dataset.yourtubeVideoId !== activeVideoId) parkShortsVideo(mountedShortVideo);
        const reusableShortVideo = bufferedShortVideo
          || (mountedShortVideo?.dataset.yourtubeVideoId === activeVideoId ? mountedShortVideo : null);
        if (reusableShortVideo?.error) {
          reusableShortVideo.removeAttribute('src');
          reusableShortVideo.load();
        }
        const activePlaylistId = playlistId;
        const restoringMiniSession = miniRestorePending;
        const livePlayback = playbackOptions.live === true;
        let liveSessionToken = livePlayback ? String(playbackOptions.sessionToken || '') : '';
        let liveStreamSource = source;
        // A browser can pause a media element itself when an HLS connection
        // drops. Keep that separate from the user's deliberate play/pause choice.
        let livePlaybackShouldResume = livePlayback;
        let liveRecoveryInFlight = false;
        let liveRecoveryAttempts = 0;
        let liveStallTimer = null;
        let liveStallTimerDueAt = 0;
        let liveBufferRecoveryAttempts = 0;
        let liveRecoveryHealthyTimer = null;
        let scheduleLiveStallRecovery = () => {};
        let recoverLivePlayback = async () => {};
        const clearLiveStallTimer = () => {
          clearTimeout(liveStallTimer);
          liveStallTimer = null;
          liveStallTimerDueAt = 0;
        };
        const shell = document.createElement('div');
        shell.className = 'player-shell';
        shell.tabIndex = 0;
        shell.setAttribute('aria-label', `${videoTitle} ${livePlayback ? 'live stream' : 'local video'} player`);
        shell.innerHTML = `
          ${shortsMode
            ? '<div class="shorts-video-viewport"><div class="shorts-video-track"><div class="shorts-video-slot"><video playsinline preload="auto"></video></div></div></div>'
            : '<video playsinline preload="metadata"></video>'}
          <span class="live-now-indicator" ${livePlayback ? '' : 'hidden'} role="status">LIVE NOW</span>
          <button class="shorts-sound-prompt" type="button" aria-label="Turn on sound" hidden>Sound off · Tap for sound</button>
          <div class="player-title"></div>
          <div class="shorts-caption" hidden><div class="shorts-caption-channel"><img class="shorts-caption-avatar" alt="" hidden><span class="shorts-caption-initial" aria-hidden="true"></span><strong class="shorts-caption-channel-name"></strong><span class="shorts-caption-source" role="img" hidden></span></div><div class="shorts-caption-title"></div><a class="shorts-caption-original-link" hidden target="_blank" rel="noopener noreferrer"><span>Open original</span><span aria-hidden="true">↗</span></a></div>
          <button class="center-play" type="button" aria-label="Play video">▶</button>
          <div class="player-controls">
            <div class="seek-row"><input class="seek" type="range" min="0" max="1000" value="0" aria-label="Seek video" /></div>
            <div class="control-row">
              <button class="control-button play-toggle" type="button" aria-label="Play">▶</button>
              <div class="volume-control">
                <button class="control-button mute-toggle" type="button" aria-label="Mute">🔊</button>
                <input class="volume" type="range" min="0" max="1" step="0.05" value="1" aria-label="Volume" />
              </div>
              <span class="time-display"><span class="current-time">0:00</span> / <span class="duration">0:00</span></span>
              <span class="control-spacer"></span>
              <select class="speed-select" aria-label="Playback speed" title="Playback speed">
                <option value="0.5">0.5×</option><option value="0.75">0.75×</option><option value="1" selected>1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="1.75">1.75×</option><option value="2">2×</option>
              </select>
              <select class="subtitle-select" aria-label="Choose subtitles" title="Choose subtitles" hidden>
                <option value="-1">Subtitles off</option>
              </select>
              <button class="control-button repeat-toggle" type="button" aria-label="Repeat video off" aria-pressed="false" title="Repeat video off"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h11.2l-2.1-2.1L17.5 3.5 22 8l-4.5 4.5-1.4-1.4L18.2 9H7a3 3 0 0 0-3 3v1H2v-1a5 5 0 0 1 5-5Zm10 10H5.8l2.1 2.1-1.4 1.4L2 16l4.5-4.5 1.4 1.4L5.8 15H17a3 3 0 0 0 3-3v-1h2v1a5 5 0 0 1-5 5Z"/></svg></button>
              <a class="control-button download-link" aria-label="Download local video" title="Download video">⇩</a>
              <button class="control-button expand-toggle" type="button" aria-label="Expand video layout" aria-pressed="false" title="Expand video layout">▭</button>
              <button class="control-button fullscreen-toggle" type="button" aria-label="Full screen" title="Full screen">⛶</button>
            </div>
          </div>`;
        let video = shell.querySelector('video');
        if (reusableShortVideo) {
          video.replaceWith(reusableShortVideo);
          video = reusableShortVideo;
          video.querySelectorAll('track').forEach(track => track.remove());
        }
        if (shortsMode) {
          const newTrack = shell.querySelector('.shorts-video-track');
          if (existingShortsTrack && existingShortsTrack !== newTrack) newTrack.replaceWith(existingShortsTrack);
          shortsCanvasMotion = configureShortsVideoCanvas(existingShortsTrack || newTrack, activeVideoId, video, { deferTransform: true });
        }
        // Shorts loop in place. Feed movement is always an explicit user action.
        video.loop = Boolean(shortsMode);
        video.playbackRate = 1;
        const playerLifecycle = new AbortController();
        activePlayerLifecycle = playerLifecycle;
        const bindVideo = (type, listener, options = {}) => video.addEventListener(type, listener, { ...options, signal: playerLifecycle.signal });
        if (livePlayback) {
          shell.classList.add('is-live');
          video.dataset.yourtubeLivePlayback = 'true';
          video.dataset.yourtubeLivePlaybackSession = liveSessionToken;
          livePlaybackSessions.set(liveSessionToken, { token: liveSessionToken, hls: null, video });
          bindVideo('yourtube-dispose-live-playback', () => {
            clearLiveStallTimer();
            clearTimeout(liveRecoveryHealthyTimer);
            releaseLivePlaybackSession(liveSessionToken, { reason: 'player-disposed' });
          }, { once: true });
        } else {
          delete video.dataset.yourtubeLivePlayback;
          delete video.dataset.yourtubeLivePlaybackSession;
        }
        const shortsSoundPrompt = shell.querySelector('.shorts-sound-prompt');
        const shortsCaption = shell.querySelector('.shorts-caption');
        const shortsAvatar = shortsCaption.querySelector('.shorts-caption-avatar');
        const shortsChannelName = shortsCaption.querySelector('.shorts-caption-channel-name');
        const shortsCaptionTitle = shortsCaption.querySelector('.shorts-caption-title');
        const shortsCaptionSource = shortsCaption.querySelector('.shorts-caption-source');
        const shortsOriginalLink = shortsCaption.querySelector('.shorts-caption-original-link');
        const shortsInitial = shortsCaption.querySelector('.shorts-caption-initial');
        const storedChannelName = cleanChannelLabel(activeVideoInfo?.channel || '');
        const channelKey = String(activeVideoChannelKey || '').trim();
        const channelFallback = channelKey.startsWith('@') ? channelKey : 'YouTube creator';
        const captionChannelName = storedChannelName && !/^(?:youtube|channel unavailable)$/i.test(storedChannelName)
          ? storedChannelName
          : channelFallback;
        shortsCaption.hidden = !shortsMode;
        const sourceProvider = String(activeVideoInfo?.sourceProvider || 'youtube').toLowerCase();
        const sourceBadge = ({
          youtube: { label: 'YouTube', mark: '▶' },
          x: { label: 'X', mark: '𝕏' },
          yahoo: { label: 'Yahoo Finance', mark: 'Y!' },
          torrent: { label: 'BitTorrent', mark: 'BT' }
        })[sourceProvider] || {
          label: sourceProvider.replace(/[-_]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase()) || 'Unknown source',
          mark: sourceProvider.slice(0, 2).toUpperCase() || '?'
        };
        shortsCaptionSource.dataset.provider = sourceProvider;
        shortsCaptionSource.textContent = sourceBadge.mark;
        shortsCaptionSource.title = `Source: ${sourceBadge.label}`;
        shortsCaptionSource.setAttribute('aria-label', `Source: ${sourceBadge.label}`);
        shortsCaptionSource.hidden = false;
        const sourceLabel = sourceBadge.label;
        let originalUrl = String(activeVideoInfo?.sourceUrl || activeVideoInfo?.url || '').trim();
        if (!originalUrl && sourceProvider === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(activeVideoId)) {
          originalUrl = `https://www.youtube.com/shorts/${encodeURIComponent(activeVideoId)}`;
        }
        try {
          const parsedOriginalUrl = new URL(originalUrl);
          const allowedHosts = sourceProvider === 'x'
            ? ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']
            : sourceProvider === 'yahoo'
              ? ['finance.yahoo.com', 'www.finance.yahoo.com']
              : ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtu.be'];
          const validOriginalUrl = parsedOriginalUrl.protocol === 'https:' && allowedHosts.includes(parsedOriginalUrl.hostname.toLowerCase());
          shortsOriginalLink.hidden = !shortsMode || !validOriginalUrl;
          if (validOriginalUrl) {
            shortsOriginalLink.href = parsedOriginalUrl.href;
            shortsOriginalLink.setAttribute('aria-label', `Open original ${sourceLabel} video in a new tab`);
            shortsOriginalLink.querySelector('span').textContent = `Open original on ${sourceLabel}`;
          } else {
            shortsOriginalLink.removeAttribute('href');
          }
        } catch {
          shortsOriginalLink.hidden = true;
          shortsOriginalLink.removeAttribute('href');
        }
        shortsChannelName.textContent = captionChannelName;
        shortsCaptionTitle.textContent = videoTitle;
        shortsInitial.textContent = [...captionChannelName.trim()][0]?.toUpperCase() || 'Y';
        shortsInitial.hidden = false;
        shortsAvatar.hidden = true;
        if (activeVideoInfo?.avatar) {
          shortsAvatar.src = activeVideoInfo.avatar;
          shortsAvatar.hidden = false;
          shortsInitial.hidden = true;
          shortsAvatar.addEventListener('error', () => { shortsAvatar.hidden = true; shortsInitial.hidden = false; }, { once: true });
        }
        const isCurrentPlayer = () => video.isConnected && videoId === activeVideoId
          && video.dataset.yourtubeVideoId === activeVideoId
          && (activeShortsPlaybackGeneration === null || activeShortsPlaybackGeneration === shortsPlaybackGeneration);
        const isLiveSessionCurrent = (token = liveSessionToken) => livePlayback && livePlaybackSessions.get(token)?.video === video;
        const playButtons = [shell.querySelector('.center-play'), shell.querySelector('.play-toggle')];
        const seek = shell.querySelector('.seek');
        const volume = shell.querySelector('.volume');
        const time = shell.querySelector('.current-time');
        const duration = shell.querySelector('.duration');
        const mute = shell.querySelector('.mute-toggle');
        const controls = shell.querySelector('.player-controls');
        const initialAudioSettings = readPlaybackAudioSettings();
        video.volume = initialAudioSettings.volume;
        video.muted = initialAudioSettings.muted;
        volume.value = String(initialAudioSettings.volume);
        const syncVolumeControls = () => {
          volume.value = String(video.volume);
          mute.textContent = video.muted || video.volume === 0 ? '🔇' : video.volume < 0.5 ? '🔉' : '🔊';
          mute.setAttribute('aria-label', video.muted || video.volume === 0 ? 'Unmute' : 'Mute');
        };
        syncVolumeControls();
        const subtitleSelect = shell.querySelector('.subtitle-select');
        const subtitleDescriptors = Array.isArray(activeVideoInfo?.subtitles) ? activeVideoInfo.subtitles : [];
        const getCaptionTracks = () => {
          return Array.from(video.textTracks || []).filter(track => ['captions', 'subtitles'].includes(track.kind));
        };
        const updateSubtitleSelector = () => {
          const tracks = getCaptionTracks();
          const currentOptions = Array.from(subtitleSelect.options).slice(1).map(option => option.textContent);
          const labels = tracks.map((track, index) => track.label || track.language || `Subtitle ${index + 1}`);
          const tracksChanged = labels.length !== currentOptions.length || labels.some((label, index) => label !== currentOptions[index]);
          if (tracksChanged) {
            subtitleSelect.replaceChildren(new Option('Subtitles off', '-1'));
            labels.forEach((label, index) => subtitleSelect.add(new Option(label, String(index))));
          }
          subtitleSelect.hidden = tracks.length === 0 && subtitleDescriptors.length === 0;
          subtitleSelect.disabled = tracks.length === 0;
          const activeIndex = tracks.findIndex(track => track.mode === 'showing');
          subtitleSelect.value = activeIndex >= 0 ? String(activeIndex) : '-1';
        };
        subtitleSelect.addEventListener('change', event => {
          event.stopPropagation();
          const tracks = getCaptionTracks();
          const selectedIndex = Number(subtitleSelect.value);
          tracks.forEach((track, index) => { track.mode = index === selectedIndex ? 'showing' : 'disabled'; });
          updateSubtitleSelector();
        });
        bindVideo('loadedmetadata', updateSubtitleSelector);
        video.textTracks?.addEventListener?.('addtrack', updateSubtitleSelector, { signal: playerLifecycle.signal });
        subtitleDescriptors.forEach((descriptor, index) => {
          const trackElement = document.createElement('track');
          trackElement.kind = descriptor.kind === 'captions' ? 'captions' : 'subtitles';
          trackElement.label = descriptor.label || descriptor.language || `Subtitle ${index + 1}`;
          const language = String(descriptor.language || '').trim().replace(/[^a-z0-9-]/gi, '').slice(0, 35);
          if (language) trackElement.srclang = language;
          trackElement.src = descriptor.src;
          trackElement.addEventListener('load', updateSubtitleSelector, { signal: playerLifecycle.signal });
          video.append(trackElement);
          if (trackElement.track) trackElement.track.mode = 'disabled';
        });
        updateSubtitleSelector();
        let hideTimer;
        let wasPlayingBeforeSeek = false;
        let viewRecorded = false;
        let progressSavedAt = 0;
        let finished = false;
        const playbackSessionId = globalThis.crypto?.randomUUID?.()
          || 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, character => {
            const value = Math.floor(Math.random() * 16);
            return (character === 'x' ? value : (value & 3) | 8).toString(16);
          });
        let playbackSequence = 0;
        let playbackMilliseconds = 0;
        let contentMilliseconds = 0;
        let playbackAdvancing = false;
        let lastPlaybackSample = null;
        const resetPlaybackSample = () => {
          lastPlaybackSample = { wall: performance.now(), media: Number(video.currentTime) || 0, rate: Number(video.playbackRate) || 1 };
        };
        const samplePlayback = () => {
          const wall = performance.now();
          const media = Number(video.currentTime);
          const previous = lastPlaybackSample;
          if (previous && playbackAdvancing && !video.seeking && Number.isFinite(media)) {
            const elapsedWall = Math.max(0, wall - previous.wall);
            const elapsedContent = (media - previous.media) * 1000;
            const rate = Math.max(0.01, Number(previous.rate) || 1);
            // A seek or discontinuity is not viewing. Normal advancement is
            // bounded by elapsed wall time and the rate in effect for this sample.
            if (elapsedContent > 0 && elapsedContent <= elapsedWall * rate + 500) {
              playbackMilliseconds += Math.round(Math.min(elapsedWall, elapsedContent / rate));
              contentMilliseconds += Math.round(elapsedContent);
            }
          }
          if (Number.isFinite(media)) lastPlaybackSample = { wall, media, rate: Number(video.playbackRate) || 1 };
        };
        let requestedResumePosition = livePlayback ? 0 : Math.max(0, Number(resumeAt) || 0);
        let resumeLookupPending = !livePlayback && Boolean(resumePositionPromise);
        let resumePositionReady = livePlayback || (!resumeLookupPending && (restoringMiniSession ? requestedResumePosition <= 0.5 : requestedResumePosition <= 5));
        let resumeSeekTarget = null;
        let mediaDataReady = false;
        let playbackStarted = false;
        let mutedAutoplayFallback = false;
        const downloadLink = shell.querySelector('.download-link');
        if (!livePlayback) downloadLink.href = source;
        else downloadLink.hidden = true;
        const filename = videoTitle.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || activeVideoId;
        if (!livePlayback) downloadLink.download = `${filename}.${mediaExtension}`;
        // Shorts autoplay when ready, independently of the regular video's Up
        // Next preference; feed movement remains an explicit user action.
        // Start through the player lifecycle below. A warmed Shorts buffer may
        // already have fired `loadeddata`; native autoplay can race that
        // lifecycle and leave a promoted item paused or on the previous frame.
        video.autoplay = livePlayback;
        video.dataset.yourtubeVideoId = activeVideoId;
        delete video.dataset.yourtubeBufferedShortId;
        const mediaKind = shortsMode || activeVideoInfo?.kind === 'short' ? 'short' : 'normal';
        video.dataset.yourtubeMediaKind = mediaKind;
        if (!livePlayback) {
          const mediaUrl = new URL(source, window.location.origin).href;
          const mediaAlreadyRequested = video.src === mediaUrl;
          if (!mediaAlreadyRequested) {
            video.src = mediaUrl;
            video.load();
          }
        } else {
          video.removeAttribute('src');
          video.load();
        }
        shell.querySelector('.player-title').textContent = videoTitle;
        stage.classList.add('playing');
        stage.replaceChildren(shell);
        if (shortsMode && shortsDirectSelection && !shortsFeedHasLoaded) {
          video.addEventListener('playing', () => {
            const loadNavigation = () => {
              if (shortsMode && !shortsFeedHasLoaded) void loadShortsFeed({ coordinate: false });
            };
            if ('requestIdleCallback' in window) window.requestIdleCallback(loadNavigation, { timeout: 2500 });
            else setTimeout(loadNavigation, 200);
          }, { once: true });
        }
        if (shortsCanvasMotion) requestAnimationFrame(() => {
          if (shortsCanvasMotion.track.isConnected && video.isConnected
            && video.dataset.yourtubeVideoId === activeVideoId) shortsCanvasMotion.track.style.transform = shortsCanvasMotion.to;
        });
        window.dispatchEvent(new CustomEvent('yourtube-main-video-ready', { detail: { video, id: activeVideoId, title: videoTitle, channel: activeVideoInfo?.channel || '', avatar: activeVideoInfo?.avatar || '', thumbnail: activeVideoInfo?.thumbnail || '', kind: mediaKind, resumeAt, miniRestore: miniRestorePending, shortsMode: mediaKind === 'short' } }));
        miniRestorePending = false;
        const updatePlayState = () => {
          const reconnecting = livePlayback && shell.classList.contains('is-live-reconnecting');
          const playing = reconnecting ? livePlaybackShouldResume : !video.paused;
          shell.classList.toggle('is-playing', playing);
          shell.querySelector('.play-toggle').textContent = playing ? '❚❚' : '▶';
          shell.querySelector('.play-toggle').setAttribute('aria-label', playing ? 'Pause' : 'Play');
          shell.querySelector('.center-play').textContent = playing ? '❚❚' : '▶';
          shell.querySelector('.center-play').setAttribute('aria-label', playing ? 'Pause video' : 'Play video');
        };
        const enableShortsSound = event => {
          event?.stopPropagation();
          if (!mutedAutoplayFallback) return;
          delete video.dataset.yourtubeMutedAutoplayFallback;
          video.muted = false;
          mutedAutoplayFallback = false;
          shortsSoundPrompt.hidden = true;
          savePlaybackAudioSettings(video);
          video.play().catch(() => {});
        };
        shortsSoundPrompt.addEventListener('click', enableShortsSound);
        const togglePlayback = () => {
          if (mutedAutoplayFallback) {
            delete video.dataset.yourtubeMutedAutoplayFallback;
            video.muted = false;
            mutedAutoplayFallback = false;
            shortsSoundPrompt.hidden = true;
            savePlaybackAudioSettings(video);
            if (!video.paused) return;
          }
          const reconnecting = livePlayback && shell.classList.contains('is-live-reconnecting');
          const shouldPlay = reconnecting ? !livePlaybackShouldResume : video.paused;
          if (livePlayback) livePlaybackShouldResume = shouldPlay;
          if (!shouldPlay) video.pause();
          else if (!liveRecoveryInFlight) video.play().catch(() => {});
          updatePlayState();
        };
        const showControls = () => {
          shell.classList.remove('controls-hidden');
          clearTimeout(hideTimer);
          if (!video.paused) hideTimer = setTimeout(() => shell.classList.add('controls-hidden'), 2600);
        };
        const applyResumePosition = () => {
          if (livePlayback) return true;
          if (resumeLookupPending) return false;
          if (resumePositionReady) return true;
          const durationValue = Number(video.duration);
          if (!Number.isFinite(durationValue) || durationValue <= 0) return false;
          const target = restoringMiniSession
            ? Math.min(requestedResumePosition, Math.max(0, durationValue - 0.25))
            : requestedResumePosition > 5 && requestedResumePosition < durationValue - 5 ? requestedResumePosition : 0;
          if (target <= 0.5) {
            resumePositionReady = true;
            return true;
          }
          resumeSeekTarget = target;
          if (video.seeking) return false;
          if (Math.abs((Number(video.currentTime) || 0) - target) <= 1) {
            resumePositionReady = true;
            return true;
          }
          try { video.currentTime = target; } catch { return false; }
          return false;
        };
        const tryStartPlayback = () => {
          if (!isCurrentPlayer() || !mediaDataReady || resumeLookupPending || !resumePositionReady || playbackStarted) return;
          playbackStarted = true;
          video.play().then(() => {
            if (!isCurrentPlayer()) video.pause();
          }).catch(async error => {
            if (!isCurrentPlayer()) {
              video.pause();
              return;
            }
            if (error?.name === 'NotAllowedError') {
              if (shortsMode && isCurrentPlayer()) {
                video.dataset.yourtubeMutedAutoplayFallback = 'true';
                video.muted = true;
                try {
                  await video.play();
                  if (!isCurrentPlayer()) return;
                  mutedAutoplayFallback = true;
                  shortsSoundPrompt.hidden = false;
                } catch {
                  video.muted = false;
                  shell.querySelector('.center-play').title = 'Tap to start playback.';
                  video.dataset.yourtubeAutoplayBlocked = 'true';
                  window.dispatchEvent(new CustomEvent('yourtube-autoplay-blocked', { detail: { id: activeVideoId } }));
                  delete video.dataset.yourtubeMutedAutoplayFallback;
                }
              } else {
                shell.querySelector('.center-play').title = 'Your browser blocked autoplay. Click to play.';
                video.dataset.yourtubeAutoplayBlocked = 'true';
                window.dispatchEvent(new CustomEvent('yourtube-autoplay-blocked', { detail: { id: activeVideoId } }));
              }
            }
          });
        };
        const confirmResumeSeek = () => {
          if (!resumePositionReady && resumeSeekTarget !== null && !video.seeking
            && Math.abs((Number(video.currentTime) || 0) - resumeSeekTarget) <= 1) resumePositionReady = true;
          tryStartPlayback();
        };
        if (!livePlayback && resumePositionPromise) {
          Promise.resolve(resumePositionPromise).then(position => {
            if (!isCurrentPlayer()) return;
            requestedResumePosition = Math.max(0, Number(position) || 0);
            resumeLookupPending = false;
            resumeSeekTarget = null;
            resumePositionReady = restoringMiniSession ? requestedResumePosition <= 0.5 : requestedResumePosition <= 5;
            if (!resumePositionReady && mediaDataReady) applyResumePosition();
            tryStartPlayback();
          }).catch(() => {
            if (!isCurrentPlayer()) return;
            requestedResumePosition = 0;
            resumeLookupPending = false;
            resumePositionReady = true;
            tryStartPlayback();
          });
        }
        const updateSeek = () => {
          if (livePlayback) return;
          const ratio = video.duration ? video.currentTime / video.duration : 0;
          seek.value = String(Math.round(ratio * 1000));
          seek.style.setProperty('--played', `${ratio * 100}%`);
          time.textContent = formatTime(video.currentTime);
        };
        const recordView = async () => {
          if (viewRecorded) return;
          viewRecorded = true;
          if (shortsMode) {
            shortsViewedIds.add(activeVideoId);
            updateShortsControls();
          }
          try {
            const response = await fetch(`/api/views/${activeVideoId}`, { method: 'POST', keepalive: true });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Could not record local view.');
            if (videoId === activeVideoId) setLocalPlayCount(result.viewCount);
          } catch {
            viewRecorded = false;
          }
        };
        const saveProgress = (position = video.currentTime, keepalive = false, completed = false) => {
          const durationValue = Number.isFinite(video.duration) ? video.duration : 0;
          const currentTime = livePlayback ? 0 : Math.max(0, Number(position) || 0);
          progressSavedAt = Date.now();
          const playbackSession = {
            sessionId: playbackSessionId,
            sequence: ++playbackSequence,
            playbackMs: playbackMilliseconds,
            contentMs: contentMilliseconds
          };
          fetch(`/api/progress/${activeVideoId}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              currentTime: durationValue ? Math.min(currentTime, durationValue) : currentTime,
              duration: durationValue, completed, playing: !video.paused && !video.ended, playbackSession
            }),
            keepalive
          }).catch(() => {});
        };
        let advancingAfterEnd = false;
        const advanceAfterEnd = async () => {
          if (!isCurrentPlayer() || !video.ended || advancingAfterEnd) return;
          if (shortsMode) return;
          advancingAfterEnd = true;
          try {
            const manualQueue = await refreshPlaybackQueue();
            window.dispatchEvent(new CustomEvent('yourtube-queue-updated'));
            if (!autoplayEnabled && !manualQueue.length) return;
            if (manualQueue.length) {
              const [next] = manualQueue;
              navigateWatch(queueItemWatchUrl(next), { preserveUrl: !window.yourtubeIsWatchVisible?.() });
              return;
            }
            if (playlistQueueMode) return;
            if (activePlaylistId) {
              await loadPlaylistContext();
              const nextPlaylistItem = watchPlaylistItems.querySelector('.recommendation-link:not([aria-current="true"])');
              if (nextPlaylistItem) {
                await navigateToRecommendation(nextPlaylistItem);
                return;
              }
            }

            const deadline = Date.now() + 5000;
            while (recommendationsLoadCount > 0 && Date.now() < deadline) await wait(100);
            let nextVideo = watchApp.querySelector('#recommendations .recommendation-link');
            if (!nextVideo) {
              await loadRecommendations();
              nextVideo = watchApp.querySelector('#recommendations .recommendation-link');
            }
            if (nextVideo) await navigateToRecommendation(nextVideo);
          } finally {
            advancingAfterEnd = false;
          }
        };
        advanceEndedPlayback = advanceAfterEnd;
        playButtons.forEach(button => button.addEventListener('click', event => { event.stopPropagation(); togglePlayback(); }));
        bindVideo('click', () => { if (!video.controls) togglePlayback(); });
        bindVideo('play', () => {
          if (!isCurrentPlayer()) {
            video.pause();
            return;
          }
          if (livePlayback && !livePlaybackShouldResume) {
            video.pause();
            return;
          }
          updatePlayState();
          showControls();
          recordView();
        });
        bindVideo('playing', () => {
          if (!isCurrentPlayer()) return;
          if (livePlayback && !livePlaybackShouldResume) {
            video.pause();
            return;
          }
          if (livePlayback) {
            clearLiveStallTimer();
            liveBufferRecoveryAttempts = 0;
            clearTimeout(liveRecoveryHealthyTimer);
            liveRecoveryHealthyTimer = setTimeout(() => {
              liveRecoveryHealthyTimer = null;
              if (isCurrentPlayer() && !video.paused && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
                liveRecoveryAttempts = 0;
              }
            }, 60_000);
            const liveIndicator = shell.querySelector('.live-now-indicator');
            if (liveIndicator) liveIndicator.textContent = 'LIVE NOW';
            shell.classList.remove('is-live-reconnecting');
            scheduleLiveStallRecovery();
          }
          playbackAdvancing = true;
          resetPlaybackSample();
          saveProgress();
        });
        bindVideo('pause', () => {
          if (!isCurrentPlayer()) return;
          samplePlayback();
          playbackAdvancing = false;
          resetPlaybackSample();
          updatePlayState();
          showControls();
          if (!finished) saveProgress();
        });
        bindVideo('waiting', () => {
          samplePlayback();
          playbackAdvancing = false;
          resetPlaybackSample();
          if (livePlayback) scheduleLiveStallRecovery(2_500);
        });
        bindVideo('stalled', () => {
          samplePlayback();
          playbackAdvancing = false;
          resetPlaybackSample();
          if (livePlayback) scheduleLiveStallRecovery(2_500);
        });
        bindVideo('seeking', () => {
          playbackAdvancing = false;
          resetPlaybackSample();
        });
        bindVideo('seeked', () => {
          if (!isCurrentPlayer()) return;
          playbackAdvancing = !video.paused && !video.ended;
          resetPlaybackSample();
        });
        bindVideo('ratechange', () => {
          samplePlayback();
          resetPlaybackSample();
        });
        bindVideo('error', async () => {
          if (!isCurrentPlayer()) return;
          const mediaError = video.error;
          if (livePlayback) {
            void recoverLivePlayback('video-error');
            return;
          }
          if (shortsMode && mediaError?.code === MediaError.MEDIA_ERR_NETWORK) {
            const token = playerStartToken;
            const reachable = await localServerResponding();
            if (!isCurrentPlayer() || token !== playerStartToken) return;
            if (!reachable) {
              video.pause();
              await recoverPlayerConnection(new Error('Load failed'), token, false, { preserveCurrentView: false, connectionRetry: false });
              return;
            }
          }
          video.pause();
          if (mediaError?.code === MediaError.MEDIA_ERR_NETWORK && video.closest('#mini-player-video-slot')) {
            window.dispatchEvent(new CustomEvent('yourtube-mini-player-network-interruption', {
              detail: { id: activeVideoId, currentTime: video.currentTime }
            }));
          }
          const message = mediaError?.code === MediaError.MEDIA_ERR_DECODE || mediaError?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
            ? 'The local file could not be decoded as video. Its audio may be present, but the browser could not render its video stream.'
            : 'The local media file could not be read. Check that the downloaded file is still present and try again.';
          const durationValue = Number(video.duration) || 0;
          const failedAt = Math.max(Number(video.currentTime) || 0, Number(resumeAt) || 0);
          const canSkipDamagedSegment = mediaError?.code === MediaError.MEDIA_ERR_DECODE
            && failedAt > 5 && durationValue > failedAt + 8 && decodeRecoveryAttemptedFor !== activeVideoId;
          const recoveryAt = canSkipDamagedSegment ? Math.min(Math.ceil(failedAt + 8), durationValue - 1) : null;
          const detail = recoveryAt
            ? `The saved video has unreadable frames near ${formatTime(failedAt)}. You can skip ahead to continue from the next decodable section.`
            : message;
          showError(detail, { recoveryAt, failedAt, inMiniPlayer: Boolean(video.closest('#mini-player-video-slot')) });
        }, { once: true });
        bindVideo('ended', () => {
          if (!isCurrentPlayer()) return;
          if (livePlayback) {
            livePlaybackShouldResume = true;
            void recoverLivePlayback('playlist-ended');
            return;
          }
          if (shortsMode) {
            // Native loop normally handles this. Keep a same-item fallback for
            // browsers/media sources that still dispatch `ended` with loop set.
            video.loop = true;
            try { video.currentTime = 0; } catch {}
            video.play().catch(() => {});
            return;
          }
          samplePlayback();
          playbackAdvancing = false;
          resetPlaybackSample();
          finished = true;
          saveProgress(0, true, true);
          updatePlayState();
          showControls();
          advanceEndedPlayback?.();
        });
        bindVideo('timeupdate', () => {
          if (!isCurrentPlayer()) return;
          samplePlayback();
          confirmResumeSeek();
          updateSeek();
          if (Date.now() - progressSavedAt >= 5000) saveProgress();
        });
        bindVideo('seeked', () => {
          if (!isCurrentPlayer()) return;
          confirmResumeSeek();
          updateSeek();
        });
        bindVideo('loadedmetadata', () => {
          if (!isCurrentPlayer()) return;
          fitShortsStageToVideo(video);
          if (!livePlayback) duration.textContent = formatTime(video.duration);
          applyResumePosition();
          updateSeek();
          renderPlaybackQueue();
        });
        bindVideo('durationchange', () => {
          if (!isCurrentPlayer()) return;
          fitShortsStageToVideo(video);
          if (!livePlayback) duration.textContent = formatTime(video.duration);
          applyResumePosition();
          updateSeek();
        });
        const onMediaDataReady = () => {
          if (mediaDataReady) return;
          if (!isCurrentPlayer()) return;
          if (video.videoWidth <= 0 || video.videoHeight <= 0) {
            video.pause();
            showError('This local file has no renderable video frames. Playback was stopped so it does not continue as audio only.');
            return;
          }
          mediaDataReady = true;
          applyResumePosition();
          tryStartPlayback();
        };
        bindVideo('loadeddata', onMediaDataReady);
        bindVideo('canplay', onMediaDataReady);
        // A buffered Short can reach HAVE_CURRENT_DATA before promotion, so
        // its `loadeddata` event may predate these listeners.
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) onMediaDataReady();
        const onPageHide = () => {
          samplePlayback();
          if (!finished) saveProgress(livePlayback ? 0 : video.currentTime, true);
          if (livePlayback) {
            clearLiveStallTimer();
            clearTimeout(liveRecoveryHealthyTimer);
            releaseLivePlaybackSession(liveSessionToken, { keepalive: true, reason: 'pagehide' });
          }
        };
        window.addEventListener('pagehide', onPageHide);
        shell.addEventListener('mousemove', showControls);
        shell.addEventListener('touchstart', showControls, { passive: true });
        controls.addEventListener('mousemove', event => event.stopPropagation());
        seek.addEventListener('pointerdown', () => { wasPlayingBeforeSeek = !video.paused; video.pause(); });
        seek.addEventListener('input', () => {
          const ratio = Number(seek.value) / 1000;
          if (Number.isFinite(video.duration)) video.currentTime = ratio * video.duration;
          seek.style.setProperty('--played', `${ratio * 100}%`);
          time.textContent = formatTime(ratio * (video.duration || 0));
        });
        seek.addEventListener('change', () => { if (wasPlayingBeforeSeek) video.play().catch(() => {}); });
        volume.addEventListener('input', () => {
          delete video.dataset.yourtubeMutedAutoplayFallback;
          video.volume = Number(volume.value);
          video.muted = video.volume === 0;
          syncVolumeControls();
          savePlaybackAudioSettings(video);
        });
        mute.addEventListener('click', () => {
          delete video.dataset.yourtubeMutedAutoplayFallback;
          if (video.muted || video.volume === 0) {
            if (video.volume === 0) video.volume = readPlaybackAudioSettings().lastAudibleVolume;
            video.muted = false;
          } else video.muted = true;
          syncVolumeControls();
          savePlaybackAudioSettings(video);
        });
        bindVideo('volumechange', () => {
          if (!isCurrentPlayer()) return;
          syncVolumeControls();
          if (video.dataset.yourtubeMutedAutoplayFallback !== 'true') savePlaybackAudioSettings(video);
        });
        shell.querySelector('.speed-select').addEventListener('change', event => { video.playbackRate = Number(event.target.value); });
        const repeatToggle = shell.querySelector('.repeat-toggle');
        repeatToggle.hidden = shortsMode;
        repeatToggle.addEventListener('click', () => {
          if (livePlayback) return;
          video.loop = !video.loop;
          const label = `Repeat video ${video.loop ? 'on' : 'off'}`;
          repeatToggle.setAttribute('aria-pressed', String(video.loop));
          repeatToggle.setAttribute('aria-label', label);
          repeatToggle.title = label;
          if (video.loop && video.ended) {
            video.currentTime = 0;
            video.play().catch(() => {});
          }
        });
        shell.querySelector('.expand-toggle').addEventListener('click', () => {
          const animated = [shell, watchApp.querySelector('.watch-navigation'), watchApp.querySelector('.comments'), watchApp.querySelector('.watch-side')].filter(element => element?.isConnected);
          const before = new Map(animated.map(element => [element, element.getBoundingClientRect()]));
          const expanded = watchApp.classList.toggle('expanded');
          const button = shell.querySelector('.expand-toggle');
          button.textContent = expanded ? '▱' : '▭';
          button.setAttribute('aria-pressed', String(expanded));
          button.setAttribute('aria-label', expanded ? 'Exit expanded video layout' : 'Expand video layout');
          button.title = expanded ? 'Exit expanded video layout' : 'Expand video layout';
          requestAnimationFrame(() => {
            for (const element of animated) {
              const from = before.get(element);
              const to = element.getBoundingClientRect();
              if (!from.width || !from.height || !to.width || !to.height) continue;
              const dx = from.left - to.left;
              const dy = from.top - to.top;
              const sx = from.width / to.width;
              const sy = from.height / to.height;
              element.animate([
                { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, transformOrigin: 'top left' },
                { transform: 'translate(0, 0) scale(1, 1)', transformOrigin: 'top left' }
              ], { duration: 520, easing: 'cubic-bezier(.2, .8, .2, 1)' });
            }
          });
        });
        shell.querySelector('.fullscreen-toggle').addEventListener('click', async () => {
          try {
            if (document.fullscreenElement) await document.exitFullscreen();
            else await stage.requestFullscreen();
          } catch {}
        });
        const onFullscreenChange = () => {
          const button = shell.querySelector('.fullscreen-toggle');
          const isFullscreen = document.fullscreenElement === stage;
          button.textContent = isFullscreen ? '⤢' : '⛶';
          button.setAttribute('aria-label', isFullscreen ? 'Exit full screen' : 'Full screen');
          button.title = isFullscreen ? 'Exit full screen' : 'Full screen';
        };
        const onDocumentKeydown = event => {
          if (!isCurrentPlayer() || video.closest('#mini-player-video-slot')) return;
          if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.target instanceof Element && event.target.closest('input, select, textarea, [contenteditable="true"]')) return;
          const key = event.key.toLowerCase();
          if (shortsMode && event.key === 'ArrowDown') {
            event.preventDefault();
            navigateShort(1);
          } else if (shortsMode && event.key === 'ArrowUp') {
            event.preventDefault();
            navigateShort(-1);
          } else if (!livePlayback && /^[0-9]$/.test(key) && Number.isFinite(video.duration)) {
            event.preventDefault();
            video.currentTime = video.duration * Number(key) / 10;
          } else if (!livePlayback && key === 'j') {
            event.preventDefault();
            video.currentTime = Math.max(0, video.currentTime - 10);
          } else if (key === 'k' || key === ' ') {
            event.preventDefault();
            togglePlayback();
          } else if (!livePlayback && key === 'l') {
            event.preventDefault();
            video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 10);
          } else if (!livePlayback && event.target === shell && event.key === 'ArrowRight') {
            video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 5);
          } else if (!livePlayback && event.target === shell && event.key === 'ArrowLeft') {
            video.currentTime = Math.max(0, video.currentTime - 5);
          } else if (event.target === shell && key === 'm') {
            mute.click();
          } else if (key === 'f') {
            shell.querySelector('.fullscreen-toggle').click();
          } else if (event.target === shell && key === 't') {
            shell.querySelector('.expand-toggle').click();
          } else {
            return;
          }
          showControls();
        };
        activePlayerGlobalListeners = { keydown: onDocumentKeydown, fullscreenchange: onFullscreenChange, pagehide: onPageHide, liveSessionToken };
        document.addEventListener('fullscreenchange', onFullscreenChange);
        document.addEventListener('keydown', onDocumentKeydown);
        onFullscreenChange();
        updatePlayState();
        if (!livePlayback && video.readyState >= HTMLMediaElement.HAVE_METADATA) {
          updateSubtitleSelector();
          fitShortsStageToVideo(video);
          duration.textContent = formatTime(video.duration);
          updateSeek();
        }
        if (!livePlayback && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) queueMicrotask(onMediaDataReady);
        if (livePlayback) {
          const liveIndicator = shell.querySelector('.live-now-indicator');
          const attachLiveStream = async () => {
            const attachedToken = liveSessionToken;
            const attachedSource = liveStreamSource;
            if (!isCurrentPlayer() || !isLiveSessionCurrent(attachedToken)) return;
            if (video.canPlayType('application/vnd.apple.mpegurl')) {
              video.src = new URL(attachedSource, window.location.origin).href;
              video.load();
              if (livePlaybackShouldResume) video.play().catch(() => {});
              return;
            }
            const Hls = await loadHlsLibrary();
            if (!isCurrentPlayer() || !isLiveSessionCurrent(attachedToken)) return;
            if (!Hls.isSupported()) throw Object.assign(new Error('This browser does not support browser-based HLS playback.'), { code: 'hls-not-supported' });
            const hls = new Hls({
              enableWorker: true,
              // Prefer a stable live buffer over minimum edge latency. Start
              // well behind the live edge so playlist jitter has room to recover.
              lowLatencyMode: false,
              initialLiveManifestSize: 10,
              liveSyncMode: 'buffered',
              liveSyncDurationCount: 10,
              liveMaxLatencyDurationCount: 30,
              maxBufferLength: 60,
              maxMaxBufferLength: 120,
              maxBufferHole: 0.5,
              nudgeMaxRetry: 5,
              backBufferLength: 30
            });
            const session = livePlaybackSessions.get(attachedToken);
            if (!session) { hls.destroy(); return; }
            session.hls = hls;
            let networkRecoveries = 0;
            let mediaRecoveries = 0;
            hls.on(Hls.Events.MEDIA_ATTACHED, () => {
              if (isCurrentPlayer() && isLiveSessionCurrent(attachedToken)) {
                hls.loadSource(new URL(attachedSource, window.location.origin).href);
              }
            });
            hls.on(Hls.Events.MANIFEST_PARSED, () => {
              // Reattaching HLS does not resume a video deliberately paused
              // during session replacement. Resume only if the user still
              // wants the live stream to play.
              if (isCurrentPlayer() && isLiveSessionCurrent(attachedToken)
                && livePlaybackShouldResume && video.paused) {
                video.play().catch(() => {});
              }
            });
            hls.on(Hls.Events.FRAG_BUFFERED, () => {
              // A successfully appended segment proves the session recovered;
              // don't let isolated network errors accumulate into a reconnect.
              networkRecoveries = 0;
              mediaRecoveries = 0;
              liveBufferRecoveryAttempts = 0;
            });
            hls.on(Hls.Events.ERROR, (_event, data) => {
              if (!data?.fatal || !isCurrentPlayer() || !isLiveSessionCurrent(attachedToken)) return;
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRecoveries < 4) {
                networkRecoveries++;
                setTimeout(() => {
                  if (isCurrentPlayer() && isLiveSessionCurrent(attachedToken)) hls.startLoad();
                }, 1_500);
                return;
              }
              if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 1) {
                mediaRecoveries++;
                hls.recoverMediaError();
                return;
              }
              void recoverLivePlayback('hls-fatal-error', data.details || data.type || 'fatal HLS error');
            });
            hls.attachMedia(video);
          };
          recoverLivePlayback = async (reason, cause = '') => {
            if (!isCurrentPlayer() || liveRecoveryInFlight) return;
            if (liveRecoveryAttempts >= 5) {
              releaseLivePlaybackSession(liveSessionToken, { reason: `automatic-reconnect-${reason}` });
              showError('The live stream kept disconnecting before it could stay stable. Try again to reopen the broadcast.', {
                heading: 'Live playback interrupted', inMiniPlayer: Boolean(video.closest('#mini-player-video-slot'))
              });
              return;
            }
            liveRecoveryAttempts += 1;
            liveRecoveryInFlight = true;
            clearLiveStallTimer();
            clearTimeout(liveRecoveryHealthyTimer);
            liveRecoveryHealthyTimer = null;
            shell.classList.add('is-live-reconnecting');
            if (liveIndicator) liveIndicator.textContent = 'RECONNECTING LIVE';
            const retryDelays = [0, 1_000, 2_500, 5_000, 10_000, 15_000];
            const previousToken = liveSessionToken;
            const reconnectReason = `automatic-reconnect-${reason}`;
            let lastError = cause ? new Error(String(cause)) : null;
            try {
              for (let attempt = 0; attempt < retryDelays.length; attempt += 1) {
                if (!isCurrentPlayer()) return;
                if (retryDelays[attempt]) await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
                if (!isCurrentPlayer()) return;
                try {
                  const response = await fetch(`/api/live-playback/${encodeURIComponent(activeVideoId)}`, {
                    method: 'POST', cache: 'no-store', signal: AbortSignal.timeout(15_000)
                  });
                  const result = await response.json().catch(() => ({}));
                  if (!isCurrentPlayer()) {
                    if (result.sessionToken) {
                      void fetch(`/api/live-playback/${encodeURIComponent(result.sessionToken)}?reason=player-replaced`, {
                        method: 'DELETE', keepalive: true, cache: 'no-store'
                      }).catch(() => {});
                    }
                    return;
                  }
                  if (result.code === 'not_live') {
                    releaseLivePlaybackSession(previousToken, { reason: reconnectReason });
                    showError('The broadcast is no longer live. Try again to check for a saved video.', {
                      heading: 'Broadcast ended', inMiniPlayer: Boolean(video.closest('#mini-player-video-slot'))
                    });
                    return;
                  }
                  if (result.code === 'online_required') {
                    releaseLivePlaybackSession(previousToken, { reason: reconnectReason });
                    showError(result.error || 'Live playback requires YourTube Online mode.', {
                      heading: 'Live playback interrupted', inMiniPlayer: Boolean(video.closest('#mini-player-video-slot'))
                    });
                    return;
                  }
                  if (!response.ok || !result.live || !result.sessionToken || !result.manifestUrl) {
                    throw new Error(result.error || `Live stream reconnect returned HTTP ${response.status}.`);
                  }
                  // Keep the old session and its buffered media alive while
                  // yt-dlp resolves a replacement; swap only after the new
                  // session has returned a valid manifest URL.
                  releaseLivePlaybackSession(previousToken, { reason: reconnectReason });
                  liveSessionToken = String(result.sessionToken);
                  liveStreamSource = String(result.manifestUrl);
                  livePlaybackSessions.set(liveSessionToken, { token: liveSessionToken, hls: null, video });
                  video.dataset.yourtubeLivePlaybackSession = liveSessionToken;
                  if (activePlayerGlobalListeners) activePlayerGlobalListeners.liveSessionToken = liveSessionToken;
                  if (!video.canPlayType('application/vnd.apple.mpegurl')) {
                    video.removeAttribute('src');
                    video.load();
                  }
                  await attachLiveStream();
                  if (livePlaybackShouldResume) scheduleLiveStallRecovery();
                  if (!isCurrentPlayer()) {
                    releaseLivePlaybackSession(liveSessionToken, { reason: 'player-replaced' });
                  }
                  return;
                } catch (error) {
                  lastError = error;
                  if (liveSessionToken !== previousToken && liveSessionToken) {
                    releaseLivePlaybackSession(liveSessionToken, { reason: reconnectReason });
                  }
                }
              }
              const detail = lastError?.message ? ` ${lastError.message}` : '';
              showError(`YourTube tried to reconnect this live stream, but the connection is still unavailable.${detail}`, {
                heading: 'Live playback interrupted', inMiniPlayer: Boolean(video.closest('#mini-player-video-slot'))
              });
            } finally {
              liveRecoveryInFlight = false;
              if (isCurrentPlayer() && livePlaybackShouldResume) scheduleLiveStallRecovery();
            }
          };
          scheduleLiveStallRecovery = (delayMs = 12_000) => {
            if (!livePlaybackShouldResume || liveRecoveryInFlight) return;
            const dueAt = Date.now() + Math.max(0, delayMs);
            if (liveStallTimer && dueAt >= liveStallTimerDueAt) return;
            clearLiveStallTimer();
            const startingTime = Number(video.currentTime) || 0;
            liveStallTimer = setTimeout(() => {
              liveStallTimer = null;
              liveStallTimerDueAt = 0;
              if (!isCurrentPlayer() || !livePlaybackShouldResume || video.ended) return;
              const advanced = (Number(video.currentTime) || 0) > startingTime + 0.2;
              const stalled = video.paused || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || !advanced;
              if (stalled) {
                const hls = livePlaybackSessions.get(liveSessionToken)?.hls;
                if (hls && liveBufferRecoveryAttempts < 1) {
                  liveBufferRecoveryAttempts += 1;
                  try { hls.startLoad(); } catch {}
                  if (video.paused) video.play().catch(() => {});
                  scheduleLiveStallRecovery(2_500);
                  return;
                }
                void recoverLivePlayback('buffer-stalled', 'The live timeline stopped advancing.');
                return;
              }
              // Keep a low-cost watchdog active for frozen frames that do not
              // produce a native `waiting`, `stalled`, or `error` event.
              scheduleLiveStallRecovery();
            }, Math.max(0, delayMs));
            liveStallTimerDueAt = dueAt;
          };
          void attachLiveStream().then(() => {
            if (livePlaybackShouldResume) scheduleLiveStallRecovery();
          }).catch(error => {
            if (error?.code === 'hls-not-supported') {
              showError(error.message, { heading: 'Live playback unavailable', inMiniPlayer: Boolean(video.closest('#mini-player-video-slot')) });
            } else void recoverLivePlayback('stream-attach', error.message || 'Could not attach the live stream.');
          });
        }
      }

      function syncHomeCinemaPolling() {
        const key = 'player:home-cinema-torrents';
        if (!isHomeCinemaView || !homeCinemaRouteVisible || backgroundTrafficPaused()) {
          window.yourtubeBackgroundTraffic?.cancel(key);
          return;
        }
        window.yourtubeBackgroundTraffic?.schedule(key, () => refreshTorrentAcquisition(), {
          key, intervalMs: 3500, cooldownMs: 3000, enabled: true, resumeDelayMs: 350
        });
      }
      function syncDownloadsPolling() {
        const activeKey = 'player:downloads-active';
        const recentKey = 'player:downloads-recent';
        if (!isDownloadsView || !downloadsRouteVisible || backgroundTrafficPaused()) {
          window.yourtubeBackgroundTraffic?.cancel(activeKey);
          window.yourtubeBackgroundTraffic?.cancel(recentKey);
          return;
        }
        window.yourtubeBackgroundTraffic?.schedule(activeKey, () => refreshActiveDownloads(true), {
          key: activeKey, intervalMs: 1200, cooldownMs: 1000, enabled: true, resumeDelayMs: 500
        });
        window.yourtubeBackgroundTraffic?.schedule(recentKey, () => refreshRecentDownloads(true), {
          key: recentKey, intervalMs: 8000, cooldownMs: 7000, enabled: true, resumeDelayMs: 1100
        });
      }
      window.addEventListener('yourtube-route-change', event => {
        const activeRoute = event.detail?.route;
        downloadsRouteVisible = activeRoute === 'downloads';
        homeCinemaRouteVisible = activeRoute === 'home-cinema';
        if (homeCinemaRouteVisible) void refreshFilelistSettings();
        syncDownloadsPolling();
        syncHomeCinemaPolling();
      });

      if (!isUtilityView) syncShortsMode({ refreshFeed: shortsMode });
      if (isUtilityView) {
        watchApp.querySelector('#watch-stage').hidden = true;
        downloadsPanel.hidden = false;
        watchApp.querySelector('#watch-comments').hidden = true;
        autoplayToggle.hidden = true;
        watchApp.querySelector('#up-next-heading').textContent = 'Up next';
        torrentAcquisitionSection.hidden = !isHomeCinemaView;
        downloadManagerContent.hidden = isHomeCinemaView;
        if (isHomeCinemaView) {
          document.title = 'Home Cinema · YourTube';
          downloadsHeading.textContent = 'Home Cinema';
          downloadsSubtitle.textContent = 'Your torrent collections, episodes, and local playback.';
          void refreshFilelistSettings();
          void refreshTorrentAcquisition();
          syncHomeCinemaPolling();
        } else {
          document.title = 'Downloads in progress · YourTube';
          torrentAcquisitionSection.hidden = true;
          refreshActiveDownloads();
          refreshRecentDownloads();
          syncDownloadsPolling();
          loadRecommendations();
        }
      } else {
        start();
        if (/^[a-f0-9-]{36}$/i.test(recommendationSearchId)) refreshSearchRecommendations();
      }
      function syncBackgroundTrafficState(event) {
        const paused = Boolean(event?.detail?.paused ?? backgroundTrafficPaused());
        backgroundTrafficToggle?.setAttribute('aria-checked', String(!paused));
        backgroundTrafficToggle?.setAttribute('aria-label', 'Background refresh');
        backgroundTrafficToggle?.setAttribute('title', paused
          ? 'Resume automatic content refresh across tabs'
          : 'Pause automatic content refresh across tabs. Connection status, server jobs and extension activity continue.');
        if (paused) {
          stopPlayerPolling();
          syncShortsFeedPolling();
          window.yourtubeBackgroundTraffic?.cancel('player:downloads-active');
          window.yourtubeBackgroundTraffic?.cancel('player:downloads-recent');
          window.yourtubeBackgroundTraffic?.cancel('player:home-cinema-torrents');
          clearTimeout(searchPollTimer);
          searchPollTimer = null;
          clearTimeout(searchCollectionTimer);
          searchCollectionTimer = null;
          clearTimeout(recommendationSearchTimer);
          recommendationSearchTimer = null;
          return;
        }
        startPlayerPolling({ refreshNow: false });
        syncShortsFeedPolling();
        if (isDownloadsView) syncDownloadsPolling();
        if (isHomeCinemaView) syncHomeCinemaPolling();
        if (activeSearchId && !searchSessionComplete) {
          if (searchSource === 'youtube' && searchInput.value.trim().length >= 2 && !searchSessionAcknowledged) {
            clearTimeout(searchCollectionTimer);
            searchCollectionTimer = setTimeout(() => startTypedSearchCollection(searchRequestToken, { background: true }), 1400);
          }
          clearTimeout(searchPollTimer);
          searchPollTimer = setTimeout(() => pollTypedSearchSession(searchRequestToken), 900);
        }
        if (recommendationSearchId && !isUtilityView) refreshSearchRecommendations();
        const commentsState = watchApp.querySelector('#comments-state');
        if (!isUtilityView && commentsState?.dataset.state === 'loading') void loadComments();
      }
      backgroundTrafficToggle?.setAttribute('aria-checked', String(!backgroundTrafficPaused()));
      window.addEventListener('yourtube-background-traffic-change', syncBackgroundTrafficState);
