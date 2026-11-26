#!/usr/bin/env node

import { constants as fsConstants, watch } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebTorrent from 'webtorrent';
import { QBittorrentClient } from '../lib/qbittorrent-client.js';
import { parseBencode, safeTorrentPath, torrentFileList } from '../lib/torrent-manifest.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDirectory = path.resolve(process.env.YOURTUBE_DATA_DIR || path.join(root, 'data'));
const mediaDirectory = path.resolve(process.env.YOURTUBE_MEDIA_DIR || path.join(dataDirectory, 'media'));
const torrentDirectory = path.join(mediaDirectory, 'torrents');
const inboxDirectories = [torrentDirectory, path.join(torrentDirectory, 'incoming')];
const stagingRoot = path.join(dataDirectory, 'torrent-staging');
const acquisitionStatusPath = path.join(dataDirectory, 'torrent-acquisition-status.json');
const processedDirectory = path.join(dataDirectory, 'torrents', 'processed');
const failedDirectory = path.join(dataDirectory, 'torrents', 'failed');
const collectionsDirectory = path.join(dataDirectory, 'torrents', 'collections');
const plansDirectory = path.join(dataDirectory, 'torrents', 'plans');
const supportedVideoExtensions = new Set(['.mkv', '.mp4', '.webm']);
const supportedSubtitleExtensions = new Set(['.ass', '.srt', '.ssa', '.vtt']);
const retryByPath = new Map();
const failureCounts = new Map();
const stableFileObservations = new Map();
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
let stopping = false;
let client = null;
let torrentBackend = 'webtorrent';
let qbittorrent = null;
let qbittorrentStartupError = '';
let qbittorrentReady = false;
let qbittorrentNextProbeAt = 0;
let activeTorrent = null;
let activeQbittorrentHash = '';
let activeImporter = null;
let activeTorrentStop = null;
let scanTimer = null;
let inboxWatchers = [];
let currentJob = null;
let scanningInbox = false;
let acquisitionStatus = { status: 'idle' };
let acquisitionStatusWrite = Promise.resolve();
let acquisitionStatusHeartbeat = null;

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

function publishAcquisitionStatus(next = acquisitionStatus) {
  acquisitionStatus = { ...next, backend: torrentBackend, updatedAt: new Date().toISOString() };
  const serialized = `${JSON.stringify(acquisitionStatus)}\n`;
  acquisitionStatusWrite = acquisitionStatusWrite.then(async () => {
    const temporaryPath = `${acquisitionStatusPath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, serialized, { mode: 0o600 });
    await rename(temporaryPath, acquisitionStatusPath);
  }).catch(error => {
    console.warn(`[torrent-folder] Could not publish acquisition progress: ${error.message || error}`);
  });
  return acquisitionStatusWrite;
}

function clearAcquisitionStatus() {
  return publishAcquisitionStatus({ status: 'idle' });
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
    const remainingMs = Math.max(0, Date.parse(collection.cooldownUntil || '') - Date.now());
    if (!plan.paused && (plan.startImmediately || remainingMs <= 0)) return plan;
    const paused = plan.paused;
    const now = Date.now();
    if (now - lastStatusAt >= 5_000) {
      lastStatusAt = now;
      collection.state = paused ? 'paused' : 'cooldown';
      await writeJsonFile(collectionFile(infoHash), collection);
      await publishAcquisitionStatus({
        status: paused ? 'paused' : 'cooldown',
        stage: paused ? 'Paused by you' : 'Episode selection window',
        title: collection.title, manifestName: collection.manifestName, infoHash,
        episodeNumber: 0, episodeCount, cooldownUntil: collection.cooldownUntil,
        message: paused ? 'Resume the season pack when you are ready.' : 'Choose episodes within the first minute; all episodes are selected by default.'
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
      if (activeTorrentStop === stop) activeTorrentStop = null;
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
      if (decision === 'paused') {
        if (!pausedByPlan) {
          selectedFiles.forEach(file => file.deselect());
          pausedByPlan = true;
          await publishAcquisitionStatus({ status: 'paused', stage: 'Paused by you', title: currentJob?.title || 'Torrent media', manifestName: currentJob?.manifestName || '', infoHash, filePath: currentJob?.filePath || '', episodeNumber: currentJob?.episodeNumber || 1, episodeCount: currentJob?.episodeCount || 1, bytesDone: 0, totalBytes, percent: 0, downloadSpeed: 0, uploadSpeed: 0, peerCount: Number(torrent.numPeers) || 0, seeds: Number(torrent.numSeeds) || 0, leechers: Number(torrent.numPeers) || 0 });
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
    activeTorrentStop = stop;
    checkComplete();
  });
}

async function waitForQBittorrentFiles(infoHash, selectedFiles, totalBytes, getEpisodeDecision = null) {
  let lastLogAt = 0;
  let lastTrackerCheckAt = 0;
  let pausedByPlan = false;
  activeQbittorrentHash = infoHash;
  while (!stopping) {
    const decision = await getEpisodeDecision?.();
    if (decision === 'paused') {
      if (!pausedByPlan) {
        await qbittorrent.pause(infoHash);
        pausedByPlan = true;
        await publishAcquisitionStatus({
          status: 'paused', stage: 'Paused by you', title: currentJob?.title || 'Torrent media',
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

function runImporter(args) {
  return new Promise((resolve, reject) => {
    if (stopping) { reject(Object.assign(new Error('Torrent acquisition stopped.'), { code: 'WORKER_STOPPED' })); return; }
    const child = spawn(process.execPath, [path.join(root, 'scripts', 'import-torrent.js'), ...args], {
      cwd: root,
      stdio: 'inherit',
      env: process.env
    });
    activeImporter = child;
    let settled = false;
    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      if (activeImporter === child) activeImporter = null;
      if (error) reject(error);
      else if (code === 0) resolve();
      else reject(Object.assign(new Error(`Torrent media importer exited with code ${code ?? 'unknown'}.`), { code: 'IMPORT_FAILED' }));
    };
    child.once('error', error => finish(error));
    child.once('close', (code, signal) => finish(signal ? new Error(`Torrent media importer ended with ${signal}.`) : null, code));
    if (stopping) child.kill('SIGINT');
  });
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
      currentJob = {
        ...currentJob,
        filePath: video.path,
        episodeNumber,
        episodeCount: videos.length
      };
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
    activeQbittorrentHash = '';
  }

  await qbittorrent.pause(infoHash);
  if (managedByYourTube) await qbittorrent.remove(infoHash, true);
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
  const stagingDirectory = path.join(stagingRoot, infoHash);
  await mkdir(stagingDirectory, { recursive: true });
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
      state: 'cooldown',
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
    if (!await readJsonFile(planFile(infoHash))) {
      const numbers = allEpisodeNumbers(videos.length);
      await writeJsonFile(planFile(infoHash), {
        infoHash, includedEpisodes: numbers, episodeOrder: numbers,
        paused: false, startImmediately: false, updatedAt: new Date().toISOString()
      });
    }
    await writeJsonFile(collectionFile(infoHash), collection);
  }
  currentJob = { torrentPath, infoHash, title: collectionTitle || manifest.torrentName, manifestName: path.basename(torrentPath) };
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
    await waitForCollectionStart(infoHash, collection);
    const plan = await readTorrentPlan(infoHash, videos.length);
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
      currentJob = null;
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
        currentJob = null;
        if (imported) await clearAcquisitionStatus();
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
    activeTorrent = torrent;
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
      currentJob = { ...currentJob, filePath: video.path, episodeNumber, episodeCount: videos.length };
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
    if (activeTorrent === torrent) activeTorrent = null;
    currentJob = null;
    await clearAcquisitionStatus();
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
    if (torrent && activeTorrent === torrent) {
      await destroyTorrent(torrent);
      activeTorrent = null;
    }
    if (!stopping) currentJob = null;
  }
}

async function listTorrentFiles() {
  const files = [];
  for (const directory of inboxDirectories) {
    await mkdir(directory, { recursive: true });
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

async function scanInbox() {
  if (stopping || currentJob || scanningInbox) return;
  if (torrentBackend === 'qbittorrent') {
    if (!qbittorrent) return;
    if (!qbittorrentReady) {
      if (Date.now() < qbittorrentNextProbeAt) return;
      qbittorrentNextProbeAt = Date.now() + 30_000;
      try {
        const version = await qbittorrent.apiVersion();
        qbittorrentReady = true;
        log(`Connected to qBittorrent ${version}; tracker identity is provided by qBittorrent.`);
      } catch (error) {
        console.warn(`[torrent-folder] qBittorrent Web UI is not reachable yet: ${error.message || error}`);
        return;
      }
    }
  }
  scanningInbox = true;
  try {
    for (const file of await listTorrentFiles()) {
      if (stopping) return;
      const eligibleAt = retryByPath.get(file.path) || 0;
      if (Date.now() < eligibleAt) continue;
      const observed = stableFileObservations.get(file.path);
      if (!observed || observed.size !== file.size || observed.mtimeMs !== file.mtimeMs) {
        stableFileObservations.set(file.path, { size: file.size, mtimeMs: file.mtimeMs, firstSeenAt: Date.now() });
        continue;
      }
      if (Date.now() - observed.firstSeenAt < 2_000) continue;
      try {
        await processTorrentFile(file.path);
      } catch (error) {
        if (stopping || error.code === 'WORKER_STOPPED') return;
        if (error instanceof TrackerClientRejectedError) {
          const delayMs = 6 * 60 * 60_000;
          retryByPath.set(file.path, Date.now() + delayMs);
          await publishAcquisitionStatus({ ...acquisitionStatus, status: 'retrying', stage: 'Waiting for an allowed torrent client', message: error.message, retryAt: new Date(Date.now() + delayMs).toISOString() });
          console.error(`[torrent-folder] ${path.basename(file.path)} is waiting for an allowed torrent client; retrying in 6 hours: ${error.message}`);
          return;
        }
        if (error instanceof PermanentTorrentError) {
          await publishAcquisitionStatus({ ...acquisitionStatus, status: 'error', stage: 'Torrent rejected', message: error.message });
          console.error(`[torrent-folder] Rejected ${path.basename(file.path)}: ${error.message}`);
          try { await archiveTorrent(file.path, failedDirectory, 'Moved invalid torrent to failed'); }
          catch (archiveError) { console.error('[torrent-folder] Could not archive rejected torrent:', archiveError.message || archiveError); }
          failureCounts.delete(file.path);
          retryByPath.delete(file.path);
          stableFileObservations.delete(file.path);
        } else {
          const count = (failureCounts.get(file.path) || 0) + 1;
          const delayMs = Math.min(15 * 60_000, 5_000 * 2 ** Math.min(8, count - 1));
          retryByPath.set(file.path, Date.now() + delayMs);
          await publishAcquisitionStatus({ ...acquisitionStatus, status: 'retrying', stage: 'Retry scheduled', message: error.message, retryAt: new Date(Date.now() + delayMs).toISOString() });
          console.error(`[torrent-folder] ${path.basename(file.path)} paused after an acquisition error; retrying in ${Math.ceil(delayMs / 1000)}s: ${error.message || error}`);
        }
        return;
      }
    }
  } finally {
    scanningInbox = false;
  }
}

async function stopWorker(signal) {
  if (stopping) return;
  stopping = true;
  clearInterval(acquisitionStatusHeartbeat);
  await publishAcquisitionStatus({ ...acquisitionStatus, status: 'stopped', stage: 'Pausing for server shutdown', message: 'Partial torrent data is retained for resume.' });
  clearInterval(scanTimer);
  for (const watcher of inboxWatchers) watcher.close();
  inboxWatchers = [];
  activeTorrentStop?.();
  if (activeImporter && activeImporter.exitCode === null && activeImporter.signalCode === null) {
    try { activeImporter.kill('SIGINT'); } catch {}
    await new Promise(resolve => activeImporter?.once('close', resolve) || resolve());
  }
  if (activeQbittorrentHash && qbittorrent) {
    await qbittorrent.pause(activeQbittorrentHash).catch(error => {
      console.warn('[torrent-folder] Could not pause qBittorrent before shutdown:', error.message || error);
    });
  }
  if (activeTorrent) {
    await destroyTorrent(activeTorrent);
    activeTorrent = null;
  }
  if (client) await new Promise(resolve => client.destroy(() => resolve()));
  log(`Stopped on ${signal}; partial torrent files remain staged for resume.`);
  process.exitCode = signal === 'SIGINT' ? 130 : 143;
}

async function main() {
  await Promise.all([mkdir(torrentDirectory, { recursive: true }), mkdir(stagingRoot, { recursive: true }),
    mkdir(processedDirectory, { recursive: true }), mkdir(failedDirectory, { recursive: true }),
    mkdir(collectionsDirectory, { recursive: true }), mkdir(plansDirectory, { recursive: true })]);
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
          qbittorrentNextProbeAt = Date.now() + 30_000;
          console.warn(`[torrent-folder] qBittorrent Web UI is not reachable yet: ${error.message || error}`);
        } else {
          qbittorrentStartupError = error.message || String(error);
        }
      }
    }
    if (qbittorrentStartupError) {
      console.error(`[torrent-folder] qBittorrent backend is not ready: ${qbittorrentStartupError}`);
      console.error(`[torrent-folder] Configure ${torrentSettings?.path || path.join(dataDirectory, 'torrent-client.json')} or set YOURTUBE_QBITTORRENT_* environment variables.`);
    }
  } else {
    torrentBackend = 'qbittorrent';
    qbittorrentStartupError = `Unknown torrent backend “${torrentSettings?.backend}”; choose “webtorrent” or “qbittorrent”.`;
    console.error(`[torrent-folder] ${qbittorrentStartupError}`);
  }
  for (const directory of inboxDirectories) {
    await mkdir(directory, { recursive: true });
    try {
      const watcher = watch(directory, () => { void scanInbox(); });
      watcher.on('error', error => console.warn(`[torrent-folder] Folder watch failed for ${directory}:`, error.message || error));
      inboxWatchers.push(watcher);
    } catch (error) {
      console.warn(`[torrent-folder] Could not watch ${directory}:`, error.message || error);
    }
  }
  scanTimer = setInterval(() => { void scanInbox(); }, 5_000);
  log(`Watching ${inboxDirectories.join(' and ')}. Add a .torrent file to queue it.`);
  log(torrentBackend === 'qbittorrent'
    ? 'Using the qBittorrent Web API with no YourTube per-torrent upload cap; qBittorrent global transfer limits still apply.'
    : 'Using WebTorrent; trackers that require an allowlisted client need the qBittorrent backend.');
  await clearAcquisitionStatus();
  acquisitionStatusHeartbeat = setInterval(() => {
    if (acquisitionStatus.status !== 'idle' && !stopping) void publishAcquisitionStatus({ ...acquisitionStatus });
  }, 5_000);
  acquisitionStatusHeartbeat.unref?.();
  log('Torrent videos are imported one at a time and published under media/torrents after the normal integrity check.');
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
