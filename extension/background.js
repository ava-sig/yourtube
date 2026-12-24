importScripts('acquisition-scheduler.js');
importScripts('tab-groups.js');

const RETRY_KEY = 'yourtubeSyncRetryQueue';
const RETRY_ALARM = 'yourtube-sync-retry';
const RETRY_DELAYS_MINUTES = [1, 5, 15, 60, 240, 720, 1440];
const MODE_KEY = 'yourtubeNetworkMode';
const MODE_ALARM = 'yourtube-mode-sync';
const CHANNEL_QUEUE_KEY = 'yourtubeChannelCaptureQueue';
const CHANNEL_ACTIVE_KEY = 'yourtubeActiveChannelCapture';
const CHANNEL_PAUSED_KEY = 'yourtubeChannelCapturePaused';
const PLAYLIST_CAPTURE_KEY = 'yourtubeActivePlaylistCaptures';
const SEARCH_CAPTURE_KEY = 'yourtubeActiveSearchCaptures';
const HOMEPAGE_CATEGORY_CAPTURE_KEY = 'yourtubeActiveHomepageCategoryCapture';
const HOMEPAGE_CATEGORY_CAPTURE_COOLDOWN_KEY = 'yourtubeHomepageCategoryCaptureCooldown';
const CHANNEL_ALARM = 'yourtube-channel-prefetch';
const METADATA_CAPTURE_KEY = 'yourtubeActiveMetadataCapture';
const METADATA_CAPTURE_ALARM = 'yourtube-metadata-capture';
const METADATA_CAPTURE_PAUSED_KEY = 'yourtubeMetadataCapturePaused';
const METADATA_CAPTURE_LIMIT_KEY = 'yourtubeMetadataCaptureLimit';
const DIAGNOSTICS_KEY = 'yourtubeExtensionDiagnostics';
const METADATA_QUEUE_STATE_KEY = 'yourtubeMetadataQueueState';
const DEFAULT_METADATA_CAPTURE_LIMIT = 2;
const MAX_METADATA_CAPTURE_TABS = 5;
const MAX_METADATA_CAPTURE_LIMIT = MAX_METADATA_CAPTURE_TABS; // Compatibility alias for the settings field name.
const METADATA_CAPTURE_MAX_AGE_MS = 10 * 60_000;
const TRANSIENT_TAB_GC_ALARM = 'yourtube-transient-tab-gc';
const TRANSIENT_TAB_GC_INTERVAL_MINUTES = 2;
const AUTO_ACQUISITION_TAB_MAX_AGE_MS = 8 * 60_000;
const HOMEPAGE_CATEGORY_TAB_MAX_AGE_MS = 12 * 60_000;
const PLAYLIST_TAB_MAX_AGE_MS = 7 * 60_000;
const SEARCH_TAB_MAX_AGE_MS = 12 * 60_000;
const CHANNEL_TAB_MAX_AGE_MS = 30 * 60_000;
const AUTO_ACQUISITION_ENABLED_KEY = 'yourtubeAutoAcquisitionEnabled';
const AUTO_ACQUISITION_STATE_KEY = 'yourtubeAutoAcquisitionState';
const AUTO_ACQUISITION_SCHEDULE_KEY = 'yourtubeAutoAcquisitionSchedule';
const AUTO_ACQUISITION_LEDGER_QUEUE_KEY = 'yourtubeAutoAcquisitionLedgerQueue';
const AUTO_ACQUISITION_LEDGER_REJECTED_KEY = 'yourtubeAutoAcquisitionLedgerRejected';
const AUTO_ACQUISITION_ACTIVE_TAB_KEY = 'yourtubeAutoAcquisitionActiveTab';
const AUTO_ACQUISITION_TABS_KEY = 'yourtubeAutoAcquisitionTabs';
const AUTO_ACQUISITION_X_TREND_CYCLE_KEY = 'yourtubeAutoAcquisitionXTrendCycle';
const autoAcquisitionTabStorage = chrome.storage.local;
const AUTO_ACQUISITION_ALARM = 'yourtube-auto-acquisition';
const AUTO_ACQUISITION_X_TREND_LIMIT = 30;
const AUTO_ACQUISITION_SOURCES = [
  { id: 'youtube-home', provider: 'youtube', url: 'https://www.youtube.com/?yourtube_auto_acquire=1', label: 'YouTube', limit: 50 },
  { id: 'yahoo-videos', provider: 'yahoo', url: 'https://finance.yahoo.com/videos/', label: 'Yahoo Finance', limit: 10 },
  { id: 'yahoo-latest', provider: 'yahoo', url: 'https://finance.yahoo.com/videos/latest/', label: 'Yahoo Finance Latest', limit: 10 }
];
const AUTO_ACQUISITION_X_SOURCE = { id: 'x-trends', provider: 'x', url: 'https://x.com/explore/tabs/trending', label: 'X Explore trends', limit: 5 };
const FILELIST_SIGNIN_STATE_KEY = 'yourtubeFilelistSigninState';
const FILELIST_RESPONSE_COOKIES_KEY = 'yourtubeFilelistResponseCookies';
const FILELIST_REQUEST_COOKIES_KEY = 'yourtubeFilelistRequestCookies';
const FILELIST_SESSION_COOKIE_NAMES = ['pass', 'PHPSESSID', 'uid'];
const FILELIST_COOKIE_ORIGINS = ['https://filelist.io/*', 'https://*.filelist.io/*'];
const FILELIST_COOKIE_URLS = ['https://filelist.io/', 'https://www.filelist.io/'];
const filelistTemporaryStorage = chrome.storage.session || chrome.storage.local;
let filelistSessionCapturePromise = null;
let filelistSessionCaptureQueued = false;
let filelistCookieListenerAttached = false;
let filelistWebRequestListenerAttached = false;
let filelistRequestCookieListenerAttached = false;
let metadataCapturePaused = false;
let transientTabGcRunning = false;
const transientTabGcClosingTabs = new Set();
let metadataCaptureLimit = DEFAULT_METADATA_CAPTURE_LIMIT;
// Fail closed until the localhost server reports its persisted mode.
let extensionMode = 'preparing';
let queueMutation = Promise.resolve();
let channelBatchMutation = Promise.resolve();
let diagnosticMutation = Promise.resolve();
let prioritizingChannelBatch = false;
let metadataCaptureStarting = false;
let homepageCategoryCaptureStarting = false;
let metadataCaptureStartedAt = 0;
let metadataCaptureMutation = Promise.resolve();
let metadataQueueState = { status: 'idle', message: 'Waiting for the next queue check.', checkedAt: '' };
let localAvailabilityCache = { ids: [], expiresAt: 0 };
let autoAcquisitionRunning = false;
let autoAcquisitionCancelRequested = false;
let autoAcquisitionLastState = { enabled: false, status: 'off', message: 'Automatic acquisition is off.', updatedAt: '' };

function isYouTubePageSender(sender) {
  try {
    const url = new URL(sender.url || '');
    return url.protocol === 'https:' && ['www.youtube.com', 'm.youtube.com'].includes(url.hostname);
  } catch { return false; }
}

function isXPageSender(sender) {
  try {
    const url = new URL(sender.url || '');
    return url.protocol === 'https:' && ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname);
  } catch { return false; }
}

function isYahooPageSender(sender) {
  try {
    const url = new URL(sender.url || '');
    return url.protocol === 'https:' && (url.hostname === 'yahoo.com' || url.hostname.endsWith('.yahoo.com'));
  } catch { return false; }
}

function isYourTubeAppPageSender(sender) {
  try {
    const url = new URL(sender.url || '');
    return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
      && url.port === '4173';
  } catch { return false; }
}

function localYourTubeAppOrigin(sender) {
  try {
    const url = new URL(sender.url || '');
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)) return '';
    return url.origin;
  } catch { return ''; }
}

async function sendFilelistSigninState(appTabId, state, error = '') {
  if (!Number.isInteger(appTabId)) return;
  try {
    await chrome.tabs.sendMessage(appTabId, { type: 'yourtube:filelist-signin-state', state, error });
  } catch {}
}

function isFilelistCookieDomain(domain) {
  const hostname = String(domain || '').replace(/^\./, '').toLowerCase();
  return hostname === 'filelist.io' || hostname.endsWith('.filelist.io');
}

function parseFilelistSetCookieHeader(headerValue) {
  const parts = String(headerValue || '').split(';');
  const firstEquals = parts[0]?.indexOf('=') ?? -1;
  if (firstEquals <= 0) return null;
  const name = parts[0].slice(0, firstEquals).trim();
  if (!FILELIST_SESSION_COOKIE_NAMES.includes(name)) return null;
  const value = parts[0].slice(firstEquals + 1).trim();
  const attributes = new Map(parts.slice(1).map(part => {
    const separator = part.indexOf('=');
    const key = (separator < 0 ? part : part.slice(0, separator)).trim().toLowerCase();
    const attributeValue = separator < 0 ? '' : part.slice(separator + 1).trim();
    return [key, attributeValue];
  }));
  const maxAge = Number(attributes.get('max-age'));
  const expires = Date.parse(attributes.get('expires') || '');
  const expired = value === '' || (Number.isFinite(maxAge) && maxAge <= 0)
    || (Number.isFinite(expires) && expires <= Date.now());
  return { name, value, expired };
}

function parseFilelistCookieHeader(headerValue) {
  const cookies = {};
  for (const part of String(headerValue || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    if (!FILELIST_SESSION_COOKIE_NAMES.includes(name)) continue;
    const value = part.slice(separator + 1).trim();
    if (value) cookies[name] = value;
  }
  return cookies;
}

async function captureFilelistRequestCookies(details) {
  if (!Number.isInteger(details?.tabId) || details.tabId < 0) return;
  const stored = await chrome.storage.local.get(FILELIST_SIGNIN_STATE_KEY);
  const signin = stored[FILELIST_SIGNIN_STATE_KEY];
  if (signin?.signinTabId !== details.tabId) return;
  const cookieHeader = (details.requestHeaders || [])
    .find(header => String(header.name || '').toLowerCase() === 'cookie')?.value;
  const captured = parseFilelistCookieHeader(cookieHeader);
  if (!Object.keys(captured).length) return;

  const previous = (await filelistTemporaryStorage.get(FILELIST_REQUEST_COOKIES_KEY))[FILELIST_REQUEST_COOKIES_KEY];
  const cookies = previous?.signinTabId === details.tabId ? { ...(previous.cookies || {}) } : {};
  Object.assign(cookies, captured);
  await filelistTemporaryStorage.set({
    [FILELIST_REQUEST_COOKIES_KEY]: { signinTabId: details.tabId, cookies }
  });
}

function onFilelistBeforeSendHeaders(details) {
  void captureFilelistRequestCookies(details).catch(() => {});
}

async function captureFilelistResponseCookies(details) {
  if (!Number.isInteger(details?.tabId) || details.tabId < 0 || details.statusCode >= 400) return;
  const stored = await chrome.storage.local.get(FILELIST_SIGNIN_STATE_KEY);
  const signin = stored[FILELIST_SIGNIN_STATE_KEY];
  if (signin?.signinTabId !== details.tabId) return;
  const setCookieHeaders = (details.responseHeaders || [])
    .filter(header => String(header.name || '').toLowerCase() === 'set-cookie')
    .map(header => header.value)
    .filter(Boolean);
  if (!setCookieHeaders.length) return;

  const previous = (await filelistTemporaryStorage.get(FILELIST_RESPONSE_COOKIES_KEY))[FILELIST_RESPONSE_COOKIES_KEY];
  const cookies = previous?.signinTabId === details.tabId ? { ...(previous.cookies || {}) } : {};
  let changed = false;
  for (const header of setCookieHeaders) {
    const parsed = parseFilelistSetCookieHeader(header);
    if (!parsed) continue;
    if (parsed.expired) delete cookies[parsed.name];
    else cookies[parsed.name] = parsed.value;
    changed = true;
  }
  if (changed) {
    await filelistTemporaryStorage.set({
      [FILELIST_RESPONSE_COOKIES_KEY]: { signinTabId: details.tabId, cookies }
    });
  }
}

function onFilelistResponseHeadersReceived(details) {
  void captureFilelistResponseCookies(details).catch(() => {});
}

function attachFilelistWebRequestListener() {
  if (!chrome.webRequest) return;
  if (!filelistWebRequestListenerAttached && chrome.webRequest.onHeadersReceived?.addListener) {
    try {
      chrome.webRequest.onHeadersReceived.addListener(
        onFilelistResponseHeadersReceived,
        { urls: FILELIST_COOKIE_ORIGINS },
        ['responseHeaders', 'extraHeaders']
      );
      filelistWebRequestListenerAttached = true;
    } catch {}
  }
  if (!filelistRequestCookieListenerAttached && chrome.webRequest.onBeforeSendHeaders?.addListener) {
    try {
      chrome.webRequest.onBeforeSendHeaders.addListener(
        onFilelistBeforeSendHeaders,
        { urls: FILELIST_COOKIE_ORIGINS },
        ['requestHeaders', 'extraHeaders']
      );
      filelistRequestCookieListenerAttached = true;
    } catch {}
  }
}

// Try synchronously during worker startup so Chrome can restore this listener
// after service-worker suspension. Before consent, registration simply fails
// closed; the permission event and sign-in button retry it after FileList access.
attachFilelistWebRequestListener();

chrome.permissions.onAdded?.addListener(permissions => {
  if (permissions.permissions?.includes('webRequest')) attachFilelistWebRequestListener();
});
void chrome.permissions.contains({ permissions: ['webRequest'], origins: FILELIST_COOKIE_ORIGINS })
  .then(granted => { if (granted) attachFilelistWebRequestListener(); })
  .catch(() => {});

async function captureFilelistSessionIfReadyImpl() {
  const stored = await chrome.storage.local.get(FILELIST_SIGNIN_STATE_KEY);
  const signin = stored[FILELIST_SIGNIN_STATE_KEY];
  if (!signin || !Number.isInteger(signin.appTabId) || !Number.isInteger(signin.signinTabId)) return;
  const hasCookiePermission = await chrome.permissions.contains({ permissions: ['cookies'], origins: FILELIST_COOKIE_ORIGINS });
  const hasWebRequestPermission = await chrome.permissions.contains({
    permissions: ['webRequest'], origins: FILELIST_COOKIE_ORIGINS
  });
  if (!hasCookiePermission && !hasWebRequestPermission) {
    await sendFilelistSigninState(signin.appTabId, 'error', 'Allow YourTube cookie or FileList response access, then start sign-in again.');
    return;
  }
  const responseCapture = (await filelistTemporaryStorage.get(FILELIST_RESPONSE_COOKIES_KEY))[FILELIST_RESPONSE_COOKIES_KEY];
  const responseCookies = responseCapture?.signinTabId === signin.signinTabId ? responseCapture.cookies || {} : {};
  const requestCapture = (await filelistTemporaryStorage.get(FILELIST_REQUEST_COOKIES_KEY))[FILELIST_REQUEST_COOKIES_KEY];
  const requestCookies = requestCapture?.signinTabId === signin.signinTabId ? requestCapture.cookies || {} : {};
  const cookieApiAvailable = typeof chrome.cookies?.getAll === 'function';
  if (!cookieApiAvailable && !Object.keys(responseCookies).length) {
    throw new Error('Chrome did not expose cookies, and no FileList sign-in response cookies have been captured yet.');
  }
  let signinUrl;
  try { signinUrl = new URL((await chrome.tabs.get(signin.signinTabId)).url || ''); }
  catch {
    if (!signin.signedInPageSeen || !signin.lastSeenUrl) return;
    try { signinUrl = new URL(signin.lastSeenUrl); } catch { return; }
  }
  if (signinUrl.protocol !== 'https:' || !isFilelistCookieDomain(signinUrl.hostname) || /\/login\.php$/i.test(signinUrl.pathname)) {
    await sendFilelistSigninState(signin.appTabId, 'waiting', 'Finish signing in to FileList. YourTube will save the session after FileList confirms sign-in.');
    return;
  }
  const cookieUrls = [...new Set([...FILELIST_COOKIE_URLS, `${signinUrl.origin}/`])];
  const cookieDomains = [...new Set(['filelist.io', signinUrl.hostname])];
  let stores = [];
  try { if (typeof chrome.cookies.getAllCookieStores === 'function') stores = await chrome.cookies.getAllCookieStores(); } catch {}
  const matchingStores = stores.filter(store => store.tabIds?.includes(signin.signinTabId));
  const storeIds = matchingStores.length ? matchingStores.map(store => store.id) : [null];
  const storeDescription = matchingStores.length ? 'the FileList tab store' : 'the default store';
  const queries = [...cookieUrls.map(url => ({ url })), ...cookieDomains.map(domain => ({ domain }))];
  let partitionKey = null;
  let partitionDescription = typeof chrome.cookies.getPartitionKey === 'function'
    ? 'tab partition key unavailable' : 'partition key API unavailable';
  try {
    if (typeof chrome.cookies.getPartitionKey === 'function') {
      const detected = await chrome.cookies.getPartitionKey({ tabId: signin.signinTabId, frameId: 0 });
      if (detected && Object.keys(detected).length) {
        partitionKey = detected;
        partitionDescription = 'tab partition key detected';
      }
    }
  } catch { partitionDescription = 'tab partition key unavailable'; }
  const storeQueries = storeIds.flatMap(storeId => queries.map(query => ({ storeId, query })));
  const cookieApiErrors = cookieApiAvailable ? [] : ['cookies.getAll unavailable'];
  const cookieLists = cookieApiAvailable ? await Promise.all(storeQueries.map(({ storeId, query }) => chrome.cookies.getAll({
    ...query, ...(storeId ? { storeId } : {})
  }).catch(error => {
    cookieApiErrors.push(String(error?.message || error || 'Cookie query failed').slice(0, 120));
    return [];
  }))) : [];
  if (partitionKey && cookieApiAvailable) {
    try {
      const partitionLists = await Promise.all(storeQueries.map(({ storeId, query }) => chrome.cookies.getAll({
        ...query, partitionKey, ...(storeId ? { storeId } : {})
      }).catch(error => {
        cookieApiErrors.push(String(error?.message || error || 'Partition cookie query failed').slice(0, 120));
        return [];
      })));
      cookieLists.push(...partitionLists);
      partitionDescription = 'partition query supported';
    } catch (error) {
      partitionDescription = /partitionKey|unexpected property|invalid value/i.test(String(error?.message || error || ''))
        ? 'this Chrome build rejects partitionKey queries' : 'partition query failed';
    }
  }
  const cookies = [...new Map(cookieLists.flat().map(cookie => [
    `${cookie.name}\u0000${cookie.domain}\u0000${cookie.path}\u0000${cookie.storeId || ''}\u0000${JSON.stringify(cookie.partitionKey || {})}`, cookie
  ])).values()].filter(cookie => isFilelistCookieDomain(cookie.domain));
  const browserSelected = Object.fromEntries(FILELIST_SESSION_COOKIE_NAMES.map(name => [
    name,
    cookies.find(cookie => cookie.name === name && cookie.domain.replace(/^\./, '').toLowerCase() === signinUrl.hostname)?.value
      || cookies.find(cookie => cookie.name === name && cookie.domain.replace(/^\./, '').toLowerCase() === 'filelist.io')?.value
      || cookies.find(cookie => cookie.name === name)?.value || ''
  ]));
  const selected = Object.fromEntries(FILELIST_SESSION_COOKIE_NAMES.map(name => [
    name, browserSelected[name] || requestCookies[name] || responseCookies[name] || ''
  ]));
  const requestFallbackUsed = FILELIST_SESSION_COOKIE_NAMES.filter(name => !browserSelected[name] && requestCookies[name]);
  const responseFallbackUsed = FILELIST_SESSION_COOKIE_NAMES.filter(name => !browserSelected[name] && !requestCookies[name] && responseCookies[name]);
  const missing = FILELIST_SESSION_COOKIE_NAMES.filter(name => !selected[name]);
  if (missing.length) {
    const visible = FILELIST_SESSION_COOKIE_NAMES.filter(name => selected[name]);
    const observed = [...new Set(cookies.map(cookie => `${cookie.name}@${cookie.domain}`))].slice(0, 12);
    await sendFilelistSigninState(signin.appTabId, 'waiting',
      `Waiting for FileList session cookies. Missing: ${missing.join(', ')}. `
      + `Visible: ${visible.join(', ') || 'none'}. Other cookies: ${observed.join(', ') || `none for ${signinUrl.hostname}`}. `
      + `Cookie store: ${storeDescription}. getAll: ${cookies.length} matching cookies across ${storeQueries.length} queries${cookieApiErrors.length ? ` (${cookieApiErrors.length} query errors)` : ''}. `
      + `Request fallback: ${Object.keys(requestCookies).join(', ') || 'none'}. `
      + `Response fallback: ${Object.keys(responseCookies).join(', ') || 'none'}. Partition check: ${partitionDescription}.`);
    return;
  }
  const response = await fetch(new URL('/api/torrents/filelist/session', signin.appOrigin || 'http://127.0.0.1:4173'), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cookies: selected })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `YourTube returned HTTP ${response.status}.`);
  await filelistTemporaryStorage.remove([FILELIST_RESPONSE_COOKIES_KEY, FILELIST_REQUEST_COOKIES_KEY]);
  await chrome.storage.local.remove(FILELIST_SIGNIN_STATE_KEY);
  const fallbackUsed = [...requestFallbackUsed, ...responseFallbackUsed];
  await sendFilelistSigninState(signin.appTabId, 'saved', fallbackUsed.length
    ? `FileList session saved securely on this device (network fallback used for ${fallbackUsed.join(', ')}).`
    : 'FileList session saved securely on this device.');
}

function captureFilelistSessionIfReady() {
  if (filelistSessionCapturePromise) {
    filelistSessionCaptureQueued = true;
    return filelistSessionCapturePromise;
  }
  filelistSessionCapturePromise = (async () => {
    do {
      filelistSessionCaptureQueued = false;
      await captureFilelistSessionIfReadyImpl();
    } while (filelistSessionCaptureQueued);
  })().finally(() => { filelistSessionCapturePromise = null; });
  return filelistSessionCapturePromise;
}

async function resumeFilelistSessionCapture() {
  const stored = await chrome.storage.local.get(FILELIST_SIGNIN_STATE_KEY);
  const signin = stored[FILELIST_SIGNIN_STATE_KEY];
  if (!signin || !Number.isInteger(signin.signinTabId)) return;
  try { await captureFilelistSessionIfReady(); }
  catch (error) {
    await sendFilelistSigninState(signin.appTabId, 'error', error?.message || 'YourTube could not save the FileList session.');
  }
}

async function startFilelistSignin(sender) {
  const appOrigin = localYourTubeAppOrigin(sender);
  if (!appOrigin || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)) {
    throw new Error('Start FileList sign-in from the Home Cinema page in YourTube.');
  }
  const existing = (await chrome.storage.local.get(FILELIST_SIGNIN_STATE_KEY))[FILELIST_SIGNIN_STATE_KEY];
  if (Number.isInteger(existing?.signinTabId)) {
    try {
      await chrome.tabs.update(existing.signinTabId, { active: true });
      await chrome.storage.local.set({ [FILELIST_SIGNIN_STATE_KEY]: { ...existing, appTabId: sender.tab.id, appOrigin } });
      try { await captureFilelistSessionIfReady(); }
      catch (error) { await sendFilelistSigninState(sender.tab.id, 'error', error?.message || 'FileList session could not be saved.'); }
      return { ok: true, state: 'opened', existingTab: true };
    } catch {}
  }
  if (Number.isInteger(existing?.connectTabId)) {
    try {
      await chrome.tabs.update(existing.connectTabId, { active: true });
      await chrome.storage.local.set({ [FILELIST_SIGNIN_STATE_KEY]: { ...existing, appTabId: sender.tab.id, appOrigin } });
      return { ok: true, state: 'permission' };
    } catch {}
  }
  const tab = await createYourTubeTab({ url: chrome.runtime.getURL('filelist-connect.html'), active: false }, 'connection');
  await chrome.storage.local.set({
    [FILELIST_SIGNIN_STATE_KEY]: { appTabId: sender.tab.id, appOrigin, connectTabId: tab.id, startedAt: Date.now() }
  });
  await chrome.tabs.update(tab.id, { active: true });
  await sendFilelistSigninState(sender.tab.id, 'permission', 'Confirm FileList access in the tab that just opened.');
  return { ok: true, state: 'permission' };
}

async function finishFilelistSignin(sender) {
  let senderUrl;
  try { senderUrl = new URL(sender.url || ''); } catch {}
  const extensionUrl = new URL(chrome.runtime.getURL('filelist-connect.html'));
  if (!senderUrl || !isExtensionPageSender(sender) || senderUrl.origin !== extensionUrl.origin
    || senderUrl.pathname !== extensionUrl.pathname || !Number.isInteger(sender.tab?.id)) {
    throw new Error('Continue FileList sign-in from the YourTube permission page.');
  }
  const signin = (await chrome.storage.local.get(FILELIST_SIGNIN_STATE_KEY))[FILELIST_SIGNIN_STATE_KEY];
  if (!signin || signin.connectTabId !== sender.tab.id || !Number.isInteger(signin.appTabId)) {
    throw new Error('This FileList sign-in request expired. Start again from Home Cinema.');
  }
  const cookiePermissionGranted = await chrome.permissions.contains({
    permissions: ['cookies'], origins: FILELIST_COOKIE_ORIGINS
  });
  const webRequestGranted = await chrome.permissions.contains({
    permissions: ['webRequest'], origins: FILELIST_COOKIE_ORIGINS
  });
  if (!cookiePermissionGranted && !webRequestGranted) throw new Error('Allow FileList access first, then continue.');
  if (typeof chrome.cookies?.getAll !== 'function' && !webRequestGranted) {
    throw new Error('This browser needs FileList response access because its cookies API is unavailable.');
  }
  if (webRequestGranted) {
    attachFilelistWebRequestListener();
    if (!filelistWebRequestListenerAttached && !filelistRequestCookieListenerAttached) {
      throw new Error('Chrome granted FileList network access but did not activate its cookie capture listeners. Reload the extension and try again.');
    }
  }
  if (cookiePermissionGranted && typeof chrome.cookies?.getAll === 'function') attachFilelistCookieListener();
  await filelistTemporaryStorage.remove([FILELIST_RESPONSE_COOKIES_KEY, FILELIST_REQUEST_COOKIES_KEY]);
  await chrome.storage.local.set({
    [FILELIST_SIGNIN_STATE_KEY]: { ...signin, connectTabId: null, signinTabId: sender.tab.id }
  });
  await chrome.tabs.update(sender.tab.id, { url: 'https://filelist.io/login.php', active: true });
  await sendFilelistSigninState(signin.appTabId, 'opened', 'Sign in to FileList in the tab that just opened.');
  return { ok: true };
}

function onFilelistCookiesChanged(changeInfo) {
  if (!isFilelistCookieDomain(changeInfo.cookie?.domain)) return;
  captureFilelistSessionIfReady().catch(async error => {
    const signin = (await chrome.storage.local.get(FILELIST_SIGNIN_STATE_KEY))[FILELIST_SIGNIN_STATE_KEY];
    await sendFilelistSigninState(signin?.appTabId, 'error', error?.message || 'FileList session could not be saved.');
  });
}

function attachFilelistCookieListener() {
  if (filelistCookieListenerAttached || !chrome.cookies?.onChanged?.addListener) return;
  try {
    chrome.cookies.onChanged.addListener(onFilelistCookiesChanged);
    filelistCookieListenerAttached = true;
  } catch {}
}

attachFilelistCookieListener();
void resumeFilelistSessionCapture().catch(() => {});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' && !changeInfo.url) return;
  chrome.storage.local.get(FILELIST_SIGNIN_STATE_KEY).then(async stored => {
    const signin = stored[FILELIST_SIGNIN_STATE_KEY];
    if (signin?.signinTabId !== tabId) return;
    const pageUrl = changeInfo.url || tab?.url || '';
    const nextSignin = { ...signin };
    if (pageUrl) {
      try {
        const parsed = new URL(pageUrl);
        nextSignin.lastSeenUrl = parsed.href;
        nextSignin.signedInPageSeen = parsed.protocol === 'https:'
          && isFilelistCookieDomain(parsed.hostname)
          && !/\/login\.php$/i.test(parsed.pathname);
      } catch {}
    }
    await chrome.storage.local.set({ [FILELIST_SIGNIN_STATE_KEY]: nextSignin });
    if (changeInfo.status !== 'complete') return;
    try { await captureFilelistSessionIfReady(); }
    catch (error) { await sendFilelistSigninState(signin.appTabId, 'error', error?.message || 'YourTube could not save the FileList session.'); }
  }).catch(() => {});
});

chrome.tabs.onRemoved.addListener(tabId => {
  chrome.storage.local.get(FILELIST_SIGNIN_STATE_KEY).then(async stored => {
    const signin = stored[FILELIST_SIGNIN_STATE_KEY];
    if (signin?.connectTabId === tabId) {
      await chrome.storage.local.remove(FILELIST_SIGNIN_STATE_KEY);
      await sendFilelistSigninState(signin.appTabId, 'cancelled', 'FileList sign-in was closed before it started.');
      return;
    }
    if (signin?.signinTabId !== tabId) return;
    if (!signin.signedInPageSeen) {
      await filelistTemporaryStorage.remove([FILELIST_RESPONSE_COOKIES_KEY, FILELIST_REQUEST_COOKIES_KEY]);
      await chrome.storage.local.remove(FILELIST_SIGNIN_STATE_KEY);
      await sendFilelistSigninState(signin.appTabId, 'cancelled', 'FileList sign-in tab closed before YourTube could confirm sign-in.');
      return;
    }
    try { await captureFilelistSessionIfReady(); }
    catch (error) { await sendFilelistSigninState(signin.appTabId, 'error', error?.message || 'YourTube could not save the FileList session after the tab closed.'); }
  }).catch(() => {});
});

function isExtensionPageSender(sender) {
  return String(sender.url || '').startsWith(`chrome-extension://${chrome.runtime.id}/`);
}

function parseExternalStatusUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || !['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)) return null;
    const match = url.pathname.match(/^\/@?[\p{L}\p{N}._-]{1,100}\/status\/(\d+)(?:\/video\/\d+)?\/?$/u)
      || url.pathname.match(/^\/i\/(?:web\/)?status\/(\d+)(?:\/video\/\d+)?\/?$/);
    return match && match[1].length <= 40 ? url.href : null;
  } catch { return null; }
}

async function queueExternalMedia(message, sender) {
  if (!isXPageSender(sender) || sender.tab?.id === undefined) throw new Error('X download controls only work on an X or Twitter page.');
  const capture = message?.capture && typeof message.capture === 'object' ? message.capture : {};
  const sourceUrl = parseExternalStatusUrl(capture.sourceUrl);
  if (!sourceUrl) throw new Error('The selected item did not pass the X post URL check.');
  await refreshMode();
  if (extensionMode !== 'online') throw new Error('Set YourTube Online to queue a new X download.');
  const response = await fetch('http://127.0.0.1:4173/api/external-media', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...capture, sourceUrl, metadataOnly: capture.metadataOnly === true })
  });
  const result = await response.json().catch(() => ({}));
  if (result.mode) await saveMode(result.mode);
  if (!response.ok && response.status !== 202) throw new Error(result.error || `YourTube returned HTTP ${response.status}`);
  // /api/external-media returns the capture record directly (without an
  // `ok` envelope for Yahoo). Normalize that HTTP success into the contract
  // expected by yahoo-media.js so a saved stub is not reported as a failure.
  return { ...result, ok: result.ok ?? (response.ok || response.status === 202) };
}

async function captureXReplies(message, sender) {
  if (!isXPageSender(sender) || sender.tab?.id === undefined) throw new Error('Reply capture only works on an X or Twitter page.');
  const sourceUrl = parseExternalStatusUrl(message?.sourceUrl);
  const sourceId = sourceUrl?.match(/\/status\/(\d+)(?:\/video\/\d+)?(?:[?#]|$)/)?.[1] || '';
  const comments = Array.isArray(message?.comments) ? message.comments.slice(0, 1001) : [];
  if (!sourceUrl || !sourceId || !comments.length) throw new Error('The captured X thread is empty or its post URL is invalid.');
  const captureId = String(message?.captureId || '');
  if (captureId) {
    const stored = await chrome.storage.local.get(METADATA_CAPTURE_KEY);
    const active = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]).find(item => item.captureId === captureId);
    if (!active || active.provider !== 'x' || active.tabId !== sender.tab.id || active.sourceId !== sourceId) {
      throw new Error('This X reply capture is not assigned to the current tab.');
    }
  }
  const request = { path: '/api/external-media/replies', body: { sourceUrl, comments, complete: message?.complete === true, preview: message?.preview === true,
    completedBranches: Array.isArray(message?.completedBranches) ? message.completedBranches.slice(0, 1000) : [],
    readerVersion: String(message?.readerVersion || ''), ...(captureId ? { captureId } : {}),
    ...(message?.checkpoint === true ? { checkpoint: true, batchId: message.batchId } : {}),
    ...(message?.metrics ? { metrics: message.metrics } : {}) } };
  let result;
  try { result = await postSync(request); }
  catch (error) {
    if (message?.checkpoint === true || error.status && error.status < 500) throw error;
    await enqueueFailedSync(request, error.message || 'The local server is disconnected.');
    result = { ok: true, queued: true, captured: false, message: 'X replies saved in the extension delivery queue.' };
  }
  if (captureId && message?.checkpoint !== true) {
    const active = metadataCaptureEntries((await chrome.storage.local.get(METADATA_CAPTURE_KEY))[METADATA_CAPTURE_KEY])
      .find(item => item.captureId === captureId);
    await removeMetadataCapture(active?.videoId || '', sender.tab.id, captureId);
    if (result.queued) await recordExtensionEvent('capture-retry', result.message, active?.videoId || '');
    else if (result.partial) await recordExtensionEvent('capture-retry', result.message || 'Partial X reply snapshot saved; remaining replies will be captured on retry.', active?.videoId || '');
    else if (result.captured) await recordExtensionEvent('capture-completed', 'X reply thread snapshot saved to the local metadata library.', active?.videoId || '');
    else if (result.retry) await recordExtensionEvent('capture-retry', result.message || 'X did not render replies yet; the metadata job was rescheduled.', active?.videoId || '');
    else await recordExtensionEvent('capture-cancelled', result.message || 'The saved X source is no longer available for reply capture.', active?.videoId || '');
    try { await removeTabUnlessLocalhost(sender.tab.id); } catch {}
    if (extensionMode === 'online') setTimeout(() => pollMetadataCaptureQueue(), 1500);
  }
  return result;
}

async function readXReplyBranch(message, sender) {
  if (!isXPageSender(sender) || sender.tab?.id === undefined) throw new Error('Invalid X capture tab.');
  const stored = await chrome.storage.local.get(METADATA_CAPTURE_KEY);
  const active = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY])
    .find(item => item.captureId === message.captureId && item.tabId === sender.tab.id && item.provider === 'x');
  const branchUrl = parseExternalStatusUrl(message.sourceUrl);
  const branchId = branchUrl?.match(/\/status\/(\d+)/)?.[1];
  if (!active || !branchId || branchId === active.sourceId) throw new Error('Invalid X reply branch.');
  const deadline = Date.now() + 60_000;
  const tab = await createYourTubeTab({ url: branchUrl, active: false });
  try {
    await waitForTabComplete(tab.id, 30_000);
    for (let attempt = 0; attempt < 8 && Date.now() < deadline; attempt += 1) {
      if (await isBrowserCaptureActive(active.captureId) === false) throw new Error('The parent capture lease expired.');
      try {
        const result = await metadataMessageWithTimeout(
          chrome.tabs.sendMessage(tab.id, { type: 'yourtube:read-x-reply-branch', sourceId: branchId }),
          Math.max(1, Math.min(25_000, deadline - Date.now())));
        if (result?.ok) return result;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 750));
    }
    throw new Error('The X reply branch did not render.');
  } finally {
    await removeTabUnlessLocalhost(tab.id).catch(() => {});
  }
}

function parseYahooVideoUrl(value, sourceId = '') {
  try {
    const url = new URL(String(value || ''));
    const isYahooHost = url.hostname === 'yahoo.com' || url.hostname.endsWith('.yahoo.com');
    const videoPage = /^\/videos?\/.+\d(?:-[a-z]+)?\.html$/i.test(url.pathname);
    const articlePage = url.hostname === 'finance.yahoo.com'
      && /^\/(?:markets\/[^/]+\/articles|news)\/[^/]+\.html$/i.test(url.pathname)
      && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(String(sourceId || ''));
    return url.protocol === 'https:' && isYahooHost && (videoPage || articlePage) ? url.href : null;
  } catch { return null; }
}

async function queueYahooMedia(message, sender) {
  if (!isYahooPageSender(sender) || sender.tab?.id === undefined) throw new Error('Yahoo download controls only work on a Yahoo page.');
  const capture = message?.capture && typeof message.capture === 'object' ? message.capture : {};
  const sourceUrl = parseYahooVideoUrl(capture.sourceUrl, capture.sourceId);
  const sourceId = String(capture.sourceId || '').trim();
  if (!sourceUrl || !/^[A-Za-z0-9_-]{8,200}$/.test(sourceId)) throw new Error('The selected Yahoo video did not pass its URL or ID check.');
  await refreshMode();
  if (extensionMode !== 'online') throw new Error('Set YourTube Online to queue a new Yahoo download.');
  const response = await fetch('http://127.0.0.1:4173/api/external-media', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...capture, provider: 'yahoo', sourceId, sourceUrl, metadataOnly: capture.metadataOnly === true })
  });
  const result = await response.json().catch(() => ({}));
  if (result.mode) await saveMode(result.mode);
  if (!response.ok && response.status !== 202) throw new Error(result.error || `YourTube returned HTTP ${response.status}`);
  return result;
}

async function fetchLocalAvailability() {
  if (localAvailabilityCache.expiresAt > Date.now()) return localAvailabilityCache.ids;
  const response = await fetch('http://127.0.0.1:4173/api/downloads/available', { cache: 'no-store' });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !Array.isArray(result.ids)) throw new Error(result.error || `YourTube returned HTTP ${response.status}`);
  localAvailabilityCache = { ids: result.ids.filter(id => /^[A-Za-z0-9_-]{11}$/.test(id)), expiresAt: Date.now() + 5000 };
  return localAvailabilityCache.ids;
}

async function queueVideoFromYouTube(message, sender) {
  if (!isYouTubePageSender(sender) || sender.tab?.id === undefined) throw new Error('Download controls only work on a YouTube page.');
  const video = message.video;
  const id = String(video?.id || '');
  if (!/^[A-Za-z0-9_-]{11}$/.test(id) || video?.acquisitionExclusionReason) throw new Error('This video is not eligible for local acquisition.');
  let videoUrl;
  try { videoUrl = new URL(video.url || ''); } catch {}
  if (!videoUrl || !['www.youtube.com', 'm.youtube.com'].includes(videoUrl.hostname) || videoUrl.pathname !== '/watch' || videoUrl.searchParams.get('v') !== id) {
    throw new Error('The selected video did not pass YourTube’s URL check.');
  }

  await refreshMode();
  if (extensionMode !== 'online') throw new Error('Set YourTube Online to queue a new download.');
  await postSync(syncEndpoint({
    type: 'yourtube:sync', videos: [{ ...video, id }],
    provisionCategory: message.provisionCategory === 'homepage' ? 'homepage' : 'other',
    sourceContext: message.sourceContext || null
  }));

  const response = await fetch(`http://127.0.0.1:4173/api/downloads/${encodeURIComponent(id)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
  });
  const result = await response.json().catch(() => ({}));
  if (result.mode) await saveMode(result.mode);
  if (!response.ok && response.status !== 202) throw new Error(result.error || `YourTube returned HTTP ${response.status}`);
  localAvailabilityCache.expiresAt = 0;
  return result;
}

async function readDownloadProgress(id) {
  const response = await fetch(`http://127.0.0.1:4173/api/downloads/${encodeURIComponent(id)}`, { cache: 'no-store' });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `YourTube returned HTTP ${response.status}`);
  return result;
}

function metadataCaptureEntries(value) {
  const valid = item => item?.videoId && (!item.provider || ['youtube', 'x'].includes(item.provider));
  if (Array.isArray(value)) return value.filter(valid);
  return valid(value) ? [value] : [];
}

const browserMetadataCaptureAdapters = {
  youtube: {
    buildUrl(job) {
      const url = new URL(`https://www.youtube.com/watch?v=${encodeURIComponent(job.videoId)}`);
      url.searchParams.set('yourtube_metadata_capture', job.videoId);
      const fields = Array.isArray(job.fields) ? job.fields.map(String).filter(field => ['channel', 'duration'].includes(field)) : ['duration'];
      url.searchParams.set('yourtube_metadata_fields', fields.join(','));
      return url.href;
    },
    matchesUrl(value, capture) {
      try {
        const url = new URL(value || '');
        return ['www.youtube.com', 'm.youtube.com'].includes(url.hostname) && url.pathname === '/watch'
          && url.searchParams.get('v') === capture.videoId;
      } catch { return false; }
    },
    startMessage(capture) { return { type: 'yourtube:start-metadata-capture', provider: 'youtube', videoId: capture.videoId }; }
  },
  x: {
    buildUrl(job) {
      const url = new URL(job.sourceUrl || '');
      if (url.protocol !== 'https:' || !['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)
        || !/^\/(?:@?[\p{L}\p{N}._-]{1,100}\/status\/|i\/(?:web\/)?status\/)\d+(?:\/video\/\d+)?\/?$/u.test(url.pathname)) {
        throw new Error('The X metadata job did not include a valid status URL.');
      }
      url.searchParams.set('yourtube_metadata_capture', job.captureId);
      if (job.fcacScope === 'preview') url.searchParams.set('yourtube_fcac_preview', '1');
      return url.href;
    },
    matchesUrl(value, capture) {
      try {
        const url = new URL(value || '');
        return ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)
          && url.searchParams.get('yourtube_metadata_capture') === capture.captureId
          && url.pathname.includes(`/status/${capture.sourceId}`);
      } catch { return false; }
    },
    startMessage(capture) {
      return { type: 'yourtube:start-metadata-capture', provider: 'x', videoId: capture.videoId,
        sourceId: capture.sourceId, captureId: capture.captureId,
        completedBranches: capture.completedBranches, priorCommentIds: capture.priorCommentIds,
        checkpointSupported: capture.checkpointSupported === true, knownReplyIds: capture.knownReplyIds,
        settledBranchIds: capture.settledBranchIds, lastBranchId: capture.lastBranchId };
    }
  }
};

function metadataCaptureAdapter(capture) {
  return browserMetadataCaptureAdapters[capture?.provider || 'youtube'] || null;
}

async function readMetadataCaptureSettings() {
  const settings = await chrome.storage.local.get([METADATA_CAPTURE_PAUSED_KEY, METADATA_CAPTURE_LIMIT_KEY]);
  metadataCapturePaused = settings[METADATA_CAPTURE_PAUSED_KEY] === true;
  const limit = Number(settings[METADATA_CAPTURE_LIMIT_KEY]);
  metadataCaptureLimit = Number.isInteger(limit) ? Math.max(1, Math.min(MAX_METADATA_CAPTURE_LIMIT, limit)) : DEFAULT_METADATA_CAPTURE_LIMIT;
  return { paused: metadataCapturePaused, maxTabs: metadataCaptureLimit };
}

function isMetadataCaptureWatchUrl(value, capture) {
  return Boolean(metadataCaptureAdapter(capture)?.matchesUrl(value, capture));
}

function isMetadataVerificationUrl(value) {
  try {
    const url = new URL(value || '');
    const path = `${url.pathname}${url.search}`;
    const googleChallenge = /(?:^|\.)google\.com$/i.test(url.hostname) && /sorry|captcha|challenge|consent/i.test(path);
    const youtubeChallenge = /(?:^|\.)youtube\.com$/i.test(url.hostname) && /sorry|captcha|challenge|verify|consent/i.test(path);
    return googleChallenge || youtubeChallenge || /^accounts\.google\.com$/i.test(url.hostname);
  } catch { return false; }
}

async function startMetadataCaptureInTab(tabId, capture) {
  try {
    const result = await metadataMessageWithTimeout(
      chrome.tabs.sendMessage(tabId, metadataCaptureAdapter(capture)?.startMessage(capture)), 5_000);
    return result?.ok === true;
  } catch { return false; }
}

function metadataMessageWithTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('The metadata tab did not respond in time.')), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function recordExtensionEvent(kind, message, videoId = '', acquisition = {}) {
  const task = diagnosticMutation.then(async () => {
    const stored = await chrome.storage.local.get(DIAGNOSTICS_KEY);
    const events = Array.isArray(stored[DIAGNOSTICS_KEY]) ? stored[DIAGNOSTICS_KEY] : [];
    events.unshift({
      kind, message: String(message || '').replace(/[\r\n]+/g, ' ').slice(0, 400), videoId,
      acquisitionRunId: String(acquisition.runId || ''), acquisitionId: String(acquisition.acquisitionId || ''),
      at: new Date().toISOString()
    });
    await chrome.storage.local.set({ [DIAGNOSTICS_KEY]: events.slice(0, 12) });
  });
  diagnosticMutation = task.catch(() => {});
  return task.catch(() => {});
}

function metadataCaptureKey(capture) {
  return capture.localCaptureKey || capture.captureId || `legacy:${capture.videoId}:${capture.startedAt}`;
}
function mutateMetadataCaptures(change) {
  const task = metadataCaptureMutation.then(async () => {
    const stored = await chrome.storage.local.get(METADATA_CAPTURE_KEY);
    const updated = change(metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]));
    await chrome.storage.local.set({ [METADATA_CAPTURE_KEY]: updated.length ? updated : null });
  });
  metadataCaptureMutation = task.catch(() => {});
  return task;
}
function updateMetadataCapture(capture, change) {
  const key = metadataCaptureKey(capture);
  return mutateMetadataCaptures(entries => entries.map(item => {
    if (metadataCaptureKey(item) === key) change(item);
    return item;
  }));
}
function removeMetadataCaptureEntry(capture) {
  const key = metadataCaptureKey(capture);
  return mutateMetadataCaptures(entries => entries.filter(item => metadataCaptureKey(item) !== key));
}

async function updateMetadataQueueState(status, message) {
  metadataQueueState = { status, message: String(message || '').slice(0, 400), checkedAt: new Date().toISOString() };
  await chrome.storage.local.set({ [METADATA_QUEUE_STATE_KEY]: metadataQueueState }).catch(() => {});
}

async function removeMetadataCapture(videoId, tabId, captureId = '') {
  await mutateMetadataCaptures(entries => entries.filter(item => captureId
      ? item.captureId !== captureId || (tabId !== undefined && item.tabId !== tabId)
      : item.videoId !== videoId || (tabId !== undefined && item.tabId !== tabId)));
}

async function saveMode(mode) {
  if (!['online', 'offline', 'preparing'].includes(mode)) return;
  const previousMode = extensionMode;
  extensionMode = mode;
  await chrome.storage.local.set({ [MODE_KEY]: mode });
  if (mode !== 'online' && previousMode !== mode) {
    await chrome.alarms.clear(AUTO_ACQUISITION_ALARM);
    if (autoAcquisitionRunning) {
      autoAcquisitionCancelRequested = true;
      const active = await autoAcquisitionTabStorage.get(AUTO_ACQUISITION_ACTIVE_TAB_KEY).catch(() => ({}));
      const tabId = Number(active[AUTO_ACQUISITION_ACTIVE_TAB_KEY]?.tabId);
      const provider = String(active[AUTO_ACQUISITION_ACTIVE_TAB_KEY]?.provider || '');
      if (Number.isInteger(tabId)) {
        await closeAutomaticAcquisitionTab(provider, tabId, `YourTube switched to ${mode}`);
        await autoAcquisitionTabStorage.remove(AUTO_ACQUISITION_ACTIVE_TAB_KEY);
      }
    }
  }
  if (mode === 'preparing' || mode === 'offline' && previousMode !== mode) await pauseActiveChannelCaptureForOffline(mode);
  if (mode !== previousMode) {
    try {
      const tabs = await chrome.tabs.query({ url: ['https://www.youtube.com/*', 'https://m.youtube.com/*'] });
      await Promise.all(tabs.filter(tab => tab.id !== undefined).map(tab =>
        chrome.tabs.sendMessage(tab.id, { type: 'yourtube:mode-changed', mode }).catch(() => {})
      ));
    } catch {}
  }
  if (mode === 'online' && previousMode !== 'online') {
    drainRetryQueue();
    launchNextChannelCapture();
    pollMetadataCaptureQueue();
    void runAutomaticAcquisition('online');
  }
}

async function refreshMode() {
  try {
    const response = await fetchLocalWithTimeout('http://127.0.0.1:4173/api/mode', { cache: 'no-store' });
    if (response.ok) await saveMode((await response.json()).mode);
  } catch {}
  return extensionMode;
}

async function readAutomaticAcquisitionState() {
  const stored = await chrome.storage.local.get([AUTO_ACQUISITION_ENABLED_KEY, AUTO_ACQUISITION_STATE_KEY, AUTO_ACQUISITION_SCHEDULE_KEY]);
  const saved = stored[AUTO_ACQUISITION_STATE_KEY] && typeof stored[AUTO_ACQUISITION_STATE_KEY] === 'object'
    ? stored[AUTO_ACQUISITION_STATE_KEY] : {};
  const schedule = YourTubeAcquisitionScheduler.normalize(stored[AUTO_ACQUISITION_SCHEDULE_KEY], Date.now(), saved);
  autoAcquisitionLastState = {
    enabled: stored[AUTO_ACQUISITION_ENABLED_KEY] === true,
    status: saved.status || (stored[AUTO_ACQUISITION_ENABLED_KEY] === true ? 'scheduled' : 'off'),
    message: saved.message || (stored[AUTO_ACQUISITION_ENABLED_KEY] === true ? 'Waiting for the next acquisition cycle.' : 'Automatic acquisition is off.'),
    updatedAt: saved.updatedAt || '',
    lastRunAt: saved.lastRunAt || '',
    acquisitionRunId: saved.acquisitionRunId || '',
    lastAcquisitionRunId: saved.lastAcquisitionRunId || saved.acquisitionRunId || '',
    activeAcquisitionId: saved.activeAcquisitionId || '',
    lastXTrendRunAt: saved.lastXTrendRunAt || '',
    lastXTrendAttemptAt: saved.lastXTrendAttemptAt || saved.lastXTrendRunAt || '',
    schedule: YourTubeAcquisitionScheduler.summary(schedule),
    results: Array.isArray(saved.results) ? saved.results : []
  };
  if (autoAcquisitionRunning) autoAcquisitionLastState.status = 'running';
  return { ...autoAcquisitionLastState, running: autoAcquisitionRunning };
}

function newAcquisitionUuid() {
  return crypto.randomUUID();
}

async function saveAcquisitionSchedule(schedule) {
  const normalized = YourTubeAcquisitionScheduler.normalize(schedule, Date.now());
  await chrome.storage.local.set({ [AUTO_ACQUISITION_SCHEDULE_KEY]: normalized });
  return normalized;
}

async function armAutomaticAcquisitionAlarm(schedule, enabled, online) {
  await chrome.alarms.clear(AUTO_ACQUISITION_ALARM);
  if (!enabled || !online) return null;
  const plan = YourTubeAcquisitionScheduler.reconcile(schedule, Date.now(), { enabled, online });
  if (!Number.isFinite(plan.nextAlarmAt)) return null;
  const when = Math.max(Date.now() + YourTubeAcquisitionScheduler.minAlarmDelayMs, plan.nextAlarmAt);
  await chrome.alarms.create(AUTO_ACQUISITION_ALARM, { when });
  return when;
}

let acquisitionLedgerMutation = Promise.resolve();
function serializeAcquisitionLedger(operation) {
  const result = acquisitionLedgerMutation.then(operation, operation);
  acquisitionLedgerMutation = result.catch(() => {});
  return result;
}

function flushAutomaticAcquisitionLedgerQueue() {
  return serializeAcquisitionLedger(flushAutomaticAcquisitionLedgerQueueUnlocked);
}

async function flushAutomaticAcquisitionLedgerQueueUnlocked() {
  const stored = await chrome.storage.local.get(AUTO_ACQUISITION_LEDGER_QUEUE_KEY);
  const pending = Array.isArray(stored[AUTO_ACQUISITION_LEDGER_QUEUE_KEY])
    ? stored[AUTO_ACQUISITION_LEDGER_QUEUE_KEY] : [];
  if (!pending.length) return 0;
  const remaining = [];
  const rejected = [];
  let saved = 0;
  for (let index = 0; index < pending.length; index += 1) {
    const entry = pending[index];
    try {
      const response = await fetch('http://127.0.0.1:4173/api/extension/acquisition-event', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(entry),
        signal: globalThis.AbortSignal?.timeout?.(5_000)
      });
      if (response.status === 400) {
        console.warn('[YourTube acquisition][ledger] Retained an invalid ledger entry for inspection.', entry.action);
        rejected.push({ ...entry, rejectedAt: new Date().toISOString(), status: 400 });
        continue;
      }
      if (!response.ok) throw new Error(`YourTube returned HTTP ${response.status}`);
      await response.json().catch(() => ({}));
      saved += 1;
    } catch (error) {
      console.warn(`[YourTube acquisition][ledger] Could not persist ${entry.acquisitionId || entry.runId}: ${error?.message || error}`);
      remaining.push(...pending.slice(index));
      break;
    }
  }
  if (rejected.length) {
    const storedRejected = await chrome.storage.local.get(AUTO_ACQUISITION_LEDGER_REJECTED_KEY);
    const previous = Array.isArray(storedRejected[AUTO_ACQUISITION_LEDGER_REJECTED_KEY]) ? storedRejected[AUTO_ACQUISITION_LEDGER_REJECTED_KEY] : [];
    await chrome.storage.local.set({ [AUTO_ACQUISITION_LEDGER_REJECTED_KEY]: [...previous, ...rejected].slice(-1000) });
  }
  await chrome.storage.local.set({ [AUTO_ACQUISITION_LEDGER_QUEUE_KEY]: remaining.slice(-1000) });
  return saved;
}

function recordAutomaticAcquisitionLedgerEntry(entry) {
  return serializeAcquisitionLedger(async () => {
    const stored = await chrome.storage.local.get(AUTO_ACQUISITION_LEDGER_QUEUE_KEY);
    const queue = Array.isArray(stored[AUTO_ACQUISITION_LEDGER_QUEUE_KEY]) ? stored[AUTO_ACQUISITION_LEDGER_QUEUE_KEY] : [];
    queue.push({ ...entry, eventUuid: entry.eventUuid || newAcquisitionUuid(), occurredAt: entry.occurredAt || new Date().toISOString() });
    await chrome.storage.local.set({ [AUTO_ACQUISITION_LEDGER_QUEUE_KEY]: queue.slice(-1000) });
    await flushAutomaticAcquisitionLedgerQueueUnlocked();
  });
}

async function logInterruptedAcquisitionJobs(jobs = []) {
  for (const job of jobs) {
    const context = { runId: job.runId || '', acquisitionId: job.acquisitionId || '', jobId: job.id, provider: job.provider };
    const message = `${job.id} acquisition ${job.acquisitionId || '(unknown id)'} lost its worker lease after ${job.lastAttemptAt || 'an unknown start time'}; the scheduler is reconciling it.`;
    await recordExtensionEvent('auto-acquisition-interrupted', message, '', context);
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(context.runId)
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(context.acquisitionId)) {
      await recordAutomaticAcquisitionLedgerEntry({
        ...context, action: 'acquisition.job.interrupted', outcome: 'interrupted', reasonCode: 'worker-lease-expired',
        sourceComponent: 'extension-acquisition-scheduler', details: { lastAttemptAt: job.lastAttemptAt || '' }
      });
    }
  }
}

async function publishAutomaticAcquisitionState(state = null) {
  const current = state || await readAutomaticAcquisitionState();
  try {
    const appTabs = await chrome.tabs.query({ url: ['http://localhost:4173/*', 'http://127.0.0.1:4173/*'] });
    await Promise.all(appTabs.filter(tab => Number.isInteger(tab.id)).map(tab =>
      chrome.tabs.sendMessage(tab.id, { type: 'yourtube:auto-acquisition-state', state: current }).catch(() => {})
    ));
  } catch {}
  return current;
}

async function saveAutomaticAcquisitionState(changes = {}) {
  const prior = await readAutomaticAcquisitionState();
  autoAcquisitionLastState = { ...prior, ...changes, enabled: changes.enabled ?? prior.enabled, updatedAt: new Date().toISOString() };
  await chrome.storage.local.set({ [AUTO_ACQUISITION_STATE_KEY]: autoAcquisitionLastState });
  await publishAutomaticAcquisitionState({ ...autoAcquisitionLastState, running: autoAcquisitionRunning });
  return { ...autoAcquisitionLastState, running: autoAcquisitionRunning };
}

function automaticAcquisitionControlAllowed(sender) {
  const extensionUrl = `chrome-extension://${chrome.runtime.id}/`;
  if (String(sender.url || '').startsWith(extensionUrl)) return true;
  try {
    const url = new URL(sender.url || '');
    return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.port === '4173';
  } catch { return false; }
}

async function waitForTabComplete(tabId, timeoutMs = 30_000) {
  await new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => finish(new Error('The automatic acquisition page did not finish loading in time.')), timeoutMs);
    const onUpdated = (changedTabId, changeInfo) => {
      if (changedTabId === tabId && changeInfo.status === 'complete') finish();
    };
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      error ? reject(error) : resolve();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then(tab => {
      if (tab.status === 'complete') finish();
    }).catch(finish);
  });
}

function isLocalhostTabUrl(value) {
  try {
    const hostname = new URL(value || '').hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return hostname === 'localhost' || hostname.endsWith('.localhost')
      || hostname === '::1' || hostname === '0.0.0.0'
      || /^127(?:\.\d{1,3}){3}$/.test(hostname);
  } catch { return false; }
}

async function removeTabUnlessLocalhost(tabId) {
  let tab;
  try { tab = await chrome.tabs.get(tabId); }
  catch (error) {
    console.warn(`[YourTube extension] Could not inspect tab ${tabId} before closing it.`, error?.message || error);
    return false;
  }
  if (!tab?.url && !tab?.pendingUrl) {
    console.warn(`[YourTube extension] Refusing to close tab ${tabId} because its URL could not be verified.`);
    return false;
  }
  if (isLocalhostTabUrl(tab.url) || isLocalhostTabUrl(tab.pendingUrl)) {
    console.warn(`[YourTube extension] Preserving localhost tab ${tabId}.`);
    return false;
  }
  await chrome.tabs.remove(tabId);
  return true;
}

function automaticAcquisitionOwnedTabs(value) {
  if (Array.isArray(value)) return value.filter(item => Number.isInteger(Number(item?.tabId)));
  // Read the old provider -> tabId map written by the diagnostics-tab version.
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([provider, tabId]) => ({ provider, tabId: Number(tabId) }))
      .filter(item => Number.isInteger(item.tabId));
  }
  return [];
}

function isRecognizableLegacyAcquisitionTab(provider, value) {
  try {
    const url = new URL(value || '');
    if (provider === 'youtube') {
      return ['www.youtube.com', 'm.youtube.com'].includes(url.hostname)
        && url.searchParams.get('yourtube_auto_acquire') === '1';
    }
    if (provider === 'yahoo') return url.hostname === 'finance.yahoo.com' && url.pathname.startsWith('/videos');
    if (provider === 'x') {
      return ['x.com', 'www.x.com', 'mobile.x.com'].includes(url.hostname)
        && (url.pathname === '/explore/tabs/trending' || url.pathname === '/search');
    }
    return false;
  } catch { return false; }
}

async function rememberAutomaticAcquisitionTab(provider, tabId, acquisitionId = '') {
  const stored = await autoAcquisitionTabStorage.get(AUTO_ACQUISITION_TABS_KEY);
  const tabs = automaticAcquisitionOwnedTabs(stored[AUTO_ACQUISITION_TABS_KEY])
    .filter(item => Number(item.tabId) !== tabId && (!acquisitionId || item.acquisitionId !== acquisitionId));
  tabs.push({ provider, tabId, acquisitionId, openedAt: Date.now() });
  await autoAcquisitionTabStorage.set({ [AUTO_ACQUISITION_TABS_KEY]: tabs });
}

async function forgetAutomaticAcquisitionTab(provider, tabId) {
  const stored = await autoAcquisitionTabStorage.get(AUTO_ACQUISITION_TABS_KEY);
  const tabs = automaticAcquisitionOwnedTabs(stored[AUTO_ACQUISITION_TABS_KEY])
    .filter(item => !(Number(item.tabId) === tabId && (!provider || item.provider === provider)));
  await autoAcquisitionTabStorage.set({ [AUTO_ACQUISITION_TABS_KEY]: tabs });
}

async function closeAutomaticAcquisitionTab(provider, tabId, reason = 'acquisition finished') {
  if (!Number.isInteger(tabId)) return false;
  let stored;
  try { stored = await autoAcquisitionTabStorage.get(AUTO_ACQUISITION_TABS_KEY); }
  catch (error) {
    console.warn(`[YourTube acquisition] Cannot verify ownership of tab ${tabId}; leaving it open.`, error?.message || error);
    return false;
  }
  const ownership = automaticAcquisitionOwnedTabs(stored[AUTO_ACQUISITION_TABS_KEY])
    .find(item => Number(item.tabId) === tabId && (!provider || item.provider === provider));
  if (!ownership) {
    console.warn(`[YourTube acquisition] Refusing to close unowned tab ${tabId}.`);
    return false;
  }

  let tab;
  try { tab = await chrome.tabs.get(tabId); }
  catch (error) {
    console.warn(`[YourTube acquisition] Could not inspect owned tab ${tabId}; keeping it tracked for cleanup.`, error?.message || error);
    return false;
  }
  if (isLocalhostTabUrl(tab.url)) {
    console.warn(`[YourTube acquisition] Preserving localhost tab ${tabId}; it will never be closed as an acquisition tab.`);
    await forgetAutomaticAcquisitionTab(provider, tabId).catch(() => {});
    return false;
  }
  if (!Number.isFinite(Number(ownership.openedAt)) && !isRecognizableLegacyAcquisitionTab(provider || ownership.provider, tab.url)) {
    console.warn(`[YourTube acquisition] Preserving legacy tab ${tabId}; its current page cannot be verified as an acquisition tab.`);
    await forgetAutomaticAcquisitionTab(provider, tabId).catch(() => {});
    return false;
  }
  try {
    const removed = await removeTabUnlessLocalhost(tabId);
    if (!removed) return false;
    console.info(`[YourTube acquisition] Closed extension-opened ${provider || 'source'} tab ${tabId} after ${reason}.`);
  } catch (error) {
    console.warn(`[YourTube acquisition] Could not close owned tab ${tabId}; it remains tracked for cleanup.`, error?.message || error);
    return false;
  }
  await forgetAutomaticAcquisitionTab(provider, tabId).catch(error =>
    console.warn(`[YourTube acquisition] Could not clear closed tab ${tabId} from ownership storage.`, error?.message || error));
  return true;
}

async function closeStaleAutomaticAcquisitionTabs() {
  const stored = await autoAcquisitionTabStorage.get(AUTO_ACQUISITION_TABS_KEY);
  for (const item of automaticAcquisitionOwnedTabs(stored[AUTO_ACQUISITION_TABS_KEY])) {
    try { await closeAutomaticAcquisitionTab(item.provider, Number(item.tabId), 'stale acquisition cleanup'); }
    catch (error) { console.warn('[YourTube acquisition] Stale-tab cleanup failed:', error?.message || error); }
  }
}

async function releaseAutomaticAcquisitionTab(provider, tabId, reason) {
  // The active marker can be cleared while a run is awaiting a response.
  // The close function independently verifies ownership.
  try { await closeAutomaticAcquisitionTab(provider, tabId, reason); }
  catch (error) { console.warn(`[YourTube acquisition] Cleanup for tab ${tabId} failed:`, error?.message || error); }
  const active = await autoAcquisitionTabStorage.get(AUTO_ACQUISITION_ACTIVE_TAB_KEY).catch(() => ({}));
  if (Number(active[AUTO_ACQUISITION_ACTIVE_TAB_KEY]?.tabId) === tabId) {
    await autoAcquisitionTabStorage.remove(AUTO_ACQUISITION_ACTIVE_TAB_KEY);
  }
}

function searchCaptureEntries(value) {
  return Array.isArray(value) ? value.filter(item =>
    /^[a-f0-9-]{36}$/i.test(String(item?.searchId || '')) &&
    (item?.tabId === null || item?.tabId === undefined || isValidTabId(item.tabId))) : [];
}

function isValidTabId(value) {
  return value !== null && value !== undefined && Number.isInteger(Number(value)) && Number(value) >= 0;
}

async function rememberSearchCapture(searchId, tabId, appTabId) {
  const stored = await chrome.storage.local.get(SEARCH_CAPTURE_KEY);
  const entries = searchCaptureEntries(stored[SEARCH_CAPTURE_KEY])
    .filter(item => item.searchId !== searchId && (!isValidTabId(tabId) || Number(item.tabId) !== Number(tabId)));
  entries.push({ searchId, tabId, appTabId, startedAt: Date.now() });
  await chrome.storage.local.set({ [SEARCH_CAPTURE_KEY]: entries });
}

async function forgetSearchCapture(searchId, tabId) {
  const stored = await chrome.storage.local.get(SEARCH_CAPTURE_KEY);
  const entries = searchCaptureEntries(stored[SEARCH_CAPTURE_KEY]).filter(item =>
    !(item.searchId === searchId && (tabId === undefined || Number(item.tabId) === tabId)));
  await chrome.storage.local.set({ [SEARCH_CAPTURE_KEY]: entries.length ? entries : null });
}

async function closeSearchCaptureTab(searchId, tabId, reason) {
  const stored = await chrome.storage.local.get(SEARCH_CAPTURE_KEY);
  const capture = searchCaptureEntries(stored[SEARCH_CAPTURE_KEY]).find(item =>
    item.searchId === searchId && Number(item.tabId) === Number(tabId));
  if (!capture) return false;
  let tab;
  try { tab = await chrome.tabs.get(tabId); }
  catch {
    await forgetSearchCapture(searchId, tabId);
    return false;
  }
  if (!tab?.url || isLocalhostTabUrl(tab.url) || !tabHasCaptureMarker(tab, ['www.youtube.com', 'm.youtube.com'], 'yourtube_search_id', searchId,
    url => url.pathname === '/results')) {
    await forgetSearchCapture(searchId, tabId);
    return false;
  }
  try {
    const removed = await removeTabUnlessLocalhost(tabId);
    await forgetSearchCapture(searchId, tabId);
    if (removed) console.info(`[YourTube extension][tab-gc] Closed extension-opened YouTube search tab ${tabId} after ${reason}.`);
    return removed;
  } catch (error) {
    console.warn(`[YourTube extension][tab-gc] Could not close search tab ${tabId}:`, error?.message || error);
    return false;
  }
}

function tabHasCaptureMarker(tab, hostnames, parameter, value, pathname) {
  try {
    const url = new URL(tab?.pendingUrl || tab?.url || '');
    return hostnames.includes(url.hostname) && (!pathname || pathname(url)) && url.searchParams.get(parameter) === value;
  } catch { return false; }
}

async function closeExpiredOwnedTab(tabId, isAssignedTab) {
  if (!isValidTabId(tabId)) return 'missing';
  let tab;
  try { tab = await chrome.tabs.get(tabId); }
  catch { return 'missing'; }
  const currentUrl = tab?.pendingUrl || tab?.url || '';
  if (!currentUrl || isLocalhostTabUrl(currentUrl)) return 'preserved';
  if (tab.active) return 'active';
  if (!isAssignedTab(tab)) return 'navigated';
  transientTabGcClosingTabs.add(Number(tabId));
  const releaseClosingMarker = setTimeout(() => transientTabGcClosingTabs.delete(Number(tabId)), 15_000);
  try {
    const removed = await removeTabUnlessLocalhost(tabId);
    if (!removed) {
      clearTimeout(releaseClosingMarker);
      transientTabGcClosingTabs.delete(Number(tabId));
    }
    return removed ? 'closed' : 'preserved';
  } catch {
    clearTimeout(releaseClosingMarker);
    transientTabGcClosingTabs.delete(Number(tabId));
    return 'error';
  }
}

async function garbageCollectExtensionTabs() {
  if (transientTabGcRunning) return;
  transientTabGcRunning = true;
  const now = Date.now();
  const closed = [];
  const releasedAutoTabIds = [];
  try {
    if (chrome.storage.session) {
      const session = await chrome.storage.session.get([AUTO_ACQUISITION_TABS_KEY, AUTO_ACQUISITION_ACTIVE_TAB_KEY]);
      const legacyTabs = automaticAcquisitionOwnedTabs(session[AUTO_ACQUISITION_TABS_KEY]);
      if (legacyTabs.length || session[AUTO_ACQUISITION_ACTIVE_TAB_KEY]) {
        const local = await chrome.storage.local.get([AUTO_ACQUISITION_TABS_KEY, AUTO_ACQUISITION_ACTIVE_TAB_KEY]);
        const merged = new Map(automaticAcquisitionOwnedTabs(local[AUTO_ACQUISITION_TABS_KEY]).map(item => [Number(item.tabId), item]));
        for (const item of legacyTabs) merged.set(Number(item.tabId), item);
        await chrome.storage.local.set({
          [AUTO_ACQUISITION_TABS_KEY]: [...merged.values()],
          ...(local[AUTO_ACQUISITION_ACTIVE_TAB_KEY] || session[AUTO_ACQUISITION_ACTIVE_TAB_KEY]
            ? { [AUTO_ACQUISITION_ACTIVE_TAB_KEY]: local[AUTO_ACQUISITION_ACTIVE_TAB_KEY] || session[AUTO_ACQUISITION_ACTIVE_TAB_KEY] } : {})
        });
        await chrome.storage.session.remove([AUTO_ACQUISITION_TABS_KEY, AUTO_ACQUISITION_ACTIVE_TAB_KEY]);
      }
    }
    const keys = [
      AUTO_ACQUISITION_TABS_KEY, METADATA_CAPTURE_KEY, HOMEPAGE_CATEGORY_CAPTURE_KEY,
      AUTO_ACQUISITION_ACTIVE_TAB_KEY, AUTO_ACQUISITION_SCHEDULE_KEY, PLAYLIST_CAPTURE_KEY,
      SEARCH_CAPTURE_KEY, CHANNEL_ACTIVE_KEY, CHANNEL_QUEUE_KEY
    ];
    const stored = await chrome.storage.local.get(keys);

    const autoTabs = automaticAcquisitionOwnedTabs(stored[AUTO_ACQUISITION_TABS_KEY]);
    const retainedAutoTabs = [];
    const activeAcquisitionTabId = Number(stored[AUTO_ACQUISITION_ACTIVE_TAB_KEY]?.tabId);
    for (const item of autoTabs) {
      const age = now - (Number(item.openedAt) || 0);
      const activeRunTab = autoAcquisitionRunning && Number(item.tabId) === activeAcquisitionTabId;
      if (age < AUTO_ACQUISITION_TAB_MAX_AGE_MS || activeRunTab) {
        if (activeRunTab && age >= AUTO_ACQUISITION_TAB_MAX_AGE_MS) item.openedAt = now;
        retainedAutoTabs.push(item);
        continue;
      }
      const result = await closeExpiredOwnedTab(Number(item.tabId), tab => {
        try {
          const url = new URL(tab.pendingUrl || tab.url || '');
          if (item.provider === 'youtube') return ['www.youtube.com', 'm.youtube.com'].includes(url.hostname)
            && (url.pathname === '/' && url.searchParams.get('yourtube_auto_acquire') === '1' || isMetadataVerificationUrl(url.href));
          if (item.provider === 'yahoo') return url.hostname === 'finance.yahoo.com' && url.pathname.startsWith('/videos');
          if (item.provider === 'x') return ['x.com', 'www.x.com', 'mobile.x.com'].includes(url.hostname)
            && (url.pathname === '/explore/tabs/trending' || url.pathname === '/search'
              && (url.searchParams.get('src') === 'trend_click' || String(url.searchParams.get('q') || '').includes('filter:videos')));
        } catch {}
        return false;
      });
      if (result === 'active' || result === 'error') retainedAutoTabs.push(item);
      else {
        releasedAutoTabIds.push(Number(item.tabId));
        if (result === 'closed') closed.push(`automatic ${item.provider || 'source'}`);
      }
    }
    await chrome.storage.local.set({ [AUTO_ACQUISITION_TABS_KEY]: retainedAutoTabs });
    const activeAcquisitionTab = stored[AUTO_ACQUISITION_ACTIVE_TAB_KEY];
    if (releasedAutoTabIds.includes(Number(activeAcquisitionTab?.tabId))) {
      await chrome.storage.local.remove(AUTO_ACQUISITION_ACTIVE_TAB_KEY);
    }

    const metadata = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]);
    const retainedMetadata = [];
    for (const capture of metadata) {
      const age = now - (Number(capture.startedAt) || 0);
      const pendingTooLong = (capture.tabId === null || capture.tabId === undefined) && age >= 30_000;
      if (!pendingTooLong && age < METADATA_CAPTURE_MAX_AGE_MS) {
        retainedMetadata.push(capture);
        continue;
      }
      let result = 'missing';
      if (isValidTabId(capture.tabId)) {
        result = await closeExpiredOwnedTab(Number(capture.tabId), tab => {
          const url = tab.pendingUrl || tab.url || '';
          return isMetadataCaptureWatchUrl(url, capture) || isMetadataVerificationUrl(url) || url === capture.redirectedUrl;
        });
      }
      if (result === 'active' || result === 'error') {
        retainedMetadata.push(capture);
        continue;
      }
      await reportMetadataCaptureFailure(capture, 'The extension closed a stale browser metadata capture tab. Retry the metadata capture to continue.');
      if (result === 'closed') closed.push(`${capture.provider || 'YouTube'} metadata`);
    }
    const retainedKeys = new Set(retainedMetadata.map(metadataCaptureKey));
    const removedKeys = new Set(metadata.filter(item => !retainedKeys.has(metadataCaptureKey(item))).map(metadataCaptureKey));
    if (removedKeys.size) await mutateMetadataCaptures(entries => entries.filter(item => !removedKeys.has(metadataCaptureKey(item))));

    const homepageCapture = stored[HOMEPAGE_CATEGORY_CAPTURE_KEY];
    if (homepageCapture?.captureId && now - (Number(homepageCapture.startedAt) || 0) >= HOMEPAGE_CATEGORY_TAB_MAX_AGE_MS) {
      const result = await closeExpiredOwnedTab(homepageCapture.tabId, tab =>
        tabHasCaptureMarker(tab, ['www.youtube.com', 'm.youtube.com'], 'yourtube_home_categories', homepageCapture.captureId));
      if (result !== 'active' && result !== 'error') {
        await chrome.storage.local.set({
          [HOMEPAGE_CATEGORY_CAPTURE_KEY]: null,
          [HOMEPAGE_CATEGORY_CAPTURE_COOLDOWN_KEY]: now + 60_000
        });
        if (result === 'closed') closed.push('homepage category');
      }
    }

    const playlistCaptures = Array.isArray(stored[PLAYLIST_CAPTURE_KEY]) ? stored[PLAYLIST_CAPTURE_KEY] : [];
    const retainedPlaylists = [];
    for (const capture of playlistCaptures) {
      if (now - (Number(capture.startedAt) || 0) < PLAYLIST_TAB_MAX_AGE_MS) {
        retainedPlaylists.push(capture);
        continue;
      }
      const result = await closeExpiredOwnedTab(capture.tabId, tab =>
        tabHasCaptureMarker(tab, ['www.youtube.com', 'm.youtube.com'], 'yourtube_playlist_capture', capture.requestId));
      if (result === 'active' || result === 'error') {
        retainedPlaylists.push(capture);
        continue;
      }
      if (result === 'closed') {
        closed.push('playlist');
      }
      if (isValidTabId(capture.appTabId)) {
        await chrome.tabs.sendMessage(capture.appTabId, {
          type: 'yourtube:playlist-capture-finished', playlistId: capture.playlistId,
          requestId: capture.requestId, complete: false, itemCount: 0,
          error: 'The background playlist capture expired and is no longer available.'
        }).catch(() => {});
      }
    }
    await chrome.storage.local.set({ [PLAYLIST_CAPTURE_KEY]: retainedPlaylists.length ? retainedPlaylists : null });

    const searches = searchCaptureEntries(stored[SEARCH_CAPTURE_KEY]);
    const retainedSearches = [];
    for (const capture of searches) {
      if (now - (Number(capture.startedAt) || 0) < SEARCH_TAB_MAX_AGE_MS) {
        retainedSearches.push(capture);
        continue;
      }
      const result = await closeExpiredOwnedTab(capture.tabId, tab =>
        tabHasCaptureMarker(tab, ['www.youtube.com', 'm.youtube.com'], 'yourtube_search_id', capture.searchId,
          url => url.pathname === '/results'));
      if (result === 'active' || result === 'error') retainedSearches.push(capture);
      else if (result === 'closed') closed.push('search');
    }
    await chrome.storage.local.set({ [SEARCH_CAPTURE_KEY]: retainedSearches.length ? retainedSearches : null });

    const activeChannel = stored[CHANNEL_ACTIVE_KEY];
    if (activeChannel?.captureId && now - (Number(activeChannel.startedAt) || 0) >= CHANNEL_TAB_MAX_AGE_MS) {
      const result = await closeExpiredOwnedTab(activeChannel.tabId, tab => isAssignedChannelCaptureTab(tab, activeChannel));
      if (result !== 'active' && result !== 'error') {
        const queue = Array.isArray(stored[CHANNEL_QUEUE_KEY]) ? stored[CHANNEL_QUEUE_KEY] : [];
        if (!queue.some(item => item.captureId === activeChannel.captureId)) {
          queue.unshift({ captureId: activeChannel.captureId, channelKey: activeChannel.channelKey,
            tab: activeChannel.tab, queuedAt: activeChannel.queuedAt || now });
        }
        await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: null, [CHANNEL_QUEUE_KEY]: queue, [CHANNEL_PAUSED_KEY]: true });
        await channelCaptureState(activeChannel.captureId, 'paused', 'tab-expired',
          'The background capture tab expired after 30 minutes and was closed. Revisit the channel to resume.');
        if (result === 'closed') closed.push('channel capture');
      }
    }

    const activeAcquisitionIds = new Set(Object.values(stored[AUTO_ACQUISITION_SCHEDULE_KEY]?.jobs || {})
      .filter(job => {
        const definition = YourTubeAcquisitionScheduler.JOBS.find(item => item.id === job?.id);
        return job?.status === 'running' && now - (Date.parse(job.lastAttemptAt || '') || 0) < (definition?.leaseMs || 4 * 60_000);
      })
      .map(job => String(job.acquisitionId || '')).filter(Boolean));
    const captureTabs = await chrome.tabs.query({ url: [
      'https://www.youtube.com/*', 'https://m.youtube.com/*',
      'https://x.com/*', 'https://www.x.com/*', 'https://mobile.x.com/*',
      'https://twitter.com/*', 'https://www.twitter.com/*', 'https://mobile.twitter.com/*',
      'https://yahoo.com/*', 'https://*.yahoo.com/*'
    ] });
    for (const tab of captureTabs) {
      if (!isValidTabId(tab.id) || tab.active || !tab.url || isLocalhostTabUrl(tab.url)) continue;
      let url;
      try { url = new URL(tab.pendingUrl || tab.url); } catch { continue; }
      let marker = '';
      let markerValue = '';
      let markerHosts = [];
      let markerPath;
      let hasFreshOwner = false;
      const acquisitionId = url.searchParams.get('yourtube_acquisition_id') || '';
      if (acquisitionId) {
        marker = 'yourtube_acquisition_id';
        markerValue = acquisitionId;
        markerHosts = ['www.youtube.com', 'm.youtube.com', 'x.com', 'www.x.com', 'mobile.x.com', 'finance.yahoo.com'];
        hasFreshOwner = activeAcquisitionIds.has(acquisitionId) || autoTabs.some(item =>
          item.acquisitionId === acquisitionId && now - (Number(item.openedAt) || 0) < AUTO_ACQUISITION_TAB_MAX_AGE_MS);
      }
      const autoHome = url.searchParams.get('yourtube_auto_acquire') === '1';
      if (!marker && autoHome) {
        marker = 'yourtube_auto_acquire';
        markerValue = '1';
        markerHosts = ['www.youtube.com', 'm.youtube.com'];
        markerPath = candidate => candidate.pathname === '/';
        hasFreshOwner = autoTabs.some(item => Number(item.tabId) === Number(tab.id)
          && now - (Number(item.openedAt) || 0) < AUTO_ACQUISITION_TAB_MAX_AGE_MS);
      }
      const metadataId = url.searchParams.get('yourtube_metadata_capture') || '';
      if (!marker && metadataId) {
        marker = 'yourtube_metadata_capture';
        markerValue = metadataId;
        markerHosts = ['www.youtube.com', 'm.youtube.com', 'x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'];
        hasFreshOwner = metadata.some(capture =>
          (capture.videoId === metadataId || capture.captureId === metadataId)
          && (capture.tabId === null || capture.tabId === undefined || Number(capture.tabId) === Number(tab.id))
          && now - (Number(capture.startedAt) || 0) < METADATA_CAPTURE_MAX_AGE_MS);
      }
      const categoryId = url.searchParams.get('yourtube_home_categories') || '';
      if (!marker && categoryId) {
        marker = 'yourtube_home_categories';
        markerValue = categoryId;
        markerHosts = ['www.youtube.com', 'm.youtube.com'];
        hasFreshOwner = homepageCapture?.captureId === categoryId
          && (homepageCapture.tabId === null || homepageCapture.tabId === undefined || Number(homepageCapture.tabId) === Number(tab.id))
          && now - (Number(homepageCapture.startedAt) || 0) < HOMEPAGE_CATEGORY_TAB_MAX_AGE_MS;
      }
      const playlistId = url.searchParams.get('yourtube_playlist_capture') || '';
      if (!marker && playlistId) {
        marker = 'yourtube_playlist_capture';
        markerValue = playlistId;
        markerHosts = ['www.youtube.com', 'm.youtube.com'];
        hasFreshOwner = playlistCaptures.some(capture => capture.requestId === playlistId
          && (capture.tabId === null || capture.tabId === undefined || Number(capture.tabId) === Number(tab.id))
          && now - (Number(capture.startedAt) || 0) < PLAYLIST_TAB_MAX_AGE_MS);
      }
      const searchId = url.searchParams.get('yourtube_search_id') || '';
      if (!marker && searchId) {
        marker = 'yourtube_search_id';
        markerValue = searchId;
        markerHosts = ['www.youtube.com', 'm.youtube.com'];
        markerPath = candidate => candidate.pathname === '/results';
        hasFreshOwner = searches.some(capture => capture.searchId === searchId
          && (capture.tabId === null || capture.tabId === undefined || Number(capture.tabId) === Number(tab.id))
          && now - (Number(capture.startedAt) || 0) < SEARCH_TAB_MAX_AGE_MS);
      }
      const channelId = url.searchParams.get('yourtube_channel_id') || '';
      if (!marker && channelId) {
        marker = 'yourtube_channel_id';
        markerValue = channelId;
        markerHosts = ['www.youtube.com', 'm.youtube.com'];
        hasFreshOwner = activeChannel?.captureId === channelId
          && (activeChannel.tabId === null || activeChannel.tabId === undefined || Number(activeChannel.tabId) === Number(tab.id))
          && now - (Number(activeChannel.startedAt) || 0) < CHANNEL_TAB_MAX_AGE_MS;
      }
      if (!marker || hasFreshOwner) continue;
      const result = await closeExpiredOwnedTab(tab.id, candidate =>
        tabHasCaptureMarker(candidate, markerHosts, marker, markerValue, markerPath));
      if (result === 'closed') closed.push('orphaned capture');
    }

    if (closed.length) {
      const summary = [...new Set(closed)].join(', ');
      console.info(`[YourTube extension][tab-gc] Closed stale extension-owned tabs: ${summary}.`);
      await recordExtensionEvent('tab-garbage-collected', `Closed stale background tabs: ${summary}.`);
    }
  } catch (error) {
    console.warn('[YourTube extension][tab-gc] Cleanup pass failed:', error?.message || error);
  } finally {
    transientTabGcRunning = false;
  }
}

async function openAutomaticAcquisitionTab(source, acquisitionId) {
  let sourceUrl;
  try { sourceUrl = new URL(source.url); } catch { throw new Error(`Invalid ${source.label} acquisition URL.`); }
  if (sourceUrl.protocol !== 'https:' || isLocalhostTabUrl(sourceUrl.href)) {
    throw new Error(`Refusing to navigate a local or non-HTTPS tab for ${source.label} acquisition.`);
  }
  if (/^[a-f0-9-]{36}$/i.test(String(acquisitionId || ''))) sourceUrl.searchParams.set('yourtube_acquisition_id', acquisitionId);
  const tab = await createYourTubeTab({ url: sourceUrl.href, active: false });
  try {
    await rememberAutomaticAcquisitionTab(source.provider, tab.id, acquisitionId);
    const openedAt = Date.now();
    console.info(`[YourTube acquisition] Opened temporary ${source.label} tab ${tab.id}: ${sourceUrl.href}`);
    try {
      await waitForTabComplete(tab.id);
    } catch (error) {
      console.warn(`[YourTube acquisition] ${source.label} tab ${tab.id} did not finish loading in time; attempting capture anyway.`, error?.message || error);
    }
    const loadedTab = await chrome.tabs.get(tab.id).catch(() => null);
    console.info(`[YourTube acquisition] ${source.label} tab ${tab.id} reached capture handoff after ${Date.now() - openedAt}ms.`, {
      status: loadedTab?.status || 'missing', url: loadedTab?.url || '(unavailable)'
    });
    return { id: tab.id, reused: false };
  } catch (error) {
    const currentTab = await chrome.tabs.get(tab.id).catch(() => null);
    if (currentTab && !isLocalhostTabUrl(currentTab.url)) await removeTabUnlessLocalhost(tab.id).catch(() => {});
    await forgetAutomaticAcquisitionTab(source.provider, tab.id).catch(() => {});
    throw error;
  }
}

async function navigateAutomaticAcquisitionTab(provider, tabId, destination) {
  let targetUrl;
  try { targetUrl = new URL(destination); } catch { throw new Error(`Invalid ${provider} acquisition destination.`); }
  if (provider !== 'x' || targetUrl.protocol !== 'https:' || !['x.com', 'www.x.com'].includes(targetUrl.hostname)
    || targetUrl.pathname !== '/search' || !targetUrl.searchParams.get('q')) {
    throw new Error(`Refusing an unverified acquisition destination for ${provider}.`);
  }
  const stored = await autoAcquisitionTabStorage.get(AUTO_ACQUISITION_TABS_KEY);
  const owned = automaticAcquisitionOwnedTabs(stored[AUTO_ACQUISITION_TABS_KEY])
    .some(item => Number(item.tabId) === tabId && item.provider === provider);
  if (!owned) throw new Error(`Refusing to navigate a tab not opened by ${provider} acquisition.`);
  const current = await chrome.tabs.get(tabId);
  if (isLocalhostTabUrl(current.url)) throw new Error('Refusing to navigate a localhost tab for acquisition.');
  console.info(`[YourTube acquisition][X] Following the selected trend link in owned tab ${tabId}.`, { destination: targetUrl.href });
  await chrome.tabs.update(tabId, { url: targetUrl.href });
  // X can render its search feed while unrelated resources are still loading.
  // Wait for the committed destination, then let the content script wait for posts.
  const deadline = Date.now() + 12_000;
  let landed;
  let landedUrl;
  do {
    landed = await chrome.tabs.get(tabId);
    try { landedUrl = new URL(landed.url || ''); } catch { landedUrl = null; }
    if (landedUrl && ['x.com', 'www.x.com', 'mobile.x.com'].includes(landedUrl.hostname)
      && landedUrl.pathname === '/search' && landedUrl.searchParams.get('q') === targetUrl.searchParams.get('q')
      && !landed.pendingUrl) break;
    await new Promise(resolve => setTimeout(resolve, 300));
  } while (Date.now() < deadline);
  const landedQuery = landedUrl?.searchParams.get('q') || '';
  if (!landedUrl || !['x.com', 'www.x.com', 'mobile.x.com'].includes(landedUrl.hostname) || landedUrl.pathname !== '/search'
    || landedQuery !== targetUrl.searchParams.get('q')) {
    throw new Error(`X did not land on the selected trend search. Expected ${targetUrl.href}; got ${landed.url || '(unknown URL)'}.`);
  }
  console.info(`[YourTube acquisition][X] Trend search loaded in tab ${tabId}.`, { url: landed.href, status: landed.status || 'complete' });
  return landed;
}

function sendAcquisitionCommand(tabId, message, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`The acquisition page did not respond within ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs);
    let attempts = 0;
    const send = () => {
      attempts += 1;
      try {
        // YouTube has embedded frames which also receive extension messages.
        // Target the top-level page so only the homepage capture listener
        // keeps this asynchronous response channel open.
        chrome.tabs.sendMessage(tabId, message, { frameId: 0 }, response => {
          const error = chrome.runtime.lastError;
          if (error && attempts < 8 && /receiving end|could not establish connection|no matching message handler/i.test(error.message || '')) {
            setTimeout(send, 450);
            return;
          }
          clearTimeout(timeout);
          if (error) reject(new Error(error.message || 'The acquisition page could not be reached.'));
          else resolve(response || {});
        });
      } catch (error) {
        if (attempts < 8) { setTimeout(send, 450); return; }
        clearTimeout(timeout);
        reject(error);
      }
    };
    send();
  });
}

function isMeaningfulXTrendQuery(value) {
  const query = String(value || '').replace(/\bfilter:videos\b/ig, '').replace(/^"|"$/g, '').trim();
  return Boolean(query) && /[\p{L}\p{N}]/u.test(query) && !/^\d+(?:[.,]\d+)?$/.test(query)
    && !/^(?:trending(?:\s+in)?\b|only on x\b|posts?\s*:?|what'?s happening|more)$/i.test(query);
}

function isXTrendClickSearchUrl(value) {
  try {
    const trendUrl = new URL(String(value || ''));
    if (trendUrl.protocol === 'https:' && ['x.com', 'www.x.com'].includes(trendUrl.hostname)
      && trendUrl.pathname === '/search' && isMeaningfulXTrendQuery(trendUrl.searchParams.get('q'))
      && trendUrl.searchParams.get('src') === 'trend_click' && trendUrl.searchParams.get('vertical') === 'trends') return true;
  } catch {}
  return false;
}

function automaticXTopicSearchUrl(topic) {
  if (isXTrendClickSearchUrl(topic?.searchUrl)) return new URL(topic.searchUrl).href;

  const queryText = String(topic?.query || topic?.label || '').replace(/\bfilter:videos\b/ig, '').trim();
  const depth = Math.max(0, Number(topic?.depth) || 0);
  const url = new URL('https://x.com/search');
  // A root topic should follow the same route as clicking its item in X's
  // Trending list. Descendant queries are YourTube's own video-only branches.
  url.searchParams.set('q', depth === 0 ? queryText : `${queryText} filter:videos`);
  if (depth === 0) {
    url.searchParams.set('src', 'trend_click');
    url.searchParams.set('vertical', 'trends');
  } else {
    url.searchParams.set('src', 'typed_query');
    url.searchParams.set('f', 'live');
  }
  return url.href;
}

async function syncAutomaticXTrendingTopics(tabId, acquisition = {}) {
  const savedCycle = (await chrome.storage.local.get(AUTO_ACQUISITION_X_TREND_CYCLE_KEY))[AUTO_ACQUISITION_X_TREND_CYCLE_KEY];
  // Every run must read Explore again. A saved cycle can outlive its trends.
  console.info(`[YourTube acquisition][X][run ${acquisition.runId || 'unassigned'}] Reading the current Explore trend list in tab ${tabId}.`);
  const response = await sendAcquisitionCommand(tabId, {
    type: 'yourtube:read-x-trending-topics', limit: AUTO_ACQUISITION_X_TREND_LIMIT
  }, 45_000);
  if (!response?.ok) throw new Error(response?.error || 'X trending topics could not be read after waiting for the page to render.');
  console.info(`[YourTube acquisition][X] Explore returned ${response.topics?.length || 0}/${AUTO_ACQUISITION_X_TREND_LIMIT} topics.`, response.diagnostic || {});
  const discovered = (Array.isArray(response.topics) ? response.topics : [])
    .filter(topic => isMeaningfulXTrendQuery(topic?.query || topic?.label) && isXTrendClickSearchUrl(topic?.searchUrl))
    .slice(0, AUTO_ACQUISITION_X_TREND_LIMIT);
  if (!discovered.length) throw new Error('X exposed no usable Explore topics; its homepage topic list was left unchanged.');
  const syncResponse = await fetch('http://127.0.0.1:4173/api/x-trending-topics/sync', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ runId: acquisition.runId || '', complete: response.complete === true, topics: discovered }),
    signal: AbortSignal.timeout(10_000)
  });
  const saved = await syncResponse.json().catch(() => ({}));
  if (!syncResponse.ok || !Array.isArray(saved.topics)) {
    throw new Error(saved.error || `YourTube returned HTTP ${syncResponse.status} while saving X Explore topics.`);
  }
  const byQuery = new Map(saved.topics.map(topic => [String(topic.query || '').toLocaleLowerCase().replace(/\s+/g, ' ').trim(), topic]));
  let topics = discovered.flatMap(topic => {
    const stored = byQuery.get(String(topic.query || '').toLocaleLowerCase().replace(/\s+/g, ' ').trim());
    return stored ? [{
      ...topic,
      ...stored,
      label: String(stored.label || topic.label),
      query: String(stored.query || topic.query),
      depth: 0,
      path: [String(stored.label || topic.label)]
    }] : [];
  });
  if (!topics.length) throw new Error('YourTube saved no matching X topics for acquisition.');
  // Preserve progress across short batches. Unattempted topics go first, then
  // the least recently attempted gaps, so one empty topic cannot monopolize runs.
  const hasUnfinishedTopics = !savedCycle?.completedAt || Boolean(savedCycle?.retryTopicKeys?.length);
  const previous = hasUnfinishedTopics && Date.now() - Date.parse(savedCycle?.startedAt || '') < 6 * 60 * 60_000
    ? savedCycle : null;
  const topicProgress = Object.fromEntries(Object.entries(previous?.topicProgress || {})
    .filter(([key]) => topics.some(topic => topic.topicKey === key)));
  topics = [...topics].sort((a, b) => {
    const left = topicProgress[a.topicKey] || {};
    const right = topicProgress[b.topicKey] || {};
    return Number((left.added || 0) >= 5) - Number((right.added || 0) >= 5)
      || (Number(left.lastAttemptAt || left.startedAt) || 0) - (Number(right.lastAttemptAt || right.startedAt) || 0);
  });
  await chrome.storage.local.set({ [AUTO_ACQUISITION_X_TREND_CYCLE_KEY]: {
    cycleNumber: (Number(savedCycle?.cycleNumber) || 0) + 1,
    topics, nextIndex: 0, retryTopicKeys: [], complete: saved.complete === true, topicProgress,
    startedAt: previous?.startedAt || new Date().toISOString(), completedAt: ''
  } });
  console.info(`[YourTube acquisition][X][run ${acquisition.runId || 'unassigned'}] Saved ${topics.length} freshly observed Explore topics; capturing each now.`,
    topics.map(topic => ({ topicKey: topic.topicKey, label: topic.label, url: topic.searchUrl })));
  return { topics, complete: saved.complete === true };
}

async function runAutomaticXTrendingBatch(tabId, topics, source, acquisitionContext, progress = {}) {
  const results = [];
  const cycle = (await chrome.storage.local.get(AUTO_ACQUISITION_X_TREND_CYCLE_KEY))[AUTO_ACQUISITION_X_TREND_CYCLE_KEY];
  const startIndex = Math.max(0, Math.min(topics.length, Number(cycle?.nextIndex) || 0));
  let successfulTopics = 0;
  let capturedCount = 0;
  let pendingTopics = 0;
  let attemptedTopics = 0;
  for (let index = startIndex; index < topics.length; index += 1) {
    if (autoAcquisitionCancelRequested || extensionMode !== 'online') break;
    if (attemptedTopics >= 6) break;
    const topic = topics[index];
    const prior = cycle?.topicProgress?.[topic.topicKey];
    const progressEntry = prior ? { ...prior } : { startedAt: Date.now(), added: 0 };
    const remaining = Math.max(0, source.limit - (Number(progressEntry.added) || 0));
    if (!remaining) {
      successfulTopics += 1;
      if (cycle) {
        cycle.nextIndex = index + 1;
        if (cycle.nextIndex >= topics.length) cycle.completedAt = new Date().toISOString();
        await chrome.storage.local.set({ [AUTO_ACQUISITION_X_TREND_CYCLE_KEY]: cycle });
      }
      continue;
    }
    attemptedTopics += 1;
    progressEntry.lastAttemptAt = Date.now();
    if (cycle) {
      cycle.topicProgress ||= {};
      cycle.topicProgress[topic.topicKey] = progressEntry;
    }
    const topicAcquisitionId = newAcquisitionUuid();
    const topicContext = { ...acquisitionContext, acquisitionId: topicAcquisitionId, topicKey: topic.topicKey };
    const topicLabel = String(topic.label || topic.query || 'X Explore topic');
    const startedAt = Date.now();
    const target = new URL(automaticXTopicSearchUrl(topic));
    target.searchParams.set('yourtube_acquisition_id', acquisitionContext.acquisitionId);
    const acquisitionLabel = `X topic ${index + 1}/${topics.length} · ${topicLabel}`;
    await saveAutomaticAcquisitionState({
      status: 'running', message: `${acquisitionLabel}: opening its trend results.`,
      activeAcquisitionId: topicAcquisitionId, results: [...progress.results, ...results]
    });
    await recordAutomaticAcquisitionLedgerEntry({
      ...topicContext, action: 'acquisition.topic.started', outcome: 'running', reasonCode: 'x-explore-trend',
      sourceComponent: 'extension-acquisition-scheduler', details: {
        topicLabel, topicQuery: topic.query, topicUrl: topic.searchUrl, topicPosition: index + 1, topicCount: topics.length
      }
    });
    try {
      await autoAcquisitionTabStorage.set({ [AUTO_ACQUISITION_ACTIVE_TAB_KEY]: { tabId, provider: 'x', startedAt: Date.now() } });
      await navigateAutomaticAcquisitionTab('x', tabId, target.href);
      await new Promise(resolve => setTimeout(resolve, 700));
      const readyTab = await chrome.tabs.get(tabId).catch(() => null);
      let landedUrl;
      try { landedUrl = new URL(readyTab?.url || ''); } catch {}
      if (!landedUrl || !['x.com', 'www.x.com', 'mobile.x.com'].includes(landedUrl.hostname)
        || landedUrl.pathname !== '/search' || landedUrl.searchParams.get('src') !== 'trend_click'
        || landedUrl.searchParams.get('vertical') !== 'trends') {
        throw new Error('X did not open the selected trend-click search results.');
      }
      console.info(`[YourTube acquisition][run ${acquisitionContext.runId}][acquisition ${topicAcquisitionId}][x-trends] Capturing topic ${index + 1}/${topics.length}: ${topicLabel}.`);
      const captureCommand = {
        type: 'yourtube:auto-acquire', provider: 'x', limit: remaining,
        acquisitionRunId: acquisitionContext.runId, acquisitionId: topicAcquisitionId,
        acquisitionJobId: acquisitionContext.jobId,
        acquisitionTopic: topic.path.join(' › '), acquisitionTopicKey: topic.topicKey,
        acquisitionTopicLabel: topicLabel, acquisitionTopicUrl: topic.searchUrl,
        acquisitionDepth: 0, acquisitionPath: topic.path
      };
      let capture = await sendAcquisitionCommand(tabId, captureCommand, 25_000);
      // Text-heavy and already-saved results can both leave a topic underfilled.
      // Search the same topic's video results for the remaining associations.
      if ((!capture?.ok && capture?.diagnostics?.scannedPosts > 0)
        || (capture?.ok && Number(capture.topicAdded || 0) < remaining)) {
        const videoSearch = new URL('https://x.com/search');
        videoSearch.searchParams.set('q', `${topic.query} filter:videos`);
        videoSearch.searchParams.set('src', 'typed_query');
        videoSearch.searchParams.set('f', 'live');
        videoSearch.searchParams.set('yourtube_acquisition_id', acquisitionContext.acquisitionId);
        console.info(`[YourTube acquisition][X] Topic ${topicLabel} has gaps; trying video-filtered search.`);
        const firstCapture = capture;
        try {
          await navigateAutomaticAcquisitionTab('x', tabId, videoSearch.href);
          const extra = await sendAcquisitionCommand(tabId, {
            ...captureCommand, limit: Math.max(1, remaining - (Number(firstCapture?.topicAdded) || 0))
          }, 25_000);
          if (extra?.ok) capture = {
            ...extra, ok: true,
            count: (Number(firstCapture?.count) || 0) + (Number(extra.count) || 0),
            topicAdded: (Number(firstCapture?.topicAdded) || 0) + (Number(extra.topicAdded) || 0),
            message: [firstCapture?.ok && firstCapture.message, extra.message].filter(Boolean).join(' · ')
          };
          else if (!firstCapture?.ok) capture = extra;
        } catch (error) {
          if (!firstCapture?.ok) throw error;
          console.warn(`[YourTube acquisition][X] Video search for ${topicLabel} failed:`, error?.message || error);
        }
      }
      if (!capture?.ok) throw new Error(capture?.error || capture?.message || 'No X videos could be saved from this trend.');
      successfulTopics += 1;
      capturedCount += Math.max(0, Number(capture.count) || 0);
      progressEntry.added = (Number(progressEntry.added) || 0) + (Number(capture.topicAdded) || 0);
      if (cycle) {
        cycle.topicProgress ||= {};
        cycle.topicProgress[topic.topicKey] = progressEntry;
      }
      if (progressEntry.added < source.limit) {
        pendingTopics += 1;
        if (cycle) cycle.retryTopicKeys = [...new Set([...(cycle.retryTopicKeys || []), topic.topicKey])];
      }
      const result = {
        ...topicContext, provider: 'x', count: Math.max(0, Number(capture.count) || 0),
        topicLabel, topicAdded: Number(capture.topicAdded) || 0,
        message: `${index + 1}/${topics.length} · ${topicLabel}${capture.message ? ` · ${capture.message}` : ''}`
      };
      results.push(result);
      await recordAutomaticAcquisitionLedgerEntry({
        ...topicContext, action: 'acquisition.topic.completed', outcome: 'success', reasonCode: 'x-explore-trend',
        sourceComponent: 'extension-acquisition-scheduler', details: {
          topicLabel, topicQuery: topic.query, topicUrl: topic.searchUrl, count: result.count, topicAdded: result.topicAdded,
          durationMs: Date.now() - startedAt, message: capture.message || ''
        }
      });
      await saveAutomaticAcquisitionState({
        status: 'running', message: `Captured X topic ${index + 1}/${topics.length}: ${topicLabel}.`,
        activeAcquisitionId: topicAcquisitionId, results: [...progress.results, ...results]
      });
    } catch (error) {
      const message = String(error?.message || error).slice(0, 300);
      const result = { ...topicContext, provider: 'x', count: 0, topicLabel, message: `Capture unavailable: ${message}` };
      results.push(result);
      pendingTopics += 1;
      if (cycle) cycle.retryTopicKeys = [...new Set([...(cycle.retryTopicKeys || []), topic.topicKey])];
      console.warn(`[YourTube acquisition][run ${acquisitionContext.runId}][acquisition ${topicAcquisitionId}][x-trends] Topic ${index + 1}/${topics.length} failed: ${message}`);
      await recordAutomaticAcquisitionLedgerEntry({
        ...topicContext, action: 'acquisition.topic.failed', outcome: 'failure', reasonCode: 'capture-error',
        sourceComponent: 'extension-acquisition-scheduler', details: {
          topicLabel, topicQuery: topic.query, topicUrl: topic.searchUrl, durationMs: Date.now() - startedAt, message
        }
      });
      await saveAutomaticAcquisitionState({
        status: 'running', message: `X topic ${index + 1}/${topics.length} failed: ${topicLabel}. Continuing through current trends.`,
        activeAcquisitionId: topicAcquisitionId, results: [...progress.results, ...results]
      });
    }
    if (autoAcquisitionCancelRequested || extensionMode !== 'online') break;
    if (cycle) {
      cycle.nextIndex = index + 1;
      await chrome.storage.local.set({ [AUTO_ACQUISITION_X_TREND_CYCLE_KEY]: cycle });
    }
  }
  const remainingTopics = topics.filter(topic => (Number(cycle?.topicProgress?.[topic.topicKey]?.added) || 0) < source.limit).length;
  const continuation = topics.some(topic => !cycle?.topicProgress?.[topic.topicKey]);
  pendingTopics = remainingTopics;
  if (cycle) {
    cycle.retryTopicKeys = topics.filter(topic => (Number(cycle.topicProgress?.[topic.topicKey]?.added) || 0) < source.limit).map(topic => topic.topicKey);
    if (!remainingTopics) cycle.completedAt = new Date().toISOString();
    await chrome.storage.local.set({ [AUTO_ACQUISITION_X_TREND_CYCLE_KEY]: cycle });
  }
  if (!attemptedTopics && remainingTopics) {
    const interrupted = autoAcquisitionCancelRequested || extensionMode !== 'online';
    return {
      ok: false, count: 0,
      error: interrupted ? 'X trending acquisition was interrupted before any topic completed.' : 'No X Explore topic produced a successful capture.',
      message: interrupted ? 'X topic capture was interrupted.' : `${topics.length} X Explore topics were attempted; none completed successfully.`,
      topicResults: results
    };
  }
  return {
    ok: true, count: capturedCount,
    message: `${attemptedTopics} attempted · ${topics.length - pendingTopics}/${topics.length} X topics filled · ${capturedCount} new stubs saved${pendingTopics ? ` · ${pendingTopics} topic(s) still have gaps` : ''}`,
    topicResults: results, partial: pendingTopics > 0, continuation, pendingTopics
  };
}

async function isFcacActive() {
  try {
    const response = await fetch('http://127.0.0.1:4173/api/extension/fcac-state', { cache: 'no-store', signal: AbortSignal.timeout(3000) });
    if (!response.ok) return null;
    const state = await response.json();
    return typeof state.active === 'boolean' ? state.active : null;
  } catch { return null; }
}
async function isBrowserCaptureActive(captureId) {
  try {
    const response = await fetch(`http://127.0.0.1:4173/api/extension/fcac-state?captureId=${encodeURIComponent(captureId)}`,
      { cache: 'no-store', signal: AbortSignal.timeout(3000) });
    if (!response.ok) return null;
    const state = await response.json();
    return typeof state.captureActive === 'boolean' ? state.captureActive : null;
  } catch { return null; }
}
async function runAutomaticAcquisition(reason = 'scheduled', requestedJobIds = []) {
  if (autoAcquisitionRunning) return { ok: true, skipped: true, reason: 'already-running' };
  // Claim the worker synchronously before the first await. Several wake-up
  // sources (startup, online transition, and the one-shot alarm) can arrive in
  // the same turn; reading storage before taking this lock let them all start
  // duplicate runs.
  autoAcquisitionRunning = true;
  // Keep the extension worker active while a multi-topic browser run is in progress.
  const workerHeartbeat = setInterval(() => { void chrome.runtime.getPlatformInfo().catch(() => {}); }, 20_000);
  let settings;
  try {
    settings = await readAutomaticAcquisitionState();
  } catch (error) {
    clearInterval(workerHeartbeat);
    autoAcquisitionRunning = false;
    throw error;
  }
  const manualJobIds = [...new Set((Array.isArray(requestedJobIds) ? requestedJobIds : []).map(value => String(value || '')))]
    .filter(id => YourTubeAcquisitionScheduler.JOBS.some(job => job.id === id));
  const manualRun = reason === 'manual' && manualJobIds.length > 0;
  if (!settings.enabled && !manualRun) {
    clearInterval(workerHeartbeat);
    autoAcquisitionRunning = false;
    await chrome.alarms.clear(AUTO_ACQUISITION_ALARM);
    return { ok: true, skipped: true, reason: 'disabled' };
  }
  autoAcquisitionCancelRequested = false;
  const runId = newAcquisitionUuid();
  const lastRunAt = new Date().toISOString();
  const reclaimWorkerState = ['worker-start', 'browser-startup', 'extension-update', 'extension-installed'].includes(reason);
  let lastXTrendRunAt = settings.lastXTrendRunAt || '';
  let lastXTrendAttemptAt = settings.lastXTrendAttemptAt || settings.lastXTrendRunAt || '';
  let schedule = null;
  const results = [];
  let outcome = 'completed';
  let cycleError = '';

  try {
    await refreshMode();
    if (extensionMode !== 'online') {
      outcome = 'paused-offline';
      const stored = await chrome.storage.local.get(AUTO_ACQUISITION_SCHEDULE_KEY);
      const plan = YourTubeAcquisitionScheduler.reconcile(stored[AUTO_ACQUISITION_SCHEDULE_KEY], Date.now(), {
        enabled: settings.enabled || manualRun, online: false, legacy: settings, forceInterrupted: reclaimWorkerState
      });
      await logInterruptedAcquisitionJobs(plan.interruptedJobs);
      await saveAcquisitionSchedule(plan.schedule);
      await armAutomaticAcquisitionAlarm(plan.schedule, settings.enabled, false);
      await saveAutomaticAcquisitionState({ status: settings.enabled ? 'paused-offline' : 'off', message: settings.enabled ? 'Automatic acquisition is enabled and will resume when YourTube is Online.' : 'Manual acquisition paused because YourTube is Offline.', acquisitionRunId: '', lastAcquisitionRunId: runId, lastRunAt, results: [] });
      await recordExtensionEvent('auto-acquisition-paused-offline', `Scheduler run ${runId} paused because YourTube is Offline.`, '', { runId });
      await recordAutomaticAcquisitionLedgerEntry({
        runId, action: 'acquisition.run.paused', outcome: 'paused', reasonCode: 'network-offline',
        sourceComponent: 'extension-acquisition-scheduler'
      });
      return { ok: true, skipped: true, reason: 'offline' };
    }

    const storedSchedule = await chrome.storage.local.get(AUTO_ACQUISITION_SCHEDULE_KEY);
    let plan = YourTubeAcquisitionScheduler.reconcile(storedSchedule[AUTO_ACQUISITION_SCHEDULE_KEY], Date.now(), {
      enabled: settings.enabled || manualRun, online: true, legacy: settings, forceInterrupted: reclaimWorkerState || manualRun
    });
    await logInterruptedAcquisitionJobs(plan.interruptedJobs);
    schedule = plan.schedule;
    await saveAcquisitionSchedule(schedule);
    const dueJobs = manualRun
      ? YourTubeAcquisitionScheduler.JOBS.filter(job => manualJobIds.includes(job.id))
      : plan.dueJobs;
    if (!dueJobs.length) {
      outcome = 'no-due-jobs';
      await armAutomaticAcquisitionAlarm(schedule, settings.enabled, true);
    }

    await closeStaleAutomaticAcquisitionTabs();
    const stale = await autoAcquisitionTabStorage.get(AUTO_ACQUISITION_ACTIVE_TAB_KEY);
    const staleTabId = Number(stale[AUTO_ACQUISITION_ACTIVE_TAB_KEY]?.tabId);
    if (Number.isInteger(staleTabId)) console.info(`[YourTube acquisition] Cleared stale active-tab marker for tab ${staleTabId}.`);
    await autoAcquisitionTabStorage.remove(AUTO_ACQUISITION_ACTIVE_TAB_KEY);
    const sourceById = new Map([...AUTO_ACQUISITION_SOURCES, AUTO_ACQUISITION_X_SOURCE].map(source => [source.id, source]));
    await saveAutomaticAcquisitionState({
      status: 'running', message: `Scheduler run ${runId} is processing ${dueJobs.length} due acquisition job${dueJobs.length === 1 ? '' : 's'}.`,
      acquisitionRunId: runId, lastAcquisitionRunId: runId, activeAcquisitionId: '', lastRunAt,
      lastXTrendRunAt, lastXTrendAttemptAt, schedule: YourTubeAcquisitionScheduler.summary(schedule), results: []
    });
    await recordExtensionEvent('auto-acquisition-started', `Scheduler run ${runId} started (${reason}); ${dueJobs.map(job => job.id).join(', ')} due.`, '', { runId });
    await recordAutomaticAcquisitionLedgerEntry({
      runId, action: 'acquisition.run.started', outcome: 'running', reasonCode: reason,
      sourceComponent: 'extension-acquisition-scheduler', details: { dueJobIds: dueJobs.map(job => job.id) }
    });

    for (const job of dueJobs) {
      if (autoAcquisitionCancelRequested || extensionMode !== 'online' || (!manualRun && !(await readAutomaticAcquisitionState()).enabled)) break;
      const source = sourceById.get(job.id);
      if (!source) {
        results.push({ jobId: job.id, count: 0, message: 'Capture unavailable: no source adapter is registered for this scheduler job.' });
        continue;
      }
      const acquisitionId = newAcquisitionUuid();
      schedule = YourTubeAcquisitionScheduler.markStarted(schedule, job.id, { acquisitionId, runId });
      await saveAcquisitionSchedule(schedule);
      await armAutomaticAcquisitionAlarm(schedule, settings.enabled, true);
      const acquisitionContext = { runId, acquisitionId, jobId: job.id, provider: source.provider };
      await saveAutomaticAcquisitionState({
        status: 'running', message: `${source.label}: acquisition ${acquisitionId} is starting.`,
        acquisitionRunId: runId, lastAcquisitionRunId: runId, activeAcquisitionId: acquisitionId,
        lastRunAt, lastXTrendRunAt, lastXTrendAttemptAt,
        schedule: YourTubeAcquisitionScheduler.summary(schedule), results: [...results]
      });
      await recordExtensionEvent('auto-acquisition-job-started', `${source.label} acquisition ${acquisitionId} started in scheduler run ${runId}.`, '', acquisitionContext);
      await recordAutomaticAcquisitionLedgerEntry({
        ...acquisitionContext, action: 'acquisition.job.started', outcome: 'running', reasonCode: reason,
        sourceComponent: 'extension-acquisition-scheduler'
      });
      if (source.provider === 'x') {
        lastXTrendAttemptAt = new Date().toISOString();
        await saveAutomaticAcquisitionState({
          status: 'running', message: 'Reading the current X Explore topics before scanning their video feeds.',
          lastRunAt, lastXTrendRunAt, lastXTrendAttemptAt, results: [...results], activeAcquisitionId: acquisitionId
        });
      }
      let tabId = null;
      let sourceSucceeded = false;
      let sourcePartial = false;
      const sourceStartedAt = Date.now();
      let result = { ...acquisitionContext, count: 0, message: '' };
      try {
        console.info(`[YourTube acquisition][run ${runId}][acquisition ${acquisitionId}][${job.id}] Starting ${source.label}.`);
        let acquisitionSource = source;
        let tab;
        let capture;
        if (source.provider === 'x') {
          tab = await openAutomaticAcquisitionTab(source, acquisitionId);
          tabId = tab.id;
          await autoAcquisitionTabStorage.set({ [AUTO_ACQUISITION_ACTIVE_TAB_KEY]: { tabId, provider: source.provider, startedAt: Date.now() } });
          const snapshot = await syncAutomaticXTrendingTopics(tabId, acquisitionContext);
          capture = await runAutomaticXTrendingBatch(tabId, snapshot.topics, source, acquisitionContext, { results });
          if (!capture.ok) throw new Error(capture.error || 'X trending topics could not be captured.');
          sourcePartial = !snapshot.complete || capture.partial === true;
          if (sourcePartial) capture.message += ` · ${snapshot.topics.length}/${AUTO_ACQUISITION_X_TREND_LIMIT} topics observed${snapshot.complete ? '' : ' in a partial snapshot'} · retry scheduled`;
          if (!sourcePartial) lastXTrendRunAt = new Date().toISOString();
        } else {
          tab = await openAutomaticAcquisitionTab(acquisitionSource, acquisitionId);
          tabId = tab.id;
          await autoAcquisitionTabStorage.set({ [AUTO_ACQUISITION_ACTIVE_TAB_KEY]: { tabId, provider: source.provider, startedAt: Date.now() } });
          console.info(`[YourTube acquisition] ${acquisitionSource.label} tab ${tabId} finished navigation; URL will be checked before capture.`);
          await new Promise(resolve => setTimeout(resolve, 700));
          const readyTab = await chrome.tabs.get(tabId).catch(() => null);
          console.info(`[YourTube acquisition] Sending capture command to ${acquisitionSource.label} tab ${tabId}; status=${readyTab?.status || 'missing'}, URL=${readyTab?.url || '(unavailable)'}`);
          const captureStartedAt = Date.now();
          capture = await sendAcquisitionCommand(tabId, {
            type: 'yourtube:auto-acquire', provider: source.provider, limit: source.limit,
            acquisitionRunId: runId, acquisitionId, acquisitionJobId: job.id
          }, source.provider === 'yahoo' ? 90_000 : 45_000);
          console.info(`[YourTube acquisition] ${acquisitionSource.label} tab ${tabId} returned its capture result after ${Date.now() - captureStartedAt}ms.`, capture);
        }
        if (!capture.ok) throw new Error(capture.error || `${acquisitionSource.label} acquisition did not complete.`);
        sourceSucceeded = true;
        result = { ...acquisitionContext, provider: source.provider, count: Math.max(0, Number(capture.count) || 0), message: String(capture.message || '') };
        console.info(`[YourTube acquisition] ${acquisitionSource.label} tab ${tabId} reported success: ${JSON.stringify(result)}`);
        console.info(`[YourTube acquisition][run ${runId}][acquisition ${acquisitionId}][${job.id}] Completed in ${Date.now() - sourceStartedAt}ms.`);
        results.push(result);
        schedule = YourTubeAcquisitionScheduler.markFinished(schedule, job.id, {
          success: true, partial: sourcePartial, continuation: capture.continuation === true, message: result.message
        });
        await saveAcquisitionSchedule(schedule);
        await recordExtensionEvent('auto-acquisition-completed', `${acquisitionSource.label}: ${result.count} item${result.count === 1 ? '' : 's'} captured · acquisition ${acquisitionId}${result.message ? ` · ${result.message}` : ''}.`, '', acquisitionContext);
        await recordAutomaticAcquisitionLedgerEntry({
          ...acquisitionContext, action: 'acquisition.job.completed', outcome: sourcePartial ? 'partial' : 'success',
          sourceComponent: 'extension-acquisition-scheduler', details: {
            count: result.count, durationMs: Date.now() - sourceStartedAt,
            topicCount: Array.isArray(capture.topicResults) ? capture.topicResults.length : 0,
            topics: Array.isArray(capture.topicResults) ? capture.topicResults.map(item => ({
              acquisitionId: item.acquisitionId, topicKey: item.topicKey, topicLabel: item.topicLabel,
              count: item.count, message: item.message
            })) : [],
            message: result.message
          }
        });
        await saveAutomaticAcquisitionState({ status: 'running', message: `Collected ${acquisitionSource.label}; continuing with the next due job.`, lastRunAt, lastXTrendRunAt, lastXTrendAttemptAt, activeAcquisitionId: '', schedule: YourTubeAcquisitionScheduler.summary(schedule), results: [...results] });
      } catch (error) {
        const message = String(error?.message || error).slice(0, 300);
        const failedTab = Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
        console.error(`[YourTube acquisition] ${source.label} capture failed after ${Date.now() - sourceStartedAt}ms${Number.isInteger(tabId) ? ` in temporary tab ${tabId}` : ''}; status=${failedTab?.status || 'not-open'}, URL=${failedTab?.url || source.url}: ${message}`);
        console.error(`[YourTube acquisition][run ${runId}][acquisition ${acquisitionId}][${job.id}] Failed: ${message}`);
        result = { ...acquisitionContext, provider: source.provider, count: 0, message: `Capture unavailable: ${message}` };
        results.push(result);
        schedule = YourTubeAcquisitionScheduler.markFinished(schedule, job.id, { success: false, message });
        await saveAcquisitionSchedule(schedule);
        await recordExtensionEvent('auto-acquisition-error', `${source.label} acquisition ${acquisitionId}: ${message}`, '', acquisitionContext);
        await recordAutomaticAcquisitionLedgerEntry({
          ...acquisitionContext, action: 'acquisition.job.failed', outcome: autoAcquisitionCancelRequested ? 'cancelled' : 'failure',
          reasonCode: extensionMode !== 'online' ? 'network-offline' : autoAcquisitionCancelRequested ? 'user-paused' : 'capture-error',
          sourceComponent: 'extension-acquisition-scheduler', details: { durationMs: Date.now() - sourceStartedAt, message }
        });
      } finally {
        if (Number.isInteger(tabId)) {
          await releaseAutomaticAcquisitionTab(source.provider, tabId, sourceSucceeded ? 'capture completion' : 'capture failure');
          console.info(`[YourTube acquisition] ${source.label} tab ${tabId} lifecycle ended after ${Date.now() - sourceStartedAt}ms; success=${sourceSucceeded}.`);
        }
      }
    }
    const storedAfterRun = await chrome.storage.local.get(AUTO_ACQUISITION_SCHEDULE_KEY);
    plan = YourTubeAcquisitionScheduler.reconcile(storedAfterRun[AUTO_ACQUISITION_SCHEDULE_KEY] || schedule, Date.now(), {
      enabled: settings.enabled, online: extensionMode === 'online', legacy: { ...settings, lastXTrendRunAt, lastXTrendAttemptAt }
    });
    schedule = await saveAcquisitionSchedule(plan.schedule);
    await armAutomaticAcquisitionAlarm(schedule, settings.enabled, extensionMode === 'online');
    await recordAutomaticAcquisitionLedgerEntry({
      runId, action: 'acquisition.run.completed', outcome: autoAcquisitionCancelRequested ? 'cancelled' : 'completed',
      reasonCode: reason, sourceComponent: 'extension-acquisition-scheduler',
      details: { jobCount: results.length, capturedCount: results.reduce((sum, item) => sum + item.count, 0), jobs: results.map(({ jobId, acquisitionId, provider, count, message }) => ({ jobId, acquisitionId, provider, count, message })) }
    });
    return { ok: true, results };
  } catch (error) {
    outcome = 'error';
    cycleError = String(error?.message || error).slice(0, 300);
    results.push({ provider: 'system', count: 0, message: `Capture unavailable: ${cycleError}` });
    await recordExtensionEvent('auto-acquisition-error', `Scheduler run ${runId} stopped: ${cycleError}`, '', { runId }).catch(() => {});
    await recordAutomaticAcquisitionLedgerEntry({ runId, action: 'acquisition.run.failed', outcome: 'failure', reasonCode: 'scheduler-error', sourceComponent: 'extension-acquisition-scheduler', details: { message: cycleError } }).catch(() => {});
    return { ok: false, error: cycleError, results };
  } finally {
    clearInterval(workerHeartbeat);
    autoAcquisitionCancelRequested = false;
    let enabled = autoAcquisitionLastState.enabled === true;
    try { enabled = (await readAutomaticAcquisitionState()).enabled; } catch {}
    const count = results.reduce((sum, result) => sum + result.count, 0);
    const failures = results.filter(result => result.message.startsWith('Capture unavailable:')).length;
    const status = !enabled ? 'off'
      : outcome === 'paused-offline' ? 'paused-offline'
        : outcome === 'error' || failures > 0 && failures === results.length ? 'error' : 'scheduled';
    const message = !enabled ? 'Automatic acquisition is off.'
      : outcome === 'paused-offline' ? 'Automatic discovery is enabled and will resume when YourTube is Online.'
        : outcome === 'error' ? `Automatic discovery stopped: ${cycleError}`
          : outcome === 'no-due-jobs' ? 'No acquisition job was due; the scheduler is waiting for the next source timer.'
            : `Scheduler run ${runId} captured ${count} item${count === 1 ? '' : 's'} across ${results.length} due job${results.length === 1 ? '' : 's'}. Each source has its own next-run timer and retry policy.`;
    try {
      if (!schedule) {
        const stored = await chrome.storage.local.get(AUTO_ACQUISITION_SCHEDULE_KEY);
        schedule = YourTubeAcquisitionScheduler.normalize(stored[AUTO_ACQUISITION_SCHEDULE_KEY], Date.now(), { ...settings, lastXTrendRunAt, lastXTrendAttemptAt });
      }
      await armAutomaticAcquisitionAlarm(schedule, enabled, extensionMode === 'online');
      await saveAutomaticAcquisitionState({ status, message, acquisitionRunId: '', lastAcquisitionRunId: runId, activeAcquisitionId: '', lastRunAt, lastXTrendRunAt, lastXTrendAttemptAt, schedule: YourTubeAcquisitionScheduler.summary(schedule), results });
      await recordExtensionEvent('auto-acquisition-finished', message, '', { runId });
      await flushAutomaticAcquisitionLedgerQueue();
    } catch (error) {
      console.warn('[auto-acquisition] Could not save cycle status:', error?.message || error);
    } finally {
      autoAcquisitionRunning = false;
      try { await publishAutomaticAcquisitionState(); } catch {}
    }
  }
}

async function setAutomaticAcquisitionEnabled(enabled) {
  const next = enabled === true;
  await chrome.storage.local.set({ [AUTO_ACQUISITION_ENABLED_KEY]: next });
  if (next) {
    const stored = await chrome.storage.local.get([AUTO_ACQUISITION_SCHEDULE_KEY, AUTO_ACQUISITION_STATE_KEY]);
    const legacy = stored[AUTO_ACQUISITION_STATE_KEY] || {};
    const plan = YourTubeAcquisitionScheduler.reconcile(stored[AUTO_ACQUISITION_SCHEDULE_KEY], Date.now(), { enabled: true, online: extensionMode === 'online', legacy });
    const schedule = await saveAcquisitionSchedule(plan.schedule);
    await armAutomaticAcquisitionAlarm(schedule, true, extensionMode === 'online');
    await saveAutomaticAcquisitionState({ enabled: true, status: 'scheduled', message: 'Independent source schedules are active; each source runs and retries on its own timer.', schedule: YourTubeAcquisitionScheduler.summary(schedule) });
    void runAutomaticAcquisition('enabled');
  } else {
    autoAcquisitionCancelRequested = true;
    await chrome.alarms.clear(AUTO_ACQUISITION_ALARM);
    const stored = await autoAcquisitionTabStorage.get(AUTO_ACQUISITION_ACTIVE_TAB_KEY);
    const tabId = Number(stored[AUTO_ACQUISITION_ACTIVE_TAB_KEY]?.tabId);
    const provider = String(stored[AUTO_ACQUISITION_ACTIVE_TAB_KEY]?.provider || '');
    if (Number.isInteger(tabId)) await closeAutomaticAcquisitionTab(provider, tabId, 'acquisition paused');
    await autoAcquisitionTabStorage.remove(AUTO_ACQUISITION_ACTIVE_TAB_KEY);
    await saveAutomaticAcquisitionState({ enabled: false, status: 'off', message: 'Automatic acquisition is off.', acquisitionRunId: '', activeAcquisitionId: '' });
  }
  return readAutomaticAcquisitionState();
}

async function reportMetadataCaptureFailure(captureOrVideoId, message, metrics = null) {
  const capture = captureOrVideoId && typeof captureOrVideoId === 'object'
    ? captureOrVideoId : { provider: 'youtube', videoId: String(captureOrVideoId || '') };
  await recordExtensionEvent('error', message, capture.videoId);
  const xAdapter = capture.provider === 'x';
  const request = { path: `/api/extension/${xAdapter ? 'metadata-capture-result' : 'video-metadata'}`,
    body: xAdapter ? { captureId: capture.captureId, failed: true, message: String(message || '').slice(0, 400), metrics }
      : { videoId: capture.videoId, failed: true, message: String(message || '').slice(0, 400) } };
  try { await postSync(request); }
  catch (error) {
    if (!error.status || error.status >= 500) await enqueueFailedSync(request, error.message).catch(() => {});
  }
}

async function pollMetadataCaptureQueue() {
  if (metadataCaptureStarting) return;
  metadataCaptureStarting = true;
  metadataCaptureStartedAt = Date.now();
  let active = [];
  try {
    await readMetadataCaptureSettings();
    if (extensionMode !== 'online') {
      await updateMetadataQueueState('paused', `Queue polling paused because the extension is ${extensionMode}.`);
      return;
    }
    await updateMetadataQueueState('checking', 'Checking the local video-length queue.');
    const stored = await chrome.storage.local.get(METADATA_CAPTURE_KEY);
    active = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]);
    const captureValidity = new Map(await Promise.all(active.filter(capture => capture.provider === 'x' && capture.captureId)
      .map(async capture => [capture.captureId, await isBrowserCaptureActive(capture.captureId)])));
    for (const capture of [...active]) {
      // The server can invalidate a lease after sleep while Chrome retains
      // the old tab. Preserve it when the server is unreachable.
      if (capture.provider === 'x' && capture.captureId && captureValidity.get(capture.captureId) === false) {
        if (isValidTabId(capture.tabId)) {
          await closeExpiredOwnedTab(Number(capture.tabId), tab =>
            isMetadataCaptureWatchUrl(tab.pendingUrl || tab.url || '', capture));
        }
        active = active.filter(item => item.captureId !== capture.captureId);
        await removeMetadataCaptureEntry(capture);
        continue;
      }
      if (capture.tabId === undefined || capture.tabId === null) {
        if (Date.now() - (capture.startedAt || Date.now()) < 30_000) continue;
        active = active.filter(item => item.videoId !== capture.videoId);
        await removeMetadataCaptureEntry(capture);
        await reportMetadataCaptureFailure(capture, 'Chrome did not finish opening the metadata capture tab.');
        continue;
      }
      try {
        const tab = await chrome.tabs.get(capture.tabId);
        const currentUrl = tab.url || tab.pendingUrl || '';
        const ageMs = Date.now() - (capture.startedAt || Date.now());
        if (ageMs < METADATA_CAPTURE_MAX_AGE_MS && isMetadataCaptureWatchUrl(currentUrl, capture)) {
          if (capture.challenge || capture.redirected) {
            delete capture.challenge;
            delete capture.challengeMessage;
            delete capture.redirected;
            delete capture.redirectedUrl;
            await updateMetadataCapture(capture, item => {
              delete item.challenge; delete item.challengeMessage; delete item.redirected; delete item.redirectedUrl;
            });
          }
          if (tab.status === 'complete' && !capture.contentScriptNotified) {
            if (await startMetadataCaptureInTab(capture.tabId, capture)) {
              capture.contentScriptNotified = true;
              await updateMetadataCapture(capture, item => { item.contentScriptNotified = true; });
            }
          }
          continue;
        }
        if (ageMs < METADATA_CAPTURE_MAX_AGE_MS) {
          if (isMetadataVerificationUrl(currentUrl) && !capture.challenge) {
            capture.challenge = true;
            capture.challengeMessage = 'Waiting for YouTube verification; this tab is being left open.';
            await updateMetadataCapture(capture, item => {
              item.challenge = true; item.challengeMessage = capture.challengeMessage;
            });
            await recordExtensionEvent('capture-challenge', capture.challengeMessage, capture.videoId);
          } else if (!capture.redirected && currentUrl) {
            capture.redirected = true;
            capture.redirectedUrl = currentUrl.slice(0, 300);
            await updateMetadataCapture(capture, item => { item.redirected = true; item.redirectedUrl = capture.redirectedUrl; });
            await recordExtensionEvent('capture-redirect', 'YouTube changed the capture page URL; keeping the tab open while it settles.', capture.videoId);
          }
          continue;
        }
        try { await removeTabUnlessLocalhost(capture.tabId); } catch {}
        active = active.filter(item => item.videoId !== capture.videoId);
        await removeMetadataCaptureEntry(capture);
        await reportMetadataCaptureFailure(capture, capture.challenge
          ? 'Provider verification was not completed within ten minutes.'
          : 'The provider capture page did not finish within ten minutes.');
      }
      catch {
        active = active.filter(item => item.videoId !== capture.videoId);
        await removeMetadataCaptureEntry(capture);
        await reportMetadataCaptureFailure(capture, 'The extension capture tab closed before metadata arrived.');
      }
    }
    const metadataRunId = newAcquisitionUuid();
    const fcacActive = await isFcacActive();
    if (fcacActive === null) {
      await updateMetadataQueueState('error', 'The local server could not be reached to check FCAC.');
      return;
    }
    while (active.length < metadataCaptureLimit + (fcacActive ? 1 : 0) && extensionMode === 'online' && (!metadataCapturePaused || fcacActive)) {
      const reservedSlot = active.length >= metadataCaptureLimit;
      const response = await fetchLocalWithTimeout(
        'http://127.0.0.1:4173/api/extension/metadata-capture-jobs?runId=' + metadataRunId
          + (reservedSlot || metadataCapturePaused ? '&interactiveOnly=1' : ''),
        { cache: 'no-store' });
      if (!response.ok) {
        await updateMetadataQueueState('error', `The server returned HTTP ${response.status} for the capture queue.`);
        break;
      }
      const result = await response.json();
      if (result.mode) await saveMode(result.mode);
      if (extensionMode !== 'online') {
        await updateMetadataQueueState('paused', `Queue polling paused because YourTube is ${extensionMode}.`);
        break;
      }
      if (!result.job?.videoId) {
        await updateMetadataQueueState('empty', 'The server returned no eligible browser metadata job.');
        break;
      }
      const videoId = String(result.job.videoId);
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
        await updateMetadataQueueState('error', 'The server returned a malformed local media ID for capture.');
        break;
      }
      const provider = String(result.job.provider || 'youtube');
      if (!browserMetadataCaptureAdapters[provider]) {
        await updateMetadataQueueState('error', `No browser metadata adapter is registered for ${provider}.`);
        break;
      }
      if (active.some(item => item.videoId === videoId)) {
        await updateMetadataQueueState('error', `The server offered ${videoId}, which is already active in this browser.`);
        break;
      }
      const capture = { ...result.job, provider, videoId, localCaptureKey: crypto.randomUUID(), tabId: null, startedAt: Date.now() };
      active = [...active, capture];
      await mutateMetadataCaptures(entries => [...entries, capture]);
      try {
        const captureUrl = browserMetadataCaptureAdapters[provider].buildUrl(capture);
        const tab = await createYourTubeTab({ url: captureUrl, active: false }, capture.fcacMode === 'active' ? 'interactive' : 'acquisition');
        active = active.map(item => metadataCaptureKey(item) === metadataCaptureKey(capture)
          ? { ...item, tabId: tab.id, startedAt: Date.now() } : item);
        await updateMetadataCapture(capture, item => { item.tabId = tab.id; });
        await recordExtensionEvent('capture-started', `Opened a background ${provider} tab for ${capture.objective || 'video metadata'} capture.`, videoId);
        await updateMetadataQueueState('active', `Opened a ${provider} capture tab for ${videoId}.`);
      } catch (error) {
        active = active.filter(item => metadataCaptureKey(item) !== metadataCaptureKey(capture));
        await removeMetadataCaptureEntry(capture);
        await reportMetadataCaptureFailure(capture, `Chrome could not open the ${provider} metadata capture tab.`);
        console.warn('[YourTube] Browser metadata capture could not start:', error?.message || error);
      }
    }
    if (metadataCapturePaused) {
      await updateMetadataQueueState('paused', active.length
        ? `New captures paused; ${active.length} current tab${active.length === 1 ? '' : 's'} remain open.`
        : 'Browser captures paused; no new YouTube tabs will open.');
    }
  } catch (error) {
    console.warn('[YourTube] Browser metadata capture could not start:', error?.message || error);
    await updateMetadataQueueState('error', error?.message || 'The browser capture queue could not be checked.');
    await recordExtensionEvent('error', `The browser capture queue could not reach or read YourTube: ${error?.message || error}`);
  } finally {
    metadataCaptureStarting = false;
    metadataCaptureStartedAt = 0;
    if (active.length && metadataQueueState.status === 'checking') {
      await updateMetadataQueueState('active', `${active.length} browser metadata capture${active.length === 1 ? '' : 's'} active.`);
    }
  }
}

function serializeQueueMutation(operation) {
  const result = queueMutation.then(operation, operation);
  queueMutation = result.catch(() => {});
  return result;
}

function serializeChannelBatchMutation(operation) {
  const result = channelBatchMutation.then(operation, operation);
  channelBatchMutation = result.catch(() => {});
  return result;
}

function syncEndpoint(message) {
  const isSearch = message?.type === 'yourtube:search-sync';
  const isChannel = message?.type === 'yourtube:channel-sync';
  const isHomepageCategory = message?.type === 'yourtube:homepage-category-sync';
  if (!isSearch && !isChannel && !isHomepageCategory && message?.type !== 'yourtube:sync') return null;
  const extensionVersion = chrome.runtime.getManifest().version;
  return {
    path: isSearch ? '/api/search-sync' : isChannel ? '/api/channel-sync' : isHomepageCategory ? '/api/homepage-category-sync' : '/api/sync',
    body: isSearch
      ? { searchId: message.searchId, query: message.query, videos: message.videos || [], complete: message.complete === true, extensionVersion }
      : isChannel
        ? { captureId: message.captureId, channel: message.channel || {}, channelKey: message.channelKey, tab: message.tab, videos: message.videos || [], phase: message.phase, message: message.message || '', final: message.final === true, complete: message.complete === true, extensionVersion }
        : isHomepageCategory
          ? { captureId: message.captureId, category: message.category || {}, videos: message.videos || [], complete: message.complete === true, extensionVersion }
          : { videos: message.videos || [], subscriptions: message.subscriptions || [], playlists: message.playlists || [], homepageLayout: message.homepageLayout || null, homepageCategories: message.homepageCategories || [], provisionCategory: message.provisionCategory === 'homepage' ? 'homepage' : 'other', sourceContext: message.sourceContext || null, extensionVersion },
    isSearch,
    isChannel,
    isHomepageCategory,
    complete: message.complete === true
  };
}

async function launchHomepageCategoryCapture(categories) {
  if (homepageCategoryCaptureStarting || extensionMode !== 'online' || !Array.isArray(categories) || !categories.length) return;
  homepageCategoryCaptureStarting = true;
  try {
    const stored = await chrome.storage.local.get([HOMEPAGE_CATEGORY_CAPTURE_KEY, HOMEPAGE_CATEGORY_CAPTURE_COOLDOWN_KEY]);
    if ((Number(stored[HOMEPAGE_CATEGORY_CAPTURE_COOLDOWN_KEY]) || 0) > Date.now()) return;
    const active = stored[HOMEPAGE_CATEGORY_CAPTURE_KEY];
    if (active?.captureId && Date.now() - (Number(active.startedAt) || 0) < 10 * 60_000) {
      if (!isValidTabId(active.tabId)) return;
      try { await chrome.tabs.get(active.tabId); return; } catch {}
    }
    if (isValidTabId(active?.tabId)) try { await removeTabUnlessLocalhost(active.tabId); } catch {}
    await chrome.storage.local.set({ [HOMEPAGE_CATEGORY_CAPTURE_KEY]: null });
    const captureId = crypto.randomUUID();
    const captureUrl = new URL('https://www.youtube.com/');
    captureUrl.searchParams.set('yourtube_home_categories', captureId);
    const startedAt = Date.now();
    await chrome.storage.local.set({ [HOMEPAGE_CATEGORY_CAPTURE_KEY]: { captureId, tabId: null, startedAt } });
    try {
      const tab = await createYourTubeTab({ url: captureUrl.href, active: false });
      await chrome.storage.local.set({ [HOMEPAGE_CATEGORY_CAPTURE_KEY]: { captureId, tabId: tab.id, startedAt } });
    } catch (error) {
      await chrome.storage.local.set({ [HOMEPAGE_CATEGORY_CAPTURE_KEY]: null });
      throw error;
    }
    await recordExtensionEvent('category-capture-started', `Opened one background YouTube tab to collect ${Math.min(categories.length, 60)} homepage categories.`);
  } finally {
    homepageCategoryCaptureStarting = false;
  }
}

async function readQueue() {
  const stored = await chrome.storage.local.get(RETRY_KEY);
  return Array.isArray(stored[RETRY_KEY]) ? stored[RETRY_KEY] : [];
}

async function writeQueue(queue) {
  await chrome.storage.local.set({ [RETRY_KEY]: queue });
}

async function scheduleQueueRetry(queue) {
  if (!queue.length || extensionMode !== 'online') {
    await chrome.alarms.clear(RETRY_ALARM);
    return;
  }
  const next = Math.min(...queue.map(item => item.nextAttemptAt || Date.now() + 60_000));
  await chrome.alarms.create(RETRY_ALARM, { when: Math.max(Date.now() + 1000, next) });
}

async function enqueueFailedSync(request, failureReason = 'The local server did not acknowledge the captured data.') {
  return serializeQueueMutation(async () => {
    const queue = await readQueue();
    queue.push({
      id: crypto.randomUUID(),
      path: request.path,
      body: request.body,
      attempts: 0,
      nextAttemptAt: Date.now() + 60_000,
      createdAt: Date.now()
    });
    await writeQueue(queue);
    await scheduleQueueRetry(queue);
    await recordExtensionEvent('sync-error', `${request.path}: ${failureReason}. Captured data was saved for automatic retry.`);
  });
}

function fetchLocalWithTimeout(url, options = {}, timeoutMs = 30_000) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

async function postSync(request) {
  const response = await fetchLocalWithTimeout(`http://127.0.0.1:4173${request.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request.body)
  }, 60_000);
  const result = response.ok && response.status !== 204 ? await response.json() : await response.json().catch(() => ({}));
  if (result.mode) await saveMode(result.mode);
  if (!response.ok) {
    const error = new Error(result.error || `Local server returned ${response.status}`);
    error.mode = result.mode;
    error.status = response.status;
    throw error;
  }
  return result;
}

async function extensionDiagnosticsSnapshot() {
  let server = null;
  let serverError = '';
  const captureSettings = await readMetadataCaptureSettings();
  const autoAcquisition = await readAutomaticAcquisitionState();
  try {
    await refreshMode();
    const diagnosticsUrl = new URL('http://127.0.0.1:4173/api/extension/diagnostics');
    diagnosticsUrl.searchParams.set('maxTabs', String(captureSettings.maxTabs));
    const response = await fetch(diagnosticsUrl, { cache: 'no-store' });
    if (!response.ok) throw new Error(`YourTube returned HTTP ${response.status}`);
    server = await response.json();
    if (server.mode) await saveMode(server.mode);
  } catch (error) {
    serverError = error?.message || 'YourTube could not be reached.';
  }

  const stored = await chrome.storage.local.get([
    RETRY_KEY, METADATA_CAPTURE_KEY, CHANNEL_QUEUE_KEY, CHANNEL_ACTIVE_KEY,
    CHANNEL_PAUSED_KEY, DIAGNOSTICS_KEY, METADATA_QUEUE_STATE_KEY
  ]);
  const active = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]);
  const captures = await Promise.all(active.map(async capture => {
    const provider = capture.provider || 'youtube';
    const sample = provider === 'youtube'
      ? server?.videoLengthSamples?.find(item => item.videoId === capture.videoId)
      : server?.browserMetadataCapture?.samples?.find(item => item.videoId === capture.videoId && item.provider === provider);
    const item = {
      videoId: capture.videoId, provider, objective: capture.objective || 'video metadata',
      title: sample?.title || capture.videoId,
      startedAt: capture.startedAt || 0,
      ageSeconds: Math.max(0, Math.floor((Date.now() - (capture.startedAt || Date.now())) / 1000)),
      challenge: capture.challenge === true,
      challengeMessage: capture.challengeMessage || '',
      redirected: capture.redirected === true,
      tabStatus: capture.tabId === null ? 'Opening tab' : 'Checking tab…'
    };
    if (capture.tabId !== undefined && capture.tabId !== null) {
      try {
        const tab = await chrome.tabs.get(capture.tabId);
        item.title = sample?.title || tab.title || item.title;
        item.tabStatus = tab.status === 'complete' ? `${provider === 'youtube' ? 'YouTube' : 'X'} page loaded` : `${provider === 'youtube' ? 'YouTube' : 'X'} page loading`;
        try {
          const parsed = new URL(tab.pendingUrl || tab.url || '');
          if (!isMetadataCaptureWatchUrl(parsed.href, capture)) {
            item.tabStatus = `Unexpected ${provider} redirect`;
          }
        } catch { item.tabStatus = 'Tab URL unavailable'; }
      } catch { item.tabStatus = 'Capture tab is missing'; }
    }
    if (item.challenge) item.tabStatus = 'Waiting for provider verification';
    else if (item.redirected) item.tabStatus = `${provider === 'youtube' ? 'YouTube' : 'X'} redirected · waiting`;
    return item;
  }));
  let currentPage = 'Page URL unavailable';
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const rawUrl = tab?.pendingUrl || tab?.url || '';
    if (rawUrl) {
      const pageUrl = new URL(rawUrl);
      const host = pageUrl.hostname.toLowerCase();
      if (host === 'youtube.com' || host.endsWith('.youtube.com')) currentPage = 'YouTube';
      else if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)) currentPage = 'YourTube';
      else if (pageUrl.protocol === 'chrome:' || pageUrl.protocol === 'edge:') currentPage = ['newtab', 'new-tab-page', 'startpageshared'].includes(host) || pageUrl.pathname === '/newtab' ? 'New tab' : 'Browser page';
      else if (pageUrl.protocol === 'about:') currentPage = pageUrl.pathname === 'blank' ? 'New tab' : 'Browser page';
      else if (pageUrl.protocol === 'chrome-extension:') currentPage = 'Extension page';
      else currentPage = host || tab.title || 'Browser page';
    } else if (tab?.title && !/^(?:new tab|start page)$/i.test(tab.title.trim())) {
      currentPage = tab.title.slice(0, 80);
    }
  } catch {}
  const syncRetries = Array.isArray(stored[RETRY_KEY]) ? stored[RETRY_KEY] : [];
  const channelQueue = Array.isArray(stored[CHANNEL_QUEUE_KEY]) ? stored[CHANNEL_QUEUE_KEY] : [];
  const events = Array.isArray(stored[DIAGNOSTICS_KEY]) ? stored[DIAGNOSTICS_KEY].slice(0, 5) : [];
  return {
    extensionVersion: chrome.runtime.getManifest().version,
    extensionMode, currentPage, serverReachable: Boolean(server), serverError,
    server, captures, syncRetries: syncRetries.map(item => ({ path: item.path, attempts: item.attempts || 0, nextAttemptAt: item.nextAttemptAt || 0 })),
    metadataQueueState: stored[METADATA_QUEUE_STATE_KEY] || metadataQueueState,
    metadataQueueBusy: metadataCaptureStarting,
    metadataQueueBusyForSeconds: metadataCaptureStarting ? Math.floor((Date.now() - metadataCaptureStartedAt) / 1000) : 0,
    captureSettings,
    autoAcquisition,
    channel: { active: stored[CHANNEL_ACTIVE_KEY] || null, queued: channelQueue.length, paused: stored[CHANNEL_PAUSED_KEY] === true },
    events
  };
}

const CHANNEL_TABS = ['home', 'videos', 'shorts', 'streams', 'playlists', 'community'];
let openingChannelCapture = false;

function validChannelKey(value) {
  return /^(?:@[\p{L}\p{N}._-]{3,100}|channel\/UC[A-Za-z0-9_-]{20,32}|(?:user|c)\/[\p{L}\p{N}._-]{1,100})$/u.test(String(value || ''));
}

async function channelCaptureState(captureId, status, phase, message = '') {
  if (!/^[a-f0-9-]{36}$/i.test(String(captureId || ''))) return;
  try {
    await fetch(`http://127.0.0.1:4173/api/channel-captures/${encodeURIComponent(captureId)}/status`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status, phase, message: String(message).slice(0, 500) })
    });
  } catch {}
}

function channelCaptureUrl(job) {
  const channelKey = String(job.channelKey || '');
  const channelPath = channelKey.startsWith('@') ? `@${encodeURIComponent(channelKey.slice(1))}` : channelKey.split('/').map(encodeURIComponent).join('/');
  const url = new URL(`https://www.youtube.com/${channelPath}/${job.tab}`);
  url.searchParams.set('yourtube_channel_id', job.captureId);
  url.searchParams.set('yourtube_channel_tab', job.tab);
  return url.href;
}

function isAssignedChannelCaptureUrl(value, job) {
  try {
    const url = new URL(value || '');
    if (!['www.youtube.com', 'm.youtube.com'].includes(url.hostname)) return false;
    if (url.searchParams.get('yourtube_channel_id') !== String(job.captureId || '') ||
        url.searchParams.get('yourtube_channel_tab') !== String(job.tab || '')) return false;
    const parts = url.pathname.split('/').filter(Boolean).map(part => decodeURIComponent(part));
    const keyParts = String(job.channelKey || '').split('/');
    const channelMatches = keyParts.length === 1
      ? parts[0]?.toLowerCase() === keyParts[0].toLowerCase()
      : parts[0]?.toLowerCase() === keyParts[0].toLowerCase() && parts[1]?.toLowerCase() === keyParts[1].toLowerCase();
    if (!channelMatches) return false;
    const section = parts[keyParts.length];
    if (job.tab === 'home') return !section || section === 'home';
    if (job.tab === 'streams') return section === 'streams' || section === 'live';
    return section === job.tab;
  } catch { return false; }
}

function isAssignedChannelCaptureTab(tab, job) {
  return isAssignedChannelCaptureUrl(tab?.pendingUrl || tab?.url, job);
}

async function pauseStoredChannelBatch(active, queue, phase, message) {
  const jobs = new Map();
  for (const job of [...(Array.isArray(queue) ? queue : []), active].filter(Boolean)) {
    if (job.captureId) jobs.set(job.captureId, job);
  }
  await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: null, [CHANNEL_QUEUE_KEY]: [], [CHANNEL_PAUSED_KEY]: true });
  await Promise.all([...jobs.values()].map(job => channelCaptureState(job.captureId, 'paused', phase, message)));
}

async function startChannelCaptureInTab(job, tabId) {
  const message = {
    type: 'yourtube:start-channel-capture',
    captureId: job.captureId,
    channelKey: job.channelKey,
    tab: job.tab
  };
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const result = await chrome.tabs.sendMessage(tabId, message);
      if (result?.ok) return true;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  await channelCaptureState(job.captureId, 'error', 'content-script-timeout', 'The YouTube page opened, but its capture script did not start. Revisit the channel to retry.');
  return false;
}

async function finishChannelCapture(captureId, senderTabId) {
  if (prioritizingChannelBatch) {
    await new Promise(resolve => setTimeout(resolve, 50));
    return finishChannelCapture(captureId, senderTabId);
  }
  const stored = await chrome.storage.local.get([CHANNEL_QUEUE_KEY, CHANNEL_ACTIVE_KEY]);
  const active = stored[CHANNEL_ACTIVE_KEY];
  const queue = Array.isArray(stored[CHANNEL_QUEUE_KEY]) ? stored[CHANNEL_QUEUE_KEY] : [];
  const ownsActiveTab = active?.captureId === captureId && (senderTabId === undefined || active.tabId === senderTabId);
  if (!ownsActiveTab) return;
  if (senderTabId !== undefined && senderTabId !== null) {
    try {
      const currentTab = await chrome.tabs.get(senderTabId);
      if (!isAssignedChannelCaptureTab(currentTab, active)) {
        await pauseStoredChannelBatch(active, queue, 'tab-navigated-away', 'Channel prefetch paused because its assigned tab navigated elsewhere. Revisit the channel to start a fresh capture.');
        return;
      }
    } catch {
      await pauseStoredChannelBatch(active, queue, 'tab-closed', 'Channel prefetch paused because its assigned tab closed. Revisit the channel to start a fresh capture.');
      return;
    }
  }
  if (ownsActiveTab && queue.length && senderTabId !== undefined && senderTabId !== null && extensionMode === 'online') {
    const next = queue.shift();
    await chrome.storage.local.set({
      [CHANNEL_ACTIVE_KEY]: { ...next, tabId: senderTabId, startedAt: Date.now(), navigating: true },
      [CHANNEL_QUEUE_KEY]: queue
    });
    await channelCaptureState(next.captureId, 'opening', 'opening', 'Loading the next channel section in the same background tab.');
    try {
      if (prioritizingChannelBatch) return;
      const latest = await chrome.storage.local.get(CHANNEL_ACTIVE_KEY);
      if (latest[CHANNEL_ACTIVE_KEY]?.captureId !== next.captureId) return;
      const currentTab = await chrome.tabs.get(senderTabId);
      if (!isAssignedChannelCaptureTab(currentTab, active)) {
        await pauseStoredChannelBatch(latest[CHANNEL_ACTIVE_KEY], queue, 'tab-navigated-away', 'Channel prefetch paused because its assigned tab navigated elsewhere. Revisit the channel to start a fresh capture.');
        return;
      }
      await chrome.tabs.update(senderTabId, { url: channelCaptureUrl(next) });
      const afterNavigation = await chrome.storage.local.get(CHANNEL_ACTIVE_KEY);
      if (afterNavigation[CHANNEL_ACTIVE_KEY]?.captureId !== next.captureId) return;
      await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: { ...afterNavigation[CHANNEL_ACTIVE_KEY], navigating: false } });
      if (!await startChannelCaptureInTab(next, senderTabId)) await finishChannelCapture(next.captureId, senderTabId);
      return;
    } catch (error) {
      await channelCaptureState(next.captureId, 'queued', 'tab-navigation-retry', String(error?.message || 'The next channel section could not be opened.'));
      const latest = await chrome.storage.local.get(CHANNEL_QUEUE_KEY);
      const remaining = Array.isArray(latest[CHANNEL_QUEUE_KEY]) ? latest[CHANNEL_QUEUE_KEY] : [];
      if (!remaining.some(item => item.captureId === next.captureId)) remaining.unshift(next);
      await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: null, [CHANNEL_QUEUE_KEY]: remaining });
      if (extensionMode === 'online') await launchNextChannelCapture();
      return;
    }
  }
  if (ownsActiveTab) await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: null, [CHANNEL_QUEUE_KEY]: queue });
  if (senderTabId !== undefined && senderTabId !== null) {
    try {
      const currentTab = await chrome.tabs.get(senderTabId);
      if (isAssignedChannelCaptureTab(currentTab, active)) await removeTabUnlessLocalhost(senderTabId);
    } catch {}
  }
  if (extensionMode === 'online') await launchNextChannelCapture();
}

async function pauseChannelCapture(captureId, senderTabId, message, phase = 'offline') {
  const stored = await chrome.storage.local.get([CHANNEL_QUEUE_KEY, CHANNEL_ACTIVE_KEY]);
  const active = stored[CHANNEL_ACTIVE_KEY];
  const queue = Array.isArray(stored[CHANNEL_QUEUE_KEY]) ? stored[CHANNEL_QUEUE_KEY] : [];
  if (active?.captureId !== captureId || (senderTabId !== undefined && active.tabId !== senderTabId)) return;
  let assignedTab = false;
  if (senderTabId !== undefined && senderTabId !== null) {
    try { assignedTab = isAssignedChannelCaptureTab(await chrome.tabs.get(senderTabId), active); } catch {}
  }
  if (active?.captureId === captureId && (senderTabId === undefined || active.tabId === senderTabId)) {
    if (!queue.some(item => item.captureId === active.captureId)) queue.unshift(active);
    await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: null, [CHANNEL_QUEUE_KEY]: queue });
  }
  await channelCaptureState(captureId, 'paused', phase, message);
  if (assignedTab) {
    try { await removeTabUnlessLocalhost(senderTabId); } catch {}
  }
}

async function pauseActiveChannelCaptureForOffline(mode = 'offline') {
  const stored = await chrome.storage.local.get([CHANNEL_QUEUE_KEY, CHANNEL_ACTIVE_KEY]);
  const active = stored[CHANNEL_ACTIVE_KEY];
  if (!active?.captureId) return;
  const queue = Array.isArray(stored[CHANNEL_QUEUE_KEY]) ? stored[CHANNEL_QUEUE_KEY] : [];
  if (!queue.some(item => item.captureId === active.captureId)) {
    queue.unshift({ captureId: active.captureId, channelKey: active.channelKey, tab: active.tab, queuedAt: active.queuedAt || Date.now() });
  }
  await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: null, [CHANNEL_QUEUE_KEY]: queue });
  const preparing = mode === 'preparing';
  await channelCaptureState(active.captureId, 'paused', preparing ? 'mode-preparing' : 'offline', preparing
    ? 'Channel capture paused while YourTube is switching to Offline. It will resume when Online mode is available.'
    : 'Paused while YourTube is offline. It will resume when Online mode returns.');
  if (active.tabId !== undefined && active.tabId !== null) {
    try {
      const tab = await chrome.tabs.get(active.tabId);
      if (isAssignedChannelCaptureTab(tab, active)) await removeTabUnlessLocalhost(active.tabId);
    } catch {}
  }
}

async function launchNextChannelCapture() {
  if (openingChannelCapture || prioritizingChannelBatch || extensionMode !== 'online') return;
  openingChannelCapture = true;
  try {
    if (await isFcacActive() !== false) return;
    for (;;) {
      const stored = await chrome.storage.local.get([CHANNEL_QUEUE_KEY, CHANNEL_ACTIVE_KEY, CHANNEL_PAUSED_KEY, METADATA_CAPTURE_KEY]);
      const captureSettings = await readMetadataCaptureSettings();
      if (metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]).length >= captureSettings.maxTabs) return;
      if (stored[CHANNEL_PAUSED_KEY]) return;
      const queue = Array.isArray(stored[CHANNEL_QUEUE_KEY]) ? stored[CHANNEL_QUEUE_KEY] : [];
      let active = stored[CHANNEL_ACTIVE_KEY];
      if (active?.navigating) return;
      if (active?.tabId !== undefined && active?.tabId !== null) {
        try {
          const currentTab = await chrome.tabs.get(active.tabId);
          if (isAssignedChannelCaptureTab(currentTab, active)) return;
          await pauseStoredChannelBatch(active, queue, 'tab-navigated-away', 'Channel prefetch paused because its assigned tab navigated elsewhere. Revisit the channel to start a fresh capture.');
          return;
        }
        catch {
          await pauseStoredChannelBatch(active, queue, 'tab-closed', 'Channel prefetch paused because its assigned tab closed. Revisit the channel to start a fresh capture.');
          return;
        }
      }
      if (active?.captureId) {
        if (Date.now() - (active.startedAt || 0) < 30000) return;
        if (queue.length) {
          await channelCaptureState(active.captureId, 'paused', 'superseded', 'Capture paused while newer channel sections take priority.');
        } else {
          await channelCaptureState(active.captureId, 'queued', 'recovering', 'Recovering the queued channel section after the extension restarted.');
          if (!queue.some(item => item.captureId === active.captureId)) queue.unshift({ captureId: active.captureId, channelKey: active.channelKey, tab: active.tab, queuedAt: active.queuedAt || Date.now() });
        }
        await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: null, [CHANNEL_QUEUE_KEY]: queue });
      }
      const job = queue.shift();
      await chrome.storage.local.set({ [CHANNEL_QUEUE_KEY]: queue });
      if (!job) return;
      await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: { ...job, tabId: null, startedAt: Date.now() } });
      try {
        const created = await createYourTubeTab({ url: channelCaptureUrl(job), active: false });
        let latest = await chrome.storage.local.get(CHANNEL_ACTIVE_KEY);
        if (latest[CHANNEL_ACTIVE_KEY]?.captureId !== job.captureId) {
          try { await removeTabUnlessLocalhost(created.id); } catch {}
          continue;
        }
        await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: { ...job, tabId: created.id, startedAt: Date.now() } });
        latest = await chrome.storage.local.get(CHANNEL_ACTIVE_KEY);
        if (latest[CHANNEL_ACTIVE_KEY]?.captureId !== job.captureId) {
          try { await removeTabUnlessLocalhost(created.id); } catch {}
          continue;
        }
        await channelCaptureState(job.captureId, 'opening', 'opening', 'Opening this section in a background YouTube tab.');
        if (!await startChannelCaptureInTab(job, created.id)) await finishChannelCapture(job.captureId, created.id);
        return;
      } catch (error) {
        await channelCaptureState(job.captureId, 'error', 'tab-open-failed', String(error?.message || error));
        await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: null });
      }
    }
  } finally {
    openingChannelCapture = false;
    chrome.storage.local.get([CHANNEL_QUEUE_KEY, CHANNEL_ACTIVE_KEY, CHANNEL_PAUSED_KEY]).then(stored => {
      if (!stored[CHANNEL_PAUSED_KEY] && !stored[CHANNEL_ACTIVE_KEY]?.captureId && Array.isArray(stored[CHANNEL_QUEUE_KEY]) && stored[CHANNEL_QUEUE_KEY].length) {
        launchNextChannelCapture();
      }
    }).catch(() => {});
  }
}

async function queueChannelCaptures(channelKey, captures) {
  return serializeChannelBatchMutation(async () => {
    prioritizingChannelBatch = true;
    try {
      const requested = [];
      const requestedIds = new Set();
      for (const capture of captures) {
        if (!capture || !CHANNEL_TABS.includes(capture.tab) || !/^[a-f0-9-]{36}$/i.test(String(capture.captureId || ''))) continue;
        if (requestedIds.has(capture.captureId)) continue;
        requestedIds.add(capture.captureId);
        requested.push({ captureId: capture.captureId, channelKey, tab: capture.tab, queuedAt: Date.now() });
      }
      if (!requested.length) return { added: 0, waiting: 0 };

      const stored = await chrome.storage.local.get([CHANNEL_QUEUE_KEY, CHANNEL_ACTIVE_KEY]);
      const oldQueue = Array.isArray(stored[CHANNEL_QUEUE_KEY]) ? stored[CHANNEL_QUEUE_KEY] : [];
      const oldActive = stored[CHANNEL_ACTIVE_KEY];
      const requestedById = new Map(requested.map(job => [job.captureId, job]));
      let oldTabIsOwned = false;
      if (oldActive?.tabId !== undefined && oldActive?.tabId !== null) {
        try {
          const oldTab = await chrome.tabs.get(oldActive.tabId);
          oldTabIsOwned = isAssignedChannelCaptureTab(oldTab, oldActive);
        } catch {}
      }

      const activeWasRequested = oldActive?.captureId && requestedById.has(oldActive.captureId) &&
        requestedById.get(oldActive.captureId).tab === oldActive.tab &&
        requestedById.get(oldActive.captureId).channelKey === oldActive.channelKey;
      const preserveActive = activeWasRequested && (oldActive.tabId == null || oldTabIsOwned);
      let nextActive = preserveActive ? { ...oldActive } : null;
      let nextQueue = requested.filter(job => !preserveActive || job.captureId !== oldActive.captureId);
      let reuseTabFor;

      if (!preserveActive && oldTabIsOwned && nextQueue.length) {
        reuseTabFor = nextQueue.shift();
        nextActive = { ...reuseTabFor, tabId: oldActive.tabId, startedAt: Date.now(), navigating: true };
      }

      const superseded = new Map();
      for (const job of [...oldQueue, oldActive].filter(Boolean)) {
        if (preserveActive && job.captureId === oldActive.captureId) continue;
        if (!requestedIds.has(job.captureId)) superseded.set(job.captureId, job);
      }

      await chrome.storage.local.set({
        [CHANNEL_ACTIVE_KEY]: nextActive,
        [CHANNEL_QUEUE_KEY]: nextQueue,
        [CHANNEL_PAUSED_KEY]: false
      });

      for (const job of superseded.values()) {
        void channelCaptureState(job.captureId, 'paused', 'superseded', 'Paused because a newer channel was opened. Revisit that channel to resume its capture.');
      }
      for (const job of nextQueue) {
        void channelCaptureState(job.captureId, 'queued', 'prefetch', 'Waiting for the current channel section to finish.');
      }

      if (reuseTabFor) {
        void (async () => {
          const tabId = nextActive.tabId;
          try {
            await channelCaptureState(reuseTabFor.captureId, 'opening', 'opening', 'Opening the newly requested channel in the background capture tab.');
            const latest = await chrome.storage.local.get(CHANNEL_ACTIVE_KEY);
            if (latest[CHANNEL_ACTIVE_KEY]?.captureId !== reuseTabFor.captureId) return;
            const currentTab = await chrome.tabs.get(tabId);
            if (!isAssignedChannelCaptureTab(currentTab, oldActive)) {
              await pauseStoredChannelBatch(latest[CHANNEL_ACTIVE_KEY], nextQueue, 'tab-navigated-away', 'Channel prefetch paused because its assigned tab navigated elsewhere. Revisit the channel to start a fresh capture.');
              return;
            }
            await chrome.tabs.update(tabId, { url: channelCaptureUrl(reuseTabFor) });
            const afterNavigation = await chrome.storage.local.get(CHANNEL_ACTIVE_KEY);
            if (afterNavigation[CHANNEL_ACTIVE_KEY]?.captureId !== reuseTabFor.captureId) return;
            await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: { ...afterNavigation[CHANNEL_ACTIVE_KEY], navigating: false } });
            if (!await startChannelCaptureInTab(reuseTabFor, tabId)) await finishChannelCapture(reuseTabFor.captureId, tabId);
          } catch (error) {
            await channelCaptureState(reuseTabFor.captureId, 'queued', 'tab-navigation-retry', String(error?.message || 'Could not open the requested channel section.'));
            const latest = await chrome.storage.local.get([CHANNEL_ACTIVE_KEY, CHANNEL_QUEUE_KEY]);
            if (latest[CHANNEL_ACTIVE_KEY]?.captureId === reuseTabFor.captureId) {
              const remaining = Array.isArray(latest[CHANNEL_QUEUE_KEY]) ? latest[CHANNEL_QUEUE_KEY] : [];
              if (!remaining.some(item => item.captureId === reuseTabFor.captureId)) remaining.unshift(reuseTabFor);
              await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: null, [CHANNEL_QUEUE_KEY]: remaining });
              if (extensionMode === 'online') void launchNextChannelCapture();
            }
          }
        })();
      } else if (!preserveActive) {
        void launchNextChannelCapture();
      }

      return { added: requested.length, waiting: nextQueue.length + (nextActive?.captureId ? 1 : 0) };
    } finally {
      prioritizingChannelBatch = false;
      if (extensionMode === 'online') void launchNextChannelCapture();
    }
  });
}

chrome.alarms.create(CHANNEL_ALARM, { periodInMinutes: 1 });
async function ensureTransientTabGcAlarm() {
  try {
    if (await chrome.alarms.get(TRANSIENT_TAB_GC_ALARM)) return;
    chrome.alarms.create(TRANSIENT_TAB_GC_ALARM, { periodInMinutes: TRANSIENT_TAB_GC_INTERVAL_MINUTES });
  } catch (error) {
    console.warn('[YourTube extension][tab-gc] Could not schedule periodic cleanup:', error?.message || error);
  }
}
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === CHANNEL_ALARM) return launchNextChannelCapture();
  if (alarm.name === TRANSIENT_TAB_GC_ALARM) return garbageCollectExtensionTabs();
});
chrome.tabs.onRemoved.addListener(tabId => {
  if (transientTabGcClosingTabs.has(tabId)) {
    transientTabGcClosingTabs.delete(tabId);
    return;
  }
  return (async () => {
    const stored = await chrome.storage.local.get([CHANNEL_QUEUE_KEY, CHANNEL_ACTIVE_KEY, METADATA_CAPTURE_KEY, PLAYLIST_CAPTURE_KEY, SEARCH_CAPTURE_KEY, HOMEPAGE_CATEGORY_CAPTURE_KEY, AUTO_ACQUISITION_TABS_KEY, AUTO_ACQUISITION_ACTIVE_TAB_KEY]);
    const ownedAutoTabs = automaticAcquisitionOwnedTabs(stored[AUTO_ACQUISITION_TABS_KEY]);
    if (ownedAutoTabs.some(item => Number(item.tabId) === tabId)) {
      await chrome.storage.local.set({ [AUTO_ACQUISITION_TABS_KEY]: ownedAutoTabs.filter(item => Number(item.tabId) !== tabId) });
    }
    if (Number(stored[AUTO_ACQUISITION_ACTIVE_TAB_KEY]?.tabId) === tabId) {
      await chrome.storage.local.remove(AUTO_ACQUISITION_ACTIVE_TAB_KEY);
    }
    const homepageCategoryCapture = stored[HOMEPAGE_CATEGORY_CAPTURE_KEY];
    if (homepageCategoryCapture?.tabId === tabId) {
      await chrome.storage.local.set({
        [HOMEPAGE_CATEGORY_CAPTURE_KEY]: null,
        [HOMEPAGE_CATEGORY_CAPTURE_COOLDOWN_KEY]: Date.now() + 60_000
      });
    }
    const playlistCaptures = Array.isArray(stored[PLAYLIST_CAPTURE_KEY]) ? stored[PLAYLIST_CAPTURE_KEY] : [];
    const playlistCapture = playlistCaptures.find(capture => capture.tabId === tabId);
    if (playlistCapture) {
      if (Number.isInteger(playlistCapture.appTabId) && playlistCapture.appTabId >= 0) {
        await chrome.tabs.sendMessage(playlistCapture.appTabId, {
          type: 'yourtube:playlist-capture-finished', playlistId: playlistCapture.playlistId,
          requestId: playlistCapture.requestId, complete: false, itemCount: 0,
          error: 'The background YouTube playlist tab closed before acquisition finished.'
        }).catch(() => {});
      }
      await chrome.storage.local.set({ [PLAYLIST_CAPTURE_KEY]: playlistCaptures.filter(capture => capture.tabId !== tabId) });
    }
    const searchCaptures = searchCaptureEntries(stored[SEARCH_CAPTURE_KEY]);
    if (searchCaptures.some(capture => Number(capture.tabId) === tabId)) {
      await chrome.storage.local.set({ [SEARCH_CAPTURE_KEY]: searchCaptures.filter(capture => Number(capture.tabId) !== tabId) });
    }
    const metadataCapture = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]).find(item => item.tabId === tabId);
    if (metadataCapture) {
      await removeMetadataCapture(metadataCapture.videoId, tabId, metadataCapture.captureId || '');
      await reportMetadataCaptureFailure(metadataCapture, 'The extension capture tab closed before metadata arrived.');
      if (extensionMode === 'online') setTimeout(() => pollMetadataCaptureQueue(), 1500);
    }
    const active = stored[CHANNEL_ACTIVE_KEY];
    if (!active?.captureId || active.tabId !== tabId) return;
    const queue = Array.isArray(stored[CHANNEL_QUEUE_KEY]) ? stored[CHANNEL_QUEUE_KEY] : [];
    if (!queue.some(item => item.captureId === active.captureId)) {
      queue.unshift({ captureId: active.captureId, channelKey: active.channelKey, tab: active.tab, queuedAt: active.queuedAt || Date.now() });
    }
    await chrome.storage.local.set({ [CHANNEL_ACTIVE_KEY]: null, [CHANNEL_QUEUE_KEY]: queue, [CHANNEL_PAUSED_KEY]: true });
    await channelCaptureState(active.captureId, 'paused', 'tab-closed', 'Prefetch paused because its background tab was closed. Revisit the channel to resume.');
  })();
});

let drainingQueue = false;
async function drainRetryQueue() {
  if (drainingQueue) return;
  if (extensionMode !== 'online') { await chrome.alarms.clear(RETRY_ALARM); return; }
  drainingQueue = true;
  try {
    await serializeQueueMutation(async () => {
      const now = Date.now();
      const queue = await readQueue();
      const remaining = [];
      for (const item of queue) {
        if ((item.nextAttemptAt || 0) > now) {
          remaining.push(item);
          continue;
        }
        try {
          if (item.path === '/api/channel-sync' && item.body?.captureId) {
            const attempt = (item.attempts || 0) + 1;
            await channelCaptureState(item.body.captureId, 'queued', 'retrying', `Retrying channel data delivery (attempt ${attempt}).`);
          }
          // Keep the assignment on retries. An expired capture must not be
          // replayed as an unassigned snapshot over a newer conversation.
          await postSync(item);
        } catch (error) {
          if ([400, 404, 409, 413].includes(error.status) &&
              (['/api/external-media/replies', '/api/extension/metadata-capture-result'].includes(item.path)
                || (item.path === '/api/extension/video-metadata' && item.body?.failed === true))) {
            await recordExtensionEvent('sync-discarded', `Queued metadata was no longer applicable: ${error.message}`);
            continue;
          }
          if (error.mode === 'offline' || error.mode === 'preparing') {
            if (item.path === '/api/channel-sync' && item.body?.captureId) {
              const preparing = error.mode === 'preparing';
              await channelCaptureState(item.body.captureId, 'paused', preparing ? 'mode-preparing' : 'offline', preparing
                ? 'Channel data delivery is paused while YourTube is switching to Offline.'
                : 'Channel data retry paused while YourTube is offline.');
            }
            remaining.push(item, ...queue.slice(queue.indexOf(item) + 1));
            break;
          }
          const attempts = (item.attempts || 0) + 1;
          const delay = RETRY_DELAYS_MINUTES[Math.min(attempts - 1, RETRY_DELAYS_MINUTES.length - 1)];
          if (item.path === '/api/channel-sync' && item.body?.captureId) {
            await channelCaptureState(item.body.captureId, 'queued', 'retrying', `Retry ${attempts} failed. Next automatic attempt in ${delay} minute${delay === 1 ? '' : 's'}.`);
          }
          remaining.push({ ...item, attempts, lastError: String(error.message || error).slice(0, 300), nextAttemptAt: Date.now() + delay * 60_000 });
        }
      }
      await writeQueue(remaining);
      await scheduleQueueRetry(remaining);
    });
  } finally {
    drainingQueue = false;
  }
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === RETRY_ALARM) drainRetryQueue();
});

async function reloadYourTubeTabsAfterExtensionUpdate() {
  try {
    const tabs = await chrome.tabs.query({ url: ['http://localhost:4173/*', 'http://127.0.0.1:4173/*'] });
    await Promise.all(tabs.filter(tab => Number.isInteger(tab.id) && !tab.audible).map(async tab => {
      try { await chrome.tabs.reload(tab.id); } catch {}
    }));
  } catch {}
}

chrome.runtime.onInstalled.addListener(details => {
  void ensureTransientTabGcAlarm();
  void garbageCollectExtensionTabs();
  drainRetryQueue();
  chrome.storage.local.get(AUTO_ACQUISITION_ENABLED_KEY).then(async stored => {
    if (stored[AUTO_ACQUISITION_ENABLED_KEY] !== true) return;
    void runAutomaticAcquisition(details.reason === 'update' ? 'extension-update' : 'extension-installed');
  }).catch(() => {});
  if (details.reason === 'update') {
    // Start this immediately: stale page bridges can error as soon as Chrome
    // invalidates the previous extension context.
    const appTabsReload = reloadYourTubeTabsAfterExtensionUpdate();
    (async () => {
      const stored = await chrome.storage.local.get([CHANNEL_ACTIVE_KEY, CHANNEL_QUEUE_KEY]);
      const active = stored[CHANNEL_ACTIVE_KEY];
      const queue = Array.isArray(stored[CHANNEL_QUEUE_KEY]) ? stored[CHANNEL_QUEUE_KEY] : [];
      if (active?.tabId !== undefined && active?.tabId !== null) {
        try {
          const tab = await chrome.tabs.get(active.tabId);
          if (isAssignedChannelCaptureTab(tab, active)) {
            await chrome.storage.local.set({ [CHANNEL_QUEUE_KEY]: [], [CHANNEL_PAUSED_KEY]: true });
            for (const job of queue) {
              void channelCaptureState(job.captureId, 'paused', 'extension-updated', 'Queued channel sections were paused during the extension update. Revisit the channel to restart them.');
            }
            await appTabsReload;
            return;
          }
        } catch {}
      }
      await pauseStoredChannelBatch(active, queue, 'extension-updated', 'Channel prefetch paused during the extension update. Revisit the channel to start a fresh capture.');
      // Existing app tabs retain a content-script world that Chrome has just
      // invalidated. Reload them once so the new bridge is injected cleanly.
      await appTabsReload;
    })();
  }
});
chrome.runtime.onStartup.addListener(() => {
  void ensureTransientTabGcAlarm();
  void garbageCollectExtensionTabs();
  drainRetryQueue();
  launchNextChannelCapture();
  chrome.storage.local.get(AUTO_ACQUISITION_ENABLED_KEY).then(async stored => {
    if (stored[AUTO_ACQUISITION_ENABLED_KEY] !== true) return;
    void runAutomaticAcquisition('browser-startup');
  }).catch(() => {});
});
chrome.alarms.create(MODE_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === MODE_ALARM) refreshMode(); });
chrome.alarms.create(METADATA_CAPTURE_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === METADATA_CAPTURE_ALARM) {
    void pollMetadataCaptureQueue();
    void launchNextChannelCapture();
  }
});
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === AUTO_ACQUISITION_ALARM) void runAutomaticAcquisition('scheduler-timer'); });
chrome.storage.local.get(AUTO_ACQUISITION_ENABLED_KEY).then(async stored => {
  if (stored[AUTO_ACQUISITION_ENABLED_KEY] !== true) return;
  void runAutomaticAcquisition('worker-start');
}).catch(() => {});
refreshMode().then(() => pollMetadataCaptureQueue());
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && changeInfo.status !== 'complete') return;
  chrome.storage.local.get(METADATA_CAPTURE_KEY).then(async stored => {
    const active = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]).find(item => item.tabId === tabId);
    if (!active?.videoId) return;
    const currentUrl = tab.url || tab.pendingUrl || '';
    if (isMetadataCaptureWatchUrl(currentUrl, active)) {
      if (active.challenge || active.redirected) {
        delete active.challenge;
        delete active.challengeMessage;
        delete active.redirected;
        delete active.redirectedUrl;
        await updateMetadataCapture(active, item => {
          delete item.challenge; delete item.challengeMessage; delete item.redirected; delete item.redirectedUrl;
        });
      }
      if (changeInfo.status === 'complete' && !active.contentScriptNotified && await startMetadataCaptureInTab(tabId, active)) {
        active.contentScriptNotified = true;
        await updateMetadataCapture(active, item => { item.contentScriptNotified = true; });
      }
      return;
    }
    if (isMetadataVerificationUrl(currentUrl) && !active.challenge) {
      active.challenge = true;
      active.challengeMessage = 'Waiting for provider verification; this tab is being left open.';
      await updateMetadataCapture(active, item => { item.challenge = true; item.challengeMessage = active.challengeMessage; });
      await recordExtensionEvent('capture-challenge', active.challengeMessage, active.videoId);
      return;
    }
    if (changeInfo.url && currentUrl && !active.redirected) {
      active.redirected = true;
      active.redirectedUrl = currentUrl.slice(0, 300);
      await updateMetadataCapture(active, item => { item.redirected = true; item.redirectedUrl = active.redirectedUrl; });
      await recordExtensionEvent('capture-redirect', `${active.provider || 'youtube'} changed the capture page URL; keeping the tab open while it settles.`, active.videoId);
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'yourtube:start-filelist-signin') {
    startFilelistSignin(sender).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not open FileList sign-in.' }));
    return true;
  }
  if (message?.type === 'yourtube:finish-filelist-signin') {
    finishFilelistSignin(sender).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not continue FileList sign-in.' }));
    return true;
  }
  if (message?.type === 'yourtube:get-auto-acquisition-state') {
    if (!automaticAcquisitionControlAllowed(sender)) {
      sendResponse({ ok: false, error: 'Automatic acquisition settings are available from YourTube or the extension panel.' });
      return;
    }
    readAutomaticAcquisitionState().then(state => sendResponse({ ok: true, state }))
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not read automatic acquisition settings.' }));
    return true;
  }
  if (message?.type === 'yourtube:set-auto-acquisition') {
    if (!automaticAcquisitionControlAllowed(sender)) {
      sendResponse({ ok: false, error: 'Automatic acquisition can only be controlled from YourTube or the extension panel.' });
      return;
    }
    (async () => {
      const current = await readAutomaticAcquisitionState();
      const enabled = typeof message.enabled === 'boolean' ? message.enabled : !current.enabled;
      return setAutomaticAcquisitionEnabled(enabled);
    })().then(state => sendResponse({ ok: true, state }))
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not update automatic acquisition.' }));
    return true;
  }
  if (message?.type === 'yourtube:run-acquisition-job') {
    if (!automaticAcquisitionControlAllowed(sender)) {
      sendResponse({ ok: false, error: 'Manual acquisition can only be started from YourTube or the extension panel.' });
      return;
    }
    const jobId = String(message.jobId || '');
    if (!YourTubeAcquisitionScheduler.JOBS.some(job => job.id === jobId)) {
      sendResponse({ ok: false, error: 'Choose a known acquisition source to run.' });
      return;
    }
    if (autoAcquisitionRunning) {
      sendResponse({ ok: false, error: 'Another acquisition run is already in progress. Try again when it finishes.' });
      return;
    }
    (async () => {
      await refreshMode();
      if (extensionMode !== 'online') throw new Error('Switch YourTube to Online before starting a source acquisition.');
      if (autoAcquisitionRunning) throw new Error('Another acquisition run started. Try again when it finishes.');
      const task = runAutomaticAcquisition('manual', [jobId]);
      sendResponse({ ok: true, accepted: true, jobId });
      void task.catch(error => console.error(`[YourTube acquisition] Manual ${jobId} run failed:`, error?.message || error));
    })().catch(error => sendResponse({ ok: false, error: error?.message || 'Could not start this acquisition.' }));
    return true;
  }
  if (message?.type === 'yourtube:get-share-link') {
    if (!sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) {
      sendResponse({ ok: false, error: 'Share links can only be requested from the YourTube extension panel.' });
      return;
    }
    (async () => {
      const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      let activeUrl;
      try { activeUrl = new URL(activeTab?.url || ''); } catch {}
      const localHosts = new Set(['localhost', '127.0.0.1', '0.0.0.0']);
      const parseMediaPath = url => {
        if (!url) return null;
        if (localHosts.has(url.hostname) && url.port === '4173') {
          const pathMatch = /^\/(watch|shorts)\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(url.pathname);
          if (pathMatch) return { kind: pathMatch[1], videoId: pathMatch[2] };
        } else if (url.hostname === 'www.youtube.com' || url.hostname === 'm.youtube.com') {
          const shortMatch = /^\/shorts\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(url.pathname);
          const watchId = url.pathname === '/watch' ? url.searchParams.get('v') : '';
          const videoId = shortMatch?.[1] || watchId;
          if (/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) return { kind: shortMatch ? 'shorts' : 'watch', videoId };
        }
        return null;
      };
      const media = parseMediaPath(activeUrl);
      if (!media) throw new Error('Open a video or Short in YourTube or YouTube, then copy its link here.');

      if (activeUrl && localHosts.has(activeUrl.hostname) && activeUrl.port === '4173') {
        const url = media.kind === 'shorts'
          ? `https://www.youtube.com/shorts/${encodeURIComponent(media.videoId)}`
          : `https://www.youtube.com/watch?v=${encodeURIComponent(media.videoId)}`;
        return { ok: true, url, destination: 'YouTube' };
      }

      let baseUrl = '';
      const appTabs = await chrome.tabs.query({ url: ['http://localhost:4173/*', 'http://127.0.0.1:4173/*'] });
      for (const tab of appTabs) {
        try {
          const appUrl = new URL(tab.url || '');
          if (localHosts.has(appUrl.hostname) && appUrl.port === '4173') { baseUrl = appUrl.origin; break; }
        } catch {}
      }
      if (!baseUrl) baseUrl = 'http://127.0.0.1:4173';
      return { ok: true, url: `${baseUrl}/${media.kind}/${encodeURIComponent(media.videoId)}`, destination: 'YourTube' };
    })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error?.message || 'Could not create the YourTube share link.' }));
    return true;
  }
  if (message?.type === 'yourtube:get-local-availability') {
    if (!isYouTubePageSender(sender)) { sendResponse({ ok: false, error: 'Local availability can only be read from YouTube.' }); return; }
    fetchLocalAvailability().then(ids => sendResponse({ ok: true, ids }))
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not read local media availability.' }));
    return true;
  }
  if (message?.type === 'yourtube:queue-thumbnail-download') {
    queueVideoFromYouTube(message, sender)
      .then(download => sendResponse({ ok: true, download }))
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not queue this local download.' }));
    return true;
  }
  if (message?.type === 'yourtube:get-thumbnail-download-progress') {
    const id = String(message.videoId || '');
    if (!isYouTubePageSender(sender) || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
      sendResponse({ ok: false, error: 'Invalid local download status request.' });
      return;
    }
    readDownloadProgress(id).then(download => sendResponse({ ok: true, download }))
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not read download progress.' }));
    return true;
  }
  if (message?.type === 'yourtube:open-local-thumbnail-video') {
    const id = String(message.videoId || '');
    if (!isYouTubePageSender(sender) || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
      sendResponse({ ok: false, error: 'Invalid local playback request.' });
      return;
    }
    (async () => {
      const download = await readDownloadProgress(id);
      if (download.status !== 'ready') throw new Error('The local copy is not ready to play yet.');
      const tab = await createYourTubeTab({ url: `http://127.0.0.1:4173/watch/${encodeURIComponent(id)}`, active: true }, 'viewing');
      sendResponse({ ok: true, tabId: tab.id });
    })().catch(error => sendResponse({ ok: false, error: error?.message || 'Could not open the local video.' }));
    return true;
  }
  if (message?.type === 'yourtube:queue-external-media') {
    queueExternalMedia(message, sender).then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not queue this X download.' }));
    return true;
  }
  if (message?.type === 'yourtube:metadata-capture-failed' && message.provider === 'x') {
    const captureId = String(message.captureId || '');
    if (!isXPageSender(sender) || !/^[a-f0-9-]{36}$/i.test(captureId) || sender.tab?.id === undefined) {
      sendResponse({ ok: false, error: 'Invalid X metadata capture failure report.' });
      return;
    }
    (async () => {
      const stored = await chrome.storage.local.get(METADATA_CAPTURE_KEY);
      const capture = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]).find(item => item.captureId === captureId && item.provider === 'x' && item.tabId === sender.tab.id);
      if (!capture) throw new Error('This X metadata capture is no longer active.');
      const detail = String(message.message || 'X did not render its replies.').replace(/[\r\n]+/g, ' ').slice(0, 400);
      await reportMetadataCaptureFailure(capture, detail, message.metrics || null);
      await recordExtensionEvent('capture-retry', detail, capture.videoId);
      await removeMetadataCapture(capture.videoId, sender.tab.id, captureId);
      try { await removeTabUnlessLocalhost(sender.tab.id); } catch {}
      if (extensionMode === 'online') setTimeout(() => pollMetadataCaptureQueue(), 1500);
      sendResponse({ ok: true });
    })().catch(error => sendResponse({ ok: false, error: error?.message || 'X metadata capture could not be rescheduled.' }));
    return true;
  }
  if (message?.type === 'yourtube:read-x-reply-branch') {
    readXReplyBranch(message, sender).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not read the X reply branch.' }));
    return true;
  }
  if (message?.type === 'yourtube:capture-x-replies') {
    captureXReplies(message, sender).then(result => sendResponse({ ok: true, ...result }))
      .catch(error => {
        (async () => {
          const captureId = String(message?.captureId || '');
          if (captureId && sender.tab?.id !== undefined) {
            const stored = await chrome.storage.local.get(METADATA_CAPTURE_KEY);
            const capture = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]).find(item => item.captureId === captureId && item.tabId === sender.tab.id);
            if (capture) {
              await reportMetadataCaptureFailure(capture, error?.message || 'Could not save X replies.');
              await removeMetadataCapture(capture.videoId, sender.tab.id, captureId);
              try { await removeTabUnlessLocalhost(sender.tab.id); } catch {}
              if (extensionMode === 'online') setTimeout(() => pollMetadataCaptureQueue(), 1500);
            }
          }
          sendResponse({ ok: false, error: error?.message || 'Could not save X replies.' });
        })().catch(() => sendResponse({ ok: false, error: error?.message || 'Could not save X replies.' }));
      });
    return true;
  }
  if (message?.type === 'yourtube:get-external-download-progress') {
    const id = String(message.videoId || '');
    if (!isXPageSender(sender) || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
      sendResponse({ ok: false, error: 'Invalid X media download status request.' });
      return;
    }
    readDownloadProgress(id).then(download => sendResponse({ ok: true, download }))
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not read X download progress.' }));
    return true;
  }
  if (message?.type === 'yourtube:open-external-local-media') {
    const id = String(message.videoId || '');
    if (!isXPageSender(sender) || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
      sendResponse({ ok: false, error: 'Invalid X local playback request.' });
      return;
    }
    (async () => {
      const download = await readDownloadProgress(id);
      if (download.status !== 'ready') throw new Error('The local X copy is not ready to play yet.');
      const tab = await createYourTubeTab({ url: `http://127.0.0.1:4173/shorts/${encodeURIComponent(id)}`, active: true }, 'viewing');
      sendResponse({ ok: true, tabId: tab.id });
    })().catch(error => sendResponse({ ok: false, error: error?.message || 'Could not open the local X media.' }));
    return true;
  }
  if (message?.type === 'yourtube:queue-yahoo-media') {
    queueYahooMedia(message, sender).then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not queue this Yahoo video.' }));
    return true;
  }
  if (message?.type === 'yourtube:get-yahoo-download-progress') {
    const id = String(message.videoId || '');
    if (!isYahooPageSender(sender) || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
      sendResponse({ ok: false, error: 'Invalid Yahoo media download status request.' });
      return;
    }
    readDownloadProgress(id).then(download => sendResponse({ ok: true, download }))
      .catch(error => sendResponse({ ok: false, error: error?.message || 'Could not read Yahoo download progress.' }));
    return true;
  }
  if (message?.type === 'yourtube:open-yahoo-local-media') {
    const id = String(message.videoId || '');
    if (!isYahooPageSender(sender) || !/^[A-Za-z0-9_-]{11}$/.test(id)) {
      sendResponse({ ok: false, error: 'Invalid Yahoo local playback request.' });
      return;
    }
    (async () => {
      const download = await readDownloadProgress(id);
      if (download.status !== 'ready') throw new Error('The local Yahoo copy is not ready to play yet.');
      const tab = await createYourTubeTab({ url: `http://127.0.0.1:4173/watch/${encodeURIComponent(id)}`, active: true }, 'viewing');
      sendResponse({ ok: true, tabId: tab.id });
    })().catch(error => sendResponse({ ok: false, error: error?.message || 'Could not open the local Yahoo video.' }));
    return true;
  }
  if (message?.type === 'yourtube:get-diagnostics') {
    extensionDiagnosticsSnapshot().then(sendResponse).catch(error => sendResponse({
      extensionVersion: chrome.runtime.getManifest().version,
      extensionMode, serverReachable: false, serverError: error?.message || 'Diagnostics could not be collected.'
    }));
    return true;
  }
  if (message?.type === 'yourtube:nudge-capture-queue') {
    if (!isYourTubeAppPageSender(sender) && !isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'Only the YourTube app or extension popup can start metadata captures.' });
      return;
    }
    (async () => {
      await refreshMode();
      if (extensionMode !== 'online') return { ok: false, error: 'Set YourTube Online before starting browser captures.' };
      if (metadataCaptureStarting) return { ok: false, error: `The capture worker is already busy checking the queue for ${Math.floor((Date.now() - metadataCaptureStartedAt) / 1000)} seconds.` };
      await pollMetadataCaptureQueue();
      return { ok: true };
    })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error?.message || 'The video-length queue could not be started.' }));
    return true;
  }
  if (message?.type === 'yourtube:set-metadata-capture-settings') {
    if (!sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)) {
      sendResponse({ ok: false, error: 'Capture settings can only be changed from the YourTube extension popup.' });
      return;
    }
    (async () => {
      const current = await readMetadataCaptureSettings();
      const paused = typeof message.paused === 'boolean' ? message.paused : current.paused;
      const requestedLimit = Number(message.maxTabs);
      const maxTabs = Number.isInteger(requestedLimit)
        ? Math.max(1, Math.min(MAX_METADATA_CAPTURE_LIMIT, requestedLimit))
        : current.maxTabs;
      await chrome.storage.local.set({
        [METADATA_CAPTURE_PAUSED_KEY]: paused,
        [METADATA_CAPTURE_LIMIT_KEY]: maxTabs
      });
      const settings = await readMetadataCaptureSettings();
      if (extensionMode === 'online' && !settings.paused) void pollMetadataCaptureQueue();
      return { ok: true, settings };
    })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error?.message || 'Capture settings could not be saved.' }));
    return true;
  }
  if (message?.type === 'yourtube:metadata-page-challenge') {
    const videoId = String(message.videoId || '');
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || sender.tab?.id === undefined) {
      sendResponse({ ok: false });
      return;
    }
    (async () => {
      const stored = await chrome.storage.local.get(METADATA_CAPTURE_KEY);
      const entries = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]);
      const capture = entries.find(item => item.videoId === videoId && item.tabId === sender.tab.id);
      if (!capture) return { ok: false };
      if (!capture.challenge) {
        capture.challenge = true;
        capture.challengeMessage = String(message.message || 'YouTube needs verification before it can show video details.').slice(0, 300);
        await updateMetadataCapture(capture, item => {
          item.challenge = true; item.challengeMessage = capture.challengeMessage;
        });
        await recordExtensionEvent('capture-challenge', capture.challengeMessage, videoId);
      }
      return { ok: true };
    })().then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === 'yourtube:metadata-page-capture') {
    const videoId = String(message.videoId || '');
    let senderPage;
    try { senderPage = new URL(sender.url || ''); } catch {}
    const youtubePage = senderPage && ['www.youtube.com', 'm.youtube.com'].includes(senderPage.hostname) && senderPage.pathname === '/watch';
    if (!youtubePage || !/^[A-Za-z0-9_-]{11}$/.test(videoId) || senderPage.searchParams.get('v') !== videoId || sender.tab?.id === undefined) {
      sendResponse({ ok: false, error: 'Metadata capture did not come from its assigned YouTube watch page.' });
      return;
    }
    (async () => {
      const stored = await chrome.storage.local.get(METADATA_CAPTURE_KEY);
      const active = metadataCaptureEntries(stored[METADATA_CAPTURE_KEY]).find(item => item.videoId === videoId);
      if (!active || (active.tabId !== null && active.tabId !== sender.tab.id)) {
        sendResponse({ ok: false, error: 'This browser metadata capture is no longer active.' });
        return;
      }
      try {
        const response = await fetchLocalWithTimeout('http://127.0.0.1:4173/api/extension/video-metadata', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ videoId, ...(message.capture || {}), failed: message.failed === true, message: message.error || '', extensionVersion: chrome.runtime.getManifest().version })
        }, 60_000);
        const result = await response.json();
        if (result.mode) await saveMode(result.mode);
        if (!response.ok) throw new Error(result.error || `Local server returned ${response.status}`);
        await recordExtensionEvent('capture-completed', result.duration
          ? 'YouTube page metadata arrived and a video length was saved.'
          : 'YouTube page metadata arrived, but it did not include a video length.', videoId);
        sendResponse({ ok: true, ...result });
      } catch (error) {
        await reportMetadataCaptureFailure(videoId, error.message || 'Could not deliver the captured browser metadata.');
        sendResponse({ ok: false, error: error.message || 'Could not deliver the captured browser metadata.' });
      } finally {
        await removeMetadataCapture(videoId, sender.tab.id);
        try { await removeTabUnlessLocalhost(sender.tab.id); } catch {}
        setTimeout(() => pollMetadataCaptureQueue(), 1500);
        setTimeout(() => launchNextChannelCapture(), 1800);
      }
    })();
    return true;
  }
  if (message?.type === 'yourtube:channel-retry-status') {
    const captureId = String(message.captureId || '');
    const attempt = Math.max(1, Math.min(999, Number(message.attempt) || 1));
    const detail = String(message.detail || '').replace(/[\r\n]+/g, ' ').slice(0, 250);
    if (!/^[a-f0-9-]{36}$/i.test(captureId) || !/^https:\/\/(?:www\.)?youtube\.com\//.test(sender.url || '')) {
      sendResponse({ ok: false });
      return;
    }
    (async () => {
      const stored = await chrome.storage.local.get(CHANNEL_ACTIVE_KEY);
      const active = stored[CHANNEL_ACTIVE_KEY];
      if (active?.captureId !== captureId || active?.tabId !== sender.tab?.id) {
        sendResponse({ ok: false });
        return;
      }
      await channelCaptureState(captureId, 'queued', 'retrying', `Retrying channel data delivery (attempt ${attempt}; next attempt in about 2 seconds).${detail ? ` ${detail}` : ''}`);
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (message?.type === 'yourtube:get-mode') {
    refreshMode().then(mode => sendResponse({ mode }));
    return true;
  }
  if (message?.type === 'yourtube:set-mode') {
    if (!['online', 'offline'].includes(message.mode)) { sendResponse({ ok: false, error: 'Invalid mode.' }); return; }
    (async () => {
      try {
        const response = await fetch('http://127.0.0.1:4173/api/mode', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: message.mode })
        });
        const result = await response.json();
        if (!response.ok && response.status !== 202) throw new Error(result.error || 'Could not update mode.');
        await saveMode(result.mode);
        if (result.mode === 'online') drainRetryQueue();
        sendResponse({ ok: true, mode: result.mode, preparation: result.preparation });
      } catch (error) { sendResponse({ ok: false, error: error.message }); }
    })();
    return true;
  }
  if (message?.type === 'yourtube:homepage-category-capture-finished') {
    const captureId = String(message.captureId || '');
    if (!/^[a-f0-9-]{36}$/i.test(captureId) || !isYouTubePageSender(sender) || sender.tab?.id === undefined) {
      sendResponse({ ok: false, error: 'Category capture completion did not come from its assigned YouTube tab.' });
      return;
    }
    (async () => {
      const stored = await chrome.storage.local.get(HOMEPAGE_CATEGORY_CAPTURE_KEY);
      const active = stored[HOMEPAGE_CATEGORY_CAPTURE_KEY];
      if (active?.captureId !== captureId || active?.tabId !== sender.tab.id) {
        sendResponse({ ok: false, error: 'This homepage category capture is no longer active.' });
        return;
      }
      const cooldownMs = message.paused ? 60_000 : message.error ? 2 * 60_000 : 10 * 60_000;
      await chrome.storage.local.set({
        [HOMEPAGE_CATEGORY_CAPTURE_KEY]: null,
        [HOMEPAGE_CATEGORY_CAPTURE_COOLDOWN_KEY]: Date.now() + cooldownMs
      });
      await recordExtensionEvent(message.error ? 'category-capture-error' : 'category-capture-completed',
        message.error || `Captured ${Math.max(0, Number(message.completedCount) || 0)} homepage categories.`);
      await removeTabUnlessLocalhost(sender.tab.id).catch(() => {});
      sendResponse({ ok: true, closed: true });
    })().catch(error => sendResponse({ ok: false, error: error?.message || 'Could not finish homepage category capture.' }));
    return true;
  }
  if (message?.type === 'yourtube:set-mode-state') {
    if (!['online', 'offline', 'preparing'].includes(message.mode)) { sendResponse({ ok: false, error: 'Invalid synchronized mode.' }); return; }
    // App broadcasts mirror the server's already-decided state. Do not POST
    // back as an explicit user choice; automatic Local-mode failover must
    // remain eligible to resume when its cooldown ends.
    saveMode(message.mode).then(() => sendResponse({ ok: true, mode: extensionMode }));
    return true;
  }
  if (message?.type === 'yourtube:open-search') {
    if (extensionMode !== 'online') { sendResponse({ ok: false, error: 'YourTube is offline.' }); return; }
    const senderUrl = sender.url || '';
    if (!/^http:\/\/(?:localhost|127\.0\.0\.1):4173\//.test(senderUrl) || !/^[a-f0-9-]{36}$/i.test(String(message.searchId || ''))) {
      sendResponse({ ok: false, error: 'Search requests must come from the local YourTube app.' });
      return;
    }
    const query = String(message.query || '').trim().slice(0, 200);
    if (!query) { sendResponse({ ok: false, error: 'A search term is required.' }); return; }
    const url = new URL('https://www.youtube.com/results');
    url.searchParams.set('search_query', query);
    url.searchParams.set('yourtube_search_id', message.searchId);
    (async () => {
      await rememberSearchCapture(message.searchId, null, sender.tab?.id);
      const tab = await createYourTubeTab({ url: url.href, active: false });
      await rememberSearchCapture(message.searchId, tab.id, sender.tab?.id);
      sendResponse({ ok: true, tabId: tab.id });
    })().catch(async error => {
      await forgetSearchCapture(message.searchId).catch(() => {});
      sendResponse({ ok: false, error: error?.message || 'Could not open the YouTube search tab.' });
    });
    return true;
  }
  if (message?.type === 'yourtube:homepage-category-sync') {
    const captureId = String(message.captureId || '');
    if (!isYouTubePageSender(sender) || sender.tab?.id === undefined || !/^[a-f0-9-]{36}$/i.test(captureId)) {
      sendResponse({ ok: false, error: 'Category data must come from an assigned YouTube capture tab.' });
      return;
    }
    (async () => {
      const stored = await chrome.storage.local.get(HOMEPAGE_CATEGORY_CAPTURE_KEY);
      const active = stored[HOMEPAGE_CATEGORY_CAPTURE_KEY];
      if (active?.captureId !== captureId || active?.tabId !== sender.tab.id) {
        sendResponse({ ok: false, error: 'This homepage category capture is no longer active.' });
        return;
      }
      const request = syncEndpoint(message);
      const result = await postSync(request);
      sendResponse({ ok: true, ...result });
    })().catch(error => sendResponse({ ok: false, paused: error?.mode === 'offline' || error?.mode === 'preparing', error: error?.message || 'Could not save this homepage category.' }));
    return true;
  }
  if (message?.type === 'yourtube:open-playlist') {
    const senderUrl = sender.url || '';
    const playlistId = String(message.playlistId || '');
    const requestId = String(message.requestId || '');
    if (!/^http:\/\/(?:localhost|127\.0\.0\.1):4173\//.test(senderUrl) ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(playlistId) || !/^[a-f0-9-]{36}$/i.test(requestId) || sender.tab?.id === undefined) {
      sendResponse({ ok: false, error: 'Playlist requests must come from the local YourTube app and include a valid playlist ID.' });
      return;
    }
    (async () => {
      await refreshMode();
      if (extensionMode !== 'online') {
        sendResponse({ ok: false, error: 'Set YourTube Online to acquire this playlist from YouTube.' });
        return;
      }
      const stored = await chrome.storage.local.get(PLAYLIST_CAPTURE_KEY);
      const activeCaptures = [];
      const staleTabIds = [];
      for (const capture of Array.isArray(stored[PLAYLIST_CAPTURE_KEY]) ? stored[PLAYLIST_CAPTURE_KEY] : []) {
        if (Date.now() - (Number(capture.startedAt) || 0) > 5 * 60_000) {
          if (isValidTabId(capture.tabId)) staleTabIds.push(Number(capture.tabId));
          continue;
        }
        if (!isValidTabId(capture.tabId)) {
          activeCaptures.push(capture);
          continue;
        }
        try {
          await chrome.tabs.get(capture.tabId);
          activeCaptures.push(capture);
        } catch {}
      }
      const active = activeCaptures.find(capture => capture.playlistId === playlistId);
      if (active) {
        await chrome.storage.local.set({ [PLAYLIST_CAPTURE_KEY]: activeCaptures });
        await Promise.all(staleTabIds.map(tabId => removeTabUnlessLocalhost(tabId).catch(() => {})));
        sendResponse({ ok: true, existing: true, pending: !isValidTabId(active.tabId), tabId: active.tabId, requestId: active.requestId });
        return;
      }
      const captureId = requestId;
      const captureUrl = new URL(/^RD/i.test(playlistId) ? 'https://www.youtube.com/watch' : 'https://www.youtube.com/playlist');
      captureUrl.searchParams.set('list', playlistId);
      captureUrl.searchParams.set('yourtube_playlist_capture', captureId);
      const startedAt = Date.now();
      activeCaptures.push({ playlistId, requestId: captureId, tabId: null, appTabId: sender.tab.id, startedAt });
      await chrome.storage.local.set({ [PLAYLIST_CAPTURE_KEY]: activeCaptures });
      let tab;
      try {
        tab = await createYourTubeTab({ url: captureUrl.href, active: false });
      } catch (error) {
        await chrome.storage.local.set({ [PLAYLIST_CAPTURE_KEY]: activeCaptures.filter(capture => capture.requestId !== captureId) });
        throw error;
      }
      const openedCaptures = activeCaptures.map(capture => capture.requestId === captureId ? { ...capture, tabId: tab.id } : capture);
      await chrome.storage.local.set({ [PLAYLIST_CAPTURE_KEY]: openedCaptures });
      await Promise.all(staleTabIds.map(tabId => removeTabUnlessLocalhost(tabId).catch(() => {})));
      sendResponse({ ok: true, tabId: tab.id, requestId: captureId });
    })().catch(error => sendResponse({ ok: false, error: error?.message || 'Could not open the background YouTube playlist tab.' }));
    return true;
  }
  if (message?.type === 'yourtube:playlist-capture-finished') {
    const playlistId = String(message.playlistId || '');
    const captureId = String(message.requestId || '');
    const senderTabId = sender.tab?.id;
    let captureUrl;
    try { captureUrl = new URL(sender.url || ''); } catch {}
    if (!captureUrl || !['www.youtube.com', 'm.youtube.com'].includes(captureUrl.hostname) ||
        !['/playlist', '/watch'].includes(captureUrl.pathname) ||
        !/^[A-Za-z0-9_-]{1,160}$/.test(playlistId) || !/^[a-f0-9-]{36}$/i.test(captureId) || senderTabId === undefined) {
      sendResponse({ ok: false, error: 'Playlist completion did not come from its assigned YouTube capture tab.' });
      return;
    }
    (async () => {
      const stored = await chrome.storage.local.get(PLAYLIST_CAPTURE_KEY);
      const activeCaptures = Array.isArray(stored[PLAYLIST_CAPTURE_KEY]) ? stored[PLAYLIST_CAPTURE_KEY] : [];
      const active = activeCaptures.find(capture => capture.tabId === senderTabId && capture.playlistId === playlistId && capture.requestId === captureId);
      if (!active) {
        sendResponse({ ok: false, error: 'This playlist capture is no longer active.' });
        return;
      }
      if (Number.isInteger(active.appTabId) && active.appTabId >= 0) {
        await chrome.tabs.sendMessage(active.appTabId, {
          type: 'yourtube:playlist-capture-finished', playlistId, requestId: captureId,
          complete: message.complete === true, itemCount: Math.max(0, Number(message.itemCount) || 0)
        }).catch(() => {});
      }
      await chrome.storage.local.set({ [PLAYLIST_CAPTURE_KEY]: activeCaptures.filter(capture => capture.tabId !== senderTabId) });
      await removeTabUnlessLocalhost(senderTabId).catch(() => {});
      sendResponse({ ok: true, closed: true });
    })().catch(error => sendResponse({ ok: false, error: error?.message || 'Playlist capture could not be closed cleanly.' }));
    return true;
  }
  if (message?.type === 'yourtube:open-channel-batch' || message?.type === 'yourtube:open-channel') {
    if (extensionMode !== 'online') { sendResponse({ ok: false, error: 'YourTube is offline.' }); return; }
    const senderUrl = sender.url || '';
    const channelKey = String(message.channelKey || '');
    const captures = message.type === 'yourtube:open-channel-batch'
      ? message.captures
      : [{ captureId: message.captureId, tab: message.tab }];
    const valid = Array.isArray(captures) && captures.length > 0 && captures.every(capture =>
      CHANNEL_TABS.includes(capture?.tab) && /^[a-f0-9-]{36}$/i.test(String(capture?.captureId || ''))
    ) && new Set(captures.map(capture => capture.tab)).size === captures.length;
    if (!/^http:\/\/(?:localhost|127\.0\.0\.1):4173\//.test(senderUrl) || !validChannelKey(channelKey) || !valid) {
      sendResponse({ ok: false, error: 'Channel requests must come from the local YourTube app and include valid section capture IDs.' });
      return;
    }
    queueChannelCaptures(channelKey, captures).then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error.message || 'Could not queue channel sections.' }));
    return true;
  }
  const request = syncEndpoint(message);
  if (!request) return;
  if (extensionMode !== 'online') {
    const preparing = extensionMode === 'preparing';
    const unavailableMessage = preparing
      ? 'Media discovery is paused while YourTube is switching to Offline.'
      : 'Media discovery is paused while YourTube is Offline.';
    if (request.isChannel) {
      (async () => {
        await pauseChannelCapture(String(message.captureId || ''), sender.tab?.id,
          preparing ? 'Channel capture paused while YourTube is switching to Offline. It will resume when Online mode is available.' : 'Paused while YourTube is offline. It will resume when Online mode returns.',
          preparing ? 'mode-preparing' : 'offline');
        sendResponse({ ok: false, queued: false, paused: true, mode: extensionMode, error: unavailableMessage });
      })();
      return true;
    }
    sendResponse({ ok: false, queued: false, paused: true, mode: extensionMode, error: unavailableMessage });
    return;
  }
  (async () => {
    try {
      const result = await postSync(request);
      if (message?.type === 'yourtube:sync' && Array.isArray(result.homepageCategoriesToCapture) &&
          result.homepageCategoriesToCapture.length && isYouTubePageSender(sender) && sender.tab?.id !== undefined) {
        let sourceUrl;
        try { sourceUrl = new URL(sender.url || ''); } catch {}
        if (sourceUrl?.pathname === '/' && !sourceUrl.searchParams.has('yourtube_home_categories')) {
          void launchHomepageCategoryCapture(result.homepageCategoriesToCapture).catch(error =>
            recordExtensionEvent('category-capture-error', `Could not open the background category tab: ${String(error?.message || error).slice(0, 250)}`));
        }
      }
      let tabClosed = false;
      const senderUrl = sender.url || '';
      if (request.isChannel && (request.complete || request.body.final) && /^https:\/\/(www\.)?youtube\.com\//.test(senderUrl)) {
        sendResponse({ ok: true, ...result });
        await finishChannelCapture(message.captureId, sender.tab?.id);
        return;
      }
      if (request.isSearch && request.complete && /^https:\/\/(www\.)?youtube\.com\/results/.test(senderUrl) && sender.tab?.id !== undefined) {
        let displayed = false;
        for (let attempt = 0; attempt < 40; attempt++) {
          try {
            const stateResponse = await fetch(`http://127.0.0.1:4173/api/search-sessions/${encodeURIComponent(message.searchId)}`);
            const state = stateResponse.ok ? await stateResponse.json() : null;
            if (state?.status === 'displayed') {
              tabClosed = await closeSearchCaptureTab(message.searchId, sender.tab.id, 'search results displayed');
              displayed = true;
              break;
            }
          } catch {}
          await new Promise(resolve => setTimeout(resolve, 350));
        }
        if (!displayed) {
          try { tabClosed = await closeSearchCaptureTab(message.searchId, sender.tab.id, 'search capture completed'); } catch {}
        }
      }
      sendResponse({ ok: true, ...result, tabClosed });
    } catch (error) {
      if (request.isChannel) {
        const captureId = String(message.captureId || '');
        const senderTabId = sender.tab?.id;
        if (error.mode === 'offline' || error.mode === 'preparing' || extensionMode !== 'online') {
          const mode = error.mode || extensionMode;
          const preparing = mode === 'preparing';
          const pauseMessage = preparing
            ? 'Channel capture paused while YourTube is switching to Offline. It will resume when Online mode is available.'
            : 'Paused while YourTube is offline. It will resume when Online mode returns.';
          await pauseChannelCapture(captureId, senderTabId, pauseMessage, preparing ? 'mode-preparing' : 'offline');
          sendResponse({ ok: false, paused: true, mode, error: pauseMessage });
          return;
        }
        if ([400, 404, 413].includes(error.status)) {
          await channelCaptureState(captureId, 'error', 'server-rejected', error.message);
          sendResponse({ ok: false, fatal: true, error: error.message });
          await finishChannelCapture(captureId, senderTabId);
          return;
        }
        try {
          await enqueueFailedSync(request, error.message);
          const completed = request.complete === true;
          if (completed || request.body.final) await channelCaptureState(captureId, 'queued', 'retrying', 'Captured channel data is saved in the extension retry queue. Automatic delivery will retry shortly.');
          sendResponse({ ok: true, queued: true, error: `${error.message}. Saved for automatic retry.` });
          if (completed || request.body.final) await finishChannelCapture(captureId, senderTabId);
        } catch (queueError) {
          sendResponse({ ok: false, error: `${error.message}; could not save retry: ${queueError.message}` });
        }
        return;
      }
      if (error.mode === 'offline' || error.mode === 'preparing') {
        sendResponse({ ok: false, queued: false, paused: true, mode: error.mode, error: error.message });
        return;
      }
      try {
        await enqueueFailedSync(request, error.message);
        let tabClosed = false;
        if (request.isSearch && request.complete && /^https:\/\/(www\.)?youtube\.com\/results/.test(sender.url || '') && sender.tab?.id !== undefined) {
          try { tabClosed = await closeSearchCaptureTab(message.searchId, sender.tab.id, 'search results queued for retry'); } catch {}
        }
        if (request.isChannel && request.complete && /^https:\/\/(www\.)?youtube\.com\//.test(sender.url || '') && sender.tab?.id !== undefined) {
          try { tabClosed = await removeTabUnlessLocalhost(sender.tab.id); } catch {}
        }
        sendResponse({ ok: false, queued: true, tabClosed, error: `${error.message}. Saved for automatic retry.` });
      } catch (queueError) {
        sendResponse({ ok: false, queued: false, error: `${error.message}; could not save retry: ${queueError.message}` });
      }
    }
  })();
  return true;
});

drainRetryQueue();
void ensureTransientTabGcAlarm();
