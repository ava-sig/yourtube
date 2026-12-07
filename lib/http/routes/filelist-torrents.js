import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createFilelistClient, filelistSearchErrorStatus, filelistSettingsStatus, persistFilelistSession } from '../../filelist-client.js';
import { enqueueFilelistCollectionMetadata, requeueFilelistSessionRequiredMetadata } from '../../filelist-enrichment.js';
import { parseBencode, torrentFileList, torrentTextField } from '../../torrent-manifest.js';

const validFilelistId = value => /^\d{1,12}$/.test(String(value || ''));
const videoExtensions = new Set(['.mkv', '.mp4', '.webm']);
const activeTorrentStates = new Set(['connecting', 'downloading', 'stalled', 'preparing', 'restarting', 'importing', 'paused', 'retrying', 'cooldown']);

function safeTorrentLabel(value) {
  return String(value || 'torrent').normalize('NFKC')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').replace(/[. ]+$/g, '').slice(0, 100) || 'torrent';
}

function ledger(recordSystemAction, values) {
  try { recordSystemAction(values); }
  catch (error) { console.warn('[filelist] Could not record action in the system ledger:', error.message || error); }
}

async function writeAtomicJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporaryPath, filePath);
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

export async function handleFilelistTorrentRoute({
  request, response, url, readBody, sendJson, dataDirectory, torrentInboxDirectory,
  database, getStoredMediaPath, torrentAcquisitionStatusPath, parseBencode: decodeTorrent = parseBencode,
  recordSystemAction, mediaDiscoveryPaused, sessionRequestAllowed = false,
  scheduleFilelistMetadata = () => {}
}) {
  if (request.method === 'GET' && url.pathname === '/api/torrents/filelist/status') {
    try {
      sendJson(response, 200, await filelistSettingsStatus(dataDirectory));
    } catch (error) {
      sendJson(response, filelistSearchErrorStatus(error), { configured: false, error: error.message || 'FileList configuration is invalid.' });
    }
    return true;
  }

  if (request.method === 'POST' && url.pathname === '/api/torrents/filelist/session') {
    if (!sessionRequestAllowed) {
      sendJson(response, 403, { error: 'FileList session can only be saved from the local YourTube app or its browser extension.' });
      return true;
    }
    try {
      const body = await readBody(request, 16_000);
      const status = await persistFilelistSession(dataDirectory, body.cookies);
      requeueFilelistSessionRequiredMetadata(database);
      ledger(recordSystemAction, {
        actor: 'user', action: 'filelist.session_saved', entityType: 'integration', entityId: 'filelist',
        outcome: 'succeeded', reasonCode: 'browser-signin-captured', sourceComponent: 'home-cinema',
        ruleId: 'filelist-session-v1', details: { settingsFile: status.settingsFile, entryMethod: 'browser-extension' }
      });
      sendJson(response, 200, { configured: true });
    } catch (error) {
      ledger(recordSystemAction, {
        actor: 'user', action: 'filelist.session_saved', entityType: 'integration', entityId: 'filelist',
        outcome: 'failed', reasonCode: 'browser-signin-capture-failed', sourceComponent: 'home-cinema',
        ruleId: 'filelist-session-v1', details: { status: filelistSearchErrorStatus(error), entryMethod: 'browser-extension' }
      });
      sendJson(response, filelistSearchErrorStatus(error), { error: error.message || 'FileList sign-in could not be saved.' });
    }
    return true;
  }

  const refreshMatch = /^\/api\/torrents\/collections\/([a-f0-9]{40})\/filelist\/refresh$/i.exec(url.pathname);
  if (request.method === 'POST' && refreshMatch) {
    const infoHash = refreshMatch[1].toLowerCase();
    if (mediaDiscoveryPaused()) {
      sendJson(response, 409, { error: 'Switch YourTube Online to refresh FileList details.' });
      return true;
    }
    const item = database.prepare(`SELECT provider_item_id AS filelistId FROM torrent_collection_metadata
      WHERE info_hash = ?`).get(infoHash);
    if (!item?.filelistId) {
      sendJson(response, 404, { error: 'This collection has no saved FileList source.' });
      return true;
    }
    enqueueFilelistCollectionMetadata(database, infoHash, item.filelistId, { force: true });
    ledger(recordSystemAction, {
      actor: 'user', action: 'filelist.collection_refresh_requested', entityType: 'torrent-collection', entityId: infoHash,
      outcome: 'queued', reasonCode: 'user-requested-refresh', sourceComponent: 'home-cinema',
      ruleId: 'filelist-details-v1', details: { filelistId: item.filelistId }
    });
    sendJson(response, 202, { queued: true, infoHash });
    try { Promise.resolve(scheduleFilelistMetadata()).catch(() => {}); } catch {}
    return true;
  }

  if (request.method === 'POST' && url.pathname === '/api/torrents/filelist/search') {
    let query = '';
    try {
      const body = await readBody(request, 16_000);
      query = String(body.query || '').trim().replace(/\s+/g, ' ').slice(0, 160);
      if (query.length < 2) {
        sendJson(response, 400, { error: 'Enter at least two characters to search FileList.' });
        return true;
      }
      if (mediaDiscoveryPaused()) {
        sendJson(response, 409, { error: 'Switch YourTube Online to search FileList.' });
        return true;
      }
      const client = await createFilelistClient(dataDirectory);
      const results = await client.search(query);
      ledger(recordSystemAction, {
        actor: 'user', action: 'filelist.search', entityType: 'torrent-search', entityId: randomUUID(),
        outcome: 'succeeded', reasonCode: results.length ? 'results-found' : 'no-results',
        sourceComponent: 'home-cinema', ruleId: 'filelist-search-v1',
        details: { query, resultCount: results.length }
      });
      sendJson(response, 200, { query, results, count: results.length, limit: 30 });
    } catch (error) {
      ledger(recordSystemAction, {
        actor: 'user', action: 'filelist.search', entityType: 'torrent-search', entityId: randomUUID(),
        outcome: 'failed', reasonCode: error.status === 401 ? 'session-required' : error.status === 429 ? 'rate-limited' : 'search-failed',
        sourceComponent: 'home-cinema', ruleId: 'filelist-search-v1',
        details: { query, status: filelistSearchErrorStatus(error) }
      });
      sendJson(response, filelistSearchErrorStatus(error), { error: error.message || 'FileList search failed.' });
    }
    return true;
  }

  if (request.method === 'POST' && url.pathname === '/api/torrents/filelist/queue') {
    let torrentId = '';
    let temporaryPath = '';
    try {
      const body = await readBody(request, 16_000);
      torrentId = String(body.id || '').trim();
      if (!validFilelistId(torrentId)) {
        sendJson(response, 400, { error: 'Choose a valid FileList result first.' });
        return true;
      }
      if (mediaDiscoveryPaused()) {
        sendJson(response, 409, { error: 'Switch YourTube Online to queue a FileList torrent.' });
        return true;
      }

      const client = await createFilelistClient(dataDirectory);
      const bytes = await client.downloadTorrent(torrentId);
      let parsed;
      let manifest;
      try {
        parsed = decodeTorrent(bytes);
        manifest = torrentFileList(parsed.info);
      } catch (error) {
        error.status = 422;
        throw error;
      }
      const videos = manifest.files.filter(file => videoExtensions.has(path.extname(file.path).toLowerCase()));
      if (!videos.length) {
        sendJson(response, 422, { error: 'This torrent contains no supported video files (MKV, MP4, or WebM).' });
        return true;
      }
      if (videos.length > 500 || videos.some(file => file.length <= 0)) {
        sendJson(response, 422, { error: 'This torrent has too many video files or an empty video entry.' });
        return true;
      }
      const infoHash = createHash('sha1').update(bytes.subarray(parsed.infoStart, parsed.infoEnd)).digest('hex');
      const collectionPath = path.join(dataDirectory, 'torrents', 'collections', `${infoHash}.json`);
      let existingCollection = null;
      try { existingCollection = JSON.parse(await readFile(collectionPath, 'utf8')); } catch {}
      if (existingCollection && !existingCollection.removedAt) {
        sendJson(response, 409, { error: 'This torrent is already listed in Home Cinema.', infoHash });
        return true;
      }
      try {
        const acquisition = JSON.parse(await readFile(torrentAcquisitionStatusPath, 'utf8'));
        if (acquisition.infoHash === infoHash && activeTorrentStates.has(acquisition.status)) {
          sendJson(response, 409, { error: 'This torrent is already being acquired.', infoHash });
          return true;
        }
      } catch {}
      const queuedNames = await readdir(torrentInboxDirectory).catch(() => []);
      if (queuedNames.some(name => name.toLowerCase().endsWith('.torrent') && name.startsWith(`${infoHash}-`))) {
        sendJson(response, 409, { error: 'This torrent is already waiting in the acquisition queue.', infoHash });
        return true;
      }
      const existingSources = database.prepare('SELECT video_id FROM torrent_media_sources WHERE info_hash = ?').all(infoHash);
      if (existingSources.length && existingSources.every(row => Boolean(getStoredMediaPath(row.video_id)))) {
        sendJson(response, 409, { error: 'Every video in this torrent is already available locally.', infoHash });
        return true;
      }

      const manifestTitle = torrentTextField(parsed.info, 'name.utf-8', 'name') || manifest.torrentName;
      const fileName = `${infoHash}-${torrentId}-${safeTorrentLabel(manifestTitle)}.torrent`;
      const destination = path.join(torrentInboxDirectory, fileName);
      temporaryPath = path.join(torrentInboxDirectory, `.${infoHash}-${randomUUID()}.part`);
      await writeFile(temporaryPath, bytes, { flag: 'wx', mode: 0o600 });
      await rename(temporaryPath, destination);
      temporaryPath = '';

      // Publish a season pack to Home Cinema at queue time. The worker will
      // preserve this episode plan and start its 60-second selection window
      // only when it actually begins processing the manifest.
      if (manifest.multiFile && videos.length > 1) {
        const now = new Date().toISOString();
        const numbers = videos.map((_, index) => index + 1);
        const collectionPath = path.join(dataDirectory, 'torrents', 'collections', `${infoHash}.json`);
        const planPath = path.join(dataDirectory, 'torrents', 'plans', `${infoHash}.json`);
        const collection = {
          infoHash, filelistId: torrentId, title: manifestTitle, torrentName: manifest.torrentName,
          manifestName: fileName, createdAt: now, updatedAt: now,
          state: 'queued', removedAt: '', cooldownUntil: '',
          episodes: videos.map((video, index) => ({
            number: index + 1, path: video.path, title: path.basename(video.path),
            fileSizeBytes: video.length, state: 'queued'
          }))
        };
        try {
          await writeAtomicJson(collectionPath, collection);
          await writeAtomicJson(planPath, {
            infoHash, includedEpisodes: numbers, episodeOrder: numbers,
            paused: false, startImmediately: false, updatedAt: now
          });
        } catch (error) {
          // The inbox manifest is authoritative; Home Cinema can still display
          // it directly while the worker creates the durable sidecars.
          console.warn(`[filelist] Torrent ${infoHash} was queued but its Home Cinema sidecar could not be written:`, error.message || error);
        }
      }

      try {
        enqueueFilelistCollectionMetadata(database, infoHash, torrentId);
      } catch (error) {
        // The manifest is already safely in the acquisition inbox; enrichment
        // storage errors must not turn a successful torrent queue into a failure.
        console.warn(`[filelist] Torrent ${infoHash} was queued, but its details job could not be saved:`, error.message || error);
      }

      ledger(recordSystemAction, {
        actor: 'user', action: 'filelist.torrent_queued', entityType: 'torrent', entityId: infoHash,
        outcome: 'succeeded', reasonCode: 'selected-from-search', sourceComponent: 'home-cinema',
        ruleId: 'filelist-torrent-queue-v1',
        details: { filelistId: torrentId, torrentName: manifest.torrentName, videoCount: videos.length, subtitleCount: manifest.files.filter(file => /\.(?:ass|srt|ssa|vtt)$/i.test(file.path)).length }
      });
      sendJson(response, 202, {
        queued: true, filelistId: torrentId, infoHash, torrentName: manifest.torrentName,
        videoCount: videos.length, subtitleCount: manifest.files.filter(file => /\.(?:ass|srt|ssa|vtt)$/i.test(file.path)).length
      });
      try { Promise.resolve(scheduleFilelistMetadata()).catch(() => {}); } catch {}
    } catch (error) {
      if (temporaryPath) await unlink(temporaryPath).catch(() => {});
      ledger(recordSystemAction, {
        actor: 'user', action: 'filelist.torrent_queued', entityType: 'torrent', entityId: torrentId || 'unknown',
        outcome: 'failed', reasonCode: error.status === 401 ? 'session-required' : 'manifest-rejected-or-download-failed',
        sourceComponent: 'home-cinema', ruleId: 'filelist-torrent-queue-v1',
        details: { status: filelistSearchErrorStatus(error) }
      });
      sendJson(response, filelistSearchErrorStatus(error), { error: error.message || 'The FileList torrent could not be queued.' });
    }
    return true;
  }

  return false;
}
