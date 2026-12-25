const $ = selector => document.querySelector(selector);
let currentMode = 'preparing';
let refreshing = false;
let currentCaptureSettings = { paused: false, maxTabs: YourTubeCaptureLimits.defaultLimit };
let captureSettingsSaving = false;
let captureWorkerUnavailable = true;
let captureSettingsRevision = 0;
const captureLimitButtons = [...document.querySelectorAll('[data-capture-limit]')];

function renderCaptureControls() {
  const limit = YourTubeCaptureLimits.normalize(currentCaptureSettings.maxTabs);
  const disabled = captureSettingsSaving || captureWorkerUnavailable;
  $('#capture-toggle').textContent = currentCaptureSettings.paused ? 'Resume' : 'Pause';
  $('#capture-toggle').title = currentCaptureSettings.paused ? 'Resume browser metadata capture tabs' : 'Pause opening new browser metadata capture tabs';
  $('#capture-toggle').disabled = disabled;
  $('#capture-limit-label').textContent = YourTubeCaptureLimits.choices.includes(limit) ? 'Tab limit' : `Tab limit · ${limit} currently`;
  captureLimitButtons.forEach(button => {
    button.setAttribute('aria-pressed', String(Number(button.dataset.captureLimit) === limit));
    button.disabled = disabled;
  });
}

function summarizeCaptures(captures) {
  const counts = new Map();
  for (const capture of captures) {
    const provider = capture.provider === 'x' ? 'X replies' : 'YouTube metadata';
    const status = capture.challenge ? 'verification' : capture.redirected ? 'redirected' : capture.tabStatus || 'loading';
    const key = `${provider} · ${status}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts].map(([label, count]) => `${count} × ${label}`).join(' · ');
}

function sendMessage(message, timeoutMs = 7000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('The extension background worker did not answer in time.')), timeoutMs);
    chrome.runtime.sendMessage(message, result => {
      clearTimeout(timeout);
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(result || {});
    });
  });
}

async function readServerDiagnosticsDirectly() {
  let lastError = null;
  for (const baseUrl of ['http://127.0.0.1:4173', 'http://localhost:4173']) {
    try {
      const response = await fetch(`${baseUrl}/api/extension/diagnostics`, {
        cache: 'no-store', signal: AbortSignal.timeout(5000)
      });
      if (response.ok) return await response.json();
      lastError = new Error(`Diagnostics returned HTTP ${response.status}`);
    } catch (error) { lastError = error; }
    try {
      const response = await fetch(`${baseUrl}/api/mode`, {
        cache: 'no-store', signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) throw new Error(`YourTube returned HTTP ${response.status}`);
      return { ...(await response.json()), diagnosticsUnavailable: true };
    } catch (error) { lastError = error; }
  }
  throw new Error(lastError?.message || 'Could not read local server diagnostics.');
}

function number(value) {
  return (Number(value) || 0).toLocaleString();
}

function timeAgo(value) {
  const date = new Date(value || 0);
  if (!Number.isFinite(date.getTime()) || !value) return 'time unknown';
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function timeUntil(value) {
  const date = new Date(value || 0);
  if (!Number.isFinite(date.getTime()) || !value) return 'not scheduled';
  const seconds = Math.floor((date.getTime() - Date.now()) / 1000);
  if (seconds <= 0) return 'due now';
  if (seconds < 60) return `in ${seconds}s`;
  if (seconds < 3600) return `in ${Math.ceil(seconds / 60)}m`;
  return `in ${Math.ceil(seconds / 3600)}h`;
}

function serverLimit(data, fallback) {
  const value = Number(data.server?.commentBackfill?.maxConcurrency);
  return Number.isInteger(value) && value >= 1 && value <= 5 ? value : fallback;
}

function setNotice(selector, message) {
  const element = $(selector);
  if (!element) return;
  element.textContent = message || '';
  element.classList.toggle('hidden', !message);
}

function setWorkerNotice(message, isError = false) {
  const element = $('#worker-note');
  if (!element) return;
  element.textContent = message || '';
  element.classList.toggle('hidden', !message);
  element.classList.toggle('notice-error', isError && Boolean(message));
}

function appendItem(container, { title, status = '', message = '', meta = '' }) {
  const row = document.createElement('article');
  row.className = 'item-row';
  const top = document.createElement('div');
  top.className = 'item-top';
  const heading = document.createElement('div');
  heading.className = 'item-title';
  heading.textContent = title || 'Untitled queue item';
  top.append(heading);
  if (status) {
    const badge = document.createElement('span');
    badge.className = 'item-badge';
    badge.textContent = status.replaceAll('-', ' ');
    badge.dataset.state = status;
    top.append(badge);
  }
  row.append(top);
  if (message) {
    const detail = document.createElement('div');
    detail.className = 'item-message';
    detail.textContent = message;
    row.append(detail);
  }
  if (meta) {
    const foot = document.createElement('div');
    foot.className = 'item-meta';
    foot.textContent = meta;
    row.append(foot);
  }
  container.append(row);
}

function renderList(selector, rows, emptyMessage, renderRow) {
  const container = $(selector);
  if (!container) return;
  container.replaceChildren();
  if (!rows?.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = emptyMessage;
    container.append(empty);
    return;
  }
  rows.forEach(item => renderRow(container, item));
}

function render(data) {
  currentMode = data.server?.mode || data.extensionMode || 'preparing';
  currentCaptureSettings = data.captureSettings || currentCaptureSettings;
  const autoAcquisition = data.autoAcquisition || { enabled: false, status: 'unavailable', message: 'Extension worker unavailable.' };
  $('#version').textContent = `v${data.extensionVersion || chrome.runtime.getManifest().version}`;
  $('#page-badge').textContent = data.currentPage || '—';
  const captureLimit = YourTubeCaptureLimits.normalize(currentCaptureSettings.maxTabs);
  const commentLimit = serverLimit(data, Math.min(5, captureLimit));
  captureWorkerUnavailable = Boolean(data.workerUnavailable);
  renderCaptureControls();
  const autoToggle = $('#auto-acquisition-toggle');
  autoToggle.setAttribute('aria-checked', String(autoAcquisition.enabled === true));
  autoToggle.setAttribute('aria-label', autoAcquisition.enabled ? 'Pause automatic source acquisition' : 'Resume automatic source acquisition');
  autoToggle.title = autoAcquisition.enabled ? 'Pause automatic source acquisition' : 'Start automatic source acquisition';
  autoToggle.disabled = Boolean(data.workerUnavailable);
  $('#auto-acquisition-status').textContent = autoAcquisition.enabled
    ? `${autoAcquisition.message || 'Automatic discovery is enabled.'} YouTube and both Yahoo Finance video catalogues continue every five minutes; X scans the current Explore trends each hour. Use Run now for a one-off run without waiting for the timer.`
    : 'Off · when enabled, YouTube and both Yahoo Finance video catalogues run every five minutes, and X scans the current Explore trends each hour. Use Run now for a one-off run; it does not enable automatic discovery.';
  const acquisitionSchedule = Array.isArray(autoAcquisition.schedule) ? autoAcquisition.schedule : [];
  const scheduleContainer = $('#auto-acquisition-schedule');
  scheduleContainer.replaceChildren();
  const manualActionsAvailable = data.serverReachable && !data.workerUnavailable && currentMode === 'online' && !autoAcquisition.running;
  acquisitionSchedule.forEach(job => {
    const dueText = job.status === 'running' ? 'running now' : `next ${timeUntil(job.nextRunAt)}`;
    const idText = job.acquisitionId ? ` · acquisition ${job.acquisitionId.slice(0, 8)}…` : '';
    const runText = job.runId ? ` · run ${job.runId.slice(0, 8)}…` : '';
    const message = job.lastMessage ? ` · ${job.lastMessage}` : '';
    const row = document.createElement('div');
    row.className = 'acquisition-schedule-row';
    const copy = document.createElement('div');
    copy.className = 'acquisition-schedule-copy';
    const title = document.createElement('strong');
    title.textContent = `${job.label} · ${job.status} · ${dueText}`;
    const detail = document.createElement('span');
    detail.textContent = `${idText}${runText}${message}`.trim() || 'Ready for the next scheduled run.';
    copy.append(title, detail);
    const button = document.createElement('button');
    button.className = 'capture-control-button acquisition-run-button';
    button.type = 'button';
    button.dataset.acquisitionJob = job.id;
    button.textContent = job.status === 'running' ? 'Running' : 'Run now';
    button.setAttribute('aria-label', `Run ${job.label} now`);
    button.title = currentMode !== 'online' ? 'Switch YourTube to Online to start an acquisition' : `Start ${job.label} now; this does not change the automatic discovery setting`;
    button.disabled = !manualActionsAvailable || job.status === 'running';
    row.append(copy, button);
    scheduleContainer.append(row);
  });
  if (!acquisitionSchedule.length) scheduleContainer.textContent = 'Source schedules are unavailable.';
  $('#capture-control-note').textContent = currentCaptureSettings.paused
    ? `New metadata capture tabs paused · ${data.captures?.length || 0} existing tab${data.captures?.length === 1 ? '' : 's'} continue. Comment expansion continues in the background while you browse.`
    : `Browser metadata captures · up to ${captureLimit} shared tabs, plus one reserved for active user requests. Background comment expansion runs up to ${commentLimit} at once; new batches start about once a minute.`;
  const connection = $('#connection');
  const server = data.server;
  if (!data.serverReachable) {
    connection.dataset.state = 'error';
    $('#connection-title').textContent = 'YourTube server unreachable';
    $('#connection-detail').textContent = 'The extension cannot read or advance local queues.';
    $('#mode-label').textContent = 'No local connection';
    $('#mode-detail').textContent = 'Start the YourTube server at 127.0.0.1:4173.';
    $('#mode').textContent = 'Unavailable';
    $('#mode').disabled = true;
    setNotice('#server-error', data.serverError || 'Could not connect to the local server.');
    setNotice('#offline-note', '');
    setWorkerNotice('');
    $('#length-total').textContent = '—';
    $('#length-breakdown').textContent = 'Queue counts unavailable';
    $('#capture-count').textContent = data.workerUnavailable ? `—/${captureLimit}` : `${data.captures?.length || 0}/${captureLimit}`;
    $('#capture-detail').textContent = data.workerUnavailable ? 'Extension worker unavailable' : currentCaptureSettings.paused ? 'New captures paused' : 'Provider metadata tabs';
    $('#media-active').textContent = '—';
    $('#media-detail').textContent = 'Local server unavailable';
    $('#sync-count').textContent = data.workerUnavailable ? '—' : number(data.syncRetries?.length);
    $('#sync-detail').textContent = data.workerUnavailable ? 'Extension storage unavailable' : 'Waiting to reach the server';
    $('#local-metadata-count').textContent = '—';
    $('#local-metadata-detail').textContent = 'Local server unavailable';
    $('#nudge').disabled = true;
    $('#media-queue-summary').textContent = 'Unavailable';
    renderList('#media-items', [], data.workerUnavailable ? 'Extension worker did not respond; media queue details are unavailable.' : 'Download queue details need a local connection.', () => {});
    $('#channel-summary').textContent = 'Unavailable';
  } else {
    const mode = server.mode || data.extensionMode;
    connection.dataset.state = mode === 'offline' || mode === 'preparing' ? mode : 'online';
    $('#connection-title').textContent = mode === 'online' ? 'Connected · YourTube Online' : mode === 'preparing' ? 'Connected · switching mode' : 'Connected · YourTube Offline';
    $('#connection-detail').textContent = data.workerUnavailable
      ? 'Local server responds; extension background worker did not'
      : server.internetAvailable === false ? 'No internet connection detected' : 'Local server and browser extension are communicating';
    $('#mode-label').textContent = mode === 'online' ? 'Online' : mode === 'preparing' ? 'Preparing offline' : 'Offline';
    $('#mode-detail').textContent = mode === 'offline'
      ? 'Browser captures and new discovery are paused.'
      : mode === 'preparing'
        ? `${server.preparation?.message || 'Finishing the Offline transition.'}`
        : 'The extension can open supported provider pages to collect missing metadata.';
    $('#mode').dataset.mode = mode;
    $('#mode').textContent = mode === 'preparing' ? 'Preparing…' : mode === 'offline' ? 'Go Online' : 'Go Offline';
    $('#mode').disabled = mode === 'preparing' || Boolean(data.workerUnavailable);
    $('#mode').title = data.workerUnavailable ? 'Reload the extension to restore its background worker.' : '';
    setNotice('#server-error', '');

    const lengths = server.videoLengths || {};
    $('#length-total').textContent = data.diagnosticsPartial ? '—' : number(lengths.missing);
    $('#length-breakdown').textContent = data.diagnosticsPartial
      ? 'Detailed queue endpoint unavailable'
      : `${number(lengths.waitingExtension)} waiting for extension · ${number(lengths.capturing)} in browser · ${number(lengths.queued)} queued · ${number(lengths.retrying)} retrying · ${number(lengths.unavailable)} unavailable`;
    $('#capture-count').textContent = data.workerUnavailable ? `—/${captureLimit}` : `${data.captures?.length || 0}/${captureLimit}`;
    $('#capture-detail').textContent = data.workerUnavailable
      ? 'Extension worker unavailable'
      : data.captures?.length
      ? summarizeCaptures(data.captures)
      : data.metadataQueueBusy
        ? `Queue worker checking for ${data.metadataQueueBusyForSeconds || 0}s · ${data.metadataQueueState?.message || 'reading queue'}`
        : currentCaptureSettings.paused
        ? 'Paused · no new tabs will open'
        : mode === 'online'
        ? `${data.metadataQueueState?.message || 'No capture tab is currently open'} · checked ${timeAgo(data.metadataQueueState?.checkedAt)}`
        : 'Capture slots paused';
    const media = server.mediaDownloads || {};
    $('#media-active').textContent = data.diagnosticsPartial ? '—' : number(media.active);
    $('#media-detail').textContent = data.diagnosticsPartial
      ? 'Detailed queue endpoint unavailable'
      : `${number(media.queued)} queued · ${number(media.paused)} paused · ${number(media.ready)} ready`;
    $('#sync-count').textContent = data.workerUnavailable ? '—' : number(data.syncRetries?.length);
    const latestSyncRetry = data.syncRetries?.[0];
    $('#sync-detail').textContent = data.workerUnavailable
      ? 'Extension storage unavailable'
      : latestSyncRetry
      ? `${latestSyncRetry.path} · next retry ${timeUntil(latestSyncRetry.nextAttemptAt)}`
      : 'No captured data waiting to sync';
    const localMetadata = server.downloadedMetadata || {};
    const localMetadataPending = Number(localMetadata.active || 0) + Number(localMetadata.waitingExtension || 0) + Number(localMetadata.queued || 0);
    $('#local-metadata-count').textContent = data.diagnosticsPartial ? '—' : number(localMetadataPending);
    $('#local-metadata-detail').textContent = data.diagnosticsPartial
      ? 'Detailed queue endpoint unavailable'
      : `${number(localMetadata.active)} active · ${number(localMetadata.waitingExtension)} waiting extension · ${number(localMetadata.queued)} queued`;
    const providerMetadata = server.browserMetadataCapture || {};
    const providerMetadataPending = Number(providerMetadata.queued || 0) + Number(providerMetadata.active || 0) + Number(providerMetadata.retrying || 0);
    $('#provider-metadata-count').textContent = data.diagnosticsPartial ? '—' : number(providerMetadataPending);
    $('#provider-metadata-detail').textContent = data.diagnosticsPartial
      ? 'Detailed queue endpoint unavailable'
      : `${number(providerMetadata.active)} active · ${number(providerMetadata.queued)} queued · ${number(providerMetadata.retrying)} retrying`;

    const noProgress = data.workerUnavailable
      ? `The extension background worker did not answer. Reload YourTube Local Feed in Chrome’s Extensions page to restore capture and local queue diagnostics.${data.diagnosticsPartial ? ' The server is reachable, but its detailed diagnostics endpoint is unavailable; restart the YourTube server.' : ''}`
      : data.diagnosticsPartial
        ? 'The server is reachable, but detailed queue diagnostics are unavailable. Restart the YourTube server to load its diagnostics endpoint.'
      : mode === 'offline'
      ? `${number(lengths.waitingExtension)} items are marked “waiting for extension”. That work is paused in Offline mode; switch Online to let the extension open YouTube capture pages.`
      : mode === 'preparing'
        ? 'New browser captures wait until the Offline transition finishes.'
        : (lengths.waitingExtension > 0 || providerMetadata.queued > 0 || providerMetadata.retrying > 0) && !(data.captures?.length)
          ? 'The server has metadata work for the extension, but no capture tabs are open. Use “Start captures” to claim the next item.'
          : '';
    setNotice('#offline-note', noProgress);
    const workerState = data.metadataQueueState;
    const workerNote = data.workerUnavailable
      ? 'The popup could read localhost directly, but the extension worker did not respond. Reload the extension; its queue controls are disabled until then.'
      : mode === 'online' && !noProgress && lengths.waitingExtension > 0 && !(data.captures?.length)
      ? data.metadataQueueBusy
        ? `The extension queue worker is still checking (${data.metadataQueueBusyForSeconds || 0}s). If it stays here, this view will show its last error.`
        : `Last queue check ${timeAgo(workerState?.checkedAt)}: ${workerState?.message || 'No capture tab is active.'}`
      : '';
    setWorkerNotice(workerNote, workerState?.status === 'error' || Boolean(data.metadataQueueBusy && (data.metadataQueueBusyForSeconds || 0) > 45));
    $('#nudge').disabled = mode !== 'online' || data.metadataQueueBusy || !(lengths.waitingExtension || providerMetadata.queued || providerMetadata.retrying) || Boolean(data.workerUnavailable) || currentCaptureSettings.paused;
    $('#channel-summary').textContent = data.diagnosticsPartial
      ? 'Details unavailable'
      : `${number(server.channelCaptures?.active)} active · ${number(server.channelCaptures?.queued)} queued${Number(server.channelCaptures?.stale) ? ` · ${number(server.channelCaptures.stale)} historical stalls` : ''}`;
  }

  renderList('#capture-list', data.captures, data.workerUnavailable ? 'Extension worker did not respond; active tabs cannot be read.' : 'No browser captures are active.', (container, item) => {
    appendItem(container, {
      title: item.title,
      status: item.tabStatus,
      message: item.challengeMessage || (item.redirected
        ? `${item.provider === 'x' ? 'X' : 'YouTube'} changed this capture URL; keeping the tab open · ${item.videoId} · ${item.ageSeconds}s`
        : `${item.provider === 'x' ? 'X reply' : 'YouTube'} capture · ${item.videoId} · running for ${item.ageSeconds}s`),
      meta: `Background ${item.provider === 'x' ? 'X' : 'YouTube'} tab · ${item.objective || 'video metadata'}`
    });
  });

  renderList('#queue-items', server?.videoLengthSamples, data.diagnosticsPartial ? 'The server does not expose detailed queue diagnostics yet.' : data.serverReachable ? 'No YouTube video-length work is queued.' : 'Queue details need a local connection.', (container, item) => {
    const attemptText = item.attempts ? ` · attempt ${item.attempts}/3` : '';
    appendItem(container, {
      title: item.title || item.videoId,
      status: item.status,
      message: item.message,
      meta: `${item.channel || item.videoId} · updated ${timeAgo(item.updatedAt)}${attemptText}${item.nextAttemptAt && item.nextAttemptAt !== 'never' ? ` · next retry ${timeUntil(item.nextAttemptAt)}` : ''}`
    });
  });

  const channelRows = server?.channelCaptures?.samples || [];
  if (channelRows.length) {
    const container = $('#capture-list');
    if (container.querySelector('.empty-state')) container.replaceChildren();
    channelRows.slice(0, 2).forEach(item => appendItem(container, {
      title: `${item.channel} · ${item.tab}`,
      status: ['opening', 'collecting'].includes(item.status) && Date.now() - new Date(item.updatedAt).getTime() > 5 * 60_000 ? 'stale' : item.status,
      message: item.message || (Date.now() - new Date(item.updatedAt).getTime() > 5 * 60_000 ? 'No progress update for five minutes; this channel capture may have stopped.' : 'Channel section is being captured.'),
      meta: `${item.phase || 'Channel capture'} · updated ${timeAgo(item.updatedAt)}`
    }));
  }

  const mediaQueue = server?.mediaDownloads;
  if (mediaQueue) {
    $('#media-queue-summary').textContent = `${number(mediaQueue.active)} active · ${number(mediaQueue.queued)} queued · ${number(mediaQueue.paused)} paused`;
    renderList('#media-items', mediaQueue.samples, 'No media download attempts are active or queued. The waiting items below are metadata work.', (container, item) => {
      const progressText = Number.isFinite(Number(item.progress)) ? ` · ${Math.round(Number(item.progress))}%` : '';
      const retryText = item.nextAttemptAt ? ` · next attempt ${timeUntil(item.nextAttemptAt)}` : '';
      appendItem(container, {
        title: item.title || item.videoId,
        status: item.status,
        message: item.message || item.phase || 'No error detail recorded.',
        meta: `${item.channel || item.videoId} · ${item.phase || 'Download'}${progressText}${item.attempts ? ` · attempt ${item.attempts}` : ''}${retryText}`
      });
    });
  } else {
    $('#media-queue-summary').textContent = data.diagnosticsPartial ? 'Details unavailable' : data.serverReachable ? 'No data' : 'Unavailable';
    renderList('#media-items', [], data.diagnosticsPartial ? 'Detailed media queue diagnostics are unavailable.' : 'Media queue details need a local connection.', () => {});
  }

  renderList('#last-events', data.events, data.workerUnavailable ? 'Extension worker did not respond; local activity history cannot be read.' : 'No extension capture errors or events have been recorded yet.', (container, event) => {
    appendItem(container, {
      title: event.kind === 'error' ? 'Capture issue'
        : event.kind === 'capture-challenge' ? 'YouTube verification needed'
          : event.kind === 'capture-redirect' ? 'Capture page redirected'
        : event.kind === 'sync-error' ? 'Sync retry queued'
          : event.kind === 'auto-acquisition-job-started' ? 'Source acquisition started'
            : event.kind === 'auto-acquisition-completed' ? 'Source acquisition completed'
              : event.kind === 'auto-acquisition-error' ? 'Source acquisition failed'
                : event.kind === 'auto-acquisition-interrupted' ? 'Source acquisition interrupted'
                  : event.kind === 'auto-acquisition-paused-offline' ? 'Acquisition paused offline'
                    : event.kind === 'capture-started' ? 'Capture started' : 'Capture completed',
      status: event.kind,
      message: event.message,
      meta: `${event.videoId ? `${event.videoId} · ` : ''}${event.acquisitionId ? `acquisition ${event.acquisitionId} · ` : ''}${event.acquisitionRunId ? `run ${event.acquisitionRunId} · ` : ''}${timeAgo(event.at)}`
    });
  });
  $('#updated').textContent = `Last checked ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
}

async function refreshDiagnostics() {
  if (refreshing) return;
  refreshing = true;
  const settingsRevision = captureSettingsRevision;
  const renderSnapshot = data => render(settingsRevision === captureSettingsRevision ? data : { ...data, captureSettings: currentCaptureSettings });
  $('#refresh').disabled = true;
  try {
    let data = null;
    let workerError = null;
    try { data = await sendMessage({ type: 'yourtube:get-diagnostics' }); }
    catch (error) { workerError = error; }
    if (!workerError && data?.serverReachable) {
      renderSnapshot(data);
      return;
    }
    let server;
    try {
      server = await readServerDiagnosticsDirectly();
    } catch (serverError) {
      renderSnapshot({
        ...data,
        extensionVersion: data?.extensionVersion || chrome.runtime.getManifest().version,
        extensionMode: data?.extensionMode || currentMode,
        serverReachable: false,
        serverError: `${serverError.message}${workerError ? ` Extension worker: ${workerError.message}` : ''}`,
        workerUnavailable: Boolean(workerError),
        captures: data?.captures || [], syncRetries: data?.syncRetries || [], events: data?.events || []
      });
      return;
    }
    renderSnapshot({
      ...data,
      extensionVersion: data?.extensionVersion || chrome.runtime.getManifest().version,
      extensionMode: server.mode || data?.extensionMode || currentMode,
      currentPage: data?.currentPage || (workerError ? 'Extension worker offline' : 'YourTube'),
      serverReachable: true,
      server,
      diagnosticsPartial: Boolean(server.diagnosticsUnavailable),
      workerUnavailable: Boolean(workerError || data?.workerUnavailable),
      workerError: workerError?.message || data?.workerError,
      captures: data?.captures || [], syncRetries: data?.syncRetries || [], events: data?.events || [],
      metadataQueueState: data?.metadataQueueState || (workerError
        ? { status: 'error', message: workerError.message, checkedAt: new Date().toISOString() }
        : { status: 'idle', message: '', checkedAt: '' })
    });
  } finally {
    refreshing = false;
    $('#refresh').disabled = false;
  }
}

$('#version').textContent = `v${chrome.runtime.getManifest().version}`;
$('#refresh').addEventListener('click', refreshDiagnostics);
const copyLinkButton = $('#copy-link');
const copyLinkDefaultMarkup = copyLinkButton.innerHTML;
let copyLinkResetTimer = null;
async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {}
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.append(field);
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (!copied) throw new Error('Clipboard access was blocked. Allow clipboard access for the YourTube extension and try again.');
}
copyLinkButton.addEventListener('click', async () => {
  copyLinkButton.disabled = true;
  try {
    const result = await sendMessage({ type: 'yourtube:get-share-link' });
    if (!result.ok || !result.url) throw new Error(result.error || 'Could not create the YourTube share link.');
    await writeClipboard(result.url);
    copyLinkButton.textContent = '✓';
    copyLinkButton.classList.add('is-copied');
    copyLinkButton.title = `Copied ${result.destination || 'video'} link: ${result.url}`;
    copyLinkButton.setAttribute('aria-label', `Copied ${result.destination || 'video'} link`);
    $('#copy-link-status').textContent = `Copied ${result.destination || 'video'} link: ${result.url}`;
    setNotice('#action-feedback', '');
    clearTimeout(copyLinkResetTimer);
    copyLinkResetTimer = setTimeout(() => {
      copyLinkButton.innerHTML = copyLinkDefaultMarkup;
      copyLinkButton.classList.remove('is-copied');
      copyLinkButton.title = 'Copy share link for current video';
      copyLinkButton.setAttribute('aria-label', 'Copy share link for current video');
    }, 1600);
  } catch (error) {
    setNotice('#action-feedback', error.message || 'Could not copy the YourTube share link.');
  } finally {
    copyLinkButton.disabled = false;
  }
});
async function saveCaptureSettings(settings) {
  if (captureSettingsSaving || captureWorkerUnavailable) return;
  captureSettingsSaving = true;
  captureSettingsRevision++;
  renderCaptureControls();
  try {
    const result = await sendMessage({ type: 'yourtube:set-metadata-capture-settings', ...settings });
    if (!result.ok) throw new Error(result.error || 'Capture settings could not be saved.');
    currentCaptureSettings = result.settings || currentCaptureSettings;
    setNotice('#action-feedback', settings.maxTabs !== undefined
      ? `Browser capture limit set to ${currentCaptureSettings.maxTabs} tabs. Open tabs will finish normally.`
      : currentCaptureSettings.paused
        ? 'New browser metadata capture tabs paused. Any open tabs will continue.'
        : `Browser metadata captures resumed, with up to ${currentCaptureSettings.maxTabs} shared tabs.`);
  } catch (error) {
    setNotice('#action-feedback', error.message);
  } finally {
    captureSettingsRevision++;
    captureSettingsSaving = false;
    renderCaptureControls();
  }
  await refreshDiagnostics();
}

$('#capture-toggle').addEventListener('click', () => {
  void saveCaptureSettings({ paused: !currentCaptureSettings.paused });
});
captureLimitButtons.forEach(button => button.addEventListener('click', () => {
  const maxTabs = Number(button.dataset.captureLimit);
  if (maxTabs !== currentCaptureSettings.maxTabs) void saveCaptureSettings({ maxTabs });
}));
$('#auto-acquisition-toggle').addEventListener('click', async () => {
  const button = $('#auto-acquisition-toggle');
  const enabled = button.getAttribute('aria-checked') !== 'true';
  button.disabled = true;
  setNotice('#action-feedback', enabled ? 'Starting automatic discovery across YouTube, X, and Yahoo Finance…' : 'Pausing automatic discovery…');
  try {
    const result = await sendMessage({ type: 'yourtube:set-auto-acquisition', enabled });
    if (!result.ok) throw new Error(result.error || 'Automatic acquisition could not be updated.');
    setNotice('#action-feedback', '');
  } catch (error) {
    setNotice('#action-feedback', error.message);
  }
  await refreshDiagnostics();
});
$('#auto-acquisition-schedule').addEventListener('click', async event => {
  const button = event.target.closest('button[data-acquisition-job]');
  if (!button || button.disabled) return;
  const jobId = button.dataset.acquisitionJob;
  const label = button.getAttribute('aria-label')?.replace(/^Run | now$/g, '') || 'source';
  button.disabled = true;
  setNotice('#action-feedback', `Starting ${label} now…`);
  try {
    const result = await sendMessage({ type: 'yourtube:run-acquisition-job', jobId }, 12_000);
    if (!result.ok) throw new Error(result.error || 'Could not start this acquisition.');
    setNotice('#action-feedback', `${label} started. Automatic discovery settings were not changed.`);
  } catch (error) {
    setNotice('#action-feedback', error.message);
  }
  await refreshDiagnostics();
});
$('#mode').addEventListener('click', async () => {
  if (currentMode === 'preparing') return;
  const next = currentMode === 'online' ? 'offline' : 'online';
  $('#mode').disabled = true;
  setNotice('#action-feedback', next === 'offline' ? 'Switching Offline and preparing local metadata…' : 'Checking connectivity and returning Online…');
  try {
    const result = await sendMessage({ type: 'yourtube:set-mode', mode: next });
    if (!result.ok) throw new Error(result.error || 'The mode could not be changed.');
    setNotice('#action-feedback', '');
  } catch (error) {
    setNotice('#action-feedback', error.message);
  }
  await refreshDiagnostics();
});

$('#nudge').addEventListener('click', async () => {
  $('#nudge').disabled = true;
  setNotice('#action-feedback', 'Asking the extension to start available browser metadata captures…');
  try {
    const result = await sendMessage({ type: 'yourtube:nudge-capture-queue' });
    if (!result.ok) throw new Error(result.error || 'The queue could not be started.');
    setNotice('#action-feedback', `Queue checked. Up to ${currentCaptureSettings.maxTabs} available provider pages can open in background tabs.`);
  } catch (error) {
    setNotice('#action-feedback', error.message);
  }
  await refreshDiagnostics();
});

refreshDiagnostics();
setInterval(refreshDiagnostics, 5000);
