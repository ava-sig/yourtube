#!/usr/bin/env node

import { constants as fsConstants, existsSync, watch } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebTorrent from 'webtorrent';
import { QBittorrentClient } from '../lib/qbittorrent-client.js';
import { parseBencode, safeTorrentPath, torrentFileList } from '../lib/torrent-manifest.js';
import { DEFAULT_STORAGE_RESERVE_BYTES, isWithinStorageRoot, storageFreeBytes } from '../lib/storage-capacity.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDirectory = path.resolve(process.env.YOURTUBE_DATA_DIR || path.join(root, 'data'));
const mediaDirectory = path.resolve(process.env.YOURTUBE_MEDIA_DIR || path.join(dataDirectory, 'media'));
const torrentDirectory = path.join(mediaDirectory, 'torrents');
const mediaSearchRoots = [...new Set(String(process.env.YOURTUBE_MEDIA_SEARCH_DIRS || mediaDirectory)
  .split(path.delimiter).map(value => value.trim()).filter(Boolean).map(value => path.resolve(value)))];
const torrentMediaSearchDirectories = [...new Set([torrentDirectory, ...mediaSearchRoots.map(directory => path.join(directory, 'torrents'))])];
const externalMediaStorageUnavailable = process.env.YOURTUBE_EXTERNAL_MEDIA_UNAVAILABLE === '1';
const externalMediaVolumeRoot = String(process.env.YOURTUBE_EXTERNAL_MEDIA_VOLUME_ROOT || '').trim();

const stagingRoot = path.resolve(process.env.YOURTUBE_TORRENT_STAGING_DIR || path.join(dataDirectory, 'torrent-staging'));
const localStagingRoot = path.resolve(process.env.YOURTUBE_LOCAL_TORRENT_STAGING_DIR || path.join(dataDirectory, 'torrent-staging'));
const externalStagingRoot = process.env.YOURTUBE_EXTERNAL_TORRENT_STAGING_DIR
  ? path.resolve(process.env.YOURTUBE_EXTERNAL_TORRENT_STAGING_DIR) : '';
const localMediaDirectory = path.resolve(process.env.YOURTUBE_LOCAL_MEDIA_DIR || path.join(dataDirectory, 'media'));
const inboxDirectories = [...new Set([torrentDirectory, path.join(localMediaDirectory, 'torrents')]
  .flatMap(directory => [directory, path.join(directory, 'incoming')]))];
const spaceChecks = new Map();

async function hasTorrentStorageSpace(directory) {
  const prior = spaceChecks.get(directory);
  if (prior && Date.now() - prior.at < 5_000) return prior.available;
  const onExternalVolume = externalMediaVolumeRoot && isWithinStorageRoot(externalMediaVolumeRoot, directory);
  if (onExternalVolume && await externalMediaVolumeUnavailableNow()) return false;
  const free = await storageFreeBytes(directory);
  const available = free !== null && free >= DEFAULT_STORAGE_RESERVE_BYTES;
  spaceChecks.set(directory, { at: Date.now(), available });
  return available;
}

async function torrentStagingDirectory(infoHash) {
  const roots = [...new Set([stagingRoot, externalStagingRoot, localStagingRoot].filter(Boolean))];
  for (const root of roots) {
    if (root === externalStagingRoot && await externalMediaVolumeUnavailableNow()) continue;
    const candidate = path.join(root, infoHash);
    if ((await stat(candidate).catch(() => null))?.isDirectory()) return candidate;
  }
  const root = await hasTorrentStorageSpace(stagingRoot) ? stagingRoot : localStagingRoot;
  return path.join(root, infoHash);
}

const acquisitionStatusPath = path.join(dataDirectory, 'torrent-acquisition-status.json');
const processedDirectory = path.join(dataDirectory, 'torrents', 'processed');
const failedDirectory = path.join(dataDirectory, 'torrents', 'failed');
const collectionsDirectory = path.join(dataDirectory, 'torrents', 'collections');
const plansDirectory = path.join(dataDirectory, 'torrents', 'plans');
const retryRequestsDirectory = path.join(dataDirectory, 'torrents', 'retry-requests');
const supportedVideoExtensions = new Set(['.mkv', '.mp4', '.webm']);
const supportedSubtitleExtensions = new Set(['.ass', '.srt', '.ssa', '.vtt']);
const MAX_ACTIVE_TORRENT_WORKERS = 2;
const QBITTORRENT_UNAVAILABLE_RETRY_MS = 60 * 60_000;
const retryByPath = new Map();
const failureCounts = new Map();
const stableFileObservations = new Map();
const activeWorkerJobs = new Map();
const activeInfoHashes = new Set();
const activeTorrents = new Set();
const activeQbittorrentHashes = new Set();
const activeImporters = new Set();
const activeTorrentStops = new Set();
const acquisitionStatuses = new Map();
const activeReconciliationHashes = new Set();
const reconciliationRetryAt = new Map();
const jobStorage = new AsyncLocalStorage();
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
let stopping = false;
let client = null;
let torrentBackend = 'webtorrent';
let qbittorrent = null;
let qbittorrentStartupError = '';
let qbittorrentReady = false;
let qbittorrentNextProbeAt = 0;
let scanTimer = null;
let inboxWatchers = [];
let scanningInbox = false;
let acquisitionStatus = { status: 'idle' };
let acquisitionStatusWrite = Promise.resolve();
let acquisitionStatusHeartbeat = null;
let importerLock = Promise.resolve();
let reconciliationTimer = null;
let reconciliationTask = null;
let torrentStatusDatabase = null;
let lastReconciliationErrorAt = 0;
let lastQBittorrentUnavailableLogAt = 0;

function getCurrentJob() { return jobStorage.getStore()?.job || null; }
function setCurrentJob(job) {
  const store = jobStorage.getStore();
  if (store) store.job = job;
}

const currentJob = new Proxy({}, {
  get(_target, property) { return getCurrentJob()?.[property]; }
});

class PermanentTorrentError extends Error {
  constructor(message) { super(message); this.name = 'PermanentTorrentError'; }
}

class TrackerClientRejectedError extends Error {
  constructor(message) { super(message); this.name = 'TrackerClientRejectedError'; }
}

async function loadTorrentClientSettings() {
  const settingsPath = path.resolve(process.env.YOURTUBE_TORRENT_CONFIG || path.join(dataDirectory, 'torrent-client.json'));
  let fileSettings = {};
  try {
    const serialized = await readFile(settingsPath, 'utf8');
    fileSettings = JSON.parse(serialized);
    if (!fileSettings || typeof fileSettings !== 'object' || Array.isArray(fileSettings)) {
      throw new Error('Expected a JSON object.');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Could not read ${settingsPath}: ${error.message || error}`);
  }
  return {
    path: settingsPath,
    backend: String(process.env.YOURTUBE_TORRENT_BACKEND || fileSettings.backend || 'webtorrent').trim().toLowerCase(),
    url: process.env.YOURTUBE_QBITTORRENT_URL || fileSettings.url || '',
    username: process.env.YOURTUBE_QBITTORRENT_USERNAME || fileSettings.username || '',
    password: process.env.YOURTUBE_QBITTORRENT_PASSWORD || fileSettings.password || ''
  };
}

function log(message) {
  console.log(`[torrent-folder] ${message}`);
}

function isQBittorrentUnavailableError(error) {
  return error?.status == null && /Could not reach the qBittorrent Web UI|qBittorrent Web UI request timed out|fetch failed|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i.test(String(error?.message || error));
}

async function markQBittorrentUnavailable(error, { infoHash = '', previous = null } = {}) {
  const now = Date.now();
  const wasReady = qbittorrentReady;
  qbittorrentReady = false;
  qbittorrentNextProbeAt = now + QBITTORRENT_UNAVAILABLE_RETRY_MS;
  if (wasReady || now - lastQBittorrentUnavailableLogAt >= QBITTORRENT_UNAVAILABLE_RETRY_MS) {
    lastQBittorrentUnavailableLogAt = now;
    log(`qBittorrent Web UI is unreachable; next background check in 1 hour: ${error?.message || error}`);
  }
  await publishAcquisitionStatus({
    ...(previous || {}),
    ...(infoHash ? { infoHash } : {}),
    status: 'waiting-backend', stage: 'Waiting for qBittorrent',
    message: error?.message || 'The qBittorrent Web UI is not reachable yet.'
  });
}

function formatBytes(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && scaled >= 1024; index += 1) {
    scaled /= 1024;
    unit = units[index];
  }
  return `${scaled.toFixed(scaled >= 10 ? 0 : 1)} ${unit}`;
}

function acquisitionStatusSnapshot() {
  const jobs = [...acquisitionStatuses.values()].sort((left, right) =>
    String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
  const activeHashes = new Set([
    ...[...activeWorkerJobs.values()].map(job => String(job.infoHash || '').toLowerCase()),
    ...activeReconciliationHashes
  ].filter(Boolean));
  const activeJobs = jobs.filter(job => activeHashes.has(String(job.infoHash || '').toLowerCase()));
  const primary = activeJobs[0] || jobs[0] || acquisitionStatus;
  return {
    ...primary,
    backend: torrentBackend,
    workerSlots: MAX_ACTIVE_TORRENT_WORKERS,
    activeCount: activeWorkerJobs.size + activeReconciliationHashes.size,
    activeJobs,
    jobs
  };
}

function writeAcquisitionStatusSnapshot() {
  const serialized = `${JSON.stringify(acquisitionStatusSnapshot())}\n`;
  acquisitionStatusWrite = acquisitionStatusWrite.then(async () => {
    const temporaryPath = `${acquisitionStatusPath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, serialized, { mode: 0o600 });
    await rename(temporaryPath, acquisitionStatusPath);
  }).catch(error => {
    console.warn(`[torrent-folder] Could not publish acquisition progress: ${error.message || error}`);
  });
  return acquisitionStatusWrite;
}

function publishAcquisitionStatus(next = acquisitionStatus) {
  const updated = { ...next, backend: torrentBackend, updatedAt: new Date().toISOString() };
  if (updated.infoHash) acquisitionStatuses.set(String(updated.infoHash).toLowerCase(), updated);
  else acquisitionStatus = updated;
  return writeAcquisitionStatusSnapshot();
}

function clearAcquisitionStatus(infoHash = '') {
  if (infoHash) {
    acquisitionStatuses.delete(String(infoHash).toLowerCase());
    return writeAcquisitionStatusSnapshot();
  }
  acquisitionStatuses.clear();
  acquisitionStatus = { status: 'idle', backend: torrentBackend, updatedAt: new Date().toISOString() };
  return publishAcquisitionStatus(acquisitionStatus);
}

function collectionFile(infoHash) { return path.join(collectionsDirectory, `${infoHash}.json`); }
function planFile(infoHash) { return path.join(plansDirectory, `${infoHash}.json`); }

async function readJsonFile(filePath) {
  try { return JSON.parse(await readFile(filePath, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}

async function writeJsonFile(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await rename(temporaryPath, filePath);
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

function allEpisodeNumbers(count) { return Array.from({ length: count }, (_, index) => index + 1); }

async function readTorrentPlan(infoHash, episodeCount) {
  const saved = await readJsonFile(planFile(infoHash));
  const all = allEpisodeNumbers(episodeCount);
  const valid = values => [...new Set((Array.isArray(values) ? values : [])
    .map(Number).filter(number => Number.isInteger(number) && number >= 1 && number <= episodeCount))];
  const includedEpisodes = saved && Array.isArray(saved.includedEpisodes)
    ? valid(saved.includedEpisodes) : all;
  const episodeOrder = saved && Array.isArray(saved.episodeOrder) ? valid(saved.episodeOrder) : [...includedEpisodes];
  for (const number of includedEpisodes) if (!episodeOrder.includes(number)) episodeOrder.push(number);
  return {
    infoHash, includedEpisodes, episodeOrder,
    paused: Boolean(saved?.paused), startImmediately: Boolean(saved?.startImmediately),
    updatedAt: saved?.updatedAt || ''
  };
}

async function updateCollection(collection, mutator) {
  if (!collection) return;
  mutator(collection);
  collection.updatedAt = new Date().toISOString();
  await writeJsonFile(collectionFile(collection.infoHash), collection);
}

async function waitForCollectionStart(infoHash, collection) {
  const episodeCount = collection.episodes.length;
  let lastStatusAt = 0;
  while (!stopping) {
    const plan = await readTorrentPlan(infoHash, episodeCount);
    if (plan.paused) {
      collection.state = 'paused';
      await writeJsonFile(collectionFile(infoHash), collection);
      await publishAcquisitionStatus({
        status: 'paused', stage: 'Paused by you', title: collection.title,
        manifestName: collection.manifestName, infoHash, episodeNumber: 0,
        episodeCount, cooldownUntil: collection.cooldownUntil,
        message: 'This pack is paused. Other queued torrents can continue.'
      });
      return null;
    }
    const remainingMs = Math.max(0, Date.parse(collection.cooldownUntil || '') - Date.now());
    if (plan.startImmediately || remainingMs <= 0) return plan;
    const now = Date.now();
    if (now - lastStatusAt >= 5_000) {
      lastStatusAt = now;
      collection.state = 'cooldown';
      await writeJsonFile(collectionFile(infoHash), collection);
      await publishAcquisitionStatus({
        status: 'cooldown',
        stage: 'Episode selection window',
        title: collection.title, manifestName: collection.manifestName, infoHash,
        episodeNumber: 0, episodeCount, cooldownUntil: collection.cooldownUntil,
        message: 'Choose episodes within the first minute; all episodes are selected by default.'
      });
    }
    await wait(Math.min(1_000, remainingMs || 1_000));
  }
  throw Object.assign(new Error('Torrent acquisition stopped during the episode selection window.'), { code: 'WORKER_STOPPED' });
}

async function wait(ms) {
  if (stopping) return;
  await new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function basenameWithoutExtension(filePath) {
  return path.basename(filePath, path.extname(filePath));
}

function subtitlesForVideo(video, subtitleFiles) {
  const videoDirectory = path.posix.dirname(video.path);
  const videoStem = basenameWithoutExtension(video.path).toLocaleLowerCase();
  return subtitleFiles.filter(subtitle => {
    if (path.posix.dirname(subtitle.path) !== videoDirectory) return false;
    const subtitleStem = basenameWithoutExtension(subtitle.path).toLocaleLowerCase();
    return subtitleStem === videoStem || subtitleStem.startsWith(`${videoStem}.`);
  });
}

function manifestFileForWebTorrent(webTorrentFile, manifest, torrentName) {
  const candidates = [webTorrentFile.path, webTorrentFile.name]
    .filter(Boolean)
    .map(value => String(value).replaceAll('\\', '/').replace(/^\/+/, ''));
  return manifest.files.find(file => candidates.some(candidate => candidate === file.path
    || candidate.endsWith(`/${file.path}`)
    || candidate === `${torrentName}/${file.path}`
    || candidate.endsWith(`/${torrentName}/${file.path}`))) || null;
}

function manifestFileForQBittorrent(qbittorrentFile, manifest) {
  const candidate = String(qbittorrentFile.name || '').replaceAll('\\', '/').replace(/^\/+/, '');
  return manifest.files.find(file => candidate === file.path
    || candidate.endsWith(`/${file.path}`)
    || candidate === `${manifest.torrentName}/${file.path}`
    || candidate.endsWith(`/${manifest.torrentName}/${file.path}`)) || null;
}

async function findDownloadedFile(stagingDirectory, manifestPath, expectedSize, torrentName) {
  const safeRelative = safeTorrentPath(manifestPath);
  const pathCandidates = [
    path.join(stagingDirectory, safeTorrentPath(torrentName), safeRelative),
    path.join(stagingDirectory, safeRelative),
    path.join(stagingDirectory, path.basename(safeTorrentPath(torrentName)), safeRelative)
  ];
  for (const candidate of pathCandidates) {
    const info = await stat(candidate).catch(() => null);
    if (info?.isFile() && info.size === expectedSize) return candidate;
  }

  const wantedSuffix = `/${safeRelative}`;
  const stack = [{ directory: stagingDirectory, depth: 0 }];
  while (stack.length) {
    const current = stack.pop();
    if (current.depth > 20) continue;
    const entries = await readdir(current.directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const candidate = path.join(current.directory, entry.name);
      if (entry.isDirectory()) stack.push({ directory: candidate, depth: current.depth + 1 });
      else if (entry.isFile() && (entry.name === path.basename(safeRelative))) {
        const info = await stat(candidate).catch(() => null);
        const normalized = `/${path.relative(stagingDirectory, candidate).split(path.sep).join('/')}`;
        if (info?.size === expectedSize && (normalized === wantedSuffix || normalized.endsWith(wantedSuffix))) return candidate;
      }
    }
  }
  throw new Error(`WebTorrent completed ${manifestPath}, but its staged file was not found.`);
}

function waitForSelectedFiles(torrent, selectedFiles, totalBytes, infoHash, getAbortError = null, getEpisodeDecision = null) {
  return new Promise((resolve, reject) => {
    let lastLogAt = 0;
    let lastStatusAt = 0;
    let settled = false;
    let checking = false;
    let pausedByPlan = false;
    const cleanup = () => {
      clearInterval(progressTimer);
      torrent.off('error', onError);
      torrent.off('download', checkComplete);
      torrent.off('done', checkComplete);
      activeTorrentStops.delete(stop);
    };
    const finish = (error, outcome = 'complete') => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(outcome);
    };
    const onError = error => finish(error);
    const checkComplete = () => {
      if (stopping) { finish(Object.assign(new Error('Torrent acquisition stopped for server shutdown.'), { code: 'WORKER_STOPPED' })); return; }
      const abortError = getAbortError?.();
      if (abortError) { finish(abortError); return; }
      if (selectedFiles.every(file => Number(file.progress) >= 1)) finish(null, 'complete');
    };
    const stop = () => finish(Object.assign(new Error('Torrent acquisition stopped for server shutdown.'), { code: 'WORKER_STOPPED' }));
    const progressTimer = setInterval(() => { void (async () => {
      if (checking || settled) return;
      checking = true;
      try {
      if (stopping) { stop(); return; }
      const decision = await getEpisodeDecision?.();
      if (decision === 'paused' || decision === 'space-paused') {
        if (!pausedByPlan) {
          selectedFiles.forEach(file => file.deselect());
          pausedByPlan = true;
          await publishAcquisitionStatus({ status: 'paused', stage: decision === 'space-paused' ? 'Waiting for storage space' : 'Paused by you', title: currentJob?.title || 'Torrent media', manifestName: currentJob?.manifestName || '', infoHash, filePath: currentJob?.filePath || '', episodeNumber: currentJob?.episodeNumber || 1, episodeCount: currentJob?.episodeCount || 1, bytesDone: 0, totalBytes, percent: 0, downloadSpeed: 0, uploadSpeed: 0, peerCount: Number(torrent.numPeers) || 0, seeds: Number(torrent.numSeeds) || 0, leechers: Number(torrent.numPeers) || 0 });
        }
        return;
      }
      if (pausedByPlan) {
        selectedFiles.forEach(file => file.select());
        pausedByPlan = false;
      }
      if (decision === 'skip' || decision === 'preempt') {
        selectedFiles.forEach(file => file.deselect());
        finish(null, decision);
        return;
      }
      checkComplete();
      if (settled) return;
      const now = Date.now();
      const completeBytes = selectedFiles.reduce((sum, file) => sum + Math.floor((Number(file.progress) || 0) * file.length), 0);
      if (now - lastStatusAt >= 5_000) {
        lastStatusAt = now;
        void publishAcquisitionStatus({
          status: Number(torrent.downloadSpeed) > 0 ? 'downloading' : 'stalled',
          stage: Number(torrent.downloadSpeed) > 0 ? 'Downloading from peers' : 'Waiting for data from peers',
          title: currentJob?.title || 'Torrent media',
          manifestName: currentJob?.manifestName || '',
          infoHash,
          filePath: currentJob?.filePath || '',
          episodeNumber: currentJob?.episodeNumber || 1,
          episodeCount: currentJob?.episodeCount || 1,
          bytesDone: completeBytes,
          totalBytes,
          percent: totalBytes ? Math.min(100, completeBytes / totalBytes * 100) : 0,
          downloadSpeed: Number(torrent.downloadSpeed) || 0,
          uploadSpeed: Number(torrent.uploadSpeed) || 0,
          peerCount: Number(torrent.numPeers) || 0,
          seeds: Number(torrent.numSeeds) || 0,
          leechers: Number(torrent.numPeers) || 0
        });
      }
      if (now - lastLogAt < 15_000) return;
      lastLogAt = now;
      const percent = totalBytes ? (completeBytes / totalBytes * 100).toFixed(1) : '0.0';
      log(`${infoHash.slice(0, 10)} · ${formatBytes(completeBytes)} / ${formatBytes(totalBytes)} (${percent}%) · ${torrent.numPeers || 0} peers · ${formatBytes(torrent.downloadSpeed || 0)}/s`);
      } catch (error) { finish(error); }
      finally { checking = false; }
    })(); }, 1_000);
    progressTimer.unref?.();
    torrent.on('error', onError);
    torrent.on('download', checkComplete);
    torrent.on('done', checkComplete);
    activeTorrentStops.add(stop);
    checkComplete();
  });
}

async function waitForQBittorrentFiles(infoHash, selectedFiles, totalBytes, getEpisodeDecision = null) {
  let lastLogAt = 0;
  let lastTrackerCheckAt = 0;
  let pausedByPlan = false;
  activeQbittorrentHashes.add(infoHash);
  while (!stopping) {
    const decision = await getEpisodeDecision?.();
    if (decision === 'paused' || decision === 'space-paused') {
      if (!pausedByPlan) {
        await qbittorrent.pause(infoHash);
        pausedByPlan = true;
        await publishAcquisitionStatus({
          status: 'paused', stage: decision === 'space-paused' ? 'Waiting for storage space' : 'Paused by you', title: currentJob?.title || 'Torrent media',
          manifestName: currentJob?.manifestName || '', infoHash,
          filePath: currentJob?.filePath || '', episodeNumber: currentJob?.episodeNumber || 1,
          episodeCount: currentJob?.episodeCount || 1, bytesDone: 0, totalBytes,
          percent: 0, downloadSpeed: 0, uploadSpeed: 0, peerCount: 0, seeds: 0, leechers: 0
        });
      }
      await wait(1_000);
      continue;
    }
    if (pausedByPlan) {
      await qbittorrent.resume(infoHash);
      pausedByPlan = false;
    }
    if (decision === 'skip' || decision === 'preempt') {
      await qbittorrent.setFilePriority(infoHash, selectedFiles.map(file => file.id), 0);
      await qbittorrent.pause(infoHash);
      return decision;
    }
    const [torrent] = await qbittorrent.listTorrents(infoHash);
    if (!torrent) throw new Error(`qBittorrent no longer has torrent ${infoHash.slice(0, 10)}.`);
    const files = await qbittorrent.getFiles(infoHash);
    const filesById = new Map(files.map((file, position) => [Number(file.index ?? file.id ?? position), file]));
    const selectedNow = selectedFiles.map(file => filesById.get(file.id)).filter(Boolean);
    if (selectedNow.length !== selectedFiles.length) throw new Error('qBittorrent’s file list changed during acquisition.');
    if (selectedNow.every(file => Number(file.progress) >= 0.999999)) {
      await qbittorrent.pause(infoHash);
      return;
    }

    if (['error', 'missingFiles'].includes(String(torrent.state))) {
      const trackerMessages = Date.now() - lastTrackerCheckAt >= 30_000
        ? await qbittorrent.getTrackers(infoHash).then(items => items.map(item => item.msg || '')).catch(() => [])
        : [];
      lastTrackerCheckAt = Date.now();
      const rejection = trackerMessages.find(message => /not on (?:the )?whitelist/i.test(message));
      if (rejection) throw new TrackerClientRejectedError(`The tracker rejected qBittorrent: ${rejection}`);
      throw new Error(`qBittorrent reports torrent state “${torrent.state}”.`);
    }

    const now = Date.now();
    const state = String(torrent.state || '');
    const bytesDone = selectedNow.reduce((sum, file) => sum + Math.floor((Number(file.progress) || 0) * Number(file.size || 0)), 0);
    const peerCount = Number(torrent.num_peers) || (Number(torrent.num_seeds) || 0) + (Number(torrent.num_leechs) || 0);
    await publishAcquisitionStatus({
      status: /stalled/i.test(state) ? 'stalled' : 'downloading',
      stage: /stalled/i.test(state) ? 'Waiting for peers' : 'Downloading from peers',
      title: currentJob?.title || path.basename(selectedFiles[0]?.path || 'Torrent video'),
      manifestName: currentJob?.manifestName || '',
      infoHash,
      filePath: currentJob?.filePath || selectedFiles[0]?.path || '',
      episodeNumber: currentJob?.episodeNumber || 1,
      episodeCount: currentJob?.episodeCount || 1,
      bytesDone,
      totalBytes,
      percent: totalBytes ? Math.min(100, bytesDone / totalBytes * 100) : 0,
      downloadSpeed: Number(torrent.dlspeed) || 0,
      uploadSpeed: Number(torrent.upspeed) || 0,
      peerCount,
      seeds: Number(torrent.num_seeds) || 0,
      leechers: Number(torrent.num_leechs) || 0,
      etaSeconds: Number(torrent.eta),
      clientState: state
    });
    if (now - lastLogAt >= 15_000) {
      lastLogAt = now;
      const percent = totalBytes ? (bytesDone / totalBytes * 100).toFixed(1) : '0.0';
      log(`${infoHash.slice(0, 10)} · ${formatBytes(bytesDone)} / ${formatBytes(totalBytes)} (${percent}%) · ${peerCount} peers · ${formatBytes(torrent.dlspeed || 0)}/s`);
    }
    if (now - lastTrackerCheckAt >= 30_000) {
      lastTrackerCheckAt = now;
      const trackerMessages = await qbittorrent.getTrackers(infoHash).then(items => items.map(item => item.msg || '')).catch(() => []);
      const rejection = trackerMessages.find(message => /not on (?:the )?whitelist/i.test(message));
      if (rejection) throw new TrackerClientRejectedError(`The tracker rejected qBittorrent: ${rejection}`);
    }
    await wait(5_000);
  }
  throw Object.assign(new Error('Torrent acquisition stopped for server shutdown.'), { code: 'WORKER_STOPPED' });
}

async function runImporter(args) {
  const previousImport = importerLock;
  let releaseImport;
  importerLock = new Promise(resolve => { releaseImport = resolve; });
  await previousImport;
  try {
    const importMediaDirectory = await hasTorrentStorageSpace(mediaDirectory) ? mediaDirectory : localMediaDirectory;
    return await new Promise((resolve, reject) => {
    if (stopping) { reject(Object.assign(new Error('Torrent acquisition stopped.'), { code: 'WORKER_STOPPED' })); return; }
    const child = spawn(process.execPath, [path.join(root, 'scripts', 'import-torrent.js'), ...args], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, YOURTUBE_MEDIA_DIR: importMediaDirectory }
    });
    activeImporters.add(child);
    let settled = false;
    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      activeImporters.delete(child);
      if (error) reject(error);
      else if (code === 0) resolve();
      else reject(Object.assign(new Error(`Torrent media importer exited with code ${code ?? 'unknown'}.`), { code: 'IMPORT_FAILED' }));
    };
    child.once('error', error => finish(error));
    child.once('close', (code, signal) => finish(signal ? new Error(`Torrent media importer ended with ${signal}.`) : null, code));
    if (stopping) child.kill('SIGINT');
    });
  } finally {
    releaseImport();
  }
}

async function writeQBittorrentOwnershipMarker(stagingDirectory, infoHash) {
  const markerPath = path.join(stagingDirectory, '.yourtube-torrent.json');
  const temporaryPath = `${markerPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify({ infoHash, owner: 'yourtube' })}\n`, { flag: 'w', mode: 0o600 });
  await rename(temporaryPath, markerPath);
}

async function isQBittorrentTorrentManaged(stagingDirectory, infoHash, torrent) {
  if (!torrent || path.resolve(torrent.save_path || '') !== path.resolve(stagingDirectory)) return false;
  try {
    const marker = JSON.parse(await readFile(path.join(stagingDirectory, '.yourtube-torrent.json'), 'utf8'));
    return marker?.owner === 'yourtube' && marker?.infoHash === infoHash;
  } catch { return false; }
}

function getTorrentStatusDatabase() {
  if (torrentStatusDatabase) return torrentStatusDatabase;
  const isRepositoryDefault = path.resolve(dataDirectory) === path.resolve(root, 'data');
  const databasePath = path.join(dataDirectory, isRepositoryDefault ? 'yourtube.runtime.sqlite' : 'yourtube.sqlite');
  if (!existsSync(databasePath)) return null;
  try {
    torrentStatusDatabase = new DatabaseSync(databasePath);
    torrentStatusDatabase.exec('PRAGMA busy_timeout = 10000; PRAGMA query_only = ON;');
    return torrentStatusDatabase;
  } catch (error) {
    torrentStatusDatabase?.close();
    torrentStatusDatabase = null;
    throw error;
  }
}

function getTorrentMediaRows(infoHash) {
  const database = getTorrentStatusDatabase();
  if (!database) return new Map();
  const rows = database.prepare(`SELECT t.torrent_path AS torrentPath, t.video_id AS id,
      t.file_extension AS fileExtension, d.status AS status
    FROM torrent_media_sources t LEFT JOIN downloads d ON d.video_id = t.video_id
    WHERE t.info_hash = ?`).all(infoHash);
  return new Map(rows.map(row => [row.torrentPath, row]));
}

async function findArchivedTorrentManifest(infoHash, entries, preferredName = '') {
  const suffix = `-${infoHash}.torrent`;
  const candidates = entries.filter(entry => entry.isFile()
      && (entry.name === `${infoHash}.torrent` || entry.name.endsWith(suffix) || entry.name === preferredName))
    .map(entry => path.join(processedDirectory, entry.name));
  for (const candidate of candidates) {
    if (await inspectTorrentInfoHash(candidate) === infoHash) return candidate;
  }
  return '';
}

function qbittorrentFileForEpisode(files, episode) {
  const relative = String(episode.path || '').replaceAll('\\', '/').replace(/^\/+/, '');
  const expectedSize = Number(episode.fileSizeBytes ?? episode.length) || 0;
  if (!relative || !expectedSize) return null;
  const candidates = files.filter(file => {
    const name = String(file.name || '').replaceAll('\\', '/').replace(/^\/+/, '');
    return (name === relative || name.endsWith(`/${relative}`)) && Number(file.size) === expectedSize;
  });
  if (candidates.length === 1) return candidates[0];
  const basename = path.posix.basename(relative);
  const basenameMatches = files.filter(file => path.posix.basename(String(file.name || '').replaceAll('\\', '/')) === basename
    && Number(file.size) === expectedSize);
  return basenameMatches.length === 1 ? basenameMatches[0] : null;
}

async function isTorrentEpisodeLocallyReady(episode, mediaRow) {
  if (!mediaRow) return episode.state === 'saved';
  if (mediaRow.status !== 'ready') return false;
  const extension = String(mediaRow.fileExtension || path.extname(episode.path || '').slice(1)).toLowerCase();
  const mediaExtension = extension === 'mkv' ? 'mp4' : extension;
  for (const directory of torrentMediaSearchDirectories) {
    const info = await stat(path.join(directory, `${mediaRow.id}.${mediaExtension}`)).catch(() => null);
    if (info?.isFile()) return true;
  }
  return false;
}

async function externalMediaVolumeUnavailableNow() {
  if (externalMediaStorageUnavailable) return true;
  if (!externalMediaVolumeRoot || !externalMediaVolumeRoot.startsWith('/Volumes/')) return false;
  const [volumeInfo, volumesInfo] = await Promise.all([
    stat(externalMediaVolumeRoot).catch(() => null), stat('/Volumes').catch(() => null)
  ]);
  return !volumeInfo?.isDirectory() || !volumesInfo?.isDirectory() || volumeInfo.dev === volumesInfo.dev;
}

function destroyTorrent(torrent) {
  if (!torrent || torrent.destroyed) return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    const finish = () => { if (settled) return; settled = true; resolve(); };
    const timer = setTimeout(finish, 8_000);
    timer.unref?.();
    try {
      torrent.destroy({ destroyStore: false }, () => { clearTimeout(timer); finish(); });
    } catch { clearTimeout(timer); finish(); }
  });
}

async function archiveTorrent(sourcePath, destinationDirectory, label, destinationName = '') {
  await mkdir(destinationDirectory, { recursive: true });
  const base = path.basename(destinationName || sourcePath);
  let destination = path.join(destinationDirectory, base);
  if (await stat(destination).catch(() => null)) destination = path.join(destinationDirectory, `${Date.now()}-${base}`);
  try {
    await rename(sourcePath, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    const temporary = `${destination}.copying-${process.pid}.part`;
    try {
      await copyFile(sourcePath, temporary, fsConstants.COPYFILE_EXCL);
      await rename(temporary, destination);
      await unlink(sourcePath);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
  log(`${label}: ${destination}`);
}

async function getEpisodeDecision(infoHash, episodeNumber, pendingEpisodeNumbers, episodeCount) {
  const plan = await readTorrentPlan(infoHash, episodeCount);
  if (plan.paused) return 'paused';
  if (!plan.includedEpisodes.includes(episodeNumber)) return 'skip';
  if (currentJob.stagingDirectory && !await hasTorrentStorageSpace(currentJob.stagingDirectory)) return 'space-paused';
  const nextNumber = plan.episodeOrder.find(number => pendingEpisodeNumbers.has(number) && plan.includedEpisodes.includes(number));
  return nextNumber && nextNumber !== episodeNumber ? 'preempt' : '';
}

async function processTorrentWithQBittorrent({ torrentPath, torrentBytes, infoHash, manifest, videos, episodeSubtitles, selectedManifestFiles, stagingDirectory, collectionTitle, collection }) {
  let [torrent] = await qbittorrent.listTorrents(infoHash);
  let managedByYourTube = await isQBittorrentTorrentManaged(stagingDirectory, infoHash, torrent);
  if (torrent && !managedByYourTube) {
    throw new Error('This torrent is already in qBittorrent outside YourTube’s staging folder. YourTube left it untouched; remove that qBittorrent entry before retrying acquisition here.');
  }
  if (!torrent) {
    await mkdir(stagingDirectory, { recursive: true });
    await writeQBittorrentOwnershipMarker(stagingDirectory, infoHash);
    const result = await qbittorrent.addTorrent(torrentBytes, path.basename(torrentPath), stagingDirectory);
    if (result && result !== 'Ok.') log(`qBittorrent add response: ${result}`);
    for (let attempt = 0; attempt < 15 && !torrent && !stopping; attempt += 1) {
      await wait(1_000);
      [torrent] = await qbittorrent.listTorrents(infoHash);
    }
    if (!torrent) throw new Error('qBittorrent accepted the manifest but did not list the torrent within 15 seconds.');
    managedByYourTube = await isQBittorrentTorrentManaged(stagingDirectory, infoHash, torrent);
    if (!managedByYourTube) throw new Error('qBittorrent added the torrent with an unexpected save path; YourTube will leave it untouched.');
  }
  if (stopping) throw Object.assign(new Error('Torrent acquisition stopped for server shutdown.'), { code: 'WORKER_STOPPED' });

  const savePath = path.resolve(torrent.save_path || stagingDirectory);
  const qbtFiles = await qbittorrent.getFiles(infoHash);
  const manifestFiles = new Map();
  qbtFiles.forEach((file, position) => {
    const manifestFile = manifestFileForQBittorrent(file, manifest);
    if (!manifestFile) return;
    const id = Number(file.index ?? file.id ?? position);
    if (Number(file.size) !== manifestFile.length) {
      throw new PermanentTorrentError(`qBittorrent’s file size did not match ${manifestFile.path}.`);
    }
    manifestFiles.set(manifestFile.path, { id, name: file.name, size: Number(file.size), progress: Number(file.progress) || 0 });
  });
  for (const file of selectedManifestFiles) {
    if (!manifestFiles.has(file.path)) throw new PermanentTorrentError(`qBittorrent could not map manifest file ${file.path}.`);
  }

  const allFileIds = qbtFiles.map((file, position) => Number(file.index ?? file.id ?? position));
  await qbittorrent.setFilePriority(infoHash, allFileIds, 0);
  await qbittorrent.setUploadLimit(infoHash, 0);
  const pendingEpisodeNumbers = new Set(allEpisodeNumbers(videos.length).filter(number =>
    collection?.episodes[number - 1]?.state !== 'saved'));
  let completedCount = videos.length - pendingEpisodeNumbers.size;
  try {
    while (!stopping) {
      let plan = await readTorrentPlan(infoHash, videos.length);
      if (plan.paused) {
        await qbittorrent.pause(infoHash);
        if (collection) await updateCollection(collection, current => { current.state = 'paused'; });
        await publishAcquisitionStatus({ status: 'paused', stage: 'Paused by you', title: currentJob?.title || collectionTitle, manifestName: path.basename(torrentPath), infoHash, episodeNumber: currentJob?.episodeNumber || 0, episodeCount: videos.length, bytesDone: 0, totalBytes: 0, percent: 0, downloadSpeed: 0, uploadSpeed: 0, peerCount: 0, seeds: 0, leechers: 0 });
        await wait(1_000);
        continue;
      }
      const episodeNumber = plan.episodeOrder.find(number => pendingEpisodeNumbers.has(number) && plan.includedEpisodes.includes(number));
      if (!episodeNumber) {
        if (!completedCount && !plan.includedEpisodes.length) {
          await publishAcquisitionStatus({ status: 'cooldown', stage: 'No episodes selected', title: currentJob?.title || collectionTitle, manifestName: path.basename(torrentPath), infoHash, episodeNumber: 0, episodeCount: videos.length, cooldownUntil: collection?.cooldownUntil || '', message: 'Choose an episode, or use Download all to continue.' });
          await wait(1_000);
          continue;
        }
        break;
      }
      const position = episodeNumber - 1;
      const video = videos[position];
      const episodeFiles = [video, ...episodeSubtitles.get(video)];
      const selectedFiles = episodeFiles.map(file => ({ ...manifestFiles.get(file.path), path: file.path }));
      const episodeBytes = episodeFiles.reduce((total, file) => total + file.length, 0);
      setCurrentJob({
        ...getCurrentJob(),
        filePath: video.path,
        episodeNumber,
        episodeCount: videos.length
      });
      if (collection) await updateCollection(collection, current => {
        current.state = 'downloading';
        current.episodes[position].state = 'downloading';
      });
      await publishAcquisitionStatus({
        status: 'connecting', stage: 'Connecting to peers', title: currentJob.title,
        manifestName: path.basename(torrentPath), infoHash, filePath: video.path,
        episodeNumber, episodeCount: videos.length,
        bytesDone: selectedFiles.reduce((sum, file) => sum + Math.floor((Number(file.progress) || 0) * file.size), 0),
        totalBytes: episodeBytes, percent: 0, downloadSpeed: 0, uploadSpeed: 0,
        peerCount: 0, seeds: 0, leechers: 0
      });
      log(`Waiting for episode ${episodeNumber}/${videos.length}: ${video.path}`);
      await qbittorrent.setFilePriority(infoHash, selectedFiles.map(file => file.id), 1);
      await qbittorrent.resume(infoHash);
      const decision = await waitForQBittorrentFiles(infoHash, selectedFiles, episodeBytes,
        () => getEpisodeDecision(infoHash, episodeNumber, pendingEpisodeNumbers, videos.length));
      if (decision === 'skip') {
        if (collection) await updateCollection(collection, current => { current.episodes[position].state = 'excluded'; });
        continue;
      }
      if (decision === 'preempt') {
        if (collection) await updateCollection(collection, current => { current.episodes[position].state = 'queued'; });
        continue;
      }

      const stagedVideo = await findDownloadedFile(savePath, video.path, video.length, manifest.torrentName);
      const subtitlePaths = await Promise.all(episodeSubtitles.get(video).map(subtitle =>
        findDownloadedFile(savePath, subtitle.path, subtitle.length, manifest.torrentName)));
      const importerArgs = [torrentPath, stagedVideo, '--torrent-path', video.path, '--verified-by-qbittorrent'];
      for (const subtitlePath of subtitlePaths) importerArgs.push('--subtitle', subtitlePath);
      if (manifest.multiFile) importerArgs.push(
        '--collection-title', collectionTitle,
        '--collection-position', String(position),
        '--collection-count', String(videos.length)
      );
      log(`Preparing video ${episodeNumber}/${videos.length}: ${video.path}`);
      if (collection) await updateCollection(collection, current => { current.episodes[position].state = 'verifying'; });
      await publishAcquisitionStatus({
        status: 'importing', stage: 'Verifying and adding to YourTube', title: currentJob.title,
        manifestName: path.basename(torrentPath), infoHash, filePath: video.path,
        episodeNumber, episodeCount: videos.length,
        bytesDone: episodeBytes, totalBytes: episodeBytes, percent: 100,
        downloadSpeed: 0, uploadSpeed: 0, peerCount: 0, seeds: 0, leechers: 0
      });
      await runImporter(importerArgs);
      await qbittorrent.setFilePriority(infoHash, selectedFiles.map(file => file.id), 0);
      pendingEpisodeNumbers.delete(episodeNumber);
      completedCount += 1;
      if (collection) await updateCollection(collection, current => { current.episodes[position].state = 'saved'; });
    }
  } catch (error) {
    if (!stopping) await qbittorrent.pause(infoHash).catch(() => {});
    throw error;
  } finally {
    activeQbittorrentHashes.delete(infoHash);
  }

  const acquiredFiles = await qbittorrent.getFiles(infoHash);
  const filesWithIds = acquiredFiles.map((file, index) => ({
    ...file, resolvedId: Number(file.index ?? file.id ?? index)
  }));
  const fileIds = filesWithIds.map(file => file.resolvedId);
  const seedableIds = filesWithIds.filter(file => Number(file.progress) >= 0.999999)
    .map(file => file.resolvedId);
  await qbittorrent.setFilePriority(infoHash, fileIds, 0);
  if (seedableIds.length) {
    // Keep the verified originals in qBittorrent's save path. YourTube may
    // remux/transcode a separate playable copy, but seeding must use the exact
    // bytes named by the torrent manifest.
    await qbittorrent.setFilePriority(infoHash, seedableIds, 1);
    await qbittorrent.setUploadLimit(infoHash, 0);
    await qbittorrent.resume(infoHash);
    log(`Completed acquisition; keeping ${seedableIds.length} verified torrent files in qBittorrent for seeding from ${stagingDirectory}.`);
  } else {
    await qbittorrent.pause(infoHash);
    log(`Completed acquisition, but qBittorrent reported no complete payload files to seed; retained ${stagingDirectory}.`);
  }
  if (collection) await updateCollection(collection, current => {
    current.state = 'complete';
    current.completedCount = completedCount;
    current.seedState = seedableIds.length ? 'seeding' : 'retained';
    current.episodes.forEach(episode => {
      if (episode.state !== 'saved') episode.state = 'excluded';
    });
  });
  await archiveTorrent(torrentPath, processedDirectory, `Imported ${completedCount} ${completedCount === 1 ? 'video' : 'videos'}`, `${infoHash}.torrent`);
  failureCounts.delete(torrentPath);
  retryByPath.delete(torrentPath);
  stableFileObservations.delete(torrentPath);
  return completedCount;
}

async function processTorrentFile(torrentPath) {
  const torrentStat = await stat(torrentPath).catch(() => null);
  if (!torrentStat?.isFile() || torrentStat.size <= 0 || torrentStat.size > 4 * 1024 * 1024) {
    throw new PermanentTorrentError('A .torrent file must be non-empty and no larger than 4 MiB.');
  }
  const bytes = await readFile(torrentPath);
  let parsed;
  let manifest;
  try {
    parsed = parseBencode(bytes);
    manifest = torrentFileList(parsed.info);
  } catch (error) {
    throw new PermanentTorrentError(error.message || 'The torrent manifest could not be read.');
  }
  const infoHash = createHash('sha1').update(bytes.subarray(parsed.infoStart, parsed.infoEnd)).digest('hex');
  const videos = manifest.files.filter(file => supportedVideoExtensions.has(path.extname(file.path).toLowerCase()));
  if (!videos.length) throw new PermanentTorrentError('The torrent contains no MP4, WebM, or MKV video files.');
  if (videos.some(file => !file.length)) throw new PermanentTorrentError('The torrent contains an empty video entry.');
  if (videos.length > 500) throw new PermanentTorrentError('This torrent contains more than 500 video files; YourTube declined the oversized collection.');

  const subtitleFiles = manifest.files.filter(file => supportedSubtitleExtensions.has(path.extname(file.path).toLowerCase()));
  const episodeSubtitles = new Map(videos.map(video => [video, subtitlesForVideo(video, subtitleFiles)]));
  const selectedManifestFiles = [...new Set(videos.flatMap(video => [video, ...episodeSubtitles.get(video)]))];
  const stagingDirectory = await torrentStagingDirectory(infoHash);
  if (await hasTorrentStorageSpace(stagingDirectory)) await mkdir(stagingDirectory, { recursive: true });
  const collectionTitle = manifest.multiFile
    ? path.basename(manifest.torrentName, path.extname(manifest.torrentName)).replace(/[._]+/g, ' ').trim().slice(0, 500) || manifest.torrentName
    : '';
  const isEpisodePack = manifest.multiFile && videos.length > 1;
  let collection = null;
  if (isEpisodePack) {
    const previousCollection = await readJsonFile(collectionFile(infoHash));
    const previousEpisodes = new Map((Array.isArray(previousCollection?.episodes) ? previousCollection.episodes : [])
      .map(episode => [episode.path, episode]));
    collection = {
      infoHash, title: collectionTitle, torrentName: manifest.torrentName,
      manifestName: path.basename(torrentPath),
      createdAt: previousCollection?.createdAt || new Date().toISOString(),
      state: 'cooldown', removedAt: '',
      cooldownUntil: previousCollection?.cooldownUntil || new Date(Date.now() + 60_000).toISOString(),
      episodes: videos.map((video, index) => {
        const previous = previousEpisodes.get(video.path);
        return {
          number: index + 1, path: video.path, title: path.basename(video.path),
          fileSizeBytes: video.length,
          state: previous?.state === 'saved' ? 'saved' : 'queued'
        };
      })
    };
    if (!await readJsonFile(planFile(infoHash)) || previousCollection?.removedAt) {
      const numbers = allEpisodeNumbers(videos.length);
      await writeJsonFile(planFile(infoHash), {
        infoHash, includedEpisodes: numbers, episodeOrder: numbers,
        paused: false, startImmediately: false, updatedAt: new Date().toISOString()
      });
    }
    await writeJsonFile(collectionFile(infoHash), collection);
  }
  setCurrentJob({ torrentPath, infoHash, stagingDirectory, title: collectionTitle || manifest.torrentName, manifestName: path.basename(torrentPath) });
  if (collection) {
    await publishAcquisitionStatus({
      status: 'cooldown', stage: 'Episode selection window', title: currentJob.title,
      manifestName: path.basename(torrentPath), infoHash, filePath: '',
      episodeNumber: 0, episodeCount: videos.length,
      cooldownUntil: collection.cooldownUntil,
      bytesDone: 0, totalBytes: 0, percent: 0, downloadSpeed: 0, uploadSpeed: 0,
      peerCount: 0, seeds: 0, leechers: 0,
      message: 'Choose episodes within the first minute; all episodes are selected by default.'
    });
    const plan = await waitForCollectionStart(infoHash, collection);
    if (!plan) {
      retryByPath.set(torrentPath, Date.now() + 5_000);
      setCurrentJob(null);
      return;
    }
    await updateCollection(collection, current => {
      current.state = 'downloading';
      current.includedEpisodes = plan.includedEpisodes;
      current.episodes.forEach(episode => {
        if (episode.state !== 'saved') episode.state = plan.includedEpisodes.includes(episode.number) ? 'queued' : 'excluded';
      });
    });
  } else {
    await publishAcquisitionStatus({
      status: 'preparing', stage: 'Reading torrent manifest', title: currentJob.title,
      manifestName: path.basename(torrentPath), infoHash, filePath: '',
      episodeNumber: 0, episodeCount: videos.length,
      bytesDone: 0, totalBytes: 0, percent: 0, downloadSpeed: 0, uploadSpeed: 0,
      peerCount: 0, seeds: 0, leechers: 0
    });
  }
  log(`Acquiring ${manifest.multiFile ? `${videos.length} videos from` : ''} “${currentJob.title}” (${infoHash}).`);
  if (torrentBackend === 'qbittorrent') {
    if (!qbittorrent) {
      setCurrentJob(null);
      throw new Error(qbittorrentStartupError || 'qBittorrent Web UI is not configured.');
    }
    let imported = false;
    try {
      await processTorrentWithQBittorrent({
        torrentPath, torrentBytes: bytes, infoHash, manifest, videos, episodeSubtitles,
        selectedManifestFiles, stagingDirectory, collectionTitle, collection
      });
      imported = true;
    } finally {
      if (!stopping) {
        setCurrentJob(null);
        if (imported) await clearAcquisitionStatus(infoHash);
      }
    }
    return;
  }
  const selected = new Map();
  let torrent;
  let trackerRejectedMessage = '';
  try {
    torrent = client.add(bytes, {
      path: stagingDirectory,
      deselect: true,
      destroyStoreOnDestroy: false,
      downloadLimit: -1,
      uploadLimit: 0
    });
    activeTorrents.add(torrent);
    torrent.on('warning', error => {
      const message = String(error.message || error);
      if (/not on (?:the )?whitelist/i.test(message)) {
        trackerRejectedMessage = message;
        return;
      }
      log(`${infoHash.slice(0, 10)} warning: ${message}`);
    });
    await new Promise((resolve, reject) => {
      const ready = () => { cleanup(); resolve(); };
      const failed = error => { cleanup(); reject(error); };
      const cleanup = () => { torrent.off('ready', ready); torrent.off('error', failed); };
      if (torrent.ready) { resolve(); return; }
      torrent.once('ready', ready);
      torrent.once('error', failed);
    });
    if (stopping) throw Object.assign(new Error('Torrent acquisition stopped for server shutdown.'), { code: 'WORKER_STOPPED' });

    for (const file of torrent.files) {
      const manifestFile = manifestFileForWebTorrent(file, manifest, manifest.torrentName);
      if (!manifestFile) continue;
      if (!selectedManifestFiles.includes(manifestFile)) continue;
      if (Number(file.length) !== manifestFile.length) throw new PermanentTorrentError(`WebTorrent metadata size did not match ${manifestFile.path}.`);
      selected.set(manifestFile.path, file);
    }
    for (const file of selectedManifestFiles) {
      if (!selected.has(file.path)) throw new PermanentTorrentError(`WebTorrent could not map manifest file ${file.path}.`);
    }
    const pendingEpisodeNumbers = new Set(allEpisodeNumbers(videos.length).filter(number =>
      collection?.episodes[number - 1]?.state !== 'saved'));
    let completedCount = videos.length - pendingEpisodeNumbers.size;
    while (!stopping) {
      const plan = await readTorrentPlan(infoHash, videos.length);
      if (plan.paused) {
        if (collection) await updateCollection(collection, current => { current.state = 'paused'; });
        await publishAcquisitionStatus({ status: 'paused', stage: 'Paused by you', title: currentJob.title, manifestName: path.basename(torrentPath), infoHash, episodeNumber: currentJob.episodeNumber || 0, episodeCount: videos.length, bytesDone: 0, totalBytes: 0, percent: 0, downloadSpeed: 0, uploadSpeed: 0, peerCount: Number(torrent.numPeers) || 0, seeds: Number(torrent.numSeeds) || 0, leechers: Number(torrent.numPeers) || 0 });
        await wait(1_000);
        continue;
      }
      const episodeNumber = plan.episodeOrder.find(number => pendingEpisodeNumbers.has(number) && plan.includedEpisodes.includes(number));
      if (!episodeNumber) {
        if (!completedCount && !plan.includedEpisodes.length) {
          await publishAcquisitionStatus({ status: 'cooldown', stage: 'No episodes selected', title: currentJob.title, manifestName: path.basename(torrentPath), infoHash, episodeNumber: 0, episodeCount: videos.length, cooldownUntil: collection?.cooldownUntil || '', message: 'Choose an episode, or use Download all to continue.' });
          await wait(1_000);
          continue;
        }
        break;
      }
      const position = episodeNumber - 1;
      const video = videos[position];
      const episodeFiles = [video, ...episodeSubtitles.get(video)];
      const selectedFiles = episodeFiles.map(file => selected.get(file.path));
      const episodeBytes = episodeFiles.reduce((total, file) => total + file.length, 0);
      setCurrentJob({ ...getCurrentJob(), filePath: video.path, episodeNumber, episodeCount: videos.length });
      if (collection) await updateCollection(collection, current => {
        current.state = 'downloading';
        current.episodes[position].state = 'downloading';
      });
      await publishAcquisitionStatus({
        status: 'connecting', stage: 'Connecting to peers', title: currentJob.title,
        manifestName: path.basename(torrentPath), infoHash, filePath: video.path,
        episodeNumber, episodeCount: videos.length,
        bytesDone: selectedFiles.reduce((sum, file) => sum + Math.floor((Number(file.progress) || 0) * file.length), 0),
        totalBytes: episodeBytes, percent: 0, downloadSpeed: 0, uploadSpeed: 0,
        peerCount: Number(torrent.numPeers) || 0, seeds: Number(torrent.numSeeds) || 0,
        leechers: Number(torrent.numPeers) || 0
      });
      log(`Waiting for episode ${episodeNumber}/${videos.length}: ${video.path}`);
      selectedFiles.forEach(file => file.select());
      const result = await waitForSelectedFiles(torrent, selectedFiles, episodeBytes, infoHash, () => trackerRejectedMessage
        ? new TrackerClientRejectedError(`The tracker rejected the WebTorrent client: ${trackerRejectedMessage}`)
        : null, () => getEpisodeDecision(infoHash, episodeNumber, pendingEpisodeNumbers, videos.length));
      if (result === 'skip') {
        if (collection) await updateCollection(collection, current => { current.episodes[position].state = 'excluded'; });
        continue;
      }
      if (result === 'preempt') {
        if (collection) await updateCollection(collection, current => { current.episodes[position].state = 'queued'; });
        continue;
      }
      if (stopping) throw Object.assign(new Error('Torrent acquisition stopped for server shutdown.'), { code: 'WORKER_STOPPED' });

      const stagedVideo = await findDownloadedFile(stagingDirectory, video.path, video.length, manifest.torrentName);
      const subtitlePaths = await Promise.all(episodeSubtitles.get(video).map(subtitle =>
        findDownloadedFile(stagingDirectory, subtitle.path, subtitle.length, manifest.torrentName)));
      const importerArgs = [torrentPath, stagedVideo, '--torrent-path', video.path, '--verified-by-webtorrent'];
      for (const subtitlePath of subtitlePaths) importerArgs.push('--subtitle', subtitlePath);
      if (manifest.multiFile) importerArgs.push(
        '--collection-title', collectionTitle,
        '--collection-position', String(position),
        '--collection-count', String(videos.length)
      );
      log(`Preparing video ${episodeNumber}/${videos.length}: ${video.path}`);
      if (collection) await updateCollection(collection, current => { current.episodes[position].state = 'verifying'; });
      await publishAcquisitionStatus({
        status: 'importing', stage: 'Verifying and adding to YourTube', title: currentJob.title,
        manifestName: path.basename(torrentPath), infoHash, filePath: video.path,
        episodeNumber, episodeCount: videos.length,
        bytesDone: episodeBytes, totalBytes: episodeBytes, percent: 100,
        downloadSpeed: 0, uploadSpeed: 0, peerCount: 0, seeds: 0, leechers: 0
      });
      await runImporter(importerArgs);
      selectedFiles.forEach(file => file.deselect());
      pendingEpisodeNumbers.delete(episodeNumber);
      completedCount += 1;
      if (collection) await updateCollection(collection, current => { current.episodes[position].state = 'saved'; });
    }

    await destroyTorrent(torrent);
    activeTorrents.delete(torrent);
    setCurrentJob(null);
    await clearAcquisitionStatus(infoHash);
    await rm(stagingDirectory, { recursive: true, force: true });
    if (collection) await updateCollection(collection, current => {
      current.state = 'complete';
      current.completedCount = completedCount;
      current.episodes.forEach(episode => {
        if (episode.state !== 'saved') episode.state = 'excluded';
      });
    });
    await archiveTorrent(torrentPath, processedDirectory, `Imported ${completedCount} ${completedCount === 1 ? 'video' : 'videos'}`, `${infoHash}.torrent`);
    failureCounts.delete(torrentPath);
    retryByPath.delete(torrentPath);
    stableFileObservations.delete(torrentPath);
  } finally {
    if (torrent && activeTorrents.has(torrent)) {
      await destroyTorrent(torrent);
      activeTorrents.delete(torrent);
    }
    if (!stopping) setCurrentJob(null);
  }
}

function torrentPayloadState(progress, priority, torrent) {
  if (progress >= 0.999999) return 'complete';
  if (Number(priority) === 0) return 'unselected';
  const state = String(torrent.state || '');
  if (/paused/i.test(state)) return 'paused';
  if (/stalled/i.test(state)) return 'stalled';
  if (/downloading|forced|metaDL|checkingDL|allocating|moving/i.test(state) || Number(torrent.dlspeed) > 0) return 'downloading';
  return 'queued';
}

function torrentPayloadPackState(percent, torrent) {
  if (percent >= 99.999) return 'complete';
  const state = String(torrent.state || '');
  if (/paused/i.test(state)) return 'paused';
  if (/stalled/i.test(state)) return 'stalled';
  if (/downloading|forced|metaDL|checkingDL|allocating|moving/i.test(state) || Number(torrent.dlspeed) > 0) return 'downloading';
  return 'queued';
}

async function reconcileManagedQBittorrentCollections() {
  if (reconciliationTask || stopping || torrentBackend !== 'qbittorrent' || !qbittorrent || !qbittorrentReady) return reconciliationTask;
  reconciliationTask = (async () => {
    const externalVolumeUnavailable = await externalMediaVolumeUnavailableNow();
    const [collectionEntries, processedEntries] = await Promise.all([
      readdir(collectionsDirectory, { withFileTypes: true }).catch(() => []),
      readdir(processedDirectory, { withFileTypes: true }).catch(() => [])
    ]);
    for (const entry of collectionEntries) {
      if (stopping || (torrentBackend === 'qbittorrent' && !qbittorrentReady)) break;
      if (!entry.isFile() || !/^[a-f0-9]{40}\.json$/i.test(entry.name)) continue;
      const infoHash = entry.name.slice(0, 40).toLowerCase();
      if (activeInfoHashes.has(infoHash) || activeQbittorrentHashes.has(infoHash)) continue;
      const retryAt = reconciliationRetryAt.get(infoHash) || 0;
      if (Date.now() < retryAt) continue;

      try {
        const collection = await readJsonFile(path.join(collectionsDirectory, entry.name));
        if (!collection || collection.infoHash !== infoHash || collection.removedAt || !Array.isArray(collection.episodes)) continue;
        const [torrent] = await qbittorrent.listTorrents(infoHash);
        const stagingDirectory = await torrentStagingDirectory(infoHash);
        if (!await isQBittorrentTorrentManaged(stagingDirectory, infoHash, torrent)) continue;
        const qbtFiles = await qbittorrent.getFiles(infoHash);
        const mediaRows = getTorrentMediaRows(infoHash);
        let changed = false;
        let bytesDone = 0;
        let bytesTotal = 0;
        const completedEpisodes = [];

        for (const episode of collection.episodes) {
          const expectedSize = Number(episode.fileSizeBytes) || 0;
          const qbtFile = qbittorrentFileForEpisode(qbtFiles, episode);
          if (!qbtFile || !expectedSize) continue;
          const fraction = Math.max(0, Math.min(1, Number(qbtFile.progress) || 0));
          const progress = Math.round(fraction * 1000) / 10;
          const state = torrentPayloadState(fraction, qbtFile.priority, torrent);
          const priorProgress = Number(episode.torrentPayloadProgress);
          const priorState = String(episode.torrentPayloadState || '');
          if (!Number.isFinite(priorProgress) || Math.abs(priorProgress - progress) >= 0.1 || priorState !== state
            || Number(episode.torrentPayloadPriority) !== Number(qbtFile.priority)) changed = true;
          episode.torrentPayloadProgress = progress;
          episode.torrentPayloadState = state;
          episode.torrentPayloadPriority = Number(qbtFile.priority);
          bytesDone += Math.floor(fraction * expectedSize);
          bytesTotal += expectedSize;

          if (state === 'downloading' && priorState !== 'downloading') {
            log(`Observed qBittorrent downloading ${episode.path} outside the YourTube acquisition worker (${progress.toFixed(1)}%).`);
          } else if (state === 'complete' && priorState !== 'complete') {
            log(`qBittorrent completed the torrent payload for ${episode.path}.`);
          }

          const mediaRow = mediaRows.get(episode.path);
          const locallyReady = await isTorrentEpisodeLocallyReady(episode, mediaRow);
          const previouslyImported = mediaRow?.status === 'ready' || episode.state === 'saved';
          if (locallyReady && episode.state !== 'saved') {
            episode.state = 'saved';
            changed = true;
          } else if (fraction >= 0.999999 && !locallyReady
            && !(externalVolumeUnavailable && previouslyImported)
            && (episode.state !== 'excluded' || Number(qbtFile.priority) > 0)) {
            completedEpisodes.push({ episode, qbtFile });
          }
        }

        const payloadProgress = bytesTotal ? Math.round(bytesDone / bytesTotal * 1000) / 10 : 0;
        const payloadState = torrentPayloadPackState(payloadProgress, torrent);
        if (Math.abs((Number(collection.torrentPayloadProgress) || 0) - payloadProgress) >= 0.1
          || collection.torrentPayloadState !== payloadState
          || collection.torrentPayloadClientState !== String(torrent.state || '')) changed = true;
        collection.torrentPayloadProgress = payloadProgress;
        collection.torrentPayloadState = payloadState;
        collection.torrentPayloadClientState = String(torrent.state || '');
        collection.torrentPayloadBytesDone = bytesDone;
        collection.torrentPayloadBytesTotal = bytesTotal;
        collection.torrentPayloadUpdatedAt = new Date().toISOString();
        if (changed) await writeJsonFile(collectionFile(infoHash), collection);

        if (!completedEpisodes.length) continue;
        const torrentPath = await findArchivedTorrentManifest(infoHash, processedEntries, collection.manifestName);
        if (!torrentPath) {
          throw new Error(`Completed torrent payloads are waiting for their archived manifest (${infoHash.slice(0, 10)}).`);
        }
        const torrentBytes = await readFile(torrentPath);
        const parsed = parseBencode(torrentBytes);
        const manifest = torrentFileList(parsed.info);
        const videos = manifest.files.filter(file => supportedVideoExtensions.has(path.extname(file.path).toLowerCase()));
        const subtitleFiles = manifest.files.filter(file => supportedSubtitleExtensions.has(path.extname(file.path).toLowerCase()));
        const collectionTitle = collection.title || manifest.torrentName;
        const savePath = path.resolve(torrent.save_path || stagingDirectory);
        let manifestEpisodesImported = false;

        for (const { episode } of completedEpisodes) {
          if (stopping) break;
          const retryKey = `${infoHash}:${episode.path}`;
          if (Date.now() < (reconciliationRetryAt.get(retryKey) || 0)) continue;
          const video = videos.find(file => file.path === episode.path);
          if (!video || video.length !== Number(episode.fileSizeBytes)) continue;
          const previousEpisodeState = episode.state;
          const position = Number(episode.number) - 1;
          if (!Number.isInteger(position) || position < 0 || position >= videos.length) continue;
          const activeSubtitlePaths = [];
          for (const subtitle of subtitlesForVideo(video, subtitleFiles)) {
            const subtitleFile = qbittorrentFileForEpisode(qbtFiles, subtitle);
            if (!subtitleFile || Number(subtitleFile.progress) < 0.999999) continue;
            const subtitlePath = await findDownloadedFile(savePath, subtitle.path, subtitle.length, manifest.torrentName).catch(() => '');
            if (subtitlePath) activeSubtitlePaths.push(subtitlePath);
          }
          const stagedVideo = await findDownloadedFile(savePath, video.path, video.length, manifest.torrentName);
          const importerArgs = [torrentPath, stagedVideo, '--torrent-path', video.path, '--verified-by-qbittorrent'];
          for (const subtitlePath of activeSubtitlePaths) importerArgs.push('--subtitle', subtitlePath);
          if (manifest.multiFile && videos.length > 1) importerArgs.push(
            '--collection-title', collectionTitle,
            '--collection-position', String(position),
            '--collection-count', String(videos.length)
          );

          activeReconciliationHashes.add(infoHash);
          episode.state = 'verifying';
          collection.updatedAt = new Date().toISOString();
          await writeJsonFile(collectionFile(infoHash), collection);
          await publishAcquisitionStatus({
            status: 'importing', stage: 'Importing completed qBittorrent file',
            title: collectionTitle, manifestName: path.basename(torrentPath), infoHash,
            filePath: video.path, episodeNumber: episode.number, episodeCount: videos.length,
            bytesDone: video.length, totalBytes: video.length, percent: 100,
            downloadSpeed: 0, uploadSpeed: 0, peerCount: 0, seeds: 0, leechers: 0,
            message: 'qBittorrent completed this file; YourTube is adding it to the local library.'
          });
          try {
            log(`Reconciling completed qBittorrent file into the local library: ${video.path}`);
            await runImporter(importerArgs);
            episode.state = 'saved';
            delete episode.torrentPayloadError;
            collection.completedCount = collection.episodes.filter(item => item.state === 'saved').length;
            collection.updatedAt = new Date().toISOString();
            await writeJsonFile(collectionFile(infoHash), collection);
            reconciliationRetryAt.delete(retryKey);
            manifestEpisodesImported = true;
            log(`Reconciled ${video.path}; it is now available in the local library.`);
          } catch (error) {
            episode.state = previousEpisodeState || 'excluded';
            episode.torrentPayloadError = error.message || String(error);
            collection.updatedAt = new Date().toISOString();
            await writeJsonFile(collectionFile(infoHash), collection);
            reconciliationRetryAt.set(retryKey, Date.now() + 30_000);
            throw error;
          } finally {
            activeReconciliationHashes.delete(infoHash);
            await clearAcquisitionStatus(infoHash);
          }
        }
        if (manifestEpisodesImported) {
          collection.completedCount = collection.episodes.filter(item => item.state === 'saved').length;
          collection.updatedAt = new Date().toISOString();
          await writeJsonFile(collectionFile(infoHash), collection);
        }
        reconciliationRetryAt.delete(infoHash);
      } catch (error) {
        if (qbittorrentReady && isQBittorrentUnavailableError(error)) {
          await markQBittorrentUnavailable(error, { infoHash, previous: acquisitionStatuses.get(infoHash) || null });
          break;
        }
        reconciliationRetryAt.set(infoHash, Date.now() + 30_000);
        if (!stopping && Date.now() - lastReconciliationErrorAt >= 30_000) {
          lastReconciliationErrorAt = Date.now();
          console.warn(`[torrent-folder] Managed torrent reconciliation will retry: ${error.message || error}`);
        }
      }
    }
  })().finally(() => { reconciliationTask = null; });
  return reconciliationTask;
}

async function listTorrentFiles() {
  const files = [];
  for (const directory of inboxDirectories) {
    if (externalMediaVolumeRoot && isWithinStorageRoot(externalMediaVolumeRoot, directory)
      && await externalMediaVolumeUnavailableNow()) continue;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.torrent')) continue;
      const fullPath = path.join(directory, entry.name);
      const info = await stat(fullPath).catch(() => ({ mtimeMs: 0, size: 0 }));
      files.push({ path: fullPath, mtimeMs: info.mtimeMs, size: info.size });
    }
  }
  return [...new Map(files.map(file => [path.resolve(file.path), file])).values()]
    .sort((left, right) => left.mtimeMs - right.mtimeMs || collator.compare(left.path, right.path));
}

async function inspectTorrentInfoHash(torrentPath) {
  try {
    const bytes = await readFile(torrentPath);
    const parsed = parseBencode(bytes);
    return createHash('sha1').update(bytes.subarray(parsed.infoStart, parsed.infoEnd)).digest('hex');
  } catch { return ''; }
}

function scheduleTorrentFile(file, infoHash) {
  const initialJob = {
    torrentPath: file.path,
    infoHash,
    title: path.basename(file.path, path.extname(file.path)),
    manifestName: path.basename(file.path)
  };
  const task = jobStorage.run({ job: initialJob }, async () => {
    try {
      await processTorrentFile(file.path);
    } catch (error) {
      if (stopping || error.code === 'WORKER_STOPPED') return;
      const job = getCurrentJob();
      const jobInfoHash = String(job?.infoHash || infoHash || '').toLowerCase();
      const previous = (jobInfoHash && acquisitionStatuses.get(jobInfoHash)) || acquisitionStatus;
      if (error instanceof TrackerClientRejectedError) {
        const delayMs = 6 * 60 * 60_000;
        retryByPath.set(file.path, Date.now() + delayMs);
        await publishAcquisitionStatus({ ...previous, ...(jobInfoHash ? { infoHash: jobInfoHash } : {}), status: 'retrying', stage: 'Waiting for an allowed torrent client', message: error.message, retryAt: new Date(Date.now() + delayMs).toISOString() });
        console.error(`[torrent-folder] ${path.basename(file.path)} is waiting for an allowed torrent client; retrying in 6 hours: ${error.message}`);
      } else if (error instanceof PermanentTorrentError) {
        await publishAcquisitionStatus({ ...previous, ...(jobInfoHash ? { infoHash: jobInfoHash } : {}), status: 'error', stage: 'Torrent rejected', message: error.message });
        console.error(`[torrent-folder] Rejected ${path.basename(file.path)}: ${error.message}`);
        try { await archiveTorrent(file.path, failedDirectory, 'Moved invalid torrent to failed'); }
        catch (archiveError) { console.error('[torrent-folder] Could not archive rejected torrent:', archiveError.message || archiveError); }
        failureCounts.delete(file.path);
        retryByPath.delete(file.path);
        stableFileObservations.delete(file.path);
      } else if (torrentBackend === 'qbittorrent' && isQBittorrentUnavailableError(error)) {
        const retryAt = Date.now() + QBITTORRENT_UNAVAILABLE_RETRY_MS;
        retryByPath.set(file.path, retryAt);
        await markQBittorrentUnavailable(error, { infoHash: jobInfoHash, previous });
      } else {
        const count = (failureCounts.get(file.path) || 0) + 1;
        const delayMs = Math.min(15 * 60_000, 5_000 * 2 ** Math.min(8, count - 1));
        retryByPath.set(file.path, Date.now() + delayMs);
        await publishAcquisitionStatus({ ...previous, ...(jobInfoHash ? { infoHash: jobInfoHash } : {}), status: 'retrying', stage: 'Retry scheduled', message: error.message, retryAt: new Date(Date.now() + delayMs).toISOString() });
        console.error(`[torrent-folder] ${path.basename(file.path)} paused after an acquisition error; retrying in ${Math.ceil(delayMs / 1000)}s: ${error.message || error}`);
      }
    }
  });
  activeWorkerJobs.set(file.path, { infoHash, promise: task });
  if (infoHash) activeInfoHashes.add(infoHash);
  void task.finally(() => {
    activeWorkerJobs.delete(file.path);
    if (infoHash) activeInfoHashes.delete(infoHash);
    void writeAcquisitionStatusSnapshot();
    void scanInbox();
  });
}

async function scanInbox() {
  if (stopping || scanningInbox || activeWorkerJobs.size >= MAX_ACTIVE_TORRENT_WORKERS) return;
  scanningInbox = true;
  try {
    const retryRequests = await readdir(retryRequestsDirectory, { withFileTypes: true }).catch(() => []);
    for (const entry of retryRequests) {
      if (stopping) return;
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const requestPath = path.join(retryRequestsDirectory, entry.name);
      let retryRequest;
      try { retryRequest = JSON.parse(await readFile(requestPath, 'utf8')); } catch {
        await unlink(requestPath).catch(() => {});
        continue;
      }
      const infoHash = String(retryRequest.infoHash || '').toLowerCase();
      if (!/^[a-f0-9]{40}$/.test(infoHash)) {
        await unlink(requestPath).catch(() => {});
        continue;
      }
      if (activeInfoHashes.has(infoHash) || activeReconciliationHashes.has(infoHash)) continue;
      const matchingFiles = [];
      for (const file of await listTorrentFiles()) {
        if (await inspectTorrentInfoHash(file.path) === infoHash) matchingFiles.push(file);
      }
      if (!matchingFiles.length) {
        await unlink(requestPath).catch(() => {});
        continue;
      }
      for (const file of matchingFiles) {
        retryByPath.delete(file.path);
        failureCounts.delete(file.path);
        reconciliationRetryAt.delete(infoHash);
      }
      await unlink(requestPath).catch(() => {});
      log(`Manual retry released ${matchingFiles.length} queued manifest${matchingFiles.length === 1 ? '' : 's'} for ${infoHash.slice(0, 10)}.`);
    }

    if (torrentBackend === 'qbittorrent') {
      if (!qbittorrent) return;
      if (!qbittorrentReady) {
        if (Date.now() < qbittorrentNextProbeAt) return;
        qbittorrentNextProbeAt = Date.now() + QBITTORRENT_UNAVAILABLE_RETRY_MS;
        try {
          const version = await qbittorrent.apiVersion();
          qbittorrentReady = true;
          log(`Connected to qBittorrent ${version}; tracker identity is provided by qBittorrent.`);
          if (acquisitionStatus.status === 'waiting-backend') await publishAcquisitionStatus({ status: 'idle' });
        } catch (error) {
          await markQBittorrentUnavailable(error);
          return;
        }
      }
    }
    if (stopping || activeWorkerJobs.size >= MAX_ACTIVE_TORRENT_WORKERS) return;
    for (const file of await listTorrentFiles()) {
      if (stopping) return;
      if (activeWorkerJobs.has(file.path) || activeWorkerJobs.size >= MAX_ACTIVE_TORRENT_WORKERS) continue;
      const eligibleAt = retryByPath.get(file.path) || 0;
      if (Date.now() < eligibleAt) continue;
      const observed = stableFileObservations.get(file.path);
      if (!observed || observed.size !== file.size || observed.mtimeMs !== file.mtimeMs) {
        stableFileObservations.set(file.path, { size: file.size, mtimeMs: file.mtimeMs, firstSeenAt: Date.now() });
        continue;
      }
      if (Date.now() - observed.firstSeenAt < 2_000) continue;
      const infoHash = await inspectTorrentInfoHash(file.path);
      if (infoHash && (activeInfoHashes.has(infoHash) || activeReconciliationHashes.has(infoHash))) continue;
      scheduleTorrentFile(file, infoHash);
    }
  } finally {
    scanningInbox = false;
  }
}

async function stopWorker(signal) {
  if (stopping) return;
  stopping = true;
  clearInterval(acquisitionStatusHeartbeat);
  clearInterval(reconciliationTimer);
  reconciliationTimer = null;
  await publishAcquisitionStatus({ ...acquisitionStatus, status: 'stopped', stage: 'Pausing active acquisition', message: 'Partial downloads remain staged for resume; completed qBittorrent torrents remain available for seeding.' });
  clearInterval(scanTimer);
  for (const watcher of inboxWatchers) watcher.close();
  inboxWatchers = [];
  for (const stop of activeTorrentStops) stop();
  const importers = [...activeImporters];
  for (const importer of importers) {
    if (importer.exitCode !== null || importer.signalCode !== null) continue;
    try { importer.kill('SIGINT'); } catch {}
  }
  if (importers.length) await Promise.all(importers.map(importer => importer.exitCode !== null || importer.signalCode !== null
    ? Promise.resolve() : new Promise(resolve => importer.once('close', resolve))));
  if (qbittorrent) await Promise.all([...activeQbittorrentHashes].map(infoHash =>
    qbittorrent.pause(infoHash).catch(error => {
      console.warn(`[torrent-folder] Could not pause qBittorrent ${infoHash.slice(0, 10)} before shutdown:`, error.message || error);
    })));
  await Promise.all([...activeTorrents].map(async torrent => {
    await destroyTorrent(torrent);
    activeTorrents.delete(torrent);
  }));
  activeTorrents.clear();
  if (client) await new Promise(resolve => client.destroy(() => resolve()));
  await Promise.all([...activeWorkerJobs.values()].map(job => job.promise.catch(() => {})));
  await reconciliationTask?.catch(() => {});
  torrentStatusDatabase?.close();
  torrentStatusDatabase = null;
  log(`Stopped on ${signal}; partial files remain staged for resume and completed qBittorrent torrents remain available for seeding.`);
  process.exitCode = signal === 'SIGINT' ? 130 : 143;
}

async function main() {
  await Promise.all([mkdir(path.join(localMediaDirectory, 'torrents', 'incoming'), { recursive: true }),
    mkdir(processedDirectory, { recursive: true }), mkdir(failedDirectory, { recursive: true }),
    mkdir(collectionsDirectory, { recursive: true }), mkdir(plansDirectory, { recursive: true }),
    mkdir(retryRequestsDirectory, { recursive: true })]);
  let torrentSettings;
  try {
    torrentSettings = await loadTorrentClientSettings();
    torrentBackend = torrentSettings.backend;
  } catch (error) {
    torrentBackend = 'qbittorrent';
    qbittorrentStartupError = error.message || String(error);
  }
  if (torrentBackend === 'webtorrent') {
    client = new WebTorrent({ uploadLimit: 0, downloadLimit: -1 });
    client.on('error', error => console.error('[torrent-folder] WebTorrent client error:', error.message || error));
  } else if (torrentBackend === 'qbittorrent') {
    if (!qbittorrentStartupError) {
      try {
        qbittorrent = new QBittorrentClient(torrentSettings);
        const version = await qbittorrent.apiVersion();
        qbittorrentReady = true;
        log(`Connected to qBittorrent ${version}; tracker identity is provided by qBittorrent.`);
      } catch (error) {
        if (!qbittorrent && /URL, username, and password/.test(error.message || '')) {
          qbittorrentStartupError = error.message;
        } else if (qbittorrent) {
          await markQBittorrentUnavailable(error);
        } else {
          qbittorrentStartupError = error.message || String(error);
        }
      }
    }
    if (qbittorrentStartupError) {
      console.error(`[torrent-folder] qBittorrent backend is not ready: ${qbittorrentStartupError}`);
      console.error(`[torrent-folder] Configure ${torrentSettings?.path || path.join(dataDirectory, 'torrent-client.json')} or set YOURTUBE_QBITTORRENT_* environment variables.`);
      await publishAcquisitionStatus({ status: 'waiting-backend', stage: 'Waiting for qBittorrent', message: qbittorrentStartupError });
    }
  } else {
    torrentBackend = 'qbittorrent';
    qbittorrentStartupError = `Unknown torrent backend “${torrentSettings?.backend}”; choose “webtorrent” or “qbittorrent”.`;
    console.error(`[torrent-folder] ${qbittorrentStartupError}`);
  }
  for (const directory of inboxDirectories) {
    if (externalMediaVolumeRoot && isWithinStorageRoot(externalMediaVolumeRoot, directory)
      && await externalMediaVolumeUnavailableNow()) continue;
    try {
      await mkdir(directory, { recursive: true });
      const watcher = watch(directory, () => { void scanInbox(); });
      watcher.on('error', error => console.warn(`[torrent-folder] Folder watch failed for ${directory}:`, error.message || error));
      inboxWatchers.push(watcher);
    } catch (error) {
      console.warn(`[torrent-folder] Could not watch ${directory}:`, error.message || error);
    }
  }
  scanTimer = setInterval(() => { void scanInbox(); }, 5_000);
  reconciliationTimer = setInterval(() => { void reconcileManagedQBittorrentCollections(); }, 15_000);
  reconciliationTimer.unref?.();
  log(`Watching ${inboxDirectories.join(' and ')}. Add a .torrent file to queue it.`);
  if (externalMediaStorageUnavailable) {
    log('External media storage is unavailable; previously imported episodes are protected until it reconnects, while new completed episodes can still be imported locally.');
  }
  log(torrentBackend === 'qbittorrent'
    ? 'Using the qBittorrent Web API with no YourTube per-torrent upload cap; completed originals stay in qBittorrent for seeding, subject to qBittorrent global transfer limits.'
    : 'Using WebTorrent in download-only mode; completed payloads are not seeded. Configure qBittorrent to retain and seed completed torrents.');
  if (torrentBackend === 'qbittorrent' && !qbittorrentReady) {
    await publishAcquisitionStatus({
      status: 'waiting-backend', stage: 'Waiting for qBittorrent',
      message: qbittorrentStartupError || 'The qBittorrent Web UI is not reachable yet.'
    });
  } else await clearAcquisitionStatus();
  acquisitionStatusHeartbeat = setInterval(() => {
    if (stopping) return;
    void writeAcquisitionStatusSnapshot();
  }, 5_000);
  acquisitionStatusHeartbeat.unref?.();
  log(`Up to ${MAX_ACTIVE_TORRENT_WORKERS} torrent collections can acquire concurrently; episodes within each pack are imported one at a time and published under media/torrents after the normal integrity check.`);
  if (torrentBackend === 'qbittorrent') {
    log('Reconciling qBittorrent progress for YourTube-managed torrent collections every 15 seconds; completed local-missing episodes are imported automatically.');
    void reconcileManagedQBittorrentCollections();
  }
  await scanInbox();
  while (!stopping) await wait(1_000);
}

process.on('SIGINT', () => { void stopWorker('SIGINT'); });
process.on('SIGTERM', () => { void stopWorker('SIGTERM'); });

main().catch(async error => {
  console.error('[torrent-folder] Worker startup failed:', error.message || error);
  await stopWorker('startup error');
  process.exitCode = 1;
});
