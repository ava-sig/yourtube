import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { constants as fsConstants, createReadStream, createWriteStream, existsSync, readFileSync, statSync, unlinkSync, watch as watchFileSystem } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { spawn, spawnSync } from 'node:child_process';
import { access, copyFile, link, lstat, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { inferVideoTopic, normalizeTopicLabel } from './lib/topic-classifier.js';
import {
  classifyYouTubeInfoFailure,
  classifyYouTubeSourceFailure,
  youtubeAcquisitionDecision,
  YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS
} from './lib/youtube-source-policy.js';
import { migrateYouTubeSourceAvailability } from './lib/youtube-source-migrations.js';
import { ensureTorrentMediaSchema } from './lib/torrent-schema.js';
import { lookupTorrentTvmazeMetadata, scrapeTvmazeEpisodeDiscussion } from './lib/tvmaze.js';
import { parseBencode, torrentFileList } from './lib/torrent-manifest.js';
import { ensureCoreDatabaseSchema } from './lib/database/schema.js';
import { openDatabase } from './lib/database/connection.js';
import { listHomeFeedVideos } from './lib/database/repositories/home-feed.js';
import { listDownloadLibraryRows } from './lib/database/repositories/download-library.js';
import { listShorts } from './lib/database/repositories/shorts.js';
import { listHistory } from './lib/database/repositories/history.js';
import { listLikedVideos, listKeptVideos } from './lib/database/repositories/preferences.js';
import { channelAvatarSelect } from './lib/database/repositories/channel-selects.js';
import { searchLibrary } from './lib/database/repositories/search.js';
import { serveFrontendAsset, versionFrontendDocument } from './lib/http/frontend-assets.js';
import { handleSearchRoute } from './lib/http/routes/search.js';
import { handleSavedLibraryRoute } from './lib/http/routes/saved-library.js';
import { handleHomeFeedRoute } from './lib/http/routes/home-feed.js';
import { handleFilelistTorrentRoute } from './lib/http/routes/filelist-torrents.js';
import { getFilelistCollectionEnrichment, runFilelistCollectionMetadataQueue } from './lib/filelist-enrichment.js';

const root = path.dirname(fileURLToPath(import.meta.url));
try { process.loadEnvFile(path.join(root, '.env')); }
catch (error) {
  if (error.code !== 'ENOENT') console.warn('[config] Could not load .env:', error.message || error);
}
let serverShuttingDown = false;
const activeChildProcesses = new Set();
const redownloadingTorrentHashes = new Set();

function spawnTracked(command, args, options) {
  const child = spawn(command, args, options);
  activeChildProcesses.add(child);
  const forget = () => activeChildProcesses.delete(child);
  child.once('error', forget);
  child.once('close', forget);
  if (serverShuttingDown) {
    try { child.kill('SIGINT'); } catch {}
  }
  return child;
}

const repositoryDataDirectory = path.resolve(root, 'data');
const dataDirectory = path.resolve(process.env.YOURTUBE_DATA_DIR || repositoryDataDirectory);
const dataDirectoryIsRepositoryDefault = dataDirectory === repositoryDataDirectory;
// Keep the committed starter immutable; native runtime writes go to an ignored sibling database.
const databasePath = path.join(dataDirectory, dataDirectoryIsRepositoryDefault ? 'yourtube.runtime.sqlite' : 'yourtube.sqlite');
const legacyOrStarterDatabasePath = path.join(dataDirectory, 'yourtube.sqlite');

function normalizeExternalVolumePath(directory) {
  const absolute = path.resolve(directory);
  const relative = path.relative('/Volumes', absolute);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return absolute;
  const [volumeName, ...parts] = relative.split(path.sep);
  const rootIndex = parts.findIndex(part => part.toLowerCase() === 'yourtube');
  const assetPath = rootIndex >= 0 ? parts.slice(rootIndex + 1) : parts;
  return path.join('/Volumes', volumeName, 'yourtube', ...assetPath);
}

const configuredMediaDirectory = String(process.env.YOURTUBE_MEDIA_DIR || '').trim();
const localMediaDirectory = path.resolve(path.join(dataDirectory, 'media'));
const configuredExternalMediaDirectory = configuredMediaDirectory ? normalizeExternalVolumePath(configuredMediaDirectory) : '';
let mediaDirectory = localMediaDirectory;
const fallbackMediaDirectories = String(process.env.YOURTUBE_MEDIA_FALLBACK_DIRS || '')
  .split(path.delimiter)
  .map(value => value.trim())
  .filter(Boolean)
  .map(normalizeExternalVolumePath)
  .filter((value, index, values) => value !== localMediaDirectory
    && value !== configuredExternalMediaDirectory && values.indexOf(value) === index);
const localTorrentStagingDirectory = path.resolve(path.join(dataDirectory, 'torrent-staging'));
const configuredExternalTorrentStagingDirectory = String(process.env.YOURTUBE_TORRENT_STAGING_DIR || '').trim();
let mediaStorageRoots = [localMediaDirectory, ...fallbackMediaDirectories].map(directory => ({
  directory,
  shorts: path.join(directory, 'shorts'),
  torrents: path.join(directory, 'torrents')
}));
let shortsMediaDirectory = path.join(mediaDirectory, 'shorts');
let torrentMediaDirectory = path.join(mediaDirectory, 'torrents');
let torrentInboxDirectory = path.join(torrentMediaDirectory, 'incoming');
let torrentStagingDirectory = localTorrentStagingDirectory;
const torrentProcessedDirectory = path.join(dataDirectory, 'torrents', 'processed');
const torrentFailedDirectory = path.join(dataDirectory, 'torrents', 'failed');
const torrentAcquisitionStatusPath = path.join(dataDirectory, 'torrent-acquisition-status.json');
const torrentCollectionsDirectory = path.join(dataDirectory, 'torrents', 'collections');
const torrentPlansDirectory = path.join(dataDirectory, 'torrents', 'plans');
const localTranscriptionAudioDirectory = path.resolve(path.join(dataDirectory, 'transcription-audio'));
const localQuarantineDirectory = path.resolve(path.join(dataDirectory, 'quarantine'));
const localImageCacheDirectory = path.resolve(path.join(dataDirectory, 'images'));
const configuredExternalTranscriptionAudioValue = String(process.env.YOURTUBE_TRANSCRIPTION_AUDIO_DIR || '').trim();
const configuredExternalQuarantineValue = String(process.env.YOURTUBE_QUARANTINE_DIR || '').trim();
const configuredExternalImageCacheValue = String(process.env.YOURTUBE_IMAGE_CACHE_DIR || '').trim();
const configuredExternalTranscriptionAudioDirectory = configuredExternalTranscriptionAudioValue
  ? normalizeExternalVolumePath(configuredExternalTranscriptionAudioValue) : '';
const configuredExternalQuarantineDirectory = configuredExternalQuarantineValue
  ? normalizeExternalVolumePath(configuredExternalQuarantineValue) : '';
const configuredExternalImageCacheDirectory = configuredExternalImageCacheValue
  ? normalizeExternalVolumePath(configuredExternalImageCacheValue) : '';
let transcriptionAudioDirectory = localTranscriptionAudioDirectory;
let quarantineDirectory = localQuarantineDirectory;
let imageCacheDirectory = localImageCacheDirectory;
const keepTranscriptionAudio = /^(1|true|yes|on)$/i.test(String(process.env.YOURTUBE_KEEP_TRANSCRIPTION_AUDIO || 'off').trim());
let mediaDirectoryIsExternal = false;
let externalMediaTargetUnavailable = Boolean(configuredExternalMediaDirectory);
let externalStorageTarget = null;
let mediaStoragePreference = 'external';
let mediaStorageMoveRequested = '';
let lastKnownExternalStorageDistribution = null;
let lastMediaStorageMove = null;
let mediaStorageConflicts = new Set();
let mediaStorageMigrationPromise = null;
let mediaStorageBulkReconcileActive = false;
let mediaStorageConflictResolutionActive = false;
let mediaStorageMigrationTarget = null;
let mediaStorageMigrationAbortController = null;
let mediaStorageMonitor = null;
let mediaStorageTransitionPending = false;
let mediaStorageStatus = {
  state: configuredExternalMediaDirectory ? 'searching' : 'local',
  phase: 'idle',
  message: configuredExternalMediaDirectory ? 'Looking for the external media drive.' : 'Using local media storage.',
  transitionId: '',
  startedAt: '',
  updatedAt: new Date().toISOString(),
  activeDirectory: mediaDirectory,
  targetDirectory: configuredExternalMediaDirectory,
  waitingFor: [],
  scannedFiles: 0,
  scannedBytes: 0,
  totalFiles: 0,
  completedFiles: 0,
  totalBytes: 0,
  completedBytes: 0,
  currentFile: '',
  currentFileBytes: 0,
  currentFileSize: 0,
  moved: 0,
  deduplicated: 0,
  keptLocal: 0,
  conflicts: 0,
  lastEvent: null
};
let mediaStorageBlockerSignature = '';
let mediaStorageProgressUpdatedAt = 0;
let mediaStorageRetryAt = 0;
const mediaContentTypes = Object.freeze({ webm: 'video/webm', mp4: 'video/mp4' });
const backgroundCaptureStaleMs = 5 * 60_000;
const downloadRetryDelay = 10_000;
await mkdir(dataDirectory, { recursive: true });
await mkdir(localMediaDirectory, { recursive: true });
await mkdir(path.join(localMediaDirectory, 'shorts'), { recursive: true });
await mkdir(path.join(localMediaDirectory, 'torrents', 'incoming'), { recursive: true });
await mkdir(torrentInboxDirectory, { recursive: true });
await mkdir(torrentStagingDirectory, { recursive: true });
await mkdir(torrentProcessedDirectory, { recursive: true });
await mkdir(torrentFailedDirectory, { recursive: true });
await mkdir(torrentCollectionsDirectory, { recursive: true });
await mkdir(torrentPlansDirectory, { recursive: true });
await mkdir(localImageCacheDirectory, { recursive: true });
await mkdir(localQuarantineDirectory, { recursive: true });
if (keepTranscriptionAudio) await mkdir(localTranscriptionAudioDirectory, { recursive: true });
if (databasePath !== legacyOrStarterDatabasePath && !existsSync(databasePath) && existsSync(legacyOrStarterDatabasePath)) {
  // Checkpoint legacy WAL changes before making a one-time copy into the runtime database.
  const legacyDatabase = openDatabase(legacyOrStarterDatabasePath);
  let checkpoint;
  try {
    checkpoint = legacyDatabase.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  } finally {
    legacyDatabase.close();
  }
  if (checkpoint?.busy) {
    throw new Error('The existing YourTube database is still in use. Stop the older YourTube server, then restart so the database can be copied safely.');
  }
  try {
    await copyFile(legacyOrStarterDatabasePath, databasePath, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}
const favicon = await readFile(path.join(root, 'public', 'favicon.ico'));
const vueRuntime = await readFile(path.join(root, 'public', 'vendor', 'vue.global.prod.js'));
const imagePlaceholder = await readFile(path.join(root, 'public', 'image-placeholder.svg'));
const database = openDatabase(databasePath);
const port = Number(process.env.PORT || 4173);
const hostArgument = process.argv.slice(2).find(argument => argument.startsWith('--host='))?.slice('--host='.length);
const hostIndex = process.argv.indexOf('--host');
const host = hostArgument || (hostIndex >= 0 ? process.argv[hostIndex + 1] : '') || process.env.HOST || '127.0.0.1';
const jobs = new Map();
const livePlaybackSessions = new Map();
const livePlaybackIdleTimeoutMs = 180_000;
let livePlaybackCleanupTimer = null;
const downloadStartingIds = new Set();
const downloadedMediaFileSizeCache = new Map();
const downloadedMediaFileSizeCacheTtlMs = 30_000;
const commentJobs = new Map();
const channelLookups = new Map();
let shortsApiCache = null;
const smartPlaylistSnapshots = new Map();
const magicPlaylistSnapshots = new Map();
const magicPlaylistResponseCache = new Map();
let shortsApiCacheExpiresAt = 0;
let downloadedMetadataWorkerRunning = false;
const ffmpegAvailable = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const ffprobeAvailable = spawnSync(process.env.FFPROBE_PATH || 'ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

function readDockerGatewayAddresses() {
  if (!existsSync('/.dockerenv')) return new Set();
  try {
    return new Set(readFileSync('/proc/net/route', 'utf8').split(/\r?\n/).slice(1).flatMap(line => {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 4 || fields[1] !== '00000000' || !(Number.parseInt(fields[3], 16) & 0x2)) return [];
      const value = Number.parseInt(fields[2], 16) >>> 0;
      return [[value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff].join('.')];
    }));
  } catch { return new Set(); }
}
const dockerGatewayAddresses = readDockerGatewayAddresses();

function configuredVolumeRoot(directory) {
  const absolute = path.resolve(directory);
  const relative = path.relative('/Volumes', absolute);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return '';
  const volumeName = relative.split(path.sep)[0];
  return volumeName ? path.join('/Volumes', volumeName) : '';
}

async function mountedVolumeRoot(volumeRoot) {
  if (!volumeRoot) return true;
  const [volumeInfo, volumesInfo] = await Promise.all([
    stat(volumeRoot).catch(() => null), stat('/Volumes').catch(() => null)
  ]);
  return Boolean(volumeInfo?.isDirectory() && volumesInfo?.isDirectory() && volumeInfo.dev !== volumesInfo.dev);
}

function mediaStorageRootIsMountedSync(directory) {
  const volumeRoot = configuredVolumeRoot(directory);
  if (!volumeRoot) return true;
  try {
    const volumeInfo = statSync(volumeRoot);
    const volumesInfo = statSync('/Volumes');
    const directoryInfo = statSync(directory);
    return volumeInfo.isDirectory() && volumesInfo.isDirectory()
      && volumeInfo.dev !== volumesInfo.dev && directoryInfo.isDirectory()
      && directoryInfo.dev === volumeInfo.dev;
  } catch { return false; }
}

async function mediaStorageRootIsMounted(directory) {
  const volumeRoot = configuredVolumeRoot(directory);
  if (!volumeRoot) return true;
  if (!await mountedVolumeRoot(volumeRoot)) return false;
  const [volumeInfo, directoryInfo] = await Promise.all([
    stat(volumeRoot).catch(() => null), stat(directory).catch(() => null)
  ]);
  return Boolean(volumeInfo?.isDirectory() && directoryInfo?.isDirectory()
    && directoryInfo.dev === volumeInfo.dev);
}

async function externalStorageVolumeMounted(target) {
  return Boolean(target?.mediaDirectory && await mediaStorageRootIsMounted(target.mediaDirectory));
}

async function resolveMountedVolumePath(volumeRoot, relativePath) {
  const absolute = path.resolve(volumeRoot, relativePath);
  const relative = path.relative(volumeRoot, absolute);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return absolute;
  const parts = relative.split(path.sep).filter(Boolean);
  let current = volumeRoot;
  for (let index = 0; index < parts.length; index += 1) {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    const entry = entries.find(candidate => candidate.name === parts[index])
      || entries.find(candidate => candidate.name.toLowerCase() === parts[index].toLowerCase());
    if (!entry) return path.join(current, ...parts.slice(index));
    current = path.join(current, entry.name);
  }
  return current;
}

async function resolveExternalStorageTargetOnVolume(target) {
  if (!target?.volumeRoot) return target;
  const resolved = { ...target };
  for (const key of ['mediaDirectory', 'imageCacheDirectory', 'quarantineDirectory', 'transcriptionAudioDirectory', 'torrentStagingDirectory']) {
    const relative = path.relative(target.volumeRoot, target[key]);
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) continue;
    resolved[key] = await resolveMountedVolumePath(target.volumeRoot, relative);
  }
  return resolved;
}

function makeExternalStorageTarget(mediaPath, volumeRoot = '') {
  const media = path.resolve(mediaPath);
  const data = path.dirname(media);
  const configuredRoot = configuredVolumeRoot(configuredExternalMediaDirectory);
  const resolveConfiguredVolumePath = (configuredPath, fallbackPath) => {
    if (!configuredPath) return fallbackPath;
    const absolute = path.resolve(configuredPath);
    if (!volumeRoot || !configuredRoot) return absolute;
    const relative = path.relative(configuredRoot, absolute);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return absolute;
    return path.resolve(volumeRoot, relative);
  };
  return {
    volumeRoot,
    mediaDirectory: media,
    imageCacheDirectory: resolveConfiguredVolumePath(configuredExternalImageCacheDirectory, path.join(data, 'images')),
    quarantineDirectory: resolveConfiguredVolumePath(configuredExternalQuarantineDirectory, path.join(data, 'quarantine')),
    transcriptionAudioDirectory: resolveConfiguredVolumePath(configuredExternalTranscriptionAudioDirectory, path.join(data, 'transcription-audio')),
    torrentStagingDirectory: resolveConfiguredVolumePath(configuredExternalTorrentStagingDirectory, path.join(data, 'torrent-staging'))
  };
}

async function discoverExternalStorageTarget() {
  if (configuredExternalMediaDirectory) {
    const volumeRoot = configuredVolumeRoot(configuredExternalMediaDirectory);
    if (!volumeRoot) {
      if (!await stat(configuredExternalMediaDirectory).catch(() => null)) return null;
      return makeExternalStorageTarget(configuredExternalMediaDirectory);
    }
    if (await mountedVolumeRoot(volumeRoot)) {
      return resolveExternalStorageTargetOnVolume(makeExternalStorageTarget(configuredExternalMediaDirectory, volumeRoot));
    }

    // macOS may assign a different mount name than the one recorded in .env.
    // Follow the same YourTube directory on the mounted drive and remap all
    // configured asset paths relative to that drive root.
    const configuredRelativeMedia = path.relative(volumeRoot, configuredExternalMediaDirectory);
    const relativeParts = configuredRelativeMedia.split(path.sep).filter(Boolean);
    const yourTubeIndex = relativeParts.findIndex(part => part.toLowerCase() === 'yourtube');
    if (yourTubeIndex < 0) return null;
    const yourTubeRelativeRoot = path.join(...relativeParts.slice(0, yourTubeIndex + 1));
    const volumes = await readdir('/Volumes', { withFileTypes: true }).catch(() => []);
    for (const entry of volumes) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const mountedRoot = path.join('/Volumes', entry.name);
      if (path.resolve(mountedRoot) === path.resolve(volumeRoot) || !await mountedVolumeRoot(mountedRoot)) continue;
      const yourTubeRoot = await resolveMountedVolumePath(mountedRoot, yourTubeRelativeRoot);
      const info = await stat(yourTubeRoot).catch(() => null);
      if (!info?.isDirectory()) continue;
      const mediaPathWithinRoot = relativeParts.slice(yourTubeIndex + 1);
      return resolveExternalStorageTargetOnVolume(makeExternalStorageTarget(path.join(yourTubeRoot, ...mediaPathWithinRoot), mountedRoot));
    }
    return null;
  }

  const volumes = await readdir('/Volumes', { withFileTypes: true }).catch(() => []);
  for (const entry of volumes) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const volumeRoot = path.join('/Volumes', entry.name);
    if (!await mountedVolumeRoot(volumeRoot)) continue;
    const yourTubeRoot = await resolveMountedVolumePath(volumeRoot, 'yourtube');
    const info = await stat(yourTubeRoot).catch(() => null);
    if (!info?.isDirectory()) continue;
    return resolveExternalStorageTargetOnVolume(makeExternalStorageTarget(path.join(yourTubeRoot, 'data', 'media'), volumeRoot));
  }
  return null;
}

function configureMediaStorage(target = null, preference = mediaStoragePreference) {
  externalStorageTarget = target;
  const useExternalAsPrimary = Boolean(target && preference === 'external');
  mediaDirectoryIsExternal = useExternalAsPrimary;
  mediaDirectory = useExternalAsPrimary ? target.mediaDirectory : localMediaDirectory;
  shortsMediaDirectory = path.join(mediaDirectory, 'shorts');
  torrentMediaDirectory = path.join(mediaDirectory, 'torrents');
  torrentInboxDirectory = path.join(torrentMediaDirectory, 'incoming');
  torrentStagingDirectory = useExternalAsPrimary ? target.torrentStagingDirectory : localTorrentStagingDirectory;
  imageCacheDirectory = useExternalAsPrimary ? target.imageCacheDirectory : localImageCacheDirectory;
  quarantineDirectory = useExternalAsPrimary ? target.quarantineDirectory : localQuarantineDirectory;
  transcriptionAudioDirectory = useExternalAsPrimary ? target.transcriptionAudioDirectory : localTranscriptionAudioDirectory;
  const directories = target
    ? preference === 'external'
      ? [target.mediaDirectory, localMediaDirectory, ...fallbackMediaDirectories]
      : [localMediaDirectory, target.mediaDirectory, ...fallbackMediaDirectories]
    : [localMediaDirectory, ...fallbackMediaDirectories];
  mediaStorageRoots = [...new Set(directories)].map(directory => ({
    directory,
    shorts: path.join(directory, 'shorts'),
    torrents: path.join(directory, 'torrents')
  }));
}

async function hashFileSha256(filePath, { signal } = {}) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath, signal ? { signal } : undefined);
    stream.on('data', chunk => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', resolve);
  });
  return hash.digest('hex');
}

function storageFileIdentity(category, filePath) {
  const basename = path.basename(filePath);
  if (category === 'media') {
    const match = basename.match(/^([A-Za-z0-9_-]{11})\.(?:webm|mp4)$/i);
    return { videoId: match?.[1] || '', imageKey: '' };
  }
  if (category === 'images') return { videoId: '', imageKey: /^[a-f0-9]{64}$/i.test(basename) ? basename : '' };
  return { videoId: '', imageKey: '' };
}

function trustedStorageChecksum(category, filePath, identity) {
  if (category === 'media' && identity.videoId) {
    const row = database.prepare(`SELECT integrity_checksum AS checksum, integrity_status AS status
      FROM downloads WHERE video_id = ?`).get(identity.videoId);
    if (['verified', 'container-checked'].includes(row?.status) && /^[a-f0-9]{64}$/i.test(String(row?.checksum || ''))) {
      return String(row.checksum).toLowerCase();
    }
  }
  if (category === 'images' && identity.imageKey) {
    const row = database.prepare('SELECT payload_checksum AS checksum FROM cached_images WHERE image_key = ?').get(identity.imageKey);
    if (/^[a-f0-9]{64}$/i.test(String(row?.checksum || ''))) return String(row.checksum).toLowerCase();
  }
  return '';
}

function persistStorageConflict(context) {
  const now = new Date().toISOString();
  const existing = database.prepare(`SELECT conflict_id AS id, status, source_sha256 AS sourceSha,
    destination_sha256 AS destinationSha, expected_sha256 AS expectedSha
    FROM media_storage_conflicts WHERE category = ? AND relative_path = ?
      AND source_path = ? AND destination_path = ?`).get(
    context.category, context.relativePath, context.sourcePath, context.destinationPath
  );
  if (existing?.status === 'preserved' && existing.sourceSha === context.sourceSha
    && existing.destinationSha === context.destinationSha && existing.expectedSha === context.expectedSha) {
    return { id: existing.id, preserved: true };
  }
  const id = existing?.id || randomUUID();
  database.prepare(`INSERT INTO media_storage_conflicts
    (conflict_id, migration_id, category, relative_path, video_id, source_path, destination_path,
      source_label, destination_label, source_sha256, destination_sha256, expected_sha256,
      source_size, destination_size, reason, status, decision, created_at, updated_at, resolved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unresolved', '', ?, ?, '')
    ON CONFLICT(category, relative_path, source_path, destination_path) DO UPDATE SET
      migration_id = excluded.migration_id, video_id = excluded.video_id,
      source_label = excluded.source_label, destination_label = excluded.destination_label,
      source_sha256 = excluded.source_sha256, destination_sha256 = excluded.destination_sha256,
      expected_sha256 = excluded.expected_sha256, source_size = excluded.source_size,
      destination_size = excluded.destination_size, reason = excluded.reason,
      status = 'unresolved', decision = '', updated_at = excluded.updated_at, resolved_at = ''`)
    .run(id, context.migrationId, context.category, context.relativePath, context.videoId,
      context.sourcePath, context.destinationPath, context.sourceLabel, context.destinationLabel,
      context.sourceSha, context.destinationSha, context.expectedSha, context.sourceSize,
      context.destinationSize, context.reason, now, now);
  return { id, preserved: false };
}

function recordStorageFileOutcome(context, outcome) {
  const now = new Date().toISOString();
  database.prepare(`INSERT INTO media_storage_file_ledger
    (migration_id, category, relative_path, video_id, source_path, destination_path,
      source_sha256, destination_sha256, expected_sha256, outcome, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(context.migrationId, context.category, context.relativePath, context.videoId,
      context.sourcePath, context.destinationPath, context.sourceSha, context.destinationSha,
      context.expectedSha, outcome, now);
  recordMediaStorageAction({ actor: 'system', action: 'media.storage_asset_reconciled',
    entityType: context.videoId ? 'video' : 'storage-asset', entityId: context.videoId || context.relativePath,
    outcome, reasonCode: context.reason || outcome, sourceComponent: 'media-storage',
    evidence: 'The asset copies were compared by SHA-256 and the selected safe outcome was recorded.',
    details: { migrationId: context.migrationId, category: context.category, relativePath: context.relativePath,
      sourcePath: context.sourcePath, destinationPath: context.destinationPath,
      sourceSha256: context.sourceSha, destinationSha256: context.destinationSha,
      expectedSha256: context.expectedSha, sourceSize: context.sourceSize,
      destinationSize: context.destinationSize, outcome } });
}

async function installVerifiedStorageCopy(sourcePath, destinationPath, expectedSourceHash,
  onCopyProgress = () => {}, { assertAvailable = async () => {}, signal, preserveSource = false } = {}) {
  await assertAvailable();
  const sourceBefore = await stat(sourcePath);
  await mkdir(path.dirname(destinationPath), { recursive: true });
  const temporaryPath = `${destinationPath}.${randomUUID()}.moving`;
  const backupPath = `${destinationPath}.${randomUUID()}.backup.moving`;
  let destinationBackedUp = false;
  let destinationInstalled = false;
  try {
    const sourceStream = createReadStream(sourcePath);
    sourceStream.on('data', chunk => onCopyProgress(chunk.length, 'copying'));
    await pipeline(sourceStream, createWriteStream(temporaryPath, { flags: 'wx' }), ...(signal ? [{ signal }] : []));
    await assertAvailable();
    onCopyProgress(0, 'verifying');
    const [sourceAfter, temporaryInfo, temporaryHash] = await Promise.all([
      stat(sourcePath), stat(temporaryPath), hashFileSha256(temporaryPath)
    ]);
    if (sourceAfter.size !== sourceBefore.size || sourceAfter.mtimeMs !== sourceBefore.mtimeMs
      || temporaryInfo.size !== sourceBefore.size || temporaryHash !== expectedSourceHash) {
      throw new Error('The canonical source changed during reconciliation; both original copies were retained.');
    }
    await assertAvailable();
    if (await stat(destinationPath).catch(() => null)) {
      await rename(destinationPath, backupPath);
      destinationBackedUp = true;
    }
    await rename(temporaryPath, destinationPath);
    destinationInstalled = true;
    if (await hashFileSha256(destinationPath) !== expectedSourceHash) {
      throw new Error('The replacement copy failed its checksum verification; the previous destination was restored.');
    }
    await assertAvailable();
    if (destinationBackedUp) {
      await unlink(backupPath);
      destinationBackedUp = false;
    }
    destinationInstalled = false;
    if (!preserveSource) await unlink(sourcePath);
  } catch (error) {
    if (destinationInstalled) await unlink(destinationPath).catch(() => {});
    if (destinationBackedUp) await rename(backupPath, destinationPath).catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

function updateMediaStorageStatus(patch) {
  mediaStorageStatus = { ...mediaStorageStatus, ...patch, updatedAt: new Date().toISOString() };
}

function externalStorageUnavailableError() {
  return Object.assign(new Error('The external drive became unavailable during the library move.'), {
    code: 'EXTERNAL_MEDIA_UNAVAILABLE'
  });
}

async function assertExternalStorageAvailable(target, signal) {
  if (signal?.aborted) throw signal.reason || Object.assign(new Error('The library move was interrupted.'), { code: 'STORAGE_MOVE_INTERRUPTED' });
  const volumeRoot = target?.volumeRoot || configuredVolumeRoot(target?.mediaDirectory || '');
  if (volumeRoot && !await mountedVolumeRoot(volumeRoot)) throw externalStorageUnavailableError();
  const mediaInfo = target?.mediaDirectory ? await stat(target.mediaDirectory).catch(() => null) : null;
  if (!mediaInfo?.isDirectory()) throw externalStorageUnavailableError();
  if (volumeRoot) {
    const rootInfo = await stat(volumeRoot).catch(() => null);
    const volumesInfo = await stat('/Volumes').catch(() => null);
    if (!rootInfo?.isDirectory() || !volumesInfo?.isDirectory() || rootInfo.dev === volumesInfo.dev || mediaInfo.dev !== rootInfo.dev) {
      throw externalStorageUnavailableError();
    }
  }
}

async function moveStorageFile(sourcePath, destinationPath, onCopyProgress = () => {}, {
  assertAvailable = async () => {}, signal, context = null, preserveSource = false
} = {}) {
  await assertAvailable();
  const sourceBefore = await stat(sourcePath);
  const destinationBefore = await stat(destinationPath).catch(() => null);
  const identity = context ? storageFileIdentity(context.category, sourcePath) : { videoId: '', imageKey: '' };
  const expectedSha = context ? trustedStorageChecksum(context.category, sourcePath, identity) : '';
  const sourceSha = await hashFileSha256(sourcePath);
  const destinationSha = destinationBefore?.isFile() ? await hashFileSha256(destinationPath) : '';
  const baseContext = context ? { ...context, videoId: identity.videoId, expectedSha,
    sourceSha, destinationSha, sourceSize: sourceBefore.size, destinationSize: destinationBefore?.size || 0 } : null;

  const retainConflict = async reason => {
    if (baseContext) {
      baseContext.reason = reason;
      const conflict = persistStorageConflict(baseContext);
      if (baseContext.videoId) mediaStorageConflicts.add(baseContext.videoId);
      recordStorageFileOutcome(baseContext, conflict.preserved ? 'preserved-both' : 'needs-user-choice');
      return conflict.preserved ? 'preserved' : 'conflict';
    }
    return 'conflict';
  };

  if (!destinationBefore) {
    if (expectedSha && sourceSha !== expectedSha) return retainConflict('trusted-checksum-mismatch');
    await mkdir(path.dirname(destinationPath), { recursive: true });
    if (preserveSource) {
      await installVerifiedStorageCopy(sourcePath, destinationPath, sourceSha, onCopyProgress,
        { assertAvailable, signal, preserveSource: true });
    } else {
      try {
        await assertAvailable();
        await rename(sourcePath, destinationPath);
        await assertAvailable();
      } catch (error) {
        if (error.code !== 'EXDEV') throw error;
        await installVerifiedStorageCopy(sourcePath, destinationPath, sourceSha, onCopyProgress, { assertAvailable, signal });
      }
    }
    if (baseContext) {
      baseContext.destinationSha = sourceSha;
      baseContext.destinationSize = sourceBefore.size;
      recordStorageFileOutcome(baseContext, preserveSource ? 'kept-local-copy-created' : 'moved');
    }
    return preserveSource ? 'kept-local-copy-created' : 'moved';
  }

  onCopyProgress(0, 'verifying');
  if (sourceBefore.isFile() && destinationBefore.isFile() && sourceSha === destinationSha) {
    await assertAvailable();
    if (!preserveSource) await unlink(sourcePath);
    if (baseContext) recordStorageFileOutcome(baseContext, preserveSource ? 'kept-local-copy-preserved' : 'deduplicated');
    return preserveSource ? 'kept-local-copy-preserved' : 'deduplicated';
  }

  if (expectedSha && sourceSha !== expectedSha && destinationSha !== expectedSha) {
    return retainConflict('trusted-checksum-mismatch');
  }
  if (expectedSha && destinationSha === expectedSha) {
    await assertAvailable();
    if (!preserveSource) await unlink(sourcePath);
    if (baseContext) recordStorageFileOutcome(baseContext, preserveSource ? 'kept-local-copy-preserved' : 'reconciled-destination');
    return preserveSource ? 'kept-local-copy-preserved' : 'reconciled-destination';
  }
  if (expectedSha && sourceSha === expectedSha) {
    await installVerifiedStorageCopy(sourcePath, destinationPath, sourceSha, onCopyProgress,
      { assertAvailable, signal, preserveSource });
    if (baseContext) {
      baseContext.destinationSha = sourceSha;
      baseContext.destinationSize = sourceBefore.size;
      recordStorageFileOutcome(baseContext, preserveSource ? 'kept-local-copy-reconciled' : 'reconciled-source');
    }
    return preserveSource ? 'kept-local-copy-reconciled' : 'reconciled-source';
  }
  return retainConflict(expectedSha ? 'trusted-checksum-mismatch' : 'different-content-no-trusted-checksum');
}

async function scanMediaStorageTrees(trees, assertAvailable = async () => {}) {
  const files = [];
  const pending = trees
    .filter(([sourceRoot, destinationRoot]) => path.resolve(sourceRoot) !== path.resolve(destinationRoot))
    .map(([source, destination, category = 'media']) => ({ source, destination, category }));
  let scannedBytes = 0;
  updateMediaStorageStatus({ phase: 'scanning', message: 'Counting local media and supporting assets before the move.', scannedFiles: 0, scannedBytes: 0, totalFiles: 0, totalBytes: 0 });
  while (pending.length) {
    await assertAvailable();
    const current = pending.pop();
    const entries = await readdir(current.source, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      await assertAvailable();
      if (entry.name === '.DS_Store' || entry.name === '.localized' || entry.name.startsWith('._') || entry.name.endsWith('.moving')) continue;
      const sourcePath = path.join(current.source, entry.name);
      const destinationPath = path.join(current.destination, entry.name);
      if (entry.isDirectory()) {
        pending.push({ source: sourcePath, destination: destinationPath, category: current.category });
      } else if (entry.isFile()) {
        const info = await stat(sourcePath);
        files.push({ sourcePath, destinationPath, size: info.size, category: current.category,
          relativePath: path.relative(trees.find(tree => tree[2] === current.category)?.[0] || current.source, sourcePath) });
        scannedBytes += info.size;
        updateMediaStorageStatus({ scannedFiles: files.length, scannedBytes, totalFiles: 0, totalBytes: 0 });
      }
    }
  }
  return files;
}

async function getMediaStorageBlockers({ includeReconciliation = true } = {}) {
  const blockers = [];
  if (jobs.size || downloadStartingIds.size) blockers.push('media downloads are active');
  if (mediaFolderImports.size || mediaFolderImportJobs.size || mediaFolderScanPromise) blockers.push('media folder scan or import is active');
  if (integrityVerificationJobs.size) blockers.push('media integrity checks are active');
  if (keptLocalMediaWorkerRunning) blockers.push('a local Keep copy is being prepared');
  if (remoteImageInFlight.size) blockers.push('images are being cached');
  if (downloadedMetadataWorkerRunning) {
    const current = database.prepare("SELECT phase, message FROM download_metadata WHERE status = 'running' ORDER BY updated_at DESC LIMIT 1").get();
    const phase = String(current?.phase || current?.message || '').trim();
    blockers.push(phase ? `metadata enrichment is active (${phase})` : 'metadata enrichment is active');
  }
  if (mediaStorageMigrationPromise) blockers.push('another storage move is active');
  if (includeReconciliation && (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive)) {
    blockers.push('a storage conflict decision is active');
  }
  try {
    const status = JSON.parse(await readFile(torrentAcquisitionStatusPath, 'utf8'));
    if (status.status && !['idle', 'waiting-backend'].includes(status.status)) blockers.push('torrent acquisition is active');
  } catch (error) {
    if (error.code !== 'ENOENT') blockers.push('torrent acquisition status is being updated');
  }
  return [...new Set(blockers)];
}

function restartTorrentWorkerForStorageChange() {
  if (serverShuttingDown) return;
  if (!torrentWorkerProcess) {
    if (torrentWorkerRestartTimer) clearTimeout(torrentWorkerRestartTimer);
    torrentWorkerRestartTimer = setTimeout(() => {
      torrentWorkerRestartTimer = null;
      startTorrentFolderWorker();
    }, 50);
    torrentWorkerRestartTimer.unref?.();
    return;
  }
  torrentWorkerStorageRestart = true;
  try { torrentWorkerProcess.kill('SIGTERM'); }
  catch (error) { console.warn('[torrent-folder] Could not restart worker for media storage change:', error.message || error); }
}

async function reconcileRemovableMediaStorage() {
  if (serverShuttingDown) return;
  if (mediaStorageMigrationPromise) {
    if (mediaStorageMigrationTarget && !await externalStorageVolumeMounted(mediaStorageMigrationTarget)) {
      mediaStorageMigrationAbortController?.abort(externalStorageUnavailableError());
    }
    return;
  }
  if (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) return;
  const target = await discoverExternalStorageTarget();
  if (!target) {
    const wasExternal = mediaDirectoryIsExternal;
    const hadExternalTarget = Boolean(externalStorageTarget);
    if (wasExternal || hadExternalTarget) {
      configureMediaStorage(null, 'local');
      console.warn('[media-storage] External volume is unavailable; YourTube is using local storage. External-only files will return when the volume is mounted again.');
      attachMediaFolderWatcher();
      if (wasExternal || hadExternalTarget) {
        handleMediaFolderChange();
        restartTorrentWorkerForStorageChange();
      }
    }
    externalMediaTargetUnavailable = Boolean(configuredExternalMediaDirectory || wasExternal
      || hadExternalTarget || mediaStorageMoveRequested || mediaStorageStatus.state === 'unavailable'
      || Number(lastKnownExternalStorageDistribution?.files) > 0);
    if (externalMediaTargetUnavailable) {
      const alreadyUnavailable = mediaStorageStatus.state === 'unavailable';
      const transitionId = alreadyUnavailable && mediaStorageStatus.transitionId ? mediaStorageStatus.transitionId : randomUUID();
      const requestedDestination = mediaStorageMoveRequested || mediaStoragePreference;
      const message = mediaStorageMoveRequested
        ? `The external drive is not mounted. The requested move to ${mediaStorageMoveRequested === 'external' ? 'the drive' : 'this computer'} will resume when it reconnects.`
        : wasExternal
          ? 'The external drive disconnected. YourTube is using local storage for new media; drive-only files will return when it is mounted.'
          : hadExternalTarget
            ? 'The external drive disconnected. YourTube is using this computer; drive-only files will return when it reconnects.'
            : 'The configured external drive is not mounted. YourTube is using local storage until it appears.';
      updateMediaStorageStatus({ state: 'unavailable', phase: 'waiting-for-drive', message, transitionId,
        startedAt: alreadyUnavailable ? mediaStorageStatus.startedAt : new Date().toISOString(),
        activeDirectory: mediaDirectory, targetDirectory: configuredExternalMediaDirectory || mediaStorageStatus.targetDirectory,
        destination: requestedDestination, waitingFor: ['external drive'] });
      if (!alreadyUnavailable) {
        persistMediaStorageEvent({ id: transitionId, status: 'unavailable', completedAt: '', occurredAt: new Date().toISOString(),
          message, activeDirectory: mediaDirectory, targetDirectory: configuredExternalMediaDirectory,
          destination: requestedDestination, actor: mediaStorageMoveRequested ? 'user' : 'system' });
        recordMediaStorageAction({ actor: mediaStorageMoveRequested ? 'user' : 'system', action: 'media.storage_volume_unavailable', entityType: 'storage', entityId: transitionId,
          outcome: 'fallback-local', reasonCode: 'external-volume-missing', sourceComponent: 'media-storage',
          evidence: 'The external media volume could not be found; new media work remains on local storage.',
          details: { activeDirectory: mediaDirectory, targetDirectory: configuredExternalMediaDirectory,
            requestedDestination: mediaStorageMoveRequested || '' } });
      }
    } else {
      updateMediaStorageStatus({ state: 'local', phase: 'idle', message: 'Using local media storage.', activeDirectory: mediaDirectory, destination: 'local', waitingFor: [] });
    }
    return;
  }
  // Volume discovery is asynchronous. A conflict decision may have started
  // while it was in flight, so recheck before changing active storage roots.
  if (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) return;

  const externalWasUnavailable = externalMediaTargetUnavailable || mediaStorageStatus.state === 'unavailable';
  externalMediaTargetUnavailable = false;
  const destination = mediaStorageMoveRequested || mediaStoragePreference;
  const destinationDirectory = destination === 'external' ? target.mediaDirectory : localMediaDirectory;
  if (!mediaStorageMoveRequested && destination === 'local') {
    const activeTorrentStage = torrentStagingDirectory;
    const hasActiveTorrentStage = (await readdir(activeTorrentStage).catch(() => [])).length > 0;
    configureMediaStorage(target, 'local');
    if (hasActiveTorrentStage) torrentStagingDirectory = activeTorrentStage;
    if (externalWasUnavailable) {
      const occurredAt = new Date().toISOString();
      const message = 'External drive connected. YourTube is using this computer for new media; the drive library is available as a secondary location.';
      const event = { id: randomUUID(), status: 'available', occurredAt, completedAt: occurredAt,
        message, activeDirectory: mediaDirectory, targetDirectory: target.mediaDirectory,
        externalDirectory: target.mediaDirectory, volumeRoot: target.volumeRoot || '', destination: 'local', actor: 'system' };
      persistMediaStorageEvent(event);
      recordMediaStorageAction({ action: 'media.storage_volume_available', entityType: 'storage', entityId: event.id,
        outcome: 'available', reasonCode: 'external-volume-reconnected', sourceComponent: 'media-storage',
        evidence: 'The previously unavailable external media volume was detected again.',
        details: { activeDirectory: mediaDirectory, externalDirectory: target.mediaDirectory,
          volumeRoot: target.volumeRoot || '', preference: 'local' } });
    }
    if (!['scanning', 'copying', 'finalizing'].includes(mediaStorageStatus.state)) {
      updateMediaStorageStatus({ state: 'local', phase: 'ready', message: 'YourTube is using this computer for new media. The external drive remains available.',
        activeDirectory: mediaDirectory, targetDirectory: target.mediaDirectory, destination: 'local', waitingFor: [] });
    }
    if (externalWasUnavailable) restartTorrentWorkerForStorageChange();
    return;
  }
  if (!mediaStorageMoveRequested && destination === 'external'
    && mediaDirectoryIsExternal && path.resolve(target.mediaDirectory) === path.resolve(mediaDirectory)) {
    if (!['scanning', 'copying', 'finalizing'].includes(mediaStorageStatus.state)) {
      updateMediaStorageStatus({ state: 'ready', phase: 'ready', message: 'YourTube is using the external media library.', activeDirectory: mediaDirectory,
        targetDirectory: mediaDirectory, destination: 'external', waitingFor: [] });
    }
    return;
  }
  if (mediaStorageStatus.state === 'error' && Date.now() < mediaStorageRetryAt) return;

  mediaStorageTransitionPending = true;
  const sameTransition = mediaStorageStatus.transitionId
    && mediaStorageStatus.destination === destination
    && path.resolve(mediaStorageStatus.targetDirectory || '') === path.resolve(destinationDirectory)
    && ['detected', 'waiting', 'error', 'unavailable'].includes(mediaStorageStatus.state);
  const transitionId = sameTransition ? mediaStorageStatus.transitionId : randomUUID();
  const startedAt = sameTransition && mediaStorageStatus.startedAt ? mediaStorageStatus.startedAt : new Date().toISOString();
  if (!sameTransition) {
    mediaStorageBlockerSignature = '';
    mediaStorageRetryAt = 0;
    updateMediaStorageStatus({ state: 'detected', phase: 'detected', message: `External drive detected. Preparing to move the library to ${destination === 'external' ? 'the drive' : 'this computer'}.`,
      transitionId, startedAt, targetDirectory: destinationDirectory, externalDirectory: target.mediaDirectory,
      activeDirectory: mediaDirectory, destination, requestedBy: mediaStorageMoveRequested ? 'user' : 'system', waitingFor: [],
      scannedFiles: 0, totalFiles: 0, completedFiles: 0, totalBytes: 0, completedBytes: 0,
      currentFile: '', currentFileBytes: 0, currentFileSize: 0, moved: 0, deduplicated: 0, keptLocal: 0, conflicts: 0 });
  }
  const blockers = await getMediaStorageBlockers();
  if (blockers.length) {
    const signature = blockers.join('|');
    updateMediaStorageStatus({ state: 'waiting', phase: 'waiting-for-safe-window',
      message: `Move to ${destination === 'external' ? 'the external drive' : 'this computer'} is waiting because ${blockers[0]}.`, transitionId, startedAt,
      targetDirectory: destinationDirectory, externalDirectory: target.mediaDirectory, activeDirectory: mediaDirectory,
      destination, requestedBy: mediaStorageMoveRequested ? 'user' : 'system', waitingFor: blockers });
    if (signature !== mediaStorageBlockerSignature) {
      mediaStorageBlockerSignature = signature;
      recordMediaStorageAction({ actor: mediaStorageMoveRequested ? 'user' : 'system', action: 'media.storage_migration_waiting', entityType: 'storage', entityId: transitionId,
        outcome: 'waiting', reasonCode: 'active-work-protected', sourceComponent: 'media-storage',
        evidence: 'Storage migration is waiting for active media work to reach a safe point.', details: { blockers, destination } });
    }
    mediaStorageTransitionPending = false;
    return;
  }
  mediaStorageBlockerSignature = '';
  mediaStorageMigrationTarget = target;
  mediaStorageMigrationAbortController = new AbortController();
  const migrationSignal = mediaStorageMigrationAbortController.signal;
  const assertMigrationStorageAvailable = () => assertExternalStorageAvailable(target, migrationSignal);
  updateMediaStorageStatus({ state: 'scanning', phase: 'preparing', message: `Starting the safe move to ${destination === 'external' ? 'the external drive' : 'this computer'}.`,
    transitionId, startedAt, targetDirectory: destinationDirectory, externalDirectory: target.mediaDirectory,
    activeDirectory: mediaDirectory, destination, requestedBy: mediaStorageMoveRequested ? 'user' : 'system', waitingFor: [] });
  recordMediaStorageAction({ actor: mediaStorageMoveRequested ? 'user' : 'system', action: 'media.storage_migration_started', entityType: 'storage', entityId: transitionId,
    outcome: 'started', reasonCode: mediaStorageMoveRequested ? 'user-requested-location-change' : 'external-volume-detected', sourceComponent: 'media-storage',
    evidence: 'No conflicting media jobs were active; verified asset migration has started.',
    details: { actor: mediaStorageMoveRequested ? 'user' : 'system', destination,
      activeDirectory: mediaDirectory, targetDirectory: destinationDirectory, externalDirectory: target.mediaDirectory } });
  mediaStorageMigrationPromise = (async () => {
    try {
      const destinationMedia = destination === 'external' ? target.mediaDirectory : localMediaDirectory;
      const destinationImages = destination === 'external' ? target.imageCacheDirectory : localImageCacheDirectory;
      const destinationQuarantine = destination === 'external' ? target.quarantineDirectory : localQuarantineDirectory;
      const destinationTranscriptions = destination === 'external' ? target.transcriptionAudioDirectory : localTranscriptionAudioDirectory;
      const sourceMedia = destination === 'external' ? localMediaDirectory : target.mediaDirectory;
      const sourceImages = destination === 'external' ? localImageCacheDirectory : target.imageCacheDirectory;
      const sourceQuarantine = destination === 'external' ? localQuarantineDirectory : target.quarantineDirectory;
      const sourceTranscriptions = destination === 'external' ? localTranscriptionAudioDirectory : target.transcriptionAudioDirectory;
      await Promise.all([
        mkdir(destinationMedia, { recursive: true }),
        mkdir(destinationImages, { recursive: true }),
        mkdir(destinationQuarantine, { recursive: true }),
        destination === 'external' ? mkdir(target.torrentStagingDirectory, { recursive: true }) : Promise.resolve(),
        keepTranscriptionAudio ? mkdir(destinationTranscriptions, { recursive: true }) : Promise.resolve()
      ]);
      const localTorrentStageEntries = await readdir(localTorrentStagingDirectory).catch(() => []);
      const currentTorrentStageEntries = await readdir(torrentStagingDirectory).catch(() => []);
      if (currentTorrentStageEntries.length) {
        target.torrentStagingDirectory = torrentStagingDirectory;
        console.log('[media-storage] Keeping the active torrent staging path so qBittorrent seeding paths stay intact.');
      } else if (localTorrentStageEntries.length) {
        target.torrentStagingDirectory = localTorrentStagingDirectory;
        console.log('[media-storage] Keeping the existing local torrent staging path so qBittorrent seeding paths stay intact.');
      } else if (destination === 'local') {
        target.torrentStagingDirectory = localTorrentStagingDirectory;
      }
      const preservedTorrentStagingDirectory = target.torrentStagingDirectory;
      console.log(`[media-storage] Moving library assets to ${destinationDirectory}; verifying files before removing each source.`);
      const trees = [
        [sourceMedia, destinationMedia, 'media'],
        [sourceImages, destinationImages, 'images'],
        [sourceQuarantine, destinationQuarantine, 'quarantine']
      ];
      if (keepTranscriptionAudio) trees.push([sourceTranscriptions, destinationTranscriptions, 'transcription']);
      await assertMigrationStorageAvailable();
      const files = await scanMediaStorageTrees(trees, assertMigrationStorageAvailable);
      const keepLocalPaths = new Set(database.prepare(`SELECT k.local_path AS localPath
        FROM kept_local_media k JOIN video_preferences p ON p.video_id = k.video_id AND p.kept = 1
        WHERE k.status = 'ready' AND k.local_path <> ''`).all()
        .map(row => path.resolve(row.localPath)));
      const keepLocalVideoIds = new Set(database.prepare('SELECT video_id FROM video_preferences WHERE kept = 1').all()
        .map(row => String(row.video_id)));
      for (const file of files) {
        if (destination !== 'external' || file.category !== 'media') continue;
        const basename = path.basename(file.sourcePath);
        const mediaId = basename.split('.')[0];
        file.preserveSource = keepLocalPaths.has(path.resolve(file.sourcePath)) || keepLocalVideoIds.has(mediaId);
      }
      const keptLocalFiles = files.filter(file => file.preserveSource);
      if (keptLocalFiles.length) {
        console.log(`[media-storage] Preserving ${keptLocalFiles.length} kept media assets on this computer while copying them to the external library.`);
      }
      const isKeptVideo = database.prepare('SELECT 1 FROM video_preferences WHERE video_id = ? AND kept = 1');
      updateMediaStorageStatus({ state: 'copying', phase: 'copying', message: files.length
        ? `Moving media, images, and related assets to ${destination === 'external' ? 'the external drive' : 'this computer'}${keptLocalFiles.length ? ` · keeping ${keptLocalFiles.length} kept media assets on this computer` : ''}.`
        : `No assets need moving. Switching the library to ${destination === 'external' ? 'the external drive' : 'this computer'}.`,
      totalFiles: files.length, totalBytes: files.reduce((total, file) => total + file.size, 0),
      scannedFiles: files.length, scannedBytes: mediaStorageStatus.scannedBytes || 0,
      completedFiles: 0, completedBytes: 0, currentFile: '', currentFileBytes: 0, currentFileSize: 0, keptLocal: 0 });
      for (const file of files) {
        await assertMigrationStorageAvailable();
        if (destination === 'external' && file.category === 'media') {
          const mediaId = path.basename(file.sourcePath).split('.')[0];
          file.preserveSource = Boolean(file.preserveSource || isKeptVideo.get(mediaId));
        }
        const currentFile = path.basename(file.sourcePath);
        let currentFileBytes = 0;
        updateMediaStorageStatus({ currentFile, currentFileBytes: 0, currentFileSize: file.size,
          message: `Moving ${currentFile}` });
        const result = await moveStorageFile(file.sourcePath, file.destinationPath, (bytes, phase) => {
          currentFileBytes = Math.min(file.size, currentFileBytes + bytes);
          const now = Date.now();
          if (phase !== 'verifying' && now - mediaStorageProgressUpdatedAt < 150) return;
          mediaStorageProgressUpdatedAt = now;
          updateMediaStorageStatus({ phase, currentFileBytes, currentFileSize: file.size,
            message: phase === 'verifying' ? `Verifying ${currentFile}` : `Moving ${currentFile}` });
        }, { assertAvailable: assertMigrationStorageAvailable, signal: migrationSignal, context: {
          migrationId: transitionId, category: file.category, relativePath: file.relativePath,
          sourcePath: file.sourcePath, destinationPath: file.destinationPath,
          sourceLabel: destination === 'external' ? 'This computer' : 'External drive',
          destinationLabel: destination === 'external' ? 'External drive' : 'This computer'
        }, preserveSource: Boolean(file.preserveSource) });
        const moved = mediaStorageStatus.moved + Number(['moved', 'reconciled-source'].includes(result));
        const deduplicated = mediaStorageStatus.deduplicated + Number(['deduplicated', 'reconciled-destination'].includes(result));
        const keptLocal = mediaStorageStatus.keptLocal + Number(result.startsWith('kept-local-copy-'));
        const conflicts = mediaStorageStatus.conflicts + Number(result === 'conflict');
        updateMediaStorageStatus({ moved, deduplicated, keptLocal, conflicts,
          completedFiles: mediaStorageStatus.completedFiles + 1,
          completedBytes: mediaStorageStatus.completedBytes + file.size,
          currentFile: '', currentFileBytes: 0, currentFileSize: 0,
          message: result === 'kept-local-copy-created' || result === 'kept-local-copy-reconciled'
            ? `Copied ${currentFile} to the external library and kept its local copy.`
            : result === 'kept-local-copy-preserved'
              ? `Verified the external copy of ${currentFile}; its local copy remains in place.`
              : file.preserveSource && result === 'conflict'
                ? `Kept ${currentFile} on this computer; its external copy needs reconciliation.`
                : `Processed ${mediaStorageStatus.completedFiles + 1} of ${files.length} assets.` });
      }
      updateMediaStorageStatus({ state: 'finalizing', phase: 'finalizing', message: 'Finishing the library switch and refreshing media indexes.' });
      const requestedBy = mediaStorageStatus.requestedBy || 'system';
      const userRequestedMove = Boolean(mediaStorageMoveRequested);
      mediaStoragePreference = destination;
      database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`)
        .run('media_storage_preference', destination, new Date().toISOString());
      database.prepare('DELETE FROM app_settings WHERE setting_key = ?').run('media_storage_move_requested');
      mediaStorageMoveRequested = '';
      configureMediaStorage(target, destination);
      torrentStagingDirectory = preservedTorrentStagingDirectory;
      await mediaStorageLocationCounts();
      await requeueKeptLocalCopiesAfterStorageChange();
      mediaFolderMissingCandidates.clear();
      const moved = mediaStorageStatus.moved;
      const deduplicated = mediaStorageStatus.deduplicated;
      const keptLocal = mediaStorageStatus.keptLocal;
      const conflicts = mediaStorageStatus.conflicts;
      const totalBytes = mediaStorageStatus.totalBytes;
      const completedAt = new Date().toISOString();
      const keepSummary = keptLocal
        ? ` ${keptLocal} kept media assets remain available on this computer.`
        : '';
      const successMessage = `Library is ready on ${destination === 'external' ? 'the external drive' : 'this computer'}. ${moved} moved, ${deduplicated} identical copies merged, ${conflicts} different files kept at their source.${keepSummary}`;
      updateMediaStorageStatus({ state: destination === 'external' ? 'ready' : 'local', phase: 'ready', message: successMessage,
        activeDirectory: mediaDirectory, targetDirectory: mediaDirectory, externalDirectory: target.mediaDirectory,
        destination, requestedBy, waitingFor: [], currentFile: '', currentFileBytes: 0 });
      const previousEvent = mediaStorageStatus.lastEvent;
      const alreadyConfirmed = !userRequestedMove && moved === 0 && deduplicated === 0 && keptLocal === 0 && conflicts === 0
        && previousEvent?.status === 'completed'
        && path.resolve(previousEvent.targetDirectory || '') === path.resolve(mediaDirectory)
        && previousEvent.destination === destination;
      if (!alreadyConfirmed) {
        persistMediaStorageEvent({ id: transitionId, status: 'completed', occurredAt: startedAt, completedAt,
          message: successMessage, activeDirectory: mediaDirectory, targetDirectory: mediaDirectory,
          externalDirectory: target.mediaDirectory, volumeRoot: target.volumeRoot || '', destination, actor: requestedBy,
          moved, deduplicated, keptLocal, conflicts, totalFiles: mediaStorageStatus.totalFiles, totalBytes });
        recordMediaStorageAction({ actor: requestedBy, action: 'media.storage_migration_completed', entityType: 'storage', entityId: transitionId,
          outcome: conflicts ? 'completed-with-conflicts' : 'completed', reasonCode: userRequestedMove ? 'user-requested-location-change' : 'selected-library-location-active',
          sourceComponent: 'media-storage', evidence: 'The chosen library location is active after each asset was moved or verified.',
          details: { actor: requestedBy, destination, activeDirectory: mediaDirectory, externalDirectory: target.mediaDirectory,
            volumeRoot: target.volumeRoot || '',
            moved, deduplicated, keptLocal, conflicts, totalFiles: mediaStorageStatus.totalFiles, totalBytes } });
      } else {
        recordMediaStorageAction({ action: 'media.storage_migration_verified', entityType: 'storage', entityId: transitionId,
          outcome: 'already-ready', reasonCode: 'external-library-unchanged', sourceComponent: 'media-storage',
          evidence: 'The selected library location was already confirmed and no additional assets required moving.',
          details: { destination, activeDirectory: mediaDirectory } });
      }
      console.log(`[media-storage] ${successMessage} Active path: ${mediaDirectory}`);
      attachMediaFolderWatcher();
      handleMediaFolderChange();
      restartTorrentWorkerForStorageChange();
    } catch (error) {
      const requestedBy = mediaStorageStatus.requestedBy || (mediaStorageMoveRequested ? 'user' : 'system');
      const volumeIsMounted = await externalStorageVolumeMounted(target);
      if (serverShuttingDown) {
        const message = 'Library move paused for server shutdown. It will resume after restart; source files remain safe.';
        updateMediaStorageStatus({ state: 'waiting', phase: 'paused', message, currentFile: '', currentFileBytes: 0 });
        recordMediaStorageAction({ actor: requestedBy, action: 'media.storage_migration_paused', entityType: 'storage', entityId: transitionId,
          outcome: 'paused-for-restart', reasonCode: 'server-shutdown', sourceComponent: 'media-storage',
          evidence: 'The active library move was interrupted by graceful shutdown; it will be reconciled on the next start.',
          details: { destination, targetDirectory: destinationDirectory, completedFiles: mediaStorageStatus.completedFiles,
            totalFiles: mediaStorageStatus.totalFiles, keptLocal: mediaStorageStatus.keptLocal,
            error: error.message || String(error) } });
      } else if (!volumeIsMounted || error.code === 'EXTERNAL_MEDIA_UNAVAILABLE') {
        externalMediaTargetUnavailable = true;
        configureMediaStorage(null, 'local');
        attachMediaFolderWatcher();
        handleMediaFolderChange();
        restartTorrentWorkerForStorageChange();
        const message = 'The external drive disconnected during the move. Progress is paused, source files are retained, and the move will resume when the drive reconnects.';
        updateMediaStorageStatus({ state: 'unavailable', phase: 'waiting-for-drive', message, activeDirectory: mediaDirectory,
          targetDirectory: destinationDirectory, externalDirectory: target.mediaDirectory, destination,
          requestedBy, waitingFor: ['external drive'], currentFile: '', currentFileBytes: 0 });
        persistMediaStorageEvent({ id: transitionId, status: 'unavailable', occurredAt: startedAt, completedAt: '', message,
          activeDirectory: mediaDirectory, targetDirectory: destinationDirectory, externalDirectory: target.mediaDirectory,
          volumeRoot: target.volumeRoot || '', destination, actor: requestedBy,
          moved: mediaStorageStatus.moved, deduplicated: mediaStorageStatus.deduplicated,
          keptLocal: mediaStorageStatus.keptLocal, conflicts: mediaStorageStatus.conflicts, totalFiles: mediaStorageStatus.totalFiles,
          completedFiles: mediaStorageStatus.completedFiles, totalBytes: mediaStorageStatus.totalBytes,
          completedBytes: mediaStorageStatus.completedBytes });
        recordMediaStorageAction({ actor: requestedBy, action: 'media.storage_migration_paused', entityType: 'storage', entityId: transitionId,
          outcome: 'paused-drive-removed', reasonCode: 'external-volume-removed-during-move', sourceComponent: 'media-storage',
          evidence: 'The external drive disappeared during migration; source files were retained and the move remains resumable.',
          details: { destination, activeDirectory: mediaDirectory, targetDirectory: destinationDirectory,
            externalDirectory: target.mediaDirectory, completedFiles: mediaStorageStatus.completedFiles,
            totalFiles: mediaStorageStatus.totalFiles, moved: mediaStorageStatus.moved,
            deduplicated: mediaStorageStatus.deduplicated, keptLocal: mediaStorageStatus.keptLocal,
            conflicts: mediaStorageStatus.conflicts } });
        console.warn('[media-storage] External drive disconnected during migration; move paused and will resume when it reconnects.');
      } else {
        externalMediaTargetUnavailable = false;
        mediaStorageRetryAt = Date.now() + 30_000;
        const message = `The library move did not finish. YourTube kept the current location active and retained any source files that did not transfer. ${error.message || error}`;
        updateMediaStorageStatus({ state: 'error', phase: 'error', message, activeDirectory: mediaDirectory,
          targetDirectory: destinationDirectory, externalDirectory: target.mediaDirectory, destination,
          requestedBy, waitingFor: [], currentFile: '', currentFileBytes: 0 });
        persistMediaStorageEvent({ id: transitionId, status: 'error', occurredAt: startedAt, completedAt: new Date().toISOString(),
          message, activeDirectory: mediaDirectory, targetDirectory: destinationDirectory,
          externalDirectory: target.mediaDirectory, destination,
          moved: mediaStorageStatus.moved, deduplicated: mediaStorageStatus.deduplicated,
          keptLocal: mediaStorageStatus.keptLocal, conflicts: mediaStorageStatus.conflicts, totalFiles: mediaStorageStatus.totalFiles,
          completedFiles: mediaStorageStatus.completedFiles, totalBytes: mediaStorageStatus.totalBytes,
          completedBytes: mediaStorageStatus.completedBytes });
        recordMediaStorageAction({ actor: requestedBy, action: 'media.storage_migration_failed', entityType: 'storage', entityId: transitionId,
          outcome: 'failed-source-retained', reasonCode: 'migration-error', sourceComponent: 'media-storage',
          evidence: 'The move failed; the active location remains in use and unfinished source files were retained.',
          details: { destination, activeDirectory: mediaDirectory, targetDirectory: destinationDirectory,
            externalDirectory: target.mediaDirectory, error: error.message || String(error),
            moved: mediaStorageStatus.moved, deduplicated: mediaStorageStatus.deduplicated,
            keptLocal: mediaStorageStatus.keptLocal, conflicts: mediaStorageStatus.conflicts, completedFiles: mediaStorageStatus.completedFiles,
            totalFiles: mediaStorageStatus.totalFiles } });
        console.error('[media-storage] Could not finish moving the library; current storage remains active and unfinished source files were retained:', error.message || error);
      }
    } finally {
      mediaStorageMigrationPromise = null;
      mediaStorageMigrationTarget = null;
      mediaStorageMigrationAbortController = null;
      mediaStorageTransitionPending = false;
    }
  })();
  await mediaStorageMigrationPromise;
}

async function refreshExternalStorageAvailability() {
  if (!externalMediaTargetUnavailable || mediaStorageMigrationPromise || serverShuttingDown
    || mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) return false;
  const target = await discoverExternalStorageTarget().catch(() => null);
  if (!target || !externalMediaTargetUnavailable) return false;
  if (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) return false;
  // Make the reconnected volume visible to reads immediately while preserving
  // whichever root is currently active. Reconciliation can then resume a
  // requested move without making the status endpoint wait for the full copy.
  configureMediaStorage(target, mediaDirectoryIsExternal ? 'external' : 'local');
  externalMediaTargetUnavailable = false;
  reconcileRemovableMediaStorage().catch(error => console.error('[media-storage] Reconnected-drive reconciliation failed:', error.message || error));
  return true;
}

function getStoredMediaPath(id, knownKind = '') {
  const kind = knownKind || database.prepare('SELECT kind FROM videos WHERE video_id = ?').get(id)?.kind;
  const torrentSource = kind !== 'short' && database.prepare('SELECT 1 FROM torrent_media_sources WHERE video_id = ?').get(id);
  const orderedRoots = mediaStorageConflicts.has(id)
    ? [...mediaStorageRoots].sort((a, b) => Number(b.directory === mediaDirectory) - Number(a.directory === mediaDirectory))
    : mediaStorageRoots;
  // A stale path under /Volumes can still exist on the laptop after eject.
  // Never treat files on that underlying mount-point directory as library media.
  const mountedRoots = orderedRoots.filter(root => mediaStorageRootIsMountedSync(root.directory));
  const directories = mountedRoots.flatMap(root => kind === 'short'
    ? [root.shorts, root.directory]
    : torrentSource ? [root.torrents, root.directory, root.shorts] : [root.directory, root.torrents, root.shorts]);
  const candidates = [];
  for (const directory of directories) {
    for (const extension of Object.keys(mediaContentTypes)) {
      const candidate = path.join(directory, `${id}.${extension}`);
      try {
        const info = statSync(candidate);
        if (info.isFile()) candidates.push(candidate);
      } catch {}
    }
  }
  if (!candidates.length) return '';

  // When a move finds two different files with the same media ID, preserve
  // both copies but serve the exact file identity previously integrity-checked.
  // The active storage root alone is not sufficient to choose between them.
  const integrity = database.prepare(`SELECT integrity_status AS status, integrity_file_size AS fileSize,
    integrity_file_mtime_ms AS fileMtimeMs, integrity_file_identity AS fileIdentity
    FROM downloads WHERE video_id = ?`).get(id);
  if (integrity?.fileIdentity && ['verified', 'container-checked', 'torrent-verified'].includes(integrity.status)) {
    for (const candidate of candidates) {
      try {
        const info = statSync(candidate);
        if (info.isFile() && mediaIntegrityFileIdentity(info) === integrity.fileIdentity) return candidate;
      } catch {}
    }
    const expectedSize = Number(integrity.fileSize);
    const expectedMtime = Number(integrity.fileMtimeMs);
    if (expectedSize > 0 && expectedMtime > 0) {
      for (const candidate of candidates) {
        try {
          const info = statSync(candidate);
          if (info.isFile() && info.size === expectedSize && Math.abs(info.mtimeMs - expectedMtime) < 1) return candidate;
        } catch {}
      }
    }
  }
  return candidates[0];
}

function getVideoMediaDirectory(id) {
  if (database.prepare("SELECT 1 FROM videos WHERE video_id = ? AND kind = 'short'").get(id)) return shortsMediaDirectory;
  if (database.prepare('SELECT 1 FROM torrent_media_sources WHERE video_id = ?').get(id)) return torrentMediaDirectory;
  return mediaDirectory;
}

function localVideoMediaDirectory(id) {
  if (database.prepare("SELECT 1 FROM videos WHERE video_id = ? AND kind = 'short'").get(id)) return path.join(localMediaDirectory, 'shorts');
  if (database.prepare('SELECT 1 FROM torrent_media_sources WHERE video_id = ?').get(id)) return path.join(localMediaDirectory, 'torrents');
  return localMediaDirectory;
}

function pathIsWithin(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function keptLocalMediaState(id) {
  return database.prepare(`SELECT status, local_path AS localPath, source_path AS sourcePath,
    checksum, size_bytes AS sizeBytes, copied_bytes AS copiedBytes, managed_local_copy AS managedLocalCopy,
    message, updated_at AS updatedAt, completed_at AS completedAt
    FROM kept_local_media WHERE video_id = ?`).get(id) || {
    status: 'not-kept', localPath: '', sourcePath: '', checksum: '', sizeBytes: 0,
    copiedBytes: 0, managedLocalCopy: 0, message: '', updatedAt: '', completedAt: ''
  };
}

function updateKeptLocalMedia(id, fields = {}) {
  const now = new Date().toISOString();
  const current = database.prepare('SELECT created_at AS createdAt FROM kept_local_media WHERE video_id = ?').get(id);
  const values = {
    status: fields.status || 'queued', localPath: fields.localPath || '', sourcePath: fields.sourcePath || '',
    checksum: fields.checksum || '', sizeBytes: Math.max(0, Number(fields.sizeBytes) || 0),
    copiedBytes: Math.max(0, Number(fields.copiedBytes) || 0), managedLocalCopy: fields.managedLocalCopy ? 1 : 0,
    attempts: Math.max(0, Number(fields.attempts) || 0), message: String(fields.message || '').slice(0, 1000),
    nextAttemptAt: fields.nextAttemptAt || '', completedAt: fields.completedAt || '', createdAt: current?.createdAt || now
  };
  database.prepare(`INSERT INTO kept_local_media
    (video_id, status, local_path, source_path, checksum, size_bytes, copied_bytes, managed_local_copy,
      attempts, message, next_attempt_at, created_at, updated_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET status = excluded.status, local_path = excluded.local_path,
      source_path = excluded.source_path, checksum = excluded.checksum, size_bytes = excluded.size_bytes,
      copied_bytes = excluded.copied_bytes, managed_local_copy = excluded.managed_local_copy,
      attempts = excluded.attempts, message = excluded.message, next_attempt_at = excluded.next_attempt_at,
      updated_at = excluded.updated_at, completed_at = excluded.completed_at`)
    .run(id, values.status, values.localPath, values.sourcePath, values.checksum, values.sizeBytes,
      values.copiedBytes, values.managedLocalCopy, values.attempts, values.message,
      values.nextAttemptAt, values.createdAt, now, values.completedAt);
  return keptLocalMediaState(id);
}

async function requeueKeptLocalCopiesAfterStorageChange() {
  const now = new Date().toISOString();
  database.prepare(`INSERT OR IGNORE INTO kept_local_media (video_id, status, message, created_at, updated_at)
    SELECT video_id, 'queued', 'Checking the local Keep copy after a library move.', ?, ?
    FROM video_preferences WHERE kept = 1`).run(now, now);
  const rows = database.prepare(`SELECT k.video_id AS id, k.status, k.local_path AS localPath,
      k.size_bytes AS sizeBytes, k.next_attempt_at AS nextAttemptAt
    FROM kept_local_media k JOIN video_preferences p ON p.video_id = k.video_id AND p.kept = 1`).all();
  const update = database.prepare(`UPDATE kept_local_media SET status = 'queued', copied_bytes = 0,
    message = 'Checking the local Keep copy after a library move.', next_attempt_at = '', updated_at = ?
    WHERE video_id = ? AND status <> 'conflict'`);
  let changed = 0;
  for (const row of rows) {
    if (row.status === 'conflict') continue;
    if (row.status === 'ready' && row.localPath && pathIsWithin(localMediaDirectory, row.localPath)) {
      const info = await lstat(row.localPath).catch(() => null);
      if (info?.isFile() && !info.isSymbolicLink() && info.size === Number(row.sizeBytes)) continue;
    }
    if (row.status === 'queued' && !row.nextAttemptAt) continue;
    changed += update.run(now, row.id).changes;
  }
  if (changed) {
    recordMediaStorageAction({ actor: 'system', action: 'media.keep_local_reconcile_scheduled', entityType: 'storage',
      entityId: randomUUID(), outcome: 'queued', reasonCode: 'library-location-changed',
      sourceComponent: 'kept-local-media', ruleId: 'verified-local-pin-v1',
      evidence: 'Kept media was queued for reconciliation so every Keep remains available on this computer after the library location changes.',
      details: { itemCount: changed, activeMediaDirectory: mediaDirectory } });
  }
  setTimeout(() => { void processKeptLocalMediaQueue(); }, 250).unref?.();
}

let keptLocalMediaWorkerRunning = false;
const keptLocalMediaAbortControllers = new Map();
async function enqueueKeptLocalCopy(id, { actor = 'user', reason = 'keep-enabled' } = {}) {
  if (!database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id)) return keptLocalMediaState(id);
  const now = new Date().toISOString();
  const previous = keptLocalMediaState(id);
  const state = updateKeptLocalMedia(id, {
    ...previous,
    status: previous.status === 'ready' || previous.status === 'conflict' ? previous.status : 'queued',
    message: previous.status === 'ready' ? 'A local copy is available on this computer.' : 'Waiting for the local-copy worker.',
    nextAttemptAt: '', completedAt: previous.status === 'ready' ? previous.completedAt : ''
  });
  recordMediaStorageAction({ actor, action: 'media.keep_local_requested', entityType: 'video', entityId: id,
    outcome: state.status, reasonCode: reason, sourceComponent: 'kept-local-media', ruleId: 'verified-local-pin-v1',
    evidence: 'Keep is enabled; YourTube will preserve a playable local copy on this computer.',
    details: { status: state.status, existingLocalCopy: state.status === 'ready' } });
  void processKeptLocalMediaQueue();
  return state;
}

async function releaseKeptLocalCopy(id, { actor = 'user' } = {}) {
  const state = keptLocalMediaState(id);
  keptLocalMediaAbortControllers.get(id)?.abort(Object.assign(new Error('Keep was removed while the local copy was being prepared.'), {
    code: 'KEEP_CANCELLED'
  }));
  let outcome = 'released';
  let reasonCode = 'keep-disabled';
  if (Number(state.managedLocalCopy) === 1 && state.localPath && pathIsWithin(localMediaDirectory, state.localPath)) {
    const info = await lstat(state.localPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (info?.isFile() && !info.isSymbolicLink() && state.checksum && await hashFileSha256(state.localPath) === state.checksum) {
      await unlink(state.localPath);
      outcome = 'managed-local-copy-removed';
      reasonCode = 'keep-disabled-verified-copy-removed';
    } else if (info) {
      outcome = 'modified-local-copy-retained';
      reasonCode = 'local-copy-changed-after-keep';
    } else {
      outcome = 'managed-local-copy-already-missing';
      reasonCode = 'local-copy-missing';
    }
  }
  updateKeptLocalMedia(id, { ...state, status: 'released', managedLocalCopy: 0, copiedBytes: 0,
    message: outcome === 'modified-local-copy-retained'
      ? 'Keep was removed. The local file was changed after YourTube copied it, so it was left in place.'
      : 'Keep was removed.', nextAttemptAt: '', completedAt: '' });
  recordMediaStorageAction({ actor, action: 'media.keep_local_released', entityType: 'video', entityId: id,
    outcome, reasonCode, sourceComponent: 'kept-local-media', ruleId: 'managed-copy-safe-release-v1',
    evidence: outcome === 'managed-local-copy-removed'
      ? 'YourTube removed only the local copy it created after confirming its checksum still matched.'
      : 'YourTube released the Keep pin and preserved any file it could not safely identify as its own copy.',
    details: { localPath: state.localPath, checksum: state.checksum } });
  return keptLocalMediaState(id);
}

async function processKeptLocalMediaQueue() {
  if (keptLocalMediaWorkerRunning || serverShuttingDown || mediaStorageMigrationPromise
    || mediaStorageTransitionPending || mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) return;
  keptLocalMediaWorkerRunning = true;
  try {
    while (!serverShuttingDown) {
      const now = new Date().toISOString();
      const item = database.prepare(`SELECT k.video_id AS id, k.attempts AS attempts
        FROM kept_local_media k JOIN video_preferences p ON p.video_id = k.video_id AND p.kept = 1
        WHERE k.status IN ('queued', 'waiting-drive', 'waiting-media', 'retry')
          AND (k.next_attempt_at = '' OR k.next_attempt_at <= ?)
        ORDER BY CASE WHEN k.status = 'queued' THEN 0 ELSE 1 END, k.updated_at, k.video_id LIMIT 1`).get(now);
      if (!item) break;
      const id = item.id;
      const localDirectory = localVideoMediaDirectory(id);
      const localEntries = [...new Set([localDirectory, localMediaDirectory, path.join(localMediaDirectory, 'shorts'), path.join(localMediaDirectory, 'torrents')])];
      const localCandidates = [];
      for (const directory of localEntries) {
        for (const extension of Object.keys(mediaContentTypes)) {
          const candidate = path.join(directory, `${id}.${extension}`);
          const info = await lstat(candidate).catch(() => null);
          if (info?.isFile() && !info.isSymbolicLink()) localCandidates.push({ path: candidate, info });
        }
      }
      const sourcePath = getStoredMediaPath(id);
      if (localCandidates.length) {
        const sourceIsLocal = sourcePath && pathIsWithin(localMediaDirectory, sourcePath);
        if (sourceIsLocal || !sourcePath) {
          const local = localCandidates[0];
          const checksum = database.prepare('SELECT integrity_checksum FROM downloads WHERE video_id = ?').get(id)?.integrity_checksum || '';
          const completedAt = new Date().toISOString();
          updateKeptLocalMedia(id, { status: 'ready', localPath: local.path, sourcePath: sourcePath || local.path,
            checksum, sizeBytes: local.info.size, copiedBytes: local.info.size, managedLocalCopy: 0,
            attempts: item.attempts, message: 'A local copy is available on this computer.', completedAt });
          recordMediaStorageAction({ action: 'media.keep_local_ready', entityType: 'video', entityId: id,
            outcome: 'already-local', reasonCode: sourceIsLocal ? 'media-already-on-this-computer' : 'local-copy-found',
            sourceComponent: 'kept-local-media', ruleId: 'verified-local-pin-v1',
            evidence: 'Keep is satisfied by media already present in the local library.',
            details: { localPath: local.path, sizeBytes: local.info.size, checksum } });
          continue;
        }
        const [localChecksum, sourceChecksum] = await Promise.all([
          hashFileSha256(localCandidates[0].path), hashFileSha256(sourcePath)
        ]);
        if (!database.prepare('SELECT 1 FROM video_preferences WHERE video_id = ? AND kept = 1').get(id)) continue;
        if (localChecksum === sourceChecksum) {
          const local = localCandidates[0];
          const completedAt = new Date().toISOString();
          updateKeptLocalMedia(id, { status: 'ready', localPath: local.path, sourcePath,
            checksum: localChecksum, sizeBytes: local.info.size, copiedBytes: local.info.size,
            managedLocalCopy: Number(keptLocalMediaState(id).managedLocalCopy) === 1,
            attempts: item.attempts, message: 'A matching local copy is available on this computer.', completedAt });
          recordMediaStorageAction({ action: 'media.keep_local_ready', entityType: 'video', entityId: id,
            outcome: 'identical-local-copy-found', reasonCode: 'sha256-match', sourceComponent: 'kept-local-media',
            ruleId: 'verified-local-pin-v1', evidence: 'The local copy matches the available source by SHA-256.',
            details: { localPath: local.path, sourcePath, sizeBytes: local.info.size, checksum: localChecksum } });
          continue;
        }
        const current = keptLocalMediaState(id);
        updateKeptLocalMedia(id, { ...current, status: 'conflict', localPath: localCandidates[0].path, sourcePath,
          checksum: localChecksum, sizeBytes: localCandidates[0].info.size, copiedBytes: 0, managedLocalCopy: 0,
          attempts: item.attempts, message: 'A different file with this media ID is already on this computer. YourTube preserved both copies.' });
        recordMediaStorageAction({ action: 'media.keep_local_conflict', entityType: 'video', entityId: id,
          outcome: 'preserved-both', reasonCode: 'local-source-checksum-mismatch', sourceComponent: 'kept-local-media',
          ruleId: 'verified-local-pin-v1', evidence: 'YourTube did not overwrite a differing local file.',
          details: { localPath: localCandidates[0].path, sourcePath, localChecksum, sourceChecksum } });
        continue;
      }
      if (!sourcePath) {
        const hasExternalLocation = externalMediaTargetUnavailable || Boolean(configuredExternalMediaDirectory)
          || Number(database.prepare("SELECT status = 'ready' AS ready FROM downloads WHERE video_id = ?").get(id)?.ready) === 1;
        const waitingStatus = hasExternalLocation ? 'waiting-drive' : 'waiting-media';
        const message = waitingStatus === 'waiting-drive'
          ? 'Waiting for the external drive to reconnect before making a local copy.'
          : 'Waiting for this media to become available before making a local copy.';
        updateKeptLocalMedia(id, { ...keptLocalMediaState(id), status: waitingStatus, message,
          nextAttemptAt: new Date(Date.now() + 30_000).toISOString(), attempts: item.attempts });
        continue;
      }

      if (!database.prepare('SELECT 1 FROM video_preferences WHERE video_id = ? AND kept = 1').get(id)) continue;

      const destination = path.join(localDirectory, path.basename(sourcePath));
      const sourceLinkInfo = await lstat(sourcePath).catch(() => null);
      if (!sourceLinkInfo?.isFile() || sourceLinkInfo.isSymbolicLink()) {
        updateKeptLocalMedia(id, { ...keptLocalMediaState(id), status: 'failed', sourcePath,
          message: 'YourTube could not safely copy this media path because it is not a regular file.' });
        continue;
      }
      const sourceBefore = await stat(sourcePath);
      const current = keptLocalMediaState(id);
      const attempt = Number(item.attempts) + 1;
      updateKeptLocalMedia(id, { ...current, status: 'copying', localPath: destination, sourcePath,
        sizeBytes: sourceBefore.size, copiedBytes: 0, managedLocalCopy: 0, attempts: attempt,
        message: 'Copying and verifying a local playback copy.', nextAttemptAt: '' });
      recordMediaStorageAction({ action: 'media.keep_local_copy_started', entityType: 'video', entityId: id,
        outcome: 'copying', reasonCode: 'local-replica-required', sourceComponent: 'kept-local-media',
        ruleId: 'verified-local-pin-v1', evidence: 'YourTube is copying media to the local library without moving or modifying the source.',
        details: { sourcePath, destination, sizeBytes: sourceBefore.size, attempt } });
      const temporaryPath = `${destination}.${randomUUID()}.keeping`;
      const copyAbortController = new AbortController();
      keptLocalMediaAbortControllers.set(id, copyAbortController);
      let sourceChecksum = '';
      let lastProgressUpdate = 0;
      try {
        await mkdir(localDirectory, { recursive: true });
        const sourceHash = createHash('sha256');
        let copiedProgress = 0;
        const stream = createReadStream(sourcePath);
        stream.on('data', chunk => {
          sourceHash.update(chunk);
          copiedProgress += chunk.length;
          const currentTime = Date.now();
          if (currentTime - lastProgressUpdate > 500) {
            lastProgressUpdate = currentTime;
            database.prepare(`UPDATE kept_local_media SET copied_bytes = ?, updated_at = ? WHERE video_id = ? AND status = 'copying'`)
              .run(copiedProgress, new Date().toISOString(), id);
          }
        });
        await pipeline(stream, createWriteStream(temporaryPath, { flags: 'wx' }), { signal: copyAbortController.signal });
        if (serverShuttingDown || !database.prepare('SELECT 1 FROM video_preferences WHERE video_id = ? AND kept = 1').get(id)) {
          throw Object.assign(new Error('Keep was removed before the local copy completed.'), { code: 'KEEP_CANCELLED' });
        }
        sourceChecksum = sourceHash.digest('hex');
        const [sourceAfter, temporaryInfo, temporaryChecksum] = await Promise.all([
          stat(sourcePath), stat(temporaryPath), hashFileSha256(temporaryPath, { signal: copyAbortController.signal })
        ]);
        if (sourceAfter.size !== sourceBefore.size || sourceAfter.mtimeMs !== sourceBefore.mtimeMs
          || temporaryInfo.size !== sourceBefore.size || temporaryChecksum !== sourceChecksum) {
          throw new Error('The source changed during copying or the local copy failed checksum verification.');
        }
        if (serverShuttingDown || !database.prepare('SELECT 1 FROM video_preferences WHERE video_id = ? AND kept = 1').get(id)) {
          throw Object.assign(new Error('Keep was removed before the local copy completed.'), { code: 'KEEP_CANCELLED' });
        }
        const destinationInfo = await lstat(destination).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
        if (destinationInfo) {
          const existingChecksum = destinationInfo.isFile() && !destinationInfo.isSymbolicLink() ? await hashFileSha256(destination) : '';
          if (existingChecksum !== sourceChecksum) {
            throw Object.assign(new Error('A different file appeared at the local destination; YourTube left it untouched.'), { code: 'KEEP_CONFLICT' });
          }
          await unlink(temporaryPath);
          updateKeptLocalMedia(id, { status: 'ready', localPath: destination, sourcePath, checksum: sourceChecksum,
            sizeBytes: sourceBefore.size, copiedBytes: sourceBefore.size, managedLocalCopy: 0, attempts: attempt,
            message: 'A matching local copy is available on this computer.', completedAt: new Date().toISOString() });
          continue;
        }
        await link(temporaryPath, destination);
        await unlink(temporaryPath);
        const installedInfo = await stat(destination);
        const completedAt = new Date().toISOString();
        updateKeptLocalMedia(id, { status: 'ready', localPath: destination, sourcePath, checksum: sourceChecksum,
          sizeBytes: installedInfo.size, copiedBytes: installedInfo.size, managedLocalCopy: 1, attempts: attempt,
          message: 'A verified local copy is ready on this computer.', completedAt });
        const downloadIntegrity = database.prepare(`SELECT integrity_status AS status FROM downloads WHERE video_id = ?`).get(id);
        if (['verified', 'container-checked', 'torrent-verified'].includes(downloadIntegrity?.status)) {
          database.prepare(`UPDATE downloads SET integrity_checksum = ?, integrity_file_size = ?, integrity_file_mtime_ms = ?,
            integrity_file_identity = ? WHERE video_id = ?`).run(sourceChecksum, installedInfo.size, installedInfo.mtimeMs,
            mediaIntegrityFileIdentity(installedInfo), id);
        }
        recordMediaStorageAction({ action: 'media.keep_local_copy_completed', entityType: 'video', entityId: id,
          outcome: 'verified-local-copy', reasonCode: 'sha256-match', sourceComponent: 'kept-local-media',
          ruleId: 'verified-local-pin-v1', evidence: 'The local copy was atomically installed after matching the source SHA-256; the source remains in place.',
          details: { sourcePath, localPath: destination, checksum: sourceChecksum, sizeBytes: installedInfo.size } });
      } catch (error) {
        await unlink(temporaryPath).catch(() => {});
        const keepStillEnabled = Boolean(database.prepare('SELECT 1 FROM video_preferences WHERE video_id = ? AND kept = 1').get(id));
        if (error.code === 'KEEP_CANCELLED' || !keepStillEnabled) {
          updateKeptLocalMedia(id, { ...keptLocalMediaState(id), status: keepStillEnabled && !serverShuttingDown ? 'queued' : 'released', copiedBytes: 0,
            message: keepStillEnabled && !serverShuttingDown
              ? 'Keep was re-enabled; the local copy will resume.'
              : 'Keep was removed before copying finished.', nextAttemptAt: '' });
          continue;
        }
        const conflict = error.code === 'KEEP_CONFLICT';
        const retry = !serverShuttingDown && !conflict && attempt < 5;
        updateKeptLocalMedia(id, { ...keptLocalMediaState(id), status: conflict ? 'conflict' : retry ? 'retry' : 'failed',
          copiedBytes: 0, managedLocalCopy: 0, message: error.message || 'The local copy could not be completed.',
          nextAttemptAt: retry ? new Date(Date.now() + 30_000).toISOString() : '' });
        recordMediaStorageAction({ action: conflict ? 'media.keep_local_conflict' : 'media.keep_local_copy_failed', entityType: 'video', entityId: id,
          outcome: conflict ? 'preserved-both' : retry ? 'retry-scheduled' : serverShuttingDown ? 'paused-for-restart' : 'failed',
          reasonCode: conflict ? 'destination-changed-during-copy' : error.code || 'copy-failed',
          sourceComponent: 'kept-local-media', ruleId: 'verified-local-pin-v1',
          evidence: 'The source was retained; an unverified partial copy was removed.',
          details: { sourcePath, destination, attempt, error: error.message || String(error) } });
        if (serverShuttingDown) {
          updateKeptLocalMedia(id, { ...keptLocalMediaState(id), status: 'queued', copiedBytes: 0,
            message: 'Copy paused for server restart; it will resume when YourTube starts again.', nextAttemptAt: '' });
        }
      } finally {
        if (keptLocalMediaAbortControllers.get(id) === copyAbortController) keptLocalMediaAbortControllers.delete(id);
      }
    }
  } catch (error) {
    console.error('[kept-local-media] Queue worker failed:', error.message || error);
  } finally {
    keptLocalMediaWorkerRunning = false;
  }
}

async function ensureVideoMediaDirectory(id) {
  if (mediaDirectoryIsExternal) {
    const rootInfo = await stat(mediaDirectory);
    if (!rootInfo.isDirectory()) throw new Error('The configured media path is not a folder.');
  }
  const directory = getVideoMediaDirectory(id);
  await mkdir(directory, { recursive: true });
  return directory;
}

async function migrateLegacyShortsMedia() {
  try {
    const rootInfo = await stat(mediaDirectory);
    if (!rootInfo.isDirectory()) return;
    await mkdir(shortsMediaDirectory, { recursive: true });
  } catch { return; }
  const ids = database.prepare("SELECT video_id AS id FROM videos WHERE kind = 'short'").all();
  for (const { id } of ids) {
    for (const extension of Object.keys(mediaContentTypes)) {
      const source = path.join(mediaDirectory, `${id}.${extension}`);
      const target = path.join(shortsMediaDirectory, `${id}.${extension}`);
      if (!existsSync(source) || existsSync(target)) continue;
      try { await rename(source, target); }
      catch (error) { console.warn(`[media-folder] Could not move legacy Short ${id} into shorts/:`, error.message || error); }
    }
  }
}

async function listLocalMediaFiles() {
  const ids = new Map();
  for (const root of mediaStorageRoots.filter(item => mediaStorageRootIsMountedSync(item.directory))) {
    for (const source of [
      { directory: root.directory, kind: 'video' },
      { directory: root.shorts, kind: 'short' },
      { directory: root.torrents, kind: 'video' }
    ]) {
      const entries = await readdir(source.directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !/^[A-Za-z0-9_-]{11}\.(?:webm|mp4)$/i.test(entry.name)) continue;
        const id = path.basename(entry.name, path.extname(entry.name));
        if (!ids.has(id)) ids.set(id, source.kind);
      }
    }
  }
  return [...ids].flatMap(([id, discoveredKind]) => {
    const kind = database.prepare('SELECT kind FROM videos WHERE video_id = ?').get(id)?.kind || discoveredKind;
    const filePath = getStoredMediaPath(id, kind);
    return filePath ? [{ id, kind: kind === 'short' ? 'short' : 'video', filePath }] : [];
  });
}

async function mediaStorageLocationCounts() {
  const locations = new Map([
    ['local', { key: 'local', label: 'This computer', path: localMediaDirectory, files: 0, bytes: 0 }]
  ]);
  const externalRoot = externalStorageTarget?.mediaDirectory || configuredExternalMediaDirectory
    || lastKnownExternalStorageDistribution?.path
    || mediaStorageRoots.find(root => root.directory !== localMediaDirectory && configuredVolumeRoot(root.directory))?.directory || '';
  let scannedExternal = false;
  if (externalRoot) locations.set('external', {
    key: 'external', label: 'External drive', path: externalRoot, files: 0, bytes: 0
  });

  const seenDirectories = new Set();
  for (const root of mediaStorageRoots) {
    if (!await mediaStorageRootIsMounted(root.directory)) continue;
    const isLocal = path.resolve(root.directory) === path.resolve(localMediaDirectory);
    const isExternal = !isLocal && (path.resolve(root.directory) === path.resolve(externalRoot)
      || Boolean(volumeRoot));
    if (isExternal) scannedExternal = true;
    const key = isLocal ? 'local' : isExternal ? 'external' : 'other';
    if (!locations.has(key)) locations.set(key, {
      key, label: key === 'external' ? 'External drive' : 'Additional folder',
      path: root.directory, files: 0, bytes: 0
    });
    const bucket = locations.get(key);
    for (const directory of [root.directory, root.shorts, root.torrents]) {
      const resolvedDirectory = path.resolve(directory);
      if (seenDirectories.has(resolvedDirectory)) continue;
      seenDirectories.add(resolvedDirectory);
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !/^[A-Za-z0-9_-]{11}\.(?:webm|mp4)$/i.test(entry.name)) continue;
        const info = await stat(path.join(directory, entry.name)).catch(() => null);
        if (!info?.isFile()) continue;
        bucket.files += 1;
        bucket.bytes += info.size;
      }
    }
  }

  const actualExternalBucket = locations.get('external');
  if (scannedExternal && actualExternalBucket) {
    const nextSnapshot = {
      files: actualExternalBucket.files, bytes: actualExternalBucket.bytes,
      path: externalStorageTarget?.mediaDirectory || externalRoot,
      volumeRoot: externalStorageTarget?.volumeRoot || configuredVolumeRoot(externalRoot),
      recordedAt: new Date().toISOString()
    };
    if (!lastKnownExternalStorageDistribution
      || lastKnownExternalStorageDistribution.files !== nextSnapshot.files
      || lastKnownExternalStorageDistribution.bytes !== nextSnapshot.bytes
      || lastKnownExternalStorageDistribution.path !== nextSnapshot.path
      || lastKnownExternalStorageDistribution.volumeRoot !== nextSnapshot.volumeRoot) {
      persistExternalStorageDistributionSnapshot(nextSnapshot);
    }
  } else if (actualExternalBucket && lastKnownExternalStorageDistribution) {
    actualExternalBucket.files = Math.max(0, Number(lastKnownExternalStorageDistribution.files) || 0);
    actualExternalBucket.bytes = Math.max(0, Number(lastKnownExternalStorageDistribution.bytes) || 0);
  }

  return [...locations.values()];
}

function getStoredMediaExtension(id) {
  const storedPath = getStoredMediaPath(id);
  return storedPath ? path.extname(storedPath).slice(1).toLowerCase() : '';
}

async function markCompletedDownloadPlayableDuringIntegrity(id, downloadJob) {
  const filePath = getStoredMediaPath(id);
  if (!filePath) throw new Error('No complete local media file was created.');
  const fileInfo = await stat(filePath);
  if (fileInfo.size <= 0) throw new Error('The completed local media file is empty.');
  downloadJob.downloadCompleteForPlayback = true;
  downloadJob.stage = 'Download complete · checking integrity';
  saveDownload(id, 'downloading', '', 100, downloadJob.stage);
}

const integrityVerificationJobs = new Map();
const integrityVerificationQueue = [];
const integrityVerificationConcurrency = 2;
let integrityVerificationActive = 0;
const integrityCheckProcesses = new Set();
const mediaIntegrityFailureJobs = new Map();
const recentMediaIntegrityFailures = new Map();

function formatIntegrityBytes(value) {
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

function integrityPauseError() {
  return Object.assign(new Error('The local integrity check was paused.'), { code: 'INTEGRITY_PAUSED' });
}

function throwIfIntegrityPaused(downloadJob) {
  if (serverShuttingDown || downloadJob?.pauseRequested) throw integrityPauseError();
}

function trackIntegrityProcess(child, downloadJob = null) {
  integrityCheckProcesses.add(child);
  if (downloadJob) {
    downloadJob.integrityProcesses ||= new Set();
    downloadJob.integrityProcesses.add(child);
  }
}

function untrackIntegrityProcess(child, downloadJob = null) {
  integrityCheckProcesses.delete(child);
  downloadJob?.integrityProcesses?.delete(child);
}

function pauseIntegrityJob(downloadJob) {
  if (!downloadJob || downloadJob.pauseRequested) return false;
  downloadJob.pauseRequested = true;
  downloadJob.stage = 'Pausing integrity check…';
  for (const stream of downloadJob.integrityStreams || []) {
    stream.destroy(integrityPauseError());
  }
  for (const child of downloadJob.integrityProcesses || []) {
    try { child.kill('SIGINT'); } catch {}
  }
  return true;
}

async function checksumMediaFile(filePath, onProgress = null, totalBytes = 0, downloadJob = null) {
  throwIfIntegrityPaused(downloadJob);
  const hash = createHash('sha256');
  const stream = createReadStream(filePath);
  let bytesRead = 0;
  return new Promise((resolve, reject) => {
    if (downloadJob) {
      downloadJob.integrityStreams ||= new Set();
      downloadJob.integrityStreams.add(stream);
    }
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      downloadJob?.integrityStreams?.delete(stream);
      if (error) reject(error);
      else resolve(result);
    };
    stream.on('data', chunk => {
      if (serverShuttingDown || downloadJob?.pauseRequested) {
        stream.destroy(integrityPauseError());
        return;
      }
      hash.update(chunk);
      bytesRead += chunk.length;
      onProgress?.(bytesRead, totalBytes);
    });
    stream.once('error', error => finish(error));
    stream.once('end', () => finish(null, hash.digest('hex')));
  });
}

function transcriptionAudioPath(id) {
  return path.join(transcriptionAudioDirectory, `${id}.flac`);
}

function saveTranscriptionAsset(id, {
  status,
  audioPath = '',
  audioFormat = '',
  sampleRate = 0,
  channels = 0,
  audioSize = 0,
  audioChecksum = '',
  sourceChecksum = '',
  error = ''
}) {
  const now = new Date().toISOString();
  const relativePath = audioPath ? path.relative(dataDirectory, audioPath) : '';
  database.prepare(`INSERT INTO transcription_assets (
      video_id, status, audio_relative_path, audio_format, audio_sample_rate, audio_channels,
      audio_size, audio_checksum, source_checksum, error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET
      status = excluded.status, audio_relative_path = excluded.audio_relative_path,
      audio_format = excluded.audio_format, audio_sample_rate = excluded.audio_sample_rate,
      audio_channels = excluded.audio_channels, audio_size = excluded.audio_size,
      audio_checksum = excluded.audio_checksum,
      transcript_text = CASE WHEN transcription_assets.source_checksum <> excluded.source_checksum AND excluded.source_checksum <> '' THEN '' ELSE transcription_assets.transcript_text END,
      transcript_segments_json = CASE WHEN transcription_assets.source_checksum <> excluded.source_checksum AND excluded.source_checksum <> '' THEN '[]' ELSE transcription_assets.transcript_segments_json END,
      transcription_model = CASE WHEN transcription_assets.source_checksum <> excluded.source_checksum AND excluded.source_checksum <> '' THEN '' ELSE transcription_assets.transcription_model END,
      language = CASE WHEN transcription_assets.source_checksum <> excluded.source_checksum AND excluded.source_checksum <> '' THEN '' ELSE transcription_assets.language END,
      transcribed_at = CASE WHEN transcription_assets.source_checksum <> excluded.source_checksum AND excluded.source_checksum <> '' THEN '' ELSE transcription_assets.transcribed_at END,
      source_checksum = excluded.source_checksum, error = excluded.error, updated_at = excluded.updated_at
  `).run(id, status, relativePath, audioFormat, sampleRate, channels, audioSize, audioChecksum, sourceChecksum, error, now, now);
}

async function hasReusableTranscriptionAudio(id, sourceChecksum) {
  const row = database.prepare(`SELECT status, audio_relative_path AS audioPath, source_checksum AS sourceChecksum
    FROM transcription_assets WHERE video_id = ?`).get(id);
  if (!row || !sourceChecksum || row.sourceChecksum !== sourceChecksum || !row.audioPath) return false;
  try { await access(path.resolve(dataDirectory, row.audioPath)); return true; } catch { return false; }
}

function runFfprobeHasAudio(filePath, downloadJob = null) {
  try { throwIfIntegrityPaused(downloadJob); } catch (error) { return Promise.reject(error); }
  if (!ffprobeAvailable) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const child = spawnTracked(process.env.FFPROBE_PATH || 'ffprobe', [
      '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index', '-of', 'csv=p=0', filePath
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    trackIntegrityProcess(child, downloadJob);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      untrackIntegrityProcess(child, downloadJob);
      if (error) reject(error);
      else resolve(result);
    };
    const timeout = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(Object.assign(new Error('Audio stream discovery timed out.'), { code: 'AUDIO_PROBE_TIMEOUT' }));
    }, 30_000);
    timeout.unref();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout = `${stdout}${chunk}`.slice(-4000); });
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-2000); });
    child.once('error', error => finish(error));
    child.once('close', code => (serverShuttingDown || downloadJob?.pauseRequested)
      ? finish(integrityPauseError())
      : code === 0
        ? finish(null, Boolean(stdout.trim()))
        : finish(Object.assign(new Error(stderr.trim() || 'Audio stream discovery failed.'), { code: 'AUDIO_PROBE_FAILED' })));
  });
}

function runFfmpegAudioExtract(filePath, outputPath, timeoutMs, onProgress = null, durationSeconds = 0, downloadJob = null) {
  try { throwIfIntegrityPaused(downloadJob); } catch (error) { return Promise.reject(error); }
  return new Promise((resolve, reject) => {
    const child = spawnTracked(process.env.FFMPEG_PATH || 'ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error', '-stats_period', '0.5', '-progress', 'pipe:1', '-xerror', '-err_detect', 'explode',
      '-threads', '1', '-filter_threads', '1', '-i', filePath,
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '16000', '-c:a', 'flac', '-compression_level', '5', outputPath
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    trackIntegrityProcess(child, downloadJob);
    let stderr = '';
    let stdoutBuffer = '';
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      untrackIntegrityProcess(child, downloadJob);
      if (error) reject(error);
      else resolve(result);
    };
    const timeout = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(Object.assign(new Error('Audio preparation exceeded its time limit.'), { code: 'AUDIO_EXTRACTION_TIMEOUT' }));
    }, timeoutMs);
    timeout.unref();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      const lines = (stdoutBuffer + chunk).split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      let elapsedSeconds = null;
      for (const line of lines) {
        const [key, rawValue] = line.split('=', 2);
        const value = String(rawValue || '').trim();
        if (key === 'out_time_us' || key === 'out_time_ms') {
          const microseconds = Number(value);
          if (Number.isFinite(microseconds)) elapsedSeconds = microseconds / 1_000_000;
        } else if (key === 'progress' && value === 'end') onProgress?.(100);
      }
      if (elapsedSeconds !== null && durationSeconds > 0) onProgress?.(Math.max(0, Math.min(100, elapsedSeconds / durationSeconds * 100)));
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-4000); });
    child.once('error', error => finish(Object.assign(new Error(error.code === 'ENOENT'
      ? 'ffmpeg is unavailable to prepare local transcription audio.'
      : 'Could not start audio preparation.'), { code: 'AUDIO_EXTRACTION_FAILED', cause: error })));
    child.once('close', code => (serverShuttingDown || downloadJob?.pauseRequested)
      ? finish(integrityPauseError())
      : code === 0
        ? finish(null, { status: 'awaiting_transcription' })
        : finish(Object.assign(new Error(stderr.trim() || 'ffmpeg could not prepare audio for transcription.'), { code: 'AUDIO_EXTRACTION_FAILED' })));
  });
}

function hasSavedIntegrityChecksum(id) {
  const integrity = database.prepare(`SELECT integrity_status AS status, integrity_checksum AS checksum,
    integrity_file_size AS fileSize, integrity_file_mtime_ms AS fileMtimeMs,
    integrity_file_identity AS fileIdentity
    FROM downloads WHERE video_id = ?`).get(id);
  if (['verified', 'container-checked'].includes(integrity?.status)
    && /^[a-f0-9]{64}$/i.test(String(integrity?.checksum || ''))) {
    if (!integrity.fileIdentity) return true;
    const filePath = getStoredMediaPath(id);
    if (!filePath) return false;
    try {
      const file = statSync(filePath);
      return file.isFile() && file.size === Number(integrity.fileSize)
        && Math.abs(file.mtimeMs - Number(integrity.fileMtimeMs)) < 1
        && mediaIntegrityFileIdentity(file) === integrity.fileIdentity;
    } catch { return false; }
  }
  if (integrity?.status !== 'torrent-verified' || keepTranscriptionAudio
    || !database.prepare('SELECT 1 FROM torrent_media_sources WHERE video_id = ?').get(id)
    || !integrity.fileIdentity) return false;
  const filePath = getStoredMediaPath(id);
  if (!filePath) return false;
  try {
    const file = statSync(filePath);
    return file.isFile() && file.size === Number(integrity.fileSize)
      && Math.abs(file.mtimeMs - Number(integrity.fileMtimeMs)) < 1
      && mediaIntegrityFileIdentity(file) === integrity.fileIdentity;
  } catch { return false; }
}

function mediaIntegrityFileIdentity(file) {
  return JSON.stringify([
    Number(file?.dev) || 0,
    Number(file?.ino) || 0,
    Number(file?.size) || 0,
    Number(file?.mtimeMs || 0).toFixed(3),
    Number(file?.ctimeMs || 0).toFixed(3)
  ]);
}

function runFfmpegIntegrityDecode(filePath, timeoutMs, { durationSeconds = 0, onProgress = null, audioOutputPath = '', downloadJob = null } = {}) {
  try { throwIfIntegrityPaused(downloadJob); } catch (error) { return Promise.reject(error); }
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-nostdin', '-v', 'error', '-stats_period', '0.5', '-progress', 'pipe:1', '-xerror', '-err_detect', 'explode',
      '-threads', '1', '-filter_threads', '1', '-filter_complex_threads', '1',
      '-i', filePath, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-f', 'null', '-'
    ];
    if (audioOutputPath) args.push('-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '16000', '-c:a', 'flac', '-compression_level', '5', audioOutputPath);
    const child = spawnTracked(process.env.FFMPEG_PATH || 'ffmpeg', [
      ...args
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    trackIntegrityProcess(child, downloadJob);
    let stderr = '';
    let stdoutBuffer = '';
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      untrackIntegrityProcess(child, downloadJob);
      if (error && audioOutputPath) { try { unlinkSync(audioOutputPath); } catch {} }
      if (error) reject(error);
      else resolve(result);
    };
    const timeout = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(Object.assign(new Error('The full media decode check exceeded its time limit.'), { code: 'INTEGRITY_TIMEOUT' }));
    }, timeoutMs);
    timeout.unref();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      const lines = (stdoutBuffer + chunk).split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      let elapsedSeconds = null;
      for (const line of lines) {
        const [key, rawValue] = line.split('=', 2);
        const value = String(rawValue || '').trim();
        if (key === 'out_time_us' || key === 'out_time_ms') {
          const microseconds = Number(value);
          if (Number.isFinite(microseconds)) elapsedSeconds = microseconds / 1_000_000;
        } else if (key === 'out_time' && /^\d+:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) {
          const [hours, minutes, seconds] = value.split(':').map(Number);
          elapsedSeconds = hours * 3600 + minutes * 60 + seconds;
        } else if (key === 'progress' && value === 'end') {
          onProgress?.(100);
        }
      }
      if (elapsedSeconds !== null && durationSeconds > 0) {
        onProgress?.(Math.max(0, Math.min(100, elapsedSeconds / durationSeconds * 100)));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-6000); });
    child.once('error', error => {
      untrackIntegrityProcess(child, downloadJob);
      finish(Object.assign(new Error(error.code === 'ENOENT'
        ? 'ffmpeg is unavailable for the full audio/video integrity check.'
        : 'Could not start the full audio/video integrity check.'), { code: 'INTEGRITY_TOOL_MISSING', cause: error }));
    });
    child.once('close', code => {
      untrackIntegrityProcess(child, downloadJob);
      if (serverShuttingDown || downloadJob?.pauseRequested) { finish(integrityPauseError()); return; }
      if (code === 0) { finish(null, { status: 'verified', detail: '' }); return; }
      const detail = stderr.trim().replace(/https?:\/\/\S+/g, '[URL]').slice(-900);
      finish(Object.assign(new Error(`The local file failed its full audio/video decode check${detail ? `: ${detail}` : '.'}`), { code: 'MEDIA_INTEGRITY' }));
    });
  });
}

function runFfprobeContainerCheck(filePath, downloadJob = null) {
  try { throwIfIntegrityPaused(downloadJob); } catch (error) { return Promise.reject(error); }
  return new Promise((resolve, reject) => {
    const child = spawnTracked(process.env.FFPROBE_PATH || 'ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', filePath
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    trackIntegrityProcess(child, downloadJob);
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(Object.assign(new Error('The media container check timed out.'), { code: 'INTEGRITY_TIMEOUT' }));
    }, 30_000);
    timeout.unref();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout = `${stdout}${chunk}`.slice(-20_000); });
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-4000); });
    child.once('error', error => {
      clearTimeout(timeout);
      untrackIntegrityProcess(child, downloadJob);
      reject(Object.assign(new Error(error.code === 'ENOENT'
        ? 'Neither ffmpeg nor ffprobe is available to check this local media file.'
        : 'Could not start the media container check.'), { code: 'INTEGRITY_TOOL_MISSING', cause: error }));
    });
    child.once('close', code => {
      clearTimeout(timeout);
      untrackIntegrityProcess(child, downloadJob);
      if (serverShuttingDown || downloadJob?.pauseRequested) { reject(integrityPauseError()); return; }
      if (code !== 0) {
        reject(Object.assign(new Error(`The local file failed its media container check${stderr.trim() ? `: ${stderr.trim().slice(-700)}` : '.'}`), { code: 'MEDIA_INTEGRITY' }));
        return;
      }
      try {
        const metadata = JSON.parse(stdout);
        const streams = Array.isArray(metadata.streams) ? metadata.streams : [];
        if (!streams.some(stream => stream.codec_type === 'video')) throw new Error('No video stream was found.');
        resolve({ status: 'container-checked', detail: 'ffmpeg is unavailable; only the container and video stream could be checked.' });
      } catch (error) {
        reject(Object.assign(new Error(`The local file failed its media container check: ${error.message || 'No video stream was found.'}`), { code: 'MEDIA_INTEGRITY' }));
      }
    });
  });
}

function makeTranscriptionAudioTempPath(id) {
  return path.join(transcriptionAudioDirectory, `.${id}.${randomUUID()}.tmp.flac`);
}

async function commitTranscriptionAudio(id, tempPath, sourceChecksum, downloadJob = null) {
  const audioPath = transcriptionAudioPath(id);
  const audioStat = await stat(tempPath);
  if (audioStat.size <= 0) throw Object.assign(new Error('ffmpeg produced an empty transcription audio file.'), { code: 'AUDIO_EXTRACTION_FAILED' });
  const audioChecksum = await checksumMediaFile(tempPath, (read, total) => {
    if (downloadJob) {
      downloadJob.integrityPhase = 'Saving transcription audio checksum…';
      downloadJob.integrityProgress = total > 0 ? 85 + read / total * 15 : null;
    }
  }, audioStat.size, downloadJob);
  await rename(tempPath, audioPath);
  try {
    saveTranscriptionAsset(id, {
      status: 'awaiting_transcription', audioPath, audioFormat: 'flac', sampleRate: 16000,
      channels: 1, audioSize: audioStat.size, audioChecksum, sourceChecksum
    });
  } catch (error) {
    await unlink(audioPath).catch(() => {});
    throw error;
  }
  return { audioPath, audioSize: audioStat.size, audioChecksum };
}

async function recordTranscriptionAudioIssue(id, status, sourceChecksum, error = '') {
  try {
    const prior = database.prepare('SELECT source_checksum AS sourceChecksum FROM transcription_assets WHERE video_id = ?').get(id);
    if (prior?.sourceChecksum && prior.sourceChecksum !== sourceChecksum) {
      await unlink(transcriptionAudioPath(id)).catch(() => {});
    }
    saveTranscriptionAsset(id, { status, sourceChecksum, error: String(error || '').slice(0, 1200) });
  } catch (databaseError) {
    console.error(`[transcription-audio] Could not record ${status} for ${id}:`, databaseError.message || databaseError);
  }
}

async function ensureTranscriptionAudio(id, filePath, sourceChecksum, timeoutMs, durationSeconds, downloadJob = null) {
  if (!keepTranscriptionAudio) return;
  const existing = database.prepare(`SELECT status, source_checksum AS sourceChecksum FROM transcription_assets WHERE video_id = ?`).get(id);
  if (existing?.sourceChecksum === sourceChecksum && existing.status === 'no_audio_track') return;
  if (await hasReusableTranscriptionAudio(id, sourceChecksum)) return;
  let hasAudio = null;
  try { hasAudio = await runFfprobeHasAudio(filePath, downloadJob); }
  catch (error) { if (error.code === 'INTEGRITY_PAUSED') throw error; }
  if (hasAudio === false) {
    await recordTranscriptionAudioIssue(id, 'no_audio_track', sourceChecksum, 'This media file has no audio stream to transcribe.');
    return;
  }
  if (!ffmpegAvailable) {
    await recordTranscriptionAudioIssue(id, 'audio_extraction_failed', sourceChecksum, 'ffmpeg is unavailable to prepare the transcription audio file.');
    return;
  }
  const tempPath = makeTranscriptionAudioTempPath(id);
  try {
    if (downloadJob) {
      downloadJob.integrityPhase = 'Preparing audio for transcription…';
      downloadJob.integrityProgress = 0;
    }
    await runFfmpegAudioExtract(filePath, tempPath, timeoutMs, progress => {
      if (downloadJob) downloadJob.integrityProgress = Number.isFinite(progress) ? progress * 0.75 : null;
    }, durationSeconds, downloadJob);
    await commitTranscriptionAudio(id, tempPath, sourceChecksum, downloadJob);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    if (error.code === 'INTEGRITY_PAUSED') throw error;
    const noAudio = /matches no streams|does not contain any stream|map .* matches no streams/i.test(String(error.message || ''));
    await recordTranscriptionAudioIssue(id, noAudio ? 'no_audio_track' : 'audio_extraction_failed', sourceChecksum,
      noAudio ? 'This media file has no audio stream to transcribe.' : error.message || 'Audio extraction failed.');
  }
}

async function verifyLocalMediaIntegrityOnce(id, { downloadJob = null } = {}) {
  const filePath = getStoredMediaPath(id);
  if (!filePath) throw Object.assign(new Error('The local media file is missing.'), { code: 'MEDIA_MISSING' });
  const before = await stat(filePath);
  if (before.size <= 0) throw Object.assign(new Error('The local media file is empty.'), { code: 'MEDIA_INTEGRITY' });
  const now = new Date().toISOString();
  database.prepare(`INSERT OR IGNORE INTO downloads (video_id, status, message, progress, stage, updated_at, origin)
    VALUES (?, 'importing', 'Checking a local media file before saving it to the library.', 0, 'Checking file integrity', ?, 'media-folder')`).run(id, now);
  const previous = database.prepare(`SELECT integrity_status AS integrityStatus,
    integrity_checked_at AS checkedAt, integrity_checksum AS checksum, origin
    FROM downloads WHERE video_id = ?`).get(id);
  const priorCheckValid = ['verified', 'container-checked'].includes(previous?.integrityStatus);
  const title = database.prepare('SELECT title FROM videos WHERE video_id = ?').get(id)?.title || '';
  const source = downloadJob?.mediaFolderImport ? 'media-folder import'
    : String(downloadJob?.origin || previous?.origin || 'library recheck');
  console.info([
    `[integrity] Started ${id}${title ? ` · ${String(title).slice(0, 120)}` : ''}`,
    formatIntegrityBytes(before.size), path.basename(filePath), `source ${source}`,
    priorCheckValid ? 'saved-checksum verification' : 'full media decode + SHA-256'
  ].join(' · '));
  if (downloadJob) {
    downloadJob.integrityChecking = true;
    downloadJob.integrityProgress = null;
    downloadJob.integrityPhase = 'Preparing local integrity check…';
    downloadJob.stage = keepTranscriptionAudio
      ? 'Verifying media and preparing transcription audio…'
      : 'Verifying media integrity…';
    saveDownload(id, downloadJob.mediaFolderImport ? 'importing' : 'downloading', '', downloadJob.progress, downloadJob.stage);
  }
  let lastLoggedIntegrityPhase = '';
  const reportIntegrityProgress = (progress, phase) => {
    if (phase && phase !== lastLoggedIntegrityPhase) {
      lastLoggedIntegrityPhase = phase;
      console.info(`[integrity] ${id} · ${phase}`);
    }
    if (!downloadJob) return;
    downloadJob.integrityPhase = phase;
    downloadJob.integrityProgress = Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : null;
  };

  if (priorCheckValid) {
    throwIfIntegrityPaused(downloadJob);
    reportIntegrityProgress(0, 'Rechecking saved SHA-256 checksum…');
    const checksum = await checksumMediaFile(filePath, (read, total) => {
      reportIntegrityProgress(total > 0 ? read / total * 100 : null, 'Rechecking saved SHA-256 checksum…');
    }, before.size, downloadJob);
    throwIfIntegrityPaused(downloadJob);
    const afterChecksum = await stat(filePath);
    if (!sameMediaFileVersion(before, afterChecksum)) {
      throw Object.assign(new Error('The local media file changed while its checksum was being checked.'), { code: 'MEDIA_INTEGRITY' });
    }
    const sameSavedContent = previous.checksum
      ? previous.checksum === checksum
      : false;
    if (sameSavedContent) {
      database.prepare(`UPDATE downloads SET integrity_checksum = ?, integrity_file_size = ?, integrity_file_mtime_ms = ?, integrity_file_identity = ?
        WHERE video_id = ?`).run(checksum, afterChecksum.size, afterChecksum.mtimeMs, mediaIntegrityFileIdentity(afterChecksum), id);
      await ensureTranscriptionAudio(id, filePath, checksum,
        Math.min(2 * 60 * 60_000, Math.max(10 * 60_000, before.size / (1024 * 1024) * 1000)),
        durationLabelSeconds(database.prepare('SELECT duration FROM videos WHERE video_id = ?').get(id)?.duration), downloadJob);
      const afterAssets = await stat(filePath).catch(() => null);
      if (!sameMediaFileVersion(before, afterAssets)) {
        throw Object.assign(new Error('The local media file changed while its saved checksum was being confirmed.'), { code: 'MEDIA_CHANGED' });
      }
      return {
        status: previous.integrityStatus,
        detail: 'SHA-256 matches the previously integrity-checked media file.',
        checkedAt: previous.checkedAt || '', filePath, checksum, cached: true
      };
    }
  }

  const timeoutMs = Math.min(2 * 60 * 60_000, Math.max(10 * 60_000, before.size / (1024 * 1024) * 1000));
  const videoDurationSeconds = durationLabelSeconds(database.prepare('SELECT duration FROM videos WHERE video_id = ?').get(id)?.duration);
  let audioTrackPresent = null;
  reportIntegrityProgress(null, 'Inspecting media streams…');
  try { audioTrackPresent = await runFfprobeHasAudio(filePath, downloadJob); }
  catch (error) { if (error.code === 'INTEGRITY_PAUSED') throw error; }
  throwIfIntegrityPaused(downloadJob);
  let tempAudioPath = '';
  let audioExtractionError = '';
  const decodeProgress = progress => reportIntegrityProgress(videoDurationSeconds > 0 ? progress * 0.75 : null,
    keepTranscriptionAudio ? 'Decoding media and preparing transcription audio…' : 'Decoding media for integrity check…');
  let result;
  if (ffmpegAvailable) {
    if (keepTranscriptionAudio && audioTrackPresent !== false) {
      tempAudioPath = makeTranscriptionAudioTempPath(id);
      try {
        result = await runFfmpegIntegrityDecode(filePath, timeoutMs, {
          durationSeconds: videoDurationSeconds, onProgress: decodeProgress, audioOutputPath: tempAudioPath, downloadJob
        });
      } catch (extractionError) {
        if (extractionError.code === 'INTEGRITY_PAUSED') throw extractionError;
        tempAudioPath = '';
        try {
          result = await runFfmpegIntegrityDecode(filePath, timeoutMs, { durationSeconds: videoDurationSeconds, onProgress: decodeProgress, downloadJob });
          const message = String(extractionError.message || '');
          if (!/matches no streams|does not contain any stream|map .* matches no streams/i.test(message)) audioExtractionError = message;
          else audioTrackPresent = false;
        } catch (decodeError) {
          throw decodeError;
        }
      }
    } else {
      result = await runFfmpegIntegrityDecode(filePath, timeoutMs, { durationSeconds: videoDurationSeconds, onProgress: decodeProgress, downloadJob });
    }
  } else if (ffprobeAvailable) {
      result = await runFfprobeContainerCheck(filePath, downloadJob);
    if (keepTranscriptionAudio && audioTrackPresent !== false) audioExtractionError = 'ffmpeg is unavailable to prepare the transcription audio file.';
  } else {
    throw Object.assign(new Error('Install ffmpeg (or ffprobe) and restart YourTube before this media can be checked and played.'), { code: 'INTEGRITY_TOOL_MISSING' });
  }
  const afterDecode = await stat(filePath).catch(() => null);
  if (!sameMediaFileVersion(before, afterDecode)) {
    if (tempAudioPath) await unlink(tempAudioPath).catch(() => {});
    throw Object.assign(new Error('The local media file changed during integrity decoding. It will be checked again after the copy or download settles.'), { code: 'MEDIA_CHANGED' });
  }
  const sourceHashStart = 75;
  const sourceHashEnd = tempAudioPath ? 85 : 100;
  throwIfIntegrityPaused(downloadJob);
  reportIntegrityProgress(sourceHashStart, 'Saving media SHA-256 checksum…');
  let checksum;
  let after;
  try {
    checksum = await checksumMediaFile(filePath, (read, total) => {
      reportIntegrityProgress(total > 0 ? sourceHashStart + read / total * (sourceHashEnd - sourceHashStart) : null, 'Saving media SHA-256 checksum…');
    }, before.size, downloadJob);
    throwIfIntegrityPaused(downloadJob);
    after = await stat(filePath);
    if (!sameMediaFileVersion(before, after)) {
      throw Object.assign(new Error('The local media file changed while it was being checked.'), { code: 'MEDIA_INTEGRITY' });
    }
  } catch (error) {
    if (tempAudioPath) await unlink(tempAudioPath).catch(() => {});
    throw error;
  }
  const checkedAt = new Date().toISOString();
  try {
    database.prepare(`UPDATE downloads SET integrity_status = ?, integrity_checked_at = ?,
      integrity_file_size = ?, integrity_file_mtime_ms = ?, integrity_file_identity = ?, integrity_checksum = ? WHERE video_id = ?`)
      .run(result.status, checkedAt, after.size, after.mtimeMs, mediaIntegrityFileIdentity(after), checksum, id);
  } catch (error) {
    if (tempAudioPath) await unlink(tempAudioPath).catch(() => {});
    throw error;
  }
  if (tempAudioPath) {
    try {
      await commitTranscriptionAudio(id, tempAudioPath, checksum, downloadJob);
      tempAudioPath = '';
    } catch (error) {
      await unlink(tempAudioPath).catch(() => {});
      tempAudioPath = '';
      audioExtractionError = error.message || 'Audio extraction failed.';
    }
  }
  if (keepTranscriptionAudio && audioTrackPresent === false) {
    await recordTranscriptionAudioIssue(id, 'no_audio_track', checksum, 'This media file has no audio stream to transcribe.');
  } else if (keepTranscriptionAudio && audioExtractionError) {
    await recordTranscriptionAudioIssue(id, 'audio_extraction_failed', checksum, audioExtractionError);
  }
  return { ...result, checkedAt, filePath, checksum, cached: false };
}

function verifyLocalMediaIntegrity(id, options = {}) {
  const active = integrityVerificationJobs.get(id);
  if (active) return active;
  const { downloadJob = null } = options;
  if (downloadJob) {
    downloadJob.integrityQueued = integrityVerificationActive >= integrityVerificationConcurrency || integrityVerificationQueue.length > 0;
    downloadJob.integrityChecking = false;
  }
  let resolveVerification;
  let rejectVerification;
  const verification = new Promise((resolve, reject) => {
    resolveVerification = resolve;
    rejectVerification = reject;
  });
  integrityVerificationJobs.set(id, verification);
  integrityVerificationQueue.push({ id, options, downloadJob, verification, resolveVerification, rejectVerification });
  if (downloadJob?.integrityQueued) {
    console.info(`[integrity] Queued ${id} · waiting for one of ${integrityVerificationConcurrency} integrity slots.`);
  }
  runNextIntegrityVerifications();
  return verification;
}

function runNextIntegrityVerifications() {
  if (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) return;
  while (integrityVerificationActive < integrityVerificationConcurrency && integrityVerificationQueue.length) {
    const task = integrityVerificationQueue.shift();
    integrityVerificationActive += 1;
    if (task.downloadJob) task.downloadJob.integrityQueued = false;
    const startedAt = Date.now();
    Promise.resolve()
      .then(() => {
        throwIfIntegrityPaused(task.downloadJob);
        return verifyLocalMediaIntegrityOnce(task.id, task.options);
      })
      .then(result => {
        console.info([
          `[integrity] Completed ${task.id} · ${result.status}`,
          result.cached ? 'saved checksum matched' : 'full check passed',
          `SHA-256 ${String(result.checksum || '').slice(0, 16)}`,
          `${((Date.now() - startedAt) / 1000).toFixed(1)}s`
        ].join(' · '));
        if (task.downloadJob) {
          task.downloadJob.integrityProgress = 100;
          task.downloadJob.integrityPhase = 'Integrity check complete';
        }
        task.resolveVerification(result);
      }, error => {
        const detail = String(error?.message || error || 'Unknown integrity check error').replace(/\s+/g, ' ').slice(0, 500);
        if (error?.code === 'INTEGRITY_PAUSED') console.info(`[integrity] Paused ${task.id} · ${detail}`);
        else console.warn(`[integrity] Failed ${task.id} · ${error?.code || 'error'} · ${detail}`);
        task.rejectVerification(error);
      })
      .finally(() => {
        if (task.downloadJob) task.downloadJob.integrityChecking = false;
        if (integrityVerificationJobs.get(task.id) === task.verification) integrityVerificationJobs.delete(task.id);
        integrityVerificationActive = Math.max(0, integrityVerificationActive - 1);
        runNextIntegrityVerifications();
      });
  }
}

async function quarantineMediaFile(id) {
  const filePath = getStoredMediaPath(id);
  if (!filePath) return '';
  await mkdir(quarantineDirectory, { recursive: true });
  const names = await readdir(quarantineDirectory);
  await Promise.all(names.filter(name => name.startsWith(`${id}-`)).map(name => unlink(path.join(quarantineDirectory, name)).catch(() => {})));
  const target = path.join(quarantineDirectory, `${id}-${Date.now()}${path.extname(filePath)}`);
  try { await rename(filePath, target); }
  catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await copyFile(filePath, target);
    const [sourceInfo, targetInfo] = await Promise.all([stat(filePath), stat(target)]);
    if (sourceInfo.size !== targetInfo.size) {
      await unlink(target).catch(() => {});
      throw new Error('The damaged media could not be copied completely into quarantine.');
    }
    await unlink(filePath);
  }
  database.prepare(`UPDATE downloads SET integrity_status = 'failed', integrity_checked_at = ?,
    integrity_file_size = 0, integrity_file_mtime_ms = 0, integrity_file_identity = '', integrity_checksum = '' WHERE video_id = ?`)
    .run(new Date().toISOString(), id);
  return target;
}

function hasFiniteVideoDuration(duration) {
  return /^\d{1,3}:\d{2}(?::\d{2})?$/.test(String(duration || '').trim());
}

ensureCoreDatabaseSchema(database);
try { database.exec("ALTER TABLE cached_images ADD COLUMN payload_checksum TEXT NOT NULL DEFAULT ''"); }
catch (error) { if (!String(error.message).includes('duplicate column name')) throw error; }
try {
  const savedPreference = database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get('media_storage_preference')?.value;
  mediaStoragePreference = savedPreference === 'local' ? 'local' : 'external';
  const savedMove = database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get('media_storage_move_requested')?.value;
  mediaStorageMoveRequested = savedMove === 'local' || savedMove === 'external' ? savedMove : '';
  const savedDistribution = database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get('media_storage_distribution_snapshot')?.value;
  if (savedDistribution) lastKnownExternalStorageDistribution = JSON.parse(savedDistribution);
  const savedLastMove = database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get('media_storage_last_move')?.value;
  if (savedLastMove) lastMediaStorageMove = JSON.parse(savedLastMove);
  const savedStorageEvent = database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get('media_storage_last_event')?.value;
  if (savedStorageEvent) mediaStorageStatus.lastEvent = JSON.parse(savedStorageEvent);
} catch (error) {
  console.warn('[media-storage] Could not restore the last storage status event:', error.message || error);
}

function sanitizeLedgerText(value, limit = 2000) {
  return String(value || '')
    .replace(/https?:\/\/\S+/gi, '[url omitted]')
    .replace(/(authorization|cookie|set-cookie|token|api[_ -]?key|signature|sig)=?[^\s,;]*/gi, '$1=[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function sanitizeLedgerValue(value, depth = 0) {
  if (typeof value === 'string') return sanitizeLedgerText(value, 2000);
  if (Array.isArray(value)) return value.slice(0, 100).map(item => sanitizeLedgerValue(item, depth + 1));
  if (!value || typeof value !== 'object' || depth >= 6) return value;
  return Object.fromEntries(Object.entries(value).slice(0, 100).map(([key, item]) => [
    sanitizeLedgerText(key, 100), /password|secret|cookie|authorization|api.?key|credential/i.test(key)
      ? '[redacted]'
      : sanitizeLedgerValue(item, depth + 1)
  ]));
}

function recordSystemAction({
  actor = 'system', action, entityType = '', entityId = '', outcome = '', reasonCode = '',
  sourceComponent = '', ruleId = '', evidence = '', details = {}
}) {
  const safeDetails = sanitizeLedgerValue(details && typeof details === 'object' ? details : { value: details });
  const serialized = JSON.stringify(safeDetails);
  const boundedDetails = serialized.length <= 16_000
    ? serialized
    : JSON.stringify({ truncated: true, originalCharacters: serialized.length, preview: sanitizeLedgerText(serialized, 15_000) });
  const result = database.prepare(`INSERT INTO system_action_ledger
    (occurred_at, actor, action, entity_type, entity_id, outcome, reason_code, source_component, rule_id, evidence, details_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(new Date().toISOString(), sanitizeLedgerText(actor, 40), sanitizeLedgerText(action, 120),
      sanitizeLedgerText(entityType, 80), sanitizeLedgerText(entityId, 200), sanitizeLedgerText(outcome, 120),
      sanitizeLedgerText(reasonCode, 120), sanitizeLedgerText(sourceComponent, 160), sanitizeLedgerText(ruleId, 160),
      sanitizeLedgerText(evidence), boundedDetails);
  return Number(result.lastInsertRowid);
}

function persistMediaStorageEvent(event) {
  mediaStorageStatus = { ...mediaStorageStatus, lastEvent: event };
  const now = new Date().toISOString();
  try {
    database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`)
      .run('media_storage_last_event', JSON.stringify(event), now);
    if (event.status === 'completed' && event.destination) {
      lastMediaStorageMove = event;
      database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`)
        .run('media_storage_last_move', JSON.stringify(event), now);
    }
  } catch (error) {
    console.warn('[media-storage] Could not persist the latest storage notice:', error.message || error);
  }
}

function persistExternalStorageDistributionSnapshot(snapshot) {
  if (!snapshot?.path) return;
  const nextSnapshot = {
    files: Math.max(0, Number(snapshot.files) || 0),
    bytes: Math.max(0, Number(snapshot.bytes) || 0),
    path: path.resolve(snapshot.path),
    volumeRoot: snapshot.volumeRoot || '',
    recordedAt: snapshot.recordedAt || new Date().toISOString()
  };
  lastKnownExternalStorageDistribution = nextSnapshot;
  try {
    database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`)
      .run('media_storage_distribution_snapshot', JSON.stringify(nextSnapshot), nextSnapshot.recordedAt);
  } catch (error) {
    console.warn('[media-storage] Could not persist the last external library distribution:', error.message || error);
  }
}

function recordMediaStorageAction(action) {
  try { recordSystemAction(action); }
  catch (error) { console.warn('[media-storage] Could not write the storage action to the system ledger:', error.message || error); }
}

const browserCaptureRestartAt = new Date().toISOString();
const interruptedBrowserCaptures = database.prepare(`SELECT video_id AS videoId, provider, objective, capture_id AS captureId
  FROM browser_metadata_capture_queue WHERE status = 'capturing'`).all();
database.prepare(`UPDATE browser_metadata_capture_queue SET status = 'retry', capture_id = '',
  next_attempt_at = '', message = 'Browser metadata capture resumed after a server restart.', updated_at = ?
  WHERE status = 'capturing'`).run(browserCaptureRestartAt);
for (const capture of interruptedBrowserCaptures) {
  recordSystemAction({ actor: 'system', action: 'metadata.capture_retry_scheduled', entityType: 'video',
    entityId: capture.videoId, outcome: 'retry', reasonCode: 'server-restart',
    sourceComponent: `metadata-adapter.${capture.provider}`, ruleId: 'browser-metadata-recovery-v1',
    evidence: 'An active browser metadata capture was requeued after a server restart.',
    details: { provider: capture.provider, objective: capture.objective } });
}
migrateYouTubeSourceAvailability(database);
ensureTorrentMediaSchema(database);
const torrentMetadataStartupTime = new Date().toISOString();
database.prepare(`INSERT OR IGNORE INTO torrent_tvmaze_metadata
  (video_id, status, identity_json, metadata_json, message, updated_at)
  SELECT video_id, 'queued', '{}', '{}', 'Waiting for TVmaze episode matching.', ? FROM torrent_media_sources`).run(torrentMetadataStartupTime);
database.prepare(`INSERT OR IGNORE INTO torrent_metadata_queue
  (video_id, status, attempts, next_attempt_at, message, created_at, updated_at)
  SELECT video_id, 'queued', 0, '', 'Waiting for TVmaze episode matching and discussion capture.', ?, ? FROM torrent_media_sources`).run(torrentMetadataStartupTime, torrentMetadataStartupTime);
database.prepare(`UPDATE torrent_metadata_queue SET status = 'retry', next_attempt_at = '',
  message = 'TVmaze lookup resumed after a server restart.', updated_at = ? WHERE status = 'processing'`).run(torrentMetadataStartupTime);
try { database.exec('ALTER TABLE video_preferences ADD COLUMN liked INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error.message).includes('duplicate column name')) throw error; }
for (const [column, definition] of [['liked_at', "TEXT NOT NULL DEFAULT ''"], ['kept', 'INTEGER NOT NULL DEFAULT 0'], ['kept_at', "TEXT NOT NULL DEFAULT ''"]]) {
  try { database.exec(`ALTER TABLE video_preferences ADD COLUMN ${column} ${definition}`); }
  catch (error) { if (!String(error.message).includes('duplicate column name')) throw error; }
}
database.prepare("UPDATE video_preferences SET liked_at = updated_at WHERE liked = 1 AND liked_at = ''").run();
database.prepare("UPDATE video_preferences SET kept_at = updated_at WHERE kept = 1 AND kept_at = ''").run();
database.exec('CREATE INDEX IF NOT EXISTS video_preferences_liked_updated ON video_preferences (liked, updated_at DESC)');
database.exec('CREATE INDEX IF NOT EXISTS video_preferences_liked_at ON video_preferences (liked, liked_at DESC)');
database.exec('CREATE INDEX IF NOT EXISTS video_preferences_kept_updated ON video_preferences (kept, kept_at DESC)');
const keptMediaRestartedAt = new Date().toISOString();
database.prepare(`UPDATE kept_local_media SET status = 'queued', copied_bytes = 0,
  message = 'Copy paused for server restart; it will resume when YourTube starts again.', next_attempt_at = '', updated_at = ?
  WHERE status = 'copying'`).run(keptMediaRestartedAt);
database.prepare(`INSERT OR IGNORE INTO kept_local_media (video_id, status, message, created_at, updated_at)
  SELECT video_id, 'queued', 'A local copy is being prepared for previously kept media.', ?, ?
  FROM video_preferences WHERE kept = 1`).run(keptMediaRestartedAt, keptMediaRestartedAt);
await migrateLegacyShortsMedia();
if (keepTranscriptionAudio) {
  database.prepare(`INSERT OR IGNORE INTO transcription_assets (video_id, status, created_at, updated_at)
    SELECT video_id, 'pending_audio', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM downloads WHERE status = 'ready'`).run();
}
// Older builds treated permanently unavailable live recordings like paid-content exclusions.
// Keep those entries eligible for metadata recapture; only paid/movie content is blocklisted.
for (const row of database.prepare("SELECT video_id AS id, reason FROM acquisition_exclusions WHERE reason = 'unavailable-source'").all()) {
  recordSystemAction({
    action: 'acquisition.exclusion_migrated', entityType: 'video', entityId: row.id,
    outcome: 'removed', reasonCode: row.reason, sourceComponent: 'startup-migration',
    ruleId: 'unavailable-source-exclusion-cleanup-v1',
    details: { note: 'Legacy unavailable-source exclusions were made eligible for metadata recapture.' }
  });
}
database.prepare("DELETE FROM acquisition_exclusions WHERE reason = 'unavailable-source'").run();
database.prepare(`INSERT OR IGNORE INTO download_metadata (video_id, status, phase, attempts, next_attempt_at, message, updated_at)
  SELECT video_id, 'pending', 'queued', 0, '', 'Preparing local metadata for this media.', updated_at
  FROM downloads WHERE status = 'ready'`).run();
database.prepare("UPDATE download_metadata SET status = 'retry', phase = 'queued', message = 'Metadata preparation was interrupted by a server restart.', next_attempt_at = '', updated_at = ? WHERE status = 'running'")
  .run(new Date().toISOString());
database.prepare(`UPDATE download_metadata SET status = 'pending', phase = 'queued', attempts = 0, next_attempt_at = '',
  message = 'Rechecking local metadata completeness.', updated_at = ?
  WHERE status = 'retry' AND message LIKE 'Local metadata is incomplete:%source metadata%'
    AND NOT EXISTS (SELECT 1 FROM video_source_availability a WHERE a.video_id = download_metadata.video_id
      AND (a.status IN ('private', 'removed') OR a.status = 'unavailable' AND julianday(a.next_check_at) > julianday('now')))`)
  .run(new Date().toISOString());
database.prepare(`UPDATE download_metadata SET status = 'pending', phase = 'queued', attempts = 0, next_attempt_at = '',
  message = 'Requesting rendered YouTube metadata for the missing channel name.', updated_at = ?
  WHERE status = 'retry' AND message LIKE 'Local metadata is incomplete:%channel name%'
    AND NOT EXISTS (SELECT 1 FROM video_source_availability a WHERE a.video_id = download_metadata.video_id
      AND (a.status IN ('private', 'removed') OR a.status = 'unavailable' AND julianday(a.next_check_at) > julianday('now')))`)
  .run(new Date().toISOString());
database.prepare(`UPDATE download_metadata SET status = CASE WHEN (SELECT status FROM video_source_availability a WHERE a.video_id = download_metadata.video_id) = 'removed' THEN 'source-unavailable' ELSE 'source-paused' END,
  phase = 'source check', next_attempt_at = COALESCE((SELECT next_check_at FROM video_source_availability a WHERE a.video_id = download_metadata.video_id), ''),
  message = COALESCE((SELECT reason FROM video_source_availability a WHERE a.video_id = download_metadata.video_id), message), updated_at = ?
  WHERE status <> 'ready' AND video_id IN (SELECT video_id FROM video_source_availability WHERE status IN ('private', 'removed', 'unavailable'))`)
  .run(new Date().toISOString());
database.prepare(`UPDATE video_duration_lookups SET status = 'unavailable', next_attempt_at =
  COALESCE(NULLIF((SELECT next_check_at FROM video_source_availability a WHERE a.video_id = video_duration_lookups.video_id), ''), 'never'),
  message = COALESCE((SELECT reason FROM video_source_availability a WHERE a.video_id = video_duration_lookups.video_id), message), updated_at = ?
  WHERE video_id IN (SELECT video_id FROM video_source_availability WHERE status IN ('private', 'removed', 'unavailable'))`)
  .run(new Date().toISOString());
database.prepare(`UPDATE comment_backfill_queue SET status = 'skipped', next_attempt_at = '',
  message = COALESCE((SELECT reason FROM video_source_availability a WHERE a.video_id = comment_backfill_queue.video_id), message), updated_at = ?
  WHERE status IN ('queued', 'retry', 'running')
    AND video_id IN (SELECT video_id FROM video_source_availability WHERE status IN ('private', 'removed'))`)
  .run(new Date().toISOString());
database.prepare(`UPDATE comment_backfill_queue SET status = 'retry', next_attempt_at =
  (SELECT next_check_at FROM video_source_availability a WHERE a.video_id = comment_backfill_queue.video_id),
  message = COALESCE((SELECT reason FROM video_source_availability a WHERE a.video_id = comment_backfill_queue.video_id), message), updated_at = ?
  WHERE status IN ('queued', 'retry', 'running')
    AND video_id IN (SELECT video_id FROM video_source_availability WHERE status = 'unavailable')`)
  .run(new Date().toISOString());
for (const [column, definition] of [['channel_key', "TEXT NOT NULL DEFAULT ''"], ['channel_url', "TEXT NOT NULL DEFAULT ''"]]) {
  try { database.exec(`ALTER TABLE videos ADD COLUMN ${column} ${definition}`); }
  catch (error) { if (!String(error.message).includes('duplicate column name')) throw error; }
}
for (const [column, definition] of [
  ['published_at', "TEXT NOT NULL DEFAULT ''"],
  ['published_at_precision', "TEXT NOT NULL DEFAULT ''"],
  ['published_age', "TEXT NOT NULL DEFAULT ''"]
]) {
  try { database.exec(`ALTER TABLE videos ADD COLUMN ${column} ${definition}`); }
  catch (error) { if (!String(error.message).includes('duplicate column name')) throw error; }
}
database.exec('DROP TRIGGER IF EXISTS enqueue_download_metadata_after_video_update');
// Earlier browser captures stored publication details in metadata_json before
// they were also copied into the queryable videos columns. Backfill them once
// those columns exist so existing media can display and sort by first publish.
database.exec(`UPDATE videos SET
  published_at = CASE WHEN trim(published_at) = '' THEN trim(COALESCE((
    SELECT json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt')
    FROM video_metadata vm WHERE vm.video_id = videos.video_id
  ), '')) ELSE published_at END,
  published_at_precision = CASE WHEN trim(published_at_precision) = '' AND trim(published_at) = '' THEN
    CASE WHEN trim(COALESCE((SELECT json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt')
      FROM video_metadata vm WHERE vm.video_id = videos.video_id), '')) <> '' THEN
      CASE WHEN instr(COALESCE((SELECT json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt')
        FROM video_metadata vm WHERE vm.video_id = videos.video_id), ''), 'T') > 0 THEN 'exact' ELSE 'date' END
      ELSE published_at_precision END
    ELSE published_at_precision END,
  published_age = CASE WHEN trim(published_age) = '' THEN trim(COALESCE((
    SELECT json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAge')
    FROM video_metadata vm WHERE vm.video_id = videos.video_id
  ), '')) ELSE published_age END
WHERE EXISTS (SELECT 1 FROM video_metadata vm WHERE vm.video_id = videos.video_id)
  AND (trim(published_at) = '' OR trim(published_age) = '')`);
for (const [column, definition] of [['source_playlist_id', "TEXT NOT NULL DEFAULT ''"], ['source_playlist_position', 'INTEGER NOT NULL DEFAULT -1']]) {
  try { database.exec(`ALTER TABLE playback_queue ADD COLUMN ${column} ${definition}`); }
  catch (error) { if (!String(error.message).includes('duplicate column name')) throw error; }
}
database.exec(`DROP TRIGGER IF EXISTS enqueue_download_metadata_after_video_update;
  CREATE TRIGGER enqueue_download_metadata_after_video_update
  AFTER UPDATE OF title, channel, channel_key, channel_url, thumbnail, avatar, duration, meta, published_at, published_at_precision, published_age ON videos
  WHEN EXISTS (SELECT 1 FROM downloads WHERE video_id = NEW.video_id AND status = 'ready')
    AND NOT EXISTS (SELECT 1 FROM video_source_availability a WHERE a.video_id = NEW.video_id
      AND (a.status IN ('private', 'removed') OR a.status = 'unavailable' AND julianday(a.next_check_at) > julianday('now')))
    AND (OLD.title <> NEW.title OR OLD.channel <> NEW.channel OR OLD.channel_key <> NEW.channel_key
      OR OLD.channel_url <> NEW.channel_url OR OLD.thumbnail <> NEW.thumbnail OR OLD.avatar <> NEW.avatar
      OR OLD.duration <> NEW.duration OR OLD.meta <> NEW.meta
      OR OLD.published_at <> NEW.published_at OR OLD.published_at_precision <> NEW.published_at_precision
      OR OLD.published_age <> NEW.published_age)
  BEGIN
    INSERT INTO download_metadata (video_id, status, phase, attempts, next_attempt_at, message, updated_at)
      VALUES (NEW.video_id, 'pending', 'queued', 0, '', 'Video metadata changed; refreshing locally stored assets.', CURRENT_TIMESTAMP)
      ON CONFLICT(video_id) DO UPDATE SET status = 'pending', phase = 'queued', attempts = 0,
        next_attempt_at = '', message = 'Video metadata changed; refreshing locally stored assets.', updated_at = CURRENT_TIMESTAMP
      WHERE download_metadata.status = 'ready';
  END;`);
try { database.exec("ALTER TABLE channel_captures ADD COLUMN message TEXT NOT NULL DEFAULT ''"); }
catch (error) { if (!String(error.message).includes('duplicate column name')) throw error; }
try { database.exec('ALTER TABLE video_duration_lookups ADD COLUMN extension_attempts INTEGER NOT NULL DEFAULT 0'); }
catch (error) { if (!String(error.message).includes('duplicate column name')) throw error; }
try { database.exec("ALTER TABLE video_duration_lookups ADD COLUMN next_attempt_at TEXT NOT NULL DEFAULT ''"); }
catch (error) { if (!String(error.message).includes('duplicate column name')) throw error; }
for (const [column, definition] of [['progress', "REAL NOT NULL DEFAULT 0"], ['stage', "TEXT NOT NULL DEFAULT ''"], ['acquired_at', "TEXT NOT NULL DEFAULT ''"], ['previously_downloaded', 'INTEGER NOT NULL DEFAULT 0'], ['started_at', "TEXT NOT NULL DEFAULT ''"], ['expires_at', "TEXT NOT NULL DEFAULT ''"], ['expiry_paused_ms', 'INTEGER'], ['integrity_status', "TEXT NOT NULL DEFAULT 'unchecked'"], ['integrity_checked_at', "TEXT NOT NULL DEFAULT ''"], ['integrity_file_size', 'INTEGER NOT NULL DEFAULT 0'], ['integrity_file_mtime_ms', 'REAL NOT NULL DEFAULT 0'], ['integrity_file_identity', "TEXT NOT NULL DEFAULT ''"], ['integrity_checksum', "TEXT NOT NULL DEFAULT ''"], ['origin', "TEXT NOT NULL DEFAULT 'yourtube'"]]) {
  try { database.exec(`ALTER TABLE downloads ADD COLUMN ${column} ${definition}`); } catch (error) {
    if (!String(error.message).includes('duplicate column name')) throw error;
  }
}
database.prepare(`UPDATE downloads SET previously_downloaded = 1
  WHERE previously_downloaded <> 1
    AND (status IN ('ready', 'deleted', 'expired') OR acquired_at <> '' OR integrity_checksum <> '')`).run();
const legacyReadyDownloads = database.prepare("SELECT video_id AS id, updated_at AS updatedAt FROM downloads WHERE status = 'ready' AND acquired_at = ''").all();
const setAcquiredAt = database.prepare('UPDATE downloads SET acquired_at = ? WHERE video_id = ? AND acquired_at = \'\'');
await Promise.all(legacyReadyDownloads.map(async row => {
  let acquiredAt = row.updatedAt;
  try {
    const storedPath = getStoredMediaPath(row.id);
    if (!storedPath) throw new Error('Local media file not found.');
    const file = await stat(storedPath);
    acquiredAt = (file.birthtimeMs > 0 ? file.birthtime : file.mtime).toISOString();
  } catch {}
  setAcquiredAt.run(acquiredAt, row.id);
}));
const legacyActiveDownloads = database.prepare(`
  SELECT d.video_id AS id, d.updated_at AS updatedAt, q.updated_at AS retryUpdatedAt, q.status AS retryStatus
  FROM downloads d LEFT JOIN download_retry_queue q ON q.video_id = d.video_id
  WHERE d.status = 'downloading' AND d.started_at = ''
`).all();
const setDownloadStartedAt = database.prepare("UPDATE downloads SET started_at = ? WHERE video_id = ? AND started_at = ''");
await Promise.all(legacyActiveDownloads.map(async row => {
  const times = [Date.parse(row.updatedAt)];
  if (row.retryStatus === 'running' && row.retryUpdatedAt) times.push(Date.parse(row.retryUpdatedAt));
  try {
    const mediaDirs = mediaStorageRoots.flatMap(root => [root.directory, root.shorts, root.torrents]);
    const mediaStats = (await Promise.all(mediaDirs.map(async directory => {
      const names = (await readdir(directory).catch(() => [])).filter(name => name.startsWith(`${row.id}.`) && !name.includes('.finalizing.'));
      return Promise.all(names.map(name => stat(path.join(directory, name)).catch(() => null)));
    }))).flat();
    for (const file of mediaStats) if (file?.birthtimeMs > 0) times.push(file.birthtimeMs);
  } catch {}
  const startedAtMs = Math.min(...times.filter(Number.isFinite));
  if (Number.isFinite(startedAtMs)) setDownloadStartedAt.run(new Date(startedAtMs).toISOString(), row.id);
}));
try { database.exec("ALTER TABLE search_history ADD COLUMN selected_video_id TEXT NOT NULL DEFAULT ''"); } catch (error) {
  if (!String(error.message).includes('duplicate column name')) throw error;
}
try { database.exec("ALTER TABLE search_history ADD COLUMN source TEXT NOT NULL DEFAULT 'youtube'"); } catch (error) {
  if (!String(error.message).includes('duplicate column name')) throw error;
}
database.prepare(`INSERT OR IGNORE INTO search_history_clicks (search_id, video_id, clicked_at)
  SELECT search_id, selected_video_id, searched_at FROM search_history WHERE selected_video_id <> ''`).run();
try { database.exec('ALTER TABLE video_progress ADD COLUMN completed INTEGER NOT NULL DEFAULT 0'); } catch (error) {
  if (!String(error.message).includes('duplicate column name')) throw error;
}
try { database.exec("ALTER TABLE playlists ADD COLUMN kind TEXT NOT NULL DEFAULT 'playlist'"); } catch (error) {
  if (!String(error.message).includes('duplicate column name') && !String(error.message).includes('no such table')) throw error;
}
try { database.exec("ALTER TABLE playlists ADD COLUMN rules_json TEXT NOT NULL DEFAULT '{}'"); } catch (error) {
  if (!String(error.message).includes('duplicate column name') && !String(error.message).includes('no such table')) throw error;
}
database.prepare("UPDATE playlists SET kind = 'mix', source_url = 'https://www.youtube.com/watch?list=' || playlist_id WHERE source = 'youtube' AND playlist_id GLOB 'RD*'").run();
database.prepare("UPDATE playlists SET source_url = 'https://www.youtube.com/playlist?list=' || playlist_id WHERE source = 'youtube' AND kind <> 'mix' AND source_url = ''").run();
const playlistItemColumns = database.prepare('PRAGMA table_info(playlist_items)').all().map(column => column.name);
if (playlistItemColumns.length && (!playlistItemColumns.includes('item_id') || !playlistItemColumns.includes('source_key'))) {
  database.exec(`ALTER TABLE playlist_items RENAME TO playlist_items_legacy;
    CREATE TABLE playlist_items (
      item_id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id TEXT NOT NULL,
      video_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      source_key TEXT NOT NULL,
      added_at TEXT NOT NULL
    );
    INSERT INTO playlist_items (playlist_id, video_id, position, source_key, added_at)
      SELECT playlist_id, video_id, position, 'legacy:' || position, added_at FROM playlist_items_legacy;
    DROP TABLE playlist_items_legacy;`);
}
database.exec('CREATE UNIQUE INDEX IF NOT EXISTS playlist_items_source_key ON playlist_items (playlist_id, source_key)');
database.prepare("DELETE FROM playlist_items WHERE video_id IN (SELECT video_id FROM videos WHERE kind = 'short')").run();
database.prepare("DELETE FROM playback_queue WHERE video_id IN (SELECT video_id FROM videos WHERE kind = 'short')").run();
database.prepare("DELETE FROM playlist_download_queue WHERE video_id IN (SELECT video_id FROM videos WHERE kind = 'short')").run();
database.prepare(`UPDATE playlists SET declared_item_count = (
  SELECT COUNT(*) FROM playlist_items i JOIN videos v ON v.video_id = i.video_id
  WHERE i.playlist_id = playlists.playlist_id AND v.kind <> 'short'
) WHERE source = 'youtube' AND is_complete = 1`).run();
const removeShortPlaylistItems = database.prepare('DELETE FROM playlist_items WHERE video_id = ?');
const removeShortPlaybackQueueItems = database.prepare('DELETE FROM playback_queue WHERE video_id = ?');
const removeShortPlaylistDownloadItems = database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?');
const removeShortPlaylistProvisions = database.prepare("DELETE FROM video_provisions WHERE video_id = ? AND category = 'playlist'");
function isolateShortFromStandardFlows(id) {
  removeShortPlaylistItems.run(id);
  removeShortPlaybackQueueItems.run(id);
  removeShortPlaylistDownloadItems.run(id);
  removeShortPlaylistProvisions.run(id);
}
const watchLaterCreatedAt = new Date().toISOString();
database.prepare(`INSERT OR IGNORE INTO playlists (playlist_id, title, source, kind, created_at, updated_at)
  VALUES ('watch-later', 'Watch later', 'local', 'watch-later', ?, ?)`).run(watchLaterCreatedAt, watchLaterCreatedAt);
database.prepare(`INSERT OR IGNORE INTO video_provisions (video_id, category, first_seen, last_seen)
  SELECT video_id, CASE WHEN section = 'search' THEN 'search' ELSE 'homepage' END, first_seen, last_seen FROM videos`).run();
database.prepare(`INSERT OR IGNORE INTO homepage_captures (capture_id, captured_at, first_seen, last_seen)
  SELECT 'legacy-homepage', COALESCE(MAX(last_seen), ?), COALESCE(MIN(first_seen), ?), COALESCE(MAX(last_seen), ?)
  FROM videos WHERE section NOT IN ('search', 'playlist', 'channel')`).run(watchLaterCreatedAt, watchLaterCreatedAt, watchLaterCreatedAt);
database.prepare(`INSERT OR IGNORE INTO homepage_sections (capture_id, section_key, title, kind, topic, section_position)
  SELECT 'legacy-homepage',
    CASE WHEN kind = 'short' THEN 'legacy-shorts'
      WHEN section = 'news' THEN 'top-news'
      WHEN trim(topic) <> '' THEN 'topic:' || lower(trim(topic)) ELSE 'for-you' END,
    CASE WHEN kind = 'short' THEN 'Shorts'
      WHEN section = 'news' THEN 'Top News'
      WHEN trim(topic) <> '' THEN topic ELSE 'For you' END,
    CASE WHEN kind = 'short' THEN 'shorts'
      WHEN section = 'news' THEN 'feed'
      WHEN trim(topic) <> '' THEN 'topic' ELSE 'for-you' END,
    topic, MIN(position)
  FROM videos WHERE section NOT IN ('search', 'playlist', 'channel')
  GROUP BY CASE WHEN kind = 'short' THEN 'legacy-shorts'
    WHEN section = 'news' THEN 'top-news'
    WHEN trim(topic) <> '' THEN 'topic:' || lower(trim(topic)) ELSE 'for-you' END`).run();
database.prepare(`INSERT OR IGNORE INTO homepage_placements (capture_id, section_key, video_id, position, mix_id)
  SELECT 'legacy-homepage',
    CASE WHEN kind = 'short' THEN 'legacy-shorts'
      WHEN section = 'news' THEN 'top-news'
      WHEN trim(topic) <> '' THEN 'topic:' || lower(trim(topic)) ELSE 'for-you' END,
    video_id, position, ''
  FROM videos WHERE section NOT IN ('search', 'playlist', 'channel')`).run();
database.prepare(`UPDATE video_progress SET completed = 1 WHERE current_time = 0 AND duration > 0 AND completed = 0
  AND video_id IN (SELECT video_id FROM video_views WHERE view_count > 0)`).run();
database.prepare("DELETE FROM videos WHERE lower(trim(title)) = 'watch'").run();
database.prepare('DELETE FROM video_thumbnail_assets WHERE video_id NOT IN (SELECT video_id FROM videos)').run();
const interruptedFinishRecoveries = database.prepare(`
  SELECT d.video_id AS id, d.progress, d.started_at AS startedAt, v.url
  FROM downloads d JOIN videos v ON v.video_id = d.video_id
  WHERE (
    d.status = 'downloading' AND (
      d.stage LIKE 'Finishing the audio track%' OR
      d.stage LIKE 'Stopping video transfer to save%' OR
      d.stage LIKE 'Downloading audio track to finish%' OR
      d.stage LIKE 'Merging the saved video and audio%'
    )
  ) OR (
    d.status = 'paused' AND (
      d.message LIKE 'Could not finish and save this partial yet:%' OR
      d.stage = 'Waiting to finish and save while Online'
    )
  )
`).all();
const interruptedFinishIds = new Set(interruptedFinishRecoveries.map(item => item.id));
const interruptedDownloads = database.prepare("SELECT video_id AS id FROM downloads WHERE status = 'downloading'").all()
  .filter(({ id }) => !interruptedFinishIds.has(id));
const restartRecoveryMessage = 'YourTube stopped while this download was running. It is queued to resume; this does not count as a failed attempt.';
const markRestartInterrupted = database.prepare("UPDATE downloads SET status = 'error', message = ?, stage = 'Restart recovery', updated_at = ? WHERE video_id = ?");
const findRetryForRestart = database.prepare('SELECT video_id FROM download_retry_queue WHERE video_id = ?');
const queueRestartInterrupted = database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
  VALUES (?, 0, 'pending', ?, ?, ?) ON CONFLICT(video_id) DO NOTHING`);
for (const { id } of interruptedDownloads) {
  const now = new Date();
  const updatedAt = now.toISOString();
  markRestartInterrupted.run(restartRecoveryMessage, updatedAt, id);
  if (!findRetryForRestart.get(id)) {
    queueRestartInterrupted.run(id, new Date(now.getTime() + downloadRetryDelay).toISOString(), restartRecoveryMessage, updatedAt);
  }
}
const interruptedMediaFolderImports = database.prepare("SELECT video_id AS id FROM downloads WHERE status = 'importing' AND COALESCE(origin, '') <> 'torrent-import'").all();
if (interruptedMediaFolderImports.length) {
  const recoveryTime = new Date().toISOString();
  database.prepare(`UPDATE downloads SET status = 'error',
    message = 'The local integrity check stopped with the previous server. YourTube will scan the media folder and resume it if the file is still present.',
    progress = 0, stage = 'Waiting for media-folder scan', updated_at = ?
    WHERE status = 'importing' AND COALESCE(origin, '') <> 'torrent-import'`).run(recoveryTime);
}
const staleTorrentImportCutoff = new Date(Date.now() - 2 * 60_000).toISOString();
const staleTorrentImports = database.prepare(`SELECT video_id AS id FROM downloads
  WHERE status = 'importing' AND origin = 'torrent-import' AND updated_at < ?
    AND stage NOT IN ('Import stopped · rerun torrent:import', 'Waiting for torrent folder worker')`).all(staleTorrentImportCutoff);
if (staleTorrentImports.length) {
  database.prepare(`UPDATE downloads SET message = 'Torrent acquisition was interrupted. Leave the .torrent file in media/torrents; the folder worker will resume from its staged data.',
    progress = 0, stage = 'Waiting for torrent folder worker', updated_at = ?
    WHERE status = 'importing' AND origin = 'torrent-import' AND updated_at < ?
      AND stage NOT IN ('Import stopped · rerun torrent:import', 'Waiting for torrent folder worker')`).run(new Date().toISOString(), staleTorrentImportCutoff);
}
const clearInterruptedMediaImportRetries = database.prepare(`DELETE FROM download_retry_queue
  WHERE video_id IN (SELECT video_id FROM downloads WHERE origin = 'media-folder'
    AND status = 'error' AND stage = 'Waiting for media-folder scan'
    AND message LIKE 'The local integrity check stopped with the previous server.%')`);
clearInterruptedMediaImportRetries.run();
database.prepare("UPDATE video_comments SET status = 'error', message = 'Comment lookup was interrupted. Reload to try again.', updated_at = ? WHERE status = 'loading'").run(new Date().toISOString());
database.prepare("UPDATE video_duration_lookups SET status = 'pending', message = 'Lookup interrupted by restart.', updated_at = ? WHERE status = 'running' AND updated_at < ?")
  .run(new Date().toISOString(), new Date(Date.now() - 60_000).toISOString());

const upsertVideo = database.prepare(`
  INSERT INTO videos (video_id, url, title, channel, channel_key, channel_url, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(video_id) DO UPDATE SET
    url = excluded.url, title = excluded.title,
    channel = CASE WHEN trim(excluded.channel) <> '' THEN excluded.channel
      WHEN lower(trim(videos.channel)) IN ('youtube', 'channel unavailable') THEN '' ELSE videos.channel END,
    channel_key = CASE WHEN excluded.channel_key <> '' THEN excluded.channel_key ELSE videos.channel_key END,
    channel_url = CASE WHEN excluded.channel_url <> '' THEN excluded.channel_url ELSE videos.channel_url END,
    thumbnail = CASE WHEN EXISTS (SELECT 1 FROM video_thumbnail_assets WHERE video_id = videos.video_id)
      THEN videos.thumbnail ELSE excluded.thumbnail END,
    avatar = CASE WHEN trim(excluded.avatar) <> '' THEN excluded.avatar ELSE videos.avatar END,
    duration = CASE WHEN trim(excluded.duration) <> '' THEN excluded.duration ELSE videos.duration END,
    meta = excluded.meta, kind = CASE WHEN videos.kind = 'short' OR excluded.kind = 'short' THEN 'short' ELSE excluded.kind END, section = excluded.section,
    topic = CASE WHEN trim(excluded.topic) <> '' THEN excluded.topic ELSE videos.topic END,
    position = excluded.position, last_seen = excluded.last_seen
`);
const upsertSubscription = database.prepare(`
  INSERT INTO subscriptions (channel_key, name, avatar, position, last_seen)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(channel_key) DO UPDATE SET
    name = excluded.name,
    avatar = CASE WHEN trim(excluded.avatar) <> '' THEN excluded.avatar ELSE subscriptions.avatar END,
    position = excluded.position, last_seen = excluded.last_seen
`);
const upsertPlaylistVideo = database.prepare(`
  INSERT INTO videos (video_id, url, title, channel, channel_key, channel_url, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'playlist', '', ?, ?, ?)
  ON CONFLICT(video_id) DO UPDATE SET
    url = excluded.url, title = excluded.title,
    channel = CASE WHEN trim(excluded.channel) <> '' THEN excluded.channel
      WHEN lower(trim(videos.channel)) IN ('youtube', 'channel unavailable') THEN '' ELSE videos.channel END,
    channel_key = CASE WHEN excluded.channel_key <> '' THEN excluded.channel_key ELSE videos.channel_key END,
    channel_url = CASE WHEN excluded.channel_url <> '' THEN excluded.channel_url ELSE videos.channel_url END,
    thumbnail = CASE WHEN EXISTS (SELECT 1 FROM video_thumbnail_assets WHERE video_id = videos.video_id)
      THEN videos.thumbnail WHEN excluded.thumbnail <> '' THEN excluded.thumbnail ELSE videos.thumbnail END,
    avatar = CASE WHEN excluded.avatar <> '' THEN excluded.avatar ELSE videos.avatar END,
    duration = CASE WHEN trim(excluded.duration) <> '' THEN excluded.duration ELSE videos.duration END,
    meta = CASE WHEN excluded.meta <> '' THEN excluded.meta ELSE videos.meta END,
    last_seen = excluded.last_seen
`);

function safeImage(input) {
  try {
    const image = new URL(input);
    return image.protocol === 'https:' ? image.href.slice(0, 2048) : '';
  } catch { return ''; }
}

function cleanPublishedAt(value, precision = '') {
  const raw = String(value || '').trim();
  if (!raw) return { publishedAt: '', precision: '' };
  const dateOnly = /^\d{8}$/.test(raw)
    ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
    : raw;
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
    const parsed = Date.parse(`${dateOnly}T00:00:00Z`);
    if (!Number.isFinite(parsed) || parsed > Date.now() + 5 * 60_000) return { publishedAt: '', precision: '' };
    return { publishedAt: dateOnly, precision: 'date' };
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed > Date.now() + 5 * 60_000) return { publishedAt: '', precision: '' };
  const requestedPrecision = precision === 'date' ? 'date' : 'exact';
  return { publishedAt: requestedPrecision === 'date' ? new Date(parsed).toISOString().slice(0, 10) : new Date(parsed).toISOString(), precision: requestedPrecision };
}

function publicationFromInfo(info) {
  const direct = cleanPublishedAt(info?.published_at || info?.publishedAt, info?.published_at_precision || info?.publishedAtPrecision);
  if (direct.publishedAt) return { ...direct, publishedAge: String(info?.published_age || info?.publishedAge || '').trim().slice(0, 100) };
  const timestamp = Number(info?.timestamp);
  if (Number.isFinite(timestamp) && timestamp > 0) {
    const parsed = cleanPublishedAt(new Date(timestamp > 1e12 ? timestamp : timestamp * 1000).toISOString(), 'exact');
    if (parsed.publishedAt) return { ...parsed, publishedAge: String(info?.published_age || info?.publishedAge || '').trim().slice(0, 100) };
  }
  for (const value of [info?.upload_date, info?.release_date]) {
    const parsed = cleanPublishedAt(value, 'date');
    if (parsed.publishedAt) return { ...parsed, publishedAge: String(info?.published_age || info?.publishedAge || '').trim().slice(0, 100) };
  }
  return { publishedAt: '', precision: '', publishedAge: String(info?.published_age || info?.publishedAge || '').trim().slice(0, 100) };
}

function saveVideoPublication(id, value) {
  const publication = value && typeof value === 'object' && 'publishedAt' in value
    ? { ...cleanPublishedAt(value.publishedAt, value.publishedAtPrecision), publishedAge: String(value.publishedAge || '').trim().slice(0, 100) }
    : publicationFromInfo(value);
  database.prepare(`UPDATE videos SET
    published_at = CASE WHEN ? <> '' THEN ? ELSE published_at END,
    published_at_precision = CASE WHEN ? <> '' THEN ? ELSE published_at_precision END,
    published_age = CASE WHEN ? <> '' THEN ? ELSE published_age END
    WHERE video_id = ?`).run(
      publication.publishedAt, publication.publishedAt,
      publication.precision, publication.precision,
      publication.publishedAge, publication.publishedAge, id
    );
}

function cleanRepeatedLabel(input) {
  const value = String(input || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  const words = value.split(' ');
  for (let phraseLength = 1; phraseLength <= Math.floor(words.length / 2); phraseLength++) {
    if (words.length % phraseLength !== 0) continue;
    const phrase = words.slice(0, phraseLength);
    if (phraseLength === 1 && phrase[0].length < 7) continue;
    if (words.every((word, index) => word.toLocaleLowerCase() === phrase[index % phraseLength].toLocaleLowerCase())) {
      return phrase.join(' ');
    }
  }
  return value;
}

function cleanDurationLabel(input) {
  const value = cleanRepeatedLabel(input);
  if (/^(live|upcoming)$/i.test(value)) return value.toUpperCase();
  const match = value.match(/(?:^|\s)(\d{1,3}:\d{2}(?::\d{2})?)(?=$|\s)/);
  if (!match) return '';
  const parts = match[1].split(':').map(Number);
  if (parts.some(part => !Number.isInteger(part)) || parts.at(-1) > 59 || (parts.length === 3 && parts[1] > 59)) return '';
  return match[1].slice(0, 24);
}

function durationLabelSeconds(input) {
  const duration = cleanDurationLabel(input);
  if (!duration || /^(live|upcoming)$/i.test(duration)) return 0;
  const parts = duration.split(':').map(Number);
  return parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts[0] * 60 + parts[1];
}

function cleanChannelKey(input) {
  let value = String(input || '').trim();
  try {
    if (/^https?:\/\//i.test(value)) {
      const url = new URL(value);
      if (!['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname.toLowerCase())) return '';
      value = url.pathname;
    }
  } catch { return ''; }
  try { value = value.replace(/^\/+|\/+$/g, '').split('/').map(part => decodeURIComponent(part)).join('/'); }
  catch { return ''; }
  if (/^@[\p{L}\p{N}._-]{3,100}$/u.test(value)) return value;
  if (/^channel\/UC[A-Za-z0-9_-]{20,32}$/.test(value)) return value;
  if (/^(?:user|c)\/[\p{L}\p{N}._-]{1,100}$/u.test(value)) return value;
  return '';
}

function cleanChannelName(input) {
  const name = cleanRepeatedLabel(String(input || '').replace(/(?:\s*[·•]\s*)+$/u, '')).slice(0, 200);
  return /^(?:youtube|channel unavailable)$/i.test(name) ? '' : name;
}

function normalizeStoredChannelLabels() {
  const marker = 'channel_label_normalization_v1';
  if (database.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?').get(marker)) return;
  database.exec('BEGIN IMMEDIATE');
  try {
    const updates = [
      ['videos', 'video_id', 'channel'],
      ['channels', 'channel_key', 'name'],
      ['subscriptions', 'channel_key', 'name'],
      ['playlists', 'playlist_id', 'channel']
    ];
    for (const [table, idColumn, labelColumn] of updates) {
      const rows = database.prepare(`SELECT ${idColumn} AS id, ${labelColumn} AS label FROM ${table} WHERE trim(${labelColumn}) <> ''`).all();
      const update = database.prepare(`UPDATE ${table} SET ${labelColumn} = ? WHERE ${idColumn} = ?`);
      for (const row of rows) {
        const normalized = cleanChannelName(row.label);
        if (normalized && normalized !== row.label) update.run(normalized, row.id);
      }
    }
    database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, '1', ?)`)
      .run(marker, new Date().toISOString());
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

normalizeStoredChannelLabels();

function knownChannelName(channelKey) {
  if (!channelKey) return '';
  const row = database.prepare(`SELECT name FROM channels WHERE channel_key = ? AND trim(name) <> ''
    UNION ALL SELECT name FROM subscriptions WHERE channel_key = ? AND trim(name) <> '' LIMIT 1`).get(channelKey, channelKey);
  return cleanChannelName(row?.name);
}

function channelUrlForKey(channelKey, tab = 'videos') {
  const key = cleanChannelKey(channelKey);
  if (!key) return '';
  const suffix = ['home', 'videos', 'shorts', 'streams', 'playlists', 'community'].includes(tab) ? tab : 'videos';
  return `https://www.youtube.com/${key}/${suffix}`;
}

function formatDurationSeconds(input) {
  const seconds = Number(input);
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const remainder = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
    : `${minutes}:${String(remainder).padStart(2, '0')}`;
}

const acquisitionExclusionReasons = new Set(['movie-listing', 'paid-content']);
function normalizeAcquisitionExclusionReason(value) {
  const reason = String(value?.acquisitionExclusionReason || value?.exclusionReason || '').trim();
  if (!acquisitionExclusionReasons.has(reason)) return '';
  const evidence = String(value?.acquisitionExclusionEvidence || '').replace(/\s+/g, ' ').trim();
  if (reason === 'movie-listing' && evidence !== 'YouTube rendered this card as a movie listing.') return '';
  if (reason === 'paid-content' && !/^YouTube card badge:\s*(?:buy or rent|rent or buy|paid content|members[- ]only|available to rent|available to buy|rent this movie|buy this movie|purchased|included with (?:youtube )?premium|available with (?:youtube )?premium|youtube premium(?: exclusive)?)$/i.test(evidence)) return '';
  return reason;
}

function isAcquisitionExcluded(id) {
  return Boolean(database.prepare('SELECT 1 FROM acquisition_exclusions WHERE video_id = ?').get(id));
}

function paidContentDiagnostic(rawMessage, videoId) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(videoId || ''))) return null;
  const escapedId = String(videoId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const diagnosticPattern = new RegExp(`^\\s*ERROR:\\s*\\[youtube\\]\\s*${escapedId}:\\s*(.+)$`, 'i');
  const paidReasonPattern = /(?:this video requires (?:a )?payment to watch|paid content|purchase this video|this video is only available to (?:channel )?members|this video is available to (?:this )?channel(?:'s|’s) members|members[- ]only content|join this channel to get access to members[- ]only|requires (?:a )?(?:youtube )?premium|available only with (?:youtube )?premium|included with (?:youtube )?premium)/i;
  for (const line of String(rawMessage || '').split(/\r?\n/)) {
    const match = diagnosticPattern.exec(line);
    if (match && paidReasonPattern.test(match[1])) {
      return {
        ruleId: 'youtube-paid-content-diagnostic-v2',
        evidence: sanitizeLedgerText(line, 1000)
      };
    }
  }
  return null;
}

const externalMediaPublicById = new Map(database.prepare(`SELECT video_id AS id, provider, source_id AS sourceId,
  source_url AS sourceUrl, extractor_id AS extractorId, issues_json AS issuesJson FROM external_media_sources`).all().map(row => {
  let issues = [];
  try { issues = JSON.parse(row.issuesJson); } catch {}
  return [row.id, { provider: row.provider, sourceId: row.sourceId, sourceUrl: row.sourceUrl, extractorId: row.extractorId, issues: Array.isArray(issues) ? issues : [] }];
}));

function externalMediaSource(id) {
  return externalMediaPublicById.get(id) || null;
}

const yahooFinanceLiveSourceIds = new Set(['5a59a610-41d0-315f-925d-1491376872b9']);
const yahooFinanceLiveSourcePath = '/video/yahoo-finance-real-time-market-news--expert-analysis-132707385.html';
const yahooFinanceLiveManifestUrl = 'https://d1ewctnvcwvvvu.cloudfront.net/playlist.m3u8';

function isYahooFinanceLiveFeed(source) {
  if (source?.provider !== 'yahoo') return false;
  if (yahooFinanceLiveSourceIds.has(String(source.sourceId || '').toLowerCase())) return true;
  try {
    const url = new URL(String(source.sourceUrl || ''));
    return url.protocol === 'https:' && url.hostname === 'finance.yahoo.com'
      && url.pathname.toLowerCase() === yahooFinanceLiveSourcePath;
  } catch { return false; }
}

const yahooStreamHostSuffixes = ['brightcove.com', 'brightcovecdn.com', 'yahoo.com', 'yimg.com', 'cloudfront.net'];

async function resolveYahooDownloadStream(id, source) {
  const sourceId = String(source?.sourceId || '').trim();
  if (!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(sourceId)) {
    throw new Error('Yahoo video is missing its provider media ID; reopen its Yahoo page to refresh the source.');
  }
  const endpoint = new URL(`https://video-api.yql.yahoo.com/v1/video/sapi/streams/${sourceId}`);
  endpoint.searchParams.set('format', 'mp4');
  endpoint.searchParams.set('region', 'US');

  let response;
  try {
    response = await fetch(endpoint, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(20_000)
    });
  } catch (error) {
    const message = error?.name === 'TimeoutError'
      ? 'Yahoo stream lookup timed out; YourTube will retry it later.'
      : `Yahoo stream lookup network error: ${String(error?.message || error).slice(0, 180)}`;
    throw new Error(message);
  }
  if (!response.ok) throw new Error(`Yahoo stream API returned HTTP ${response.status}.`);

  let payload;
  try { payload = await response.json(); }
  catch { throw new Error('Yahoo returned invalid stream metadata; YourTube will retry the lookup later.'); }
  const media = payload?.query?.results?.mediaObj?.find(item => String(item?.id || '').toLowerCase() === sourceId.toLowerCase());
  if (!media) throw new Error('Yahoo did not return media for the saved provider ID. Reopen its Yahoo page to refresh the source.');

  const streams = Array.isArray(media.streams) ? media.streams : [];
  const stream = streams
    .filter(item => String(item?.format || '').toLowerCase() === 'mp4' || /^video\/mp4(?:;|$)/i.test(String(item?.mime_type || '')))
    .sort((a, b) => Number(Boolean(b?.is_primary)) - Number(Boolean(a?.is_primary))
      || (Number(b?.bitrate) || 0) - (Number(a?.bitrate) || 0))[0];
  if (!stream?.host || !stream?.path) throw new Error('Yahoo did not provide an MP4 stream for this video. Retry later to check for an available format.');
  if (stream.live === true || stream.live === 1 || String(stream.live).toLowerCase() === 'true') {
    throw new Error('Yahoo reports this item as a live stream. Open its Watch page while Online to play the broadcast.');
  }

  let streamUrl;
  try { streamUrl = new URL(stream.path, stream.host); }
  catch { throw new Error('Yahoo returned an invalid MP4 stream locator.'); }
  const hostname = streamUrl.hostname.toLowerCase();
  const trustedHost = yahooStreamHostSuffixes.some(suffix => hostname === suffix || hostname.endsWith(`.${suffix}`));
  if (streamUrl.protocol !== 'https:' || !trustedHost) throw new Error('Yahoo returned a stream outside the supported secure media hosts.');

  const meta = media.meta && typeof media.meta === 'object' ? media.meta : {};
  const publishedAt = Date.parse(String(meta.publish_time || meta.create_date || ''));
  const publishedTimestamp = Number.isFinite(publishedAt) && publishedAt > 0 ? Math.floor(publishedAt / 1000) : null;
  const plainText = value => String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[\da-f]+|#\d+|amp|apos|quot|lt|gt|nbsp);/gi, (entity, token) => {
      const named = { amp: '&', apos: "'", quot: '"', lt: '<', gt: '>', nbsp: ' ' };
      if (!token.startsWith('#')) return named[token.toLowerCase()] ?? entity;
      const codePoint = token[1]?.toLowerCase() === 'x'
        ? Number.parseInt(token.slice(2), 16) : Number.parseInt(token.slice(1), 10);
      try { return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : entity; }
      catch { return entity; }
    })
    .replace(/\s+/g, ' ').trim();
  persistExternalDownloadMetadata(id, {
    title: plainText(meta.title),
    thumbnail: meta.thumbnail,
    duration: meta.duration,
    timestamp: publishedTimestamp,
    uploadDate: Number.isFinite(publishedAt) ? new Date(publishedAt).toISOString().slice(0, 10).replaceAll('-', '') : '',
    description: plainText(meta.description),
    viewCount: meta.view_count,
    extractor: 'Yahoo Finance',
    extractorKey: 'YahooFinance',
    metadataSource: 'yahoo-stream-api'
  });
  recordSystemAction({
    action: 'external.media_stream_resolved', entityType: 'video', entityId: id,
    outcome: 'resolved', reasonCode: 'yahoo-mp4-stream', sourceComponent: 'yahoo-stream-resolver',
    ruleId: 'yahoo-stream-api-v1',
    details: { provider: 'yahoo', sourceId, format: 'mp4', streamHost: hostname, live: false }
  });
  return { url: streamUrl.href, host: hostname, format: 'mp4' };
}

function requeueCapturedYahooMetadataRetries() {
  const rows = database.prepare(`SELECT m.video_id AS id, vm.metadata_json AS metadataJson
    FROM download_metadata m
    JOIN external_media_sources x ON x.video_id = m.video_id AND x.provider = 'yahoo'
    JOIN video_metadata vm ON vm.video_id = m.video_id
    WHERE m.status = 'retry'`).all();
  const update = database.prepare(`UPDATE download_metadata SET status = 'pending', phase = 'queued', attempts = 0,
    next_attempt_at = '', message = ?, updated_at = ? WHERE video_id = ? AND status = 'retry'`);
  const now = new Date().toISOString();
  let count = 0;
  for (const row of rows) {
    let metadata = {};
    try { metadata = JSON.parse(row.metadataJson || '{}'); } catch {}
    if (metadata.sourceProvider !== 'yahoo' || metadata.metadataSource !== 'browser-page') continue;
    count += update.run('Finishing metadata from the captured Yahoo page and local media.', now, row.id).changes;
  }
  return count;
}

const requeuedYahooMetadata = requeueCapturedYahooMetadataRetries();
if (requeuedYahooMetadata) console.info(`[download-metadata] Requeued ${requeuedYahooMetadata} Yahoo item(s) to finish from captured page metadata.`);

function requeueLegacyYahoo404DownloadFailures() {
  const rows = database.prepare(`SELECT q.video_id AS id, d.status AS downloadStatus
    FROM download_retry_queue q
    JOIN external_media_sources x ON x.video_id = q.video_id AND x.provider = 'yahoo'
    JOIN downloads d ON d.video_id = q.video_id
    WHERE q.status = 'paused' AND d.status IN ('paused', 'error')
      AND q.last_error LIKE 'Yahoo returned HTTP 404 while YourTube was resolving this video.%'`).all();
  if (!rows.length) return 0;
  const now = new Date().toISOString();
  const message = 'Yahoo stream lookup updated. Retrying with a fresh MP4 locator.';
  const updateRetry = database.prepare(`UPDATE download_retry_queue SET attempts = 0, status = 'pending',
    next_retry_at = ?, last_error = ?, updated_at = ? WHERE video_id = ? AND status = 'paused'`);
  const updateDownload = database.prepare(`UPDATE downloads SET status = 'error', message = ?, progress = 0,
    stage = 'Waiting to retry', updated_at = ? WHERE video_id = ? AND status IN ('paused', 'error')`);
  for (const row of rows) {
    updateRetry.run(now, message, now, row.id);
    updateDownload.run(message, now, row.id);
    recordSystemAction({
      action: 'download.retry_requeued', entityType: 'video', entityId: row.id,
      outcome: 'queued', reasonCode: 'yahoo-resolver-updated', sourceComponent: 'yahoo-stream-resolver',
      ruleId: 'yahoo-stream-api-v1', evidence: 'Requeued a Yahoo download paused by the legacy page-metadata 404.',
      details: { previousDownloadStatus: row.downloadStatus, attemptsReset: true }
    });
  }
  return rows.length;
}

const requeuedYahooDownloads = requeueLegacyYahoo404DownloadFailures();
if (requeuedYahooDownloads) console.info(`[download] Requeued ${requeuedYahooDownloads} Yahoo item(s) from the legacy page-metadata 404.`);

const torrentMediaPublicById = new Map();
let torrentMediaSourceCacheRefreshedAt = 0;

function torrentMediaSource(id) {
  if (Date.now() - torrentMediaSourceCacheRefreshedAt > 2_000) {
    torrentMediaPublicById.clear();
    for (const row of database.prepare(`SELECT video_id AS id, info_hash AS infoHash, torrent_path AS torrentPath,
      torrent_name AS torrentName, file_extension AS fileExtension, file_size_bytes AS fileSizeBytes
      FROM torrent_media_sources`).all()) {
      torrentMediaPublicById.set(row.id, row);
    }
    torrentMediaSourceCacheRefreshedAt = Date.now();
  }
  return torrentMediaPublicById.get(id) || null;
}

function torrentSubtitleTracks(id) {
  let metadata = {};
  try { metadata = JSON.parse(database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value || '{}'); } catch {}
  const tracks = Array.isArray(metadata?.torrent?.subtitleTracks) ? metadata.torrent.subtitleTracks : [];
  return tracks.flatMap((track, index) => {
    const number = index + 1;
    const expectedFileName = `${id}.subtitle-${number}.vtt`;
    if (track?.number !== number || track.fileName !== expectedFileName) return [];
    return [{
      number,
      kind: 'subtitles',
      label: String(track.title || track.language || `Subtitle ${number}`).slice(0, 120),
      language: String(track.language || '').slice(0, 35),
      src: `/api/videos/${id}/subtitles/${number}`
    }];
  });
}

function videoSourceProvider(id) {
  const external = externalMediaSource(id);
  if (external) return external.provider || 'x';
  return database.prepare('SELECT 1 FROM torrent_media_sources WHERE video_id = ?').get(id) ? 'torrent' : 'youtube';
}

function isYouTubeMediaSource(id) {
  return videoSourceProvider(id) === 'youtube';
}

function unavailableCommentsForSource(id) {
  const provider = videoSourceProvider(id);
  const message = provider === 'torrent'
    ? 'Comments are not available for locally imported torrent media.'
    : provider === 'x'
      ? 'Open the original X post in your browser with the YourTube extension active to capture its loaded replies.'
      : 'Comments are not available for this media source.';
  return { status: 'unavailable', comments: [], message, updatedAt: '', channel: '', channelStatus: 'unavailable' };
}

function parseXStatusUrl(value) {
  try {
    const url = new URL(String(value || ''));
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || !['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(host)) return null;
    let match = url.pathname.match(/^\/@?[\p{L}\p{N}._-]{1,100}\/status\/(\d+)(?:\/video\/\d+)?\/?$/u);
    if (!match) match = url.pathname.match(/^\/i\/(?:web\/)?status\/(\d+)(?:\/video\/\d+)?\/?$/);
    if (!match || match[1].length > 40) return null;
    const sourceId = match[1];
    const handleMatch = url.pathname.match(/^\/(@?[\p{L}\p{N}._-]{1,100})\/status\//u);
    const handle = handleMatch && handleMatch[1].replace(/^@/, '').toLowerCase() !== 'i'
      ? handleMatch[1].replace(/^@/, '') : '';
    return { sourceId, handle, sourceUrl: handle
      ? `https://x.com/${encodeURIComponent(handle)}/status/${sourceId}`
      : `https://x.com/i/web/status/${sourceId}` };
  } catch { return null; }
}

function parseYahooVideoUrl(value, sourceId = '') {
  try {
    const url = new URL(String(value || ''));
    const isYahooHost = url.hostname === 'yahoo.com' || url.hostname.endsWith('.yahoo.com');
    const videoPage = /^\/videos?\/.+\d(?:-[a-z]+)?\.html$/i.test(url.pathname);
    const articlePage = url.hostname === 'finance.yahoo.com'
      && /^\/(?:markets\/[^/]+\/articles|news)\/[^/]+\.html$/i.test(url.pathname)
      && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(String(sourceId || ''));
    if (url.protocol !== 'https:' || !isYahooHost || (!videoPage && !articlePage)) return null;
    const id = String(sourceId || url.pathname.split('/').pop().replace(/\.html$/i, '')).trim();
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(id)) return null;
    // Normalize Yahoo's embed wrapper back to the durable video page. The
    // embed URL can return 404 from yt-dlp even while the page URL is valid.
    if (videoPage && url.searchParams.get('format')?.toLowerCase() === 'embed') url.searchParams.delete('format');
    return { sourceId: id, sourceUrl: url.href };
  } catch { return null; }
}

function externalLocalVideoId(provider, sourceId) {
  const existing = database.prepare('SELECT video_id AS id FROM external_media_sources WHERE provider = ? AND source_id = ?').get(provider, sourceId);
  if (existing) return existing.id;
  for (let collision = 0; collision < 100; collision += 1) {
    const candidate = createHash('sha256').update(`${provider}:${sourceId}${collision ? `:${collision}` : ''}`).digest('base64url').slice(0, 11);
    const source = database.prepare('SELECT provider, source_id AS sourceId FROM external_media_sources WHERE video_id = ?').get(candidate);
    if (source?.provider === provider && source.sourceId === sourceId) return candidate;
    if (!source && !database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(candidate)) return candidate;
  }
  throw new Error('Could not assign a stable local ID because of repeated ID collisions.');
}

function recordExternalExtractorId(id, extractorId) {
  const source = externalMediaSource(id);
  if (!source || !extractorId) return;
  const issues = source.issues.filter(issue => issue?.code !== 'extractor-id-differs');
  if (source.provider === 'x' && String(extractorId) !== String(source.sourceId)) {
    issues.push({
      code: 'extractor-id-differs',
      message: `The downloader reported media ID ${String(extractorId).slice(0, 100)}, which differs from X post ID ${source.sourceId}.`,
      mitigation: `The post URL remains the source of truth; the media is stored under YourTube ID ${id} and linked to both identifiers.`
    });
  }
  database.prepare(`UPDATE external_media_sources SET extractor_id = ?, issues_json = ?, updated_at = ? WHERE video_id = ?`)
    .run(String(extractorId).slice(0, 100), JSON.stringify(issues), new Date().toISOString(), id);
  externalMediaPublicById.set(id, { ...source, extractorId: String(extractorId).slice(0, 100), issues });
}

function persistExternalDownloadMetadata(id, fields = {}) {
  const source = externalMediaSource(id);
  if (!source || !Object.values(fields).some(value => value !== null && value !== undefined && value !== '')) return false;
  const text = (key, limit = 20_000) => typeof fields[key] === 'string' ? fields[key].trim().slice(0, limit) : '';
  const number = key => Number.isFinite(Number(fields[key])) && Number(fields[key]) > 0 ? Number(fields[key]) : null;
  const title = text('title', 500);
  const author = text('channel', 200) || text('uploader', 200);
  const thumbnail = safeImage(text('thumbnail', 2048)) || (Array.isArray(fields.thumbnails)
    ? [...fields.thumbnails].sort((a, b) => (Number(b?.width) || 0) * (Number(b?.height) || 0) - (Number(a?.width) || 0) * (Number(a?.height) || 0))
      .map(item => safeImage(item?.url)).find(Boolean) || '' : '');
  const avatar = safeImage(text('avatar', 2048));
  const duration = number('duration');
  const metadataSource = text('metadataSource', 80) || 'yt-dlp';
  const current = database.prepare('SELECT title, channel FROM videos WHERE video_id = ?').get(id);
  if (!current) return false;
  const provider = source.provider || 'x';
  const providerLabel = provider === 'yahoo' ? 'Yahoo' : 'X';
  const fallbackTitle = provider === 'yahoo' ? /^Yahoo video(?:\s|$)/i : /^X video(?:\s|$)/i;
  const fallbackAuthor = provider === 'yahoo' ? /^Yahoo Finance$/i : /^X creator unavailable$/i;

  if (title && fallbackTitle.test(String(current.title || '').trim())) {
    database.prepare('UPDATE videos SET title = ? WHERE video_id = ?').run(title, id);
  }
  const externalHandle = source.sourceUrl.match(/x\.com\/([^/]+)\/status\//i)?.[1] || '';
  if (author && (!String(current.channel || '').trim() || fallbackAuthor.test(current.channel)
      || externalHandle && String(current.channel).trim().toLowerCase() === `@${externalHandle}`.toLowerCase())) {
    database.prepare('UPDATE videos SET channel = ? WHERE video_id = ?').run(author, id);
  }

  const info = {
    id,
    title,
    uploader: text('uploader', 500) || author,
    channel: author,
    thumbnail: isAllowedExternalImageSource(thumbnail) ? thumbnail : '',
    uploader_thumbnail: isAllowedExternalImageSource(avatar) ? avatar : '',
    duration,
    upload_date: text('uploadDate', 40),
    timestamp: number('timestamp'),
    description: text('description'),
    view_count: number('viewCount'),
    like_count: number('likeCount'),
    comment_count: number('commentCount'),
    channel_follower_count: number('followerCount'),
    webpage_url: source.sourceUrl,
    original_url: source.sourceUrl,
    extractor: text('extractor', 100) || providerLabel,
    extractor_key: text('extractorKey', 100) || providerLabel,
    metadata_source: metadataSource,
    extractorMetadataCaptured: true
  };
  saveVideoMetadataFromInfo(id, info);

  let metadata = {};
  try { metadata = JSON.parse(database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value || '{}'); } catch {}
  metadata.externalAcquisition = {
    ...(metadata.externalAcquisition || {}),
    provider, sourceId: source.sourceId, sourceUrl: source.sourceUrl,
    extractorId: source.extractorId || '', uploaderId: text('uploaderId', 300), uploaderUrl: text('uploaderUrl', 2048),
    capturedAt: new Date().toISOString(), metadataSource
  };
  database.prepare('UPDATE video_metadata SET metadata_json = ?, updated_at = ? WHERE video_id = ?')
    .run(JSON.stringify(metadata), new Date().toISOString(), id);

  const fulfilled = new Set();
  if (title) fulfilled.add('title-missing');
  if (author) fulfilled.add('author-missing');
  if (thumbnail) fulfilled.add('thumbnail-missing');
  if (avatar) fulfilled.add('avatar-missing');
  if (duration) fulfilled.add('duration-pending');
  if (fulfilled.size) {
    const issues = source.issues.filter(issue => !fulfilled.has(issue?.code));
    if (issues.length !== source.issues.length) {
      database.prepare('UPDATE external_media_sources SET issues_json = ?, updated_at = ? WHERE video_id = ?')
        .run(JSON.stringify(issues), new Date().toISOString(), id);
      externalMediaPublicById.set(id, { ...source, issues });
    }
  }
  return true;
}

function externalMetadataNeedsRefresh(id) {
  const source = externalMediaSource(id);
  if (!source) return false;
  let metadata = {};
  try { metadata = JSON.parse(database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value || '{}'); } catch {}
  if (metadata.extractorMetadataCaptured) return false;
  if (source.provider === 'yahoo' && metadata.sourceProvider === 'yahoo' && metadata.metadataSource === 'browser-page') return false;
  const video = database.prepare('SELECT title, channel, thumbnail, duration FROM videos WHERE video_id = ?').get(id);
  if (!video) return true;
  const handle = source.sourceUrl.match(/x\.com\/([^/]+)\/status\//i)?.[1] || '';
  const fallbackTitle = source.provider === 'yahoo' ? /^Yahoo video(?:\s|$)/i : /^X video(?:\s|$)/i;
  const fallbackAuthor = source.provider === 'yahoo' ? /^(?:Yahoo Finance|channel unavailable)$/i : /^(?:X creator unavailable|channel unavailable)$/i;
  return !String(video.title || '').trim() || fallbackTitle.test(String(video.title || '').trim())
    || !String(video.channel || '').trim() || fallbackAuthor.test(String(video.channel || '').trim())
    || Boolean(handle && String(video.channel).trim().toLowerCase() === `@${handle}`.toLowerCase())
    || !String(video.thumbnail || '').trim() || !String(video.duration || '').trim();
}

function readExternalMetadataJson(id) {
  const source = externalMediaSource(id);
  if (!source) return Promise.reject(new Error('The external source mapping is missing.'));
  const providerLabel = source.provider === 'yahoo' ? 'Yahoo' : 'X';
  return new Promise((resolve, reject) => {
    const child = spawnTracked(process.env.YT_DLP_PATH || 'yt-dlp', [
      '--ignore-config', '--no-cookies', '--no-playlist', '--no-warnings', '--no-progress',
      '--skip-download', '--dump-single-json', '--socket-timeout', '20', '--retries', '1', source.sourceUrl
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error(`${providerLabel} metadata lookup timed out; it will retry later.`));
    }, 45_000);
    timer.unref();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout = `${stdout}${chunk}`.slice(-8_000_000); });
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-8_000); });
    child.once('error', error => finish(new Error(error.code === 'ENOENT' ? 'yt-dlp is not installed or not available on PATH.' : `Could not start the ${providerLabel} metadata lookup.`)));
    child.once('close', code => {
      if (serverShuttingDown) return finish(new Error('Metadata lookup paused during server shutdown; it will resume later.'));
      if (code !== 0) return finish(new Error(stderr.trim().slice(-1200) || `yt-dlp metadata lookup exited with code ${code}.`));
      try {
        const output = stdout.trim();
        const firstObject = output.indexOf('{');
        const lastObject = output.lastIndexOf('}');
        if (firstObject < 0 || lastObject < firstObject) throw new Error(`yt-dlp returned no metadata object for this ${providerLabel} video.`);
        finish(null, JSON.parse(output.slice(firstObject, lastObject + 1)));
      } catch (error) { finish(error); }
    });
  });
}

function persistExternalInfoJson(id, info) {
  if (!info || typeof info !== 'object') return false;
  const thumbnails = Array.isArray(info.thumbnails) ? info.thumbnails : [];
  return persistExternalDownloadMetadata(id, {
    title: info.title,
    uploader: info.uploader,
    channel: info.channel,
    uploaderId: info.uploader_id,
    uploaderUrl: info.uploader_url || info.channel_url,
    thumbnail: info.thumbnail,
    thumbnails,
    avatar: info.channel_thumbnail || info.uploader_thumbnail || info.channel_avatar || info.uploader_avatar,
    duration: info.duration,
    uploadDate: info.upload_date,
    timestamp: info.timestamp,
    description: info.description,
    viewCount: info.view_count,
    likeCount: info.like_count,
    commentCount: info.comment_count,
    followerCount: info.channel_follower_count,
    extractor: info.extractor,
    extractorKey: info.extractor_key
  });
}

function externalIssue(code, message, mitigation) {
  return { code, message: String(message).slice(0, 300), mitigation: String(mitigation).slice(0, 300) };
}

async function queueYahooMediaCapture(body, { metadataOnly = false } = {}) {
  const parsed = parseYahooVideoUrl(body.sourceUrl, body.sourceId);
  if (!parsed) throw new Error('Open a Yahoo video page with a playable video, then use its YourTube download control.');
  const cleanText = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const suppliedTitle = cleanText(body.title).slice(0, 500);
  const authorName = cleanText(body.authorName).slice(0, 200);
  const publishedAge = cleanText(body.publishedAge).slice(0, 100);
  const validYahooImage = value => {
    const source = safeImage(value);
    return source && isAllowedYahooImageSource(source) ? source : '';
  };
  const id = externalLocalVideoId('yahoo', parsed.sourceId);
  const priorSource = database.prepare('SELECT video_id AS id FROM external_media_sources WHERE provider = ? AND source_id = ?').get('yahoo', parsed.sourceId);
  const existingVideo = database.prepare('SELECT title, channel, thumbnail, avatar, duration FROM videos WHERE video_id = ?').get(id);
  const priorTitle = String(existingVideo?.title || '').trim();
  const priorAuthor = String(existingVideo?.channel || '').trim();
  const title = suppliedTitle || (priorTitle && !/^Yahoo video(?:\s|$)/i.test(priorTitle) ? priorTitle : `Yahoo video · ${parsed.sourceId}`);
  const author = authorName || (priorAuthor && !/^Yahoo Finance$/i.test(priorAuthor) ? priorAuthor : 'Yahoo Finance');
  const thumbnail = validYahooImage(body.thumbnail) || String(existingVideo?.thumbnail || '').trim();
  const durationSeconds = Math.max(0, Math.min(24 * 60 * 60, Number(body.durationSeconds) || 0));
  const duration = durationSeconds > 0 ? formatDurationSeconds(durationSeconds) : String(existingVideo?.duration || '').trim();
  let previousMetadata = {};
  try { previousMetadata = JSON.parse(database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value || '{}'); } catch {}
  const description = cleanText(body.description).slice(0, 5000);
  const uploadDate = cleanText(body.uploadDate).slice(0, 40);
  const metadataAddsInformation = !priorSource?.id
    || suppliedTitle && suppliedTitle !== String(previousMetadata.sourceTitle || priorTitle)
    || authorName && authorName !== String(previousMetadata.sourceAuthor || priorAuthor)
    || description && description !== String(previousMetadata.sourceDescription || '')
    || publishedAge && publishedAge !== String(previousMetadata.sourcePublishedAge || '')
    || uploadDate && uploadDate !== String(previousMetadata.sourcePublishedAt || '')
    || validYahooImage(body.thumbnail) && !String(existingVideo?.thumbnail || '').trim()
    || durationSeconds > 0 && !String(existingVideo?.duration || '').trim();
  if (metadataOnly && priorSource?.id && !metadataAddsInformation) {
    return { id: priorSource.id, provider: 'yahoo', sourceId: parsed.sourceId, sourceUrl: parsed.sourceUrl,
      duplicate: true, metadataOnly: true, message: 'This Yahoo video was already captured; no duplicate update was needed.' };
  }
  const now = new Date().toISOString();
  const issues = [externalIssue('id-mapping', `Yahoo video ID ${parsed.sourceId} is mapped to YourTube ID ${id}.`, 'The Yahoo source link is stored separately; local media filenames, playback, and checksums use the stable YourTube ID.')];
  if (!suppliedTitle) issues.push(externalIssue('title-missing', 'Yahoo did not expose a video title in its page metadata.', 'A fallback title was saved; yt-dlp metadata can fill it later without changing the media ID.'));
  if (!authorName) issues.push(externalIssue('author-missing', 'Yahoo did not expose a distinct video publisher name.', 'Yahoo Finance is used as the source label until yt-dlp or page metadata provides a publisher.'));
  if (!thumbnail) issues.push(externalIssue('thumbnail-missing', 'No supported Yahoo video thumbnail was available.', 'The local media remains playable and the card uses YourTube’s placeholder.'));
  if (!duration) issues.push(externalIssue('duration-pending', 'Yahoo page metadata did not include the video duration.', 'YourTube will probe the finished local media file.'));

  database.exec('BEGIN IMMEDIATE');
  try {
    upsertVideo.run(id, parsed.sourceUrl, title, author, '', '', thumbnail, '', duration,
      'Captured from Yahoo Finance by the YourTube browser extension.', 'normal', 'search', 'finance', 0, now, now);
    const publication = cleanPublishedAt(uploadDate, 'exact');
    saveVideoPublication(id, { publishedAt: publication.publishedAt, publishedAtPrecision: publication.precision, publishedAge });
    database.prepare(`INSERT INTO video_provisions (video_id, category, first_seen, last_seen) VALUES (?, 'external', ?, ?)
      ON CONFLICT(video_id, category) DO UPDATE SET last_seen = excluded.last_seen`).run(id, now, now);
    recordVideoProvenance(id, { sourceType: 'external', sourceKey: `yahoo:${parsed.sourceId}`, sourceLabel: 'Yahoo Finance', sourceUrl: parsed.sourceUrl }, now,
      { sourceType: 'external', sourceKey: `yahoo:${parsed.sourceId}`, sourceLabel: 'Yahoo Finance', sourceUrl: parsed.sourceUrl });
    database.prepare(`INSERT INTO external_media_sources (video_id, provider, source_id, source_url, extractor_id, issues_json, created_at, updated_at)
      VALUES (?, 'yahoo', ?, ?, '', ?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET source_url = excluded.source_url, issues_json = excluded.issues_json, updated_at = excluded.updated_at`)
      .run(id, parsed.sourceId, parsed.sourceUrl, JSON.stringify(issues), now, now);
    const metadata = {
      ...previousMetadata,
      sourceProvider: 'yahoo', sourceId: parsed.sourceId, sourceUrl: parsed.sourceUrl,
      sourceTitle: suppliedTitle || previousMetadata.sourceTitle || title,
      sourceAuthor: authorName || previousMetadata.sourceAuthor || author,
      sourceDescription: description || previousMetadata.sourceDescription || '',
      sourcePublishedAt: uploadDate || previousMetadata.sourcePublishedAt || '',
      sourcePublishedAge: publishedAge || previousMetadata.sourcePublishedAge || '',
      sourceCapturedAt: body.title || body.authorName || body.description || publishedAge ? now : previousMetadata.sourceCapturedAt || now,
      metadataSource: previousMetadata.extractorMetadataCaptured ? 'yt-dlp' : 'browser-page',
      idMapping: { sourceId: parsed.sourceId, localId: id },
      issues
    };
    // Yahoo stream URLs are short-lived and must be resolved by yt-dlp from
    // the canonical page on every acquisition. Older captures stored a
    // guessed HLS URL here; remove it so it cannot be mistaken for provenance.
    delete metadata.sourceContentUrl;
    database.prepare(`INSERT INTO video_metadata (video_id, metadata_json, local_assets_json, updated_at) VALUES (?, ?, '[]', ?)
      ON CONFLICT(video_id) DO UPDATE SET metadata_json = excluded.metadata_json, updated_at = excluded.updated_at`)
      .run(id, JSON.stringify(metadata), now);
    database.prepare(`INSERT OR IGNORE INTO video_comments (video_id, status, comments_json, message, updated_at)
      VALUES (?, 'unavailable', '[]', 'Yahoo comments are not captured by this acquisition flow.', ?)`).run(id, now);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  externalMediaPublicById.set(id, { provider: 'yahoo', sourceId: parsed.sourceId, sourceUrl: parsed.sourceUrl, extractorId: '', issues });

  if (metadataOnly) {
    return { id, provider: 'yahoo', sourceId: parsed.sourceId, sourceUrl: parsed.sourceUrl, issues, metadataOnly: true, updated: Boolean(priorSource?.id) };
  }

  if (getStoredMediaPath(id)) {
    const current = database.prepare('SELECT status FROM downloads WHERE video_id = ?').get(id);
    if (current?.status !== 'ready' || !hasSavedIntegrityChecksum(id)) await beginDownload(id);
  } else {
    const retry = database.prepare('SELECT status FROM download_retry_queue WHERE video_id = ?').get(id);
    if (!retry || !['pending', 'running', 'waiting-live', 'paused', 'paused-offline', 'paused-limit', 'exhausted'].includes(retry.status)) {
      saveDownload(id, 'error', 'Queued from Yahoo in the browser.', 0, 'Waiting in download queue');
      database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
        VALUES (?, 0, 'pending', ?, 'Queued from Yahoo in the browser.', ?)
        ON CONFLICT(video_id) DO UPDATE SET attempts = 0, status = 'pending', next_retry_at = excluded.next_retry_at,
          last_error = excluded.last_error, updated_at = excluded.updated_at`).run(id, now, now);
      await runDownloadRetries();
    } else if (retry.status === 'pending' && !jobs.has(id) && !metadataOnly) {
      database.prepare(`UPDATE download_retry_queue SET next_retry_at = ?, last_error = ?, updated_at = ? WHERE video_id = ? AND status = 'pending'`)
        .run(now, 'Download requested again from the open Yahoo video page.', now, id);
      await runDownloadRetries();
    }
  }
  const download = getDownload(id) || { status: 'error', message: 'The download queue did not create a status record.' };
  if (download.status === 'ready' && externalMetadataNeedsRefresh(id)) {
    updateDownloadedMetadata(id, 'pending', 'queued', 'Refreshing Yahoo metadata from yt-dlp for this existing local file.', { attempts: 0, nextAttemptAt: '' });
    setTimeout(() => runDownloadedMetadataQueue().catch(error => console.warn('[download-metadata] Yahoo refresh:', error.message || error)), 0).unref();
  }
  return { id, provider: 'yahoo', sourceId: parsed.sourceId, sourceUrl: parsed.sourceUrl, issues, download };
}

function updateExternalMediaIssues(id, additions = []) {
  const source = externalMediaSource(id);
  if (!source) return null;
  const issuesByCode = new Map(source.issues.map(issue => [issue?.code, issue]).filter(([code]) => code));
  for (const issue of additions) if (issue?.code && !issuesByCode.has(issue.code)) issuesByCode.set(issue.code, issue);
  const issues = [...issuesByCode.values()];
  database.prepare('UPDATE external_media_sources SET issues_json = ?, updated_at = ? WHERE video_id = ?')
    .run(JSON.stringify(issues), new Date().toISOString(), id);
  const updated = { ...source, issues };
  externalMediaPublicById.set(id, updated);
  return updated;
}

function finalizeStalledCaptures() {
  const now = new Date().toISOString();
  const staleBefore = new Date(Date.now() - backgroundCaptureStaleMs).toISOString();
  const channelMessage = 'Capture timed out after five minutes without extension progress. Captured videos remain saved; revisit the channel to retry.';
  const searchMessage = 'Search capture timed out after five minutes without new results. Captured results remain saved; run the search again to continue.';
  const stalledSections = database.prepare(`UPDATE channel_captures
    SET status = 'stale', phase = 'stalled', message = ?, updated_at = ?
    WHERE status IN ('opening', 'collecting') AND updated_at <= ?`).run(channelMessage, now, staleBefore).changes;
  const orphanedSections = database.prepare(`UPDATE channel_captures AS queued
    SET status = 'stale', phase = 'stalled', message = ?, updated_at = ?
    WHERE status = 'queued' AND updated_at <= ? AND NOT EXISTS (
      SELECT 1 FROM channel_captures AS active
      WHERE active.channel_key = queued.channel_key
        AND active.status IN ('opening', 'collecting') AND active.updated_at > ?
    )`).run(channelMessage, now, staleBefore, staleBefore).changes;
  const stalledSearches = database.prepare(`UPDATE search_sessions
    SET status = 'stale', updated_at = ? WHERE status = 'collecting' AND updated_at <= ?`).run(now, staleBefore).changes;
  return { channel: stalledSections + orphanedSections, searches: stalledSearches };
}

function excludeAcquisitionVideo(id, reason, audit = {}) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(id || '')) || !acquisitionExclusionReasons.has(reason)) return false;
  const now = new Date().toISOString();
  const dependentTables = [
    'channel_items', 'playlist_items', 'playback_queue', 'search_results',
    'search_history_results', 'search_history_clicks', 'video_provisions', 'video_provenance',
    'video_duration_lookups', 'video_metadata', 'video_thumbnail_assets', 'video_comments', 'comment_backfill_queue', 'video_progress',
    'video_views', 'video_preferences', 'download_metadata', 'download_retry_queue',
    'playlist_download_queue', 'extension_duration_baseline', 'downloads'
  ];
  const ownsTransaction = !database.isTransaction;
  if (ownsTransaction) database.exec('BEGIN IMMEDIATE');
  let removedRelatedRows = 0;
  let removedVideoRecord = false;
  try {
    const previousExclusion = database.prepare('SELECT reason, excluded_at AS excludedAt FROM acquisition_exclusions WHERE video_id = ?').get(id);
    database.prepare(`INSERT INTO acquisition_exclusions (video_id, reason, excluded_at) VALUES (?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET reason = excluded.reason, excluded_at = MIN(acquisition_exclusions.excluded_at, excluded.excluded_at)`)
      .run(id, reason, now);

    const activeJob = jobs.get(id);
    if (activeJob?.process && activeJob.process.exitCode === null && activeJob.process.signalCode === null) {
      activeJob.acquisitionExclusionReason = reason;
      activeJob.acquisitionExclusionAudit = audit;
      activeJob.discardRequested = true;
      recordSystemAction({
        action: 'acquisition.exclusion_requested', entityType: 'video', entityId: id,
        outcome: 'pending-download-stop', reasonCode: reason,
        sourceComponent: audit.sourceComponent || 'acquisition-policy',
        ruleId: audit.ruleId || '', evidence: audit.evidence || '',
        details: { activeDownload: true, wasAlreadyExcluded: Boolean(previousExclusion), auditDetails: audit.details || {} }
      });
      if (ownsTransaction) database.exec('COMMIT');
      activeJob.process.kill('SIGTERM');
      return true;
    }

    const existingSnapshot = database.prepare('SELECT metadata_json FROM excluded_acquisition_metadata WHERE video_id = ?').get(id);
    const hasActiveMetadata = Boolean(database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id));
    if (hasActiveMetadata && (!existingSnapshot || existingSnapshot.metadata_json === '{}')) {
      const snapshot = {
        video: database.prepare('SELECT * FROM videos WHERE video_id = ?').get(id) || null,
        related: Object.fromEntries(dependentTables.map(table => [table, database.prepare(`SELECT * FROM ${table} WHERE video_id = ?`).all(id)]))
      };
      database.prepare(`INSERT INTO excluded_acquisition_metadata (video_id, metadata_json, saved_at) VALUES (?, ?, ?)
        ON CONFLICT(video_id) DO UPDATE SET metadata_json = excluded.metadata_json, saved_at = excluded.saved_at`)
        .run(id, JSON.stringify(snapshot), now);
    }
    for (const table of dependentTables) removedRelatedRows += database.prepare(`DELETE FROM ${table} WHERE video_id = ?`).run(id).changes;
    removedVideoRecord = Boolean(database.prepare('DELETE FROM videos WHERE video_id = ?').run(id).changes);
    recordSystemAction({
      action: 'acquisition.excluded', entityType: 'video', entityId: id,
      outcome: 'excluded-and-cleaned', reasonCode: reason,
      sourceComponent: audit.sourceComponent || 'acquisition-policy',
      ruleId: audit.ruleId || '', evidence: audit.evidence || '',
      details: {
        wasAlreadyExcluded: Boolean(previousExclusion), previousReason: previousExclusion?.reason || '',
        removedVideoRecord, removedRelatedRows,
        snapshotSaved: Boolean(hasActiveMetadata && (!existingSnapshot || existingSnapshot.metadata_json === '{}')),
        auditDetails: audit.details || {}
      }
    });
    if (ownsTransaction) database.exec('COMMIT');
  } catch (error) {
    if (ownsTransaction) database.exec('ROLLBACK');
    throw error;
  }
  void discardDownloadFiles(id).catch(error => console.error(`Could not clear excluded media for ${id}:`, error));
  return true;
}

function restoreAcquisitionExclusion(id, { actor = 'user', reasonCode = 'manual-review' } = {}) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(id || ''))) throw new Error('A valid YouTube video ID is required.');
  const exclusion = database.prepare('SELECT reason, excluded_at AS excludedAt FROM acquisition_exclusions WHERE video_id = ?').get(id);
  if (!exclusion) return { restored: false, alreadyAvailable: Boolean(database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id)) };

  const allowedTables = [
    'channel_items', 'playlist_items', 'playback_queue', 'search_results',
    'search_history_results', 'search_history_clicks', 'video_provisions', 'video_provenance',
    'video_duration_lookups', 'video_metadata', 'video_thumbnail_assets', 'video_comments', 'comment_backfill_queue', 'video_progress',
    'video_views', 'video_preferences', 'download_metadata', 'download_retry_queue',
    'playlist_download_queue', 'extension_duration_baseline', 'downloads'
  ];
  const ownsTransaction = !database.isTransaction;
  if (ownsTransaction) database.exec('BEGIN IMMEDIATE');
  try {
    const currentExclusion = database.prepare('SELECT reason, excluded_at AS excludedAt FROM acquisition_exclusions WHERE video_id = ?').get(id);
    if (!currentExclusion) {
      if (ownsTransaction) database.exec('COMMIT');
      return { restored: false, alreadyAvailable: Boolean(database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id)) };
    }
    const snapshotRow = database.prepare('SELECT metadata_json FROM excluded_acquisition_metadata WHERE video_id = ?').get(id);
    let snapshot = null;
    try { snapshot = JSON.parse(snapshotRow?.metadata_json || 'null'); } catch {}
    let restoredRows = 0;
    if (snapshot?.video && typeof snapshot.video === 'object') {
      const insertSnapshotRow = (table, row) => {
        const columns = new Set(database.prepare(`PRAGMA table_info("${table}")`).all().map(column => column.name));
        const entries = Object.entries(row).filter(([column]) => columns.has(column));
        if (!entries.length) return 0;
        const quotedColumns = entries.map(([column]) => `"${column}"`).join(', ');
        const placeholders = entries.map(() => '?').join(', ');
        return database.prepare(`INSERT OR IGNORE INTO "${table}" (${quotedColumns}) VALUES (${placeholders})`)
          .run(...entries.map(([, value]) => value)).changes;
      };
      restoredRows += insertSnapshotRow('videos', snapshot.video);
      for (const table of allowedTables) {
        const rows = Array.isArray(snapshot.related?.[table]) ? snapshot.related[table] : [];
        for (const row of rows) if (row && typeof row === 'object') restoredRows += insertSnapshotRow(table, row);
      }
    }
    let createdPlaceholder = false;
    if (!database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id)) {
      const now = new Date().toISOString();
      database.prepare(`INSERT INTO videos
        (video_id, url, title, channel, channel_key, channel_url, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
        VALUES (?, ?, ?, '', '', '', ?, '', '', 'Restored after manual review of an acquisition exclusion.', 'normal', 'search', '', 0, ?, ?)`)
        .run(id, `https://www.youtube.com/watch?v=${id}`, id, `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, now, now);
      database.prepare(`INSERT OR IGNORE INTO video_provisions (video_id, category, first_seen, last_seen) VALUES (?, 'direct', ?, ?)`)
        .run(id, now, now);
      recordVideoProvenance(id, null, now, { sourceType: 'direct-id', sourceKey: id, sourceLabel: 'Restored after exclusion review' });
      createdPlaceholder = true;
    }
    database.prepare('DELETE FROM acquisition_exclusions WHERE video_id = ?').run(id);
    database.prepare('DELETE FROM excluded_acquisition_metadata WHERE video_id = ?').run(id);
    const ledgerEventId = recordSystemAction({
      actor, action: 'acquisition.exclusion_overridden', entityType: 'video', entityId: id,
      outcome: 'restored-to-library', reasonCode,
      sourceComponent: 'manual-review', ruleId: 'user-false-positive-review-v1',
      evidence: 'User reports this is an accessible, normal video; the prior paid-content exclusion was a false positive.',
      details: { previousReason: currentExclusion.reason, previousExcludedAt: currentExclusion.excludedAt, restoredRows, createdPlaceholder }
    });
    if (ownsTransaction) database.exec('COMMIT');
    return { restored: true, createdPlaceholder, restoredRows, ledgerEventId };
  } catch (error) {
    if (ownsTransaction) database.exec('ROLLBACK');
    throw error;
  }
}

function cleanVideo(value, position) {
  if (!value || typeof value !== 'object') return null;
  try {
    const url = new URL(value.url);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (url.protocol !== 'https:' || !['youtube.com', 'm.youtube.com', 'youtu.be'].includes(host)) return null;
    const id = host === 'youtu.be' ? url.pathname.slice(1) : url.searchParams.get('v');
    if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
    const exclusionReason = normalizeAcquisitionExclusionReason(value);
    if (exclusionReason) {
      excludeAcquisitionVideo(id, exclusionReason, {
        sourceComponent: 'extension-metadata',
        ruleId: exclusionReason === 'paid-content' ? 'youtube-paid-card-badge-v2' : 'youtube-movie-card-renderer-v1',
        evidence: sanitizeLedgerText(value.acquisitionExclusionEvidence || `Extension marked this item with exclusion reason ${exclusionReason}.`, 1000),
        details: { title: sanitizeLedgerText(value.title, 240), sourceUrl: sanitizeLedgerText(value.url, 200) }
      });
      return null;
    }
    if (isAcquisitionExcluded(id)) {
      const exclusion = database.prepare('SELECT reason, excluded_at AS excludedAt FROM acquisition_exclusions WHERE video_id = ?').get(id);
      recordSystemAction({
        action: 'acquisition.sync_rejected', entityType: 'video', entityId: id,
        outcome: 'rejected', reasonCode: exclusion?.reason || 'acquisition-excluded',
        sourceComponent: 'extension-sync', ruleId: 'acquisition-exclusion-state-v1',
        evidence: sanitizeLedgerText(value.acquisitionExclusionEvidence || value.title || ''),
        details: { excludedAt: exclusion?.excludedAt || '', incomingTitle: sanitizeLedgerText(value.title, 240) }
      });
      return null;
    }
    const title = String(value.title || '').trim().slice(0, 500);
    if (!title || /^watch$/i.test(title)) return null;
    const channelKey = cleanChannelKey(value.channelKey || value.channelUrl);
    const channel = cleanChannelName(value.channel) || knownChannelName(channelKey);
    return {
      id,
      url: `https://www.youtube.com/watch?v=${id}`,
      title,
      channel,
      channelKey,
      channelUrl: channelKey ? `https://www.youtube.com/${channelKey}` : '',
      thumbnail: safeImage(value.thumbnail),
      avatar: safeImage(value.avatar),
      duration: cleanDurationLabel(value.duration),
      meta: String(value.meta || '').slice(0, 200),
      publishedAt: cleanPublishedAt(value.publishedAt, value.publishedAtPrecision).publishedAt,
      publishedAtPrecision: cleanPublishedAt(value.publishedAt, value.publishedAtPrecision).precision,
      publishedAge: String(value.publishedAge || '').trim().slice(0, 100),
      kind: value.kind === 'short' ? 'short' : 'normal',
      section: value.section === 'news' ? 'news' : value.section === 'search' ? 'search' : value.section === 'playlist' ? 'playlist' : value.section === 'channel' ? 'channel' : 'home',
      topic: (inferVideoTopic({ topic: value.topic, title, channel, queries: value.topicQuery || value.searchQuery || value.query || '' })?.topic || '').slice(0, 80),
      position: Number.isInteger(value.position) ? Math.max(0, Math.min(value.position, 10000)) : position
    };
  } catch { return null; }
}

const videoProvenanceTypes = new Set(['homepage', 'homepage-section', 'search', 'channel', 'playlist', 'shorts', 'watch', 'youtube-page', 'direct-id', 'media-folder', 'external', 'torrent']);
const saveVideoProvenance = database.prepare(`INSERT INTO video_provenance
  (video_id, source_type, source_key, source_label, source_url, first_seen, last_seen, observations)
  VALUES (?, ?, ?, ?, ?, ?, ?, 1)
  ON CONFLICT(video_id, source_type, source_key) DO UPDATE SET
    source_label = CASE WHEN excluded.source_label <> '' THEN excluded.source_label ELSE video_provenance.source_label END,
    source_url = CASE WHEN excluded.source_url <> '' THEN excluded.source_url ELSE video_provenance.source_url END,
    last_seen = excluded.last_seen,
    observations = video_provenance.observations + 1`);

function recordVideoProvenance(videoId, rawContext, seenAt, fallback = {}) {
  const context = rawContext && typeof rawContext === 'object' ? rawContext : {};
  const fallbackType = videoProvenanceTypes.has(fallback.sourceType) ? fallback.sourceType : 'youtube-page';
  const requestedType = String(context.sourceType || '').trim();
  const sourceType = videoProvenanceTypes.has(requestedType) ? requestedType : fallbackType;
  const sourceKey = String(context.sourceKey || fallback.sourceKey || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 240);
  const sourceLabel = String(context.sourceLabel || fallback.sourceLabel || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  let sourceUrl = '';
  try {
    const url = new URL(String(context.sourceUrl || fallback.sourceUrl || ''));
    if (url.protocol === 'https:' && ['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname.toLowerCase())) {
      sourceUrl = `https://www.youtube.com${url.pathname.slice(0, 300)}`;
      if (sourceType === 'playlist') {
        const listId = url.searchParams.get('list') || (sourceKey && !sourceKey.includes(':') ? sourceKey : '');
        if (listId && /^[A-Za-z0-9_-]{5,120}$/.test(listId)) sourceUrl += `?list=${encodeURIComponent(listId)}`;
      }
    } else if (sourceType === 'external' && url.protocol === 'https:' && ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname.toLowerCase()) && /\/status\/\d+/.test(url.pathname)) {
      sourceUrl = `https://x.com${url.pathname.slice(0, 300)}`;
    }
  } catch {}
  const labels = {
    homepage: 'YouTube homepage', 'homepage-section': 'YouTube homepage section', search: 'YouTube search',
    channel: 'YouTube channel', playlist: 'YouTube playlist', shorts: 'YouTube Shorts feed',
    watch: 'YouTube watch page', 'youtube-page': 'YouTube page', 'direct-id': 'Direct video ID', 'media-folder': 'Media folder', external: 'X post'
  };
  saveVideoProvenance.run(videoId, sourceType, sourceKey, sourceLabel || labels[sourceType], sourceUrl, seenAt, seenAt);
}

function backfillVideoProvenance() {
  const marker = 'video_provenance_backfill_v1';
  if (database.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?').get(marker)) return;
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec(`INSERT OR IGNORE INTO video_provenance
      (video_id, source_type, source_key, source_label, source_url, first_seen, last_seen, observations)
      SELECT video_id,
        CASE category WHEN 'other' THEN 'youtube-page' WHEN 'direct' THEN 'direct-id' ELSE category END,
        '',
        CASE category WHEN 'homepage' THEN 'YouTube homepage' WHEN 'other' THEN 'YouTube page'
          WHEN 'direct' THEN 'Direct video ID' WHEN 'media-folder' THEN 'Media folder'
          WHEN 'search' THEN 'YouTube search' WHEN 'playlist' THEN 'YouTube playlist' ELSE 'YouTube page' END,
        '', first_seen, last_seen, 1 FROM video_provisions;

      INSERT OR IGNORE INTO video_provenance
        (video_id, source_type, source_key, source_label, source_url, first_seen, last_seen, observations)
      SELECT ci.video_id, 'channel', ci.channel_key || ':' || ci.tab_key,
        'Channel · ' || COALESCE(NULLIF(ch.name, ''), ci.channel_key) || ' · ' ||
          CASE ci.tab_key WHEN 'home' THEN 'Home' WHEN 'shorts' THEN 'Shorts' WHEN 'streams' THEN 'Live'
            WHEN 'playlists' THEN 'Playlists' WHEN 'community' THEN 'Community' ELSE 'Videos' END,
        COALESCE(ch.channel_url, ''), MIN(ci.added_at), MAX(ci.added_at), COUNT(*)
      FROM channel_items ci LEFT JOIN channels ch ON ch.channel_key = ci.channel_key
      GROUP BY ci.video_id, ci.channel_key, ci.tab_key;

      INSERT OR IGNORE INTO video_provenance
        (video_id, source_type, source_key, source_label, source_url, first_seen, last_seen, observations)
      SELECT hp.video_id, 'homepage-section', hp.section_key, 'Homepage · ' || hs.title,
        'https://www.youtube.com/', MIN(hc.first_seen), MAX(hc.last_seen), COUNT(*)
      FROM homepage_placements hp JOIN homepage_sections hs ON hs.capture_id = hp.capture_id AND hs.section_key = hp.section_key
      JOIN homepage_captures hc ON hc.capture_id = hp.capture_id
      GROUP BY hp.video_id, hp.section_key, hs.title;

      INSERT OR IGNORE INTO video_provenance
        (video_id, source_type, source_key, source_label, source_url, first_seen, last_seen, observations)
      SELECT cv.video_id, 'homepage-section', 'category:' || cv.category_key, 'Homepage category · ' || hc.title,
        'https://www.youtube.com/', MIN(cv.first_seen), MAX(cv.last_seen), COUNT(*)
      FROM homepage_category_videos cv JOIN homepage_categories hc ON hc.category_key = cv.category_key
      GROUP BY cv.video_id, cv.category_key, hc.title;

      INSERT OR IGNORE INTO video_provenance
        (video_id, source_type, source_key, source_label, source_url, first_seen, last_seen, observations)
      SELECT sr.video_id, 'search', ss.search_id, 'YouTube search · ' || ss.query,
        'https://www.youtube.com/results', ss.updated_at, ss.updated_at, 1
      FROM search_results sr JOIN search_sessions ss ON ss.search_id = sr.search_id;

      INSERT OR IGNORE INTO video_provenance
        (video_id, source_type, source_key, source_label, source_url, first_seen, last_seen, observations)
      SELECT pi.video_id, 'playlist', p.playlist_id, 'YouTube playlist · ' || p.title,
        'https://www.youtube.com/playlist?list=' || p.playlist_id, MIN(pi.added_at), MAX(pi.added_at), COUNT(*)
      FROM playlist_items pi JOIN playlists p ON p.playlist_id = pi.playlist_id
      WHERE p.source = 'youtube'
      GROUP BY pi.video_id, p.playlist_id, p.title, p.source_url;`);
    database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, '1', ?)`)
      .run(marker, new Date().toISOString());
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

backfillVideoProvenance();

function recordExtensionDuration(extensionVersion, video, category, seenAt) {
  const version = String(extensionVersion || '').trim().slice(0, 40) || 'unknown';
  const hasDuration = video.duration ? 1 : 0;
  database.prepare(`INSERT INTO extension_duration_baseline
    (extension_version, video_id, category, first_seen_at, first_has_duration, last_seen_at, last_has_duration, last_duration, observations)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(extension_version, video_id) DO UPDATE SET
      last_seen_at = excluded.last_seen_at,
      last_has_duration = excluded.last_has_duration,
      last_duration = CASE WHEN excluded.last_has_duration = 1 THEN excluded.last_duration ELSE extension_duration_baseline.last_duration END,
      observations = extension_duration_baseline.observations + 1`)
    .run(version, video.id, category, seenAt, hasDuration, seenAt, hasDuration, video.duration);
}

function cleanSubscription(value, position) {
  if (!value || typeof value !== 'object') return null;
  const name = cleanChannelName(value.name);
  if (!name) return null;
  const channelKey = String(value.key || name.toLowerCase()).slice(0, 240);
  return { key: channelKey, name, avatar: safeImage(value.avatar), position };
}

function cleanPlaylist(value) {
  if (!value || typeof value !== 'object') return null;
  const id = String(value.id || '').trim().slice(0, 160);
  const title = cleanRepeatedLabel(value.title).slice(0, 300);
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(id)) return null;
  const items = (Array.isArray(value.items) ? value.items : []).slice(0, 500)
    .map((item, position) => cleanVideo({ ...item, section: 'playlist' }, position))
    .filter(Boolean);
  if (!title && !items.length) return null;
  const kind = value.kind === 'mix' || /^RD/i.test(id) ? 'mix' : 'playlist';
  const sourceUrl = kind === 'mix'
    ? `https://www.youtube.com/watch?list=${encodeURIComponent(id)}`
    : `https://www.youtube.com/playlist?list=${encodeURIComponent(id)}`;
  const declaredItemCount = Number.isInteger(value.itemCount)
    ? Math.max(items.length, Math.min(100000, value.itemCount))
    : items.length;
  return {
    id,
    title,
    source: 'youtube',
    kind,
    sourceUrl,
    channel: cleanChannelName(value.channel),
    thumbnail: safeImage(value.thumbnail),
    itemCount: declaredItemCount,
    complete: value.complete === true,
    items
  };
}

async function readBody(request, maxCharacters = 2_000_000, { allowEmpty = false } = {}) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > maxCharacters) throw new RangeError('Request too large');
  }
  if (allowEmpty && !body.trim()) return {};
  return JSON.parse(body);
}

function normalizeChannelLabels(value) {
  if (Array.isArray(value)) return value.map(normalizeChannelLabels);
  if (!value || typeof value !== 'object') return value;
  const isChannelRecord = typeof value.channelKey === 'string' && typeof value.name === 'string';
  for (const [key, child] of Object.entries(value)) {
    if (key === 'channel' && typeof child === 'string') value[key] = cleanChannelName(child) || child.trim();
    else if (key === 'name' && isChannelRecord) value[key] = cleanChannelName(child) || child.trim();
    else if (child && typeof child === 'object') value[key] = normalizeChannelLabels(child);
  }
  return value;
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(normalizeChannelLabels(localizeCachedImages(value))));
}

function torrentAcquisitionForHash(acquisition, infoHash) {
  const normalizedHash = String(infoHash || '').toLowerCase();
  const jobsForHash = Array.isArray(acquisition?.jobs) ? acquisition.jobs
    : Array.isArray(acquisition?.activeJobs) ? acquisition.activeJobs : [];
  return jobsForHash.find(job => String(job.infoHash || '').toLowerCase() === normalizedHash)
    || (String(acquisition?.infoHash || '').toLowerCase() === normalizedHash ? acquisition : null);
}

function torrentAcquisitionWorkerForHash(acquisition, infoHash) {
  const normalizedHash = String(infoHash || '').toLowerCase();
  const workers = Array.isArray(acquisition?.activeJobs) ? acquisition.activeJobs : [];
  return workers.find(job => String(job.infoHash || '').toLowerCase() === normalizedHash) || null;
}

function isAllowedYouTubeMediaUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && (parsed.hostname === 'googlevideo.com' || parsed.hostname.endsWith('.googlevideo.com'));
  } catch { return false; }
}

function isAllowedLiveMediaUrl(session, value) {
  if (session?.provider === 'yahoo') {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'https:' && parsed.hostname === 'd1ewctnvcwvvvu.cloudfront.net';
    } catch { return false; }
  }
  return isAllowedYouTubeMediaUrl(value);
}

function readYouTubeLiveInfo(videoId) {
  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  // YouTube Live may expose a single muxed HLS rendition, or separate HLS
  // video and audio renditions. Keep the muxed choice first, then let yt-dlp
  // return a paired HLS selection which we turn into a small HLS master
  // playlist for the browser below.
  const format = [
    'best[protocol^=m3u8_native][vcodec!=none][acodec!=none]',
    'best[protocol^=m3u8][vcodec!=none][acodec!=none]',
    'bestvideo[protocol^=m3u8_native]+bestaudio[protocol^=m3u8_native]',
    'bestvideo[protocol^=m3u8]+bestaudio[protocol^=m3u8]'
  ].join('/');
  return new Promise((resolve, reject) => {
    const child = spawnTracked(process.env.YT_DLP_PATH || 'yt-dlp', [
      '--ignore-config', '--no-cookies', '--no-playlist', '--no-warnings', '--no-progress',
      '--skip-download', '--dump-single-json', '--format', format,
      '--socket-timeout', '15', '--retries', '1', '--extractor-retries', '1', url
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(Object.assign(new Error('YouTube did not confirm the live stream in time.'), { code: 'live_lookup_timeout' }));
    }, 35_000);
    timer.unref();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 16_000_000) {
        child.kill('SIGTERM');
        finish(Object.assign(new Error('YouTube returned too much format data for live playback.'), { code: 'live_info_too_large' }));
      }
    });
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-8000); });
    child.once('error', error => finish(Object.assign(
      new Error(error.code === 'ENOENT' ? 'yt-dlp is unavailable; YourTube cannot open a live broadcast.' : 'Could not start the live stream lookup.'),
      { code: 'live_lookup_failed' }
    )));
    child.once('close', code => {
      if (serverShuttingDown) return finish(Object.assign(new Error('Live playback stopped during server shutdown.'), { code: 'server-shutting-down' }));
      if (code !== 0) {
        const detail = stderr.trim().split(/\r?\n/).filter(Boolean).at(-1)?.replace(/https?:\/\/\S+/g, '[URL]') || '';
        if (/HTTP Error 429|too many requests|rate.?limit/i.test(stderr)) reportYouTubeRateLimit('YouTube returned HTTP 429 while opening an active live broadcast.');
        const codeName = /live stream recording is not available/i.test(stderr)
          ? 'live_recording_unavailable'
          : 'live_hls_unavailable';
        return finish(Object.assign(new Error(detail || 'yt-dlp could not find a browser-playable HLS stream.'), { code: codeName }));
      }
      try {
        const info = JSON.parse(stdout.trim());
        finish(null, info);
      } catch {
        finish(Object.assign(new Error('yt-dlp returned invalid live stream metadata.'), { code: 'live_info_invalid' }));
      }
    });
  });
}

function releaseLivePlaybackSession(token, reason = 'client-ended') {
  const session = livePlaybackSessions.get(token);
  if (!session) return false;
  livePlaybackSessions.delete(token);
  recordSystemAction({
    actor: reason === 'server-shutdown' || reason === 'idle-timeout' || reason === 'player-error'
      || reason.startsWith('automatic-reconnect-') ? 'system' : 'user',
    action: 'live.playback_session_closed', entityType: 'video', entityId: session.videoId,
    outcome: 'closed', reasonCode: reason, sourceComponent: 'live-playback-proxy',
    ruleId: 'online-hls-live-session-v1', details: {
      provider: session.provider || 'youtube', resourceCount: session.resources.size,
      ...(reason.startsWith('automatic-reconnect-') ? { reconnectTrigger: reason.slice('automatic-reconnect-'.length) } : {})
    }
  });
  return true;
}

function sweepLivePlaybackSessions() {
  const now = Date.now();
  for (const [token, session] of livePlaybackSessions) {
    if (now - session.lastAccessAt > livePlaybackIdleTimeoutMs) {
      releaseLivePlaybackSession(token, 'idle-timeout');
      continue;
    }
    for (const [resourceId, resource] of session.resources) {
      if (now - resource.lastUsedAt > livePlaybackIdleTimeoutMs) {
        session.resources.delete(resourceId);
        session.resourceIds.delete(resource.url);
      }
    }
  }
}

function livePlaybackResourcePath(session, resourceUrl) {
  if (!isAllowedLiveMediaUrl(session, resourceUrl)) throw new Error('The provider returned a media URL outside its allowed live-stream host.');
  let resourceId = session.resourceIds.get(resourceUrl);
  if (!resourceId) {
    resourceId = String(++session.nextResourceId);
    session.resourceIds.set(resourceUrl, resourceId);
    session.resources.set(resourceId, { url: resourceUrl, lastUsedAt: Date.now() });
  }
  const entries = [...session.resources.entries()];
  if (entries.length > 1200) {
    for (const [id, resource] of entries.slice(0, entries.length - 1000)) {
      session.resources.delete(id);
      session.resourceIds.delete(resource.url);
    }
  }
  return `/api/live-playback/${session.token}/resource/${resourceId}`;
}

function pairedLiveMasterPlaylist(session) {
  const videoPath = livePlaybackResourcePath(session, session.manifestUrl);
  const audioPath = livePlaybackResourcePath(session, session.audioManifestUrl);
  const video = session.videoFormat || {};
  const audio = session.audioFormat || {};
  const width = Number(video.width);
  const height = Number(video.height);
  const resolution = width > 0 && height > 0 ? `,RESOLUTION=${width}x${height}` : '';
  const codecs = [String(video.vcodec || '').trim(), String(audio.acodec || '').trim() || 'mp4a.40.2'].filter(Boolean);
  const codecAttribute = codecs.length ? `,CODECS="${codecs.join(',')}"` : '';
  const bitrate = Math.round(((Number(video.tbr) || 0) + (Number(audio.tbr) || 0)) * 1000);
  const bandwidth = Math.max(128_000, Number.isFinite(bitrate) && bitrate > 0 ? bitrate : 8_000_000);
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="yourtube-live-audio",NAME="Live audio",DEFAULT=YES,AUTOSELECT=YES,URI="${audioPath}"`,
    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth}${resolution}${codecAttribute},AUDIO="yourtube-live-audio"`,
    videoPath
  ].join('\n');
}

function rewriteLivePlaylist(playlist, sourceUrl, session) {
  const proxyUri = rawUri => {
    const absolute = new URL(rawUri, sourceUrl).href;
    return livePlaybackResourcePath(session, absolute);
  };
  return playlist.split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (!trimmed.startsWith('#')) return proxyUri(trimmed);
    return line.replace(/URI="([^"]+)"/g, (_match, uri) => `URI="${proxyUri(uri)}"`);
  }).join('\n');
}

async function proxyLivePlaybackResource(request, response, session, resourceId = '') {
  session.lastAccessAt = Date.now();
  if (!resourceId && session.audioManifestUrl) {
    const master = pairedLiveMasterPlaylist(session);
    response.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'cache-control': 'no-store'
    });
    response.end(request.method === 'HEAD' ? '' : master);
    return;
  }
  const resource = resourceId ? session.resources.get(resourceId) : { url: session.manifestUrl, lastUsedAt: Date.now() };
  if (!resource || !isAllowedLiveMediaUrl(session, resource.url)) {
    sendJson(response, 404, { error: 'This live stream resource has expired.' });
    return;
  }
  resource.lastUsedAt = Date.now();
  const controller = new AbortController();
  request.once('aborted', () => controller.abort());
  response.once('close', () => { if (!response.writableEnded) controller.abort(); });
  try {
    const headers = { ...session.headers };
    if (request.headers.range) headers.range = request.headers.range;
    const upstream = await fetch(resource.url, {
      method: request.method,
      headers,
      redirect: 'follow',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)])
    });
    if (!isAllowedLiveMediaUrl(session, upstream.url)) {
      await upstream.body?.cancel().catch(() => {});
      response.writeHead(502).end('The provider redirected the stream outside its allowed live-stream host.');
      return;
    }
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      const providerLabel = session.provider === 'yahoo' ? 'Yahoo Finance' : 'YouTube';
      response.writeHead(502, { 'cache-control': 'no-store' }).end(`${providerLabel} could not provide this live stream segment.`);
      if (Date.now() - (session.lastProxyErrorAt || 0) > 30_000) {
        session.lastProxyErrorAt = Date.now();
        recordSystemAction({ action: 'live.playback_proxy_failed', entityType: 'video', entityId: session.videoId,
          outcome: 'upstream-error', reasonCode: `http-${upstream.status}`, sourceComponent: 'live-playback-proxy',
          ruleId: 'online-hls-live-session-v1', details: { provider: session.provider || 'youtube', statusCode: upstream.status } });
      }
      return;
    }
    const contentType = String(upstream.headers.get('content-type') || '').toLowerCase();
    const looksLikePlaylist = contentType.includes('mpegurl') || contentType.includes('vnd.apple') || (!resourceId && contentType.startsWith('text/'));
    if (request.method !== 'HEAD' && looksLikePlaylist) {
      const body = await upstream.text();
      if (!body.trimStart().startsWith('#EXTM3U')) {
        response.writeHead(502).end('The provider returned an invalid live stream playlist.');
        return;
      }
      const rewritten = rewriteLivePlaylist(body, upstream.url, session);
      response.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl; charset=utf-8', 'cache-control': 'no-store' });
      response.end(rewritten);
      return;
    }
    const forwardedHeaders = { 'cache-control': 'no-store' };
    for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(header);
      if (value) forwardedHeaders[header] = value;
    }
    response.writeHead(upstream.status, forwardedHeaders);
    if (request.method === 'HEAD' || !upstream.body) { response.end(); return; }
    const upstreamBody = Readable.fromWeb(upstream.body);
    // A browser seeking away, closing the mini-player, or navigating out of
    // the Watch view aborts this request on purpose. Node otherwise emits
    // that AbortError on the converted Readable with nobody listening and
    // takes the entire server down.
    upstreamBody.once('error', error => {
      if (controller.signal.aborted || error?.name === 'AbortError' || response.destroyed || response.writableEnded) return;
      response.destroy(error);
    });
    upstreamBody.pipe(response);
  } catch (error) {
    if (response.destroyed || response.writableEnded) return;
    if (Date.now() - (session.lastProxyErrorAt || 0) > 30_000) {
      session.lastProxyErrorAt = Date.now();
      recordSystemAction({ action: 'live.playback_proxy_failed', entityType: 'video', entityId: session.videoId,
        outcome: 'proxy-error', reasonCode: error.name === 'TimeoutError' ? 'upstream-timeout' : 'proxy-network-error',
        sourceComponent: 'live-playback-proxy', ruleId: 'online-hls-live-session-v1',
        details: { error: sanitizeLedgerText(error.message, 240) } });
    }
    if (response.headersSent) response.destroy(error);
    else response.writeHead(502, { 'cache-control': 'no-store' }).end('The live stream connection was interrupted.');
  }
}

livePlaybackCleanupTimer = setInterval(sweepLivePlaybackSessions, 30_000);
livePlaybackCleanupTimer.unref();

const modeSetting = database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'network_mode'").get();
let networkMode = modeSetting?.value === 'offline' ? 'offline' : 'online';
const explicitOfflineSetting = database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'explicit_offline_preference'").get();
let explicitOfflinePreference = explicitOfflineSetting ? explicitOfflineSetting.value === 'true' : networkMode === 'offline';
const reconnectOnlineSetting = database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'auto_online_after_connectivity_loss'").get();
let autoOnlineAfterConnectivityLoss = reconnectOnlineSetting?.value === 'true' && networkMode === 'offline';
const youtubeRateLimitUntilKey = 'youtube_rate_limit_until';
const youtubeRateLimitReasonKey = 'youtube_rate_limit_reason';
const youtubeRateLimitCooldownMs = 30 * 60_000;
let youtubeRateLimitUntil = Date.parse(database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(youtubeRateLimitUntilKey)?.value || '') || 0;
let youtubeRateLimitReason = database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(youtubeRateLimitReasonKey)?.value || '';
let youtubeRateLimitResumePending = youtubeRateLimitUntil > 0;
const persistAppSetting = (key, value) => database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`)
  .run(key, String(value), new Date().toISOString());
const mediaAcquisitionTrackingKey = 'media_acquisition_tracking_started_at';
let mediaAcquisitionTrackingStartedAt = database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(mediaAcquisitionTrackingKey)?.value || '';
if (!mediaAcquisitionTrackingStartedAt) {
  mediaAcquisitionTrackingStartedAt = new Date().toISOString();
  persistAppSetting(mediaAcquisitionTrackingKey, mediaAcquisitionTrackingStartedAt);
}
const sourceAvailabilityAcquisitionBackfillKey = 'source_availability_acquisition_backfill_v1';
if (database.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?').get(sourceAvailabilityAcquisitionBackfillKey) == null) {
  database.exec('BEGIN IMMEDIATE');
  try {
    database.prepare(`INSERT OR IGNORE INTO video_source_availability
      (video_id, provider, status, reason, first_available_at, last_available_at, first_unavailable_at, last_checked_at)
      SELECT video_id, 'youtube', 'available', 'Historical successful yt-dlp media acquisition; source checks began later.',
        MIN(acquired_at), MAX(acquired_at), '', MAX(acquired_at)
      FROM media_acquisition_events
      WHERE provider = 'youtube' AND method = 'yt-dlp' AND length(video_id) = 11
      GROUP BY video_id`).run();
    database.prepare(`INSERT INTO video_source_availability_events (video_id, provider, status, reason, observed_at)
      SELECT a.video_id, 'youtube', 'available', a.reason, a.last_available_at
      FROM video_source_availability a
      WHERE a.reason = 'Historical successful yt-dlp media acquisition; source checks began later.'
        AND NOT EXISTS (SELECT 1 FROM video_source_availability_events e
          WHERE e.video_id = a.video_id AND e.status = 'available' AND e.observed_at = a.last_available_at)`)
      .run();
    persistAppSetting(sourceAvailabilityAcquisitionBackfillKey, 'complete');
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch {}
    throw error;
  }
}
let historyOverviewCache = null;
let historyOverviewCacheExpiresAt = 0;
let historyOverviewBuildPromise = null;
function invalidateHistoryOverviewCache() {
  historyOverviewCacheExpiresAt = 0;
}
if (!explicitOfflineSetting) persistAppSetting('explicit_offline_preference', explicitOfflinePreference);
if (reconnectOnlineSetting?.value === 'true' && !autoOnlineAfterConnectivityLoss) persistAppSetting('auto_online_after_connectivity_loss', false);
const autoDeleteSetting = database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'auto_delete_enabled'").get();
let autoDeleteEnabled = autoDeleteSetting?.value === 'true';
const mediaLifetimeMs = 24 * 60 * 60 * 1000;
const autoDeletePostponeWindowMs = 5 * 60 * 1000;
const finishDownloadAfterMs = 20 * 60 * 1000;
function finishWindowElapsed(startedAt) {
  const startedAtMs = Date.parse(startedAt || '');
  return Number.isFinite(startedAtMs) && Date.now() - startedAtMs >= finishDownloadAfterMs;
}
function expiryFromAcquisition(acquiredAt) {
  const acquiredAtMs = Date.parse(acquiredAt);
  return Number.isFinite(acquiredAtMs) ? new Date(acquiredAtMs + mediaLifetimeMs).toISOString() : '';
}
if (autoDeleteEnabled) {
  const readyMedia = database.prepare("SELECT video_id AS id, acquired_at AS acquiredAt, expires_at AS expiresAt, expiry_paused_ms AS pausedMs FROM downloads WHERE status = 'ready' AND origin <> 'media-folder'").all();
  const updateReadyExpiry = database.prepare("UPDATE downloads SET expires_at = ?, expiry_paused_ms = ? WHERE video_id = ? AND status = 'ready'");
  for (const media of readyMedia) {
    if (media.expiresAt) continue;
    const now = Date.now();
    const expiresAt = media.pausedMs !== null ? new Date(now + Math.max(0, media.pausedMs)).toISOString() : expiryFromAcquisition(media.acquiredAt);
    updateReadyExpiry.run(expiresAt, null, media.id);
  }
} else {
  // Older versions left active deadlines in place while Auto-delete was off.
  // Freeze those remaining durations during upgrade so re-enabling resumes them.
  const readyMedia = database.prepare("SELECT video_id AS id, expires_at AS expiresAt FROM downloads WHERE status = 'ready' AND origin <> 'media-folder' AND expires_at <> '' AND expiry_paused_ms IS NULL").all();
  const pauseReadyExpiry = database.prepare("UPDATE downloads SET expires_at = '', expiry_paused_ms = ? WHERE video_id = ? AND status = 'ready' AND expires_at = ?");
  const now = Date.now();
  for (const media of readyMedia) {
    const deadline = Date.parse(media.expiresAt);
    pauseReadyExpiry.run(Number.isFinite(deadline) ? Math.max(0, deadline - now) : 0, media.id, media.expiresAt);
  }
}
const offlinePreparationTarget = database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'offline_preparation_target'").get()?.value || 'online';
const skipCommentAvatarPreparationSetting = database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'skip_comment_avatar_preparation'").get();
let skipCommentAvatarPreparation = skipCommentAvatarPreparationSetting?.value === 'true';
const savedOfflinePreparation = {
  phase: database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'offline_preparation_phase'").get()?.value || 'video lengths',
  completed: Number(database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'offline_preparation_completed'").get()?.value) || 0,
  total: Number(database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'offline_preparation_total'").get()?.value) || 0
};
let offlinePreparationPaused = offlinePreparationTarget === 'paused' && networkMode === 'offline';
let offlinePreparationBackground = networkMode !== 'offline' && ['paused', 'background'].includes(offlinePreparationTarget);
let offlinePreparationRequested = offlinePreparationTarget === 'offline';
let offlinePreparationTask = null;
let offlinePreparation = offlinePreparationPaused
  ? { ...savedOfflinePreparation, status: 'paused', message: 'Preparation paused. It will resume in the background when you switch Online.' }
  : offlinePreparationBackground
    ? { ...savedOfflinePreparation, status: 'queued', message: 'Resuming local preparation in the background…' }
    : offlinePreparationRequested && networkMode !== 'offline'
      ? { status: 'queued', phase: 'comments', completed: 0, total: 0, message: 'Resuming offline preparation…' }
      : { status: 'idle', phase: 'comments', completed: 0, total: 0, message: '' };
let offlinePreparationRun = 0;
let networkModeRequestGeneration = 0;
let noInternetFallback = false;
let connectivityNotice = '';
let connectivityStatus = { available: null, checkedAt: '' };
let connectivityCheck = null;
let connectivityFailureCount = 0;
const connectivityFailuresBeforeOffline = 3;
const youtubeRateLimitIsActive = () => youtubeRateLimitUntil > Date.now();
function youtubeRateLimitMessage() {
  const source = youtubeRateLimitReason || 'YouTube returned HTTP 429 Too Many Requests.';
  return `${source} YourTube switched to Local mode and paused new YouTube captures and downloads for 30 minutes. Existing transfers can finish; local media remains available. YourTube will return Online after the pause unless you chose Offline.`;
}
const reportedNetworkMode = () => networkMode !== 'offline' && (offlinePreparationRequested || !offlinePreparationBackground && ['queued', 'running'].includes(offlinePreparation.status)) ? 'preparing' : networkMode;
const mediaDiscoveryPaused = () => reportedNetworkMode() !== 'online';
function setOfflinePreparationTarget(target) {
  persistAppSetting('offline_preparation_target', target);
}
function setExplicitOfflinePreference(enabled) {
  explicitOfflinePreference = Boolean(enabled);
  persistAppSetting('explicit_offline_preference', explicitOfflinePreference);
}
function setAutoOnlineAfterConnectivityLoss(enabled) {
  autoOnlineAfterConnectivityLoss = Boolean(enabled);
  persistAppSetting('auto_online_after_connectivity_loss', autoOnlineAfterConnectivityLoss);
}
function saveOfflinePreparationCheckpoint(preparation = offlinePreparation) {
  const now = new Date().toISOString();
  const update = database.prepare("INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at");
  update.run('offline_preparation_phase', String(preparation.phase || 'video lengths'), now);
  update.run('offline_preparation_completed', String(Number(preparation.completed) || 0), now);
  update.run('offline_preparation_total', String(Number(preparation.total) || 0), now);
}
const connectivityEndpoints = [
  'https://www.google.com/generate_204',
  'https://connectivitycheck.gstatic.com/generate_204',
  'https://www.youtube.com/generate_204'
];
async function checkInternetConnectivity() {
  if (connectivityCheck) return connectivityCheck;
  connectivityCheck = Promise.any(connectivityEndpoints.map(async endpoint => {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(4500), redirect: 'manual', cache: 'no-store' });
    if (response.status !== 204) throw new Error(`Connectivity probe returned ${response.status}`);
    return true;
  })).then(() => {
    connectivityFailureCount = 0;
    connectivityStatus = { available: true, checkedAt: new Date().toISOString() };
    return true;
  }).catch(() => {
    connectivityFailureCount += 1;
    if (connectivityFailureCount >= connectivityFailuresBeforeOffline) {
      connectivityStatus = { available: false, checkedAt: new Date().toISOString() };
    } else {
      connectivityStatus = { ...connectivityStatus, checkedAt: new Date().toISOString() };
    }
    return false;
  }).finally(() => { connectivityCheck = null; });
  return connectivityCheck;
}
function switchOfflineForConnectionLoss() {
  networkModeRequestGeneration += 1;
  offlinePreparationRun += 1;
  const preservePreparation = offlinePreparationPaused || offlinePreparationBackground || offlinePreparationRequested || ['queued', 'running'].includes(offlinePreparation.status);
  const pausedPreparation = preservePreparation ? { ...offlinePreparation } : null;
  offlinePreparationRequested = false;
  offlinePreparationBackground = false;
  offlinePreparationPaused = Boolean(pausedPreparation);
  networkMode = 'offline';
  const shouldReconnectOnline = !explicitOfflinePreference;
  setAutoOnlineAfterConnectivityLoss(shouldReconnectOnline);
  offlinePreparation = pausedPreparation
    ? { ...pausedPreparation, status: 'paused', message: shouldReconnectOnline
      ? 'Preparation is paused while the internet is unavailable. It will resume when YourTube returns Online.'
      : 'Preparation remains paused. Reconnect, then switch Online to resume it in the background.' }
    : { status: 'idle', phase: 'comments', completed: 0, total: 0, message: '' };
  noInternetFallback = true;
  connectivityNotice = shouldReconnectOnline
    ? 'No internet connection detected. YourTube switched Offline and will return Online when the connection is restored.'
    : 'No internet connection detected. YourTube switched Offline and will stay Offline until you turn Online on.';
  const now = new Date().toISOString();
  database.prepare("INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES ('network_mode', 'offline', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'offline', updated_at = excluded.updated_at").run(now);
  if (offlinePreparationPaused) {
    setOfflinePreparationTarget('paused');
  } else {
    setOfflinePreparationTarget('online');
  }
  database.prepare("INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES ('offline_preparation_phase', ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at").run(offlinePreparation.phase, now);
  database.prepare("INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES ('offline_preparation_completed', ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at").run(String(offlinePreparation.completed || 0), now);
  database.prepare("INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES ('offline_preparation_total', ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at").run(String(offlinePreparation.total || 0), now);
  if (offlinePreparationPaused) saveOfflinePreparationCheckpoint(offlinePreparation);
  pauseRetryQueueForOffline();
}
function switchOnlineAfterConnectivityRestore(automatic = false) {
  const resumePreparation = offlinePreparationPaused;
  const resumePhase = offlinePreparation.phase || 'video lengths';
  const resumeCompleted = Number(offlinePreparation.completed) || 0;
  const resumeTotal = Number(offlinePreparation.total) || 0;
  offlinePreparationRun += 1;
  offlinePreparationRequested = false;
  offlinePreparationPaused = false;
  offlinePreparationBackground = resumePreparation;
  networkMode = 'online';
  setExplicitOfflinePreference(false);
  setAutoOnlineAfterConnectivityLoss(false);
  noInternetFallback = false;
  connectivityNotice = automatic ? 'Internet restored · Online automatically.' : '';
  const now = new Date().toISOString();
  // Resume the original schedule. Resetting next_retry_at here made every
  // Online toggle extend the wait, even when the retry was already due.
  database.prepare("UPDATE download_retry_queue SET status = 'pending', updated_at = ? WHERE status = 'paused-offline'").run(now);
  database.prepare("UPDATE downloads SET status = 'error', message = 'Retry queued after returning Online.', stage = 'Waiting to retry', updated_at = ? WHERE status = 'paused-offline'").run(now);
  setOfflinePreparationTarget(resumePreparation ? 'background' : 'online');
  offlinePreparation = resumePreparation
    ? { status: 'queued', phase: resumePhase, completed: resumeCompleted, total: resumeTotal, message: 'Resuming preparation in the background while YourTube stays Online.' }
    : { status: 'idle', phase: 'comments', completed: 0, total: 0, message: '' };
  persistAppSetting('network_mode', 'online');
  if (resumePreparation) saveOfflinePreparationCheckpoint(offlinePreparation);
  if (resumePreparation) setTimeout(() => {
    if (networkMode === 'online' && offlinePreparationBackground) prepareOfflineCache({ backgroundOnly: true }).catch(error => console.error('Background preparation:', error));
  }, 0);
}
function reportYouTubeRateLimit(reason = 'YouTube returned HTTP 429 Too Many Requests.') {
  if (youtubeRateLimitIsActive()) return;
  const now = Date.now();
  youtubeRateLimitUntil = now + youtubeRateLimitCooldownMs;
  youtubeRateLimitReason = String(reason || 'YouTube returned HTTP 429 Too Many Requests.').replace(/\s+/g, ' ').slice(0, 220);
  youtubeRateLimitResumePending = !explicitOfflinePreference;
  const updatedAt = new Date(now).toISOString();
  const setting = database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`);
  setting.run(youtubeRateLimitUntilKey, new Date(youtubeRateLimitUntil).toISOString(), updatedAt);
  setting.run(youtubeRateLimitReasonKey, youtubeRateLimitReason, updatedAt);
  if (!explicitOfflinePreference) {
    if (networkMode !== 'offline') switchOfflineForConnectionLoss();
    setAutoOnlineAfterConnectivityLoss(true);
    noInternetFallback = false;
    if (offlinePreparationPaused) {
      offlinePreparation = { ...offlinePreparation, status: 'paused', message: 'Background preparation is paused because YouTube is rate limiting requests. It will resume when the Online pause ends.' };
      setOfflinePreparationTarget('paused');
      saveOfflinePreparationCheckpoint(offlinePreparation);
    }
  }
  connectivityNotice = youtubeRateLimitMessage();
}
async function finishYouTubeRateLimitPause(probeAvailable) {
  if (!youtubeRateLimitUntil || youtubeRateLimitUntil > Date.now()) return;
  database.prepare('DELETE FROM app_settings WHERE setting_key IN (?, ?)').run(youtubeRateLimitUntilKey, youtubeRateLimitReasonKey);
  youtubeRateLimitUntil = 0;
  youtubeRateLimitReason = '';
  if (explicitOfflinePreference) {
    youtubeRateLimitResumePending = false;
    setAutoOnlineAfterConnectivityLoss(false);
    connectivityNotice = 'The YouTube request pause ended. YourTube remains Local because Offline was selected.';
    return;
  }
  youtubeRateLimitResumePending = true;
  setAutoOnlineAfterConnectivityLoss(true);
  if (probeAvailable && networkMode === 'offline') {
    switchOnlineAfterConnectivityRestore(true);
    connectivityNotice = 'The YouTube request pause ended. YourTube is Online again.';
    youtubeRateLimitResumePending = false;
  }
}
async function monitorInternetConnectivity() {
  const requestGeneration = networkModeRequestGeneration;
  const probeAvailable = await checkInternetConnectivity();
  if (requestGeneration !== networkModeRequestGeneration) return;
  if (connectivityStatus.available === false && networkMode === 'online') switchOfflineForConnectionLoss();
  await finishYouTubeRateLimitPause(probeAvailable);
  if (probeAvailable && autoOnlineAfterConnectivityLoss && !explicitOfflinePreference && !youtubeRateLimitIsActive() && networkMode === 'offline') {
    networkModeRequestGeneration += 1;
    switchOnlineAfterConnectivityRestore(true);
    if (youtubeRateLimitResumePending) connectivityNotice = 'The YouTube request pause ended and your connection is available. YourTube is Online again.';
    youtubeRateLimitResumePending = false;
  }
}
const imageKey = source => createHash('sha256').update(source).digest('hex');
const imageFields = new Set(['thumbnail', 'avatar', 'authorThumbnail', 'banner', 'channelBanner', 'image', 'poster']);
const cachedImageLookup = database.prepare('SELECT image_key AS key FROM cached_images WHERE source_url = ?');
const insertCachedImageIfMissing = database.prepare(`INSERT OR IGNORE INTO cached_images
  (image_key, source_url, content_type, cached_at) VALUES (?, ?, ?, ?)`);
const videoThumbnailAssetLookup = database.prepare('SELECT source_url AS sourceUrl, image_key AS key FROM video_thumbnail_assets WHERE video_id = ?');
const insertVideoThumbnailAsset = database.prepare(`INSERT OR IGNORE INTO video_thumbnail_assets (video_id, source_url, image_key, stored_at)
  SELECT ?, source_url, image_key, ? FROM cached_images WHERE source_url = ?`);
const updateVideoThumbnailCanonical = database.prepare('UPDATE videos SET thumbnail = ? WHERE video_id = ? AND thumbnail <> ?');
const deleteVideoThumbnailAsset = database.prepare('DELETE FROM video_thumbnail_assets WHERE video_id = ?');
const downloadedMetadataLookup = database.prepare(`SELECT m.status, m.phase, m.message
  FROM downloads d LEFT JOIN download_metadata m ON m.video_id = d.video_id
  WHERE d.video_id = ? AND d.status = 'ready'`);
const omittedExtractorMetadataFields = new Set([
  'comments', 'formats', 'requested_formats', 'requested_downloads', 'url', 'urls', 'manifest_url',
  'fragment_base_url', 'fragments', 'http_headers', 'headers', 'cookies', 'protocol', 'filename',
  'filepath', '_filename', 'downloader_options'
]);
function imageCacheDirectories() {
  const knownMediaDirectories = [
    ...mediaStorageRoots.map(root => root.directory),
    configuredExternalMediaDirectory,
    externalStorageTarget?.mediaDirectory,
    lastKnownExternalStorageDistribution?.path,
    mediaStorageStatus.targetDirectory,
    mediaStorageStatus.externalDirectory,
    mediaStorageStatus.lastEvent?.targetDirectory,
    mediaStorageStatus.lastEvent?.externalDirectory
  ].filter(Boolean);
  const candidates = [
    imageCacheDirectory,
    localImageCacheDirectory,
    externalStorageTarget?.imageCacheDirectory,
    configuredExternalImageCacheDirectory,
    ...knownMediaDirectories.map(directory => path.join(path.dirname(path.resolve(directory)), 'images')),
  ].filter(Boolean);
  return [...new Set(candidates.map(directory => path.resolve(directory)))];
}
function findCachedImagePath(key) {
  if (!/^[a-f0-9]{64}$/.test(String(key || ''))) return null;
  for (const directory of imageCacheDirectories()) {
    const filePath = path.join(directory, key);
    if (existsSync(filePath)) return filePath;
  }
  return null;
}
function imageContentTypeFromSource(source) {
  try {
    const extension = path.extname(new URL(source).pathname).toLowerCase();
    return ({ '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon', '.jpeg': 'image/jpeg',
      '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp' })[extension] || 'image/jpeg';
  } catch { return 'image/jpeg'; }
}
function imageContentTypeFromBytes(bytes, fallback = 'image/jpeg') {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp'
    && /^(avif|avis)$/.test(bytes.subarray(8, 12).toString('ascii'))) return 'image/avif';
  if (/^(?:\uFEFF)?\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(bytes.subarray(0, 512).toString('utf8'))) return 'image/svg+xml';
  return fallback || 'image/jpeg';
}
function existingCachedImage(source) {
  if (!source) return null;
  let cached = cachedImageLookup.get(source);
  if (!cached) {
    // Older versions could drop the DB row when a removable cache directory
    // was absent. Since cache filenames are SHA-256(source URL), restore only
    // when the exact expected asset is present in one of the known image roots.
    const key = imageKey(source);
    if (!findCachedImagePath(key)) return null;
    insertCachedImageIfMissing.run(key, source, imageContentTypeFromSource(source), new Date().toISOString());
    cached = cachedImageLookup.get(source);
  }
  if (!cached) return null;
  // A cache file may live on a removable volume or in the other library root.
  // Keep its DB mapping when no candidate is mounted so reconnecting the volume
  // restores the image without another network fetch or destructive re-index.
  return findCachedImagePath(cached.key) ? cached : null;
}
function existingVideoThumbnail(id) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(id || ''))) return null;
  const asset = videoThumbnailAssetLookup.get(id);
  if (!asset) return null;
  const cached = existingCachedImage(asset.sourceUrl);
  if (!cached) return null;
  if (cached.key !== asset.key) {
    deleteVideoThumbnailAsset.run(id);
    return null;
  }
  return { ...cached, sourceUrl: asset.sourceUrl };
}
function rememberVideoThumbnail(id, source) {
  // INSERT OR IGNORE deliberately keeps the first local thumbnail chosen for this video.
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(id || '')) || !source) return null;
  const existing = existingVideoThumbnail(id);
  if (existing) return existing;
  const cached = existingCachedImage(source);
  if (!cached) return null;
  insertVideoThumbnailAsset.run(id, new Date().toISOString(), source);
  const linked = existingVideoThumbnail(id);
  if (linked) updateVideoThumbnailCanonical.run(linked.sourceUrl, id, linked.sourceUrl);
  return linked;
}
const videoSourceAvailabilityById = new Map(database.prepare(`SELECT video_id AS videoId, provider, status, reason,
  first_available_at AS firstAvailableAt, last_available_at AS lastAvailableAt,
  first_unavailable_at AS firstUnavailableAt, last_checked_at AS lastCheckedAt,
  confidence, access_method AS accessMethod, next_check_at AS nextCheckAt,
  browser_status AS browserStatus, browser_reason AS browserReason,
  browser_checked_at AS browserCheckedAt, browser_attempts AS browserAttempts
  FROM video_source_availability`).all().map(item => [item.videoId, item]));

function localizeCachedImages(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(localizeCachedImages);
  const result = {};
  const videoId = String(value.id || value.video_id || '');
  const externalSource = externalMediaPublicById.get(videoId);
  const torrentSource = /^[A-Za-z0-9_-]{11}$/.test(videoId) ? torrentMediaSource(videoId) : null;
  const isYouTube = /^[A-Za-z0-9_-]{11}$/.test(videoId) && !externalSource && !torrentSource;
  const sourceAvailability = isYouTube ? videoSourceAvailabilityById.get(videoId) : null;
  const sourceUnavailable = isYouTube && !youtubeAcquisitionDecision(sourceAvailability, { method: 'public-server' }).allowed;
  for (const [key, item] of Object.entries(value)) {
    const source = key === 'thumbnail' && !item && isYouTube
      ? sourceUnavailable ? '/image-placeholder.svg' : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
      : item;
    if (imageFields.has(key) && typeof source === 'string' && source.trim()) {
      if (source.startsWith('//')) {
        result[key] = '';
        continue;
      }
      if (source.startsWith('/') || !/^[a-z][a-z0-9+.-]*:/i.test(source)) {
        result[key] = source;
        continue;
      }
      let imageUrl;
      try { imageUrl = new URL(source); } catch {}
      if (imageUrl?.protocol !== 'https:') {
        result[key] = '';
        continue;
      }
      const normalizedSource = imageUrl.href;
      const trustedImageSource = isAllowedYoutubeImageSource(normalizedSource)
        || isAllowedExternalImageSource(normalizedSource) || isAllowedTvmazeImageSource(normalizedSource)
        || isAllowedFilelistImageSource(normalizedSource);
      const isUnthrottledImage = isAllowedExternalImageSource(normalizedSource)
        || isAllowedTvmazeImageSource(normalizedSource) || isAllowedFilelistImageSource(normalizedSource);
      const isVideoThumbnail = key === 'thumbnail' && /^[A-Za-z0-9_-]{11}$/.test(videoId);
      const linkedThumbnail = isVideoThumbnail ? existingVideoThumbnail(videoId) : null;
      const cached = linkedThumbnail || existingCachedImage(normalizedSource);
      if (cached) {
        if (isVideoThumbnail && !linkedThumbnail) rememberVideoThumbnail(videoId, normalizedSource);
        result[key] = `/api/images/${cached.key}`;
      } else if (sourceUnavailable || networkMode === 'offline' || (!isUnthrottledImage && youtubeRateLimitIsActive()) || !trustedImageSource) result[key] = key === 'thumbnail' && sourceUnavailable ? '/image-placeholder.svg' : '';
      else result[key] = `/api/remote-image?src=${encodeURIComponent(normalizedSource)}${isVideoThumbnail ? `&video_id=${encodeURIComponent(videoId)}` : ''}`;
    } else result[key] = localizeCachedImages(item);
  }
  if (/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    const metadata = downloadedMetadataLookup.get(videoId);
    if (metadata) {
      result.metadataStatus = metadata.status || 'pending';
      result.metadataPhase = metadata.phase || 'queued';
      result.metadataMessage = metadata.message || 'Preparing local metadata for this media.';
    }
    const external = externalMediaPublicById.get(videoId);
    if (external) {
      result.sourceProvider = external.provider;
      result.sourceId = external.sourceId;
      result.sourceUrl = external.sourceUrl;
      result.sourceIssues = external.issues;
    } else if (torrentSource) {
      result.sourceProvider = 'torrent';
      result.sourceId = torrentSource.infoHash;
      result.sourceUrl = '';
      result.torrentName = torrentSource.torrentName;
      result.torrentPath = torrentSource.torrentPath;
      result.subtitles = torrentSubtitleTracks(videoId);
    }
    if (sourceAvailability) result.sourceAvailability = sourceAvailability;
  }
  return result;
}

// Recover image ownership for thumbnails cached before the per-video invariant was added.
for (const row of database.prepare('SELECT video_id AS id, local_assets_json AS assets FROM video_metadata').all()) {
  let assets = [];
  try { assets = JSON.parse(row.assets || '[]'); } catch {}
  const thumbnail = Array.isArray(assets) ? assets.find(asset => asset?.type === 'thumbnail' && asset.sourceUrl) : null;
  if (thumbnail) rememberVideoThumbnail(row.id, thumbnail.sourceUrl);
}
for (const row of database.prepare(`SELECT v.video_id AS id, v.thumbnail FROM videos v
  JOIN cached_images ci ON ci.source_url = v.thumbnail WHERE trim(v.thumbnail) <> ''`).all()) {
  rememberVideoThumbnail(row.id, row.thumbnail);
}
function isAllowedYoutubeImageSource(source) {
  try {
    const image = new URL(source);
    return image.protocol === 'https:' && /(^|\.)(ytimg\.com|googleusercontent\.com|ggpht\.com|youtube\.com|pbs\.twimg\.com|abs\.twimg\.com)$/i.test(image.hostname);
  } catch { return false; }
}
function isAllowedXImageSource(source) {
  try {
    const image = new URL(source);
    return image.protocol === 'https:' && /(^|\.)(pbs\.twimg\.com|abs\.twimg\.com)$/i.test(image.hostname);
  } catch { return false; }
}
function isAllowedYahooImageSource(source) {
  try {
    const image = new URL(source);
    return image.protocol === 'https:' && (
      image.hostname === 'd29szjachogqwa.cloudfront.net'
      || /(^|\.)yimg\.com$/i.test(image.hostname)
    );
  } catch { return false; }
}
function isAllowedExternalImageSource(source) {
  return isAllowedXImageSource(source) || isAllowedYahooImageSource(source);
}
function isAllowedTvmazeImageSource(source) {
  try {
    const image = new URL(source);
    return image.protocol === 'https:' && image.hostname === 'static.tvmaze.com';
  } catch { return false; }
}
function isAllowedFilelistImageSource(source) {
  try {
    const image = new URL(source);
    return image.protocol === 'https:' && image.hostname === 'image.tmdb.org';
  } catch { return false; }
}
const remoteImageInFlight = new Map();
const remoteImageRetryAfter = new Map();
const remoteImageNotFoundRetryMs = 30 * 24 * 60 * 60_000;
const remoteImageNotFoundLookup = database.prepare('SELECT status, reason, retry_at AS retryAt FROM remote_image_failures WHERE source_url = ?');
const deleteRemoteImageNotFound = database.prepare('DELETE FROM remote_image_failures WHERE source_url = ?');
const currentRemoteImageFailures = database.prepare(`SELECT source_url AS sourceUrl, status, reason, retry_at AS retryAt
  FROM remote_image_failures WHERE status = 404 AND retry_at > ?`).all(new Date().toISOString());
for (const failure of currentRemoteImageFailures) {
  remoteImageRetryAfter.set(failure.sourceUrl, {
    retryAt: Date.parse(failure.retryAt), reason: failure.reason, status: 404
  });
}
database.prepare("DELETE FROM remote_image_failures WHERE status = 404 AND retry_at <= ? AND failed_at <= ?")
  .run(new Date().toISOString(), new Date(Date.now() - 60 * 24 * 60 * 60_000).toISOString());
let remoteImageActive = 0;
let remoteImageWaiting = 0;
let remoteImageNextStartAt = 0;
function deferRemoteImageRetry(source, retryMs, reason, status = 502) {
  if (status === 404) retryMs = remoteImageNotFoundRetryMs;
  const retryAt = Date.now() + retryMs;
  remoteImageRetryAfter.set(source, { retryAt, reason, status });
  if (status === 404) {
    const failedAt = new Date().toISOString();
    database.prepare(`INSERT INTO remote_image_failures (source_url, status, reason, failed_at, retry_at) VALUES (?, 404, ?, ?, ?)
      ON CONFLICT(source_url) DO UPDATE SET status = 404, reason = excluded.reason,
        failed_at = excluded.failed_at, retry_at = excluded.retry_at`).run(source, reason, failedAt, new Date(retryAt).toISOString());
    console.info(`[remote-image] ${reason}; treating this image URL as unavailable for 30 days`);
    return;
  }
  console.warn(`[remote-image] ${reason}; retry in ${Math.max(1, Math.ceil(retryMs / 1000))}s`);
}
function remoteImageIsPermanentlyUnavailable(source) {
  if (!source) return false;
  const retry = remoteImageRetryAfter.get(source) || remoteImageNotFoundLookup.get(source);
  if (Number(retry?.status) !== 404) return false;
  const retryAt = typeof retry.retryAt === 'number' ? retry.retryAt : Date.parse(retry.retryAt || '');
  if (!Number.isFinite(retryAt) || retryAt <= Date.now()) {
    remoteImageRetryAfter.delete(source);
    deleteRemoteImageNotFound.run(source);
    return false;
  }
  return true;
}
async function acquireRemoteImageSlot(isUnthrottledImage = false) {
  if (remoteImageWaiting >= 160) return false;
  remoteImageWaiting += 1;
  while (remoteImageActive >= 2) await waitForBackground(50);
  remoteImageWaiting -= 1;
  remoteImageActive += 1;
  const startAt = Math.max(Date.now(), remoteImageNextStartAt);
  remoteImageNextStartAt = startAt + 400;
  if (startAt > Date.now()) await waitForBackground(startAt - Date.now());
  if (!isUnthrottledImage && youtubeRateLimitIsActive()) {
    remoteImageActive -= 1;
    return false;
  }
  return true;
}
async function cacheRemoteImage(source) {
  if (!source || !/^https:\/\//i.test(source)) return false;
  if (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) return false;
  if (existingCachedImage(source)) return true;
  const isUnthrottledImage = isAllowedExternalImageSource(source)
    || isAllowedTvmazeImageSource(source) || isAllowedFilelistImageSource(source);
  if ((!isUnthrottledImage && youtubeRateLimitIsActive()) || (!isAllowedYoutubeImageSource(source) && !isUnthrottledImage)) return false;
  const retry = remoteImageRetryAfter.get(source);
  if (retry?.retryAt > Date.now()) return false;
  if (retry) {
    remoteImageRetryAfter.delete(source);
    if (retry.status === 404) deleteRemoteImageNotFound.run(source);
  }
  if (remoteImageInFlight.has(source)) return remoteImageInFlight.get(source);
  const pending = (async () => {
    let current;
    try { current = new URL(source); } catch { return false; }
    if (!await acquireRemoteImageSlot(isUnthrottledImage)) {
      if (!remoteImageRetryAfter.has(source)) {
        if (!isUnthrottledImage && youtubeRateLimitIsActive()) deferRemoteImageRetry(source, Math.max(1_000, youtubeRateLimitUntil - Date.now()), 'YouTube image service rate limit is active', 503);
        else deferRemoteImageRetry(source, 2_000, 'image fetch capacity is temporarily full', 503);
      }
      return false;
    }
    try {
      let response;
      for (let redirects = 0; redirects <= 4; redirects += 1) {
        response = await fetch(current, { signal: AbortSignal.timeout(12_000), redirect: 'manual', cache: 'no-store' });
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location || redirects === 4) {
          deferRemoteImageRetry(source, 60_000, 'upstream image redirect was incomplete or exceeded four hops', 502);
          return false;
        }
        current = new URL(location, current);
        if (!isAllowedYoutubeImageSource(current.href) && !isAllowedExternalImageSource(current.href)
          && !isAllowedTvmazeImageSource(current.href) && !isAllowedFilelistImageSource(current.href)) {
          deferRemoteImageRetry(source, 60_000, `upstream image redirected to an unapproved host (${current.hostname})`, 502);
          return false;
        }
      }
      if (response.status === 429) {
        await response.body?.cancel().catch(() => {});
        if (isUnthrottledImage) {
          const retrySeconds = Number(response.headers.get('retry-after'));
          deferRemoteImageRetry(source, Number.isFinite(retrySeconds) && retrySeconds > 0 ? retrySeconds * 1000 : 15 * 60_000, `upstream image returned HTTP 429 for ${new URL(source).hostname}`, 503);
        } else {
          reportYouTubeRateLimit('YouTube’s image service returned HTTP 429 Too Many Requests.');
          deferRemoteImageRetry(source, Math.max(1_000, youtubeRateLimitUntil - Date.now()), 'YouTube image service rate limit is active', 503);
        }
        return false;
      }
      const contentType = response.headers.get('content-type')?.toLowerCase() || '';
      if (!response.ok || !contentType.startsWith('image/')) {
        const reason = !response.ok
          ? `upstream image returned HTTP ${response.status} for ${current.hostname}`
          : `upstream returned non-image content (${contentType || 'unknown type'}) for ${current.hostname}`;
        deferRemoteImageRetry(source, response.status === 404 ? 6 * 60 * 60_000 : 60_000, reason, response.status === 404 ? 404 : 502);
        return false;
      }
      const declaredSize = Number(response.headers.get('content-length')) || 0;
      if (declaredSize > 8_000_000) {
        deferRemoteImageRetry(source, 60_000, `upstream image exceeded the 8 MB limit (${declaredSize} bytes)`, 502);
        return false;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 8_000_000) {
        deferRemoteImageRetry(source, 60_000, !bytes.length ? 'upstream returned an empty image' : `upstream image exceeded the 8 MB limit (${bytes.length} bytes)`, 502);
        return false;
      }
      const key = imageKey(source);
      const payloadChecksum = createHash('sha256').update(bytes).digest('hex');
      await writeFile(path.join(imageCacheDirectory, key), bytes);
      database.prepare('INSERT OR REPLACE INTO cached_images (image_key, source_url, content_type, cached_at, payload_checksum) VALUES (?, ?, ?, ?, ?)')
        .run(key, source, contentType.split(';')[0], new Date().toISOString(), payloadChecksum);
      remoteImageRetryAfter.delete(source);
      deleteRemoteImageNotFound.run(source);
      return true;
    } catch (error) {
      const message = String(error?.message || error || 'unknown network error').replace(/[\r\n]+/g, ' ').slice(0, 180);
      deferRemoteImageRetry(source, 60_000, `image fetch failed: ${message}`, 502);
      return false;
    } finally {
      remoteImageActive = Math.max(0, remoteImageActive - 1);
    }
  })().finally(() => remoteImageInFlight.delete(source));
  remoteImageInFlight.set(source, pending);
  return pending;
}
const waitForBackground = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
function pauseRetryQueueForOffline() {
  const now = new Date().toISOString();
  const pending = database.prepare("SELECT video_id AS id FROM download_retry_queue WHERE status IN ('pending', 'waiting-live')").all();
  database.prepare("UPDATE download_retry_queue SET status = 'paused-offline', updated_at = ? WHERE status IN ('pending', 'waiting-live')").run(now);
  for (const { id } of pending) {
    database.prepare("UPDATE downloads SET status = 'paused-offline', message = 'Paused for Offline mode. It will resume when Online.', stage = 'Paused for Offline mode', updated_at = ? WHERE video_id = ? AND status = 'error'").run(now, id);
  }
}

function markDownloadPausedOffline(id, progress = 0) {
  const now = new Date().toISOString();
  const attempts = database.prepare('SELECT attempts FROM download_retry_queue WHERE video_id = ?').get(id)?.attempts || 0;
  const message = 'Paused for Offline mode. It will resume when Online.';
  database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
    VALUES (?, ?, 'paused-offline', ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET
    status = 'paused-offline', next_retry_at = excluded.next_retry_at, last_error = excluded.last_error, updated_at = excluded.updated_at`)
    .run(id, attempts, now, message, now);
  saveDownload(id, 'paused-offline', message, progress, 'Paused for Offline mode');
}

function queueCancelledDownloadForOnline(id) {
  const now = new Date();
  const attempts = database.prepare('SELECT attempts FROM download_retry_queue WHERE video_id = ?').get(id)?.attempts || 0;
  const retryAt = new Date(now.getTime() + downloadRetryDelay).toISOString();
  const message = 'Retry queued after returning Online.';
  database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
    VALUES (?, ?, 'pending', ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET
    status = 'pending', next_retry_at = excluded.next_retry_at, last_error = excluded.last_error, updated_at = excluded.updated_at`)
    .run(id, attempts, retryAt, message, now.toISOString());
  saveDownload(id, 'error', message, 0, 'Waiting to retry');
}

function markDownloadPausedByUser(id, progress, message = 'Paused by you. Choose Retry to resume this download.') {
  const now = new Date().toISOString();
  const attempts = database.prepare('SELECT attempts FROM download_retry_queue WHERE video_id = ?').get(id)?.attempts || 0;
  database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
    VALUES (?, ?, 'paused', ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET
    attempts = excluded.attempts, status = 'paused', next_retry_at = excluded.next_retry_at,
    last_error = excluded.last_error, updated_at = excluded.updated_at`)
    .run(id, attempts, now, message, now);
  saveDownload(id, 'paused', message, progress, 'Paused by you');
}

function preserveDownloadForShutdown(id, progress = 0) {
  const now = new Date();
  const nowIso = now.toISOString();
  const message = 'YourTube shut down during this download. Partial files were preserved and the download will resume after the server starts again.';
  const attempts = database.prepare('SELECT attempts FROM download_retry_queue WHERE video_id = ?').get(id)?.attempts || 0;
  database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
    VALUES (?, ?, 'pending', ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET status = 'pending', next_retry_at = excluded.next_retry_at,
      last_error = excluded.last_error, updated_at = excluded.updated_at`)
    .run(id, attempts, nowIso, message, nowIso);
  saveDownload(id, 'error', message, progress, 'Will resume after restart');
}

function preserveFinishForShutdown(id, progress = 0) {
  const now = new Date().toISOString();
  const message = 'Could not finish and save this partial yet: YourTube shut down during finalization. The captured files are preserved and will resume after restart.';
  const attempts = database.prepare('SELECT attempts FROM download_retry_queue WHERE video_id = ?').get(id)?.attempts || 0;
  database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
    VALUES (?, ?, 'paused', ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET status = 'paused', next_retry_at = excluded.next_retry_at,
      last_error = excluded.last_error, updated_at = excluded.updated_at`)
    .run(id, attempts, now, message, now);
  saveDownload(id, 'paused', message, progress, 'Will finish after restart');
}

function preserveLiveFinishForShutdown(id, progress = 0) {
  const now = new Date().toISOString();
  const message = 'Could not finish and save this live capture yet: YourTube shut down during finalization. The captured files are preserved and will be finalized after restart.';
  const attempts = database.prepare('SELECT attempts FROM download_retry_queue WHERE video_id = ?').get(id)?.attempts || 0;
  database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
    VALUES (?, ?, 'paused', ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET status = 'paused', next_retry_at = excluded.next_retry_at,
      last_error = excluded.last_error, updated_at = excluded.updated_at`)
    .run(id, attempts, now, message, now);
  saveDownload(id, 'paused', message, progress, 'Waiting to finalize live capture after restart');
}

function preserveJobForShutdown(id, job) {
  if (job.shutdownWasOfflinePaused || job.offlinePauseRequested) {
    markDownloadPausedOffline(id, job.progress);
    return;
  }
  if (job.shutdownWasUserPaused || job.pauseRequested) {
    markDownloadPausedByUser(id, job.progress, 'Paused by you. YourTube stopped while the server was closing; choose Retry when you want to resume.');
    return;
  }
  if (job.endRequested || job.finishRequested && job.isLive) {
    preserveLiveFinishForShutdown(id, job.progress);
    return;
  }
  if (job.finishRequested) {
    preserveFinishForShutdown(id, job.progress);
    return;
  }
  preserveDownloadForShutdown(id, job.progress);
}

function markFinishWaitingForOnline(id, progress) {
  const now = new Date().toISOString();
  const attempts = database.prepare('SELECT attempts FROM download_retry_queue WHERE video_id = ?').get(id)?.attempts || 0;
  const message = 'Finish and save is waiting for Online mode. The captured video is preserved.';
  database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
    VALUES (?, ?, 'paused', ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET
    status = 'paused', next_retry_at = excluded.next_retry_at, last_error = excluded.last_error, updated_at = excluded.updated_at`)
    .run(id, attempts, now, message, now);
  saveDownload(id, 'paused', message, progress, 'Waiting to finish and save while Online');
}

async function pauseMetadataOnlyDownloads() {
  for (const [id, job] of jobs) {
    if (job.transferStarted || job.finishRequested || job.endRequested || job.discardRequested) continue;
    if (await currentDownloadBytes(id) > 0) {
      job.transferStarted = true;
      continue;
    }
    job.offlinePauseRequested = true;
    job.stage = 'Pausing before media transfer for Offline mode…';
    saveDownload(id, 'downloading', '', job.progress, job.stage);
    try { job.process.kill('SIGINT'); } catch {}
  }
}

async function waitForDownloadsBeforeOffline(runId) {
  const initial = jobs.size;
  if (!initial) return;
  while (runId === offlinePreparationRun && (jobs.size || downloadedMetadataWorkerRunning)) {
    const activeTransfers = [...jobs.values()].filter(job => job.transferStarted && !job.offlinePauseRequested).length;
    offlinePreparation = {
      status: 'running', phase: 'downloads', completed: Math.max(0, initial - jobs.size), total: initial + (downloadedMetadataWorkerRunning ? 1 : 0),
      message: activeTransfers ? `Waiting for ${activeTransfers} active media ${activeTransfers === 1 ? 'download' : 'downloads'} to finish…` : downloadedMetadataWorkerRunning ? 'Finishing the current local metadata pass before Offline mode…' : 'Pausing download attempts before Offline mode…'
    };
    await waitForBackground(500);
  }
}

async function prepareOfflineCache({ backgroundOnly = false } = {}) {
  if (offlinePreparation.status === 'running' && !offlinePreparationPaused) return;
  const runId = ++offlinePreparationRun;
  offlinePreparationPaused = false;
  offlinePreparationBackground = backgroundOnly;
  offlinePreparation = {
    status: 'running', phase: backgroundOnly ? 'video lengths' : 'downloads', completed: 0, total: backgroundOnly ? 0 : jobs.size,
    message: backgroundOnly ? 'Resuming local preparation in the background…' : 'Waiting for active media downloads…'
  };
  const task = (async () => {
    if (!backgroundOnly) {
      await waitForDownloadsBeforeOffline(runId);
      if (runId !== offlinePreparationRun) return;
    }
    const durationRows = database.prepare(`SELECT v.video_id AS id, v.url FROM videos v
      LEFT JOIN video_duration_lookups l ON l.video_id = v.video_id
      LEFT JOIN video_source_availability a ON a.video_id = v.video_id
      WHERE trim(v.duration) = '' AND (l.status IS NULL OR l.status IN ('pending', 'running')
        OR l.status = 'ready'
        OR EXISTS (SELECT 1 FROM downloads d WHERE d.video_id = v.video_id AND d.status = 'ready')
        OR EXISTS (SELECT 1 FROM video_progress p WHERE p.video_id = v.video_id AND p.duration > 0))
        AND (a.status IS NULL OR (a.status NOT IN ('private', 'removed')
          AND (a.status <> 'unavailable' OR a.next_check_at = '' OR a.next_check_at <= ?)))
      ORDER BY v.last_seen DESC`).all(new Date().toISOString());
    offlinePreparation = { status: 'running', phase: 'video lengths', completed: 0, total: durationRows.length, message: 'Preparing video lengths…' };
    let durationWarning = '';
    for (const video of durationRows) {
      if (runId !== offlinePreparationRun) return;
      if (isYouTubeSourceUnavailable(video.id)) {
        offlinePreparation.completed += 1;
        offlinePreparation.current = offlinePreparation.completed;
        continue;
      }
      const currentLengthIndex = Math.min(offlinePreparation.completed + 1, offlinePreparation.total);
      offlinePreparation.current = currentLengthIndex;
      offlinePreparation.message = `Preparing video lengths · ${currentLengthIndex}/${offlinePreparation.total}`;
      const existingLookupWaitStarted = Date.now();
      while (runId === offlinePreparationRun) {
        const activeLookup = database.prepare("SELECT video_id AS id, updated_at AS updatedAt FROM video_duration_lookups WHERE status = 'running' ORDER BY updated_at LIMIT 1").get();
        if (!activeLookup) break;
        if (Date.now() - existingLookupWaitStarted >= 35_000) {
          setDurationLookup(activeLookup.id, 'pending', 'Previous metadata lookup did not finish; retrying.');
          break;
        }
        offlinePreparation.message = `Preparing video lengths · ${currentLengthIndex}/${offlinePreparation.total} · waiting for an active lookup…`;
        await waitForBackground(500);
      }
      if (runId !== offlinePreparationRun) return;
      const existingDuration = database.prepare('SELECT duration FROM videos WHERE video_id = ?').get(video.id)?.duration;
      const lookupStatus = database.prepare('SELECT status FROM video_duration_lookups WHERE video_id = ?').get(video.id)?.status;
      if (String(existingDuration || '').trim()) {
        offlinePreparation.completed += 1;
        offlinePreparation.current = offlinePreparation.completed;
        offlinePreparation.message = `Preparing video lengths · ${offlinePreparation.completed}/${offlinePreparation.total}`;
        continue;
      }
      const progressDuration = database.prepare('SELECT duration FROM video_progress WHERE video_id = ?').get(video.id)?.duration;
      const knownDuration = formatDurationSeconds(progressDuration);
      const localDuration = knownDuration || await probeLocalDuration(video.id);
      if (localDuration) saveDurationLabel(video.id, localDuration);
      else {
        if (lookupStatus === 'unavailable') {
          offlinePreparation.completed += 1;
          offlinePreparation.current = offlinePreparation.completed;
          offlinePreparation.message = `Preparing video lengths · ${offlinePreparation.completed}/${offlinePreparation.total}`;
          continue;
        }
        const result = await lookupVideoDuration(video.id, video.url);
        if (result.blocked || result.fatal) {
          durationWarning = result.fatal ? 'yt-dlp is unavailable; some video lengths could not be prepared.' : 'YouTube temporarily limited metadata lookups; some video lengths could not be prepared.';
          offlinePreparation.completed += 1;
          offlinePreparation.current = offlinePreparation.completed;
          offlinePreparation.message = `Preparing video lengths · ${offlinePreparation.completed}/${offlinePreparation.total}`;
          break;
        }
      }
      offlinePreparation.completed += 1;
      offlinePreparation.current = offlinePreparation.completed;
      offlinePreparation.message = `Preparing video lengths · ${offlinePreparation.completed}/${offlinePreparation.total}`;
      await waitForBackground(1800);
    }
    if (runId !== offlinePreparationRun) return;
    const ids = database.prepare(`SELECT d.video_id AS id FROM downloads d WHERE d.status = 'ready'
      AND NOT EXISTS (SELECT 1 FROM torrent_media_sources t WHERE t.video_id = d.video_id)
      AND NOT EXISTS (SELECT 1 FROM external_media_sources x WHERE x.video_id = d.video_id)
      ORDER BY d.acquired_at DESC`).all().map(row => row.id);
    const subscriptions = database.prepare('SELECT avatar FROM subscriptions WHERE length(avatar) > 0').all().map(row => row.avatar);
    const videoRows = database.prepare("SELECT video_id AS id, thumbnail, avatar FROM videos WHERE video_id IN (SELECT video_id FROM downloads WHERE status = 'ready')").all()
      .filter(row => !isYouTubeMediaSource(row.id) || !isYouTubeSourceUnavailable(row.id));
    const videoThumbnails = videoRows.map(row => existingVideoThumbnail(row.id)?.sourceUrl || row.thumbnail ||
      (isYouTubeMediaSource(row.id) ? `https://i.ytimg.com/vi/${row.id}/hqdefault.jpg` : ''));
    const channelAvatars = videoRows.map(row => row.avatar).filter(Boolean).concat(subscriptions);
    offlinePreparation = { status: 'running', phase: 'comments', completed: 0, total: ids.length, message: 'Preparing comments…' };
    const commentImageOwners = new Map();
    let nextVideo = 0;
    const commentWorkers = Array.from({ length: Math.min(3, ids.length) }, async () => {
      while (runId === offlinePreparationRun) {
        const index = nextVideo++;
        if (index >= ids.length) return;
        const id = ids[index];
        if (isYouTubeSourceUnavailable(id)) {
          offlinePreparation.completed += 1;
          continue;
        }
        const current = database.prepare('SELECT status FROM video_comments WHERE video_id = ?').get(id);
        if (!current || current.status === 'error') beginComments(id);
        const deadline = Date.now() + 95_000;
        while (runId === offlinePreparationRun && commentJobs.has(id) && Date.now() < deadline) await waitForBackground(500);
        if (runId !== offlinePreparationRun) return;
        for (const comment of getComments(id)?.comments || []) {
          if (!comment.authorThumbnail) continue;
          if (!commentImageOwners.has(comment.authorThumbnail)) commentImageOwners.set(comment.authorThumbnail, new Set());
          commentImageOwners.get(comment.authorThumbnail).add(id);
        }
        offlinePreparation.completed += 1;
      }
    });
    await Promise.all(commentWorkers);
    if (runId !== offlinePreparationRun) return;
    const seenImages = new Set();
    async function cacheImagePhase(phase, sourceImages, stillNeeded = () => true) {
      const shouldSkipPhase = () => phase === 'comment avatars' && skipCommentAvatarPreparation;
      if (shouldSkipPhase()) {
        offlinePreparation = { status: 'running', phase, completed: 0, total: 0, skippedPhases: [phase], message: 'Comment avatar caching is skipped by your setting; continuing preparation.' };
        return;
      }
      const images = [...new Set(sourceImages.filter(Boolean))].filter(source => {
        if (seenImages.has(source)) return false;
        seenImages.add(source);
        return !existingCachedImage(source);
      });
      offlinePreparation = { status: 'running', phase, completed: 0, total: images.length, message: `Preparing ${phase}…` };
      let nextImage = 0;
      const imageWorkers = Array.from({ length: Math.min(6, images.length) }, async () => {
        while (runId === offlinePreparationRun && !shouldSkipPhase()) {
          const index = nextImage++;
          if (index >= images.length) return;
          const source = images[index];
          if (stillNeeded(source)) await cacheRemoteImage(source);
          if (runId !== offlinePreparationRun) return;
          offlinePreparation.completed += 1;
        }
      });
      await Promise.all(imageWorkers);
      if (shouldSkipPhase() && runId === offlinePreparationRun) {
        offlinePreparation.skippedPhases = [...new Set([...(offlinePreparation.skippedPhases || []), phase])];
        offlinePreparation.message = 'Comment avatar caching skipped by your setting; continuing preparation.';
      }
    }
    await cacheImagePhase('thumbnails', videoThumbnails);
    if (runId !== offlinePreparationRun) return;
    for (const video of videoRows) {
      const source = existingVideoThumbnail(video.id)?.sourceUrl || video.thumbnail || `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`;
      if (!existingCachedImage(source)) continue;
      rememberVideoThumbnail(video.id, source);
      if (video.thumbnail !== source) database.prepare('UPDATE videos SET thumbnail = ? WHERE video_id = ?').run(source, video.id);
    }
    await cacheImagePhase('avatars', channelAvatars);
    if (runId !== offlinePreparationRun) return;
    await cacheImagePhase('comment avatars', [...commentImageOwners.keys()], source =>
      [...(commentImageOwners.get(source) || [])].some(id => !isYouTubeSourceUnavailable(id)));
    if (runId !== offlinePreparationRun) return;
    const localMetadataPending = reconcileDownloadedMetadata(ids);
    if (!backgroundOnly) {
      networkMode = 'offline';
      database.prepare("INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES ('network_mode', 'offline', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'offline', updated_at = excluded.updated_at").run(new Date().toISOString());
    }
    offlinePreparationRequested = false;
    offlinePreparationPaused = false;
    offlinePreparationBackground = false;
    setOfflinePreparationTarget('online');
    const missingDurations = database.prepare("SELECT COUNT(*) AS count FROM videos WHERE trim(duration) = ''").get().count;
    const durationSummary = missingDurations ? ` ${missingDurations} video lengths remain unavailable.` : '';
    const metadataSummary = localMetadataPending ? ` ${localMetadataPending} downloaded videos still need local metadata; YourTube will retry when Online.` : '';
    offlinePreparation = {
      ...offlinePreparation, status: 'complete', phase: 'complete', completed: offlinePreparation.total,
      message: backgroundOnly
        ? `Background preparation is complete. YourTube remains Online.${durationWarning ? ` ${durationWarning}` : durationSummary}${metadataSummary}`
        : `Offline mode is ready.${durationWarning ? ` ${durationWarning}` : durationSummary}${metadataSummary}`
    };
    saveOfflinePreparationCheckpoint(offlinePreparation);
  })().catch(error => {
    if (runId !== offlinePreparationRun) return;
    if (backgroundOnly) {
      offlinePreparationRequested = false;
      offlinePreparationPaused = false;
      offlinePreparationBackground = false;
      setOfflinePreparationTarget('online');
      offlinePreparation = { ...offlinePreparation, status: 'complete', phase: 'complete', message: `Background preparation stopped with some unavailable items: ${error.message}. YourTube remains Online.` };
      saveOfflinePreparationCheckpoint(offlinePreparation);
      return;
    }
    waitForDownloadsBeforeOffline(runId).then(() => {
      if (runId !== offlinePreparationRun) return;
      networkMode = 'offline';
      database.prepare("INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES ('network_mode', 'offline', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'offline', updated_at = excluded.updated_at").run(new Date().toISOString());
      offlinePreparationRequested = false;
      offlinePreparationPaused = false;
      offlinePreparationBackground = false;
      setOfflinePreparationTarget('online');
      offlinePreparation = { ...offlinePreparation, status: 'complete', message: `Offline mode ready with some unavailable items: ${error.message}` };
      saveOfflinePreparationCheckpoint(offlinePreparation);
    });
  }).finally(() => {
    if (offlinePreparationTask === task) offlinePreparationTask = null;
  });
  offlinePreparationTask = task;
}

function saveDownload(id, status, message = '', progress = 0, stage = '') {
  const now = new Date().toISOString();
  const nowMs = Date.parse(now);
  const savedDownload = database.prepare('SELECT status, acquired_at AS acquiredAt, started_at AS startedAt, expires_at AS expiresAt, expiry_paused_ms AS pausedMs, origin FROM downloads WHERE video_id = ?').get(id) || null;
  const priorStatus = savedDownload?.status || 'absent';
  const previous = savedDownload && ['deleted', 'expired'].includes(savedDownload.status) ? null : savedDownload;
  const mediaFolderImport = savedDownload?.origin === 'media-folder' && status !== 'downloading';
  const acquiredAt = status === 'ready' ? previous?.acquiredAt || now : '';
  const startedAt = previous?.startedAt || (status === 'downloading' ? now : '');
  let expiresAt = '';
  let pausedMs = previous?.pausedMs ?? null;
  if (status === 'ready' && mediaFolderImport) {
    expiresAt = '';
    pausedMs = null;
  } else if (status === 'ready' && autoDeleteEnabled) {
    if (previous?.expiresAt) expiresAt = previous.expiresAt;
    else if (previous && previous.pausedMs !== null) {
      expiresAt = new Date(nowMs + Math.max(0, previous.pausedMs)).toISOString();
      pausedMs = null;
    } else expiresAt = expiryFromAcquisition(acquiredAt);
  } else if (status === 'ready' && previous?.expiresAt) {
    const priorExpiryMs = Date.parse(previous.expiresAt);
    const fallbackExpiryMs = Date.parse(expiryFromAcquisition(acquiredAt));
    pausedMs = Math.max(0, (Number.isFinite(priorExpiryMs) ? priorExpiryMs : fallbackExpiryMs) - nowMs);
  }
  database.prepare(`
    INSERT INTO downloads (video_id, status, message, progress, stage, updated_at, acquired_at, expires_at, expiry_paused_ms, started_at, origin, previously_downloaded) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'yourtube', ?)
    ON CONFLICT(video_id) DO UPDATE SET status = excluded.status, message = excluded.message,
      progress = excluded.progress, stage = excluded.stage, updated_at = excluded.updated_at,
      origin = CASE WHEN excluded.status = 'downloading' THEN 'yourtube' ELSE downloads.origin END,
      previously_downloaded = CASE WHEN excluded.status = 'ready' THEN 1 ELSE downloads.previously_downloaded END,
      acquired_at = CASE WHEN downloads.status IN ('deleted', 'expired') AND excluded.status IN ('downloading', 'ready') THEN excluded.acquired_at
        WHEN downloads.acquired_at = '' AND excluded.status = 'ready' THEN excluded.acquired_at ELSE downloads.acquired_at END,
      expires_at = CASE WHEN downloads.status IN ('deleted', 'expired') AND excluded.status IN ('downloading', 'ready') THEN excluded.expires_at
        WHEN excluded.status = 'ready' THEN excluded.expires_at ELSE downloads.expires_at END,
      expiry_paused_ms = CASE WHEN downloads.status IN ('deleted', 'expired') AND excluded.status IN ('downloading', 'ready') THEN excluded.expiry_paused_ms
        WHEN excluded.status = 'ready' THEN excluded.expiry_paused_ms ELSE downloads.expiry_paused_ms END,
      started_at = CASE WHEN downloads.status IN ('deleted', 'expired') AND excluded.status IN ('downloading', 'ready') THEN excluded.started_at
        WHEN downloads.started_at = '' AND excluded.started_at <> '' THEN excluded.started_at ELSE downloads.started_at END,
      integrity_status = CASE WHEN excluded.status = 'downloading' THEN 'unchecked' ELSE downloads.integrity_status END,
      integrity_checked_at = CASE WHEN excluded.status = 'downloading' THEN '' ELSE downloads.integrity_checked_at END,
      integrity_file_size = CASE WHEN excluded.status = 'downloading' THEN 0 ELSE downloads.integrity_file_size END,
      integrity_file_mtime_ms = CASE WHEN excluded.status = 'downloading' THEN 0 ELSE downloads.integrity_file_mtime_ms END,
      integrity_file_identity = CASE WHEN excluded.status = 'downloading' THEN '' ELSE downloads.integrity_file_identity END,
      integrity_checksum = CASE WHEN excluded.status = 'downloading' THEN '' ELSE downloads.integrity_checksum END
  `).run(id, status, message, progress, stage, now, acquiredAt, expiresAt, pausedMs, startedAt, status === 'ready' ? 1 : 0);
  if (priorStatus !== status) {
    recordSystemAction({
      action: 'download.status_changed', entityType: 'video', entityId: id,
      outcome: status, reasonCode: status === 'error' || status === 'paused' ? sanitizeLedgerText(message, 180) : '',
      sourceComponent: 'download-state-machine', ruleId: 'download-status-transition-v1',
      evidence: sanitizeLedgerText(message, 1000),
      details: { from: priorStatus, to: status, progress: Number(progress) || 0, stage: sanitizeLedgerText(stage, 180), origin: savedDownload?.origin || '' }
    });
  }
  if (status === 'ready') {
    database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
    queueDownloadedMetadata(id);
  }
}

const mediaFolderStableMs = 10_000;
const mediaFolderScanMs = 30_000;
const mediaFolderQuietPeriodMs = 2 * 60_000;
const mediaFolderMissingGraceMs = 5 * 60_000;
let mediaFolderLastChangeAt = Date.now();
const mediaFolderCandidates = new Map();
const mediaFolderMissingCandidates = new Map();
const mediaFolderDeferredRechecks = new Set();
const mediaFolderFailedFingerprints = new Map();
const mediaFolderImports = new Set();
const mediaFolderImportJobs = new Map();
const mediaFolderScanState = { available: false, lastScanAt: '', recognizedFiles: 0, unmatchedFiles: [], error: '' };
let mediaFolderScanPromise = null;
let mediaFolderScanAgain = false;
let mediaFolderScanTimer = null;
const mediaFolderWatchers = new Map();
let mediaFolderWatcherRetryTimer = null;
let torrentWorkerRestartTimer = null;
let torrentWorkerStorageRestart = false;
let torrentWorkerProcess = null;

function releaseDownloadJob(id) {
  const job = jobs.get(id);
  if (job?.stopFallbackTimers instanceof Set) {
    for (const timer of job.stopFallbackTimers) clearTimeout(timer);
    job.stopFallbackTimers.clear();
  }
  jobs.delete(id);
  if (!mediaFolderDeferredRechecks.delete(id)) return;
  mediaFolderCandidates.delete(id);
  mediaFolderFailedFingerprints.delete(id);
  mediaFolderMissingCandidates.delete(id);
  scheduleMediaFolderScan(500);
}

function acquisitionProcessHasExited(child) {
  return Boolean(child && (child.exitCode !== null && child.exitCode !== undefined || child.signalCode));
}

function sendAcquisitionStopSignal(job, signal) {
  const child = job?.process;
  if (!child || typeof child.kill !== 'function') {
    return { sent: false, exited: false, error: 'The acquisition process handle is unavailable.' };
  }
  if (acquisitionProcessHasExited(child)) return { sent: true, exited: true, error: '' };
  try {
    if (child.kill(signal)) return { sent: true, exited: false, error: '' };
  } catch (error) {
    if (error?.code === 'ESRCH' || acquisitionProcessHasExited(child)) return { sent: true, exited: true, error: '' };
    return { sent: false, exited: false, error: error?.message || String(error) };
  }
  if (acquisitionProcessHasExited(child)) return { sent: true, exited: true, error: '' };
  return { sent: false, exited: false, error: `${signal} was not accepted by the acquisition process.` };
}

function scheduleAcquisitionStopFallback(id, job, signal, delayMs) {
  const timer = setTimeout(() => {
    job.stopFallbackTimers?.delete(timer);
    if (serverShuttingDown || jobs.get(id) !== job || !job.stopForSkip || acquisitionProcessHasExited(job.process)) return;

    const result = sendAcquisitionStopSignal(job, signal);
    if (!result.sent) console.warn(`[download] Could not send ${signal} while stopping ${id}: ${result.error}`);
    if (signal === 'SIGTERM') {
      scheduleAcquisitionStopFallback(id, job, 'SIGKILL', 3_000);
      return;
    }
    if (signal === 'SIGKILL' && !result.sent && jobs.get(id) === job && job.stopForSkip) {
      clearAcquisitionStopFallbackTimers(job);
      job.stopForSkip = false;
      delete job.stopPreviousStage;
      job.stage = 'Could not stop acquisition; it is still running.';
      try {
        saveDownload(id, 'downloading', '', job.progress, job.stage);
        recordSystemAction({
          actor: 'user', action: 'download.acquisition_stop_failed', entityType: 'video', entityId: id,
          outcome: 'failed', reasonCode: 'stop-signal-rejected', sourceComponent: 'watch-acquisition-controller',
          ruleId: 'stop-acquisition-and-advance-v1', evidence: 'Graceful and forced process stop signals were rejected; acquisition remains active.',
          details: { error: result.error, stage: job.stage }
        });
      } catch (error) {
        console.error(`[download] Could not persist stop failure for ${id}:`, error);
      }
    }
  }, delayMs);
  job.stopFallbackTimers ??= new Set();
  job.stopFallbackTimers.add(timer);
  timer.unref?.();
}

function clearAcquisitionStopFallbackTimers(job) {
  if (!(job?.stopFallbackTimers instanceof Set)) return;
  for (const timer of job.stopFallbackTimers) clearTimeout(timer);
  job.stopFallbackTimers.clear();
}

function createMediaFolderIntegrityJob() {
  return {
    mediaFolderImport: true,
    progress: 0,
    integrityChecking: false,
    integrityProgress: null,
    integrityPhase: 'Preparing local integrity check…',
    stage: 'Checking file integrity',
    integrityProcesses: new Set(),
    integrityStreams: new Set(),
    pauseRequested: false
  };
}

function markMediaIntegrityPaused(id) {
  const now = new Date().toISOString();
  const message = 'Integrity check paused. Choose Retry to resume checking this local file.';
  saveDownload(id, 'paused', message, 0, 'Integrity check paused');
  database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
    VALUES (?, 0, 'paused', '', ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET attempts = 0, status = 'paused', next_retry_at = '',
      last_error = excluded.last_error, updated_at = excluded.updated_at`).run(id, message, now);
  return message;
}

function parseMediaFilename(name) {
  const match = /^([A-Za-z0-9_-]{11})\.(webm|mp4)$/.exec(String(name || ''));
  return match ? { id: match[1], extension: match[2].toLowerCase() } : null;
}

function sameMediaFileVersion(left, right) {
  return Boolean(left && right
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.dev === right.dev
    && left.ino === right.ino);
}

function scheduleMediaFolderScan(delay = 500) {
  if (serverShuttingDown) return;
  clearTimeout(mediaFolderScanTimer);
  mediaFolderScanTimer = setTimeout(() => {
    mediaFolderScan().catch(error => console.warn('[media-folder] Scan failed:', error.message || error));
  }, delay);
  mediaFolderScanTimer.unref?.();
}

function markMediaFileMissing(id) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(id || '')) || jobs.has(id) || downloadStartingIds.has(id) || mediaFolderImports.has(id) || getStoredMediaPath(id)) return false;
  const result = database.prepare(`UPDATE downloads SET status = 'deleted',
    message = 'The media file is no longer in the media folder. Saved video metadata was retained.',
    progress = 0, stage = 'File missing from media folder', updated_at = ?
    WHERE video_id = ? AND status = 'ready'`).run(new Date().toISOString(), id);
  if (result.changes) {
    mediaFolderCandidates.delete(id);
    mediaFolderFailedFingerprints.delete(id);
  }
  return result.changes > 0;
}

function ensureMediaFolderStub(id, now, kind = 'normal') {
  const existing = database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id);
  if (existing) {
    if (kind === 'short') {
      database.prepare("UPDATE videos SET kind = 'short' WHERE video_id = ?").run(id);
      isolateShortFromStandardFlows(id);
    }
    return false;
  }
  database.prepare(`INSERT OR IGNORE INTO videos
    (video_id, url, title, channel, channel_key, channel_url, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
    VALUES (?, ?, ?, '', '', '', ?, '', '', 'Imported from the YourTube media folder.', ?, 'search', '', 0, ?, ?)`)
    .run(id, `https://www.youtube.com/watch?v=${id}`, id, `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, kind, now, now);
  database.prepare(`INSERT OR IGNORE INTO video_provisions (video_id, category, first_seen, last_seen)
    VALUES (?, 'media-folder', ?, ?)`).run(id, now, now);
  recordVideoProvenance(id, null, now, { sourceType: 'media-folder', sourceKey: id, sourceLabel: 'Media folder' });
  return true;
}

function storedTorrentPieceProofMatchesFile(id, file) {
  const source = database.prepare(`SELECT info_hash AS infoHash, torrent_path AS torrentPath,
    file_extension AS fileExtension, file_size_bytes AS fileSizeBytes
    FROM torrent_media_sources WHERE video_id = ?`).get(id);
  if (!source || !file?.isFile() || Number(source.fileSizeBytes) !== file.size
    || !['mp4', 'webm'].includes(String(source.fileExtension || '').toLowerCase())) return false;
  const integrity = database.prepare(`SELECT integrity_status AS status, integrity_file_size AS fileSize,
    integrity_file_mtime_ms AS fileMtimeMs, integrity_file_identity AS fileIdentity
    FROM downloads WHERE video_id = ?`).get(id);
  if (integrity?.status !== 'torrent-verified'
    || Number(integrity.fileSize) !== file.size
    || Math.abs(Number(integrity.fileMtimeMs) - file.mtimeMs) >= 1
    || !integrity.fileIdentity
    || integrity.fileIdentity !== mediaIntegrityFileIdentity(file)) return false;
  let metadata = {};
  try { metadata = JSON.parse(database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value || '{}'); } catch {}
  const torrent = metadata?.torrent;
  const fingerprint = torrent?.fingerprint;
  return ['qBittorrent', 'WebTorrent', 'YourTube BitTorrent v1 piece hashes'].includes(String(torrent?.pieceVerification || ''))
    && fingerprint?.scheme === 'btih-v1-file'
    && fingerprint.infoHash === source.infoHash
    && fingerprint.path === source.torrentPath
    && Number(fingerprint.fileSizeBytes) === file.size;
}

async function importMediaFolderFile(id, filePath, observedStats, fingerprint, kind = 'normal', origin = 'media-folder') {
  if (serverShuttingDown || mediaFolderImports.has(id) || integrityVerificationJobs.has(id) || jobs.has(id) || downloadStartingIds.has(id) || isAcquisitionExcluded(id)) return;
  mediaFolderImports.add(id);
  try {
    const activeDownload = database.prepare("SELECT status, origin FROM downloads WHERE video_id = ?").get(id);
    if (activeDownload?.status === 'downloading') return;
    const before = await stat(filePath).catch(() => null);
    if (!before || !sameMediaFileVersion(before, observedStats)) return;

    // The stable final file is now owned by the local integrity queue. Any
    // leftover retry record must not compete with this work as a downloader job.
    database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
    const now = new Date().toISOString();
    ensureMediaFolderStub(id, now, kind);
    const prior = database.prepare(`SELECT status, origin, integrity_status AS integrityStatus,
      integrity_file_size AS integrityFileSize, integrity_file_mtime_ms AS integrityFileMtimeMs,
      integrity_file_identity AS integrityFileIdentity FROM downloads WHERE video_id = ?`).get(id);
    if (!keepTranscriptionAudio && origin === 'torrent-import' && prior?.status === 'importing'
      && prior.origin === 'torrent-import' && storedTorrentPieceProofMatchesFile(id, before)) {
      const sourceChecksum = database.prepare('SELECT payload_checksum AS value FROM torrent_media_sources WHERE video_id = ?').get(id)?.value || '';
      const readyAt = new Date().toISOString();
      database.prepare(`UPDATE downloads SET status = 'ready', integrity_status = 'torrent-verified', integrity_checked_at = ?,
        integrity_file_size = ?, integrity_file_mtime_ms = ?, integrity_file_identity = ?, integrity_checksum = ?,
        previously_downloaded = 1, acquired_at = COALESCE(NULLIF(acquired_at, ''), ?), expires_at = '', expiry_paused_ms = NULL,
        message = 'Recovered from the stored torrent piece verification; skipped the duplicate media scan.',
        progress = 100, stage = 'Ready to play', updated_at = ?, origin = 'torrent-import' WHERE video_id = ?`)
        .run(readyAt, before.size, before.mtimeMs, mediaIntegrityFileIdentity(before), sourceChecksum, readyAt, readyAt, id);
      database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
      database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
      await recordMediaAcquisitionEvent(id);
      mediaFolderCandidates.set(id, { fingerprint, firstSeenAt: Date.now(), checked: true });
      mediaFolderFailedFingerprints.delete(id);
      console.log(`[media-folder] Recovered torrent-verified media ${id}; skipped FFmpeg integrity decoding.`);
      return;
    }
    if (origin === 'torrent-import' && prior?.status === 'ready'
      && prior.origin === 'torrent-import' && prior.integrityStatus === 'torrent-verified'
      && Number(prior.integrityFileSize) === before.size
      && Math.abs(Number(prior.integrityFileMtimeMs) - before.mtimeMs) < 1
      && prior.integrityFileIdentity === mediaIntegrityFileIdentity(before)
      && torrentMediaSource(id)) {
      mediaFolderCandidates.set(id, { fingerprint, firstSeenAt: Date.now(), checked: true });
      mediaFolderFailedFingerprints.delete(id);
      await recordMediaAcquisitionEvent(id);
      return;
    }
    if (prior?.status === 'ready' && ['verified', 'container-checked'].includes(prior.integrityStatus)) {
      try {
        await verifyLocalMediaIntegrity(id);
        mediaFolderCandidates.set(id, { fingerprint, firstSeenAt: Date.now(), checked: true });
      } catch (error) {
        const message = await recordMediaIntegrityFailure(id, error);
        if (getStoredMediaPath(id)) mediaFolderFailedFingerprints.set(id, fingerprint);
        else mediaFolderCandidates.delete(id);
        console.warn(`[media-folder] Could not refresh integrity for ${id}:`, message);
      }
      return;
    }
    if (mediaFolderFailedFingerprints.get(id) === fingerprint) return;

    const importMessage = origin === 'torrent-import'
      ? 'Checking torrent media before marking it ready.'
      : 'Checking a media file found in the media folder.';
    database.prepare(`INSERT INTO downloads (video_id, status, message, progress, stage, updated_at, origin)
      VALUES (?, 'importing', ?, 0, 'Checking file integrity', ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET status = 'importing', message = excluded.message,
        progress = 0, stage = excluded.stage, updated_at = excluded.updated_at, origin = excluded.origin`)
      .run(id, importMessage, now, origin);
    const integrityJob = createMediaFolderIntegrityJob();
    mediaFolderImportJobs.set(id, integrityJob);
    try {
      const verification = verifyLocalMediaIntegrity(id, { downloadJob: integrityJob });
      if (integrityJob.integrityQueued) {
        database.prepare(`UPDATE downloads SET stage = 'Queued for integrity check',
          message = 'Waiting for the current local integrity check to finish.', updated_at = ? WHERE video_id = ?`)
          .run(new Date().toISOString(), id);
      }
      await verification;
      throwIfIntegrityPaused(integrityJob);
      const currentPath = getStoredMediaPath(id);
      const after = currentPath ? await stat(currentPath).catch(() => null) : null;
      if (!after || !sameMediaFileVersion(after, before)) {
        throw Object.assign(new Error('The media file changed while YourTube was checking it. It will be checked again once copying finishes.'), { code: 'MEDIA_CHANGED' });
      }
      throwIfIntegrityPaused(integrityJob);
      const acquiredAt = new Date().toISOString();
      const readyMessage = origin === 'torrent-import' ? 'Imported from a torrent collection.' : 'Imported from the YourTube media folder.';
      database.prepare(`UPDATE downloads SET status = 'ready', previously_downloaded = 1, message = ?,
        progress = 100, stage = 'Ready to play', updated_at = ?, acquired_at = ?, expires_at = '',
        expiry_paused_ms = NULL, started_at = '', origin = ? WHERE video_id = ?`)
        .run(readyMessage, acquiredAt, acquiredAt, origin, id);
      database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
      database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
      queueDownloadedMetadata(id);
      await recordMediaAcquisitionEvent(id);
      mediaFolderFailedFingerprints.delete(id);
      mediaFolderCandidates.set(id, { fingerprint, firstSeenAt: Date.now(), checked: true });
      console.log(`[media-folder] Added local media ${id} to the library (${origin}).`);
    } catch (error) {
      if (error.code === 'INTEGRITY_PAUSED') {
        markMediaIntegrityPaused(id);
        mediaFolderCandidates.set(id, { fingerprint, firstSeenAt: Date.now(), checked: true });
      } else if (error.code === 'MEDIA_CHANGED') {
        database.prepare(`UPDATE downloads SET status = 'error', message = ?, progress = 0,
          stage = 'Waiting for a stable file', updated_at = ?, origin = ? WHERE video_id = ?`)
          .run(String(error.message || 'The media file changed while it was being checked.').slice(0, 1000), new Date().toISOString(), origin, id);
      } else {
        const message = await recordMediaIntegrityFailure(id, error);
        if (getStoredMediaPath(id)) mediaFolderFailedFingerprints.set(id, fingerprint);
        else mediaFolderCandidates.delete(id);
        console.warn(`[media-folder] Could not import ${id}:`, message);
      }
    }
  } catch (error) {
    console.warn(`[media-folder] Could not inspect ${id}:`, error.message || error);
  } finally {
    mediaFolderImportJobs.delete(id);
    mediaFolderImports.delete(id);
    if (mediaFolderDeferredRechecks.delete(id)) {
      mediaFolderCandidates.delete(id);
      mediaFolderFailedFingerprints.delete(id);
      mediaFolderMissingCandidates.delete(id);
    }
    scheduleMediaFolderScan(500);
  }
}

async function scanMediaFolderOnce() {
  if (serverShuttingDown) return;
  clearInterruptedMediaImportRetries.run();
  const mediaEntries = new Map();
  const unmatchedFiles = [];
  let availableRootCount = 0;
  const rootErrors = [];
  for (const [rootIndex, root] of mediaStorageRoots.entries()) {
    let rootEntries;
    try {
      if (!await mediaStorageRootIsMounted(root.directory)) throw new Error('The external volume is not mounted.');
      const directoryInfo = await stat(root.directory);
      if (!directoryInfo.isDirectory()) throw new Error('The configured media path is not a folder.');
      rootEntries = await readdir(root.directory, { withFileTypes: true });
      availableRootCount += 1;
    } catch (error) {
      rootErrors.push(`${root.directory}: ${String(error.message || 'unavailable')}`);
      continue;
    }
    const sources = [
      { directory: root.torrents, kind: 'normal', origin: 'torrent-import' },
      { directory: root.directory, entries: rootEntries, kind: 'normal' },
      { directory: root.shorts, kind: 'short' }
    ];
    for (const source of sources) {
      let entries = source.entries;
      if (!entries) {
        try { entries = await readdir(source.directory, { withFileTypes: true }); }
        catch (error) {
          if (error.code !== 'ENOENT') rootErrors.push(`${source.directory}: ${String(error.message || 'unreadable')}`);
          continue;
        }
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const extension = path.extname(entry.name).slice(1).toLowerCase();
        if (!Object.hasOwn(mediaContentTypes, extension)) continue;
        const parsed = parseMediaFilename(entry.name);
        if (!parsed) { if (unmatchedFiles.length < 100) unmatchedFiles.push(entry.name); continue; }
        const current = mediaEntries.get(parsed.id);
        const preferred = !current || rootIndex < current.rootIndex || rootIndex === current.rootIndex && (
          source.origin === 'torrent-import' && current.origin !== 'torrent-import'
          || current.kind !== source.kind && source.kind === 'short'
          || current.kind === source.kind && parsed.extension === 'webm' && current.extension !== 'webm'
        );
        if (preferred) {
          mediaEntries.set(parsed.id, {
            ...parsed, kind: source.kind, origin: source.origin || 'media-folder',
            filePath: path.join(source.directory, entry.name), rootIndex
          });
        }
      }
    }
  }
  if (!availableRootCount) {
    mediaFolderScanState.available = false;
    mediaFolderScanState.error = rootErrors.join(' · ') || 'No configured media folder is available.';
    mediaFolderScanState.lastScanAt = new Date().toISOString();
    return;
  }
  mediaFolderScanState.available = true;
  mediaFolderScanState.error = rootErrors.join(' · ');
  mediaFolderScanState.recognizedFiles = mediaEntries.size;
  mediaFolderScanState.unmatchedFiles = unmatchedFiles;
  const nowMs = Date.now();
  const pausedMediaFolderImports = new Set(database.prepare(`SELECT d.video_id AS id
    FROM downloads d JOIN download_retry_queue q ON q.video_id = d.video_id
    WHERE d.origin = 'media-folder' AND d.status = 'paused' AND q.status = 'paused'`).all().map(row => row.id));
  let queuedImport = false;
  for (const [id, entry] of mediaEntries) {
    if (serverShuttingDown) return;
    if (jobs.has(id) || downloadStartingIds.has(id) || mediaFolderImports.has(id) || mediaFolderImportJobs.has(id) || pausedMediaFolderImports.has(id)) continue;
    const info = await stat(entry.filePath).catch(() => null);
    if (!info || info.size <= 0) continue;
    const fingerprint = `${entry.filePath}:${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const previous = mediaFolderCandidates.get(id);
    const priorDownload = database.prepare(`SELECT status, stage, origin, integrity_status AS integrityStatus,
      integrity_file_size AS integrityFileSize, integrity_file_mtime_ms AS integrityFileMtimeMs,
      integrity_file_identity AS integrityFileIdentity FROM downloads WHERE video_id = ?`).get(id);
    if (entry.origin === 'torrent-import' && priorDownload?.status === 'ready'
      && priorDownload.origin === 'torrent-import' && priorDownload.integrityStatus === 'torrent-verified'
      && Number(priorDownload.integrityFileSize) === info.size
      && Math.abs(Number(priorDownload.integrityFileMtimeMs) - info.mtimeMs) < 1
      && priorDownload.integrityFileIdentity === mediaIntegrityFileIdentity(info)
      && torrentMediaSource(id)) {
      mediaFolderCandidates.set(id, { fingerprint, firstSeenAt: nowMs, checked: true });
      mediaFolderFailedFingerprints.delete(id);
      mediaFolderMissingCandidates.delete(id);
      void recordMediaAcquisitionEvent(id);
      continue;
    }
    const restoreExistingLibraryItem = ['deleted', 'expired'].includes(priorDownload?.status)
      || priorDownload?.status === 'error' && priorDownload.stage === 'Waiting for media-folder scan'
      || priorDownload?.status === 'importing' && priorDownload.origin === 'torrent-import';
    if (!previous || previous.fingerprint !== fingerprint) {
      mediaFolderCandidates.set(id, { fingerprint, firstSeenAt: nowMs, checked: false });
      queuedImport = true;
      continue;
    }
    // A checked fingerprint only means this file was checked once. If the
    // library row was later marked deleted/expired while a copy was restored
    // into the media folder, revalidate it and restore its ready state.
    if (previous.checked && !restoreExistingLibraryItem) continue;
    if (mediaFolderFailedFingerprints.get(id) === fingerprint && !restoreExistingLibraryItem) continue;
    if (nowMs - previous.firstSeenAt < mediaFolderStableMs) { queuedImport = true; continue; }
    // Keep a small visible queue of local integrity work. Verification itself is
    // serialized by verifyLocalMediaIntegrity; the cap avoids creating thousands
    // of pending jobs when a large media volume is attached.
    if (mediaFolderImports.size >= 3) { queuedImport = true; continue; }
    void importMediaFolderFile(id, entry.filePath, info, fingerprint, entry.kind, entry.origin);
  }

  if (!mediaDirectoryIsExternal && !externalMediaTargetUnavailable) {
    const readyRows = database.prepare("SELECT video_id AS id FROM downloads WHERE status = 'ready'").all();
    const readyIds = new Set(readyRows.map(row => row.id));
    for (const id of mediaFolderMissingCandidates.keys()) {
      if (!readyIds.has(id)) mediaFolderMissingCandidates.delete(id);
    }
    for (const row of readyRows) {
      if (mediaEntries.has(row.id)) {
        mediaFolderMissingCandidates.delete(row.id);
        continue;
      }
      // During a bulk copy, files arrive in waves. Do not interpret the gaps
      // between those arrivals as deletions; wait for a quiet folder window.
      if (nowMs - mediaFolderLastChangeAt < mediaFolderQuietPeriodMs) {
        queuedImport = true;
        continue;
      }
      const firstMissingAt = mediaFolderMissingCandidates.get(row.id);
      if (!firstMissingAt) {
        mediaFolderMissingCandidates.set(row.id, nowMs);
        queuedImport = true;
        continue;
      }
      if (nowMs - firstMissingAt < mediaFolderMissingGraceMs) {
        queuedImport = true;
        continue;
      }
      if (markMediaFileMissing(row.id)) mediaFolderMissingCandidates.delete(row.id);
    }
  }
  mediaFolderScanState.lastScanAt = new Date().toISOString();
  if (queuedImport) scheduleMediaFolderScan(mediaFolderImports.size > 0 ? 15_000 : mediaFolderStableMs);
  else if (mediaFolderMissingCandidates.size) scheduleMediaFolderScan(15_000);
}

function mediaFolderScan() {
  if (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) {
    mediaFolderScanAgain = true;
    return Promise.resolve();
  }
  if (mediaFolderScanPromise) {
    mediaFolderScanAgain = true;
    return mediaFolderScanPromise;
  }
  mediaFolderScanPromise = (async () => {
    do {
      mediaFolderScanAgain = false;
      await scanMediaFolderOnce();
    } while (mediaFolderScanAgain);
  })();
  return mediaFolderScanPromise.finally(() => { mediaFolderScanPromise = null; });
}

function attachMediaFolderWatcher() {
  if (serverShuttingDown) return;
  const scheduleWatcherRetry = () => {
    if (serverShuttingDown) return;
    if (mediaFolderWatcherRetryTimer) return;
    mediaFolderWatcherRetryTimer = setTimeout(() => {
      mediaFolderWatcherRetryTimer = null;
      attachMediaFolderWatcher();
    }, 10_000);
    mediaFolderWatcherRetryTimer.unref?.();
  };
  const attach = directory => {
    const watchPath = path.resolve(directory);
    if (mediaFolderWatchers.has(watchPath)) return;
    try {
      const watcher = watchFileSystem(watchPath, { persistent: false }, (eventType, filename) => {
        mediaFolderLastChangeAt = Date.now();
        const name = filename?.toString() || '';
        const parsed = parseMediaFilename(name);
        if (parsed) {
          const activeJob = jobs.get(parsed.id);
          if (downloadStartingIds.has(parsed.id) || activeJob?.integrityChecking || mediaFolderImports.has(parsed.id)) {
            // A copy that overlaps a download start or the final integrity pass
            // must be checked again after that operation releases the file.
            mediaFolderDeferredRechecks.add(parsed.id);
          } else if (!activeJob && !mediaFolderImports.has(parsed.id)) {
            // USB/rsync tools may preserve mtime. Invalidate the observed file
            // signature so the stored SHA-256 is compared with the new bytes.
            mediaFolderCandidates.delete(parsed.id);
            mediaFolderFailedFingerprints.delete(parsed.id);
            mediaFolderMissingCandidates.delete(parsed.id);
          }
        }
        scheduleMediaFolderScan(600);
      });
      mediaFolderWatchers.set(watchPath, watcher);
      watcher.on('error', error => {
        console.warn(`[media-folder] Watcher disconnected for ${watchPath}:`, error.message || error);
        watcher.close();
        if (mediaFolderWatchers.get(watchPath) === watcher) mediaFolderWatchers.delete(watchPath);
        scheduleWatcherRetry();
      });
    } catch { scheduleWatcherRetry(); }
  };
  for (const root of mediaStorageRoots) {
    attach(root.directory);
    attach(root.shorts);
    attach(root.torrents);
  }
}

function handleMediaFolderChange() {
  if (serverShuttingDown) return;
  attachMediaFolderWatcher();
  mediaFolderScan().catch(error => console.warn('[media-folder] Scan failed:', error.message || error));
}

function mediaFolderStatus() {
  const imports = database.prepare(`SELECT d.video_id AS videoId, COALESCE(v.title, d.video_id) AS title,
    COALESCE(v.channel, '') AS channel, d.status, d.stage AS phase, d.message, d.updated_at AS updatedAt
    FROM downloads d LEFT JOIN videos v ON v.video_id = d.video_id
    WHERE d.status = 'importing' AND d.origin = 'media-folder'
    ORDER BY d.updated_at DESC LIMIT 20`).all();
  const integrityJobs = [...mediaFolderImportJobs.entries()];
  const checkingFiles = integrityJobs.slice(0, 20).map(([videoId, job]) => {
    const video = database.prepare('SELECT title, channel FROM videos WHERE video_id = ?').get(videoId);
    return {
      videoId, title: video?.title || videoId, channel: video?.channel || '',
      status: job.integrityChecking ? 'checking' : 'queued'
    };
  });
  return {
    available: mediaFolderScanState.available,
    configuredSeparately: Boolean(configuredExternalMediaDirectory || mediaDirectoryIsExternal),
    externalVolumeUnavailable: externalMediaTargetUnavailable,
    externalVolumeAvailable: Boolean(externalStorageTarget),
    storagePreference: mediaStoragePreference,
    requestedStorageDestination: mediaStorageMoveRequested,
    storageRoots: mediaStorageRoots.map((root, index) => ({ path: root.directory, primary: index === 0 })),
    storage: {
      ...mediaStorageStatus,
      waitingFor: [...(mediaStorageStatus.waitingFor || [])],
      lastEvent: mediaStorageStatus.lastEvent ? { ...mediaStorageStatus.lastEvent } : null,
      lastMove: lastMediaStorageMove ? { ...lastMediaStorageMove } : null
    },
    lastScanAt: mediaFolderScanState.lastScanAt,
    recognizedFiles: mediaFolderScanState.recognizedFiles,
    unmatchedFiles: mediaFolderScanState.unmatchedFiles,
    error: externalMediaTargetUnavailable
      ? 'USB media volume is not mounted. YourTube is using local storage and will switch assets when the volume appears.'
      : mediaFolderScanState.error,
    checkingCount: integrityJobs.filter(([, job]) => job.integrityChecking).length,
    queuedCount: integrityJobs.filter(([, job]) => job.integrityQueued).length,
    reconciliationPending: Number(database.prepare("SELECT COUNT(*) AS count FROM media_storage_conflicts WHERE status = 'unresolved'").get()?.count) || 0,
    checkingFiles,
    importing: imports
  };
}

const mediaStorageConflictSelect = `SELECT c.conflict_id AS id, c.migration_id AS migrationId,
  c.category, c.relative_path AS relativePath, c.video_id AS videoId,
  c.source_path AS sourcePath, c.destination_path AS destinationPath,
  c.source_label AS sourceLabel, c.destination_label AS destinationLabel,
  c.source_sha256 AS sourceSha256, c.destination_sha256 AS destinationSha256,
  c.expected_sha256 AS expectedSha256, c.source_size AS sourceSize,
  c.destination_size AS destinationSize, c.reason, c.status, c.decision,
  c.created_at AS createdAt, c.updated_at AS updatedAt, c.resolved_at AS resolvedAt,
  COALESCE(v.title, '') AS title, COALESCE(v.channel, '') AS channel, '' AS sourceUrl
  FROM media_storage_conflicts c
  LEFT JOIN videos v ON v.video_id = c.video_id`;

function readMediaStorageConflict(id) {
  const row = database.prepare(`${mediaStorageConflictSelect} WHERE c.conflict_id = ?`).get(id);
  if (!row) return null;
  const identity = storageFileIdentity(row.category, row.relativePath);
  const sourceUrl = identity.imageKey
    ? database.prepare('SELECT source_url AS url FROM cached_images WHERE image_key = ?').get(identity.imageKey)?.url || ''
    : '';
  return { ...row, sourceUrl, title: row.title || path.basename(row.relativePath),
    sourceExists: existsSync(row.sourcePath), destinationExists: existsSync(row.destinationPath) };
}

function listMediaStorageConflicts({ status = 'unresolved', limit = 500 } = {}) {
  const query = `${mediaStorageConflictSelect}
    WHERE c.status = ? ORDER BY c.updated_at DESC, c.category, c.relative_path${limit === null ? '' : ' LIMIT ?'}`;
  const rows = limit === null ? database.prepare(query).all(status) : database.prepare(query).all(status, limit);
  return rows.map(row => {
    const identity = storageFileIdentity(row.category, row.relativePath);
    const sourceUrl = identity.imageKey
      ? database.prepare('SELECT source_url AS url FROM cached_images WHERE image_key = ?').get(identity.imageKey)?.url || ''
      : '';
    return { ...row, sourceUrl, title: row.title || path.basename(row.relativePath),
      sourceExists: existsSync(row.sourcePath), destinationExists: existsSync(row.destinationPath) };
  });
}

function mediaStorageRootsForCategory(category, target) {
  const externalMedia = target?.mediaDirectory || configuredExternalMediaDirectory;
  const externalRoot = target?.volumeRoot || configuredVolumeRoot(externalMedia || '');
  const byCategory = category === 'images'
    ? [localImageCacheDirectory, target?.imageCacheDirectory]
    : category === 'quarantine'
      ? [localQuarantineDirectory, target?.quarantineDirectory]
      : category === 'transcription'
        ? [localTranscriptionAudioDirectory, target?.transcriptionAudioDirectory]
        : [localMediaDirectory, externalMedia, ...fallbackMediaDirectories];
  return { roots: [...new Set(byCategory.filter(Boolean).map(value => path.resolve(value)))], externalRoot };
}

async function assertStorageConflictPath(filePath, category, target, { allowMissing = false } = {}) {
  const absolute = path.resolve(filePath);
  const { roots, externalRoot } = mediaStorageRootsForCategory(category, target);
  const root = roots.find(candidate => {
    const relative = path.relative(candidate, absolute);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
  if (!root) throw new Error('The saved conflict path is outside YourTube storage roots. No files were changed.');
  const volumeRoot = externalRoot && path.relative(path.resolve(externalRoot), absolute);
  if (externalRoot && volumeRoot !== '..' && volumeRoot !== '' && !volumeRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(volumeRoot)) {
    await assertExternalStorageAvailable(target);
  }
  const rootReal = await realpath(root);
  const fileStat = await lstat(absolute).catch(error => allowMissing && error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!fileStat) return { root, rootReal, absolute, missing: true };
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) throw new Error('A conflict path is no longer a regular file. YourTube left it untouched.');
  const fileReal = await realpath(absolute);
  const relative = path.relative(rootReal, fileReal);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('A conflict path resolves outside the selected storage root. YourTube left it untouched.');
  }
  return { root, rootReal, absolute, missing: false };
}

async function resolveMediaStorageConflict(conflict, decision, target) {
  if (!['source', 'destination', 'both'].includes(decision)) throw new Error('Choose a source copy, destination copy, or keep both.');
  const sourcePath = await assertStorageConflictPath(conflict.sourcePath, conflict.category, target, { allowMissing: decision === 'destination' });
  const destinationPath = await assertStorageConflictPath(conflict.destinationPath, conflict.category, target, { allowMissing: decision === 'source' });
  const sourceInfo = sourcePath.missing ? null : await stat(sourcePath.absolute);
  const destinationInfo = destinationPath.missing ? null : await stat(destinationPath.absolute);
  const [sourceSha, destinationSha] = await Promise.all([
    sourceInfo ? hashFileSha256(sourcePath.absolute) : '',
    destinationInfo ? hashFileSha256(destinationPath.absolute) : ''
  ]);
  const changed = sourceSha !== conflict.sourceSha256 || destinationSha !== conflict.destinationSha256;
  if (changed) {
    const now = new Date().toISOString();
    database.prepare(`UPDATE media_storage_conflicts SET source_sha256 = ?, destination_sha256 = ?,
      source_size = ?, destination_size = ?, reason = 'files-changed-since-review',
      status = 'unresolved', decision = '', updated_at = ?, resolved_at = '' WHERE conflict_id = ?`)
      .run(sourceSha, destinationSha, sourceInfo?.size || 0, destinationInfo?.size || 0, now, conflict.id);
    recordMediaStorageAction({ actor: 'system', action: 'media.storage_conflict_refreshed',
      entityType: conflict.videoId ? 'video' : 'storage-asset', entityId: conflict.videoId || conflict.id,
      outcome: 'needs-user-review', reasonCode: 'file-changed-after-scan', sourceComponent: 'media-storage',
      evidence: 'A copy changed after the comparison was shown; YourTube refreshed the evidence and made no file changes.',
      details: { conflictId: conflict.id, sourceSha256: sourceSha, destinationSha256: destinationSha } });
    return { stale: true };
  }
  if (decision === 'source' && !sourceInfo) throw new Error('The source copy is no longer present. Refresh the comparison before choosing.');
  if (decision !== 'source' && !destinationInfo) throw new Error('The destination copy is no longer present. Refresh the comparison before choosing.');
  if (decision === 'both' && (!sourceInfo || !destinationInfo)) throw new Error('Both copies must still be present to keep both.');

  const selectedSha = decision === 'source' ? sourceSha : decision === 'destination' ? destinationSha : '';
  if (decision === 'source') {
    await installVerifiedStorageCopy(sourcePath.absolute, destinationPath.absolute, sourceSha, () => {}, {
      assertAvailable: () => assertExternalStorageAvailable(target)
    });
  } else if (decision === 'destination') {
    await assertExternalStorageAvailable(target);
    await unlink(sourcePath.absolute);
  }

  const now = new Date().toISOString();
  const status = decision === 'both' ? 'preserved' : 'resolved';
  database.prepare(`UPDATE media_storage_conflicts SET status = ?, decision = ?, updated_at = ?, resolved_at = ? WHERE conflict_id = ?`)
    .run(status, decision, now, now, conflict.id);
  if (conflict.videoId) {
    if (decision === 'both') mediaStorageConflicts.add(conflict.videoId);
    else {
      const another = database.prepare(`SELECT 1 FROM media_storage_conflicts WHERE video_id = ? AND status = 'unresolved' LIMIT 1`).get(conflict.videoId);
      if (!another) mediaStorageConflicts.delete(conflict.videoId);
    }
    if (selectedSha && conflict.expectedSha256 && selectedSha !== conflict.expectedSha256) {
      database.prepare(`UPDATE downloads SET integrity_status = 'unchecked', integrity_checked_at = '',
        integrity_file_size = 0, integrity_file_mtime_ms = 0, integrity_file_identity = '', integrity_checksum = ''
        WHERE video_id = ?`).run(conflict.videoId);
    }
  }
  recordMediaStorageAction({ actor: 'user', action: 'media.storage_conflict_decided',
    entityType: conflict.videoId ? 'video' : 'storage-asset', entityId: conflict.videoId || conflict.id,
    outcome: decision === 'both' ? 'preserved-both' : `used-${decision}`, reasonCode: 'explicit-user-reconciliation',
    sourceComponent: 'media-storage', evidence: 'The user chose how to handle two different file copies after reviewing their comparison.',
    details: { conflictId: conflict.id, migrationId: conflict.migrationId, category: conflict.category,
      relativePath: conflict.relativePath, sourcePath: conflict.sourcePath, destinationPath: conflict.destinationPath,
      sourceSha256: sourceSha, destinationSha256: destinationSha, expectedSha256: conflict.expectedSha256,
      decision, selectedSha256: selectedSha } });
  return { stale: false, status, decision };
}

async function recordMediaAcquisitionEvent(id) {
  try {
    const filePath = getStoredMediaPath(id);
    if (!filePath) return;
    const file = await stat(filePath);
    if (!file.isFile()) return;
    const saved = database.prepare(`SELECT integrity_checksum AS checksum FROM downloads
      WHERE video_id = ? AND status = 'ready'`).get(id);
    const video = database.prepare('SELECT kind FROM videos WHERE video_id = ?').get(id);
    if (!saved || !video) return;
    const checksum = String(saved.checksum || '');
    const torrentSource = torrentMediaSource(id);
    const acquisitionFingerprint = checksum || (torrentSource
      ? `btih-v1:${torrentSource.infoHash}:${torrentSource.torrentPath}:${file.size}`
      : '');
    const fileIdentity = createHash('sha256')
      .update(`${id}\u0000${acquisitionFingerprint}\u0000${file.size}\u0000${file.mtimeMs.toFixed(3)}`)
      .digest('hex');
    if (database.prepare('SELECT 1 FROM media_acquisition_events WHERE file_identity = ?').get(fileIdentity)) return;
    const previousAcquisitions = database.prepare('SELECT COUNT(*) AS total FROM media_acquisition_events WHERE video_id = ?').get(id).total;
    const provider = videoSourceProvider(id);
    const method = provider === 'torrent' ? 'torrent-import' : 'yt-dlp';
    const result = database.prepare(`INSERT OR IGNORE INTO media_acquisition_events
      (video_id, provider, kind, file_size_bytes, file_checksum, file_mtime_ms, file_identity, is_redownload, acquired_at, method)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, provider, video.kind === 'short' ? 'short' : 'video', file.size,
        checksum, file.mtimeMs, fileIdentity, previousAcquisitions > 0 ? 1 : 0, new Date().toISOString(), method);
    if (result.changes) invalidateHistoryOverviewCache();
  } catch (error) {
    console.warn(`[acquisition-history] Could not record completed media ${id}:`, error.message || error);
  }
}

async function markFreshMediaAcquisition(id) {
  const acquiredAt = new Date().toISOString();
  const expiresAt = autoDeleteEnabled ? expiryFromAcquisition(acquiredAt) : '';
  try {
    const sourceWasUnavailable = isYouTubeSourceUnavailable(id);
    recordYouTubeSourceAvailable(id, { confirmedDownload: true });
    database.prepare(`UPDATE downloads SET acquired_at = ?, expires_at = ?, expiry_paused_ms = NULL
      WHERE video_id = ? AND status = 'ready'`).run(acquiredAt, expiresAt, id);
    if (sourceWasUnavailable) {
      updateDownloadedMetadata(id, 'pending', 'queued', 'The media was reacquired successfully; refreshing its local metadata.', { attempts: 0, nextAttemptAt: '' });
    }
    await recordMediaAcquisitionEvent(id);
  } catch (error) { console.warn(`[downloads] Could not refresh acquisition time for ${id}:`, error.message || error); }
}

let recentAcquisitionReconcileAt = 0;
let recentAcquisitionReconcilePromise = null;

async function reconcileRecentlyReacquiredMedia(recentCutoff) {
  if (recentAcquisitionReconcilePromise) return recentAcquisitionReconcilePromise;
  if (Date.now() - recentAcquisitionReconcileAt < 10_000) return;
  recentAcquisitionReconcilePromise = (async () => {
    const candidates = database.prepare(`SELECT video_id AS id, acquired_at AS acquiredAt
      FROM downloads WHERE status = 'ready' AND acquired_at < ? AND updated_at >= ?
      ORDER BY updated_at DESC LIMIT 250`).all(recentCutoff, recentCutoff);
    await Promise.all(candidates.map(async item => {
      const mediaPath = getStoredMediaPath(item.id);
      if (!mediaPath) return;
      let mediaStat;
      try { mediaStat = await stat(mediaPath); } catch { return; }
      const previousAcquiredAt = Date.parse(item.acquiredAt || '');
      if (!Number.isFinite(previousAcquiredAt) || mediaStat.mtimeMs <= previousAcquiredAt + 5000) return;
      const acquiredAt = new Date(mediaStat.mtimeMs).toISOString();
      const expiresAt = autoDeleteEnabled ? expiryFromAcquisition(acquiredAt) : '';
      database.prepare(`UPDATE downloads SET acquired_at = ?, expires_at = ?, expiry_paused_ms = NULL
        WHERE video_id = ? AND status = 'ready' AND acquired_at = ?`)
        .run(acquiredAt, expiresAt, item.id, item.acquiredAt);
    }));
  })();
  try { await recentAcquisitionReconcilePromise; }
  catch (error) { console.warn('[downloads-recent] Could not reconcile a redownload timestamp:', error.message || error); }
  finally {
    recentAcquisitionReconcileAt = Date.now();
    recentAcquisitionReconcilePromise = null;
  }
}

function getDownload(id) {
  const result = database.prepare(`SELECT d.status, d.message, d.progress, d.stage, d.updated_at AS updatedAt,
    d.integrity_status AS integrityStatus, d.integrity_checked_at AS integrityCheckedAt,
    d.integrity_checksum AS integrityChecksum,
    r.attempts AS retryAttempts, r.next_retry_at AS retryAt, r.last_error AS retryError, r.status AS retryStatus,
    m.status AS metadataStatus, m.phase AS metadataPhase, m.message AS metadataMessage
    FROM downloads d LEFT JOIN download_retry_queue r ON r.video_id = d.video_id
    LEFT JOIN download_metadata m ON m.video_id = d.video_id WHERE d.video_id = ?`).get(id) || null;
  const job = jobs.get(id) || mediaFolderImportJobs.get(id);
  return result ? {
    ...result,
    externalSource: externalMediaSource(id),
    youtubeCooldownUntil: getEnforcedYoutubeDownloadCooldownUntil(),
    mediaExtension: getStoredMediaExtension(id),
    playableDuringIntegrity: result.status === 'downloading'
      && job?.downloadCompleteForPlayback === true
      && Boolean(getStoredMediaPath(id)),
    integrityQueued: Boolean(job?.integrityQueued),
    integrityChecking: Boolean(job?.integrityChecking),
    integrityProgress: Number.isFinite(job?.integrityProgress) ? job.integrityProgress : null,
    integrityPhase: job?.integrityPhase || ''
  } : null;
}

const maxDownloadRetryDelay = 30 * 60_000;
const maxDownloadAttempts = 10;
const youtubeCooldownKey = 'youtube_download_cooldown_until';
const youtubeCooldownDuration = 30 * 60_000;
function getYoutubeDownloadCooldownUntil() {
  const value = Date.parse(database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(youtubeCooldownKey)?.value || '');
  return Number.isFinite(value) && value > Date.now() ? new Date(value).toISOString() : '';
}
const downloadProtectionMode = ['off', 'auto', 'always'].includes(process.env.YOURTUBE_DOWNLOAD_PROTECTIONS)
  ? process.env.YOURTUBE_DOWNLOAD_PROTECTIONS
  : 'off';
function areDownloadProtectionsActive() {
  if (downloadProtectionMode === 'always') return true;
  if (downloadProtectionMode !== 'auto') return false;
  const until = Date.parse(getYoutubeDownloadCooldownUntil());
  return Number.isFinite(until) && until > Date.now();
}
function getEnforcedYoutubeDownloadCooldownUntil() {
  return areDownloadProtectionsActive() ? getYoutubeDownloadCooldownUntil() : '';
}
const retryDelayForAttempt = attempts => Math.min(maxDownloadRetryDelay, downloadRetryDelay * (2 ** Math.max(0, Math.min(8, (Number(attempts) || 1) - 1))));
function startYoutubeDownloadCooldown() {
  const now = Date.now();
  const current = Date.parse(database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(youtubeCooldownKey)?.value || '');
  const cooldownUntil = new Date(Math.max(now + youtubeCooldownDuration, Number.isFinite(current) ? current : 0)).toISOString();
  const updatedAt = new Date(now).toISOString();
  const message = 'YouTube is asking this connection to sign in. Automatic downloads are paused for 30 minutes to avoid repeated requests.';
  database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`)
    .run(youtubeCooldownKey, cooldownUntil, updatedAt);
  const queued = database.prepare(`SELECT video_id AS id FROM download_retry_queue
    WHERE status IN ('pending', 'waiting-live')
      AND video_id NOT IN (SELECT video_id FROM external_media_sources)`).all();
  database.prepare(`UPDATE download_retry_queue SET status = 'paused-limit', updated_at = ?
    WHERE status IN ('pending', 'waiting-live')
      AND video_id NOT IN (SELECT video_id FROM external_media_sources)`).run(updatedAt);
  const updatePaused = database.prepare("UPDATE downloads SET status = 'paused', message = ?, stage = 'Paused while YouTube cools down', updated_at = ? WHERE video_id = ? AND status <> 'ready'");
  for (const { id } of queued) updatePaused.run(message, updatedAt, id);
}

function explainDownloadFailure(rawMessage, { external = false, provider = '', videoId = '' } = {}) {
  const source = provider === 'yahoo' ? 'Yahoo Finance' : external ? 'X' : 'YouTube';
  const raw = String(rawMessage || '').replace(/https?:\/\/\S+/g, '').trim();
  const normalized = raw.replace(/^ERROR:\s*/i, '');
  if (provider === 'yahoo' && /Unable to download JSON metadata:\s*HTTP Error 404/i.test(raw)) {
    return { retryable: true, message: 'yt-dlp’s Yahoo page-metadata endpoint returned 404; that does not prove the video is gone. YourTube now resolves Yahoo’s MP4 stream directly. Choose Retry to fetch a fresh stream locator.' };
  }
  if (provider === 'yahoo' && /Yahoo stream API returned HTTP 404/i.test(raw)) {
    return { retryable: false, message: 'Yahoo’s current stream API could not find this provider media ID. Reopen the Yahoo video page to refresh its source, then choose Retry.' };
  }
  if (provider === 'yahoo' && /Yahoo reports this item as a live stream/i.test(raw)) {
    return { retryable: false, message: 'Yahoo reports this item as a live stream. Open its Watch page while Online to play the broadcast.' };
  }
  if (provider === 'x' && /no video could be found in this tweet|no video found in this tweet/i.test(raw)) {
    return { retryable: false, message: 'X did not expose a downloadable video for this post on the latest request. Automatic retries are paused. Reopen the post and choose Retry if its video is still playable; you can also dismiss this item.' };
  }
  const paidEvidence = !external ? paidContentDiagnostic(rawMessage, videoId) : null;
  if (paidEvidence) {
    return {
      retryable: false, acquisitionExclusionReason: 'paid-content',
      acquisitionExclusionRule: paidEvidence.ruleId, acquisitionExclusionEvidence: paidEvidence.evidence,
      message: 'YouTube returned a video-specific paid-content diagnostic; YourTube excluded it from acquisition.'
    };
  }
  if (/requested format is not available|requested format not available|no video formats found|did not offer a compatible (?:webm|mp4) format/i.test(raw)) {
    return { retryable: false, message: `${source} did not offer a compatible media format. The download is paused because repeating the same format request will not help. Choose Retry later if another format becomes available.` };
  }
  if (/yt-dlp (?:is )?not installed|not available on PATH|ENOENT|could not start yt-dlp/i.test(raw)) {
    return { retryable: false, message: 'YourTube could not find yt-dlp. Install it or add it to the server PATH, restart YourTube, then choose Retry.' };
  }
  if (/ffmpeg|requested format is not available|no video formats found|requested format not available/i.test(raw) && !ffmpegAvailable) {
    return { retryable: false, message: 'This video needs separate video and audio tracks, but ffmpeg is unavailable. Install ffmpeg, restart YourTube, then choose Retry.' };
  }
  if (/no space left on device|enospc|disk is full/i.test(raw)) {
    return { retryable: false, message: 'Your media drive is out of space. Free some space, then choose Retry.' };
  }
  if (/eacces|permission denied|operation not permitted/i.test(raw)) {
    return { retryable: false, message: 'YourTube cannot write this video to its media folder. Check the folder permissions, then choose Retry.' };
  }
  if (/private video|video unavailable|has been removed|video has been deleted|this video is unavailable/i.test(raw)) {
    return { retryable: false, message: `${source} reports that this video is unavailable. YourTube paused the download and stopped automatic metadata retries; use Retry to check again manually.` };
  }
  if (!external && /members-only|members only|age-restricted|age restricted|sign in to view this video|confirm your age/i.test(raw)) {
    return { retryable: false, message: 'YouTube limits this video to signed-in or age-verified viewers. YourTube does not use browser sign-in credentials; this video needs to be publicly available to the downloader.' };
  }
  if (/sign in to confirm|requires a signed-in session|signed-in session is required/i.test(raw)) {
    return { retryable: true, message: `${source} requires sign-in for this media. YourTube keeps browser credentials out of the download backend.` };
  }
  if (/429|too many requests|rate.?limit|HTTP Error 503/i.test(raw)) {
    return { retryable: true, message: `${source} is temporarily limiting media requests. YourTube will wait longer between retries.` };
  }
  if (/HTTP Error 403|forbidden/i.test(raw)) {
    return { retryable: true, message: `${source} refused this media request. The restriction may be temporary; YourTube will retry with increasing delays.` };
  }
  if (/timed? ?out|network is unreachable|could not resolve|temporary failure in name resolution|connection (?:reset|refused|closed)|TLS|SSL|network.*(?:error|unavailable)/i.test(raw)) {
    return { retryable: true, message: `The connection to ${source} was interrupted. YourTube will retry automatically when the connection is available.` };
  }
  if (/no WebM file was produced/i.test(raw)) {
    return { retryable: false, message: 'yt-dlp finished without creating a playable WebM file. Check that ffmpeg is installed and that this video has a supported format, then choose Retry.' };
  }
  const detail = normalized.replace(/\s+/g, ' ').replace(/[.\s]+$/, '').slice(0, 220);
  return {
    retryable: true,
    message: detail
      ? `The download did not finish: ${detail}. YourTube will retry automatically.`
      : 'The download did not finish. YourTube will retry automatically.'
  };
}

function recordDownloadFailure(id, message) {
  const sourceRecord = externalMediaSource(id);
  const external = Boolean(sourceRecord);
  const sourceLabel = sourceRecord?.provider === 'yahoo' ? 'Yahoo Finance' : external ? 'X' : 'YouTube';
  const previous = database.prepare('SELECT attempts FROM download_retry_queue WHERE video_id = ?').get(id);
  const attempts = (previous?.attempts || 0) + 1;
  const now = new Date();
  const requiresSignIn = /sign in to confirm (?:you(?:'|’)re|you are) not a bot|requires a signed-in session|signed-in session is required/i.test(String(message || ''));
  const requiresYoutubeSignInPause = !external && requiresSignIn && downloadProtectionMode !== 'off';
  const sourceFailure = !external ? classifyYouTubeSourceUnavailable(message) : null;
  if (sourceFailure) recordYouTubeSourceUnavailable(id, sourceFailure);
  const explanation = sourceFailure
    ? { retryable: false, message: `${sourceFailure.message} Automatic download and metadata retries are paused; use Retry to check again manually.` }
    : explainDownloadFailure(message, { external, provider: sourceRecord?.provider || '', videoId: id });
  recordSystemAction({
    action: 'download.failure_classified', entityType: 'video', entityId: id,
    outcome: explanation.retryable ? 'retryable' : 'paused',
    reasonCode: explanation.acquisitionExclusionReason || (sourceFailure?.status || ''),
    sourceComponent: 'download-failure-policy',
    ruleId: explanation.acquisitionExclusionRule || 'download-failure-policy-v1',
    evidence: explanation.acquisitionExclusionEvidence || sanitizeLedgerText(message),
    details: {
      attempt: attempts, source: sourceLabel,
      acquisitionExclusionReason: explanation.acquisitionExclusionReason || '',
      storedMessage: sanitizeLedgerText(explanation.message, 500)
    }
  });
  const permanentFailure = !explanation.retryable;
  const paused = attempts >= maxDownloadAttempts || requiresYoutubeSignInPause || permanentFailure;
  const pausedOffline = !paused && (offlinePreparationRequested || networkMode === 'offline');
  const nextRetryAt = new Date(now.getTime() + retryDelayForAttempt(attempts)).toISOString();
  const storedMessage = requiresSignIn
    ? requiresYoutubeSignInPause
      ? 'YouTube requires a signed-in session for this video. YourTube keeps browser credentials out of the download backend, so automatic retries are paused.'
      : attempts >= maxDownloadAttempts
      ? `Paused after ${maxDownloadAttempts} attempts. ${sourceLabel} asked for sign-in; YourTube keeps browser credentials out of the download backend. Choose Retry to try again later.`
      : `${sourceLabel} asked for sign-in. YourTube does not pass browser credentials to the downloader; this item remains queued for its scheduled retry.`
    : permanentFailure
    ? explanation.message
    : attempts >= maxDownloadAttempts
    ? `Paused after ${maxDownloadAttempts} attempts. Last issue: ${explanation.message} Choose Retry to try again.`
    : pausedOffline
    ? `Paused for Offline mode. Last issue: ${explanation.message}`
    : `${explanation.message} Attempt ${attempts} of ${maxDownloadAttempts} failed; another retry is scheduled.`;
  if (paused || pausedOffline) saveDownload(id, paused ? 'paused' : 'paused-offline', storedMessage, 0, requiresSignIn ? 'Sign-in required' : permanentFailure ? 'Needs attention before retry' : paused ? `Paused after ${maxDownloadAttempts} attempts` : 'Paused for Offline mode');
  database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET attempts = excluded.attempts,
    status = excluded.status, next_retry_at = excluded.next_retry_at, last_error = excluded.last_error, updated_at = excluded.updated_at`)
    .run(id, attempts, paused ? 'paused' : pausedOffline ? 'paused-offline' : 'pending', nextRetryAt, storedMessage, now.toISOString());
  if (explanation.acquisitionExclusionReason) excludeAcquisitionVideo(id, explanation.acquisitionExclusionReason, {
    sourceComponent: 'download-failure-policy',
    ruleId: explanation.acquisitionExclusionRule,
    evidence: explanation.acquisitionExclusionEvidence,
    details: { attempt: attempts }
  });
  if (!external && requiresSignIn && downloadProtectionMode !== 'off') startYoutubeDownloadCooldown();
}

async function recordMediaIntegrityFailureOnce(id, error, { paused = false, progress = 0 } = {}) {
  let quarantined = false;
  const shouldQuarantine = ['MEDIA_INTEGRITY', 'INTEGRITY_TIMEOUT'].includes(error.code);
  if (shouldQuarantine) {
    try { quarantined = Boolean(await quarantineMediaFile(id)); }
    catch (quarantineError) { console.error(`[media-integrity] Could not quarantine damaged media ${id}:`, quarantineError); }
  }
  if (shouldQuarantine) {
    try {
      const cleared = await discardIncompleteYtDlpArtifacts(id);
      if (cleared) console.warn(`[media-integrity] Cleared ${cleared} incomplete yt-dlp artifact${cleared === 1 ? '' : 's'} for ${id} before retry.`);
    } catch (cleanupError) {
      console.error(`[media-integrity] Could not clear incomplete yt-dlp artifacts for ${id}:`, cleanupError);
    }
  }
  const message = shouldQuarantine
    ? `The local copy ${error.code === 'INTEGRITY_TIMEOUT' ? 'could not finish its integrity check' : 'failed its integrity check'}${quarantined ? ' and was moved to the YourTube quarantine folder' : ''}. ${error.message} ${paused ? 'It is paused; choose Retry when ready.' : 'YourTube will download a fresh copy.'}`
    : error.message || 'The local media could not be checked.';
  if (paused || error.code === 'INTEGRITY_TOOL_MISSING') {
    markDownloadPausedByUser(id, progress, message);
  } else {
    saveDownload(id, 'error', message, progress, 'Integrity check failed');
    recordDownloadFailure(id, message);
  }
  return message;
}

function recordMediaIntegrityFailure(id, error, options = {}) {
  const { paused = false } = options;
  const deduplicate = !paused && ['MEDIA_INTEGRITY', 'INTEGRITY_TIMEOUT'].includes(error.code);
  if (!deduplicate) return recordMediaIntegrityFailureOnce(id, error, options);

  const failureKey = `${error.code}:${String(error.message || '')}`;
  const active = mediaIntegrityFailureJobs.get(id);
  if (active) return active;
  const recent = recentMediaIntegrityFailures.get(id);
  if (recent?.key === failureKey && Date.now() - recent.at < 5_000) return Promise.resolve(recent.message);

  const task = Promise.resolve().then(() => recordMediaIntegrityFailureOnce(id, error, options));
  mediaIntegrityFailureJobs.set(id, task);
  return task.then(message => {
    recentMediaIntegrityFailures.delete(id);
    recentMediaIntegrityFailures.set(id, { key: failureKey, at: Date.now(), message });
    if (recentMediaIntegrityFailures.size > 1_000) recentMediaIntegrityFailures.delete(recentMediaIntegrityFailures.keys().next().value);
    return message;
  }).finally(() => {
    if (mediaIntegrityFailureJobs.get(id) === task) mediaIntegrityFailureJobs.delete(id);
  });
}

let playlistDownloadQueueRunning = false;

async function runPlaylistDownloadQueue() {
  if (serverShuttingDown) return false;
  if (playlistDownloadQueueRunning) return false;
  playlistDownloadQueueRunning = true;
  try {
    if (networkMode === 'offline' || offlinePreparationRequested || jobs.size) return false;
    const next = database.prepare(`SELECT q.video_id AS id FROM playlist_download_queue q
      ORDER BY q.queue_id LIMIT 1`).get();
    if (!next) return false;
    const { id } = next;
    if (mediaFolderImports.has(id)) return false;
    if (getStoredMediaPath(id)) {
      const currentDownload = database.prepare('SELECT status, stage FROM downloads WHERE video_id = ?').get(id);
      if (currentDownload?.status === 'importing' && currentDownload.stage === 'Queued for integrity check'
        && !mediaFolderImportJobs.has(id) && !integrityVerificationJobs.has(id)) return false;
      // Leave this playlist item queued while a different local file owns the
      // serialized integrity worker. It is local verification work, not a retry.
      if (integrityVerificationJobs.size && !integrityVerificationJobs.has(id)) return false;
      const previous = database.prepare('SELECT status FROM downloads WHERE video_id = ?').get(id);
      if (previous?.status !== 'ready' || !hasSavedIntegrityChecksum(id)) {
        // Let the media-folder scanner own this check and keep the playlist
        // entry parked until the local file has passed integrity validation.
        return handoffRetryToLocalIntegrity(id);
      }
      database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
      database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
      saveDownload(id, 'ready', '', 100, 'Ready to play');
      return true;
    }
    if (isAcquisitionExcluded(id) || !database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id)) {
      const message = isAcquisitionExcluded(id) ? 'This video is excluded from YourTube acquisition.' : 'Video stub is no longer available.';
      database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
      database.prepare("UPDATE download_retry_queue SET status = 'exhausted', last_error = ?, updated_at = ? WHERE video_id = ?")
        .run(message, new Date().toISOString(), id);
      saveDownload(id, 'paused', message, 0, 'Needs attention before retry');
      return true;
    }
    const now = new Date().toISOString();
    database.prepare("UPDATE download_retry_queue SET status = 'running', next_retry_at = ?, updated_at = ? WHERE video_id = ?")
      .run(now, now, id);
    try {
      const result = await beginDownload(id);
      if (serverShuttingDown) return true;
      database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
      if (!result) {
        database.prepare("UPDATE download_retry_queue SET status = 'exhausted', last_error = 'Video stub is no longer available.', updated_at = ? WHERE video_id = ?")
          .run(new Date().toISOString(), id);
        saveDownload(id, 'paused', 'Video stub is no longer available.', 0, 'Needs attention before retry');
        return true;
      }
      return true;
    } catch (error) {
      if (serverShuttingDown) return true;
      database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
      recordDownloadFailure(id, error.message);
      return true;
    }
  } finally {
    playlistDownloadQueueRunning = false;
  }
}

function handoffRetryToLocalIntegrity(id) {
  if (jobs.has(id)) return false;
  const filePath = getStoredMediaPath(id);
  if (!filePath) return false;
  database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
  if (mediaFolderImports.has(id) || integrityVerificationJobs.has(id)) return true;
  const previous = database.prepare('SELECT status FROM downloads WHERE video_id = ?').get(id);
  if (previous?.status === 'ready' && hasSavedIntegrityChecksum(id)) return true;
  const now = new Date().toISOString();
  database.prepare(`UPDATE downloads SET status = 'importing',
    message = 'Local media is present. Waiting for its integrity check.', progress = 0,
    stage = 'Queued for integrity check', updated_at = ? WHERE video_id = ?`).run(now, id);
  mediaFolderCandidates.delete(id);
  mediaFolderFailedFingerprints.delete(id);
  scheduleMediaFolderScan(0);
  return true;
}

async function runDownloadRetries() {
  if (serverShuttingDown) return;
  // Older builds treated LIVE cards like finite files. Retire those stale
  // retries before selecting work, so a search-discovered broadcast cannot
  // consume all ten download attempts in the background.
  const liveRetryRows = database.prepare(`SELECT q.video_id AS id
    FROM download_retry_queue q
    JOIN videos v ON v.video_id = q.video_id
    LEFT JOIN video_metadata vm ON vm.video_id = v.video_id
    WHERE q.status IN ('pending', 'waiting-live', 'running', 'paused', 'paused-offline', 'paused-limit', 'exhausted')
      AND (upper(trim(v.duration)) = 'LIVE'
        OR json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.live_status') = 'is_live')`).all();
  for (const { id } of liveRetryRows) clearKnownLiveDownloadWork(id, { trigger: 'retry-reconciliation' });
  // Local integrity recovery is independent of network mode and YouTube's
  // cooldown. Reconcile any present files before evaluating download retries.
  const retryCandidates = database.prepare(`SELECT q.video_id AS id FROM download_retry_queue q
    LEFT JOIN downloads d ON d.video_id = q.video_id
    WHERE q.status IN ('pending', 'waiting-live')
      AND COALESCE(d.status, '') IN ('error', 'importing', 'ready')
    ORDER BY q.updated_at LIMIT 50`).all();
  for (const { id } of retryCandidates) handoffRetryToLocalIntegrity(id);
  if (networkMode === 'offline' || offlinePreparationRequested) return;
  const cooldownUntil = Date.parse(database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(youtubeCooldownKey)?.value || '');
  const protectionsActive = areDownloadProtectionsActive();
  const youtubeCooldownActive = protectionsActive && Number.isFinite(cooldownUntil) && cooldownUntil > Date.now();
  if (youtubeCooldownActive) {
    const now = new Date().toISOString();
    database.prepare(`UPDATE download_retry_queue SET status = 'pending', updated_at = ?
      WHERE status = 'paused-limit' AND video_id IN (SELECT video_id FROM external_media_sources)`).run(now);
    database.prepare(`UPDATE downloads SET status = 'error', message = 'X acquisition is independent of the YouTube cooldown. Waiting for its scheduled retry.',
      stage = 'Waiting to retry', updated_at = ? WHERE video_id IN (SELECT video_id FROM external_media_sources)
      AND stage = 'Paused while YouTube cools down' AND status <> 'ready'`).run(now);
  }
  const dueExternalExists = youtubeCooldownActive && Boolean(database.prepare(`SELECT 1 FROM download_retry_queue q
    JOIN external_media_sources x ON x.video_id = q.video_id
    WHERE q.status IN ('pending', 'waiting-live') AND q.next_retry_at <= ? LIMIT 1`).get(new Date().toISOString()));
  if (youtubeCooldownActive && !dueExternalExists) return;
  // Do not clear an active YouTube cooldown just because an independent X
  // item is eligible. Release held jobs only after the stored deadline passes.
  if (protectionsActive && Number.isFinite(cooldownUntil) && cooldownUntil <= Date.now()) {
    const now = new Date().toISOString();
    database.prepare("UPDATE download_retry_queue SET status = 'pending', updated_at = ? WHERE status = 'paused-limit'").run(now);
    database.prepare("UPDATE downloads SET status = 'error', message = 'Cooldown ended. Waiting for the next retry.', stage = 'Waiting to retry', updated_at = ? WHERE stage = 'Paused while YouTube cools down'").run(now);
    database.prepare('DELETE FROM app_settings WHERE setting_key = ?').run(youtubeCooldownKey);
  }
  // Playlist batches advance one item at a time and wait for any active media
  // transfer to finish. They remain inside the existing persistent retry queue.
  if (protectionsActive && jobs.size) return;
  if (!jobs.size && !youtubeCooldownActive && await runPlaylistDownloadQueue()) return;
  const now = new Date().toISOString();
  const due = database.prepare(`SELECT video_id AS id FROM download_retry_queue
    WHERE status IN ('pending', 'waiting-live') AND next_retry_at <= ?
      AND video_id NOT IN (SELECT video_id FROM playlist_download_queue)
      AND (? = 0 OR EXISTS (SELECT 1 FROM external_media_sources x WHERE x.video_id = download_retry_queue.video_id))
      AND NOT EXISTS (SELECT 1 FROM downloads d WHERE d.video_id = download_retry_queue.video_id
        AND d.origin = 'media-folder' AND d.status = 'error' AND d.stage = 'Waiting for media-folder scan')
    ORDER BY next_retry_at LIMIT ${protectionsActive ? 1 : 3}`).all(now, youtubeCooldownActive ? 1 : 0);
  for (const { id } of due) {
    if (serverShuttingDown) return;
    if (jobs.has(id)) continue;
    // A retry row can survive a server interruption even when the final media
    // file is already on disk. Hand it to local integrity work before marking
    // it running, so this does not become another yt-dlp attempt.
    if (handoffRetryToLocalIntegrity(id)) continue;
    database.prepare("UPDATE download_retry_queue SET status = 'running', updated_at = ? WHERE video_id = ? AND status IN ('pending', 'waiting-live')").run(now, id);
    try {
      const result = await beginDownload(id);
      if (serverShuttingDown) return;
      if (!result) database.prepare("UPDATE download_retry_queue SET status = 'exhausted', last_error = 'Video stub is no longer available.', updated_at = ? WHERE video_id = ?").run(new Date().toISOString(), id);
    } catch (error) {
      if (serverShuttingDown) return;
      recordDownloadFailure(id, error.message);
    }
  }
}

const commentThreadStructureVersion = 'comment-threads-v4';
const commentSnapshotLimit = 1000;
const commentSnapshotVersion = 'comments-v5-limit-1000';
const commentBackfillPaceMs = 60_000;
const commentBackfillConcurrencyKey = 'comment_backfill_max_concurrency';
const commentBackfillDefaultConcurrency = 2;
const commentBackfillMaximumConcurrency = 5;
let commentBackfillWorkerRunning = false;

function commentBackfillConcurrency() {
  const stored = Number(database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(commentBackfillConcurrencyKey)?.value);
  return Number.isInteger(stored)
    ? Math.max(1, Math.min(commentBackfillMaximumConcurrency, stored))
    : commentBackfillDefaultConcurrency;
}

function hasCompleteXReplySnapshot(videoId) {
  const row = database.prepare(`SELECT provider_item_id AS sourceId, comments_json AS commentsJson, status
    FROM media_comment_feeds WHERE video_id = ? AND provider = 'x'`).get(videoId);
  if (!row || row.status !== 'ready') return false;
  let comments = [];
  try { comments = JSON.parse(row.commentsJson || '[]'); } catch {}
  if (!Array.isArray(comments)) return false;
  if (comments.length > 1) return true;
  const root = comments.find(comment => String(comment?.id || '') === String(row.sourceId || '')) || comments[0];
  return root?.replyCountKnownZero === true;
}

const browserMetadataAdapters = {
  x: {
    replies: {
      source: id => externalMediaSource(id),
      ready: hasCompleteXReplySnapshot
    }
  }
};
const browserMetadataAdapterPairs = Object.entries(browserMetadataAdapters)
  .flatMap(([provider, objectives]) => Object.keys(objectives).map(objective => ({ provider, objective })));

function queueBrowserMetadataCapture(videoId, provider, objective, { force = false, reason = '' } = {}) {
  const adapter = browserMetadataAdapters[provider]?.[objective];
  if (!adapter) return { queued: false, status: 'unsupported' };
  const source = adapter.source(videoId);
  const ready = adapter.ready(videoId);
  if (!source?.sourceUrl || ready && !force) return { queued: false, status: ready ? 'ready' : 'unavailable' };
  const nowDate = new Date();
  const now = nowDate.toISOString();
  const existing = database.prepare(`SELECT status, next_attempt_at AS nextAttemptAt, attempts
    FROM browser_metadata_capture_queue WHERE video_id = ? AND provider = ? AND objective = ?`).get(videoId, provider, objective);
  if (!force && existing && ['queued', 'capturing'].includes(existing.status)) return { queued: true, status: existing.status };
  if (!force && existing?.status === 'retry' && existing.nextAttemptAt && Date.parse(existing.nextAttemptAt) > nowDate.getTime()) {
    return { queued: true, status: 'retry', nextAttemptAt: existing.nextAttemptAt };
  }
  const message = String(reason || `Waiting for the browser adapter to capture ${provider} ${objective}.`).replace(/\s+/g, ' ').slice(0, 400);
  database.prepare(`INSERT INTO browser_metadata_capture_queue
    (video_id, provider, objective, capture_id, source_url, status, attempts, next_attempt_at, message, created_at, updated_at)
    VALUES (?, ?, ?, '', ?, 'queued', 0, '', ?, ?, ?)
    ON CONFLICT(video_id, provider, objective) DO UPDATE SET capture_id = '', source_url = excluded.source_url,
      status = 'queued', next_attempt_at = '', message = excluded.message, updated_at = excluded.updated_at`)
    .run(videoId, provider, objective, source.sourceUrl, message, now, now);
  recordSystemAction({ action: 'metadata.capture_queued', entityType: 'video', entityId: videoId,
    outcome: 'queued', reasonCode: `${provider}-${objective}`, sourceComponent: `metadata-adapter.${provider}`,
    ruleId: 'browser-metadata-queue-v1', evidence: message,
    details: { provider, objective, previousAttempts: Number(existing?.attempts) || 0 } });
  return { queued: true, status: 'queued' };
}

function finishBrowserMetadataCapture(captureId, { message = '', failed = false, reasonCode = '' } = {}) {
  const job = database.prepare(`SELECT video_id AS videoId, provider, objective, attempts
    FROM browser_metadata_capture_queue WHERE capture_id = ? AND status = 'capturing'`).get(captureId);
  if (!job) return null;
  const nowDate = new Date();
  const now = nowDate.toISOString();
  let status = 'ready';
  let nextAttemptAt = '';
  let cleanMessage = String(message || '').replace(/\s+/g, ' ').slice(0, 400);
  if (!failed && !browserMetadataAdapters[job.provider]?.[job.objective]?.ready(job.videoId)) {
    failed = true;
    reasonCode ||= 'adapter-result-not-persisted';
    cleanMessage ||= 'The browser adapter returned without saving a complete metadata snapshot.';
  }
  if (failed) {
    status = 'retry';
    const attempt = Math.max(1, Number(job.attempts) || 1);
    const retryDelayMs = attempt >= 3 ? 6 * 60 * 60_000 : Math.min(60 * 60_000, 5 * 60_000 * (2 ** (attempt - 1)));
    nextAttemptAt = new Date(nowDate.getTime() + retryDelayMs).toISOString();
  }
  database.prepare(`UPDATE browser_metadata_capture_queue SET status = ?, capture_id = '', next_attempt_at = ?,
    message = ?, updated_at = ? WHERE capture_id = ? AND status = 'capturing'`)
    .run(status, nextAttemptAt, cleanMessage, now, captureId);
  recordSystemAction({ actor: 'extension', action: failed ? 'metadata.capture_retry_scheduled' : 'metadata.capture_completed',
    entityType: 'video', entityId: job.videoId, outcome: status, reasonCode: reasonCode || `${job.provider}-${job.objective}`,
    sourceComponent: `metadata-adapter.${job.provider}`, ruleId: 'browser-metadata-result-v1', evidence: cleanMessage,
    details: { provider: job.provider, objective: job.objective, attempts: Number(job.attempts) || 0, nextAttemptAt } });
  return { videoId: job.videoId, provider: job.provider, objective: job.objective, status, nextAttemptAt, message: cleanMessage };
}

function getComments(id) {
  const sourceProvider = videoSourceProvider(id);
  if (sourceProvider === 'x') {
    const source = externalMediaSource(id);
    const row = database.prepare(`SELECT provider_item_id AS providerItemId, status, source_url AS sourceUrl,
        parser_version AS parserVersion, version, comments_json AS commentsJson, message,
        last_scraped_at AS capturedAt, updated_at AS updatedAt
      FROM media_comment_feeds WHERE video_id = ? AND provider = 'x'`).get(id);
    const capture = database.prepare(`SELECT status, message, next_attempt_at AS nextAttemptAt
      FROM browser_metadata_capture_queue WHERE video_id = ? AND provider = 'x' AND objective = 'replies'`).get(id);
    const snapshotComplete = hasCompleteXReplySnapshot(id);
    if (!row) {
      const active = reportedNetworkMode() === 'online' && connectivityStatus.available !== false
        && ['queued', 'capturing'].includes(capture?.status);
      return {
        ...unavailableCommentsForSource(id), status: active ? 'loading' : 'unavailable', provider: 'x', sourceLabel: 'X',
        sourceUrl: source?.sourceUrl || '', version: 0,
        message: capture?.message || (reportedNetworkMode() === 'online'
          ? 'The browser metadata queue will capture replies from this saved X post.'
          : 'Switch YourTube Online to queue browser capture of this X conversation.')
      };
    }
    let comments = [];
    try { comments = JSON.parse(row.commentsJson || '[]'); } catch {}
    comments = Array.isArray(comments) ? comments.map(comment => ({
      ...comment,
      authorThumbnail: sourceCommentImage(comment.authorThumbnail, 'x')
    })) : [];
    return {
      status: snapshotComplete ? 'ready' : reportedNetworkMode() === 'online' && connectivityStatus.available !== false
        && ['queued', 'capturing'].includes(capture?.status) ? 'loading' : 'unavailable',
      provider: 'x', sourceLabel: 'X', sourceUrl: row.sourceUrl,
      providerItemId: row.providerItemId, parserVersion: row.parserVersion,
      version: Number(row.version) || 0, comments, message: row.message || capture?.message || '',
      capturedAt: row.capturedAt || '', updatedAt: row.updatedAt || '',
      channel: '', channelStatus: 'unavailable'
    };
  }
  if (sourceProvider === 'torrent') {
    const comments = getTorrentEpisodeComments(id);
    if (comments) return comments;
    const metadata = getTorrentTvmazeMetadata(id);
    const needsReview = ['needs-review', 'not-found'].includes(metadata?.status);
    return {
      status: networkMode === 'offline' || needsReview ? 'unavailable' : 'loading',
      provider: 'tvmaze', sourceLabel: 'TVmaze',
      sourceUrl: metadata?.metadata?.sourceUrl || '', version: 0, comments: [],
      message: networkMode === 'offline'
        ? 'TVmaze comments were not cached before Offline mode was enabled.'
        : needsReview ? metadata.message || 'A unique TVmaze episode match was not found.'
          : metadata?.message || 'Matching this episode and collecting its TVmaze discussion.',
      updatedAt: metadata?.updatedAt || '', channel: '', channelStatus: 'unavailable'
    };
  }
  if (!isYouTubeMediaSource(id)) return unavailableCommentsForSource(id);
  const row = database.prepare('SELECT status, comments_json AS commentsJson, message, updated_at AS updatedAt FROM video_comments WHERE video_id = ?').get(id);
  if (!row) return null;
  let comments = [];
  try { comments = JSON.parse(row.commentsJson); } catch {}
  const channel = database.prepare('SELECT channel FROM videos WHERE video_id = ?').get(id)?.channel || '';
  const channelStatus = channel ? 'ready' : channelLookups.get(id)?.status || (commentJobs.has(id) ? 'loading' : 'unavailable');
  return { status: row.status, comments, message: row.message, updatedAt: row.updatedAt, channel, channelStatus };
}

function localizeUnavailableSourceComments(id, payload) {
  if (!payload || !isYouTubeSourceUnavailable(id)) return payload;
  return {
    ...payload,
    comments: (Array.isArray(payload.comments) ? payload.comments : []).map(comment => {
      const cached = comment.authorThumbnail ? existingCachedImage(comment.authorThumbnail) : null;
      return { ...comment, authorThumbnail: cached ? `/api/images/${cached.key}` : '' };
    })
  };
}

function commentsNeedThreadRefresh(cached) {
  const comments = Array.isArray(cached?.comments) ? cached.comments : [];
  const message = String(cached?.message || '');
  if (cached?.status !== 'ready' || comments.length < 45 || message.includes(commentThreadStructureVersion) || message.includes(commentSnapshotVersion)) return false;
  const roots = comments.filter(comment => !comment.parent || String(comment.parent).toLowerCase() === 'root');
  if (roots.length !== 1 || !roots[0].id) return false;
  const repliesToOnlyRoot = comments.filter(comment => String(comment.parent || '') === String(roots[0].id)).length;
  return repliesToOnlyRoot >= comments.length - 1;
}

function saveComments(id, status, comments = [], message = '') {
  database.prepare(`
    INSERT INTO video_comments (video_id, status, comments_json, message, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET status = excluded.status, comments_json = excluded.comments_json,
      message = excluded.message, updated_at = excluded.updated_at
  `).run(id, status, JSON.stringify(comments), message, new Date().toISOString());
  invalidateHistoryOverviewCache();
  if (status === 'ready' && comments.length > 0 && !String(message).includes(commentSnapshotVersion)) {
    const now = new Date().toISOString();
    database.prepare(`INSERT OR IGNORE INTO comment_backfill_queue
      (video_id, status, attempts, next_attempt_at, message, created_at, updated_at)
      VALUES (?, 'queued', 0, '', 'Comment snapshot queued for expansion to 1,000.', ?, ?)`).run(id, now, now);
    database.prepare(`UPDATE comment_backfill_queue SET status = 'queued', attempts = 0, next_attempt_at = '',
      message = 'New smaller comment snapshot queued for expansion to 1,000.', updated_at = ?
      WHERE video_id = ? AND status IN ('complete', 'skipped')`).run(now, id);
  }
  if (status !== 'loading') markDownloadedMetadataDirty(id);
}

function getTorrentTvmazeMetadata(id) {
  const row = database.prepare(`SELECT status, identity_json AS identityJson, metadata_json AS metadataJson,
    message, updated_at AS updatedAt FROM torrent_tvmaze_metadata WHERE video_id = ?`).get(id);
  if (!row) return null;
  let identity = {};
  let metadata = null;
  try { identity = JSON.parse(row.identityJson || '{}'); } catch {}
  try { metadata = JSON.parse(row.metadataJson || '{}'); } catch {}
  return { provider: 'tvmaze', status: row.status, identity, metadata, message: row.message || '', updatedAt: row.updatedAt };
}

function sourceCommentImage(source, provider = 'tvmaze') {
  if (!source) return '';
  const cached = existingCachedImage(source);
  if (cached) return `/api/images/${cached.key}`;
  const allowed = provider === 'x' ? isAllowedXImageSource(source) : isAllowedTvmazeImageSource(source);
  return networkMode === 'online' && allowed
    ? `/api/remote-image?src=${encodeURIComponent(source)}`
    : '';
}

function saveXReplySnapshot(id, sourceId, sourceUrl, rawComments) {
  const incoming = cleanComments(rawComments).map(comment => ({
    ...comment,
    authorThumbnail: comment.authorThumbnail && isAllowedXImageSource(comment.authorThumbnail) ? comment.authorThumbnail : ''
  }));
  const now = new Date().toISOString();
  const parserVersion = 'x-dom-replies-v1';
  database.exec('BEGIN IMMEDIATE');
  try {
    const prior = database.prepare(`SELECT comments_json AS commentsJson FROM media_comment_feeds
      WHERE video_id = ? AND provider = 'x'`).get(id);
    let previousComments = [];
    try { previousComments = JSON.parse(prior?.commentsJson || '[]'); } catch {}
    const mergedById = new Map();
    for (const comment of Array.isArray(previousComments) ? previousComments : []) {
      if (comment?.id) mergedById.set(String(comment.id), comment);
    }
    for (const comment of incoming) {
      if (!comment.id) continue;
      const previous = mergedById.get(comment.id) || {};
      mergedById.set(comment.id, {
        ...previous,
        ...comment,
        parent: comment.parent || previous.parent || '',
        author: comment.author || previous.author || 'X user',
        authorId: comment.authorId || previous.authorId || '',
        authorUrl: comment.authorUrl || previous.authorUrl || '',
        authorThumbnail: comment.authorThumbnail || previous.authorThumbnail || '',
        text: comment.text || previous.text || '',
        likes: Math.max(Number(previous.likes) || 0, Number(comment.likes) || 0),
        replyCount: Math.max(Number(previous.replyCount) || 0, Number(comment.replyCount) || 0)
      });
    }
    const comments = cleanComments([...mergedById.values()]);
    const commentsJson = JSON.stringify(comments);
    const contentHash = createHash('sha256').update(commentsJson).digest('hex');
    const previous = database.prepare(`SELECT version, content_hash AS contentHash FROM media_comment_feeds
      WHERE video_id = ? AND provider = 'x'`).get(id);
    const changed = !previous || previous.contentHash !== contentHash;
    const version = previous ? Number(previous.version) + (changed ? 1 : 0) : 1;
    if (changed) {
      database.prepare(`INSERT INTO media_comment_snapshots
        (video_id, provider, version, provider_item_id, source_url, parser_version, content_hash, comments_json, comment_count, captured_at)
        VALUES (?, 'x', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, version, sourceId, sourceUrl, parserVersion, contentHash, commentsJson, comments.length, now);
    }
    database.prepare(`INSERT INTO media_comment_feeds
      (video_id, provider, provider_item_id, status, source_url, parser_version, version, content_hash,
        comments_json, message, last_scraped_at, updated_at)
      VALUES (?, 'x', ?, 'ready', ?, ?, ?, ?, ?, '', ?, ?)
      ON CONFLICT(video_id, provider) DO UPDATE SET provider_item_id = excluded.provider_item_id,
        status = 'ready', source_url = excluded.source_url, parser_version = excluded.parser_version,
        version = excluded.version, content_hash = excluded.content_hash, comments_json = excluded.comments_json,
        message = '', last_scraped_at = excluded.last_scraped_at, updated_at = excluded.updated_at`)
      .run(id, sourceId, sourceUrl, parserVersion, version, contentHash, commentsJson, now, now);
    recordSystemAction({ actor: 'extension', action: 'x.replies_captured', entityType: 'video', entityId: id,
      outcome: changed ? 'updated' : 'unchanged', reasonCode: 'x-dom-thread-snapshot', sourceComponent: 'extension.x-replies',
      details: { sourceId, capturedCount: incoming.length, storedCount: comments.length, version, contentHash } });
    database.exec('COMMIT');
    invalidateHistoryOverviewCache();
    return { changed, version, count: comments.length, capturedCount: incoming.length, updatedAt: now };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function getTorrentEpisodeComments(id) {
  const row = database.prepare(`SELECT provider_item_id AS providerItemId, status, source_url AS sourceUrl,
      parser_version AS parserVersion, version, comments_json AS commentsJson, message,
      last_scraped_at AS lastScrapedAt, updated_at AS updatedAt
    FROM media_comment_feeds WHERE video_id = ? AND provider = 'tvmaze'`).get(id);
  if (!row) return null;
  let comments = [];
  try { comments = JSON.parse(row.commentsJson || '[]'); } catch {}
  comments = Array.isArray(comments) ? comments.map(comment => ({
    ...comment,
    authorThumbnail: sourceCommentImage(comment.authorThumbnail)
  })) : [];
  return {
    status: row.status,
    provider: 'tvmaze',
    sourceLabel: 'TVmaze',
    sourceUrl: row.sourceUrl,
    providerItemId: row.providerItemId,
    parserVersion: row.parserVersion,
    version: Number(row.version) || 0,
    comments,
    message: row.message || '',
    capturedAt: row.lastScrapedAt || '',
    updatedAt: row.updatedAt || '',
    channel: '',
    channelStatus: 'unavailable'
  };
}

function saveTorrentEpisodeComments(id, episodeId, sourceUrl, parserVersion, comments) {
  const commentsJson = JSON.stringify(comments);
  const contentHash = createHash('sha256').update(commentsJson).digest('hex');
  const now = new Date().toISOString();
  database.exec('BEGIN IMMEDIATE');
  try {
    const previous = database.prepare(`SELECT version, content_hash AS contentHash FROM media_comment_feeds
      WHERE video_id = ? AND provider = 'tvmaze'`).get(id);
    const changed = !previous || previous.contentHash !== contentHash;
    const version = previous ? Number(previous.version) + (changed ? 1 : 0) : 1;
    if (changed) {
      database.prepare(`INSERT INTO media_comment_snapshots
        (video_id, provider, version, provider_item_id, source_url, parser_version, content_hash, comments_json, comment_count, captured_at)
        VALUES (?, 'tvmaze', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, version, String(episodeId), sourceUrl, parserVersion, contentHash, commentsJson, comments.length, now);
    }
    database.prepare(`INSERT INTO media_comment_feeds
      (video_id, provider, provider_item_id, status, source_url, parser_version, version, content_hash,
        comments_json, message, last_scraped_at, updated_at)
      VALUES (?, 'tvmaze', ?, 'ready', ?, ?, ?, ?, ?, '', ?, ?)
      ON CONFLICT(video_id, provider) DO UPDATE SET provider_item_id = excluded.provider_item_id,
        status = 'ready', source_url = excluded.source_url, parser_version = excluded.parser_version,
        version = excluded.version, content_hash = excluded.content_hash, comments_json = excluded.comments_json,
        message = '', last_scraped_at = excluded.last_scraped_at, updated_at = excluded.updated_at`)
      .run(id, String(episodeId), sourceUrl, parserVersion, version, contentHash, commentsJson, now, now);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

let torrentMetadataQueueRunning = false;
let torrentThumbnailBackfillRunning = false;
const torrentThumbnailRetryAt = new Map();
const torrentThumbnailAssignments = new Set();

function torrentThumbnailCandidates(id, tvmazeMetadata = null, filelistMetadata = null) {
  let tvmaze = tvmazeMetadata;
  let filelist = filelistMetadata;
  if (!tvmaze) {
    try {
      const row = database.prepare(`SELECT metadata_json AS metadataJson FROM torrent_tvmaze_metadata
        WHERE video_id = ? AND status = 'matched'`).get(id);
      tvmaze = JSON.parse(row?.metadataJson || '{}');
    } catch {}
  }
  if (!filelist) {
    try {
      const row = database.prepare(`SELECT c.metadata_json AS metadataJson FROM torrent_media_sources s
        JOIN torrent_collection_metadata c ON c.info_hash = s.info_hash
        WHERE s.video_id = ? AND c.status = 'ready'`).get(id);
      filelist = JSON.parse(row?.metadataJson || '{}');
    } catch {}
  }
  return [
    { provider: 'tvmaze', source: tvmaze?.episode?.image },
    { provider: 'tvmaze', source: tvmaze?.season?.image },
    { provider: 'tvmaze', source: tvmaze?.show?.image },
    { provider: 'filelist', source: filelist?.poster }
  ].filter((candidate, index, all) => {
    if (!candidate.source) return false;
    const allowed = candidate.provider === 'tvmaze'
      ? isAllowedTvmazeImageSource(candidate.source)
      : isAllowedFilelistImageSource(candidate.source);
    return allowed && all.findIndex(item => item.source === candidate.source) === index;
  });
}

async function applyTorrentVideoThumbnail(id, tvmazeMetadata = null, filelistMetadata = null) {
  if (torrentThumbnailAssignments.has(id)) return { status: 'in-progress' };
  torrentThumbnailAssignments.add(id);
  try {
    if (existingVideoThumbnail(id)) return { status: 'already-linked' };
    const video = database.prepare('SELECT thumbnail FROM videos WHERE video_id = ?').get(id);
    if (!video) return { status: 'missing-video' };
    const current = String(video.thumbnail || '').trim();
    const currentIsTorrentArtwork = isAllowedTvmazeImageSource(current) || isAllowedFilelistImageSource(current);
    if (current && !currentIsTorrentArtwork) return { status: 'existing-thumbnail' };
    const candidates = torrentThumbnailCandidates(id, tvmazeMetadata, filelistMetadata);
    if (!candidates.length) {
      torrentThumbnailRetryAt.set(id, Date.now() + 24 * 60 * 60_000);
      return { status: 'no-artwork' };
    }

    for (const candidate of candidates) {
      if (serverShuttingDown) return { status: 'stopping' };
      database.prepare(`UPDATE videos SET thumbnail = ? WHERE video_id = ?
        AND (trim(thumbnail) = '' OR thumbnail = ? OR thumbnail LIKE 'https://static.tvmaze.com/%' OR thumbnail LIKE 'https://image.tmdb.org/%')`)
        .run(candidate.source, id, current);
      if (existingCachedImage(candidate.source) || await cacheRemoteImage(candidate.source)) {
        const linked = rememberVideoThumbnail(id, candidate.source);
        if (linked) {
          torrentThumbnailRetryAt.delete(id);
          recordSystemAction({ actor: 'system', action: 'torrent.thumbnail_attached', entityType: 'video', entityId: id,
            outcome: 'ready', reasonCode: 'torrent-metadata-artwork', sourceComponent: `metadata-adapter.${candidate.provider}`,
            ruleId: 'torrent-thumbnail-fallback-v1', details: { provider: candidate.provider, sourceUrl: candidate.source } });
          return { status: 'ready', provider: candidate.provider, source: candidate.source };
        }
      }
      if (!remoteImageIsPermanentlyUnavailable(candidate.source)) {
        torrentThumbnailRetryAt.set(id, Date.now() + 15 * 60_000);
        return { status: 'pending', provider: candidate.provider, source: candidate.source };
      }
    }
    torrentThumbnailRetryAt.set(id, Date.now() + remoteImageNotFoundRetryMs);
    return { status: 'unavailable' };
  } finally {
    torrentThumbnailAssignments.delete(id);
  }
}

async function backfillTorrentVideoThumbnails() {
  if (torrentThumbnailBackfillRunning || serverShuttingDown || networkMode !== 'online') return;
  torrentThumbnailBackfillRunning = true;
  try {
    const now = Date.now();
    const rows = database.prepare(`SELECT t.video_id AS id
      FROM torrent_media_sources t
      JOIN videos v ON v.video_id = t.video_id
      LEFT JOIN video_thumbnail_assets ta ON ta.video_id = t.video_id
      LEFT JOIN torrent_tvmaze_metadata tv ON tv.video_id = t.video_id AND tv.status = 'matched'
      LEFT JOIN torrent_collection_metadata fc ON fc.info_hash = t.info_hash AND fc.status = 'ready'
      WHERE ta.video_id IS NULL
        AND (trim(v.thumbnail) = '' OR v.thumbnail LIKE 'https://static.tvmaze.com/%' OR v.thumbnail LIKE 'https://image.tmdb.org/%')
        AND (tv.video_id IS NOT NULL OR fc.info_hash IS NOT NULL)
        AND (
          CASE WHEN json_valid(tv.metadata_json) THEN COALESCE(json_extract(tv.metadata_json, '$.episode.image'),
            json_extract(tv.metadata_json, '$.season.image'), json_extract(tv.metadata_json, '$.show.image'), '') ELSE '' END <> ''
          OR CASE WHEN json_valid(fc.metadata_json) THEN COALESCE(json_extract(fc.metadata_json, '$.poster'), '') ELSE '' END <> ''
        )
      ORDER BY t.created_at DESC`).all();
    let processed = 0;
    for (const row of rows) {
      if (processed >= 3 || serverShuttingDown) break;
      if ((torrentThumbnailRetryAt.get(row.id) || 0) > now) continue;
      await applyTorrentVideoThumbnail(row.id);
      processed += 1;
    }
  } finally {
    torrentThumbnailBackfillRunning = false;
  }
}

function runFilelistMetadataQueue() {
  return runFilelistCollectionMetadataQueue({
    database, dataDirectory, collectionsDirectory: torrentCollectionsDirectory,
    torrentInboxDirectory, networkAvailable: () => networkMode === 'online',
    shuttingDown: () => serverShuttingDown, cacheImage: cacheRemoteImage, recordSystemAction
  });
}
async function runTorrentMetadataQueue() {
  if (torrentMetadataQueueRunning || serverShuttingDown || networkMode !== 'online') return;
  const item = database.prepare(`SELECT q.video_id AS id, q.attempts, s.torrent_name AS torrentName,
      s.torrent_path AS torrentPath, m.metadata_json AS metadataJson, m.status AS metadataStatus,
      m.updated_at AS metadataUpdatedAt
    FROM torrent_metadata_queue q JOIN torrent_media_sources s ON s.video_id = q.video_id
    LEFT JOIN torrent_tvmaze_metadata m ON m.video_id = q.video_id
    WHERE q.status IN ('queued', 'retry') AND (q.next_attempt_at = '' OR q.next_attempt_at <= ?)
    ORDER BY CASE WHEN q.next_attempt_at = '' THEN 0 ELSE 1 END, q.next_attempt_at, q.created_at LIMIT 1`)
    .get(new Date().toISOString());
  if (!item) return;
  torrentMetadataQueueRunning = true;
  const now = new Date().toISOString();
  database.prepare(`UPDATE torrent_metadata_queue SET status = 'processing', updated_at = ? WHERE video_id = ?`).run(now, item.id);
  try {
    let metadata = null;
    if (item.metadataStatus === 'matched') {
      try { metadata = JSON.parse(item.metadataJson || '{}'); } catch {}
    } else {
      let stored = {};
      try { stored = JSON.parse(database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(item.id)?.value || '{}'); } catch {}
      const collection = stored?.torrent?.collection || {};
      const result = await lookupTorrentTvmazeMetadata({
        torrentName: item.torrentName,
        torrentPath: item.torrentPath,
        collectionTitle: collection.title || '',
        collectionPosition: collection.position,
        collectionCount: collection.count
      });
      const updatedAt = new Date().toISOString();
      database.prepare(`INSERT INTO torrent_tvmaze_metadata
        (video_id, status, identity_json, metadata_json, message, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(video_id) DO UPDATE SET status = excluded.status, identity_json = excluded.identity_json,
          metadata_json = excluded.metadata_json, message = excluded.message, updated_at = excluded.updated_at`)
        .run(item.id, result.status, JSON.stringify(result.identity || {}), JSON.stringify(result.metadata || {}), result.message || '', updatedAt);
      if (result.status !== 'matched') {
        const retryAt = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();
        database.prepare(`UPDATE torrent_metadata_queue SET status = 'queued', attempts = 0, next_attempt_at = ?,
          message = ?, updated_at = ? WHERE video_id = ?`).run(retryAt, result.message || 'No unique TVmaze match was found.', updatedAt, item.id);
        return;
      }
      metadata = result.metadata;
    }
    const images = [metadata?.episode?.image, metadata?.season?.image, metadata?.show?.image].filter(Boolean);
    for (const source of images) {
      if (serverShuttingDown) return;
      await cacheRemoteImage(source);
    }
    await applyTorrentVideoThumbnail(item.id, metadata);
    const episodeId = Number(metadata?.episode?.id);
    if (!episodeId) throw new Error('The saved TVmaze match has no episode ID.');
    const discussion = await scrapeTvmazeEpisodeDiscussion(episodeId);
    const commenterImages = [...new Set(discussion.comments.map(comment => comment.authorThumbnail).filter(isAllowedTvmazeImageSource))].slice(0, 100);
    await Promise.all(commenterImages.map(source => cacheRemoteImage(source)));
    saveTorrentEpisodeComments(item.id, episodeId, discussion.sourceUrl, discussion.parserVersion, discussion.comments);
    const updatedAt = new Date().toISOString();
    const nextCheck = new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString();
    database.prepare(`UPDATE torrent_metadata_queue SET status = 'queued', attempts = 0, next_attempt_at = ?,
      message = 'TVmaze discussion is current; next refresh is scheduled.', updated_at = ? WHERE video_id = ?`)
      .run(nextCheck, updatedAt, item.id);
  } catch (error) {
    if (serverShuttingDown) return;
    const attempts = Number(item.attempts || 0) + 1;
    const retryMs = Number(error.retryAfterMs) || Math.min(24 * 60 * 60_000, 5 * 60_000 * (2 ** Math.min(attempts - 1, 8)));
    const nextAttemptAt = new Date(Date.now() + retryMs).toISOString();
    const message = String(error.message || error).slice(0, 500);
    const updatedAt = new Date().toISOString();
    database.prepare(`UPDATE torrent_metadata_queue SET status = 'retry', attempts = ?, next_attempt_at = ?,
      message = ?, updated_at = ? WHERE video_id = ?`).run(attempts, nextAttemptAt, message, updatedAt, item.id);
    console.warn(`[tvmaze] ${item.id}: ${message}; retry scheduled.`);
  } finally {
    torrentMetadataQueueRunning = false;
  }
}

function updateCommentBackfill(id, status, message = '', nextAttemptAt = '') {
  database.prepare(`UPDATE comment_backfill_queue SET status = ?, next_attempt_at = ?, message = ?, updated_at = ? WHERE video_id = ?`)
    .run(status, nextAttemptAt, String(message || '').slice(0, 500), new Date().toISOString(), id);
}

function limitCommentSnapshot(comments, limit = commentSnapshotLimit) {
  if (comments.length <= limit) return comments;
  const entries = comments.map((comment, index) => ({ comment, index, parent: null, children: [] }));
  const byId = new Map();
  for (const entry of entries) {
    const id = String(entry.comment.id || '').trim();
    if (id && !byId.has(id)) byId.set(id, entry);
  }
  for (const entry of entries) {
    const parentId = String(entry.comment.parent || '').trim();
    if (!parentId || parentId.toLowerCase() === 'root') continue;
    const parent = byId.get(parentId);
    if (!parent || parent === entry) continue;
    let ancestor = parent;
    let cycle = false;
    let steps = 0;
    while (ancestor && steps < limit) {
      if (ancestor === entry) { cycle = true; break; }
      ancestor = ancestor.parent;
      steps += 1;
    }
    if (!cycle) entry.parent = parent;
  }
  for (const entry of entries) {
    if (entry.parent) entry.parent.children.push(entry);
  }
  const roots = entries.filter(entry => !entry.parent);
  if (!roots.length) return comments.slice(0, limit);

  // Reserve room for distinct top-level comments, then spread replies round-robin.
  // Breadth-first ordering keeps each selected reply's full parent chain available.
  const initialRootCount = Math.min(15, limit, roots.length);
  const selected = new Set(roots.slice(0, initialRootCount));
  const replyQueues = roots.slice(0, initialRootCount).map(root => [...root.children]);
  let nextRootIndex = initialRootCount;
  while (selected.size < limit) {
    let added = false;
    for (let index = 0; index < replyQueues.length && selected.size < limit; index += 1) {
      const queue = replyQueues[index];
      const reply = queue.shift();
      if (reply) {
        selected.add(reply);
        queue.push(...reply.children);
        added = true;
      } else if (nextRootIndex < roots.length) {
        const root = roots[nextRootIndex++];
        selected.add(root);
        queue.push(...root.children);
        added = true;
      }
    }
    if (!added) break;
  }
  return entries.filter(entry => selected.has(entry)).map(entry => entry.comment);
}

function cleanComments(rawComments) {
  const comments = (Array.isArray(rawComments) ? rawComments : []).slice(0, commentSnapshotLimit * 2).map(comment => ({
    id: String(comment.id || '').slice(0, 300),
    parent: String(comment.parent || '').slice(0, 300),
    author: String(comment.author || 'YouTube user').slice(0, 200),
    authorId: String(comment.author_id || comment.authorId || '').slice(0, 300),
    authorUrl: String(comment.author_url || comment.authorUrl || '').slice(0, 2000),
    authorIsVerified: Boolean(comment.author_is_verified ?? comment.authorIsVerified),
    authorIsUploader: Boolean(comment.author_is_uploader ?? comment.authorIsUploader),
    text: String(comment.text || '').slice(0, 4000),
    likes: Number.isFinite(Number(comment.like_count ?? comment.likes)) ? Math.max(0, Number(comment.like_count ?? comment.likes)) : 0,
    published: String(comment.time_text || comment.published || '').slice(0, 100),
    timestamp: Number.isFinite(Number(comment.timestamp)) ? Number(comment.timestamp) : null,
    replyCount: Number.isFinite(Number(comment.reply_count ?? comment.replyCount)) ? Math.max(0, Number(comment.reply_count ?? comment.replyCount)) : 0,
    replyCountKnownZero: comment.replyCountKnownZero === true,
    isPinned: Boolean(comment.is_pinned ?? comment.isPinned),
    authorThumbnail: safeImage(comment.author_thumbnail || comment.authorThumbnail || '')
  })).filter(comment => comment.text.trim());
  const seen = new Set();
  const uniqueComments = comments.filter(comment => {
    const key = comment.id || `${comment.authorUrl}\u0000${comment.author}\u0000${comment.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return limitCommentSnapshot(uniqueComments, commentSnapshotLimit);
}

function stableExtractorMetadata(value, key = '', depth = 0) {
  if (omittedExtractorMetadataFields.has(String(key).toLowerCase()) || depth > 8) return undefined;
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return value.slice(0, key === 'description' ? 20_000 : 4_000);
  if (Array.isArray(value)) return value.slice(0, 500).map(item => stableExtractorMetadata(item, '', depth + 1)).filter(item => item !== undefined);
  if (typeof value !== 'object') return undefined;
  const result = {};
  for (const [childKey, childValue] of Object.entries(value).slice(0, 500)) {
    const clean = stableExtractorMetadata(childValue, childKey, depth + 1);
    if (clean !== undefined) result[childKey] = clean;
  }
  return result;
}

function saveVideoMetadataFromInfo(id, info) {
  if (!info || typeof info !== 'object') return;
  const previousVideo = database.prepare(`SELECT title, channel, channel_key AS channelKey, duration, topic,
    published_at AS publishedAt, published_at_precision AS publishedAtPrecision, published_age AS publishedAge
    FROM videos WHERE video_id = ?`).get(id) || {};
  saveVideoPublication(id, info);
  const publication = publicationFromInfo(info);
  const channel = cleanChannelName(info.channel || info.uploader);
  const existingChannel = String(database.prepare('SELECT channel FROM videos WHERE video_id = ?').get(id)?.channel || '');
  const repairRepeatedChannel = existingChannel && cleanChannelName(existingChannel) !== existingChannel ? 1 : 0;
  const channelId = String(info.channel_id || info.uploader_id || '').trim();
  const channelKey = cleanChannelKey(info.channel_url || info.uploader_url || (/^UC[A-Za-z0-9_-]{20,32}$/.test(channelId) ? `channel/${channelId}` : ''));
  const channelUrl = channelKey ? `https://www.youtube.com/${channelKey}` : '';
  const duration = formatDurationSeconds(info.duration) || cleanDurationLabel(info.duration_string) ||
    (info.is_live || info.live_status === 'is_live' ? 'LIVE' : info.is_upcoming || info.live_status === 'is_upcoming' ? 'UPCOMING' : '');
  const thumbnailVariants = Array.isArray(info.thumbnails) ? [...info.thumbnails].sort((a, b) => (Number(b.width) || 0) * (Number(b.height) || 0) - (Number(a.width) || 0) * (Number(a.height) || 0)) : [];
  const thumbnail = safeImage(info.thumbnail) || thumbnailVariants.map(item => safeImage(item?.url)).find(Boolean) || '';
  const avatar = safeImage(info.channel_thumbnail || info.uploader_thumbnail || info.channel_avatar || info.uploader_avatar || '');
  const title = String(info.title || '').trim().slice(0, 500);
  database.prepare(`UPDATE videos SET
    title = CASE WHEN ? <> '' AND (trim(title) = '' OR lower(trim(title)) = lower(video_id)) THEN ? ELSE title END,
    channel = CASE WHEN ? <> '' AND lower(?) NOT IN ('youtube', 'channel unavailable')
      AND (trim(channel) = '' OR lower(trim(channel)) IN ('youtube', 'channel unavailable') OR ? = 1) THEN ? ELSE channel END,
    channel_key = CASE WHEN trim(channel_key) = '' AND ? <> '' THEN ? ELSE channel_key END,
    channel_url = CASE WHEN trim(channel_url) = '' AND ? <> '' THEN ? ELSE channel_url END,
    thumbnail = CASE WHEN trim(thumbnail) = '' AND ? <> '' THEN ? ELSE thumbnail END,
    avatar = CASE WHEN trim(avatar) = '' AND ? <> '' THEN ? ELSE avatar END,
    duration = CASE WHEN ? <> '' AND (trim(duration) = '' OR upper(trim(duration)) IN ('LIVE', 'UPCOMING') AND ? NOT IN ('LIVE', 'UPCOMING')) THEN ? ELSE duration END
    WHERE video_id = ?`).run(
      title, title, channel, channel, repairRepeatedChannel, channel, channelKey, channelKey, channelUrl, channelUrl,
      thumbnail, thumbnail, avatar, avatar, duration, duration, duration, id
    );

  const text = (value, limit = 1000) => typeof value === 'string' ? value.slice(0, limit) : '';
  const numbers = ['duration', 'timestamp', 'release_timestamp', 'view_count', 'like_count', 'comment_count', 'channel_follower_count', 'age_limit'];
  const capturedAt = new Date().toISOString();
  const metadata = {
    extractorMetadataCaptured: info.extractorMetadataCaptured !== false,
    metadataSource: text(info.metadata_source, 80) || 'yt-dlp',
    capturedAt,
    id: text(info.id || id, 40), title, fulltitle: text(info.fulltitle, 1000), alt_title: text(info.alt_title, 1000),
    description: text(info.description, 20_000), extractor: text(info.extractor, 100), extractor_key: text(info.extractor_key, 100),
    webpage_url: text(info.webpage_url, 2_000), original_url: text(info.original_url, 2_000),
    uploader: text(cleanChannelName(info.uploader), 500), uploader_id: text(info.uploader_id, 300), uploader_url: text(info.uploader_url, 2_000),
    channel: text(cleanChannelName(info.channel), 500), channel_id: text(info.channel_id, 300), channel_url: text(info.channel_url, 2_000), channel_follower_count: Number(info.channel_follower_count) || null,
    duration_string: text(info.duration_string, 80), upload_date: text(info.upload_date, 40), release_date: text(info.release_date, 40), modified_date: text(info.modified_date, 40),
    publishedAt: publication.publishedAt, publishedAtPrecision: publication.precision, publishedAge: publication.publishedAge,
    live_status: text(info.live_status, 80), availability: text(info.availability, 80), language: text(info.language, 80), license: text(info.license, 200),
    release_year: Number(info.release_year) || null, artist: text(info.artist, 500), album: text(info.album, 500), track: text(info.track, 500),
    series: text(info.series, 500), season_number: Number(info.season_number) || null, episode_number: Number(info.episode_number) || null, episode: text(info.episode, 500),
    thumbnail, thumbnails: thumbnailVariants.slice(0, 12).map(item => ({ url: safeImage(item?.url), width: Number(item?.width) || 0, height: Number(item?.height) || 0 })).filter(item => item.url),
    categories: Array.isArray(info.categories) ? info.categories.slice(0, 50).map(item => text(String(item), 200)) : [],
    tags: Array.isArray(info.tags) ? info.tags.slice(0, 250).map(item => text(String(item), 200)) : [],
    chapters: Array.isArray(info.chapters) ? info.chapters.slice(0, 200).map(chapter => ({ start_time: Number(chapter?.start_time) || 0, end_time: Number(chapter?.end_time) || 0, title: text(chapter?.title, 500) })) : [],
    commentsCaptureLimit: commentSnapshotLimit,
    commentsReturnedByExtractor: Array.isArray(info.comments) ? info.comments.length : null,
    extractorFields: stableExtractorMetadata(info)
  };
  for (const key of numbers) metadata[key] = Number.isFinite(Number(info[key])) ? Number(info[key]) : null;
  const prior = database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value;
  let previous = {};
  try { previous = JSON.parse(prior || '{}'); } catch {}
  const metricKeys = ['view_count', 'like_count', 'comment_count', 'channel_follower_count'];
  for (const key of metricKeys) {
    if (metadata[key] === null && previous[key] !== undefined && previous[key] !== null) metadata[key] = previous[key];
  }
  const topicInference = inferVideoTopic({
    topic: info.topic,
    title: metadata.title || title,
    channel: metadata.channel || channel,
    categories: [...(Array.isArray(metadata.categories) ? metadata.categories : []), ...(Array.isArray(previous.categories) ? previous.categories : [])],
    tags: [...(Array.isArray(metadata.tags) ? metadata.tags : []), ...(Array.isArray(previous.tags) ? previous.tags : [])],
    description: metadata.description || previous.description || '',
    artist: metadata.artist,
    album: metadata.album,
    track: metadata.track
  });
  if (topicInference) {
    metadata.topicClassification = { ...topicInference, version: 1, classifiedAt: capturedAt };
    database.prepare('UPDATE videos SET topic = ? WHERE video_id = ? AND trim(topic) = ?').run(topicInference.topic, id, '');
  }
  const observedMetrics = Object.fromEntries(metricKeys.filter(key => metadata[key] !== null).map(key => [key, metadata[key]]));
  if (Object.values(observedMetrics).some(value => Number.isFinite(Number(value)))) {
    let previousMetrics = {};
    try { previousMetrics = previous.publicMetrics && typeof previous.publicMetrics === 'object' ? previous.publicMetrics : {}; } catch {}
    metadata.publicMetrics = { ...previousMetrics, ...observedMetrics, capturedAt, source: metadata.metadataSource };
  }
  const storedMetadata = { ...previous, ...metadata };
  database.prepare(`INSERT INTO video_metadata (video_id, metadata_json, local_assets_json, updated_at) VALUES (?, ?, '[]', ?)
    ON CONFLICT(video_id) DO UPDATE SET metadata_json = excluded.metadata_json, updated_at = excluded.updated_at`)
    .run(id, JSON.stringify(storedMetadata), new Date().toISOString());
  const currentVideo = database.prepare(`SELECT title, channel, channel_key AS channelKey, duration, topic,
    published_at AS publishedAt, published_at_precision AS publishedAtPrecision, published_age AS publishedAge
    FROM videos WHERE video_id = ?`).get(id) || {};
  const changedFields = Object.keys(currentVideo).filter(key => String(previousVideo[key] ?? '') !== String(currentVideo[key] ?? ''));
  const previousObservedMetrics = Object.fromEntries(metricKeys.filter(key => previous.publicMetrics?.[key] !== undefined).map(key => [key, previous.publicMetrics[key]]));
  const capturedMetadataFields = [
    ['description', storedMetadata.description, previous.description],
    ['tags', storedMetadata.tags?.length || 0, previous.tags?.length || 0],
    ['chapters', storedMetadata.chapters?.length || 0, previous.chapters?.length || 0],
    ['publicMetrics', JSON.stringify(observedMetrics), JSON.stringify(previousObservedMetrics)]
  ].filter(([, next, before]) => String(next ?? '') !== String(before ?? '')).map(([key]) => key);
  if (changedFields.length || capturedMetadataFields.length || !prior) {
    const fields = [...new Set([...changedFields, ...capturedMetadataFields])];
    recordSystemAction({
      action: 'metadata.video_details_captured', entityType: 'video', entityId: id,
      outcome: prior ? 'updated' : 'captured', sourceComponent: 'metadata-capture',
      ruleId: 'video-metadata-upsert-v1', evidence: [currentVideo.title, currentVideo.channel].filter(Boolean).join(' · '),
      details: {
        metadataSource: metadata.metadataSource, extractor: metadata.extractor,
        fieldsChanged: fields, title: currentVideo.title || '', channel: currentVideo.channel || '',
        channelKey: currentVideo.channelKey || '', duration: currentVideo.duration || '',
        descriptionCharacters: metadata.description?.length || 0,
        tagsCount: metadata.tags?.length || 0, chaptersCount: metadata.chapters?.length || 0,
        publicMetrics: observedMetrics
      }
    });
  }
}

function watchMetadataFromStored(metadataJson) {
  let metadata = {};
  try { metadata = JSON.parse(metadataJson || '{}'); } catch {}
  const extractor = metadata.extractorFields && typeof metadata.extractorFields === 'object' ? metadata.extractorFields : {};
  const stringValue = (...values) => {
    const value = values.find(item => typeof item === 'string' && item.trim());
    return value ? value.trim().slice(0, 20_000) : '';
  };
  const numberValue = (...values) => {
    const value = values.find(item => item !== null && item !== undefined && item !== '' && Number.isFinite(Number(item)));
    return value === undefined ? null : Number(value);
  };
  const listValue = (...values) => {
    const value = values.find(item => Array.isArray(item) && item.length);
    return value ? value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim().slice(0, 500)).slice(0, 250) : [];
  };
  const technical = [
    ['Resolution', stringValue(extractor.resolution, metadata.resolution) || (numberValue(extractor.width, metadata.width) && numberValue(extractor.height, metadata.height) ? `${numberValue(extractor.width, metadata.width)} × ${numberValue(extractor.height, metadata.height)}` : '')],
    ['Frame rate', numberValue(extractor.fps, metadata.fps) ? `${numberValue(extractor.fps, metadata.fps)} fps` : ''],
    ['Aspect ratio', stringValue(extractor.aspect_ratio, metadata.aspect_ratio)],
    ['Format', stringValue(extractor.format, metadata.format, extractor.format_note, metadata.format_note)],
    ['Video codec', stringValue(extractor.vcodec, metadata.vcodec)],
    ['Audio codec', stringValue(extractor.acodec, metadata.acodec)],
    ['Dynamic range', stringValue(extractor.dynamic_range, metadata.dynamic_range)],
    ['Estimated source size', numberValue(extractor.filesize, metadata.filesize) || numberValue(extractor.filesize_approx, metadata.filesize_approx)],
    ['Bitrate', numberValue(extractor.tbr, metadata.tbr) ? `${numberValue(extractor.tbr, metadata.tbr)} kb/s` : '']
  ].filter(([, value]) => value !== '' && value !== null).map(([label, value]) => ({ label, value }));
  const externalAcquisition = metadata.externalAcquisition && typeof metadata.externalAcquisition === 'object' ? metadata.externalAcquisition : {};
  const ageLimit = numberValue(metadata.age_limit, extractor.age_limit);
  const context = [
    ['Full title', stringValue(metadata.fulltitle)], ['Alternate title', stringValue(metadata.alt_title)],
    ['Uploader', stringValue(metadata.uploader, extractor.uploader)],
    ['Uploaded', stringValue(metadata.upload_date, extractor.upload_date)],
    ['Released', stringValue(metadata.release_date, extractor.release_date)],
    ['Last updated', stringValue(metadata.modified_date, extractor.modified_date)],
    ['Release year', numberValue(metadata.release_year, extractor.release_year)],
    ['Availability', stringValue(metadata.availability, extractor.availability)],
    ['Live status', stringValue(metadata.live_status, extractor.live_status)],
    ['Artist', stringValue(metadata.artist, extractor.artist)], ['Album', stringValue(metadata.album, extractor.album)],
    ['Track', stringValue(metadata.track, extractor.track)], ['Series', stringValue(metadata.series, extractor.series)],
    ['Season', numberValue(metadata.season_number, extractor.season_number)],
    ['Episode', stringValue(metadata.episode, extractor.episode) || numberValue(metadata.episode_number, extractor.episode_number)],
    ['Language', stringValue(metadata.language, extractor.language)], ['License', stringValue(metadata.license, extractor.license)],
    ['Age rating', ageLimit === 0 ? 'All ages' : ageLimit]
  ].filter(([, value]) => value !== '' && value !== null).map(([label, value]) => ({ label, value }));
  const sourceId = stringValue(externalAcquisition.sourceId);
  if (sourceId) context.push({ label: 'Original source ID', value: sourceId });
  const cleanChapters = (Array.isArray(metadata.chapters) ? metadata.chapters : Array.isArray(extractor.chapters) ? extractor.chapters : [])
    .slice(0, 200).map(chapter => ({ start: Number(chapter?.start_time) || 0, title: String(chapter?.title || '').trim().slice(0, 500) })).filter(chapter => chapter.title);
  return {
    description: stringValue(metadata.description, metadata.sourceDescription),
    categories: listValue(metadata.categories, extractor.categories),
    tags: listValue(metadata.tags, extractor.tags),
    sourceViews: numberValue(metadata.view_count, metadata.publicMetrics?.view_count, extractor.view_count),
    likes: numberValue(metadata.like_count, metadata.publicMetrics?.like_count, extractor.like_count),
    comments: numberValue(metadata.comment_count, metadata.publicMetrics?.comment_count, extractor.comment_count),
    channelFollowers: numberValue(metadata.channel_follower_count, extractor.channel_follower_count),
    capturedAt: stringValue(metadata.capturedAt, metadata.sourceCapturedAt),
    metadataSource: stringValue(metadata.metadataSource),
    technical,
    context,
    chapters: cleanChapters
  };
}

function watchVideoProvenance(videoId) {
  return database.prepare(`SELECT source_type AS sourceType, source_label AS sourceLabel, source_url AS sourceUrl,
      first_seen AS firstSeen, last_seen AS lastSeen, observations
    FROM video_provenance WHERE video_id = ? ORDER BY first_seen, source_type, source_key`).all(videoId);
}

function saveLocalVideoMetadataSnapshot(id, localAssets = []) {
  const video = database.prepare(`SELECT video_id AS id, url, title, channel, channel_key AS channelKey, channel_url AS channelUrl,
    thumbnail, avatar, duration, meta, kind, section, topic, published_at AS publishedAt,
    published_at_precision AS publishedAtPrecision, published_age AS publishedAge FROM videos WHERE video_id = ?`).get(id);
  if (!video) return;
  const prior = database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value;
  let metadata = {};
  try { metadata = JSON.parse(prior || '{}'); } catch {}
  const updatedAt = new Date().toISOString();
  database.prepare(`INSERT INTO video_metadata (video_id, metadata_json, local_assets_json, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET metadata_json = excluded.metadata_json, local_assets_json = excluded.local_assets_json, updated_at = excluded.updated_at`)
    .run(id, JSON.stringify({ ...metadata, ...video }), JSON.stringify(localAssets), updatedAt);
  invalidateHistoryOverviewCache();
}

function saveVideoChannel(id, info) {
  saveVideoMetadataFromInfo(id, info);
  return database.prepare('SELECT channel FROM videos WHERE video_id = ?').get(id)?.channel || '';
}

function saveVideoDuration(id, info) {
  const duration = formatDurationSeconds(info.duration) || cleanDurationLabel(info.duration_string) ||
    (info.is_live || info.live_status === 'is_live' ? 'LIVE' :
      info.is_upcoming || info.live_status === 'is_upcoming' ? 'UPCOMING' : '');
  if (duration) database.prepare("UPDATE videos SET duration = ? WHERE video_id = ? AND (trim(duration) = '' OR upper(trim(duration)) IN ('LIVE', 'UPCOMING') AND upper(?) NOT IN ('LIVE', 'UPCOMING'))").run(duration, id, duration);
  return duration;
}

function setDurationLookup(id, status, message = '', nextAttemptAt = '') {
  const previous = database.prepare('SELECT status, message FROM video_duration_lookups WHERE video_id = ?').get(id);
  database.prepare(`INSERT INTO video_duration_lookups (video_id, status, message, updated_at, next_attempt_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET status = excluded.status, message = excluded.message,
      updated_at = excluded.updated_at, next_attempt_at = excluded.next_attempt_at`)
    .run(id, status, String(message).slice(0, 500), new Date().toISOString(), String(nextAttemptAt || ''));
  if (previous?.status !== status) {
    recordSystemAction({
      action: 'metadata.duration_lookup_status_changed', entityType: 'video', entityId: id,
      outcome: status, reasonCode: status === 'unavailable' ? 'source-or-metadata-unavailable' : '',
      sourceComponent: 'duration-lookup-state-machine', ruleId: 'duration-lookup-status-transition-v1',
      evidence: sanitizeLedgerText(message, 1000),
      details: { from: previous?.status || 'absent', to: status, nextAttemptAt: String(nextAttemptAt || '') }
    });
  }
}

const terminalYouTubeAvailabilityStatuses = new Set(['removed']);
function youtubeSourceAvailability(id) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(id || '')) || externalMediaSource(id)) return null;
  return videoSourceAvailabilityById.get(id) || null;
}

function isYouTubeSourceUnavailable(id) {
  return !youtubeSourcePolicy(id, { method: 'public-server' }).allowed;
}

function youtubeSourcePolicy(id, options = {}) {
  return youtubeAcquisitionDecision(youtubeSourceAvailability(id), options);
}

function isYouTubeSourceRemoved(id) {
  return terminalYouTubeAvailabilityStatuses.has(youtubeSourceAvailability(id)?.status);
}

function isYouTubeBrowserCaptureAllowed(id, { manual = false } = {}) {
  return youtubeSourcePolicy(id, { method: 'signed-in-browser', manual }).allowed;
}

function hasYouTubeBrowserAccess(id) {
  return youtubeSourceAvailability(id)?.browserStatus === 'accessible';
}

function classifyYouTubeSourceUnavailable(reason) {
  return classifyYouTubeSourceFailure(reason);
}

function classifyYouTubeInfoUnavailable(info) {
  return classifyYouTubeInfoFailure(info);
}

function recordYouTubeAvailability(id, status, reason = '') {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(id || '')) || externalMediaSource(id)) return;
  const now = new Date().toISOString();
  const previous = youtubeSourceAvailability(id);
  const safeReason = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const confidence = status === 'unavailable' ? 'uncertain' : status === 'available' ? 'observed' : 'explicit';
  const nextCheckAt = status === 'unavailable'
    ? new Date(Date.now() + YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS).toISOString()
    : status === 'private' || status === 'removed' ? 'never' : '';
  const firstUnavailableAt = ['private', 'removed', 'unavailable'].includes(status)
    ? (!previous || previous.status === 'available' ? now : previous.firstUnavailableAt || now)
    : previous?.firstUnavailableAt || '';
  const firstAvailableAt = status === 'available'
    ? previous?.firstAvailableAt || now
    : previous?.firstAvailableAt || '';
  database.prepare(`INSERT INTO video_source_availability
    (video_id, provider, status, reason, first_available_at, last_available_at, first_unavailable_at, last_checked_at,
      confidence, access_method, next_check_at)
    VALUES (?, 'youtube', ?, ?, ?, ?, ?, ?, ?, 'public-server', ?)
    ON CONFLICT(video_id) DO UPDATE SET provider = 'youtube', status = excluded.status, reason = excluded.reason,
      first_available_at = excluded.first_available_at,
      last_available_at = CASE WHEN excluded.status = 'available' THEN excluded.last_checked_at ELSE video_source_availability.last_available_at END,
      first_unavailable_at = excluded.first_unavailable_at,
      last_checked_at = excluded.last_checked_at, confidence = excluded.confidence,
      access_method = excluded.access_method, next_check_at = excluded.next_check_at`)
    .run(id, status, safeReason, firstAvailableAt, status === 'available' ? now : previous?.lastAvailableAt || '',
      firstUnavailableAt, now, confidence, nextCheckAt);
  videoSourceAvailabilityById.set(id, database.prepare(`SELECT video_id AS videoId, provider, status, reason,
    first_available_at AS firstAvailableAt, last_available_at AS lastAvailableAt,
    first_unavailable_at AS firstUnavailableAt, last_checked_at AS lastCheckedAt,
    confidence, access_method AS accessMethod, next_check_at AS nextCheckAt,
    browser_status AS browserStatus, browser_reason AS browserReason,
    browser_checked_at AS browserCheckedAt, browser_attempts AS browserAttempts
    FROM video_source_availability WHERE video_id = ?`).get(id));
  if (!previous || previous.status !== status || previous.reason !== safeReason || previous.confidence !== confidence || status === 'unavailable') {
    recordYouTubeAvailabilityEvent(id, status, safeReason, 'public-server', confidence, now);
  }
}

function recordYouTubeAvailabilityEvent(id, status, reason, accessMethod, confidence = '') {
  const now = new Date().toISOString();
  database.prepare(`INSERT INTO video_source_availability_events (video_id, provider, status, reason, observed_at, access_method, confidence)
    VALUES (?, 'youtube', ?, ?, ?, ?, ?)`).run(id, status, String(reason || '').slice(0, 500), now, accessMethod, confidence);
}

function recordYouTubeSourceAvailable(id, { confirmedDownload = false, confirmedRecheck = false } = {}) {
  const previous = youtubeSourceAvailability(id);
  if (!confirmedDownload && !confirmedRecheck && previous?.status === 'removed') return;
  recordYouTubeAvailability(id, 'available', confirmedDownload
    ? 'Media was successfully acquired by yt-dlp.'
    : confirmedRecheck
      ? 'A manual server-side yt-dlp source recheck successfully retrieved public metadata.'
      : 'Server-side yt-dlp metadata was successfully retrieved without browser credentials.');
  if (confirmedRecheck) recordYouTubeAvailabilityEvent(id, 'manual-recheck-complete', 'The public server recheck retrieved metadata.', 'public-server', 'user-requested');
}

function recordYouTubeBrowserAccess(id, status, reason = '') {
  let previous = youtubeSourceAvailability(id);
  if (!['accessible', 'blocked'].includes(status)) return;
  const now = new Date().toISOString();
  const safeReason = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!previous) {
    database.prepare(`INSERT OR IGNORE INTO video_source_availability
      (video_id, provider, status, reason, first_available_at, last_available_at, first_unavailable_at, last_checked_at,
        confidence, access_method, next_check_at)
      VALUES (?, 'youtube', 'unknown', '', '', '', '', ?, 'observed', 'signed-in-browser', '')`).run(id, now);
    previous = refreshYouTubeAvailability(id);
  }
  database.prepare(`UPDATE video_source_availability SET browser_status = ?, browser_reason = ?, browser_checked_at = ? WHERE video_id = ?`)
    .run(status, safeReason, now, id);
  refreshYouTubeAvailability(id);
  database.prepare(`UPDATE video_source_rechecks SET status = ?, updated_at = ?, message = ?
    WHERE video_id = ? AND status = 'waiting-extension'`)
    .run(status === 'accessible' ? 'complete' : 'failed', now,
      status === 'accessible' ? 'The signed-in browser confirmed access.' : safeReason || 'The signed-in browser could not confirm access.', id);
  if (previous.browserStatus !== status || previous.browserReason !== safeReason) {
    recordYouTubeAvailabilityEvent(id, `browser-${status}`, safeReason, 'signed-in-browser', 'observed');
  }
}

function refreshYouTubeAvailability(id) {
  const state = database.prepare(`SELECT video_id AS videoId, provider, status, reason,
    first_available_at AS firstAvailableAt, last_available_at AS lastAvailableAt,
    first_unavailable_at AS firstUnavailableAt, last_checked_at AS lastCheckedAt,
    confidence, access_method AS accessMethod, next_check_at AS nextCheckAt,
    browser_status AS browserStatus, browser_reason AS browserReason,
    browser_checked_at AS browserCheckedAt, browser_attempts AS browserAttempts
    FROM video_source_availability WHERE video_id = ?`).get(id);
  if (state) videoSourceAvailabilityById.set(id, state);
  return state || null;
}

function reserveYouTubeBrowserProbe(id) {
  const now = new Date().toISOString();
  const result = database.prepare(`UPDATE video_source_availability SET browser_status = 'pending',
    browser_attempts = browser_attempts + 1, browser_checked_at = ?, browser_reason = ''
    WHERE video_id = ? AND status IN ('private', 'unavailable') AND browser_attempts < 1 AND browser_status = 'unknown'`)
    .run(now, id);
  if (result.changes) refreshYouTubeAvailability(id);
  return result.changes === 1;
}

function recordYouTubeSourceUnavailable(id, classification) {
  if (!classification) return;
  recordYouTubeAvailability(id, classification.status, classification.message);
  const commentJob = commentJobs.get(id);
  if (commentJob) {
    commentJobs.delete(id);
    commentJob.kill('SIGTERM');
  }
  const channelLookup = channelLookups.get(id);
  if (channelLookup) {
    channelLookup.status = 'unavailable';
    channelLookup.child?.kill('SIGTERM');
  }
  const uncertainRetryAt = classification.status === 'unavailable'
    ? youtubeSourceAvailability(id)?.nextCheckAt || new Date(Date.now() + YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS).toISOString()
    : '';
  setDurationLookup(id, 'unavailable', `${classification.message} Automatic public metadata acquisition is paused.`,
    classification.status === 'unavailable' ? uncertainRetryAt : 'never');
  const comments = commentsForMetadata(id);
  if (comments?.status !== 'ready') {
    saveComments(id, 'unavailable', comments?.comments || [], `${classification.message} Saved comments, if any, are preserved.`);
  }
  updateCommentBackfill(id, classification.status === 'unavailable' ? 'retry' : 'skipped', classification.message, uncertainRetryAt);
  const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(id);
  if (downloaded) {
    const attempts = Number(database.prepare('SELECT attempts FROM download_metadata WHERE video_id = ?').get(id)?.attempts) || 0;
    updateDownloadedMetadata(id, classification.status === 'removed' ? 'source-unavailable' : 'waiting-extension',
      'source check', classification.message, { attempts, nextAttemptAt: classification.status === 'unavailable' ? uncertainRetryAt : '' });
  }
  if (classification.status !== 'removed' && isYouTubeBrowserCaptureAllowed(id)) {
    queueExtensionMetadataCapture(id, classification.message, { accessProbe: true });
  }
}

const ageConfirmationPattern = /sign in to confirm your age|confirm your age|age[- ]restricted/i;
function classifyDurationFailure(reason, referenceAt = Date.now(), videoId = '') {
  const rawSource = String(reason || '');
  const raw = rawSource.replace(/\s+/g, ' ').trim();
  const human = raw.replace(/^ERROR:\s*/i, '').replace(/^\[youtube\]\s*[A-Za-z0-9_-]+:\s*/i, '').trim();
  const humanFailure = human
    .replace(/\s+No duration lookup will be retried automatically[\s\S]*$/i, '')
    .replace(/[.!?]+$/, '')
    .trim();
  const upcoming = raw.match(/(?:this live event will begin|premieres?)\s+in\s+(\d+(?:\.\d+)?)\s+(seconds?|minutes?|hours?|days?|weeks?)\b/i);
  if (upcoming) {
    const amount = Number(upcoming[1]);
    const unit = upcoming[2].toLowerCase();
    const multiplier = unit.startsWith('second') ? 1_000 : unit.startsWith('minute') ? 60_000 : unit.startsWith('hour') ? 3_600_000 : unit.startsWith('day') ? 86_400_000 : 604_800_000;
    const referenceMs = typeof referenceAt === 'number' ? referenceAt : Date.parse(referenceAt);
    const nextAttemptAt = new Date((Number.isFinite(referenceMs) ? referenceMs : Date.now()) + amount * multiplier + 15 * 60_000).toISOString();
    return {
      status: 'upcoming',
      label: 'UPCOMING',
      nextAttemptAt,
      message: `${human ? `${human.replace(/[.!?]+$/, '')}.` : 'This live event or premiere is not available yet.'} Video length will be checked again shortly after it begins.`
    };
  }
  const paidEvidence = paidContentDiagnostic(rawSource, videoId);
  if (paidEvidence) {
    return {
      status: 'unavailable', nextAttemptAt: 'never', acquisitionExclusionReason: 'paid-content',
      acquisitionExclusionRule: paidEvidence.ruleId, acquisitionExclusionEvidence: paidEvidence.evidence,
      message: `${humanFailure || 'This video requires payment to watch'} No duration lookup will be retried automatically.`
    };
  }
  if (/this live stream recording is not available|live stream recording.*(?:unavailable|not available)/i.test(raw)) {
    return {
      status: 'unavailable', nextAttemptAt: 'never',
      message: `${humanFailure || 'This live stream recording is not available'} No duration lookup will be retried automatically.`
    };
  }
  return null;
}

function saveClassifiedDurationFailure(id, classification) {
  recordSystemAction({
    action: 'metadata.duration_failure_classified', entityType: 'video', entityId: id,
    outcome: classification.status || 'unavailable',
    reasonCode: classification.acquisitionExclusionReason || classification.status || 'unavailable',
    sourceComponent: 'duration-lookup-policy',
    ruleId: classification.acquisitionExclusionRule || 'duration-failure-policy-v1',
    evidence: classification.acquisitionExclusionEvidence || sanitizeLedgerText(classification.message),
    details: { nextAttemptAt: classification.nextAttemptAt || '' }
  });
  if (classification.acquisitionExclusionReason) {
    excludeAcquisitionVideo(id, classification.acquisitionExclusionReason, {
      sourceComponent: 'duration-lookup-policy',
      ruleId: classification.acquisitionExclusionRule,
      evidence: classification.acquisitionExclusionEvidence
    });
    return;
  }
  if (classification.status === 'upcoming') {
    database.prepare("UPDATE videos SET duration = 'UPCOMING' WHERE video_id = ? AND (trim(duration) = '' OR upper(trim(duration)) = 'UPCOMING')").run(id);
    setDurationLookup(id, 'upcoming', classification.message, classification.nextAttemptAt);
  } else {
    setDurationLookup(id, 'unavailable', classification.message, 'never');
  }
}

function queueExtensionMetadataCapture(id, reason = '', { force = false, accessProbe = false, manual = false } = {}) {
  if (!isYouTubeMediaSource(id)) return false;
  if (isYouTubeSourceRemoved(id)) return false;
  const sourceState = youtubeSourceAvailability(id);
  if (sourceState && ['private', 'unavailable'].includes(sourceState.status)) {
    if (!accessProbe && !manual) return false;
    if (accessProbe && sourceState.browserStatus === 'accessible' && !manual) return false;
    if (!isYouTubeBrowserCaptureAllowed(id, { manual })) return false;
  } else if (isYouTubeSourceUnavailable(id) && !manual) return false;
  const savedDuration = database.prepare('SELECT duration FROM videos WHERE video_id = ?').get(id)?.duration || '';
  if (!force && !accessProbe && String(savedDuration).trim() && !/^UPCOMING$/i.test(String(savedDuration).trim())) {
    setDurationLookup(id, 'ready', 'Video length is already present in the local library.');
    return false;
  }
  const detail = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  const reasonText = ageConfirmationPattern.test(detail)
    ? 'YouTube requires age confirmation.'
    : /channel name.*missing|missing.*channel name/i.test(detail)
      ? 'The channel name is missing from local metadata.'
    : /dns|resolve|nodename|transporterror|network|connection/i.test(detail)
      ? 'The server could not reach YouTube because of a DNS or network error.'
    : /no duration metadata|no video length/i.test(detail)
      ? 'yt-dlp returned no video length.'
      : /timed? ?out/i.test(detail)
        ? 'yt-dlp metadata lookup timed out.'
        : /enoent|not installed|unavailable/i.test(detail)
          ? 'yt-dlp could not provide metadata.'
          : detail ? `yt-dlp metadata lookup failed: ${detail}` : 'yt-dlp did not provide complete metadata.';
  const message = accessProbe
    ? `${reasonText} YourTube paused public server retries and is checking once through the signed-in browser.`
    : `${reasonText} Waiting for the extension to capture rendered details from the signed-in YouTube page.`;
  const previous = database.prepare('SELECT status, next_attempt_at AS nextAttemptAt FROM video_duration_lookups WHERE video_id = ?').get(id);
  if (!force && !accessProbe && previous?.status === 'unavailable' && previous.nextAttemptAt === 'never') return false;
  if ((force && manual) || !['extension', 'capturing', 'extension-retry', 'ready'].includes(previous?.status)) {
    database.prepare('UPDATE video_duration_lookups SET extension_attempts = 0 WHERE video_id = ?').run(id);
  }
  setDurationLookup(id, 'extension', message);
  const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(id);
  if (downloaded) updateDownloadedMetadata(id, 'waiting-extension', 'extension capture', message, { nextAttemptAt: '' });
  return true;
}

for (const lookup of database.prepare("SELECT video_id AS id, message, updated_at AS updatedAt FROM video_duration_lookups WHERE status IN ('pending', 'unavailable')").all()) {
  const classified = classifyDurationFailure(lookup.message, lookup.updatedAt, lookup.id);
  if (classified) {
    saveClassifiedDurationFailure(lookup.id, classified);
    database.prepare('UPDATE video_duration_lookups SET updated_at = ? WHERE video_id = ?').run(lookup.updatedAt, lookup.id);
  } else if (ageConfirmationPattern.test(lookup.message || '') || /no duration metadata was returned|metadata lookup timed out|yt-dlp is unavailable|failed to resolve|nodename nor servname|transporterror|dns|network is unreachable/i.test(lookup.message || '')) {
    queueExtensionMetadataCapture(lookup.id, lookup.message);
  }
}

function lookupVideoDuration(id, url, { manualSourceRecheck = false } = {}) {
  if (isYouTubeSourceUnavailable(id) && !manualSourceRecheck) {
    const state = youtubeSourceAvailability(id);
    return Promise.resolve({ duration: '', blocked: false, terminal: true, sourceUnavailable: true, message: state?.reason || 'YouTube reports this video as unavailable.' });
  }
  return new Promise(resolve => {
    database.prepare("UPDATE videos SET duration = '' WHERE video_id = ? AND upper(trim(duration)) = 'UPCOMING'").run(id);
    setDurationLookup(id, 'running');
    const child = spawnTracked(process.env.YT_DLP_PATH || 'yt-dlp', [
      '--ignore-config', '--no-cookies', '--no-playlist', '--no-color', '--no-warnings',
      '--skip-download', '--dump-single-json', url
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let stderr = '';
    let finished = false;
    const complete = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      resolve(result);
    };
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      if (manualSourceRecheck) {
        const message = 'Manual source recheck timed out; automatic metadata acquisition remains paused.';
        setDurationLookup(id, 'unavailable', message, 'never');
        complete({ duration: '', blocked: false, terminal: true, sourceUnavailable: true, message });
      } else {
        queueExtensionMetadataCapture(id, 'Metadata lookup timed out.');
        complete({ duration: '', blocked: false, extensionQueued: true });
      }
    }, 30_000);
    timeout.unref();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 2_000_000) child.kill('SIGKILL');
    });
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-2000); });
    child.once('error', error => {
      if (manualSourceRecheck) {
        const message = `Manual source recheck could not run: ${error.code === 'ENOENT' ? 'yt-dlp is unavailable.' : error.message}`;
        setDurationLookup(id, 'unavailable', `${message} Automatic metadata acquisition remains paused.`, 'never');
        complete({ duration: '', blocked: false, fatal: error.code === 'ENOENT', terminal: true, sourceUnavailable: true, message });
      } else {
        queueExtensionMetadataCapture(id, error.code === 'ENOENT' ? 'yt-dlp is unavailable.' : error.message);
        complete({ duration: '', blocked: false, fatal: error.code === 'ENOENT', extensionQueued: true });
      }
    });
    child.once('close', code => {
      if (finished) return;
      let info;
      try { if (code === 0 && output.length <= 2_000_000) info = JSON.parse(output.trim()); } catch {}
      const infoSourceFailure = classifyYouTubeInfoUnavailable(info);
      const sourceAvailable = Boolean(info && !infoSourceFailure);
      if (sourceAvailable) {
        saveVideoMetadataFromInfo(id, info);
        recordYouTubeSourceAvailable(id, { confirmedRecheck: manualSourceRecheck });
      }
      const duration = sourceAvailable ? saveVideoDuration(id, info) : '';
      const ageRestricted = !duration && ageConfirmationPattern.test(stderr);
      const rateLimited = /HTTP Error 429|too many requests|rate.?limit/i.test(stderr);
      if (rateLimited) reportYouTubeRateLimit('YouTube returned HTTP 429 Too Many Requests during a video-length lookup.');
      const blocked = rateLimited || /sign in to confirm|confirm you(?:'|’)re not a bot|temporarily blocked/i.test(stderr);
      if (duration === 'UPCOMING') {
        const releaseTimestamp = Number(info?.release_timestamp || info?.release_time || info?.timestamp);
        const retryAt = Number.isFinite(releaseTimestamp) && releaseTimestamp > Date.now() / 1000
          ? new Date(releaseTimestamp * 1000 + 15 * 60_000).toISOString()
          : new Date(Date.now() + 6 * 60 * 60_000).toISOString();
        setDurationLookup(id, 'upcoming', 'Upcoming live event or premiere. Video length will be checked again after it begins.', retryAt);
      } else if (duration) setDurationLookup(id, 'ready');
      else if (rateLimited) setDurationLookup(id, 'pending', 'YouTube is rate limiting requests. The length lookup will retry after the Local-mode pause.', new Date(youtubeRateLimitUntil).toISOString());
      else {
        const sourceUnavailable = infoSourceFailure || classifyYouTubeSourceUnavailable(stderr);
        const classified = classifyDurationFailure(stderr, Date.now(), id);
        if (sourceUnavailable) recordYouTubeSourceUnavailable(id, sourceUnavailable);
        else if (classified) saveClassifiedDurationFailure(id, classified);
        else if (manualSourceRecheck && !sourceAvailable) {
          setDurationLookup(id, 'unavailable', 'Manual source recheck could not confirm that this video is publicly available. Automatic metadata acquisition remains paused.', 'never');
        }
        else queueExtensionMetadataCapture(id, ageRestricted ? stderr : stderr.trim() || 'No duration metadata was returned.');
      }
      const sourceUnavailable = infoSourceFailure || !duration && classifyYouTubeSourceUnavailable(stderr);
      const manualRecheckFailed = manualSourceRecheck && !sourceAvailable && !sourceUnavailable;
      complete({ duration, blocked, ageRestricted,
        terminal: Boolean(sourceUnavailable) || manualRecheckFailed || !duration && classifyDurationFailure(stderr, Date.now(), id)?.status === 'unavailable',
        sourceUnavailable: Boolean(sourceUnavailable) || manualRecheckFailed,
        sourceAvailable,
        message: sourceUnavailable?.message || (manualRecheckFailed ? 'The source could not be confirmed; automatic metadata acquisition remains paused.' : ''),
        extensionQueued: !manualSourceRecheck && !duration && !rateLimited && !sourceUnavailable && !classifyDurationFailure(stderr, Date.now(), id) });
    });
  });
}

function probeLocalDuration(id) {
  return new Promise(resolve => {
    const filePath = getStoredMediaPath(id);
    if (!filePath) { resolve(''); return; }
    const probe = spawnTracked(process.env.FFPROBE_PATH || 'ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    const timeout = setTimeout(() => { probe.kill('SIGKILL'); resolve(''); }, 10_000);
    timeout.unref();
    probe.stdout.setEncoding('utf8');
    probe.stdout.on('data', chunk => { output = `${output}${chunk}`.slice(-100); });
    probe.once('error', () => { clearTimeout(timeout); resolve(''); });
    probe.once('close', code => {
      clearTimeout(timeout);
      resolve(code === 0 ? formatDurationSeconds(output.trim()) : '');
    });
  });
}

function saveDurationLabel(id, duration) {
  if (duration) database.prepare("UPDATE videos SET duration = ? WHERE video_id = ? AND trim(duration) = ''").run(duration, id);
}

const backgroundDurationLookupIntervalMs = 5 * 60_000;
const backgroundDurationPendingRetryMs = 30 * 60_000;
const backgroundDurationUnavailableRetryMs = 7 * 24 * 60 * 60_000;
let lastBackgroundDurationLookupAt = 0;
let backgroundDurationLookupRunning = false;
let backgroundDurationLookupCooldownUntil = 0;

function scheduleBackgroundDurationLookup(currentVideoId = '') {
  const now = Date.now();
  if (serverShuttingDown || backgroundDurationLookupRunning || downloadedMetadataWorkerRunning || networkMode !== 'online' || offlinePreparationRequested || offlinePreparation.status === 'running' || jobs.size || commentJobs.size) return;
  if (now - lastBackgroundDurationLookupAt < backgroundDurationLookupIntervalMs || now < backgroundDurationLookupCooldownUntil) return;
  const youtubeCooldown = Date.parse(database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(youtubeCooldownKey)?.value || '');
  if (Number.isFinite(youtubeCooldown) && youtubeCooldown > now) return;
  lastBackgroundDurationLookupAt = now;
  backgroundDurationLookupRunning = true;
  (async () => {
    const pendingBefore = new Date(now - backgroundDurationPendingRetryMs).toISOString();
    const unavailableBefore = new Date(now - backgroundDurationUnavailableRetryMs).toISOString();
    const nowIso = new Date(now).toISOString();
    const candidate = database.prepare(`
      SELECT v.video_id AS id, v.url, COALESCE(p.duration, 0) AS progressDuration,
        CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS hasLocalMedia,
        COALESCE(l.status, '') AS lookupStatus
      FROM videos v
      LEFT JOIN video_duration_lookups l ON l.video_id = v.video_id
      LEFT JOIN video_source_availability a ON a.video_id = v.video_id
      LEFT JOIN video_progress p ON p.video_id = v.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id
      WHERE (trim(v.duration) = '' OR l.status = 'upcoming') AND v.video_id <> ?
        AND (a.status IS NULL OR (a.status NOT IN ('private', 'removed')
          AND (a.status <> 'unavailable' OR a.next_check_at = '' OR a.next_check_at <= ?)))
        AND (l.video_id IS NULL OR l.status = 'ready'
          OR (l.status = 'pending' AND l.updated_at <= ?)
          OR (l.status = 'unavailable' AND l.next_attempt_at <> 'never' AND l.next_attempt_at <> '' AND l.next_attempt_at <= ?
            AND (a.status = 'unavailable' OR l.updated_at <= ?))
          OR (l.status = 'upcoming' AND l.next_attempt_at <> '' AND l.next_attempt_at <= ?))
      ORDER BY CASE WHEN l.status = 'upcoming' AND l.next_attempt_at <= ? THEN 0 ELSE 1 END,
        CASE WHEN COALESCE(p.duration, 0) > 0 OR d.status = 'ready' THEN 0 ELSE 1 END,
        CASE WHEN l.video_id IS NULL THEN 0 WHEN l.status = 'pending' THEN 1 ELSE 2 END,
        MAX(v.last_seen,
          COALESCE((SELECT MAX(ci.added_at) FROM channel_items ci WHERE ci.video_id = v.video_id), ''),
          COALESCE((SELECT MAX(vp.last_seen) FROM video_provisions vp WHERE vp.video_id = v.video_id), '')) DESC
      LIMIT 1
    `).get(currentVideoId, nowIso, pendingBefore, nowIso, unavailableBefore, nowIso, nowIso);
    if (!candidate) return;

    let duration = formatDurationSeconds(candidate.progressDuration);
    if (!duration && candidate.hasLocalMedia) duration = await probeLocalDuration(candidate.id);
    if (duration) {
      saveDurationLabel(candidate.id, duration);
      setDurationLookup(candidate.id, 'ready', 'Duration recovered from local playback or media.');
      return;
    }

    const result = await lookupVideoDuration(candidate.id, candidate.url);
    if (result.blocked) backgroundDurationLookupCooldownUntil = Date.now() + youtubeCooldownDuration;
    else if (result.fatal) backgroundDurationLookupCooldownUntil = Date.now() + 6 * 60 * 60_000;
    if (result.duration) console.log(`Prepared video length for ${candidate.id} from yt-dlp metadata.`);
  })().catch(error => {
    backgroundDurationLookupCooldownUntil = Date.now() + 30 * 60_000;
    console.error('Background duration lookup:', error);
  }).finally(() => { backgroundDurationLookupRunning = false; });
}

function beginChannelLookup(id) {
  if (!isYouTubeMediaSource(id)) return;
  if (serverShuttingDown || isYouTubeSourceUnavailable(id) || channelLookups.get(id)?.status === 'loading' || commentJobs.has(id)) return;
  const video = database.prepare('SELECT url, channel FROM videos WHERE video_id = ?').get(id);
  if (!video || video.channel.trim()) return;
  const lookup = { status: 'loading' };
  channelLookups.set(id, lookup);
  const child = spawnTracked(process.env.YT_DLP_PATH || 'yt-dlp', [
    '--ignore-config', '--no-cookies', '--no-color', '--no-warnings', '--skip-download', '--dump-single-json', video.url
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  lookup.child = child;
  let output = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    output += chunk;
    if (output.length > 2_000_000) child.kill();
  });
  child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-1000); });
  const timeout = setTimeout(() => {
    if (channelLookups.get(id) !== lookup) return;
    lookup.status = 'unavailable';
    child.kill();
  }, 30_000);
  timeout.unref();
  child.on('error', () => {
    clearTimeout(timeout);
    lookup.status = 'unavailable';
  });
  child.on('close', code => {
    clearTimeout(timeout);
    if (lookup.status !== 'loading') return;
    if (isYouTubeSourceUnavailable(id)) {
      lookup.status = 'unavailable';
      return;
    }
    if (/HTTP Error 429|too many requests|rate.?limit/i.test(stderr)) {
      reportYouTubeRateLimit('YouTube returned HTTP 429 Too Many Requests during a channel lookup.');
      lookup.status = 'unavailable';
      return;
    }
    const sourceFailure = classifyYouTubeSourceUnavailable(stderr);
    if (sourceFailure) {
      recordYouTubeSourceUnavailable(id, sourceFailure);
      lookup.status = 'unavailable';
      return;
    }
    try {
      if (output.length > 2_000_000) throw new Error('Metadata exceeded the size limit.');
      const info = JSON.parse(output.trim());
      const sourceFailure = classifyYouTubeInfoUnavailable(info);
      if (sourceFailure) {
        recordYouTubeSourceUnavailable(id, sourceFailure);
        lookup.status = 'unavailable';
        return;
      }
      recordYouTubeSourceAvailable(id);
      lookup.status = saveVideoChannel(id, info) ? 'ready' : 'unavailable';
    } catch {
      lookup.status = 'unavailable';
    }
  });
}

function beginComments(id, { preserveExisting = false, refreshThreadStructure = false, backfill = false } = {}) {
  if (serverShuttingDown || commentJobs.has(id)) return;
  if (!isYouTubeMediaSource(id)) {
    if (backfill) updateCommentBackfill(id, 'skipped', 'Comment retrieval only applies to YouTube videos.');
    return;
  }
  if (isYouTubeSourceUnavailable(id)) {
    const state = youtubeSourceAvailability(id);
    const cached = commentsForMetadata(id);
    if (cached?.status !== 'ready') saveComments(id, 'unavailable', cached?.comments || [], state?.reason || 'YouTube reports this video as unavailable.');
    updateCommentBackfill(id, 'skipped', state?.reason || 'YouTube reports this video as unavailable.');
    return;
  }
  const video = database.prepare('SELECT url FROM videos WHERE video_id = ?').get(id);
  if (!video) {
    if (backfill) updateCommentBackfill(id, 'skipped', 'The video stub no longer exists.');
    return;
  }
  const previousComments = preserveExisting ? getComments(id)?.comments || [] : [];
  const finishBackfill = (status, message, delayMs = 0) => {
    if (!backfill) return;
    const nextAttemptAt = delayMs > 0 ? new Date(Date.now() + delayMs).toISOString() : '';
    updateCommentBackfill(isYouTubeSourceUnavailable(id) && status === 'retry' ? 'skipped' : status, message, nextAttemptAt);
  };
  const preserveOnError = message => {
    const preservedComments = getComments(id)?.comments || previousComments;
    if (preservedComments.length) {
      saveComments(id, 'ready', preservedComments, `${commentThreadStructureVersion}: refresh pending; ${message}`);
      return;
    }
    saveComments(id, 'error', [], message);
  };
  if (!backfill) {
    saveComments(id, 'loading', previousComments, refreshThreadStructure ? 'Refreshing reply threads; keeping the saved comments visible.' : 'Loading comments…');
  }
  const args = [
    '--ignore-config', '--no-cookies', '--no-color', '--no-warnings', '--no-progress',
    '--skip-download', '--write-comments', '--dump-single-json',
    '--extractor-args', `youtube:comment_sort=top;max_comments=${commentSnapshotLimit},${commentSnapshotLimit},${commentSnapshotLimit},${commentSnapshotLimit},all`, video.url
  ];
  const child = spawnTracked(process.env.YT_DLP_PATH || 'yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  commentJobs.set(id, child);
  let output = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    output += chunk;
    if (output.length > 24_000_000) child.kill();
  });
  child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-3000); });
  const timeout = setTimeout(() => {
    if (!commentJobs.has(id)) return;
    if (isYouTubeSourceUnavailable(id)) {
      finishBackfill('skipped', youtubeSourceAvailability(id)?.reason || 'YouTube reports this video as unavailable.');
      commentJobs.delete(id);
      child.kill();
      return;
    }
    const message = 'Comment lookup timed out before the larger sample finished.';
    preserveOnError(backfill ? message : `${message} Trying the rendered YouTube page through the extension.`);
    if (backfill) finishBackfill('retry', message, 30 * 60_000);
    else queueExtensionMetadataCapture(id, message);
    commentJobs.delete(id);
    child.kill();
  }, 5 * 60_000);
  timeout.unref();
  child.on('error', error => {
    clearTimeout(timeout);
    if (isYouTubeSourceUnavailable(id)) {
      finishBackfill('skipped', youtubeSourceAvailability(id)?.reason || 'YouTube reports this video as unavailable.');
      commentJobs.delete(id);
      return;
    }
    const message = error.code === 'ENOENT' ? 'yt-dlp is unavailable; comments could not be loaded.' : 'Could not start comment lookup.';
    preserveOnError(message);
    if (backfill) finishBackfill('retry', message, 60 * 60_000);
    else queueExtensionMetadataCapture(id, message);
    commentJobs.delete(id);
  });
  child.on('close', code => {
    clearTimeout(timeout);
    if (!commentJobs.has(id)) return;
    if (isYouTubeSourceUnavailable(id)) {
      finishBackfill('skipped', youtubeSourceAvailability(id)?.reason || 'YouTube reports this video as unavailable.');
      commentJobs.delete(id);
      return;
    }
    try {
      if (output.length > 24_000_000) throw new Error('Comment data exceeded the size limit.');
      const info = JSON.parse(output.trim());
      const sourceUnavailable = classifyYouTubeInfoUnavailable(info);
      if (sourceUnavailable) {
        recordYouTubeSourceUnavailable(id, sourceUnavailable);
        finishBackfill('skipped', sourceUnavailable.message);
        commentJobs.delete(id);
        return;
      }
      const fetchedComments = cleanComments(info.comments);
      recordYouTubeSourceAvailable(id);
      const latestComments = getComments(id)?.comments || [];
      const comments = cleanComments([...fetchedComments, ...latestComments, ...previousComments]);
      saveVideoChannel(id, info);
      if (fetchedComments.length || (!previousComments.length && !latestComments.length)) {
        const message = `${commentSnapshotVersion}; ${fetchedComments.length} fetched, ${comments.length} saved.`;
        saveComments(id, 'ready', comments, message);
        finishBackfill('complete', message);
      } else {
        preserveOnError('No updated comments were returned; kept the previous saved snapshot.');
        finishBackfill('retry', 'No updated comments were returned; the previous snapshot was kept.', 60 * 60_000);
      }
    } catch {
      const sourceUnavailable = classifyYouTubeSourceUnavailable(stderr);
      if (sourceUnavailable) {
        recordYouTubeSourceUnavailable(id, sourceUnavailable);
        finishBackfill('skipped', sourceUnavailable.message);
        commentJobs.delete(id);
        return;
      }
      if (isYouTubeSourceUnavailable(id)) {
        finishBackfill('skipped', youtubeSourceAvailability(id)?.reason || 'YouTube reports this video as unavailable.');
        commentJobs.delete(id);
        return;
      }
      const blocked = /comments? (?:are )?disabled|comments? (?:are )?turned off/i.test(stderr);
      const ageRestricted = ageConfirmationPattern.test(stderr);
      const rateLimited = /HTTP Error 429|too many requests|rate.?limit/i.test(stderr);
      if (rateLimited) reportYouTubeRateLimit('YouTube returned HTTP 429 Too Many Requests during a comments lookup.');
      const message = rateLimited
        ? 'YouTube is rate limiting requests. Comments will retry after the Local-mode pause.'
        : blocked
        ? 'Comments are disabled for this video.'
        : ageRestricted
          ? 'YouTube requires age confirmation. Waiting for the extension to capture metadata from the signed-in browser page.'
          : code === 0 ? 'yt-dlp returned unusable comment metadata.' : 'Comments could not be loaded. Trying the rendered YouTube page through the extension.';
      const isReady = blocked;
      if (isReady) {
        if (previousComments.length) preserveOnError(message);
        else saveComments(id, 'ready', [], `${commentSnapshotVersion}; comments are disabled.`);
        finishBackfill('complete', message);
      } else {
        if (previousComments.length) preserveOnError(message);
        else saveComments(id, 'error', [], message);
        if (backfill) {
          const delay = rateLimited ? Math.max(30 * 60_000, youtubeRateLimitUntil - Date.now() + 60_000) : ageRestricted ? 6 * 60 * 60_000 : 60 * 60_000;
          finishBackfill('retry', message, delay);
        } else if (!rateLimited) queueExtensionMetadataCapture(id, ageRestricted ? stderr : message);
      }
    }
    commentJobs.delete(id);
  });
}

function seedCommentBackfillQueue() {
  const restartRetryAt = new Date(Date.now() + commentBackfillPaceMs).toISOString();
  database.prepare(`UPDATE comment_backfill_queue SET status = 'retry', next_attempt_at = ?,
    message = 'Comment expansion resumed after the server restarted.', updated_at = ? WHERE status = 'running'`)
    .run(restartRetryAt, new Date().toISOString());
  database.prepare(`UPDATE comment_backfill_queue SET status = 'skipped', next_attempt_at = '',
    message = 'Comment expansion only applies to YouTube videos.', updated_at = ?
    WHERE status IN ('queued', 'retry', 'running') AND video_id IN (
      SELECT video_id FROM torrent_media_sources UNION SELECT video_id FROM external_media_sources
    )`).run(new Date().toISOString());
  const insert = database.prepare(`INSERT OR IGNORE INTO comment_backfill_queue
    (video_id, status, attempts, next_attempt_at, message, created_at, updated_at)
    VALUES (?, 'queued', 0, '', ?, ?, ?)`);
  const now = new Date().toISOString();
  const rows = database.prepare(`SELECT video_id AS id, comments_json AS commentsJson, message
    FROM video_comments c WHERE status = 'ready' AND instr(message, ?) = 0
      AND NOT EXISTS (SELECT 1 FROM torrent_media_sources t WHERE t.video_id = c.video_id)
      AND NOT EXISTS (SELECT 1 FROM external_media_sources x WHERE x.video_id = c.video_id)`).all(commentSnapshotVersion);
  let added = 0;
  for (const row of rows) {
    let comments = [];
    try { comments = JSON.parse(row.commentsJson); } catch {}
    if (!Array.isArray(comments) || !comments.length) continue;
    const result = insert.run(row.id, 'Existing comment sample queued for expansion to 1,000.', now, now);
    added += Number(result.changes) || 0;
  }
  if (added) console.info(`[comments] Queued ${added} existing snapshots for gradual expansion to ${commentSnapshotLimit}.`);
}
seedCommentBackfillQueue();

function runCommentBackfillQueue() {
  if (serverShuttingDown || commentBackfillWorkerRunning || networkMode !== 'online' || offlinePreparationRequested || offlinePreparation.status === 'running' ||
      connectivityStatus.available !== true || youtubeRateLimitIsActive()) return;
  const availableSlots = commentBackfillConcurrency() - commentJobs.size;
  if (availableSlots <= 0) return;
  const nowMs = Date.now();
  const nextStartAt = Date.parse(database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'comment_backfill_next_start_at'").get()?.value || '');
  if (Number.isFinite(nextStartAt) && nextStartAt > nowMs) return;
  const now = new Date(nowMs).toISOString();
  database.prepare(`UPDATE comment_backfill_queue SET status = 'skipped', next_attempt_at = '',
    message = 'Comment expansion only applies to YouTube videos.', updated_at = ?
    WHERE status IN ('queued', 'retry') AND video_id IN (
      SELECT video_id FROM torrent_media_sources UNION SELECT video_id FROM external_media_sources
    )`).run(now);
  const items = database.prepare(`SELECT q.video_id AS id, q.attempts, c.message AS commentsMessage
    FROM comment_backfill_queue q LEFT JOIN video_comments c ON c.video_id = q.video_id
    WHERE q.status IN ('queued', 'retry') AND (q.next_attempt_at = '' OR q.next_attempt_at <= ?)
      AND NOT EXISTS (SELECT 1 FROM torrent_media_sources t WHERE t.video_id = q.video_id)
      AND NOT EXISTS (SELECT 1 FROM external_media_sources x WHERE x.video_id = q.video_id)
    ORDER BY CASE q.status WHEN 'retry' THEN 0 ELSE 1 END, q.created_at LIMIT 100`).all(now);
  if (!items.length) return;
  commentBackfillWorkerRunning = true;
  let started = 0;
  try {
    for (const item of items) {
      if (serverShuttingDown) break;
      if (started >= availableSlots) break;
      if (commentJobs.has(item.id)) continue;
      if (isYouTubeSourceUnavailable(item.id)) {
        updateCommentBackfill(item.id, 'skipped', youtubeSourceAvailability(item.id)?.reason || 'YouTube reports this video as unavailable.');
        continue;
      }
      if (String(item.commentsMessage || '').includes(commentSnapshotVersion)) {
        updateCommentBackfill(item.id, 'complete', 'This snapshot already has the 1,000-comment capture version.');
        continue;
      }
      if (!database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(item.id)) {
        updateCommentBackfill(item.id, 'skipped', 'The video stub no longer exists.');
        continue;
      }
      const attempts = (Number(item.attempts) || 0) + 1;
      database.prepare(`UPDATE comment_backfill_queue SET status = 'running', attempts = ?, next_attempt_at = '',
        message = ?, updated_at = ? WHERE video_id = ?`).run(attempts, `Fetching a larger comment sample (attempt ${attempts}).`, now, item.id);
      try {
        beginComments(item.id, { preserveExisting: true, refreshThreadStructure: true, backfill: true });
        if (commentJobs.has(item.id)) started += 1;
      } catch (error) {
        const delay = Math.min(24 * 60 * 60_000, 15 * 60_000 * (2 ** Math.min(attempts - 1, 6)));
        updateCommentBackfill(item.id, 'retry', error.message || 'Comment expansion could not start.', new Date(Date.now() + delay).toISOString());
      }
    }
    if (started) {
      const nextAllowedAt = new Date(nowMs + commentBackfillPaceMs).toISOString();
      persistAppSetting('comment_backfill_next_start_at', nextAllowedAt);
    }
  } finally {
    commentBackfillWorkerRunning = false;
  }
}

function updateDownloadedMetadata(id, status, phase, message, { attempts, nextAttemptAt } = {}) {
  const sourceState = youtubeSourceAvailability(id);
  if (sourceState?.status === 'removed' && ['pending', 'retry', 'running', 'waiting-extension'].includes(status)) {
    status = 'source-unavailable';
    phase = 'source check';
    message = sourceState.reason || 'YouTube reports this video as unavailable; automatic metadata and comment acquisition is paused.';
    nextAttemptAt = '';
  } else if (isYouTubeSourceUnavailable(id) && !hasYouTubeBrowserAccess(id) && ['pending', 'retry', 'running'].includes(status)) {
    status = sourceState?.status === 'unavailable' && sourceState.nextCheckAt
      ? 'retry'
      : 'source-paused';
    phase = 'source check';
    message = sourceState?.reason || 'Public metadata checks are paused; saved media and metadata remain available.';
    nextAttemptAt = status === 'retry' ? sourceState.nextCheckAt : '';
  }
  const previous = database.prepare('SELECT attempts FROM download_metadata WHERE video_id = ?').get(id);
  const count = Number.isInteger(attempts) ? attempts : Number(previous?.attempts) || 0;
  const retryAt = nextAttemptAt === undefined ? '' : nextAttemptAt;
  database.prepare(`INSERT INTO download_metadata (video_id, status, phase, attempts, next_attempt_at, message, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET
      status = excluded.status, phase = excluded.phase, attempts = excluded.attempts,
      next_attempt_at = excluded.next_attempt_at, message = excluded.message, updated_at = excluded.updated_at`)
    .run(id, status, phase, count, retryAt, String(message || '').slice(0, 1000), new Date().toISOString());
}

function queueYouTubeSourceRecheck(id) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(id || '')) || externalMediaSource(id)) return { queued: false, error: 'A YouTube video ID is required.' };
  if (!database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id)) return { queued: false, error: 'This video is no longer in the local library.' };
  const source = youtubeSourceAvailability(id);
  const method = source?.status === 'private' ? 'signed-in-browser' : 'public-server';
  const current = database.prepare("SELECT status FROM video_source_rechecks WHERE video_id = ?").get(id);
  if (current && ['queued', 'running', 'waiting-extension'].includes(current.status)) return { queued: true, existing: true, message: 'A source recheck is already in progress.' };
  const now = new Date().toISOString();
  database.prepare(`INSERT INTO video_source_rechecks (video_id, method, status, attempts, requested_at, updated_at, message)
    VALUES (?, ?, 'queued', 0, ?, ?, 'Manual source recheck queued.')
    ON CONFLICT(video_id) DO UPDATE SET method = excluded.method, status = 'queued', attempts = 0,
      requested_at = excluded.requested_at, updated_at = excluded.updated_at, message = excluded.message`)
    .run(id, method, now, now);
  recordYouTubeAvailabilityEvent(id, 'manual-recheck-queued', 'The user requested a source recheck.', method, 'user-requested');
  const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(id);
  if (downloaded) updateDownloadedMetadata(id, 'source-rechecking', 'source check', 'Manual source recheck queued; it will run in the background.');
  else setDurationLookup(id, 'source-recheck-queued', 'Manual source recheck queued; it will run in the background.');
  return { queued: true, existing: false, method, message: 'Source recheck queued. You can continue using YourTube.' };
}

let youtubeSourceRecheckWorkerRunning = false;
async function runYouTubeSourceRechecks() {
  if (serverShuttingDown || youtubeSourceRecheckWorkerRunning || networkMode !== 'online' || offlinePreparationRequested || connectivityStatus.available === false) return;
  const job = database.prepare("SELECT video_id AS id, method FROM video_source_rechecks WHERE status = 'queued' ORDER BY requested_at ASC LIMIT 1").get();
  if (!job) return;
  youtubeSourceRecheckWorkerRunning = true;
  const now = new Date().toISOString();
  database.prepare("UPDATE video_source_rechecks SET status = 'running', attempts = attempts + 1, updated_at = ?, message = 'Checking source access in the background.' WHERE video_id = ? AND status = 'queued'")
    .run(now, job.id);
  try {
    const video = database.prepare('SELECT url FROM videos WHERE video_id = ?').get(job.id);
    if (!video) throw new Error('The video stub no longer exists.');
    if (job.method === 'signed-in-browser') {
      database.prepare(`UPDATE video_source_availability SET browser_status = 'unknown', browser_reason = '',
        browser_checked_at = '', browser_attempts = 0 WHERE video_id = ? AND status <> 'removed'`).run(job.id);
      refreshYouTubeAvailability(job.id);
      const queued = queueExtensionMetadataCapture(job.id, 'User requested another signed-in browser check.',
        { force: true, accessProbe: true, manual: true });
      if (!queued) throw new Error('The signed-in browser capture could not be queued.');
      database.prepare("UPDATE video_source_rechecks SET status = 'waiting-extension', updated_at = ?, message = 'Waiting for signed-in browser capture.' WHERE video_id = ?")
        .run(new Date().toISOString(), job.id);
      recordYouTubeAvailabilityEvent(job.id, 'manual-recheck-dispatched', 'A signed-in browser capture was queued.', 'signed-in-browser', 'user-requested');
      return;
    }

    const result = await lookupVideoDuration(job.id, video.url, { manualSourceRecheck: true });
    const source = youtubeSourceAvailability(job.id);
    if (result.sourceAvailable) {
      const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(job.id);
      if (downloaded) updateDownloadedMetadata(job.id, 'pending', 'queued', 'Public access was confirmed; local metadata refresh queued.', { attempts: 0, nextAttemptAt: '' });
      database.prepare("UPDATE video_source_rechecks SET status = 'complete', updated_at = ?, message = 'Public server access confirmed.' WHERE video_id = ?")
        .run(new Date().toISOString(), job.id);
      recordYouTubeAvailabilityEvent(job.id, 'manual-recheck-complete', 'The public server check confirmed access.', 'public-server', 'user-requested');
      return;
    }
    if (source && ['private', 'unavailable'].includes(source.status) && isYouTubeBrowserCaptureAllowed(job.id, { manual: true })) {
      database.prepare(`UPDATE video_source_availability SET browser_status = 'unknown', browser_reason = '',
        browser_checked_at = '', browser_attempts = 0 WHERE video_id = ?`).run(job.id);
      refreshYouTubeAvailability(job.id);
      queueExtensionMetadataCapture(job.id, result.message || 'Public server access remains unavailable.',
        { force: true, accessProbe: true, manual: true });
      database.prepare("UPDATE video_source_rechecks SET status = 'waiting-extension', updated_at = ?, message = 'Public access remains blocked; waiting for signed-in browser capture.' WHERE video_id = ?")
        .run(new Date().toISOString(), job.id);
      recordYouTubeAvailabilityEvent(job.id, 'manual-recheck-dispatched', 'Public access remains blocked; a signed-in browser capture was queued.', 'signed-in-browser', 'user-requested');
      return;
    }
    const message = result.message || 'The public source recheck could not confirm availability.';
    database.prepare("UPDATE video_source_rechecks SET status = 'failed', updated_at = ?, message = ? WHERE video_id = ?")
      .run(new Date().toISOString(), message, job.id);
    recordYouTubeAvailabilityEvent(job.id, 'manual-recheck-failed', message, job.method, 'user-requested');
    const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(job.id);
    if (downloaded) updateDownloadedMetadata(job.id, 'source-paused', 'source check', message);
    else setDurationLookup(job.id, 'unavailable', message, 'never');
  } catch (error) {
    const message = String(error?.message || 'The source recheck failed.').slice(0, 500);
    database.prepare("UPDATE video_source_rechecks SET status = 'failed', updated_at = ?, message = ? WHERE video_id = ?")
      .run(new Date().toISOString(), message, job.id);
    recordYouTubeAvailabilityEvent(job.id, 'manual-recheck-failed', message, job.method, 'user-requested');
    const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(job.id);
    if (downloaded) updateDownloadedMetadata(job.id, 'source-paused', 'source check', message);
    else setDurationLookup(job.id, 'unavailable', message, 'never');
  } finally {
    youtubeSourceRecheckWorkerRunning = false;
  }
}

function queueDownloadedMetadata(id) {
  if (isYouTubeSourceUnavailable(id) && !hasYouTubeBrowserAccess(id)) return;
  const now = new Date().toISOString();
  database.prepare(`INSERT OR IGNORE INTO download_metadata (video_id, status, phase, attempts, next_attempt_at, message, updated_at)
    VALUES (?, 'pending', 'queued', 0, '', 'Preparing local metadata for this media.', ?)`)
    .run(id, now);
}

function markDownloadedMetadataDirty(id) {
  if (isYouTubeSourceUnavailable(id)) return;
  const current = database.prepare('SELECT status FROM download_metadata WHERE video_id = ?').get(id);
  if (current?.status === 'ready') updateDownloadedMetadata(id, 'pending', 'queued', 'Video comments changed; refreshing locally stored assets.', { attempts: 0, nextAttemptAt: '' });
}

function commentsForMetadata(id) {
  const row = database.prepare('SELECT status, comments_json AS commentsJson, message FROM video_comments WHERE video_id = ?').get(id);
  if (!row) return null;
  let comments = [];
  try { comments = JSON.parse(row.commentsJson); } catch {}
  return { ...row, comments: Array.isArray(comments) ? comments : [] };
}

function metadataThumbnailCandidates(video) {
  const id = String(video?.id || video?.video_id || '');
  const isYouTube = isYouTubeMediaSource(id);
  let storedMetadata = {};
  try { storedMetadata = JSON.parse(database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value || '{}'); } catch {}
  const variants = Array.isArray(storedMetadata.thumbnails) ? storedMetadata.thumbnails.map(item => item?.url) : [];
  const defaults = isYouTube && /^[A-Za-z0-9_-]{11}$/.test(id)
    ? [`https://i.ytimg.com/vi/${id}/hqdefault.jpg`, `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
      `https://i.ytimg.com/vi/${id}/sddefault.jpg`, `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`,
      `https://i.ytimg.com/vi/${id}/default.jpg`]
    : [];
  return [...new Set([video?.thumbnail, storedMetadata.thumbnail, ...variants, ...defaults].filter(value => typeof value === 'string' && value.startsWith('https://')))];
}

const viewedThumbnailRetryAt = new Map();
async function cacheNextViewedStubThumbnail() {
  if (networkMode !== 'online' || offlinePreparationRequested || connectivityStatus.available === false) return false;
  const now = Date.now();
  const rows = database.prepare(`SELECT v.video_id AS id, v.thumbnail, w.view_count AS viewCount
    FROM videos v JOIN video_views w ON w.video_id = v.video_id
    WHERE w.view_count > 0
      AND NOT EXISTS (SELECT 1 FROM video_thumbnail_assets ta WHERE ta.video_id = v.video_id)
      AND NOT EXISTS (SELECT 1 FROM cached_images ci WHERE ci.source_url = v.thumbnail)
    ORDER BY w.view_count DESC, w.updated_at DESC, v.video_id LIMIT 250`).all();
  for (const video of rows) {
    if (isYouTubeSourceUnavailable(video.id)) continue;
    if ((viewedThumbnailRetryAt.get(video.id) || 0) > now) continue;
    const candidates = metadataThumbnailCandidates(video);
    const cached = candidates.find(source => existingCachedImage(source));
    if (cached) {
      rememberVideoThumbnail(video.id, cached);
      if (video.thumbnail !== cached) database.prepare('UPDATE videos SET thumbnail = ? WHERE video_id = ?').run(cached, video.id);
      viewedThumbnailRetryAt.delete(video.id);
      continue;
    }
    for (const source of candidates) {
      if (remoteImageIsPermanentlyUnavailable(source)) continue;
      if (!await cacheRemoteImage(source)) continue;
      rememberVideoThumbnail(video.id, source);
      if (video.thumbnail !== source) database.prepare('UPDATE videos SET thumbnail = ? WHERE video_id = ?').run(source, video.id);
      viewedThumbnailRetryAt.delete(video.id);
      return true;
    }
    if (candidates.length && candidates.every(remoteImageIsPermanentlyUnavailable)) {
      viewedThumbnailRetryAt.set(video.id, now + remoteImageNotFoundRetryMs);
      continue;
    }
    viewedThumbnailRetryAt.set(video.id, now + 15 * 60_000);
    return false;
  }
  return false;
}

function downloadedMetadataGaps(id) {
  const video = database.prepare(`SELECT video_id AS id, title, channel, channel_key AS channelKey, thumbnail, avatar, duration
    FROM videos WHERE video_id = ?`).get(id);
  if (!video) return ['video metadata row is missing'];
  const external = externalMediaSource(id);
  const isYouTube = isYouTubeMediaSource(id);
  const gaps = [];
  if (!external && !String(video.title || '').trim()) gaps.push('title');
  if (!external && (!String(video.channel || '').trim() || /^(youtube|channel unavailable)$/i.test(String(video.channel).trim()))) gaps.push('channel name');
  const duration = String(video.duration || '').trim();
  if (!external && (!duration || /^(LIVE|UPCOMING)$/i.test(duration))) gaps.push('video length');
  const comments = commentsForMetadata(id);
  if (isYouTube && (!comments || comments.status !== 'ready')) gaps.push('comments');
  const thumbnailCandidates = metadataThumbnailCandidates(video);
  const thumbnailUnavailable = thumbnailCandidates.length > 0 && thumbnailCandidates.every(remoteImageIsPermanentlyUnavailable);
  let thumbnailAsset = existingVideoThumbnail(id);
  if (!thumbnailAsset) {
    const source = thumbnailCandidates.find(candidate => existingCachedImage(candidate));
    if (source) thumbnailAsset = rememberVideoThumbnail(id, source);
  }
  if (!thumbnailAsset && !thumbnailUnavailable && isYouTube) gaps.push('thumbnail');
  const commentImages = comments?.comments?.map(comment => comment.authorThumbnail).filter(Boolean) || [];
  for (const source of [video.avatar, ...commentImages].filter(Boolean)) {
    if (isYouTube && !existingCachedImage(source) && !remoteImageIsPermanentlyUnavailable(source)) gaps.push(source === video.avatar ? 'channel avatar' : 'commenter avatar');
  }
  let storedMetadata = {};
  let localAssets = [];
  const metadataRow = database.prepare('SELECT metadata_json AS metadataJson, local_assets_json AS localAssetsJson FROM video_metadata WHERE video_id = ?').get(id);
  try { storedMetadata = JSON.parse(metadataRow?.metadataJson || '{}'); } catch {}
  try { localAssets = JSON.parse(metadataRow?.localAssetsJson || '[]'); } catch {}
  if (!metadataRow) gaps.push('metadata record');
  const indexedAssets = new Set(Array.isArray(localAssets) ? localAssets.map(asset => asset?.sourceUrl).filter(Boolean) : []);
  for (const source of [thumbnailAsset?.sourceUrl, video.avatar, ...commentImages].filter(Boolean)) {
    if (existingCachedImage(source) && !indexedAssets.has(source)) gaps.push('local asset index');
  }
  return [...new Set(gaps)];
}

function reconcileDownloadedMetadata(ids) {
  let pending = 0;
  for (const id of ids) {
    const video = database.prepare('SELECT thumbnail, avatar FROM videos WHERE video_id = ?').get(id);
    const comments = commentsForMetadata(id);
    let cachedThumbnail = existingVideoThumbnail(id)?.sourceUrl || '';
    if (!cachedThumbnail) {
      cachedThumbnail = metadataThumbnailCandidates({ id, thumbnail: video?.thumbnail }).find(source => existingCachedImage(source)) || '';
      if (cachedThumbnail) rememberVideoThumbnail(id, cachedThumbnail);
    }
    if (cachedThumbnail && video?.thumbnail !== cachedThumbnail) database.prepare('UPDATE videos SET thumbnail = ? WHERE video_id = ?').run(cachedThumbnail, id);
    const localAssets = [];
    for (const [type, source] of [['thumbnail', cachedThumbnail], ['channel-avatar', video?.avatar], ...((comments?.comments || []).map(comment => ['commenter-avatar', comment.authorThumbnail]))]) {
      if (!source) continue;
      const cached = existingCachedImage(source);
      if (cached) localAssets.push({ type, sourceUrl: source, cacheKey: cached.key });
    }
    saveLocalVideoMetadataSnapshot(id, localAssets);
    const gaps = downloadedMetadataGaps(id);
    if (gaps.length) {
      pending += 1;
      updateDownloadedMetadata(id, 'pending', 'queued', `Waiting for local metadata: ${gaps.join(', ')}.`, { nextAttemptAt: '' });
    } else {
      updateDownloadedMetadata(id, 'ready', 'complete', 'Video details, comments, and referenced images are stored locally.', { attempts: 0, nextAttemptAt: '' });
    }
  }
  return pending;
}

async function waitForComments(id, timeoutMs = 100_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const comments = commentsForMetadata(id);
    if (comments && comments.status !== 'loading') return comments;
    if (!commentJobs.has(id) && comments?.status !== 'loading') return comments;
    await waitForBackground(500);
  }
  return commentsForMetadata(id);
}

async function ensureDownloadedMetadata(id, reportPhase) {
  const external = externalMediaSource(id);
  const isYouTube = isYouTubeMediaSource(id);
  const externalLabel = external?.provider === 'yahoo' ? 'Yahoo' : 'X';
  const assertSourceStillAvailable = () => {
    if (isYouTube && isYouTubeSourceUnavailable(id) && !hasYouTubeBrowserAccess(id)) {
      throw new Error(youtubeSourceAvailability(id)?.reason || 'YouTube reports this video as unavailable.');
    }
  };
  const reportMetadataPhase = async (phase, message) => {
    assertSourceStillAvailable();
    await reportPhase(phase, message);
    assertSourceStillAvailable();
  };
  const mediaPath = getStoredMediaPath(id);
  if (!mediaPath) throw new Error('The downloaded media file is missing.');
  let video = database.prepare(`SELECT video_id AS id, url, title, channel, channel_key AS channelKey, channel_url AS channelUrl,
    thumbnail, avatar, duration, meta, kind, section, topic FROM videos WHERE video_id = ?`).get(id);
  if (!video) throw new Error('The video metadata row is missing.');
  if (isYouTube && isYouTubeSourceUnavailable(id) && !hasYouTubeBrowserAccess(id)) {
    throw new Error(youtubeSourceAvailability(id)?.reason || 'Public metadata checks are paused until the signed-in browser probe completes.');
  }

  if (external && externalMetadataNeedsRefresh(id)) {
    await reportMetadataPhase('source details', `Reading ${externalLabel} title, creator, and media details…`);
    const info = await readExternalMetadataJson(id);
    if (!persistExternalInfoJson(id, info)) throw new Error(`yt-dlp returned no usable ${externalLabel} metadata; it will retry later.`);
    video = database.prepare(`SELECT video_id AS id, url, title, channel, channel_key AS channelKey, channel_url AS channelUrl,
      thumbnail, avatar, duration, meta, kind, section, topic FROM videos WHERE video_id = ?`).get(id);
  }

  const channelMissing = !String(video.channel || '').trim() || /^(youtube|channel unavailable)$/i.test(String(video.channel || '').trim());
  if (isYouTube && channelMissing && networkMode === 'online' && !offlinePreparationRequested) {
    queueExtensionMetadataCapture(id, 'The channel name is missing from local metadata.', { force: true });
    throw new Error('Channel name is missing; requesting rendered details from the signed-in YouTube page.');
  }

  await reportMetadataPhase('video length', 'Checking the saved video length…');
  if (!video.duration || /^(LIVE|UPCOMING)$/i.test(String(video.duration).trim())) {
    const playbackDuration = database.prepare('SELECT duration FROM video_progress WHERE video_id = ?').get(id)?.duration;
    const localDuration = await probeLocalDuration(id) || formatDurationSeconds(playbackDuration);
    assertSourceStillAvailable();
    if (localDuration) {
      database.prepare(`UPDATE videos SET duration = ? WHERE video_id = ? AND (trim(duration) = '' OR upper(trim(duration)) IN ('LIVE', 'UPCOMING'))`).run(localDuration, id);
    } else if (external) {
      updateExternalMediaIssues(id, [externalIssue('duration-unavailable', 'Neither X page capture nor local media probing returned a duration.', 'Media integrity is still verified before saving; playback remains available without a duration label.')]);
    }
  }

  let comments = isYouTube ? commentsForMetadata(id) : unavailableCommentsForSource(id);
  if (isYouTube) {
    await reportMetadataPhase('comments', 'Storing comments and commenter details…');
    if (!comments || comments.status !== 'ready') {
      if (!commentJobs.has(id)) beginComments(id);
      comments = await waitForComments(id);
      assertSourceStillAvailable();
    }
    if ((!comments || comments.status !== 'ready') && !isYouTubeSourceUnavailable(id)) throw new Error(comments?.message || 'Comments are not stored yet.');
  }

  video = database.prepare(`SELECT video_id AS id, url, title, channel, channel_key AS channelKey, channel_url AS channelUrl,
    thumbnail, avatar, duration, meta, kind, section, topic FROM videos WHERE video_id = ?`).get(id);
  if (!video) throw new Error('The video metadata row disappeared.');
  if (!video.avatar && video.channelKey) {
    const knownAvatar = database.prepare(`SELECT ${channelAvatarSelect('v')} AS avatar FROM videos v WHERE v.video_id = ?`).get(id)?.avatar;
    if (knownAvatar) {
      database.prepare('UPDATE videos SET avatar = ? WHERE video_id = ? AND trim(avatar) = \'\'').run(knownAvatar, id);
      video.avatar = knownAvatar;
    }
  }
  let storedMetadata = {};
  try { storedMetadata = JSON.parse(database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value || '{}'); } catch {}
  const missingVideoDetails = isYouTube && (!String(video.title || '').trim() || !String(video.channel || '').trim() ||
    /^(youtube|channel unavailable)$/i.test(String(video.channel || '').trim()) || !video.thumbnail ||
    !video.duration || /^(LIVE|UPCOMING)$/i.test(String(video.duration).trim()));
  if (missingVideoDetails && !isYouTubeSourceUnavailable(id) && networkMode === 'online' && !offlinePreparationRequested) {
    await reportMetadataPhase('video details', 'Filling missing video details from yt-dlp…');
    const result = await lookupVideoDuration(id, video.url);
    if (result.sourceUnavailable) throw new Error(result.message || 'YouTube reports this video as unavailable.');
    if (result.blocked) throw new Error('YouTube temporarily limited metadata lookup; this video will retry later.');
    if (result.fatal) throw new Error('yt-dlp is unavailable; this video will retry when it is available.');
    video = database.prepare(`SELECT video_id AS id, url, title, channel, channel_key AS channelKey, channel_url AS channelUrl,
      thumbnail, avatar, duration, meta, kind, section, topic FROM videos WHERE video_id = ?`).get(id);
  }

  await reportMetadataPhase('thumbnails', external ? `Saving ${externalLabel} images…` : isYouTube ? 'Caching the video thumbnail and channel image…' : 'Checking for locally available artwork…');
  const thumbnailCandidates = metadataThumbnailCandidates(video);
  let localThumbnail = existingVideoThumbnail(id)?.sourceUrl || thumbnailCandidates.find(source => existingCachedImage(source)) || '';
  for (const source of thumbnailCandidates) {
    assertSourceStillAvailable();
    if (localThumbnail) break;
    if (remoteImageIsPermanentlyUnavailable(source)) continue;
    if (await cacheRemoteImage(source)) localThumbnail = source;
    assertSourceStillAvailable();
  }
  const allThumbnailsUnavailable = thumbnailCandidates.length > 0 && thumbnailCandidates.every(remoteImageIsPermanentlyUnavailable);
  if (!localThumbnail && isYouTube && !allThumbnailsUnavailable) throw new Error('The video thumbnail could not be stored locally; it will retry later.');
  if (localThumbnail) {
    rememberVideoThumbnail(id, localThumbnail);
    if (video.thumbnail !== localThumbnail) database.prepare('UPDATE videos SET thumbnail = ? WHERE video_id = ?').run(localThumbnail, id);
  } else {
    if (external) updateExternalMediaIssues(id, [externalIssue('thumbnail-cache-failed', `No locally cached thumbnail is available for this ${externalLabel} video.`, 'The card uses YourTube’s placeholder; revisit the source when it exposes a stable thumbnail.')]);
  }

  const imageSources = [video.avatar, ...(comments?.comments || []).map(comment => comment.authorThumbnail)].filter(Boolean);
  const localAssets = localThumbnail ? [{ type: 'thumbnail', sourceUrl: localThumbnail, cacheKey: existingCachedImage(localThumbnail)?.key }] : [];
  for (const source of [...new Set(imageSources)]) {
    assertSourceStillAvailable();
    if (remoteImageIsPermanentlyUnavailable(source)) continue;
    await reportMetadataPhase(source === video.avatar ? 'channel avatar' : 'comment avatars', external ? 'Saving captured creator avatar…' : source === video.avatar ? 'Caching the channel avatar…' : 'Caching commenter avatars…');
    if (!await cacheRemoteImage(source)) {
      if (isYouTube) throw new Error(`An image used by this video's comments or channel could not be stored locally; it will retry later.`);
      if (external) updateExternalMediaIssues(id, [externalIssue('avatar-cache-failed', `The captured ${externalLabel} creator image could not be stored locally.`, 'The video remains playable; revisit the source if the creator image should be refreshed.')]);
      continue;
    }
    assertSourceStillAvailable();
    localAssets.push({ type: source === video.avatar ? 'channel-avatar' : 'commenter-avatar', sourceUrl: source, cacheKey: existingCachedImage(source)?.key });
  }
  assertSourceStillAvailable();
  saveLocalVideoMetadataSnapshot(id, localAssets);
  const gaps = downloadedMetadataGaps(id);
  if (gaps.length) throw new Error(`Local metadata is incomplete: ${gaps.join(', ')}.`);
}

async function runDownloadedMetadataQueue() {
  if (serverShuttingDown || downloadedMetadataWorkerRunning || backgroundDurationLookupRunning || networkMode !== 'online' || offlinePreparationRequested || offlinePreparation.status === 'running' || jobs.size || commentJobs.size || [...channelLookups.values()].some(lookup => lookup.status === 'loading')) return;
  if (connectivityStatus.available === false) return;
  const cooldownUntil = Date.parse(database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(youtubeCooldownKey)?.value || '');
  const youtubeCooldownActive = areDownloadProtectionsActive() && Number.isFinite(cooldownUntil) && cooldownUntil > Date.now();
  const pendingExternal = youtubeCooldownActive && Boolean(database.prepare(`SELECT 1 FROM downloads d
    JOIN external_media_sources x ON x.video_id = d.video_id LEFT JOIN download_metadata m ON m.video_id = d.video_id
    WHERE d.status = 'ready' AND (m.video_id IS NULL OR m.status IN ('pending', 'retry'))
      AND (COALESCE(m.next_attempt_at, '') = '' OR m.next_attempt_at <= ?) LIMIT 1`).get(new Date().toISOString()));
  const pendingTorrent = youtubeCooldownActive && Boolean(database.prepare(`SELECT 1 FROM downloads d
    JOIN torrent_media_sources t ON t.video_id = d.video_id LEFT JOIN download_metadata m ON m.video_id = d.video_id
    WHERE d.status = 'ready' AND (m.video_id IS NULL OR m.status IN ('pending', 'retry', 'waiting-extension'))
      AND (COALESCE(m.next_attempt_at, '') = '' OR m.next_attempt_at <= ?) LIMIT 1`).get(new Date().toISOString()));
  if (youtubeCooldownActive && !pendingExternal && !pendingTorrent) return;
  const now = new Date().toISOString();
  const item = database.prepare(`SELECT d.video_id AS id, m.attempts
    FROM downloads d LEFT JOIN download_metadata m ON m.video_id = d.video_id
    WHERE d.status = 'ready' AND (m.video_id IS NULL OR m.status IN ('pending', 'retry')
      OR (m.status = 'waiting-extension' AND EXISTS (SELECT 1 FROM torrent_media_sources t WHERE t.video_id = d.video_id)))
      AND (COALESCE(m.next_attempt_at, '') = '' OR m.next_attempt_at <= ?)
    ORDER BY CASE WHEN EXISTS (SELECT 1 FROM external_media_sources x WHERE x.video_id = d.video_id) THEN 0 ELSE 1 END,
      d.acquired_at ASC LIMIT 1`).get(now);
  if (!item) {
    downloadedMetadataWorkerRunning = true;
    try { await cacheNextViewedStubThumbnail(); }
    catch (error) { console.warn('[stub-thumbnail-cache]', error.message || error); }
    finally { downloadedMetadataWorkerRunning = false; }
    return;
  }

  downloadedMetadataWorkerRunning = true;
  const attempts = Number(item.attempts) || 0;
  const reportPhase = async (phase, message) => updateDownloadedMetadata(item.id, 'running', phase, message, { attempts, nextAttemptAt: '' });
  updateDownloadedMetadata(item.id, 'running', 'starting', 'Checking locally stored media metadata…', { attempts, nextAttemptAt: '' });
  try {
    await ensureDownloadedMetadata(item.id, reportPhase);
    const provider = videoSourceProvider(item.id);
    const message = provider === 'x'
      ? 'X source details and available images are stored locally. X replies are not captured by this flow.'
      : provider === 'yahoo'
        ? 'Yahoo source details and available images are stored locally.'
      : provider === 'torrent'
        ? 'Torrent media details and locally available artwork are stored. Platform comments are not applicable.'
        : 'Video details, comments, and referenced images are stored locally.';
    updateDownloadedMetadata(item.id, 'ready', 'complete', message, { attempts: 0, nextAttemptAt: '' });
  } catch (error) {
    if (serverShuttingDown) {
      updateDownloadedMetadata(item.id, 'pending', 'queued', 'Metadata preparation paused during server shutdown; it will resume after restart.', { attempts, nextAttemptAt: '' });
      return;
    }
    const isYouTube = isYouTubeMediaSource(item.id);
    const sourceFailure = isYouTube ? classifyYouTubeSourceUnavailable(error.message) : null;
    if (sourceFailure) recordYouTubeSourceUnavailable(item.id, sourceFailure);
    if (isYouTube && isYouTubeSourceUnavailable(item.id)) {
      const state = youtubeSourceAvailability(item.id);
      const lookupStatus = database.prepare('SELECT status FROM video_duration_lookups WHERE video_id = ?').get(item.id)?.status;
      if (lookupStatus === 'extension' || lookupStatus === 'capturing' || lookupStatus === 'extension-retry') {
        updateDownloadedMetadata(item.id, 'waiting-extension', 'extension capture', 'Waiting for the one signed-in browser capture to finish.', { attempts, nextAttemptAt: '' });
      } else if (state?.status === 'unavailable' && state.nextCheckAt) {
        updateDownloadedMetadata(item.id, 'retry', 'source check', state.reason || error.message, { attempts, nextAttemptAt: state.nextCheckAt });
      } else {
        updateDownloadedMetadata(item.id, state?.status === 'removed' ? 'source-unavailable' : 'source-paused', 'source check',
          state?.reason || error.message || 'Public source checks are paused; saved media remains available.', { attempts, nextAttemptAt: '' });
      }
      console.info(`[download-metadata] ${item.id}: public source work paused; saved metadata and media were preserved.`);
      return;
    }
    const lookupStatus = database.prepare('SELECT status FROM video_duration_lookups WHERE video_id = ?').get(item.id)?.status;
    if (lookupStatus === 'extension' || lookupStatus === 'capturing' || lookupStatus === 'extension-retry') {
      updateDownloadedMetadata(item.id, 'waiting-extension', 'extension capture', 'Waiting for the extension to capture metadata from the signed-in browser page.', { attempts, nextAttemptAt: '' });
      console.info(`[download-metadata] ${item.id}: waiting for extension page capture.`);
      return;
    }
    const nextAttempts = attempts + 1;
    const retryDelay = Math.min(6 * 60 * 60_000, 30_000 * 2 ** Math.min(nextAttempts - 1, 10));
    const retryAt = new Date(Date.now() + retryDelay).toISOString();
    updateDownloadedMetadata(item.id, 'retry', 'queued', error.message || 'Metadata preparation failed; it will retry.', { attempts: nextAttempts, nextAttemptAt: retryAt });
    console.warn(`[download-metadata] ${item.id}: ${error.message || 'metadata preparation failed'}`);
  } finally {
    downloadedMetadataWorkerRunning = false;
    if (!serverShuttingDown) setTimeout(() => runDownloadedMetadataQueue().catch(error => console.error('Downloaded metadata preparation:', error)), 2500).unref();
  }
}

function knownLiveBroadcast(id) {
  const row = database.prepare(`SELECT v.duration, vm.metadata_json AS metadataJson
    FROM videos v LEFT JOIN video_metadata vm ON vm.video_id = v.video_id
    WHERE v.video_id = ?`).get(id);
  if (!row) return null;
  const source = externalMediaSource(id);
  let metadata = {};
  try { metadata = JSON.parse(row.metadataJson || '{}'); } catch {}
  const liveStatus = String(
    metadata.live_status || metadata.liveStatus || metadata.extractor?.live_status || ''
  ).trim().toLowerCase();
  const capturedLive = String(row.duration || '').trim().toUpperCase() === 'LIVE';
  const yahooLive = isYahooFinanceLiveFeed(source);
  const live = yahooLive || capturedLive || metadata.is_live === true || liveStatus === 'is_live';
  return live ? {
    provider: yahooLive ? 'yahoo' : source?.provider || 'youtube',
    liveStatus: liveStatus || 'is_live', capturedLive: capturedLive || yahooLive
  } : null;
}

function livePlaybackRedirect(id, live = knownLiveBroadcast(id)) {
  return {
    status: 'live', code: 'live_stream', live: true,
    liveStatus: live?.liveStatus || 'is_live',
    watchUrl: `/watch/${encodeURIComponent(id)}`,
    message: 'This is an active Live broadcast. It plays online and is not queued as a finite local download.'
  };
}

function clearKnownLiveDownloadWork(id, { trigger = 'live-playback' } = {}) {
  // Never interfere with a valid local copy or a currently running legacy
  // recording. This is solely the cleanup path for failed/queued attempts
  // that predate direct Live playback.
  if (getStoredMediaPath(id) || jobs.has(id) || downloadStartingIds.has(id)) return false;
  const download = database.prepare('SELECT status FROM downloads WHERE video_id = ?').get(id);
  const retry = database.prepare('SELECT status FROM download_retry_queue WHERE video_id = ?').get(id);
  const playlist = database.prepare('SELECT 1 FROM playlist_download_queue WHERE video_id = ?').get(id);
  if (!download && !retry && !playlist) return false;
  database.exec('BEGIN IMMEDIATE');
  try {
    database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
    database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
    database.prepare("DELETE FROM downloads WHERE video_id = ? AND status <> 'ready'").run(id);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  recordSystemAction({
    actor: trigger === 'user-download' ? 'user' : 'system',
    action: 'live.download_rerouted', entityType: 'video', entityId: id,
    outcome: 'cleared', reasonCode: 'active-live-broadcast',
    sourceComponent: 'live-download-policy', ruleId: 'live-stream-not-finite-download-v1',
    details: { trigger, previousDownloadStatus: download?.status || '', previousRetryStatus: retry?.status || '', removedPlaylistQueueEntry: Boolean(playlist) }
  });
  return true;
}

function markLiveBroadcastEnded(id, observedStatus = '') {
  const normalizedStatus = String(observedStatus || 'not_live').trim().toLowerCase() || 'not_live';
  const row = database.prepare('SELECT duration FROM videos WHERE video_id = ?').get(id);
  if (row && String(row.duration || '').trim().toUpperCase() === 'LIVE') {
    database.prepare("UPDATE videos SET duration = '' WHERE video_id = ?").run(id);
  }
  const metadataRow = database.prepare('SELECT metadata_json AS metadataJson FROM video_metadata WHERE video_id = ?').get(id);
  if (metadataRow) {
    let metadata = {};
    try { metadata = JSON.parse(metadataRow.metadataJson || '{}'); } catch {}
    metadata.live_status = normalizedStatus;
    metadata.is_live = false;
    database.prepare('UPDATE video_metadata SET metadata_json = ?, updated_at = ? WHERE video_id = ?')
      .run(JSON.stringify(metadata), new Date().toISOString(), id);
  }
  recordSystemAction({
    actor: 'system', action: 'live.broadcast_state_updated', entityType: 'video', entityId: id,
    outcome: 'not-live', reasonCode: normalizedStatus,
    sourceComponent: 'live-playback-resolver', ruleId: 'online-hls-live-session-v1'
  });
}

async function beginDownload(id) {
  if (serverShuttingDown) return { status: 'error', message: 'YourTube is shutting down. The download will resume after restart.' };
  while (mediaStorageTransitionPending || mediaStorageMigrationPromise
    || mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) {
    if (serverShuttingDown) return { status: 'error', message: 'YourTube is shutting down. The download will resume after restart.' };
    const migration = mediaStorageMigrationPromise;
    if (migration) await migration;
    else await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (mediaFolderImports.has(id)) return getDownload(id) || { status: 'importing', message: 'Checking the media file already present in the library folder.' };
  if (downloadStartingIds.has(id)) return { status: 'downloading', message: 'Preparing the local media destination.' };
  if (getStoredMediaPath(id)) {
    const previousStatus = database.prepare('SELECT status FROM downloads WHERE video_id = ?').get(id)?.status;
    const needsIntegrityCheck = previousStatus !== 'ready' || !hasSavedIntegrityChecksum(id);
    if (needsIntegrityCheck) {
      try { await verifyLocalMediaIntegrity(id); }
      catch (error) {
        if (serverShuttingDown) throw error;
        if (String(error.code || '').startsWith('INTEGRITY_') || ['MEDIA_INTEGRITY', 'MEDIA_MISSING'].includes(error.code)) {
          const message = await recordMediaIntegrityFailure(id, error);
          return getDownload(id) || { status: 'error', message };
        }
        throw error;
      }
    }
    saveDownload(id, 'ready', '', 100, 'Ready to play');
    if (needsIntegrityCheck) await recordMediaAcquisitionEvent(id);
    return { status: 'ready', message: '', progress: 100, stage: 'Ready to play', mediaExtension: getStoredMediaExtension(id) };
  }

  if (torrentMediaSource(id)) {
    database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
    const current = getDownload(id);
    if (current?.status === 'importing') return current;
    return {
      ...(current || {}),
      status: 'error',
      message: 'This torrent item has no verified local media file. Re-import its single-file torrent and completed payload to restore it.'
    };
  }

  if (isAcquisitionExcluded(id)) return null;
  if (jobs.has(id)) return getDownload(id) || { status: 'downloading', message: '' };
  const video = database.prepare('SELECT url, duration FROM videos WHERE video_id = ?').get(id);
  if (!video) return null;

  // A card captured while YouTube identifies it as LIVE is a stream, not a
  // finite local-media job. This guard also protects automatic retries from
  // repeatedly asking yt-dlp to download an endless HLS broadcast.
  const liveBroadcast = knownLiveBroadcast(id);
  if (liveBroadcast) {
    clearKnownLiveDownloadWork(id, { trigger: 'retry-worker' });
    return livePlaybackRedirect(id, liveBroadcast);
  }

  const externalSource = externalMediaSource(id);
  const external = Boolean(externalSource);
  // Yahoo's yt-dlp page extractor depends on a legacy caas metadata endpoint
  // that now returns 404 for valid videos. Resolve a fresh, short-lived MP4
  // locator from Yahoo's stream API for each attempt instead.
  let downloadUrl = video.url;
  const captureExternalMetadataWithYtDlp = external && externalSource.provider !== 'yahoo';
  if (externalSource?.provider === 'yahoo') {
    downloadStartingIds.add(id);
    try {
      const resolved = await resolveYahooDownloadStream(id, externalSource);
      downloadUrl = resolved.url;
    } catch (error) {
      downloadStartingIds.delete(id);
      if (serverShuttingDown) return { status: 'error', message: 'Yahoo stream lookup paused during server shutdown; it will resume later.' };
      recordDownloadFailure(id, error.message || 'Yahoo stream lookup failed.');
      return getDownload(id) || { status: 'error', message: error.message || 'Yahoo stream lookup failed.' };
    }
    if (serverShuttingDown) {
      downloadStartingIds.delete(id);
      return { status: 'error', message: 'Yahoo stream lookup paused during server shutdown; it will resume later.' };
    }
  }
  const allowMp4Fallback = hasFiniteVideoDuration(video.duration);
  const format = external
    ? (externalSource?.provider === 'yahoo' ? 'best' : (ffmpegAvailable ? 'bestvideo+bestaudio/best' : 'best'))
    : ffmpegAvailable
    ? `bestvideo[ext=webm]+bestaudio[ext=webm]/best[ext=webm]${allowMp4Fallback ? '/bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]' : ''}`
    : `best[ext=webm]${allowMp4Fallback ? '/best[ext=mp4]' : ''}`;
  downloadStartingIds.add(id);
  let outputDirectory;
  try {
    outputDirectory = await ensureVideoMediaDirectory(id);
  } catch (error) {
    downloadStartingIds.delete(id);
    mediaFolderDeferredRechecks.delete(id);
    throw error;
  }
  if (serverShuttingDown) {
    downloadStartingIds.delete(id);
    return { status: 'error', message: 'YourTube is shutting down. The download will resume after restart.' };
  }
  if (jobs.has(id) || mediaFolderImports.has(id)) {
    downloadStartingIds.delete(id);
    return getDownload(id) || { status: 'importing', message: 'Another local media operation is already active.' };
  }
  if (getStoredMediaPath(id)) {
    downloadStartingIds.delete(id);
    mediaFolderDeferredRechecks.delete(id);
    mediaFolderCandidates.delete(id);
    mediaFolderFailedFingerprints.delete(id);
    try {
      database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
      saveDownload(id, 'importing', 'A local copy appeared while the download was being prepared. Checking that file first.', 0, 'Queued for integrity check');
      database.prepare("UPDATE downloads SET origin = 'media-folder' WHERE video_id = ?").run(id);
    } catch (error) {
      scheduleMediaFolderScan(500);
      throw error;
    }
    scheduleMediaFolderScan(0);
    return { status: 'importing', message: 'A local copy appeared while the download was being prepared. Checking that file first.', stage: 'Queued for integrity check' };
  }
  const outputTemplate = external ? path.join(outputDirectory, `${id}.%(ext)s`) : path.join(outputDirectory, '%(id)s.%(ext)s');
  const args = [
    '--ignore-config', '--no-cookies', '--no-playlist', '--no-color', '--newline', '--progress', '--progress-delta', '0.5',
    '--progress-template', 'download:YT_PROGRESS:%(progress._percent_str)s', '--format', format,
    '--print', 'before_dl:YT_LIVE:%(live_status)s',
    ...(captureExternalMetadataWithYtDlp ? [
      '--print', 'before_dl:YT_EXTERNAL_ID:%(id)s',
      ...[
        ['TITLE', 'title'], ['UPLOADER', 'uploader'], ['CHANNEL', 'channel'], ['UPLOADER_ID', 'uploader_id'],
        ['UPLOADER_URL', 'uploader_url'], ['THUMBNAIL', 'thumbnail'], ['CHANNEL_THUMBNAIL', 'channel_thumbnail'],
        ['UPLOADER_THUMBNAIL', 'uploader_thumbnail'], ['DURATION', 'duration'], ['UPLOAD_DATE', 'upload_date'],
        ['TIMESTAMP', 'timestamp'], ['DESCRIPTION', 'description'], ['VIEW_COUNT', 'view_count'],
        ['LIKE_COUNT', 'like_count'], ['COMMENT_COUNT', 'comment_count'],
        ['FOLLOWER_COUNT', 'channel_follower_count'], ['EXTRACTOR', 'extractor'], ['EXTRACTOR_KEY', 'extractor_key']
      ].flatMap(([label, field]) => ['--print', `before_dl:YT_EXTERNAL_META:${label}:%(${field})j`]),
      '--print', 'before_dl:YT_EXTERNAL_META_DONE:1'
    ] : []),
    '--merge-output-format', external ? 'mp4' : 'webm/mp4', '--output', outputTemplate, downloadUrl
  ];
  let job;
  try {
    const previousFailure = database.prepare('SELECT last_error AS message FROM download_retry_queue WHERE video_id = ?').get(id)?.message || '';
    const retryAfterIntegrityFailure = /integrity check|audio\/video decode check/i.test(previousFailure);
    const retryAfterRejectedRange = /HTTP Error 416|requested range not satisfiable/i.test(previousFailure);
    const retryNotice = retryAfterIntegrityFailure
      ? 'The previous copy failed integrity verification and was quarantined. YourTube is downloading a fresh copy.'
      : retryAfterRejectedRange
        ? 'YouTube rejected the previous partial byte range. Temporary fragments were cleared; this retry starts cleanly.'
        : '';
    const initialStage = retryNotice ? 'Retrying with a clean media copy…' : 'Checking video formats…';
    saveDownload(id, 'downloading', retryNotice, 0, initialStage);
    const startedAt = database.prepare('SELECT started_at AS value FROM downloads WHERE video_id = ?').get(id)?.value || new Date().toISOString();
    job = { status: 'downloading', progress: 0, stage: initialStage, retryNotice, startedAt, transferStarted: false, offlinePauseRequested: false, pauseRequested: false, finishRequested: false, finishPhase: '', isLive: false, endRequested: false, discardRequested: false, shutdownRequested: false, externalMetadata: {}, externalMetadataPersisted: false };
    jobs.set(id, job);
  } catch (error) {
    downloadStartingIds.delete(id);
    mediaFolderDeferredRechecks.delete(id);
    throw error;
  }
  downloadStartingIds.delete(id);
  const downloadProcess = spawnTracked(process.env.YT_DLP_PATH || 'yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  job.process = downloadProcess;
  let ytOutput = '';
  const progressBuffers = { stdout: '', stderr: '' };
  const consumeProgress = (stream, chunk) => {
    const lines = (progressBuffers[stream] + chunk).split(/\r\n|\n|\r/);
    progressBuffers[stream] = lines.pop() || '';
    for (const line of lines) {
      let stage = job.stage;
      let progress = job.progress;
      const cleanLine = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
      const externalId = cleanLine.match(/YT_EXTERNAL_ID:([^\s]+)/i);
      if (externalId && captureExternalMetadataWithYtDlp) recordExternalExtractorId(id, externalId[1]);
      const externalMeta = cleanLine.match(/^YT_EXTERNAL_META:([A-Z_]+):(.*)$/i);
      if (externalMeta && captureExternalMetadataWithYtDlp) {
        const labels = {
          TITLE: 'title', UPLOADER: 'uploader', CHANNEL: 'channel', UPLOADER_ID: 'uploaderId',
          UPLOADER_URL: 'uploaderUrl', THUMBNAIL: 'thumbnail', CHANNEL_THUMBNAIL: 'avatar',
          UPLOADER_THUMBNAIL: 'avatar', DURATION: 'duration', UPLOAD_DATE: 'uploadDate', TIMESTAMP: 'timestamp',
          DESCRIPTION: 'description', VIEW_COUNT: 'viewCount', LIKE_COUNT: 'likeCount', COMMENT_COUNT: 'commentCount',
          FOLLOWER_COUNT: 'followerCount', EXTRACTOR: 'extractor', EXTRACTOR_KEY: 'extractorKey'
        };
        const key = labels[externalMeta[1].toUpperCase()];
        if (key) {
          const raw = externalMeta[2].trim();
          let value = raw;
          try { value = JSON.parse(raw); } catch { if (raw === 'NA' || raw === 'null') value = ''; }
          if (typeof value === 'string' && /^(?:NA|N\/A|none|null|undefined)$/i.test(value.trim())) value = '';
          if (value !== '' && value !== null && value !== undefined && (key !== 'avatar' || !job.externalMetadata.avatar)) job.externalMetadata[key] = value;
        }
      }
      if (captureExternalMetadataWithYtDlp && /^YT_EXTERNAL_META_DONE:1$/.test(cleanLine) && !job.externalMetadataPersisted) {
        job.externalMetadataPersisted = persistExternalDownloadMetadata(id, job.externalMetadata);
      }
      const liveStatus = cleanLine.match(/YT_LIVE:(is_live|is_upcoming|was_live|post_live|not_live)/i);
      if (liveStatus && liveStatus[1].toLowerCase() === 'is_live') {
        job.isLive = true;
        stage = 'Recording live stream…';
      }
      if (cleanLine.includes('YT_PROGRESS:') || /\[download\].*Destination:/i.test(cleanLine) || /\[Merger\]|Merging formats/i.test(cleanLine)) {
        job.transferStarted = true;
      }
      const match = cleanLine.match(/YT_PROGRESS:\s*([\d.]+)%|\[download\]\s+([\d.]+)%/i);
      if (match && !job.isLive) {
        progress = Math.max(progress, Math.min(99, Number(match[1] || match[2]) || 0));
        stage = progress >= 99 ? 'Download complete; finalizing the local file…' : `Downloading video… ${Math.floor(progress)}%`;
      } else if (/\[Merger\]|Merging formats/i.test(cleanLine)) {
        stage = 'Merging video and audio…';
      } else if (/\[download\].*Destination:/i.test(cleanLine)) {
        stage = 'Starting video download…';
      } else if (/\[youtube\]|\[extractor/i.test(cleanLine)) {
        stage = 'Checking video formats…';
      }
      if (job.finishRequested && !job.isLive) {
        stage = job.finishPhase === 'audio'
          ? `Downloading audio track to finish… ${Math.floor(progress)}%`
          : job.finishPhase === 'merge'
            ? 'Merging the saved video and audio…'
            : 'Stopping video transfer to save the current footage…';
      }
      if (stage !== job.stage || progress !== job.progress) {
        job.stage = stage;
        job.progress = progress;
        saveDownload(id, 'downloading', job.retryNotice || '', progress, stage);
      }
    }
  };
  downloadProcess.stdout.setEncoding('utf8');
  downloadProcess.stderr.setEncoding('utf8');
  downloadProcess.stdout.on('data', chunk => {
    ytOutput = `${ytOutput}${chunk}`.slice(-6000);
    consumeProgress('stdout', chunk);
  });
  downloadProcess.stderr.on('data', chunk => {
    ytOutput = `${ytOutput}${chunk}`.slice(-6000);
    consumeProgress('stderr', chunk);
  });
  downloadProcess.on('error', error => {
    if (serverShuttingDown || job.shutdownRequested) {
      preserveJobForShutdown(id, job);
      releaseDownloadJob(id);
      return;
    }
    if (job.stopForSkip) {
      // A failed signal must not release the job while yt-dlp could still be
      // writing. Escalation owns retries; the close handler advances the queue.
      console.warn(`[download] Process error while stopping ${id}; waiting for exit or stop fallback:`, error.message || error);
      return;
    }
    const message = error.code === 'ENOENT' ? 'yt-dlp is not installed or not available on PATH.' : 'Could not start yt-dlp.';
    saveDownload(id, 'error', message, 0, 'Could not start download');
    recordDownloadFailure(id, message);
    releaseDownloadJob(id);
  });
  downloadProcess.on('close', async code => {
    if (!jobs.has(id)) return;
    if (job.acquisitionExclusionReason) {
      try { await discardDownloadFiles(id); } catch (error) { console.error(`Could not clear excluded media fragments for ${id}:`, error); }
      releaseDownloadJob(id);
      excludeAcquisitionVideo(id, job.acquisitionExclusionReason, job.acquisitionExclusionAudit || {});
      return;
    }
    for (const stream of ['stdout', 'stderr']) {
      if (progressBuffers[stream]) consumeProgress(stream, '\n');
    }
    if (serverShuttingDown || job.shutdownRequested) {
      preserveJobForShutdown(id, job);
      releaseDownloadJob(id);
      return;
    }
    if (job.stopForSkip) {
      database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
      if (getStoredMediaPath(id)) {
        try {
          await markCompletedDownloadPlayableDuringIntegrity(id, job);
          await verifyLocalMediaIntegrity(id, { downloadJob: job });
          saveDownload(id, 'ready', '', 100, 'Ready to play');
          await markFreshMediaAcquisition(id);
        } catch (error) {
          if (String(error.code || '').startsWith('INTEGRITY_') || error.code === 'MEDIA_INTEGRITY' || error.code === 'MEDIA_MISSING') {
            await recordMediaIntegrityFailure(id, error, { progress: job.progress });
          } else {
            markDownloadPausedByUser(id, job.progress, `Acquisition stopped by you. Partial data was retained; choose Retry to continue. ${error.message}`);
          }
        }
      } else {
        markDownloadPausedByUser(id, job.progress, 'Acquisition stopped by you. Partial data was retained; choose Retry to continue.');
      }
      releaseDownloadJob(id);
      void runPlaylistDownloadQueue().catch(error => console.error('Playlist download queue after user stop:', error));
      void runDownloadRetries().catch(error => console.error('Download retries after user stop:', error));
      return;
    }
    if (job.finishRequested) {
      try {
        if (job.isLive) {
          job.stage = 'Finalizing the captured live audio and video…';
          saveDownload(id, 'downloading', '', job.progress, job.stage);
          await finalizePartialWebm(id, { allowLongerAudio: true });
        } else {
          const video = database.prepare('SELECT url FROM videos WHERE video_id = ?').get(id);
          await finishPartialDownload(id, video?.url || '', job);
        }
        await markCompletedDownloadPlayableDuringIntegrity(id, job);
        await verifyLocalMediaIntegrity(id, { downloadJob: job });
        saveDownload(id, 'ready', '', 100, 'Ready to play');
        await markFreshMediaAcquisition(id);
      } catch (error) {
        if (serverShuttingDown) preserveJobForShutdown(id, job);
        else if (error.code === 'WAITING_FOR_ONLINE') markFinishWaitingForOnline(id, job.progress);
        else if (String(error.code || '').startsWith('INTEGRITY_') || error.code === 'MEDIA_INTEGRITY') {
          await recordMediaIntegrityFailure(id, error, { progress: job.progress });
        }
        else {
          const message = `Finish and save could not complete yet: ${error.message} The captured files are preserved; retry when ready.`;
          markDownloadPausedByUser(id, job.progress, message);
        }
      }
      releaseDownloadJob(id);
      return;
    }
    if (job.endRequested) {
      try {
        await finalizePartialWebm(id, { allowLongerAudio: true });
        await markCompletedDownloadPlayableDuringIntegrity(id, job);
        await verifyLocalMediaIntegrity(id, { downloadJob: job });
        saveDownload(id, 'ready', '', 100, 'Ready to play');
        await markFreshMediaAcquisition(id);
      } catch (error) {
        if (serverShuttingDown) {
          preserveJobForShutdown(id, job);
          releaseDownloadJob(id);
          return;
        }
        if (String(error.code || '').startsWith('INTEGRITY_') || error.code === 'MEDIA_INTEGRITY') {
          await recordMediaIntegrityFailure(id, error, { progress: job.progress });
          releaseDownloadJob(id);
          return;
        }
        const message = `Could not finish and save this live capture: ${error.message} The captured files are paused; retry to continue downloading.`;
        markDownloadPausedByUser(id, job.progress, message);
      }
      releaseDownloadJob(id);
      return;
    }
    if (job.pauseRequested) {
      if (getStoredMediaPath(id)) {
        try {
          await verifyLocalMediaIntegrity(id, { downloadJob: job });
          saveDownload(id, 'ready', '', 100, 'Ready to play');
        } catch (error) {
          if (serverShuttingDown) {
            preserveJobForShutdown(id, job);
            releaseDownloadJob(id);
            return;
          }
          await recordMediaIntegrityFailure(id, error, { paused: true, progress: job.progress });
        }
      } else {
        markDownloadPausedByUser(id, job.progress);
      }
      releaseDownloadJob(id);
      return;
    }
    if (job.offlinePauseRequested) {
      if (getStoredMediaPath(id)) {
        try {
          await verifyLocalMediaIntegrity(id, { downloadJob: job });
          saveDownload(id, 'ready', '', 100, 'Ready to play');
        } catch (error) {
          await recordMediaIntegrityFailure(id, error, { progress: job.progress });
        }
      } else {
        if (offlinePreparationRequested || networkMode === 'offline') markDownloadPausedOffline(id);
        else queueCancelledDownloadForOnline(id);
      }
      releaseDownloadJob(id);
      return;
    }
    if (job.discardRequested) {
      try { await discardDownloadFiles(id); } catch (error) { console.error(`Could not discard live capture ${id}:`, error); }
      database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
      saveDownload(id, 'discarded', 'Live capture discarded.', 0, 'Discarded');
      releaseDownloadJob(id);
      return;
    }
    try {
      if (!getStoredMediaPath(id)) throw new Error('No complete local media file was created.');
      await markCompletedDownloadPlayableDuringIntegrity(id, job);
      await verifyLocalMediaIntegrity(id, { downloadJob: job });
      saveDownload(id, 'ready', '', 100, 'Ready to play');
      await markFreshMediaAcquisition(id);
    } catch (error) {
      if (serverShuttingDown) {
        preserveJobForShutdown(id, job);
        releaseDownloadJob(id);
        return;
      }
      if (String(error.code || '').startsWith('INTEGRITY_') || error.code === 'MEDIA_INTEGRITY' || error.code === 'MEDIA_MISSING') {
        await recordMediaIntegrityFailure(id, error, { progress: job.progress });
        releaseDownloadJob(id);
        return;
      }
      const unsupported = /requested format is not available|no video formats found|requested format not available/i.test(ytOutput);
      const signInRequired = /sign in to confirm (?:you(?:'|’)re|you are) not a bot/i.test(ytOutput);
      const lastErrorLine = ytOutput.split(/\r?\n/).map(line => line.trim()).filter(line => /^ERROR:/i.test(line)).at(-1)?.replace(/https?:\/\/\S+/g, '[URL]');
      if (!external && /HTTP Error 429|too many requests|rate.?limit/i.test(ytOutput)) {
        reportYouTubeRateLimit('YouTube returned HTTP 429 Too Many Requests during a media download.');
      }
      const xRateLimited = external && /HTTP Error 429|too many requests|rate.?limit/i.test(ytOutput);
      if (/HTTP Error 416|requested range not satisfiable/i.test(ytOutput)) {
        try {
          const cleared = await discardIncompleteYtDlpArtifacts(id);
          console.warn(`[download] YouTube rejected a resumed byte range for ${id}; cleared ${cleared} incomplete yt-dlp artifact${cleared === 1 ? '' : 's'} so the retry starts cleanly.`);
        } catch (cleanupError) {
          console.error(`[download] Could not clear rejected-range artifacts for ${id}:`, cleanupError);
        }
      }
      const message = signInRequired && !external
        ? 'YouTube requires a signed-in session for this video. YourTube keeps browser credentials out of the download backend, so automatic retries are paused.'
        : xRateLimited
          ? 'X rate-limited the media request. YourTube will retry it using the scheduled backoff.'
        : unsupported
        ? `${external ? 'The source' : 'YouTube'} did not offer a compatible media format for this video.`
        : code === 0
          ? 'yt-dlp finished, but no playable WebM or MP4 file was produced.'
          : lastErrorLine || `This ${external ? (externalMediaSource(id)?.provider === 'yahoo' ? 'Yahoo media' : 'X media') : 'video'} could not be acquired as a local playable file. It may be unavailable or require unsupported access.`;
      saveDownload(id, 'error', message, job.progress, 'Download failed');
      recordDownloadFailure(id, message);
    }
    releaseDownloadJob(id);
  });
  return { status: 'downloading', message: '' };
}

async function serveMedia(request, response, id) {
  const download = database.prepare('SELECT status FROM downloads WHERE video_id = ?').get(id);
  const activeJob = jobs.get(id);
  const provisionalPlayback = download?.status === 'downloading' && activeJob?.downloadCompleteForPlayback === true;
  if (download?.status !== 'ready' && !provisionalPlayback) {
    response.writeHead(404).end('Media is not ready for playback');
    return;
  }
  const filePath = getStoredMediaPath(id);
  if (!filePath) { response.writeHead(404).end('Media not found'); return; }
  let fileInfo;
  try { fileInfo = await stat(filePath); } catch { response.writeHead(404).end('Media not found'); return; }
  const range = request.headers.range;
  response.setHeader('Accept-Ranges', 'bytes');
  const extension = path.extname(filePath).slice(1).toLowerCase();
  response.setHeader('Content-Type', mediaContentTypes[extension] || 'application/octet-stream');
  response.setHeader('Cache-Control', 'no-store');
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) { response.writeHead(416, { 'Content-Range': `bytes */${fileInfo.size}` }).end(); return; }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), fileInfo.size - 1) : fileInfo.size - 1;
    if (start > end || start >= fileInfo.size) { response.writeHead(416, { 'Content-Range': `bytes */${fileInfo.size}` }).end(); return; }
    response.writeHead(206, { 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${fileInfo.size}` });
    createReadStream(filePath, { start, end }).pipe(response);
    return;
  }
  response.writeHead(200, { 'Content-Length': fileInfo.size });
  createReadStream(filePath).pipe(response);
}

async function currentDownloadBytes(id) {
  const directories = [...new Set([getVideoMediaDirectory(id), mediaDirectory, shortsMediaDirectory, torrentMediaDirectory])];
  const paths = (await Promise.all(directories.map(async directory => {
    const entries = await readdir(directory).catch(() => []);
    return entries.filter(name => name.startsWith(`${id}.`) && !name.endsWith('.ytdl') && !name.includes('.finalizing.'))
      .map(name => path.join(directory, name));
  }))).flat();
  const sizes = await Promise.all(paths.map(async filePath => {
    try { return (await stat(filePath)).size; } catch { return 0; }
  }));
  return sizes.reduce((total, size) => total + size, 0);
}

async function discardDownloadFiles(id) {
  const directories = [...new Set(mediaStorageRoots.flatMap(root => [root.directory, root.shorts, root.torrents]))];
  for (const directory of directories) {
    const entries = await readdir(directory).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
    await Promise.all(entries.filter(name => name.startsWith(`${id}.`)).map(name => unlink(path.join(directory, name)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })));
  }
  // Retain managed subtitle files with the library metadata when deleting a local media copy.
  try {
    const quarantined = await readdir(quarantineDirectory);
    await Promise.all(quarantined.filter(name => name.startsWith(`${id}-`)).map(name => unlink(path.join(quarantineDirectory, name)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function discardIncompleteYtDlpArtifacts(id) {
  const directories = [...new Set(mediaStorageRoots.flatMap(root => [getVideoMediaDirectory(id), root.directory, root.shorts, root.torrents]))];
  let removed = 0;
  for (const directory of directories) {
    const entries = await readdir(directory).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
    const artifacts = entries.filter(name => {
      if (!name.startsWith(`${id}.`)) return false;
      const suffix = name.slice(id.length + 1);
      return /\.part(?:$|-)/i.test(suffix)
        || /\.ytdl$/i.test(suffix)
        || /^f\d+\.(?:webm|mp4|m4a|opus|aac|mp3|ogg|wav)(?:\.|$)/i.test(suffix);
    });
    for (const name of artifacts) {
      try {
        const info = await stat(path.join(directory, name));
        if (!info.isFile()) continue;
        await unlink(path.join(directory, name));
        removed += 1;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  return removed;
}

async function findArchivedTorrentManifest(infoHash, preferredName = '') {
  const directoryEntries = await readdir(torrentProcessedDirectory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const preferred = path.basename(String(preferredName || ''));
  const candidates = directoryEntries.filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.torrent'))
    .sort((left, right) => {
      const rank = name => name === `${infoHash}.torrent` ? 0
        : preferred && name === preferred ? 1
          : preferred && name.endsWith(`-${preferred}`) ? 2 : 3;
      return rank(left.name) - rank(right.name) || left.name.localeCompare(right.name);
    });
  for (const entry of candidates) {
    const filePath = path.join(torrentProcessedDirectory, entry.name);
    const info = await stat(filePath).catch(() => null);
    if (!info?.isFile() || info.size < 1 || info.size > 4 * 1024 * 1024) continue;
    let bytes;
    let parsed;
    try {
      bytes = await readFile(filePath);
      parsed = parseBencode(bytes);
    } catch { continue; }
    const candidateHash = createHash('sha1').update(bytes.subarray(parsed.infoStart, parsed.infoEnd)).digest('hex');
    if (candidateHash === infoHash) return filePath;
  }
  return '';
}

async function writeRuntimeJson(filePath, value) {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await rename(temporaryPath, filePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function cleanupExpiredMedia() {
  if (!autoDeleteEnabled) return;
  const now = new Date().toISOString();
  const expired = database.prepare(`SELECT d.video_id AS id, d.expires_at AS expiresAt FROM downloads d
    WHERE d.status = 'ready' AND d.expires_at <> '' AND d.expires_at <= ?
      AND NOT EXISTS (SELECT 1 FROM video_preferences pref WHERE pref.video_id = d.video_id AND pref.kept = 1)
    ORDER BY d.expires_at`).all(now);
  for (const item of expired) {
    if (!autoDeleteEnabled) return;
    if (jobs.has(item.id)) continue;
    // Recheck the persisted setting and expiry immediately before unlinking.
    // Keep this section synchronous: an awaited unlink allowed the user to turn
    // Auto-delete off after the check but before the file was actually removed.
    database.exec('BEGIN IMMEDIATE');
    try {
      const savedSetting = database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'auto_delete_enabled'").get();
      const current = database.prepare(`SELECT d.expires_at AS expiresAt FROM downloads d WHERE d.video_id = ? AND d.status = 'ready'
        AND NOT EXISTS (SELECT 1 FROM video_preferences pref WHERE pref.video_id = d.video_id AND pref.kept = 1)`).get(item.id);
      if (savedSetting?.value !== 'true') {
        autoDeleteEnabled = false;
        database.exec('COMMIT');
        return;
      }
      if (!autoDeleteEnabled || !current || current.expiresAt !== item.expiresAt || current.expiresAt > new Date().toISOString()) {
        database.exec('COMMIT');
        continue;
      }
      const mediaPath = getStoredMediaPath(item.id);
      if (mediaPath) {
        try { unlinkSync(mediaPath); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const deleted = database.prepare(`UPDATE downloads SET status = 'expired', message = 'The local media copy expired; saved video metadata was retained.',
        progress = 0, stage = 'Expired', updated_at = ? WHERE video_id = ? AND status = 'ready' AND expires_at = ?
        AND NOT EXISTS (SELECT 1 FROM video_preferences pref WHERE pref.video_id = downloads.video_id AND pref.kept = 1)`)
        .run(new Date().toISOString(), item.id, item.expiresAt);
      database.exec('COMMIT');
      if (deleted.changes) console.log(`Auto-deleted expired local media ${item.id}; retained its metadata.`);
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch {}
      console.error(`Could not auto-delete expired local video ${item.id}:`, error);
    }
  }
}

async function finalizePartialWebm(id, { allowLongerAudio = false, requireAudioThroughVideo = false } = {}) {
  const directory = await ensureVideoMediaDirectory(id);
  const outputPath = path.join(directory, `${id}.webm`);
  const finalizeError = (code, message) => Object.assign(new Error(message), { code });
  const names = await readdir(directory);
  const candidates = names
    .filter(name => name.startsWith(`${id}.`) && /\.webm(?:\.part)?$/i.test(name) && !name.includes('.finalizing.'))
    .map(name => path.join(directory, name));
  if (!candidates.length) throw finalizeError('NO_MEDIA', 'No partial WebM media files were found.');

  const inspectStreams = filePath => new Promise((resolve, reject) => {
    const probe = spawnTracked(process.env.FFPROBE_PATH || 'ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_type,duration:format=duration', '-of', 'json', filePath
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    const timeout = setTimeout(() => {
      probe.kill('SIGKILL');
      reject(new Error('Media track inspection timed out.'));
    }, 30_000);
    timeout.unref();
    probe.stdout.setEncoding('utf8');
    probe.stderr.setEncoding('utf8');
    probe.stdout.on('data', chunk => { output = `${output}${chunk}`.slice(-20_000); });
    probe.stderr.on('data', chunk => { errors = `${errors}${chunk}`.slice(-20_000); });
    probe.once('error', error => { clearTimeout(timeout); reject(new Error(error.code === 'ENOENT' ? 'ffprobe is unavailable to check audio and video tracks.' : 'Could not inspect the partial media tracks.')); });
    probe.once('close', code => {
      clearTimeout(timeout);
      if (code !== 0) { reject(new Error(errors.trim() || 'Could not inspect the partial media tracks.')); return; }
      try {
        const metadata = JSON.parse(output);
        const streams = Array.isArray(metadata.streams) ? metadata.streams : [];
        const types = new Set(streams.map(stream => stream.codec_type).filter(Boolean));
        const durationOf = value => {
          const duration = Number(value);
          return Number.isFinite(duration) && duration > 0 ? duration : null;
        };
        const formatDuration = durationOf(metadata.format?.duration);
        const durations = {};
        for (const type of types) {
          durations[type] = durationOf(streams.find(stream => stream.codec_type === type)?.duration) || formatDuration;
        }
        resolve({ types, durations });
      } catch { reject(new Error('Could not read the partial media track information.')); }
    });
  });
  const inspected = [];
  for (const filePath of candidates) {
    try { inspected.push({ filePath, ...(await inspectStreams(filePath)) }); }
    catch (error) {
      if (filePath === outputPath) throw error;
    }
  }
  const videoSource = inspected.find(item => item.types.has('video'));
  const audioSource = inspected
    .filter(item => item.types.has('audio'))
    .sort((first, second) => Number(second.filePath.includes('.finish-audio.')) - Number(first.filePath.includes('.finish-audio.')))[0];
  if (!videoSource) throw finalizeError('MISSING_VIDEO', 'No playable video track is available yet.');
  if (!audioSource) throw finalizeError('MISSING_AUDIO', 'The audio track is not available yet.');
  if (videoSource.filePath !== audioSource.filePath) {
    const videoDuration = videoSource.durations.video;
    const audioDuration = audioSource.durations.audio;
    if (!Number.isFinite(videoDuration) || !Number.isFinite(audioDuration)) {
      throw finalizeError('UNKNOWN_TRACK_DURATION', 'Could not verify the separate video and audio track lengths.');
    }
    const durationDifference = Math.abs(videoDuration - audioDuration);
    const longerAudioIsExpected = allowLongerAudio && audioDuration > videoDuration;
    const allowedDifference = requireAudioThroughVideo
      ? Math.max(5, videoDuration * 0.003)
      : Math.max(120, Math.max(videoDuration, audioDuration) * 0.05);
    if (requireAudioThroughVideo && audioDuration + allowedDifference < videoDuration) {
      throw finalizeError('AUDIO_TOO_SHORT', `The available audio track is shorter than the captured video (${Math.floor(videoDuration / 60)} min video, ${Math.floor(audioDuration / 60)} min audio).`);
    }
    if (durationDifference > allowedDifference && !longerAudioIsExpected) {
      throw finalizeError('TRACK_LENGTH_MISMATCH', `The video and audio tracks are still downloading at different lengths (${Math.floor(videoDuration / 60)} min video, ${Math.floor(audioDuration / 60)} min audio).`);
    }
  }

  if (videoSource.filePath === outputPath && audioSource.filePath === outputPath) {
    await Promise.all(candidates.filter(filePath => filePath !== outputPath).map(filePath => unlink(filePath).catch(() => {})));
    return true;
  }
  if (videoSource.filePath !== audioSource.filePath && !ffmpegAvailable) {
    throw new Error('ffmpeg is required to combine the available video and audio tracks.');
  }
  if (videoSource.filePath === audioSource.filePath && !ffmpegAvailable) {
    await rename(videoSource.filePath, outputPath);
    await Promise.all(candidates.filter(filePath => filePath !== outputPath).map(filePath => unlink(filePath).catch(() => {})));
    return true;
  }
  const temporaryPath = path.join(directory, `${id}.finalizing.webm`);
  const inputs = videoSource.filePath === audioSource.filePath
    ? [videoSource.filePath]
    : [videoSource.filePath, audioSource.filePath];
  const args = ['-y', '-fflags', '+genpts'];
  for (const input of inputs) args.push('-i', input);
  if (inputs.length === 1) args.push('-map', '0:v:0', '-map', '0:a:0');
  else args.push('-map', '0:v:0', '-map', '1:a:0');
  args.push('-c', 'copy', '-shortest', '-f', 'webm', temporaryPath);
  try {
    await new Promise((resolve, reject) => {
      const ffmpeg = spawnTracked(process.env.FFMPEG_PATH || 'ffmpeg', args, { stdio: 'ignore' });
      ffmpeg.once('error', error => reject(new Error(error.code === 'ENOENT' ? 'ffmpeg is unavailable to combine the partial tracks.' : 'Could not start ffmpeg to combine the partial tracks.')));
      ffmpeg.once('close', code => code === 0 ? resolve() : reject(new Error('ffmpeg could not combine the partial video and audio tracks.')));
    });
    const outputStreams = await inspectStreams(temporaryPath);
    if (!outputStreams.types.has('video') || !outputStreams.types.has('audio')) {
      throw new Error('The saved file is missing its video or audio track. The original partial tracks are preserved.');
    }
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
  await rename(temporaryPath, outputPath);
  await Promise.all(candidates.filter(filePath => filePath !== outputPath).map(filePath => unlink(filePath).catch(() => {})));
  return true;
}

async function downloadAudioTrackForFinish(id, url, job) {
  if (networkMode !== 'online' || offlinePreparationRequested) {
    throw Object.assign(new Error('The missing audio track needs an online request.'), { code: 'WAITING_FOR_ONLINE' });
  }
  const directory = await ensureVideoMediaDirectory(id);
  const outputPath = path.join(directory, `${id}.finish-audio.webm`);
  const files = await readdir(directory);
  await Promise.all(files
    .filter(name => name.startsWith(`${id}.finish-audio.`))
    .map(name => unlink(path.join(directory, name)).catch(error => { if (error.code !== 'ENOENT') throw error; })));

  const args = [
    '--ignore-config', '--no-cookies', '--no-playlist', '--no-color', '--newline', '--progress', '--progress-delta', '0.5',
    '--progress-template', 'download:YT_PROGRESS:%(progress._percent_str)s',
    '--format', 'bestaudio[ext=webm]', '--output', outputPath, url
  ];
  job.finishPhase = 'audio';
  job.progress = 0;
  job.stage = 'Downloading the complete audio track… 0%';
  saveDownload(id, 'downloading', '', job.progress, job.stage);

  await new Promise((resolve, reject) => {
    const audioProcess = spawnTracked(process.env.YT_DLP_PATH || 'yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    job.audioProcess = audioProcess;
    let output = '';
    const buffers = { stdout: '', stderr: '' };
    const consume = (stream, chunk) => {
      output = `${output}${chunk}`.slice(-6000);
      const lines = (buffers[stream] + chunk).split(/\r\n|\n|\r/);
      buffers[stream] = lines.pop() || '';
      for (const line of lines) {
        const cleanLine = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
        const match = cleanLine.match(/YT_PROGRESS:\s*([\d.]+)%|\[download\]\s+([\d.]+)%/i);
        if (match) {
          job.progress = Math.max(0, Math.min(99, Number(match[1] || match[2]) || 0));
          job.stage = `Downloading the complete audio track… ${Math.floor(job.progress)}%`;
          saveDownload(id, 'downloading', '', job.progress, job.stage);
        } else if (/\[Merger\]|Merging formats/i.test(cleanLine)) {
          job.finishPhase = 'merge';
          job.stage = 'Merging the saved video and audio…';
          saveDownload(id, 'downloading', '', job.progress, job.stage);
        }
      }
    };
    audioProcess.stdout.setEncoding('utf8');
    audioProcess.stderr.setEncoding('utf8');
    audioProcess.stdout.on('data', chunk => consume('stdout', chunk));
    audioProcess.stderr.on('data', chunk => consume('stderr', chunk));
    audioProcess.once('error', error => {
      job.audioProcess = null;
      reject(new Error(error.code === 'ENOENT' ? 'yt-dlp is not installed or not available on PATH.' : 'Could not start the audio-track download.'));
    });
    audioProcess.once('close', async code => {
      job.audioProcess = null;
      try {
        const info = await stat(outputPath);
        if (code !== 0 || info.size === 0) {
          const lastError = output.split(/\r?\n/).map(line => line.trim()).filter(line => /^ERROR:/i.test(line)).at(-1);
          reject(new Error(lastError?.replace(/https?:\/\/\S+/g, '[URL]') || 'Could not download a complete WebM audio track.'));
          return;
        }
        resolve();
      } catch {
        reject(new Error(code === 0 ? 'yt-dlp finished without producing the WebM audio track.' : 'The WebM audio-track download was interrupted.'));
      }
    });
  });
}

async function finishPartialDownload(id, url, job) {
  job.finishPhase = 'merge';
  job.stage = 'Checking the captured audio and video tracks…';
  saveDownload(id, 'downloading', '', job.progress, job.stage);
  try {
    await finalizePartialWebm(id, { allowLongerAudio: true, requireAudioThroughVideo: true });
    return;
  } catch (error) {
    if (!['MISSING_AUDIO', 'AUDIO_TOO_SHORT', 'TRACK_LENGTH_MISMATCH'].includes(error.code)) throw error;
    if (!ffmpegAvailable) throw new Error('ffmpeg is required to add the complete audio track to this partial video. The captured files are preserved.');
    if (!url) throw new Error('The saved video has no source URL, so its audio track could not be retrieved.');
    await downloadAudioTrackForFinish(id, url, job);
  }

  job.finishPhase = 'merge';
  job.stage = 'Merging the saved video and audio…';
  saveDownload(id, 'downloading', '', job.progress, job.stage);
  await finalizePartialWebm(id, { allowLongerAudio: true, requireAudioThroughVideo: true });
}

function resumePendingLiveFinishRecoveries() {
  const item = database.prepare(`SELECT video_id AS id, progress, started_at AS startedAt
    FROM downloads WHERE status = 'paused' AND stage = 'Waiting to finalize live capture after restart'
    ORDER BY updated_at LIMIT 1`).get();
  if (!item || jobs.has(item.id)) return false;

  const job = {
    status: 'downloading', progress: Number(item.progress) || 0,
    stage: 'Finalizing the captured live audio and video…', startedAt: item.startedAt,
    transferStarted: true, offlinePauseRequested: false, pauseRequested: false,
    finishRequested: false, finishPhase: 'merge', isLive: true,
    endRequested: true, discardRequested: false
  };
  jobs.set(item.id, job);
  saveDownload(item.id, 'downloading', '', job.progress, job.stage);
  void finalizePartialWebm(item.id, { allowLongerAudio: true })
    .then(async () => {
      await markCompletedDownloadPlayableDuringIntegrity(item.id, job);
      await verifyLocalMediaIntegrity(item.id, { downloadJob: job });
      saveDownload(item.id, 'ready', '', 100, 'Ready to play');
      await markFreshMediaAcquisition(item.id);
    })
    .catch(async error => {
      if (serverShuttingDown) {
        preserveJobForShutdown(item.id, job);
        return;
      }
      if (String(error.code || '').startsWith('INTEGRITY_') || error.code === 'MEDIA_INTEGRITY') {
        await recordMediaIntegrityFailure(item.id, error, { progress: job.progress });
        return;
      }
      markDownloadPausedByUser(item.id, job.progress,
        `The saved live capture could not be finalized: ${error.message} The captured files are preserved; choose Retry to try again.`);
    })
    .finally(() => releaseDownloadJob(item.id));
  return true;
}

function resumePendingFinishRecoveries() {
  if (serverShuttingDown || jobs.size) return;
  if (resumePendingLiveFinishRecoveries()) return;
  if (networkMode !== 'online' || offlinePreparationRequested) {
    const item = database.prepare(`
      SELECT d.video_id AS id, d.progress
      FROM downloads d
      WHERE (d.status = 'downloading' AND (
        d.stage LIKE 'Finishing the audio track%' OR
        d.stage LIKE 'Stopping video transfer to save%' OR
        d.stage LIKE 'Downloading audio track to finish%' OR
        d.stage LIKE 'Merging the saved video and audio%'
      )) OR (d.status = 'paused' AND d.message LIKE 'Could not finish and save this partial yet:%')
      ORDER BY d.updated_at LIMIT 1
    `).get();
    if (item) markFinishWaitingForOnline(item.id, Number(item.progress) || 0);
    return;
  }
  const item = database.prepare(`
    SELECT d.video_id AS id, d.progress, d.started_at AS startedAt, v.url
    FROM downloads d JOIN videos v ON v.video_id = d.video_id
    WHERE (d.status = 'downloading' AND (
      d.stage LIKE 'Finishing the audio track%' OR
      d.stage LIKE 'Stopping video transfer to save%' OR
      d.stage LIKE 'Downloading audio track to finish%' OR
      d.stage LIKE 'Merging the saved video and audio%'
    )) OR (d.status = 'paused' AND (
      d.stage = 'Waiting to finish and save while Online' OR
      d.message LIKE 'Could not finish and save this partial yet:%'
    ))
    ORDER BY d.updated_at LIMIT 1
  `).get();
  if (!item || jobs.has(item.id)) return;

  const job = {
    status: 'downloading', progress: Number(item.progress) || 0,
    stage: 'Checking the captured audio and video tracks…', startedAt: item.startedAt,
    transferStarted: true, offlinePauseRequested: false, pauseRequested: false,
    finishRequested: true, finishPhase: 'merge', isLive: false,
    endRequested: false, discardRequested: false
  };
  jobs.set(item.id, job);
  saveDownload(item.id, 'downloading', '', job.progress, job.stage);
  void finishPartialDownload(item.id, item.url, job)
    .then(async () => {
      await markCompletedDownloadPlayableDuringIntegrity(item.id, job);
      await verifyLocalMediaIntegrity(item.id, { downloadJob: job });
      saveDownload(item.id, 'ready', '', 100, 'Ready to play');
      await markFreshMediaAcquisition(item.id);
    })
    .catch(async error => {
      if (serverShuttingDown) {
        preserveFinishForShutdown(item.id, job.progress);
        return;
      }
      if (error.code === 'WAITING_FOR_ONLINE') {
        markFinishWaitingForOnline(item.id, job.progress);
        return;
      }
      if (String(error.code || '').startsWith('INTEGRITY_') || error.code === 'MEDIA_INTEGRITY' || error.code === 'MEDIA_MISSING') {
        await recordMediaIntegrityFailure(item.id, error, { progress: job.progress });
        return;
      }
      const message = `Finish and save could not complete yet: ${error.message} The captured files are preserved; retry when ready.`;
      markDownloadPausedByUser(item.id, job.progress, message);
    })
    .finally(() => jobs.delete(item.id));
}

async function getHistoryOverview() {
  if (historyOverviewCache && Date.now() < historyOverviewCacheExpiresAt) return historyOverviewCache;
  if (historyOverviewBuildPromise) return historyOverviewBuildPromise;
  historyOverviewBuildPromise = (async () => {
    const playbackByKind = database.prepare(`SELECT
      CASE WHEN v.kind = 'short' THEN 'short' ELSE 'video' END AS kind,
      COALESCE(SUM(p.playback_ms), 0) AS playbackMs
      FROM playback_sessions p LEFT JOIN videos v ON v.video_id = p.video_id GROUP BY kind`).all();
    const videoPlaybackMs = Number(playbackByKind.find(row => row.kind === 'video')?.playbackMs) || 0;
    const shortsPlaybackMs = Number(playbackByKind.find(row => row.kind === 'short')?.playbackMs) || 0;
    const firstPlayback = database.prepare('SELECT MIN(started_at) AS firstAt FROM playback_sessions WHERE playback_ms > 0').get()?.firstAt;
    const firstPlaybackMs = Date.parse(firstPlayback || '');
    const trackedPlaybackDays = Number.isFinite(firstPlaybackMs) ? Math.max(1, Math.floor((Date.now() - firstPlaybackMs) / 86_400_000) + 1) : 0;
    const totalPlaybackMs = videoPlaybackMs + shortsPlaybackMs;
    const acquisition = database.prepare(`SELECT COUNT(*) AS eventCount,
      COALESCE(SUM(file_size_bytes), 0) AS totalBytes,
      COALESCE(SUM(CASE WHEN is_redownload = 1 THEN 1 ELSE 0 END), 0) AS repeatDownloads,
      COALESCE(SUM(CASE WHEN is_redownload = 1 THEN file_size_bytes ELSE 0 END), 0) AS repeatedBytes
      FROM media_acquisition_events`).get();
    const liked = database.prepare('SELECT COUNT(*) AS total FROM video_preferences WHERE liked = 1').get().total;

    const mediaFiles = await listLocalMediaFiles();
    const currentFiles = await Promise.all(mediaFiles.map(async item => {
      try { return { ...item, size: (await stat(item.filePath)).size }; } catch { return null; }
    }));
    const availableFiles = currentFiles.filter(Boolean);
    const providers = new Map(database.prepare('SELECT video_id AS id, provider FROM external_media_sources').all().map(row => [row.id, row.provider || 'x']));
    for (const row of database.prepare("SELECT video_id AS id, 'torrent' AS provider FROM torrent_media_sources").all()) providers.set(row.id, row.provider);
    const sourceTotals = new Map();
    for (const file of availableFiles) {
      const provider = providers.get(file.id) || 'youtube';
      const current = sourceTotals.get(provider) || { provider, count: 0, bytes: 0 };
      current.count += 1;
      current.bytes += file.size;
      sourceTotals.set(provider, current);
    }
    const totalLocalBytes = availableFiles.reduce((sum, file) => sum + file.size, 0);
    const sourceMix = [...sourceTotals.values()].sort((a, b) => b.count - a.count).map(item => ({
      ...item,
      percent: availableFiles.length ? Math.round(item.count * 100 / availableFiles.length) : 0,
      label: item.provider === 'x' ? 'X / Twitter' : item.provider === 'yahoo' ? 'Yahoo Finance' : item.provider === 'youtube' ? 'YouTube' : item.provider === 'torrent' ? 'Torrent' : item.provider
    }));

    let savedComments = 0;
    let commentWords = 0;
    let scannedRows = 0;
    const sampleComments = [];
    for (const row of database.prepare('SELECT comments_json AS commentsJson FROM video_comments').iterate()) {
      let comments = [];
      try { comments = JSON.parse(row.commentsJson || '[]'); } catch {}
      if (Array.isArray(comments)) for (const comment of comments) {
        const text = String(comment?.text || '').trim();
        if (!text) continue;
        savedComments += 1;
        commentWords += (text.match(/[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*/gu) || []).length;
        const sample = { text: text.replace(/\s+/g, ' ').slice(0, 170), author: String(comment.author || 'YouTube user').slice(0, 80) };
        if (sampleComments.length < 3) sampleComments.push(sample);
        else {
          const pick = Math.floor(Math.random() * savedComments);
          if (pick < sampleComments.length) sampleComments[pick] = sample;
        }
      }
      scannedRows += 1;
      if (scannedRows % 40 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    const commenterAvatarKeys = new Set();
    scannedRows = 0;
    for (const row of database.prepare('SELECT local_assets_json AS assetsJson FROM video_metadata').iterate()) {
      let assets = [];
      try { assets = JSON.parse(row.assetsJson || '[]'); } catch {}
      if (Array.isArray(assets)) for (const asset of assets) {
        if (asset?.type !== 'commenter-avatar') continue;
        const key = String(asset.cacheKey || asset.sourceUrl || '').trim();
        if (key) commenterAvatarKeys.add(key);
      }
      scannedRows += 1;
      if (scannedRows % 80 === 0) await new Promise(resolve => setImmediate(resolve));
    }
    const overview = {
      playback: {
        videoMs: videoPlaybackMs,
        shortsMs: shortsPlaybackMs,
        dailyAverageMs: trackedPlaybackDays ? Math.round(totalPlaybackMs / trackedPlaybackDays) : 0,
        trackedSince: firstPlayback || ''
      },
      sources: { totalFiles: availableFiles.length, totalBytes: totalLocalBytes, mix: sourceMix },
      acquisition: {
        totalBytes: Number(acquisition.totalBytes) || 0,
        redownloadBytes: Number(acquisition.repeatedBytes) || 0,
        repeatDownloads: Number(acquisition.repeatDownloads) || 0,
        events: Number(acquisition.eventCount) || 0,
        trackedSince: mediaAcquisitionTrackingStartedAt
      },
      liked: Number(liked) || 0,
      comments: {
        count: savedComments,
        words: commentWords,
        readingMinutes: commentWords / 238,
        samples: sampleComments,
        commenterAvatars: commenterAvatarKeys.size
      }
    };
    historyOverviewCache = overview;
    historyOverviewCacheExpiresAt = Date.now() + 60_000;
    return overview;
  })();
  try { return await historyOverviewBuildPromise; }
  finally { historyOverviewBuildPromise = null; }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  response.setHeader('X-Content-Type-Options', 'nosniff');

  // Keep an audit record for every API write, including rejected requests. The
  // semantic pipeline events below explain decisions; this entry makes the
  // request itself inspectable without persisting request bodies or query data.
  if (url.pathname.startsWith('/api/') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
    const startedAt = Date.now();
    const route = url.pathname.slice(0, 300);
    const extensionRequest = /^(?:chrome-extension|moz-extension|safari-web-extension):\/\//i.test(String(request.headers.origin || ''));
    response.once('finish', () => {
      try {
        const statusCode = Number(response.statusCode) || 0;
        recordSystemAction({
          actor: extensionRequest ? 'browser-extension' : 'client',
          action: 'api.mutation_completed',
          entityType: 'api-route',
          entityId: `${request.method} ${route}`,
          outcome: statusCode >= 400 ? 'rejected' : 'succeeded',
          reasonCode: statusCode >= 400 ? `http-${statusCode}` : '',
          sourceComponent: 'http-api',
          ruleId: 'api-mutation-outcome-v1',
          details: {
            method: request.method,
            route,
            statusCode,
            requestOrigin: extensionRequest ? 'browser-extension' : (request.headers.origin ? 'browser-page' : 'originless-client'),
            elapsedMs: Math.max(0, Date.now() - startedAt)
          }
        });
      } catch (error) {
        console.error('[system-ledger] Could not record API mutation:', sanitizeLedgerText(error?.message, 300));
      }
    });
  }

  if (serverShuttingDown) {
    sendJson(response, 503, { error: 'YourTube is shutting down. Restart the server to continue.' });
    return;
  }

  const origin = request.headers.origin || '';
  const extensionOrigin = /^(?:chrome-extension|moz-extension|safari-web-extension):\/\//i.test(origin);
  const remoteAddress = request.socket.remoteAddress || '';
  const loopbackAddress = remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1';

  if (request.method === 'GET' && url.pathname === '/healthz') {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    response.end('ok');
    return;
  }

  // Some Chromium extension service-worker requests reach loopback without an Origin header.
  // In Docker, the host's localhost port-forward reaches the container from its bridge gateway,
  // so accept that gateway only when the request itself targets a loopback Host.
  let loopbackHost = false;
  try {
    const requestHostname = new URL(`http://${request.headers.host || 'localhost'}`).hostname;
    loopbackHost = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(requestHostname);
  } catch {}
  const normalizedRemoteAddress = remoteAddress.startsWith('::ffff:') ? remoteAddress.slice('::ffff:'.length) : remoteAddress;
  const dockerForwardedLoopbackRequest = !origin && loopbackHost && dockerGatewayAddresses.has(normalizedRemoteAddress);
  const localExtensionRequest = extensionOrigin || (!origin && loopbackAddress) || dockerForwardedLoopbackRequest;
  let localAppOriginRequest = false;
  if (loopbackAddress && origin) {
    try {
      const parsedOrigin = new URL(origin);
      localAppOriginRequest = parsedOrigin.protocol === 'http:'
        && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsedOrigin.hostname)
        && parsedOrigin.host === url.host;
    } catch {}
  }
  const extensionOnlyRoute = ['/api/extension/metadata-capture-jobs', '/api/extension/video-metadata', '/api/extension/metadata-capture-result', '/api/extension/diagnostics', '/api/extension/acquisition-event'].includes(url.pathname);
  if (extensionOrigin && (extensionOnlyRoute || url.pathname === '/api/sync' || url.pathname === '/api/search-sync' || url.pathname === '/api/channel-sync' || url.pathname === '/api/external-media' || url.pathname === '/api/external-media/replies' || url.pathname === '/api/mode' || url.pathname === '/api/auto-delete' || url.pathname === '/api/torrents/filelist/session' || /^\/api\/(?:search-sessions\/[a-f0-9-]{36}|channel-captures\/(?:[a-f0-9-]{36}(?:\/status)?|batch))$/i.test(url.pathname))) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'content-type');
    response.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  if (request.method === 'OPTIONS' && (extensionOnlyRoute || url.pathname === '/api/sync' || url.pathname === '/api/search-sync' || url.pathname === '/api/channel-sync' || url.pathname === '/api/external-media' || url.pathname === '/api/external-media/replies' || url.pathname === '/api/mode' || url.pathname === '/api/auto-delete' || url.pathname === '/api/torrents/filelist/session' || /^\/api\/(?:search-sessions\/[a-f0-9-]{36}|channel-captures\/(?:[a-f0-9-]{36}(?:\/status)?|batch))$/i.test(url.pathname)) && extensionOrigin) {
    response.writeHead(204).end();
    return;
  }

  if (request.method === 'GET' && await serveFrontendAsset(response, url.pathname, path.join(root, 'public'), url.searchParams)) return;

  if (await handleSearchRoute({ request, response, url, database, readBody,
    searchLibrary: options => searchLibrary(database, options), mediaDiscoveryPaused, localizeCachedImages, sendJson })) return;
  if (handleSavedLibraryRoute({ request, response, url,
    listLikedVideos: () => listLikedVideos(database), listKeptVideos: () => listKeptVideos(database),
    listHistory: () => listHistory(database), getStoredMediaPath, localizeCachedImages, sendJson })) return;
  if (handleHomeFeedRoute({ request, response, url,
    listHomeFeedVideos: () => listHomeFeedVideos(database, mediaDiscoveryPaused()), mediaDiscoveryPaused,
    isYahooFinanceLiveFeed, torrentMediaSource, torrentSubtitleTracks, getStoredMediaPath, sendJson })) return;
  if (await handleFilelistTorrentRoute({
    request, response, url, readBody, sendJson, dataDirectory, torrentInboxDirectory,
    database, getStoredMediaPath, torrentAcquisitionStatusPath, recordSystemAction, mediaDiscoveryPaused,
    scheduleFilelistMetadata: runFilelistMetadataQueue,
    sessionRequestAllowed: localExtensionRequest || localAppOriginRequest
  })) return;

  if (request.method === 'GET' && url.pathname === '/favicon.ico') {
    response.writeHead(200, { 'content-type': 'image/x-icon', 'cache-control': 'public, max-age=86400' });
    response.end(favicon);
    return;
  }
  if (request.method === 'GET' && url.pathname === '/vendor/vue.global.prod.js') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' });
    response.end(vueRuntime);
    return;
  }
  if (request.method === 'GET' && url.pathname === '/vendor/hls.min.js') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' });
    response.end(await readFile(path.join(root, 'public', 'vendor', 'hls.min.js')));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/app-router.js') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await readFile(path.join(root, 'public', 'app-router.js')));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/header-value-ticker.js') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await readFile(path.join(root, 'public', 'header-value-ticker.js')));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/background-traffic.js') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await readFile(path.join(root, 'public', 'background-traffic.js')));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/extension-acquisition.js') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await readFile(path.join(root, 'public', 'extension-acquisition.js')));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/__app/player-template') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await readFile(path.join(root, 'public', 'player.html')));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/image-placeholder.svg') {
    response.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' });
    response.end(imagePlaceholder);
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/auto-delete') {
    const savedSetting = database.prepare("SELECT updated_at AS updatedAt FROM app_settings WHERE setting_key = 'auto_delete_enabled'").get();
    sendJson(response, 200, { enabled: autoDeleteEnabled, updatedAt: savedSetting?.updatedAt || '', lifetimeHours: 24 });
    return;
  }
  if (request.method === 'POST' && url.pathname === '/api/auto-delete') {
    try {
      const body = await readBody(request);
      if (typeof body.enabled !== 'boolean') { sendJson(response, 400, { error: 'Auto-delete enabled must be true or false.' }); return; }
      if (typeof body.expectedUpdatedAt !== 'string') { sendJson(response, 428, { error: 'Refresh the Auto-delete setting before changing it.' }); return; }
      const now = new Date().toISOString();
      const nowMs = Date.parse(now);
      database.exec('BEGIN IMMEDIATE');
      try {
        const savedSetting = database.prepare("SELECT setting_value AS value, updated_at AS updatedAt FROM app_settings WHERE setting_key = 'auto_delete_enabled'").get();
        if ((savedSetting?.updatedAt || '') !== body.expectedUpdatedAt) {
          database.exec('ROLLBACK');
          sendJson(response, 409, { error: 'Auto-delete changed in another YourTube tab. The current setting has been refreshed.', enabled: savedSetting?.value === 'true', updatedAt: savedSetting?.updatedAt || '', lifetimeHours: 24 });
          return;
        }
        const readyMedia = database.prepare("SELECT video_id AS id, acquired_at AS acquiredAt, expires_at AS expiresAt, expiry_paused_ms AS pausedMs FROM downloads WHERE status = 'ready' AND origin <> 'media-folder'").all();
        const updateReadyExpiry = database.prepare("UPDATE downloads SET expires_at = ?, expiry_paused_ms = ? WHERE video_id = ? AND status = 'ready'");
        for (const media of readyMedia) {
          if (body.enabled) {
            let expiresAt = media.expiresAt;
            if (media.pausedMs !== null) expiresAt = new Date(nowMs + Math.max(0, media.pausedMs)).toISOString();
            else if (!expiresAt) expiresAt = expiryFromAcquisition(media.acquiredAt);
            updateReadyExpiry.run(expiresAt, null, media.id);
          } else {
            let pausedMs = media.pausedMs;
            if (media.expiresAt) {
              const expiryMs = Date.parse(media.expiresAt);
              const baseExpiryMs = Date.parse(expiryFromAcquisition(media.acquiredAt));
              const deadline = Number.isFinite(expiryMs) ? expiryMs : baseExpiryMs;
              pausedMs = Number.isFinite(deadline) ? Math.max(0, deadline - nowMs) : 0;
            }
            updateReadyExpiry.run('', pausedMs, media.id);
          }
        }
        database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES ('auto_delete_enabled', ?, ?)
          ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`)
          .run(String(body.enabled), now);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      autoDeleteEnabled = body.enabled;
      sendJson(response, 200, { enabled: autoDeleteEnabled, updatedAt: now, lifetimeHours: 24 });
    } catch {
      sendJson(response, 400, { error: 'Auto-delete setting could not be updated.' });
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/offline-preparation/comment-avatars') {
    try {
      const body = await readBody(request);
      if (typeof body.skip !== 'boolean') { sendJson(response, 400, { error: 'A skip preference is required.' }); return; }
      skipCommentAvatarPreparation = body.skip;
      persistAppSetting('skip_comment_avatar_preparation', skipCommentAvatarPreparation);
      if (skipCommentAvatarPreparation && offlinePreparation.phase === 'comment avatars' && ['queued', 'running'].includes(offlinePreparation.status)) {
        offlinePreparation.message = 'Skipping remaining comment-avatar downloads by your setting…';
      }
      sendJson(response, 200, { skipCommentAvatars: skipCommentAvatarPreparation, preparation: offlinePreparation });
    } catch { sendJson(response, 400, { error: 'Comment-avatar preference could not be updated.' }); }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/mode') {
    sendJson(response, 200, {
      mode: reportedNetworkMode(), preparation: offlinePreparation,
      skipCommentAvatars: skipCommentAvatarPreparation,
      internetAvailable: connectivityStatus.available, connectivityNotice,
      youtubeRateLimitedUntil: youtubeRateLimitUntil ? new Date(youtubeRateLimitUntil).toISOString() : ''
    });
    return;
  }
  if (request.method === 'POST' && url.pathname === '/api/mode') {
    try {
      const body = await readBody(request);
      if (!['online', 'offline'].includes(body.mode)) { sendJson(response, 400, { error: 'Mode must be online or offline.' }); return; }
      const requestGeneration = ++networkModeRequestGeneration;
      if (body.mode === 'online') {
        if (youtubeRateLimitIsActive()) {
          setExplicitOfflinePreference(false);
          setAutoOnlineAfterConnectivityLoss(true);
          connectivityNotice = youtubeRateLimitMessage();
          sendJson(response, 429, { error: connectivityNotice, mode: 'offline', preparation: offlinePreparation, internetAvailable: connectivityStatus.available, connectivityNotice, youtubeRateLimitedUntil: new Date(youtubeRateLimitUntil).toISOString() });
          return;
        }
        // An explicit Online choice owns this transition; the connectivity
        // monitor must not race it with an automatic reconnect.
        setExplicitOfflinePreference(false);
        setAutoOnlineAfterConnectivityLoss(false);
        const probeAvailable = await checkInternetConnectivity();
        if (requestGeneration !== networkModeRequestGeneration) {
          sendJson(response, 409, { mode: reportedNetworkMode(), preparation: offlinePreparation, internetAvailable: connectivityStatus.available, connectivityNotice });
          return;
        }
        if (!probeAvailable) {
          switchOfflineForConnectionLoss();
          sendJson(response, 503, { error: connectivityNotice, mode: 'offline', preparation: offlinePreparation, internetAvailable: false, connectivityNotice });
          return;
        }
        switchOnlineAfterConnectivityRestore(false);
        youtubeRateLimitResumePending = false;
        sendJson(response, 200, { mode: networkMode, preparation: offlinePreparation, internetAvailable: true, connectivityNotice, youtubeRateLimitedUntil: '' });
        return;
      }
      setExplicitOfflinePreference(true);
      setAutoOnlineAfterConnectivityLoss(false);
      noInternetFallback = false;
      connectivityNotice = '';
      if (networkMode === 'offline') { sendJson(response, 200, { mode: networkMode, preparation: offlinePreparation }); return; }
      if (body.immediate === true) {
        const preparationActive = offlinePreparationRequested || ['queued', 'running'].includes(offlinePreparation.status);
        if (!preparationActive) { sendJson(response, 409, { error: 'There is no Offline preparation to pause.', mode: reportedNetworkMode(), preparation: offlinePreparation }); return; }
        offlinePreparationRun += 1;
        offlinePreparationRequested = false;
        offlinePreparationPaused = true;
        offlinePreparationBackground = false;
        networkMode = 'offline';
        const phaseName = String(offlinePreparation.phase || 'local preparation');
        offlinePreparation = {
          ...offlinePreparation, status: 'paused',
          message: `Preparation paused during ${phaseName}. It will resume in the background the next time you switch YourTube Online.`
        };
        const now = new Date().toISOString();
        database.prepare("INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES ('network_mode', 'offline', ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'offline', updated_at = excluded.updated_at").run(now);
        setOfflinePreparationTarget('paused');
        saveOfflinePreparationCheckpoint(offlinePreparation);
        sendJson(response, 200, { mode: 'offline', preparation: offlinePreparation, internetAvailable: connectivityStatus.available, connectivityNotice: '' });
        return;
      }
      if (!offlinePreparationRequested) {
        if (offlinePreparationBackground) offlinePreparationRun += 1;
        offlinePreparationRequested = true;
        offlinePreparationPaused = false;
        offlinePreparationBackground = false;
        offlinePreparation = { status: 'queued', phase: 'downloads', completed: 0, total: jobs.size, message: 'Pausing queued download attempts…' };
        setOfflinePreparationTarget('offline');
        pauseRetryQueueForOffline();
        await pauseMetadataOnlyDownloads();
        if (requestGeneration !== networkModeRequestGeneration) {
          sendJson(response, 409, { mode: reportedNetworkMode(), preparation: offlinePreparation, internetAvailable: connectivityStatus.available, connectivityNotice });
          return;
        }
        await prepareOfflineCache();
      }
      sendJson(response, 202, { mode: reportedNetworkMode(), preparation: offlinePreparation, internetAvailable: connectivityStatus.available, connectivityNotice });
    } catch { sendJson(response, 400, { error: 'Request body must be valid JSON.' }); }
    return;
  }

  const cachedImageMatch = /^\/api\/images\/([a-f0-9]{64})$/.exec(url.pathname);
  if (request.method === 'GET' && cachedImageMatch) {
    const image = database.prepare('SELECT content_type AS contentType FROM cached_images WHERE image_key = ?').get(cachedImageMatch[1]);
    try {
      const filePath = findCachedImagePath(cachedImageMatch[1]);
      if (!filePath) { response.writeHead(404).end(); return; }
      const bytes = await readFile(filePath);
      response.writeHead(200, { 'content-type': imageContentTypeFromBytes(bytes, image?.contentType), 'cache-control': 'public, max-age=31536000, immutable', 'content-length': bytes.length });
      response.end(bytes);
    } catch { response.writeHead(404).end(); }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/remote-image') {
    const source = url.searchParams.get('src') || '';
    const requestedVideoId = url.searchParams.get('video_id') || '';
    const videoId = /^[A-Za-z0-9_-]{11}$/.test(requestedVideoId) && database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(requestedVideoId)
      ? requestedVideoId : '';
    let cached = videoId ? existingVideoThumbnail(videoId) : null;
    if (!cached && !isAllowedYoutubeImageSource(source) && !isAllowedExternalImageSource(source)
      && !isAllowedTvmazeImageSource(source) && !isAllowedFilelistImageSource(source)) { response.writeHead(400, { 'cache-control': 'no-store' }).end(); return; }
    if (!cached) cached = existingCachedImage(source);
    if (!cached && !isAllowedExternalImageSource(source) && !isAllowedTvmazeImageSource(source)
      && !isAllowedFilelistImageSource(source) && youtubeRateLimitIsActive()) {
      const retryAfter = Math.max(1, Math.ceil((youtubeRateLimitUntil - Date.now()) / 1000));
      response.writeHead(503, { 'cache-control': 'no-store', 'retry-after': String(retryAfter), 'x-yourtube-image-reason': 'youtube-rate-limit' }).end('YouTube image requests are temporarily paused after rate limiting.');
      return;
    }
    if (!cached && networkMode === 'offline') {
      response.writeHead(503, { 'cache-control': 'no-store', 'x-yourtube-image-reason': 'offline-cache-miss' })
        .end('This image is not present in the local library cache.');
      return;
    }
    if (!cached && !await cacheRemoteImage(source)) {
      let retry = remoteImageRetryAfter.get(source);
      if (videoId && retry?.status === 404) {
        for (const candidate of metadataThumbnailCandidates({ id: videoId, thumbnail: source })) {
          if (candidate === source) continue;
          let alternate = existingCachedImage(candidate);
          if (!alternate && await cacheRemoteImage(candidate)) alternate = existingCachedImage(candidate);
          if (!alternate) continue;
          rememberVideoThumbnail(videoId, candidate);
          updateVideoThumbnailCanonical.run(candidate, videoId, candidate);
          cached = existingVideoThumbnail(videoId) || alternate;
          break;
        }
      }
      if (!cached) {
        retry = remoteImageRetryAfter.get(source);
        if (videoId && retry?.status === 404) {
          try {
            const placeholder = await readFile(path.join(root, 'public', 'image-placeholder.svg'));
            response.writeHead(200, {
              'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600',
              'content-length': placeholder.length, 'x-yourtube-image-reason': 'thumbnail-unavailable'
            }).end(placeholder);
            return;
          } catch {}
        }
        const retryAfter = retry?.retryAt > Date.now() ? Math.max(1, Math.ceil((retry.retryAt - Date.now()) / 1000)) : 2;
        const reason = retry?.reason || 'image-fetch-unavailable';
        response.writeHead(retry?.status || 503, { 'cache-control': 'no-store', 'retry-after': String(retryAfter), 'x-yourtube-image-reason': reason.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 120) }).end(reason);
        return;
      }
    }
    // Once a video has a canonical local thumbnail, a stale source URL must not
    // trigger another network lookup or replace the image we already saved.
    if (!cached) cached = existingVideoThumbnail(videoId) || existingCachedImage(source);
    if (!cached) { response.writeHead(404, { 'cache-control': 'no-store' }).end(); return; }
    if (videoId && !existingVideoThumbnail(videoId)) rememberVideoThumbnail(videoId, source);
    try {
      const filePath = findCachedImagePath(cached.key);
      if (!filePath) { response.writeHead(404, { 'cache-control': 'no-store' }).end(); return; }
      const bytes = await readFile(filePath);
      const image = database.prepare('SELECT content_type AS contentType FROM cached_images WHERE image_key = ?').get(cached.key);
      response.writeHead(200, { 'content-type': imageContentTypeFromBytes(bytes, image?.contentType), 'cache-control': 'public, max-age=31536000, immutable', 'content-length': bytes.length });
      response.end(bytes);
    } catch { response.writeHead(404, { 'cache-control': 'no-store' }).end(); }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await versionFrontendDocument(await readFile(path.join(root, 'public', 'index.html'), 'utf8'), path.join(root, 'public')));
    return;
  }

  if (request.method === 'GET' && url.pathname === '/downloads') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await versionFrontendDocument(await readFile(path.join(root, 'public', 'index.html'), 'utf8'), path.join(root, 'public')));
    return;
  }

  if (request.method === 'GET' && url.pathname === '/home-cinema') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await versionFrontendDocument(await readFile(path.join(root, 'public', 'index.html'), 'utf8'), path.join(root, 'public')));
    return;
  }

  if (request.method === 'GET' && /^\/reconcile(?:\/[0-9a-f-]{36})?\/?$/i.test(url.pathname)) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await versionFrontendDocument(await readFile(path.join(root, 'public', 'index.html'), 'utf8'), path.join(root, 'public')));
    return;
  }

  const localChannelMatch = /^\/channel\/(.+)$/.exec(url.pathname);
  if (request.method === 'GET' && localChannelMatch) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await versionFrontendDocument(await readFile(path.join(root, 'public', 'index.html'), 'utf8'), path.join(root, 'public')));
    return;
  }

  const watchMatch = /^\/watch\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname);
  if (request.method === 'GET' && watchMatch) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await versionFrontendDocument(await readFile(path.join(root, 'public', 'index.html'), 'utf8'), path.join(root, 'public')));
    return;
  }

  const shortMatch = /^\/shorts\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname);
  if (request.method === 'GET' && shortMatch) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    response.end(await versionFrontendDocument(await readFile(path.join(root, 'public', 'index.html'), 'utf8'), path.join(root, 'public')));
    return;
  }

  const mediaMatch = /^\/media\/([A-Za-z0-9_-]{11})(?:\.(?:webm|mp4))?$/.exec(url.pathname);
  if (mediaMatch && ['GET', 'HEAD'].includes(request.method)) {
    await serveMedia(request, response, mediaMatch[1]);
    return;
  }

  const liveResourceMatch = /^\/api\/live-playback\/([a-f0-9-]{36})\/(manifest\.m3u8|resource\/([0-9]{1,8}))$/i.exec(url.pathname);
  if (liveResourceMatch && ['GET', 'HEAD'].includes(request.method)) {
    const session = livePlaybackSessions.get(liveResourceMatch[1]);
    if (!session) { sendJson(response, 404, { error: 'This live playback session has ended.' }); return; }
    if (mediaDiscoveryPaused()) {
      releaseLivePlaybackSession(liveResourceMatch[1], 'offline-mode');
      sendJson(response, 409, { error: 'Active live playback requires YourTube Online mode.', code: 'online_required' });
      return;
    }
    await proxyLivePlaybackResource(request, response, session, liveResourceMatch[3] || '');
    return;
  }

  const livePlaybackSessionMatch = /^\/api\/live-playback\/([a-f0-9-]{36})$/i.exec(url.pathname);
  if (livePlaybackSessionMatch && request.method === 'DELETE') {
    const requestedReason = String(url.searchParams.get('reason') || 'client-ended');
    const allowedReasons = new Set([
      'client-ended', 'pagehide', 'player-replaced', 'player-disposed', 'player-error',
      'automatic-reconnect-video-error', 'automatic-reconnect-playlist-ended',
      'automatic-reconnect-hls-fatal-error', 'automatic-reconnect-buffer-stalled',
      'automatic-reconnect-stream-attach'
    ]);
    const closeReason = allowedReasons.has(requestedReason) ? requestedReason : 'client-ended';
    const closed = releaseLivePlaybackSession(livePlaybackSessionMatch[1], closeReason);
    sendJson(response, closed ? 200 : 404, { closed });
    return;
  }

  const livePlaybackStartMatch = /^\/api\/live-playback\/([A-Za-z0-9_-]{11})$/i.exec(url.pathname);
  if (livePlaybackStartMatch && request.method === 'POST') {
    const id = livePlaybackStartMatch[1];
    if (mediaDiscoveryPaused()) {
      recordSystemAction({ actor: 'user', action: 'live.playback_rejected', entityType: 'video', entityId: id,
        outcome: 'rejected', reasonCode: 'online-required', sourceComponent: 'live-playback-resolver',
        ruleId: 'online-hls-live-session-v1', details: { networkMode: reportedNetworkMode() } });
      sendJson(response, 409, { code: 'online_required', error: 'Viewing an active broadcast requires YourTube Online mode.' });
      return;
    }
    if (!database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id)) {
      sendJson(response, 404, { code: 'video-not-found', error: 'This video is not in the YourTube library.' });
      return;
    }
    if (livePlaybackSessions.size >= 8) {
      sendJson(response, 429, { code: 'live-session-limit', error: 'YourTube already has eight active Live playback sessions. Close one and try again.' });
      return;
    }
    const externalSource = externalMediaSource(id);
    if (externalSource) {
      if (externalSource.provider !== 'yahoo' || !isYahooFinanceLiveFeed(externalSource)) {
        sendJson(response, 400, { code: 'unsupported-source', error: 'This external source is not a supported Live feed.' });
        return;
      }
      clearKnownLiveDownloadWork(id, { trigger: 'live-playback' });
      const token = randomUUID();
      const session = {
        token, videoId: id, provider: 'yahoo', manifestUrl: yahooFinanceLiveManifestUrl,
        audioManifestUrl: '', videoFormat: null, audioFormat: null, hlsLayout: 'muxed',
        headers: { referer: 'https://finance.yahoo.com/', origin: 'https://finance.yahoo.com' },
        resources: new Map(), resourceIds: new Map(), nextResourceId: 0,
        createdAt: Date.now(), lastAccessAt: Date.now(), lastProxyErrorAt: 0
      };
      livePlaybackSessions.set(token, session);
      const title = database.prepare('SELECT title FROM videos WHERE video_id = ?').get(id)?.title || 'Yahoo Finance Live';
      recordSystemAction({ actor: 'user', action: 'live.playback_session_started', entityType: 'video', entityId: id,
        outcome: 'started', sourceComponent: 'live-playback-resolver', ruleId: 'online-hls-live-session-v1',
        details: { provider: 'yahoo', liveStatus: 'is_live', hlsLayout: 'muxed', browserPlayback: true, credentialsUsed: false } });
      sendJson(response, 200, {
        live: true, liveStatus: 'is_live', title: String(title).slice(0, 500), sessionToken: token,
        manifestUrl: `/api/live-playback/${token}/manifest.m3u8`
      });
      return;
    }
    try {
      const info = await readYouTubeLiveInfo(id);
      if (mediaDiscoveryPaused()) {
        sendJson(response, 409, { code: 'online_required', error: 'YourTube switched Offline before the broadcast could start.' });
        return;
      }
      const liveStatus = String(info.live_status || '').toLowerCase();
      if (info.is_live !== true && liveStatus !== 'is_live') {
        // The card may have been captured while the broadcast was live. Once
        // yt-dlp confirms that it ended, clear that transient marker so its
        // ordinary VOD acquisition path is available again.
        saveVideoMetadataFromInfo(id, info);
        markLiveBroadcastEnded(id, liveStatus || 'not_live');
        recordSystemAction({ actor: 'user', action: 'live.playback_rejected', entityType: 'video', entityId: id,
          outcome: 'not-live', reasonCode: liveStatus || 'broadcast-ended', sourceComponent: 'live-playback-resolver',
          ruleId: 'online-hls-live-session-v1', details: { observedStatus: liveStatus || 'unknown' } });
        sendJson(response, 409, { code: 'not_live', liveStatus, error: 'This broadcast is no longer live. YourTube will open its regular video instead.' });
        return;
      }
      // Remove stale finite-download retries only after the upstream lookup
      // itself confirms this broadcast is still live. A Live stream is served
      // through the short-lived HLS session below, never the download queue.
      clearKnownLiveDownloadWork(id, { trigger: 'live-playback' });
      const protocol = String(info.protocol || '').toLowerCase();
      const selectedFormats = Array.isArray(info.requested_formats) ? info.requested_formats : [];
      const liveHlsFormat = format => String(format?.protocol || '').toLowerCase().startsWith('m3u8')
        && isAllowedYouTubeMediaUrl(format?.url);
      const videoFormat = selectedFormats.find(format => liveHlsFormat(format)
        && String(format.vcodec || '').toLowerCase() !== 'none');
      const audioFormat = selectedFormats.find(format => liveHlsFormat(format)
        && String(format.vcodec || '').toLowerCase() === 'none');
      const muxedManifestUrl = protocol.startsWith('m3u8') && isAllowedYouTubeMediaUrl(info.url) ? info.url : '';
      const hasPairedHls = Boolean(videoFormat && audioFormat);
      if (!muxedManifestUrl && !hasPairedHls) {
        recordSystemAction({ actor: 'user', action: 'live.playback_rejected', entityType: 'video', entityId: id,
          outcome: 'unsupported-format', reasonCode: 'hls-unavailable', sourceComponent: 'live-playback-resolver',
          ruleId: 'online-hls-live-session-v1', details: { protocol: protocol || 'unknown' } });
        sendJson(response, 503, { code: 'live_hls_unavailable', error: 'This broadcast is live, but YouTube did not offer a browser-playable HLS stream.' });
        return;
      }
      const allowedHeaders = new Set(['user-agent', 'accept', 'accept-language', 'referer', 'origin']);
      const upstreamHeaders = {};
      for (const [name, value] of Object.entries(info.http_headers || {})) {
        if (allowedHeaders.has(name.toLowerCase()) && typeof value === 'string' && value.length < 1000) upstreamHeaders[name] = value;
      }
      upstreamHeaders.referer ||= 'https://www.youtube.com/';
      upstreamHeaders.origin ||= 'https://www.youtube.com';
      const token = randomUUID();
      const session = {
        token, videoId: id, manifestUrl: muxedManifestUrl || videoFormat.url,
        audioManifestUrl: hasPairedHls ? audioFormat.url : '',
        videoFormat: hasPairedHls ? {
          width: Number(videoFormat.width) || 0, height: Number(videoFormat.height) || 0,
          tbr: Number(videoFormat.tbr) || 0, vcodec: String(videoFormat.vcodec || '')
        } : null,
        audioFormat: hasPairedHls ? {
          tbr: Number(audioFormat.tbr) || 0, acodec: String(audioFormat.acodec || '')
        } : null,
        hlsLayout: hasPairedHls ? 'separate-av' : 'muxed', headers: upstreamHeaders,
        resources: new Map(), resourceIds: new Map(), nextResourceId: 0,
        createdAt: Date.now(), lastAccessAt: Date.now(), lastProxyErrorAt: 0
      };
      livePlaybackSessions.set(token, session);
      recordSystemAction({ actor: 'user', action: 'live.playback_session_started', entityType: 'video', entityId: id,
        outcome: 'started', sourceComponent: 'live-playback-resolver', ruleId: 'online-hls-live-session-v1',
        details: { liveStatus, protocol, hlsLayout: session.hlsLayout, browserPlayback: true, credentialsUsed: false } });
      sendJson(response, 200, {
        live: true, liveStatus, title: String(info.title || '').slice(0, 500), sessionToken: token,
        manifestUrl: `/api/live-playback/${token}/manifest.m3u8`
      });
    } catch (error) {
      const reason = String(error.code || 'live-lookup-failed').slice(0, 100);
      recordSystemAction({ actor: 'user', action: 'live.playback_failed', entityType: 'video', entityId: id,
        outcome: 'failed', reasonCode: reason, sourceComponent: 'live-playback-resolver',
        ruleId: 'online-hls-live-session-v1', details: { error: sanitizeLedgerText(error.message, 300) } });
      sendJson(response, error.code === 'live_lookup_timeout' ? 504 : 502, {
        code: reason,
        error: error.code === 'live_recording_unavailable'
          ? 'YouTube has not made a public stream recording available for this Live-feed item. It may have ended, be scheduled, or be restricted to YouTube’s own player.'
          : error.code === 'live_hls_unavailable'
            ? 'This broadcast is live, but YouTube did not expose a browser-playable HLS stream to YourTube.'
            : 'YourTube could not verify the live broadcast. Check Online mode and try again.'
      });
    }
    return;
  }

  const provenanceMatch = /^\/api\/videos\/([A-Za-z0-9_-]{11})\/provenance$/.exec(url.pathname);
  if (request.method === 'GET' && provenanceMatch) {
    const id = provenanceMatch[1];
    if (!database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id)) {
      sendJson(response, 404, { error: 'Video metadata is not in the local library.' });
      return;
    }
    const sources = database.prepare(`SELECT source_type AS type, source_key AS key, source_label AS label,
        source_url AS url, first_seen AS firstSeen, last_seen AS lastSeen, observations
      FROM video_provenance WHERE video_id = ?
      ORDER BY last_seen DESC, length(source_key) DESC, source_type, source_key`).all(id);
    sendJson(response, 200, { id, sources });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/shorts') {
    if (shortsApiCache && Date.now() < shortsApiCacheExpiresAt) {
      sendJson(response, 200, shortsApiCache);
      return;
    }
    const rows = listShorts(database);
    shortsApiCache = rows.map(video => {
      video.keptLocal = video.keptLocalStatus ? {
        status: video.keptLocalStatus,
        sizeBytes: Number(video.keptLocalSizeBytes) || 0,
        copiedBytes: Number(video.keptLocalCopiedBytes) || 0,
        message: video.keptLocalMessage || '',
        updatedAt: video.keptLocalUpdatedAt || '',
        completedAt: video.keptLocalCompletedAt || ''
      } : null;
      delete video.keptLocalStatus;
      delete video.keptLocalSizeBytes;
      delete video.keptLocalCopiedBytes;
      delete video.keptLocalMessage;
      delete video.keptLocalUpdatedAt;
      delete video.keptLocalCompletedAt;
      video.downloaded = 0;
      if (video.downloadStatus === 'ready') {
        const mediaPath = getStoredMediaPath(video.id, 'short');
        if (mediaPath) {
          video.downloaded = 1;
          video.mediaExtension = path.extname(mediaPath).slice(1).toLowerCase();
        }
      }
      return video;
    });
    shortsApiCacheExpiresAt = Date.now() + 2500;
    sendJson(response, 200, shortsApiCache);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/shorts/download-batch') {
    if (networkMode !== 'online' || offlinePreparationRequested) {
      sendJson(response, 409, { error: 'Shorts downloads are available while YourTube is Online.', mode: reportedNetworkMode() });
      return;
    }
    const payload = await readBody(request);
    const requestedIds = Array.isArray(payload?.ids) ? payload.ids : [];
    if (!requestedIds.length || requestedIds.length > 5 || requestedIds.some(id => !/^[A-Za-z0-9_-]{11}$/.test(String(id || '')))) {
      sendJson(response, 400, { error: 'A Shorts download batch must contain between 1 and 5 valid video IDs.' });
      return;
    }
    const ids = [...new Set(requestedIds.map(String))];
    const queued = [];
    const already = [];
    const skipped = [];
    const now = new Date().toISOString();
    const getShort = database.prepare("SELECT 1 FROM videos WHERE video_id = ? AND kind = 'short'");
    const getRetry = database.prepare('SELECT status FROM download_retry_queue WHERE video_id = ?');
    const queueRetry = database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
      VALUES (?, 0, 'pending', ?, 'Queued from Shorts feed.', ?)
      ON CONFLICT(video_id) DO UPDATE SET status = 'pending', next_retry_at = excluded.next_retry_at,
        last_error = excluded.last_error, updated_at = excluded.updated_at
      WHERE download_retry_queue.status IN ('pending', 'waiting-live', 'running')`);
    for (const id of ids) {
      if (!getShort.get(id) || isAcquisitionExcluded(id)) { skipped.push({ id, reason: 'Short unavailable for acquisition.' }); continue; }
      if (getStoredMediaPath(id)) {
        try {
          // Shorts use the same integrity path as standard media. Re-hash an existing
          // local copy before declaring it ready; unchanged files reuse the saved
          // checksum without repeating the expensive full decode check.
          await verifyLocalMediaIntegrity(id);
          saveDownload(id, 'ready', '', 100, 'Ready to play');
          already.push(id);
        } catch (error) {
          await recordMediaIntegrityFailure(id, error);
          skipped.push({ id, reason: error.message || 'This Short failed its local integrity check.' });
        }
        continue;
      }
      if (jobs.has(id)) { already.push(id); continue; }
      const retry = getRetry.get(id);
      if (retry && ['paused', 'paused-offline', 'paused-limit', 'exhausted'].includes(retry.status)) {
        skipped.push({ id, reason: 'This Short is paused after a previous download attempt.' });
        continue;
      }
      queueRetry.run(id, now, now);
      saveDownload(id, 'queued', 'Queued from Shorts feed.', 0, 'Shorts batch queued');
      queued.push(id);
    }
    runDownloadRetries().catch(error => console.error('Shorts batch download queue:', error));
    sendJson(response, 202, { queued, already, skipped, batchSize: ids.length });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/homepage-layout') {
    const capture = database.prepare(`SELECT capture_id AS captureId, captured_at AS capturedAt
      FROM homepage_captures ORDER BY last_seen DESC, captured_at DESC, capture_id DESC LIMIT 1`).get();
    if (!capture) { sendJson(response, 200, { captureId: '', capturedAt: '', sections: [] }); return; }
    const sections = database.prepare(`SELECT section_key AS key, title, kind, topic, section_position AS position
      FROM homepage_sections WHERE capture_id = ? ORDER BY section_position, section_key`).all(capture.captureId);
    const placements = database.prepare(`SELECT section_key AS sectionKey, video_id AS id, position, mix_id AS mixId
      FROM homepage_placements WHERE capture_id = ? ORDER BY section_key, position, video_id`).all(capture.captureId);
    const placementsBySection = new Map();
    for (const placement of placements) {
      if (!placementsBySection.has(placement.sectionKey)) placementsBySection.set(placement.sectionKey, []);
      placementsBySection.get(placement.sectionKey).push({ id: placement.id, position: placement.position, mixId: placement.mixId });
    }
    sendJson(response, 200, {
      captureId: capture.captureId,
      capturedAt: capture.capturedAt,
      sections: sections.map(section => ({ ...section, placements: placementsBySection.get(section.key) || [] }))
    });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/live-feed') {
    const requestedOffset = Number.parseInt(url.searchParams.get('offset'), 10);
    const requestedLimit = Number.parseInt(url.searchParams.get('limit'), 10);
    const offset = Number.isInteger(requestedOffset) ? Math.max(0, Math.min(requestedOffset, 10000)) : 0;
    const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 48)) : 24;
    const downloadedOnly = mediaDiscoveryPaused() ? 1 : 0;
    const liveMembership = `(
      EXISTS (SELECT 1 FROM homepage_category_videos cv WHERE cv.video_id = v.video_id AND cv.category_key = 'live')
      OR EXISTS (SELECT 1 FROM channel_items ci WHERE ci.video_id = v.video_id AND ci.tab_key = 'streams')
      OR EXISTS (SELECT 1 FROM video_provenance vp WHERE vp.video_id = v.video_id AND
        ((vp.source_type = 'homepage-section' AND vp.source_key = 'category:live') OR
         (vp.source_type = 'channel' AND vp.source_key LIKE '%:streams')))
    )`;
    const total = database.prepare(`SELECT COUNT(*) AS count FROM videos v
      LEFT JOIN video_preferences pref ON pref.video_id = v.video_id
      LEFT JOIN blocked_channels blocked ON blocked.channel_key = lower(trim(v.channel))
      WHERE ${liveMembership} AND (? = 0 OR EXISTS (
        SELECT 1 FROM downloads d WHERE d.video_id = v.video_id AND d.status = 'ready'
      )) AND COALESCE(pref.not_interested, 0) = 0 AND blocked.channel_key IS NULL`).get(downloadedOnly).count;
    const videos = database.prepare(`SELECT v.video_id AS id, v.url, v.title, v.channel,
        v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, ${channelAvatarSelect('v')} AS avatar,
        v.duration, v.meta, v.kind, v.section, v.topic, v.published_at AS publishedAt,
        v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
        CASE WHEN d.video_id IS NULL THEN 0 ELSE 1 END AS downloaded,
        COALESCE(w.view_count, 0) AS viewCount, 1 AS isLiveFeed,
        CASE
          WHEN EXISTS (SELECT 1 FROM homepage_category_videos cv WHERE cv.video_id = v.video_id AND cv.category_key = 'live')
            AND EXISTS (SELECT 1 FROM channel_items ci WHERE ci.video_id = v.video_id AND ci.tab_key = 'streams')
            THEN 'From Homepage Live feed · Channel Live tab'
          WHEN EXISTS (SELECT 1 FROM homepage_category_videos cv WHERE cv.video_id = v.video_id AND cv.category_key = 'live')
            OR EXISTS (SELECT 1 FROM video_provenance vp WHERE vp.video_id = v.video_id AND vp.source_type = 'homepage-section' AND vp.source_key = 'category:live')
            THEN 'From Homepage Live feed'
          ELSE 'From Channel Live tab'
        END AS sourceLabel,
        MAX(v.last_seen,
          COALESCE((SELECT MAX(cv.last_seen) FROM homepage_category_videos cv WHERE cv.video_id = v.video_id AND cv.category_key = 'live'), ''),
          COALESCE((SELECT MAX(ci.added_at) FROM channel_items ci WHERE ci.video_id = v.video_id AND ci.tab_key = 'streams'), '')) AS sourceSeenAt
      FROM videos v LEFT JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
      LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_preferences pref ON pref.video_id = v.video_id
      LEFT JOIN blocked_channels blocked ON blocked.channel_key = lower(trim(v.channel))
      WHERE ${liveMembership} AND (? = 0 OR d.video_id IS NOT NULL)
        AND COALESCE(pref.not_interested, 0) = 0 AND blocked.channel_key IS NULL
      ORDER BY sourceSeenAt DESC, v.position ASC, v.video_id LIMIT ? OFFSET ?`).all(downloadedOnly, limit, offset);
    const availableVideos = videos.map(video => {
      if (!getStoredMediaPath(video.id, video.kind)) video.downloaded = 0;
      return video;
    }).filter(video => !downloadedOnly || Number(video.downloaded) === 1);
    sendJson(response, 200, { key: 'live', title: 'Live feed', videos: localizeCachedImages(availableVideos), offset, limit, total, hasMore: offset + videos.length < total });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/homepage-categories') {
    const rows = database.prepare(`SELECT c.category_key AS key, c.title, c.sort_position AS position,
        c.discovered_at AS discoveredAt, c.last_seen AS lastSeen, c.last_captured_at AS lastCapturedAt,
        (SELECT COUNT(*) FROM homepage_category_videos cv WHERE cv.category_key = c.category_key) AS videoCount
      FROM homepage_categories c WHERE c.last_seen = (SELECT MAX(last_seen) FROM homepage_categories)
      ORDER BY c.sort_position, c.title COLLATE NOCASE`).all();
    sendJson(response, 200, localizeCachedImages(rows));
    return;
  }

  const homepageCategoryVideosMatch = /^\/api\/homepage-categories\/([a-z0-9-]{1,70})\/videos$/i.exec(url.pathname);
  if (request.method === 'GET' && homepageCategoryVideosMatch) {
    const categoryKey = homepageCategoryVideosMatch[1].toLowerCase();
    const category = database.prepare('SELECT title FROM homepage_categories WHERE category_key = ?').get(categoryKey);
    if (!category) { sendJson(response, 200, { key: categoryKey, title: '', videos: [], offset: 0, limit: 24, hasMore: false, total: 0 }); return; }
    const requestedOffset = Number.parseInt(url.searchParams.get('offset'), 10);
    const requestedLimit = Number.parseInt(url.searchParams.get('limit'), 10);
    const offset = Number.isInteger(requestedOffset) ? Math.max(0, Math.min(requestedOffset, 10000)) : 0;
    const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 48)) : 24;
    const downloadedOnly = mediaDiscoveryPaused() ? 1 : 0;
    const total = database.prepare(`SELECT COUNT(*) AS count FROM homepage_category_videos cv
      LEFT JOIN downloads d ON d.video_id = cv.video_id AND d.status = 'ready'
      LEFT JOIN video_preferences pref ON pref.video_id = cv.video_id
      LEFT JOIN videos v ON v.video_id = cv.video_id
      LEFT JOIN blocked_channels blocked ON blocked.channel_key = lower(trim(v.channel))
      WHERE cv.category_key = ? AND (? = 0 OR d.video_id IS NOT NULL)
        AND COALESCE(pref.not_interested, 0) = 0 AND blocked.channel_key IS NULL`).get(categoryKey, downloadedOnly).count;
    const videos = database.prepare(`SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey,
        v.channel_url AS channelUrl, v.thumbnail, v.avatar, v.duration, v.meta, v.kind,
        v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
        cv.position, cv.last_seen AS seenAt, cv.last_seen AS sourceSeenAt,
        CASE WHEN d.video_id IS NULL THEN 0 ELSE 1 END AS downloaded, COALESCE(w.view_count, 0) AS viewCount,
        COALESCE(pref.not_interested, 0) AS notInterested, CASE WHEN blocked.channel_key IS NULL THEN 0 ELSE 1 END AS channelBlocked
      FROM homepage_category_videos cv JOIN videos v ON v.video_id = cv.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
      LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_preferences pref ON pref.video_id = v.video_id
      LEFT JOIN blocked_channels blocked ON blocked.channel_key = lower(trim(v.channel))
      WHERE cv.category_key = ? AND (? = 0 OR d.video_id IS NOT NULL)
        AND COALESCE(pref.not_interested, 0) = 0 AND blocked.channel_key IS NULL
      ORDER BY cv.last_seen DESC, cv.position, v.video_id LIMIT ? OFFSET ?`).all(categoryKey, downloadedOnly, limit, offset);
    sendJson(response, 200, { key: categoryKey, title: category.title, videos, offset, limit, total, hasMore: offset + videos.length < total });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/homepage-category-sync') {
    try {
      if (mediaDiscoveryPaused()) { sendJson(response, 409, { error: 'New media discovery is paused while YourTube is offline.', mode: reportedNetworkMode() }); return; }
      const parsed = await readBody(request);
      if (mediaDiscoveryPaused()) { sendJson(response, 409, { error: 'New media discovery is paused while YourTube is offline.', mode: reportedNetworkMode() }); return; }
      const captureId = String(parsed.captureId || '');
      const rawCategory = parsed.category || {};
      const categoryKey = String(rawCategory.key || '').toLowerCase();
      const title = String(rawCategory.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!/^[a-f0-9-]{36}$/i.test(captureId) || !/^[a-z0-9-]{1,70}$/.test(categoryKey) || !title) {
        sendJson(response, 400, { error: 'A valid capture ID and homepage category are required.' }); return;
      }
      const now = new Date().toISOString();
      const sortPosition = Math.max(0, Math.min(10000, Number.parseInt(rawCategory.position, 10) || 0));
      const incomingVideos = Array.isArray(parsed.videos) ? parsed.videos.slice(0, 24) : [];
      let acceptedVideos = 0;
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare(`INSERT INTO homepage_categories (category_key, title, sort_position, discovered_at, last_seen, last_captured_at)
          VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(category_key) DO UPDATE SET title = excluded.title,
          sort_position = excluded.sort_position, last_captured_at = excluded.last_captured_at`)
          .run(categoryKey, title, sortPosition, now, now, now);
        const insertCategoryVideo = database.prepare(`INSERT INTO homepage_category_videos
          (category_key, video_id, position, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(category_key, video_id) DO UPDATE SET position = excluded.position, last_seen = excluded.last_seen`);
        incomingVideos.forEach((raw, position) => {
          const video = cleanVideo(raw, position);
          if (!video) return;
          const extensionVersion = String(parsed.extensionVersion || '').trim().slice(0, 40) || 'unknown';
          recordExtensionDuration(extensionVersion, video, 'homepage-category', now);
          upsertVideo.run(video.id, video.url, video.title, video.channel, video.channelKey, video.channelUrl, video.thumbnail, video.avatar, video.duration, video.meta, video.kind, 'home', video.topic, position, now, now);
          saveVideoPublication(video.id, video);
          if (video.kind === 'short') isolateShortFromStandardFlows(video.id);
          database.prepare(`INSERT INTO video_provisions (video_id, category, first_seen, last_seen) VALUES (?, 'homepage', ?, ?)
            ON CONFLICT(video_id, category) DO UPDATE SET last_seen = excluded.last_seen`).run(video.id, now, now);
          recordVideoProvenance(video.id, raw.provenance, now, {
            sourceType: 'homepage-section', sourceKey: `category:${categoryKey}`,
            sourceLabel: `Homepage category · ${title}`, sourceUrl: 'https://www.youtube.com/'
          });
          insertCategoryVideo.run(categoryKey, video.id, position, now, now);
          acceptedVideos += 1;
        });
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      scheduleBackgroundDurationLookup();
      sendJson(response, 200, { captureId, categoryKey, acceptedVideos, complete: parsed.complete === true, mode: reportedNetworkMode() });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : String(error?.message || 'Homepage category data could not be saved.') });
    }
    return;
  }

  const channelApiMatch = /^\/api\/channels\/(.+)$/.exec(url.pathname);
  if (request.method === 'GET' && channelApiMatch) {
    let channelKey = '';
    try { channelKey = cleanChannelKey(decodeURIComponent(channelApiMatch[1])); } catch {}
    if (!channelKey) { sendJson(response, 400, { error: 'Invalid YouTube channel address.' }); return; }
    const tab = ['home', 'videos', 'shorts', 'streams', 'playlists', 'community'].includes(url.searchParams.get('tab')) ? url.searchParams.get('tab') : 'videos';
    const channel = database.prepare(`SELECT channel_key AS channelKey, channel_url AS channelUrl, name, description,
      avatar, banner, subscriber_count AS subscriberCount, video_count AS videoCount, updated_at AS updatedAt
      FROM channels WHERE channel_key = ?`).get(channelKey) || null;
    const videos = database.prepare(`
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl,
        v.thumbnail, v.avatar, v.duration, v.meta, v.kind, ci.position, ci.added_at AS seenAt, ci.added_at AS sourceSeenAt,
        v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
        CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS downloaded,
        COALESCE(w.view_count, 0) AS viewCount
      FROM channel_items ci JOIN videos v ON v.video_id = ci.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      WHERE ci.channel_key = ? AND ci.tab_key = ?
      ORDER BY ci.position, ci.added_at DESC, v.video_id
      LIMIT 500
    `).all(channelKey, tab);
    const sourceTabLabel = ({ home: 'Home', videos: 'Videos', shorts: 'Shorts', streams: 'Live', playlists: 'Playlists', community: 'Community' })[tab];
    for (const video of videos) video.sourceLabel = `From ${channelKey} · ${sourceTabLabel}`;
    const captureRows = database.prepare(`SELECT capture_id AS captureId, tab_key AS tab, status, phase, message,
        video_count AS videoCount, created_at AS createdAt, updated_at AS updatedAt
      FROM channel_captures c WHERE channel_key = ? AND NOT EXISTS (
        SELECT 1 FROM channel_captures newer WHERE newer.channel_key = c.channel_key
          AND newer.tab_key = c.tab_key AND newer.created_at > c.created_at
      ) ORDER BY tab_key`).all(channelKey);
    const captureNow = Date.now();
    const hasFreshActiveCapture = captureRows.some(item => ['opening', 'collecting'].includes(item.status) &&
      Number.isFinite(Date.parse(item.updatedAt || '')) && captureNow - Date.parse(item.updatedAt) <= backgroundCaptureStaleMs);
    const presentCapture = item => {
      if (!item) return item;
      const updatedAt = Date.parse(item.updatedAt || '');
      const ageMs = Number.isFinite(updatedAt) ? captureNow - updatedAt : 0;
      const staleActive = ['opening', 'collecting'].includes(item.status) && ageMs > backgroundCaptureStaleMs;
      const orphanedQueue = item.status === 'queued' && reportedNetworkMode() === 'online' && !hasFreshActiveCapture && ageMs > backgroundCaptureStaleMs;
      if (!staleActive && !orphanedQueue) return item;
      return {
        ...item,
        status: 'stale',
        phase: 'stalled',
        message: orphanedQueue
          ? 'This section has waited more than five minutes without an active channel capture. Saved videos remain available; revisit this channel if prefetch has stopped.'
          : 'No extension progress for five minutes. Captured videos remain saved; revisit this channel if capture has stopped.'
      };
    };
    const captures = captureRows.map(presentCapture);
    const captureId = String(url.searchParams.get('captureId') || '');
    const capture = presentCapture(/^[a-f0-9-]{36}$/i.test(captureId)
      ? database.prepare(`SELECT capture_id AS captureId, tab_key AS tab, status, phase, message,
          video_count AS videoCount, created_at AS createdAt, updated_at AS updatedAt
          FROM channel_captures WHERE capture_id = ? AND channel_key = ?`).get(captureId, channelKey) || null
      : database.prepare(`SELECT capture_id AS captureId, tab_key AS tab, status, phase, message,
          video_count AS videoCount, created_at AS createdAt, updated_at AS updatedAt
          FROM channel_captures WHERE channel_key = ? AND tab_key = ? ORDER BY created_at DESC LIMIT 1`).get(channelKey, tab) || null);
    sendJson(response, 200, { channel, tab, videos, capture, captures });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/channel-captures') {
    try {
      const body = await readBody(request);
      const channelKey = cleanChannelKey(body.channelKey);
      const captureId = String(body.captureId || '');
      const tab = ['home', 'videos', 'shorts', 'streams', 'playlists', 'community'].includes(body.tab) ? body.tab : 'videos';
      if (!channelKey || !/^[a-f0-9-]{36}$/i.test(captureId)) { sendJson(response, 400, { error: 'A valid channel and capture id are required.' }); return; }
      if (mediaDiscoveryPaused()) { sendJson(response, 409, { error: 'Channel capture requires Online mode.', mode: reportedNetworkMode() }); return; }
      const now = new Date().toISOString();
      const channelUrl = `https://www.youtube.com/${channelKey}`;
      database.prepare(`INSERT INTO channels (channel_key, channel_url, created_at, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(channel_key) DO UPDATE SET channel_url = excluded.channel_url, updated_at = excluded.updated_at`)
        .run(channelKey, channelUrl, now, now);
      database.prepare(`INSERT INTO channel_captures (capture_id, channel_key, tab_key, status, phase, video_count, created_at, updated_at)
        VALUES (?, ?, ?, 'opening', 'opening', 0, ?, ?)
        ON CONFLICT(capture_id) DO UPDATE SET channel_key = excluded.channel_key, tab_key = excluded.tab_key,
          status = 'opening', phase = 'opening', message = '', updated_at = excluded.updated_at`)
        .run(captureId, channelKey, tab, now, now);
      sendJson(response, 201, { captureId, channelKey, channelUrl, tab, status: 'opening', phase: 'opening', updatedAt: now });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Channel capture could not be started.' });
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/channel-captures/batch') {
    try {
      const body = await readBody(request);
      const channelKey = cleanChannelKey(body.channelKey);
      const requested = Array.isArray(body.captures) ? body.captures.slice(0, 6) : [];
      const allowedTabs = ['home', 'videos', 'shorts', 'streams', 'playlists', 'community'];
      const seenTabs = new Set();
      const captures = requested.map(item => {
        const tab = String(item?.tab || '');
        const captureId = String(item?.captureId || '');
        if (!allowedTabs.includes(tab) || seenTabs.has(tab) || !/^[a-f0-9-]{36}$/i.test(captureId)) return null;
        seenTabs.add(tab);
        return { tab, captureId };
      });
      if (!channelKey || !captures.length || captures.some(item => !item) || seenTabs.size !== allowedTabs.length) {
        sendJson(response, 400, { error: 'A channel and all six channel sections are required.' }); return;
      }
      if (mediaDiscoveryPaused()) { sendJson(response, 409, { error: 'Channel capture requires Online mode.', mode: reportedNetworkMode() }); return; }
      const now = new Date().toISOString();
      const activeSince = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const recentProgressSince = new Date(Date.now() - backgroundCaptureStaleMs).toISOString();
      const channelUrl = `https://www.youtube.com/${channelKey}`;
      database.prepare(`INSERT INTO channels (channel_key, channel_url, created_at, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(channel_key) DO UPDATE SET channel_url = excluded.channel_url, updated_at = excluded.updated_at`)
        .run(channelKey, channelUrl, now, now);
      const findActive = database.prepare(`SELECT capture_id AS captureId, tab_key AS tab, status, phase, message
        FROM channel_captures WHERE channel_key = ? AND tab_key = ? AND created_at >= ?
          AND (status = 'paused' OR (status = 'queued' AND updated_at >= ?)
            OR (status IN ('opening', 'collecting') AND updated_at >= ?))
        ORDER BY created_at DESC LIMIT 1`);
      const insert = database.prepare(`INSERT INTO channel_captures
        (capture_id, channel_key, tab_key, status, phase, video_count, message, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`);
      const result = captures.map((job, index) => {
        const active = findActive.get(channelKey, job.tab, activeSince, recentProgressSince, recentProgressSince);
        if (active) return { ...active, reused: true };
        const status = index === 0 ? 'opening' : 'queued';
        const phase = index === 0 ? 'opening' : 'prefetch';
        const message = index === 0 ? '' : 'Waiting for the current channel section to finish.';
        insert.run(job.captureId, channelKey, job.tab, status, phase, message, now, now);
        return { captureId: job.captureId, tab: job.tab, status, phase, message, reused: false };
      });
      sendJson(response, 201, { channelKey, channelUrl, captures: result });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Channel prefetch could not be started.' });
    }
    return;
  }

  const channelCaptureStatusMatch = /^\/api\/channel-captures\/([a-f0-9-]{36})\/status$/i.exec(url.pathname);
  if (request.method === 'POST' && channelCaptureStatusMatch && extensionOrigin) {
    try {
      const body = await readBody(request);
      const status = ['opening', 'collecting', 'queued', 'error', 'paused'].includes(body.status) ? body.status : '';
      if (!status) { sendJson(response, 400, { error: 'Invalid channel capture status.' }); return; }
      const phase = String(body.phase || status).slice(0, 40);
      const message = String(body.message || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
      const result = database.prepare(`UPDATE channel_captures SET status = ?, phase = ?, message = ?, updated_at = ? WHERE capture_id = ?`)
        .run(status, phase, message, new Date().toISOString(), channelCaptureStatusMatch[1]);
      if (!result.changes) { sendJson(response, 404, { error: 'Channel capture was not found.' }); return; }
      sendJson(response, 200, { captureId: channelCaptureStatusMatch[1], status, phase, message });
    } catch (error) {
      sendJson(response, error instanceof RangeError ? 413 : 400, { error: 'Channel capture status could not be saved.' });
    }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/subscriptions') {
    database.prepare(`
      UPDATE subscriptions
      SET avatar = COALESCE(
        (SELECT c.avatar FROM channels c
          WHERE trim(c.channel_key, '/') = trim(subscriptions.channel_key, '/') AND trim(c.avatar) <> '' LIMIT 1),
        (SELECT v.avatar FROM videos v
          WHERE trim(v.channel_key, '/') = trim(subscriptions.channel_key, '/') AND trim(v.avatar) <> ''
          ORDER BY v.last_seen DESC LIMIT 1)
      )
      WHERE trim(avatar) = '' AND (
        EXISTS (SELECT 1 FROM channels c
          WHERE trim(c.channel_key, '/') = trim(subscriptions.channel_key, '/') AND trim(c.avatar) <> '')
        OR EXISTS (SELECT 1 FROM videos v
          WHERE trim(v.channel_key, '/') = trim(subscriptions.channel_key, '/') AND trim(v.avatar) <> '')
      )
    `).run();
    const rows = database.prepare('SELECT channel_key AS key, name, avatar, position FROM subscriptions ORDER BY position').all();
    sendJson(response, 200, localizeCachedImages(rows));
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/queue') {
    const rows = database.prepare(`
      SELECT q.item_id AS itemId, q.position, q.added_at AS addedAt,
        q.source_playlist_id AS sourcePlaylistId, q.source_playlist_position AS sourcePlaylistPosition,
        v.video_id AS id, v.url, v.title, v.channel, v.thumbnail, v.avatar, v.duration, v.kind,
        COALESCE(p.current_time, 0) AS currentTime, COALESCE(p.duration, 0) AS progressDuration,
        COALESCE(p.completed, 0) AS completed,
        CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS downloaded
      FROM playback_queue q JOIN videos v ON v.video_id = q.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id
      LEFT JOIN video_progress p ON p.video_id = v.video_id
      WHERE v.kind <> 'short'
      ORDER BY q.position, q.item_id
    `).all();
    sendJson(response, 200, localizeCachedImages(rows));
    return;
  }

  if (request.method === 'PUT' && url.pathname === '/api/queue') {
    try {
      const body = await readBody(request);
      const playlistId = String(body.playlistId || '');
      const requestedItems = Array.isArray(body.items) ? body.items : [];
      if (!playlistId || requestedItems.length > 1000) {
        sendJson(response, 400, { error: 'A playlist and a valid set of local videos are required.' }); return;
      }
      const playlist = database.prepare('SELECT playlist_id AS id FROM playlists WHERE playlist_id = ?').get(playlistId);
      if (!playlist) { sendJson(response, 404, { error: 'Playlist not found.' }); return; }
      const seen = new Set();
      const items = [];
      for (const candidate of requestedItems) {
        const id = String(candidate?.videoId || '');
        const sourcePosition = Number.parseInt(candidate?.playlistPosition, 10);
        if (!/^[A-Za-z0-9_-]{11}$/.test(id) || seen.has(id) || !Number.isInteger(sourcePosition) || sourcePosition < 0) continue;
        seen.add(id);
        const video = database.prepare('SELECT kind FROM videos WHERE video_id = ?').get(id);
        if (!video || video.kind === 'short') continue;
        if (!database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(id) || !getStoredMediaPath(id)) continue;
        items.push({ id, sourcePosition });
      }
      if (!items.length) {
        sendJson(response, 409, { error: 'None of the selected playlist videos has a playable local copy. The current Up next queue was left unchanged.' }); return;
      }
      const addedAt = new Date().toISOString();
      const insert = database.prepare(`INSERT INTO playback_queue
        (video_id, position, added_at, source_playlist_id, source_playlist_position) VALUES (?, ?, ?, ?, ?)`);
      const queuedItems = [];
      database.exec('BEGIN IMMEDIATE');
      try {
        database.exec('DELETE FROM playback_queue');
        items.forEach((item, position) => {
          const result = insert.run(item.id, position, addedAt, playlistId, item.sourcePosition);
          queuedItems.push({ itemId: Number(result.lastInsertRowid), id: item.id, position, addedAt, sourcePlaylistId: playlistId, sourcePlaylistPosition: item.sourcePosition });
        });
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      sendJson(response, 200, { replaced: true, playlistId, queued: queuedItems.length, skipped: requestedItems.length - queuedItems.length, items: queuedItems });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Up next could not be replaced with this playlist.' });
    }
    return;
  }

  if (request.method === 'DELETE' && url.pathname === '/api/queue') {
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec('DELETE FROM playback_queue');
      database.exec('COMMIT');
      sendJson(response, 200, { cleared: true });
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/queue') {
    try {
      const body = await readBody(request);
      const videoId = String(body.videoId || '');
      const video = /^[A-Za-z0-9_-]{11}$/.test(videoId) ? database.prepare('SELECT kind FROM videos WHERE video_id = ?').get(videoId) : null;
      if (!video) {
        sendJson(response, 404, { error: 'Video not found in the local library.' }); return;
      }
      if (video.kind === 'short') { sendJson(response, 409, { error: 'Shorts stay in the Shorts feed and cannot be added to Up next.' }); return; }
      if (knownLiveBroadcast(videoId) && !getStoredMediaPath(videoId)) {
        sendJson(response, 409, {
          code: 'live_stream',
          error: 'Active Live broadcasts play online and are not added to the finite Up next queue.',
          watchUrl: `/watch/${encodeURIComponent(videoId)}`
        });
        return;
      }
      const existing = database.prepare('SELECT item_id AS itemId, position, added_at AS addedAt FROM playback_queue WHERE video_id = ? ORDER BY position, item_id LIMIT 1').get(videoId);
      if (existing) { sendJson(response, 200, { ...existing, alreadyQueued: true }); return; }
      const position = database.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM playback_queue').get().position;
      const addedAt = new Date().toISOString();
      const result = database.prepare('INSERT INTO playback_queue (video_id, position, added_at) VALUES (?, ?, ?)').run(videoId, position, addedAt);
      sendJson(response, 201, { itemId: Number(result.lastInsertRowid), position, addedAt });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Video could not be added to the queue.' });
    }
    return;
  }

  const queueStartMatch = /^\/api\/queue\/([0-9]{1,12})\/start$/.exec(url.pathname);
  if (request.method === 'POST' && queueStartMatch) {
    try {
      const itemId = Number(queueStartMatch[1]);
      const body = await readBody(request);
      const repeat = body.repeat === true;
      database.exec('BEGIN IMMEDIATE');
      try {
        const queuedItem = database.prepare(`SELECT q.video_id AS videoId, q.source_playlist_id AS sourcePlaylistId,
          q.source_playlist_position AS sourcePlaylistPosition, v.kind FROM playback_queue q
          JOIN videos v ON v.video_id = q.video_id WHERE q.item_id = ?`).get(itemId);
        if (!queuedItem) {
          database.exec('COMMIT');
          sendJson(response, 200, { consumed: false, requeued: false });
          return;
        }
        database.prepare('DELETE FROM playback_queue WHERE item_id = ?').run(itemId);
        if (queuedItem.kind === 'short') {
          database.exec('COMMIT');
          sendJson(response, 200, { consumed: false, requeued: false });
          return;
        }
        const remaining = database.prepare('SELECT item_id AS itemId FROM playback_queue ORDER BY position, item_id').all();
        const setPosition = database.prepare('UPDATE playback_queue SET position = ? WHERE item_id = ?');
        remaining.forEach((item, position) => setPosition.run(position, item.itemId));
        let nextItemId = null;
        if (repeat) {
          const addedAt = new Date().toISOString();
          const result = database.prepare(`INSERT INTO playback_queue
            (video_id, position, added_at, source_playlist_id, source_playlist_position) VALUES (?, ?, ?, ?, ?)`)
            .run(queuedItem.videoId, remaining.length, addedAt, queuedItem.sourcePlaylistId, queuedItem.sourcePlaylistPosition);
          nextItemId = Number(result.lastInsertRowid);
        }
        database.exec('COMMIT');
        sendJson(response, 200, { consumed: true, requeued: repeat, itemId: nextItemId });
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Could not start the queued video.' });
    }
    return;
  }

  const queueItemMatch = /^\/api\/queue\/([0-9]{1,12})$/.exec(url.pathname);
  if (request.method === 'DELETE' && queueItemMatch) {
    const itemId = Number(queueItemMatch[1]);
    database.exec('BEGIN IMMEDIATE');
    try {
      database.prepare('DELETE FROM playback_queue WHERE item_id = ?').run(itemId);
      const items = database.prepare('SELECT item_id AS id FROM playback_queue ORDER BY position, item_id').all();
      const setPosition = database.prepare('UPDATE playback_queue SET position = ? WHERE item_id = ?');
      items.forEach((item, position) => setPosition.run(position, item.id));
      database.exec('COMMIT');
    } catch (error) { database.exec('ROLLBACK'); throw error; }
    sendJson(response, 200, { removed: true });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/video-feedback') {
    try {
      const body = await readBody(request);
      const videoId = String(body.videoId || '');
      const action = String(body.action || '');
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(videoId)) {
        sendJson(response, 404, { error: 'Video not found in the local library.' }); return;
      }
      const now = new Date().toISOString();
      if (action === 'not-interested') {
        database.prepare(`INSERT INTO video_preferences (video_id, not_interested, updated_at) VALUES (?, 1, ?)
          ON CONFLICT(video_id) DO UPDATE SET not_interested = 1, updated_at = excluded.updated_at`).run(videoId, now);
        sendJson(response, 200, { saved: true, action });
        return;
      }
      if (action === 'like') {
        const liked = body.liked === true || body.liked === 1;
        database.prepare(`INSERT INTO video_preferences (video_id, liked, liked_at, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(video_id) DO UPDATE SET liked = excluded.liked, liked_at = excluded.liked_at, updated_at = excluded.updated_at`)
          .run(videoId, liked ? 1 : 0, liked ? now : '', now);
        shortsApiCache = null;
        shortsApiCacheExpiresAt = 0;
        invalidateHistoryOverviewCache();
        sendJson(response, 200, { saved: true, action, liked });
        return;
      }
      if (action === 'keep') {
        const kept = body.kept === true || body.kept === 1;
        database.prepare(`INSERT INTO video_preferences (video_id, kept, kept_at, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(video_id) DO UPDATE SET kept = excluded.kept, kept_at = excluded.kept_at, updated_at = excluded.updated_at`)
          .run(videoId, kept ? 1 : 0, kept ? now : '', now);
        const keptLocal = kept
          ? await enqueueKeptLocalCopy(videoId, { actor: 'user' })
          : await releaseKeptLocalCopy(videoId, { actor: 'user' });
        shortsApiCache = null;
        shortsApiCacheExpiresAt = 0;
        invalidateHistoryOverviewCache();
        sendJson(response, 200, { saved: true, action, kept, keptLocal });
        return;
      }
      if (action === 'dont-recommend-channel') {
        const author = database.prepare('SELECT channel FROM videos WHERE video_id = ?').get(videoId)?.channel || '';
        const channelName = cleanRepeatedLabel(author).slice(0, 200);
        const channelKey = channelName.toLowerCase();
        if (!channelKey || channelKey === 'channel unavailable') { sendJson(response, 409, { error: 'This video does not have a channel name to block.' }); return; }
        database.prepare(`INSERT INTO blocked_channels (channel_key, channel_name, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(channel_key) DO UPDATE SET channel_name = excluded.channel_name, updated_at = excluded.updated_at`).run(channelKey, channelName, now);
        sendJson(response, 200, { saved: true, action, channel: channelName });
        return;
      }
      sendJson(response, 400, { error: 'Unknown video feedback action.' });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Video feedback could not be saved.' });
    }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/daily-mix') {
    try {
      const dateParts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit'
      }).formatToParts(new Date());
      const dateKey = `${dateParts.find(part => part.type === 'year')?.value}-${dateParts.find(part => part.type === 'month')?.value}-${dateParts.find(part => part.type === 'day')?.value}`;
      const playlistId = `daily-mix-${dateKey}`;
      let playlist = database.prepare(`SELECT playlist_id AS id, title, source, kind, thumbnail, created_at AS createdAt, updated_at AS updatedAt
        FROM playlists WHERE playlist_id = ? AND kind = 'daily-mix'`).get(playlistId);

      if (!playlist) {
        const now = new Date().toISOString();
        const recentCutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
        const priorMixCutoff = new Date(Date.now() - 7 * 86_400_000).toISOString();
        const allowNewStubs = reportedNetworkMode() === 'online';
        const musicPattern = /\b(?:music|song|official audio|official music video|lyrics?|vevo|concert|live performance|album|single|remix|cover|acoustic|karaoke|instrumental|soundtrack|dj set|mix)\b/i;
        const styleRules = [
          ['rock', /\b(?:rock|metal|punk|grunge|alternative rock|hard rock|classic rock|indie rock|post[- ]rock)\b/i],
          ['metal', /\b(?:metal|heavy metal|thrash|death metal|black metal|metalcore|doom metal)\b/i],
          ['hip-hop', /\b(?:hip[- ]hop|rap|trap)\b/i],
          ['r-and-b', /\b(?:r\s*&\s*b|rnb|rhythm and blues)\b/i],
          ['soul', /\b(?:soul|neo[- ]soul|motown)\b/i],
          ['pop', /\b(?:pop|synth[- ]pop|electropop|dance[- ]pop)\b/i],
          ['electronic', /\b(?:electronic|techno|house|trance|drum and bass|dnb|ambient|electronica)\b/i],
          ['jazz', /\b(?:jazz|bebop|swing|big band)\b/i],
          ['classical', /\b(?:classical|orchestra|symphony|opera|baroque)\b/i],
          ['country', /\b(?:country|bluegrass|americana)\b/i],
          ['folk', /\b(?:folk|singer[- ]songwriter|traditional music)\b/i],
          ['reggae', /\b(?:reggae|dancehall|ska)\b/i],
          ['latin', /\b(?:latin|salsa|bachata|reggaeton|cumbia|bossa nova)\b/i]
        ];
        const styleTagsFor = value => styleRules.filter(([, pattern]) => pattern.test(String(value || ''))).map(([tag]) => tag);
        const ignoredTokens = new Set(['official', 'video', 'audio', 'music', 'song', 'songs', 'lyrics', 'lyric', 'vevo', 'live', 'album', 'single', 'remix', 'cover', 'acoustic', 'karaoke', 'instrumental', 'soundtrack', 'mix', 'full', 'hd', '4k', 'feat', 'featuring', 'with', 'from', 'the', 'and', 'for', 'you', 'that', 'this', 'version', 'visualizer', 'records', 'record', 'channel']);
        const normalizeArtist = value => String(value || '').toLowerCase().replace(/\b(?:official|vevo|records|recordings|music|topic)\b/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
        const artistFor = row => {
          const channelArtist = normalizeArtist(row.channel || row.channelKey);
          if (channelArtist && !['channel unavailable', 'youtube', 'unknown'].includes(channelArtist) && !/^uc[a-z0-9_-]{20,32}$/i.test(channelArtist.replaceAll(' ', ''))) return channelArtist;
          const titleParts = String(row.title || '').split(/\s[-–—|:]\s/).map(part => part.trim()).filter(Boolean);
          if (/^(?:mix|live|official|music)$/i.test(titleParts[0] || '')) titleParts.shift();
          return normalizeArtist(titleParts[0] || '');
        };
        const tokensFor = value => [...new Set((String(value || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []).filter(token => !ignoredTokens.has(token)))];
        const watchedRows = database.prepare(`
          SELECT v.title, v.channel, v.channel_key AS channelKey, v.topic, v.section, COALESCE(ch.description, '') AS channelDescription,
            COALESCE(w.view_count, 0) AS viewCount, COALESCE(p.current_time, 0) AS currentTime,
            COALESCE(p.duration, 0) AS progressDuration, COALESCE(p.completed, 0) AS completed,
            EXISTS (SELECT 1 FROM playlist_items i JOIN playlists pl ON pl.playlist_id = i.playlist_id
              WHERE i.video_id = v.video_id AND (pl.kind = 'mix' OR lower(pl.title) LIKE '%music%' OR lower(pl.title) LIKE 'mix -%')) AS inMusicPlaylist,
            COALESCE((SELECT group_concat(pl.title, ' ') FROM playlist_items i JOIN playlists pl ON pl.playlist_id = i.playlist_id WHERE i.video_id = v.video_id), '') AS playlistContext
          FROM videos v LEFT JOIN video_views w ON w.video_id = v.video_id
          LEFT JOIN video_progress p ON p.video_id = v.video_id
          LEFT JOIN video_preferences f ON f.video_id = v.video_id
          LEFT JOIN channels ch ON ch.channel_key = v.channel_key
          WHERE v.kind <> 'short' AND COALESCE(f.not_interested, 0) = 0
            AND (COALESCE(w.view_count, 0) > 0 OR COALESCE(p.current_time, 0) > 0 OR COALESCE(p.completed, 0) = 1)
        `).all();
        const artistAffinity = new Map();
        const tokenAffinity = new Map();
        const styleAffinity = new Map();
        for (const row of watchedRows) {
          const text = `${row.title || ''} ${row.channel || ''} ${row.topic || ''} ${row.section || ''} ${row.channelDescription || ''} ${row.playlistContext || ''}`;
          const styleTags = styleTagsFor(text);
          if (!row.inMusicPlaylist && !musicPattern.test(text) && !styleTags.length) continue;
          const ratio = Number(row.progressDuration) > 0 ? Math.min(1, Number(row.currentTime) / Number(row.progressDuration)) : 0;
          const starts = Math.min(6, Number(row.viewCount) || 0);
          const completionSignal = Number(row.completed) ? 2.4 : ratio >= 0.8 ? 1.8 : ratio >= 0.5 ? 1.05 : ratio >= 0.15 ? 0.45 : 0;
          const signal = completionSignal + starts * 0.18 * (completionSignal > 0 ? 1 : 0.15);
          if (signal <= 0.25) continue;
          const artist = artistFor(row);
          if (artist && artist !== 'channel unavailable') artistAffinity.set(artist, (artistAffinity.get(artist) || 0) + signal);
          for (const token of tokensFor(`${row.title || ''} ${row.channel || ''}`)) tokenAffinity.set(token, (tokenAffinity.get(token) || 0) + signal);
          for (const tag of styleTags) styleAffinity.set(tag, (styleAffinity.get(tag) || 0) + signal);
        }

        const candidates = database.prepare(`
          SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.thumbnail, v.avatar, v.duration,
            v.kind, v.section, v.topic, COALESCE(ch.description, '') AS channelDescription,
            COALESCE((SELECT MIN(vp.first_seen) FROM video_provisions vp WHERE vp.video_id = v.video_id), v.first_seen) AS acquiredAt,
            CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS downloaded,
            EXISTS (SELECT 1 FROM playlist_items i JOIN playlists pl ON pl.playlist_id = i.playlist_id
              WHERE i.video_id = v.video_id AND (pl.kind = 'mix' OR lower(pl.title) LIKE '%music%' OR lower(pl.title) LIKE 'mix -%')) AS inMusicPlaylist,
            COALESCE((SELECT group_concat(pl.title, ' ') FROM playlist_items i JOIN playlists pl ON pl.playlist_id = i.playlist_id WHERE i.video_id = v.video_id), '') AS playlistContext,
            COALESCE(w.view_count, 0) AS viewCount
          FROM videos v LEFT JOIN downloads d ON d.video_id = v.video_id
          LEFT JOIN video_views w ON w.video_id = v.video_id
          LEFT JOIN channels ch ON ch.channel_key = v.channel_key
          WHERE v.kind != 'short' AND v.duration != '' AND NOT EXISTS (SELECT 1 FROM acquisition_exclusions x WHERE x.video_id = v.video_id)
            AND NOT EXISTS (SELECT 1 FROM video_preferences f WHERE f.video_id = v.video_id AND f.not_interested = 1)
            AND NOT EXISTS (SELECT 1 FROM blocked_channels b WHERE lower(b.channel_key) = lower(v.channel_key) OR lower(b.channel_key) = lower(v.channel))
            AND (d.status = 'ready' OR (? = 1 AND COALESCE((SELECT MIN(vp.first_seen) FROM video_provisions vp WHERE vp.video_id = v.video_id), v.first_seen) >= ?))
        `).all(allowNewStubs ? 1 : 0, recentCutoff);
        const maxArtistAffinity = Math.max(0, ...artistAffinity.values());
        const maxTokenAffinity = Math.max(0, ...tokenAffinity.values());
        const maxStyleAffinity = Math.max(0, ...styleAffinity.values());
        const candidatesById = new Map();
        for (const candidate of candidates) {
          const text = `${candidate.title || ''} ${candidate.channel || ''} ${candidate.topic || ''} ${candidate.section || ''} ${candidate.channelDescription || ''} ${candidate.playlistContext || ''}`;
          const styleTags = styleTagsFor(text);
          if (!hasFiniteVideoDuration(candidate.duration) || !candidate.inMusicPlaylist && !musicPattern.test(text) && !styleTags.length) continue;
          const artist = artistFor(candidate);
          const tokens = tokensFor(`${candidate.title || ''} ${candidate.channel || ''}`);
          const artistScore = maxArtistAffinity && artist ? (artistAffinity.get(artist) || 0) / maxArtistAffinity : 0;
          const tokenScore = maxTokenAffinity && tokens.length
            ? tokens.reduce((sum, token) => sum + (tokenAffinity.get(token) || 0) / maxTokenAffinity, 0) / Math.sqrt(tokens.length)
            : 0;
          const styleScore = maxStyleAffinity && styleTags.length
            ? styleTags.reduce((sum, tag) => sum + (styleAffinity.get(tag) || 0) / maxStyleAffinity, 0) / Math.sqrt(styleTags.length)
            : 0;
          const ageDays = Math.max(0, (Date.now() - (Date.parse(candidate.acquiredAt) || Date.now())) / 86_400_000);
          const freshnessScore = Math.max(0, 1 - ageDays / 30);
          const stableNoise = parseInt(createHash('sha256').update(`${dateKey}:${candidate.id}`).digest('hex').slice(0, 8), 16) / 0xffffffff;
          candidate.artistKey = artist || candidate.id;
          candidate.baseScore = artistScore * 3.2 + Math.min(1.5, tokenScore) * 1.25 + Math.min(1.8, styleScore) * 1.9 + freshnessScore * 0.55 + (candidate.downloaded ? 0.22 : 0.35) + stableNoise * 0.18;
          candidatesById.set(candidate.id, candidate);
        }
        const priorMixItems = database.prepare(`SELECT pi.video_id AS id, COUNT(*) AS uses
          FROM playlist_items pi JOIN playlists p ON p.playlist_id = pi.playlist_id
          WHERE p.kind = 'daily-mix' AND p.created_at >= ? AND p.playlist_id != ? GROUP BY pi.video_id`).all(priorMixCutoff, playlistId);
        const recentUses = new Map(priorMixItems.map(row => [row.id, Number(row.uses) || 0]));
        const selected = [];
        const selectedIds = new Set();
        const artistUses = new Map();
        const targetLocal = Math.ceil(12 * 0.65);
        let localCount = 0;
        let stubCount = 0;
        const selectBest = pool => {
          let best = null;
          let bestScore = -Infinity;
          for (const candidate of pool) {
            if (selectedIds.has(candidate.id)) continue;
            const score = candidate.baseScore
              - (recentUses.get(candidate.id) || 0) * 1.05
              - (artistUses.get(candidate.artistKey) || 0) * 1.1;
            if (score > bestScore || score === bestScore && candidate.id < (best?.id || '\uffff')) {
              best = candidate;
              bestScore = score;
            }
          }
          return best;
        };
        while (selected.length < 12 && selected.length < candidatesById.size) {
          const localPool = [...candidatesById.values()].filter(candidate => candidate.downloaded && !selectedIds.has(candidate.id));
          const stubPool = [...candidatesById.values()].filter(candidate => !candidate.downloaded && !selectedIds.has(candidate.id));
          let choice = null;
          if (localCount < targetLocal && localPool.length) choice = selectBest(localPool);
          else if (stubCount < 12 - targetLocal && stubPool.length) choice = selectBest(stubPool);
          else choice = selectBest([...localPool, ...stubPool]);
          if (!choice) break;
          selected.push(choice);
          selectedIds.add(choice.id);
          if (choice.downloaded) localCount += 1; else stubCount += 1;
          artistUses.set(choice.artistKey, (artistUses.get(choice.artistKey) || 0) + 1);
        }

        if (selected.length) {
          database.exec('BEGIN IMMEDIATE');
          try {
            playlist = database.prepare(`SELECT playlist_id AS id, title, source, kind, thumbnail, created_at AS createdAt, updated_at AS updatedAt
              FROM playlists WHERE playlist_id = ? AND kind = 'daily-mix'`).get(playlistId);
            if (!playlist) {
              const title = `Your Daily Mix · ${dateKey}`;
              database.prepare(`INSERT INTO playlists (playlist_id, title, source, kind, thumbnail, declared_item_count, is_complete, created_at, updated_at)
                VALUES (?, ?, 'local', 'daily-mix', ?, ?, 1, ?, ?)`).run(playlistId, title, selected[0].thumbnail || '', selected.length, now, now);
              const insertItem = database.prepare(`INSERT INTO playlist_items (playlist_id, video_id, position, source_key, added_at)
                VALUES (?, ?, ?, ?, ?)`);
              selected.forEach((video, position) => insertItem.run(playlistId, video.id, position, `daily-mix:${dateKey}:${video.id}`, now));
              playlist = { id: playlistId, title, source: 'local', kind: 'daily-mix', thumbnail: selected[0].thumbnail || '', createdAt: now, updatedAt: now };
            }
            database.prepare(`DELETE FROM playlist_items WHERE playlist_id IN (
              SELECT playlist_id FROM playlists WHERE kind = 'daily-mix' AND playlist_id != ? AND created_at < ?
            )`).run(playlistId, new Date(Date.now() - 30 * 86_400_000).toISOString());
            database.prepare(`DELETE FROM playlists WHERE kind = 'daily-mix' AND playlist_id != ? AND created_at < ?`).run(playlistId, new Date(Date.now() - 30 * 86_400_000).toISOString());
            database.exec('COMMIT');
          } catch (error) { database.exec('ROLLBACK'); throw error; }
        }
      }

      if (!playlist) {
        sendJson(response, 200, { id: '', title: 'Your Daily Mix', kind: 'daily-mix', items: [], message: 'No eligible music videos are available yet.' });
        return;
      }
      const items = database.prepare(`
        SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl,
          v.thumbnail, v.avatar, v.duration, v.meta, v.kind, v.published_at AS publishedAt,
          v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
          i.item_id AS itemId, i.position, i.added_at AS addedAt, d.acquired_at AS acquiredAt,
          CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS downloaded,
          COALESCE(w.view_count, 0) AS viewCount
        FROM playlist_items i JOIN videos v ON v.video_id = i.video_id
        LEFT JOIN downloads d ON d.video_id = v.video_id LEFT JOIN video_views w ON w.video_id = v.video_id
        WHERE i.playlist_id = ? ORDER BY i.position ASC
      `).all(playlist.id);
      sendJson(response, 200, { ...playlist, items, declaredItemCount: items.length, isComplete: true, localCount: items.filter(item => item.downloaded).length, generatedFor: playlist.id.slice('daily-mix-'.length) });
    } catch (error) {
      console.error('[daily-mix] Could not create or read daily mix:', error);
      sendJson(response, 500, { error: 'Your Daily Mix could not be prepared.' });
    }
    return;
  }

  const normalizeSmartPlaylistRules = input => {
    const allowedSources = new Set(['all', 'youtube', 'yahoo']);
    const allowedSorts = new Set(['newest', 'most-viewed', 'recently-added']);
    const source = String(input?.source || 'all');
    const sort = String(input?.sort || 'newest');
    return {
      source: allowedSources.has(source) ? source : 'all',
      phrase: cleanRepeatedLabel(String(input?.phrase || '')).slice(0, 100),
      localOnly: input?.localOnly === true,
      unwatchedOnly: input?.unwatchedOnly === true,
      likedOnly: input?.likedOnly === true,
      sort: allowedSorts.has(sort) ? sort : 'newest',
      limit: Math.max(10, Math.min(100, Math.round(Number(input?.limit) || 50)))
    };
  };
  const readSmartPlaylistRules = raw => {
    try { return normalizeSmartPlaylistRules(JSON.parse(raw || '{}')); }
    catch { return normalizeSmartPlaylistRules({}); }
  };
  const smartPlaylistItems = inputRules => {
    const rules = normalizeSmartPlaylistRules(inputRules);
    const filters = ["v.kind <> 'short'", "COALESCE(x.provider, 'youtube') <> 'x'"];
    const params = [];
    if (rules.source !== 'all') { filters.push("COALESCE(x.provider, 'youtube') = ?"); params.push(rules.source); }
    const phraseTerms = rules.phrase.split(',').map(term => term.trim()).filter(Boolean).slice(0, 8);
    if (phraseTerms.length) {
      const fieldMatch = "(lower(v.title) LIKE ? ESCAPE '\\' OR lower(v.topic) LIKE ? ESCAPE '\\' OR lower(v.section) LIKE ? ESCAPE '\\' OR lower(v.channel) LIKE ? ESCAPE '\\')";
      filters.push(`(${phraseTerms.map(() => fieldMatch).join(' OR ')})`);
      for (const term of phraseTerms) {
        const escaped = term.toLowerCase().replace(/[\\%_]/g, value => `\\${value}`);
        const pattern = `%${escaped}%`;
        params.push(pattern, pattern, pattern, pattern);
      }
    }
    if (rules.localOnly) filters.push("EXISTS (SELECT 1 FROM downloads d WHERE d.video_id = v.video_id AND d.status = 'ready')");
    if (rules.unwatchedOnly) filters.push('COALESCE(w.view_count, 0) = 0 AND COALESCE(progress.completed, 0) = 0 AND COALESCE(progress.current_time, 0) < 1');
    if (rules.likedOnly) filters.push('COALESCE(pref.liked, 0) = 1');
    const orderBy = rules.sort === 'most-viewed'
      ? 'COALESCE(w.view_count, 0) DESC, v.first_seen DESC, v.video_id'
      : rules.sort === 'recently-added'
        ? 'v.first_seen DESC, v.video_id'
        : "CASE WHEN v.published_at <> '' THEN v.published_at ELSE v.first_seen END DESC, v.first_seen DESC, v.video_id";
    const candidateLimit = rules.localOnly ? 1000 : rules.limit;
    return database.prepare(`
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl,
        v.thumbnail, v.avatar, v.duration, v.meta, v.kind, v.published_at AS publishedAt,
        v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
        0 AS position,
        CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS downloaded,
        COALESCE(w.view_count, 0) AS viewCount, COALESCE(pref.liked, 0) AS liked
      FROM videos v
      LEFT JOIN external_media_sources x ON x.video_id = v.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_progress progress ON progress.video_id = v.video_id
      LEFT JOIN video_preferences pref ON pref.video_id = v.video_id
      WHERE ${filters.join(' AND ')}
      ORDER BY ${orderBy} LIMIT ?
    `).all(...params, candidateLimit)
      .filter(item => !rules.localOnly || Boolean(getStoredMediaPath(item.id, item.kind)))
      .slice(0, rules.limit)
      .map((item, index) => ({ ...item, itemId: `smart:${item.id}`, position: index }));
  };
  const resolveSmartPlaylistSnapshot = (playlistId, rules, requestedId = '') => {
    const now = Date.now();
    for (const [id, snapshot] of smartPlaylistSnapshots) if (snapshot.expiresAt <= now) smartPlaylistSnapshots.delete(id);
    const existing = requestedId ? smartPlaylistSnapshots.get(requestedId) : null;
    if (existing?.playlistId === playlistId && existing.expiresAt > now) return existing;
    const snapshot = { id: randomUUID().replaceAll('-', ''), playlistId, expiresAt: now + 6 * 60 * 60_000, items: smartPlaylistItems(rules) };
    smartPlaylistSnapshots.set(snapshot.id, snapshot);
    while (smartPlaylistSnapshots.size > 100) smartPlaylistSnapshots.delete(smartPlaylistSnapshots.keys().next().value);
    return snapshot;
  };

  const magicTimeZone = value => {
    const candidate = String(value || 'UTC').trim().slice(0, 80);
    try { new Intl.DateTimeFormat('en', { timeZone: candidate }); return candidate; }
    catch { return 'UTC'; }
  };
  const magicDateKey = (date, timeZone) => {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
    const part = type => parts.find(value => value.type === type)?.value || '';
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
  const magicZonedMidnight = (dateKey, timeZone) => {
    const [year, month, day] = dateKey.split('-').map(Number);
    const desired = Date.UTC(year, month - 1, day);
    let guess = desired;
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    });
    for (let attempt = 0; attempt < 4; attempt++) {
      const parts = formatter.formatToParts(new Date(guess));
      const part = type => Number(parts.find(value => value.type === type)?.value || 0);
      const represented = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
      const correction = desired - represented;
      guess += correction;
      if (!correction) break;
    }
    return new Date(guess);
  };
  const buildMagicPlaylists = (timeZone, localOnly) => {
    const now = Date.now();
    for (const [id, snapshot] of magicPlaylistSnapshots) if (snapshot.expiresAt <= now) magicPlaylistSnapshots.delete(id);
    const today = magicDateKey(new Date(now), timeZone);
    const cacheKey = `${timeZone}|${today}|${localOnly ? 'local' : 'online'}`;
    const cached = magicPlaylistResponseCache.get(cacheKey);
    if (cached?.expiresAt > now) return cached.playlists;

    const nextDate = new Date(`${today}T00:00:00.000Z`);
    nextDate.setUTCDate(nextDate.getUTCDate() + 1);
    const dayStart = magicZonedMidnight(today, timeZone).toISOString();
    const dayEnd = magicZonedMidnight(nextDate.toISOString().slice(0, 10), timeZone).toISOString();
    const recentStart = new Date(now - 7 * 86_400_000).toISOString();
    const rows = database.prepare(`
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl,
        v.thumbnail, v.avatar, v.duration, v.meta, v.kind, v.section, v.topic,
        v.first_seen AS firstSeen, v.last_seen AS lastSeen, v.published_at AS publishedAt,
        v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
        d.status AS downloadStatus, d.acquired_at AS acquiredAt,
        COALESCE(x.provider, 'youtube') AS provider, COALESCE(w.view_count, 0) AS viewCount,
        COALESCE(progress.current_time, 0) AS currentTime, COALESCE(progress.completed, 0) AS completed,
        COALESCE(progress.updated_at, w.updated_at, '') AS playedAt,
        COALESCE(pref.not_interested, 0) AS notInterested,
        CASE WHEN blocked.channel_key IS NULL THEN 0 ELSE 1 END AS channelBlocked
      FROM videos v
      LEFT JOIN downloads d ON d.video_id = v.video_id
      LEFT JOIN external_media_sources x ON x.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_progress progress ON progress.video_id = v.video_id
      LEFT JOIN video_preferences pref ON pref.video_id = v.video_id
      LEFT JOIN blocked_channels blocked ON blocked.channel_key = lower(trim(v.channel))
      WHERE v.kind <> 'short' AND COALESCE(x.provider, 'youtube') <> 'x'
      ORDER BY v.last_seen DESC, v.first_seen DESC
      LIMIT 12000
    `).all().filter(row => Number(row.notInterested) !== 1 && Number(row.channelBlocked) !== 1).map(row => {
      row.downloaded = row.downloadStatus === 'ready' && Boolean(getStoredMediaPath(row.id, row.kind));
      row.unwatched = Number(row.viewCount) === 0 && Number(row.completed) !== 1 && Number(row.currentTime) < 1;
      return row;
    });
    const byId = new Map(rows.map(row => [row.id, row]));
    const orderedItems = (candidates, seedIds = [], enforceLocal = localOnly, limit = 60) => {
      const unique = new Map();
      for (const row of candidates) {
        if (!row || row.kind === 'short' || (enforceLocal && !row.downloaded)) continue;
        unique.set(row.id, row);
      }
      const seedOrder = new Map(seedIds.map((id, index) => [id, index]));
      return [...unique.values()].sort((a, b) => {
        const aSeed = seedOrder.has(a.id) ? seedOrder.get(a.id) : Infinity;
        const bSeed = seedOrder.has(b.id) ? seedOrder.get(b.id) : Infinity;
        if (aSeed !== bSeed) return aSeed - bSeed;
        if (a.downloaded !== b.downloaded) return a.downloaded ? -1 : 1;
        if (a.unwatched !== b.unwatched) return a.unwatched ? -1 : 1;
        const aActivity = Date.parse(a.playedAt || a.acquiredAt || a.lastSeen || a.firstSeen || '') || 0;
        const bActivity = Date.parse(b.playedAt || b.acquiredAt || b.lastSeen || b.firstSeen || '') || 0;
        return bActivity - aActivity || b.id.localeCompare(a.id);
      }).slice(0, limit).map((row, position) => ({
        id: row.id, url: row.url, title: row.title, channel: row.channel, channelKey: row.channelKey,
        channelUrl: row.channelUrl, thumbnail: row.thumbnail, avatar: row.avatar, duration: row.duration,
        meta: row.meta, kind: row.kind, publishedAt: row.publishedAt,
        publishedAtPrecision: row.publishedAtPrecision, publishedAge: row.publishedAge,
        itemId: `magic:${position}:${row.id}`, position, downloaded: row.downloaded ? 1 : 0,
        viewCount: Number(row.viewCount) || 0, acquiredAt: row.acquiredAt || ''
      }));
    };
    const result = [];
    const makeMagic = ({ title, eyebrow, description, rows: matchingRows, seedIds = [], limit = 60 }) => {
      const items = orderedItems(matchingRows, seedIds, localOnly, limit);
      if (items.length < 3) return;
      const id = `magic-${randomUUID().replaceAll('-', '')}`;
      const snapshot = {
        id, snapshotId: id, title, eyebrow, description, source: 'local', kind: 'magic',
        thumbnail: items[0]?.thumbnail || '', declaredItemCount: items.length, isComplete: true,
        generatedAt: new Date().toISOString(), items, expiresAt: now + 6 * 60 * 60_000
      };
      magicPlaylistSnapshots.set(id, snapshot);
      result.push({ id, snapshotId: id, title, eyebrow, description, thumbnail: snapshot.thumbnail,
        count: items.length, firstVideoId: items[0].id, kind: 'magic' });
    };

    // A daily source cohort gives a one-click replay of today's saved media from each provider.
    const dailyDownloads = database.prepare(`
      SELECT v.video_id AS id, COALESCE(x.provider, 'youtube') AS provider
      FROM downloads d JOIN videos v ON v.video_id = d.video_id
      LEFT JOIN external_media_sources x ON x.video_id = v.video_id
      WHERE d.status = 'ready' AND d.acquired_at >= ? AND d.acquired_at < ?
        AND v.kind <> 'short' AND COALESCE(x.provider, 'youtube') <> 'x'
      ORDER BY d.acquired_at DESC, v.video_id
    `).all(dayStart, dayEnd).map(item => byId.get(item.id)).filter(row => row?.downloaded);
    const sourceNames = { yahoo: 'Yahoo Finance', youtube: 'YouTube' };
    for (const provider of ['yahoo', 'youtube']) {
      const cohort = dailyDownloads.filter(row => row.provider === provider);
      if (cohort.length >= 3) makeMagic({ title: `${sourceNames[provider]} · Today`, eyebrow: 'Today’s downloads', description: 'Everything saved from this source today.', rows: cohort, seedIds: cohort.map(row => row.id), limit: 100 });
    }

    // Repeated named terms in recent, locally saved and still-unwatched videos seed entity mixes.
    const recentUnwatchedDownloads = rows.filter(row => row.downloaded && row.unwatched && Date.parse(row.acquiredAt || '') >= now - 7 * 86_400_000);
    const ignoredEntityWords = new Set(['THE', 'THIS', 'THAT', 'THESE', 'THOSE', 'WHAT', 'WHEN', 'WHERE', 'WHY', 'HOW', 'WHO', 'WATCH', 'VIDEO', 'NEW', 'LIVE', 'JUST', 'HERE', 'AFTER', 'BEFORE', 'WITH', 'FROM', 'YOUR', 'HIS', 'HER', 'THEIR', 'ABOUT', 'INTO', 'OVER', 'UNDER', 'MORE', 'MOST', 'EVERY', 'NEVER', 'FIRST', 'LAST', 'TODAY', 'YESTERDAY', 'EXCLUSIVE', 'BREAKING', 'UPDATE', 'OFFICIAL', 'FULL', 'EPISODE', 'PART', 'SHORTS', 'CEO', 'NEWS', 'MUST', 'WILL', 'SAYS', 'SAID', 'CAN', 'GET', 'GOT', 'WHY', 'ARE', 'ALL']);
    const entitySeedGroups = new Map();
    for (const row of recentUnwatchedDownloads) {
      const candidates = new Set((String(row.title || '').match(/\b[A-Z][A-Za-z0-9&.'’-]{2,}|\b[A-Z]{2,}\b/g) || [])
        .map(value => value.replace(/[’'.-]+$/g, '').trim())
        .filter(value => value.length >= 2 && !ignoredEntityWords.has(value.toUpperCase())));
      for (const raw of candidates) {
        const key = raw.toLocaleLowerCase();
        const group = entitySeedGroups.get(key) || { raw, rows: [] };
        group.rows.push(row);
        entitySeedGroups.set(key, group);
      }
    }
    const entityCandidates = [...entitySeedGroups.entries()]
      .filter(([, group]) => group.rows.length >= 2)
      .sort((a, b) => b[1].rows.length - a[1].rows.length || a[0].localeCompare(b[0]))
      .slice(0, 12);
    const entityStopWords = new Set(['finance', 'market', 'markets', 'stock', 'stocks', 'shares', 'video', 'interview', 'today', 'live', 'news', 'update', 'explained', 'analysis', 'report', 'why', 'what', 'how', 'the', 'with', 'from', 'about']);
    const escapedTerm = term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const [key, group] of entityCandidates) {
      if (entityStopWords.has(key) || result.filter(item => item.eyebrow === 'A topic from your recent downloads').length >= 3) continue;
      const expression = new RegExp(`(^|[^a-z0-9])${escapedTerm(key)}([^a-z0-9]|$)`, 'i');
      const matchingRows = rows.filter(row => expression.test(`${row.title || ''} ${row.topic || ''} ${row.section || ''} ${row.channel || ''}`));
      const label = group.raw.toUpperCase() === group.raw && group.raw.length > 3
        ? `${group.raw[0]}${group.raw.slice(1).toLocaleLowerCase()}` : group.raw;
      makeMagic({ title: label, eyebrow: 'A topic from your recent downloads', description: 'Your unplayed downloads, related viewing history, and matching stubs.', rows: matchingRows, seedIds: group.rows.map(row => row.id), limit: 60 });
    }

    // Recent stub themes are inferred only from repeated stored topic labels or repeated title phrases.
    const recentStubs = rows.filter(row => !row.downloaded && row.unwatched && Date.parse(row.lastSeen || row.firstSeen || '') >= Date.parse(recentStart));
    const themeGroups = new Map();
    const themeStopWords = new Set(['about', 'after', 'again', 'against', 'also', 'and', 'are', 'because', 'been', 'before', 'being', 'between', 'but', 'can', 'could', 'does', 'doing', 'during', 'for', 'first', 'from', 'has', 'have', 'having', 'here', 'how', 'into', 'its', 'just', 'more', 'most', 'not', 'now', 'off', 'other', 'our', 'out', 'over', 'said', 'says', 'should', 'some', 'than', 'that', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'under', 'very', 'was', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'why', 'will', 'with', 'would', 'you', 'your', 'watch', 'video', 'videos', 'live', 'latest', 'today', 'official', 'episode', 'full', 'part', 'shorts', 'news', 'update']);
    const addThemeTerm = (key, label, row, field = 'phrase') => {
      if (!key || key.split(' ').some(word => themeStopWords.has(word)) || (key.length < 3 && !['ai', 'uk', 'eu'].includes(key))) return;
      const group = themeGroups.get(key) || { key, label, rows: [], field };
      if (!group.rows.some(item => item.id === row.id)) group.rows.push(row);
      themeGroups.set(key, group);
    };
    for (const row of recentStubs) {
      const storedTopic = cleanRepeatedLabel(String(row.topic || '')).trim();
      if (storedTopic && !['other', 'unknown', 'general'].includes(storedTopic.toLowerCase())) addThemeTerm(storedTopic.toLowerCase(), storedTopic, row, 'topic');
      const tokens = String(row.title || '').toLocaleLowerCase().match(/[a-z0-9]+/g) || [];
      const terms = new Set();
      for (const width of [2, 3]) {
        for (let index = 0; index <= tokens.length - width; index++) {
          const phrase = tokens.slice(index, index + width);
          if (phrase.some(token => themeStopWords.has(token) || (token.length < 3 && !['ai', 'uk', 'eu'].includes(token)))) continue;
          terms.add(phrase.join(' '));
        }
      }
      for (const term of terms) {
        const label = term.split(' ').map(word => ({ ai: 'AI', uk: 'UK', eu: 'EU', us: 'US', openai: 'OpenAI', nvidia: 'Nvidia' }[word] || `${word[0]?.toUpperCase() || ''}${word.slice(1)}`)).join(' ');
        addThemeTerm(term, label, row);
      }
    }
    const theme = [...themeGroups.values()]
      .filter(group => group.rows.length >= 4 && (group.field === 'topic' || group.key.includes(' ')) && new Set(group.rows.map(row => row.channelKey || row.channel || row.id)).size >= 2)
      .sort((a, b) => b.rows.length - a.rows.length || (b.key.includes(' ') ? 1 : 0) - (a.key.includes(' ') ? 1 : 0) || a.key.localeCompare(b.key))[0];
    if (theme) {
      const matchingRows = theme.field === 'topic'
        ? rows.filter(row => String(row.topic || '').trim().toLocaleLowerCase() === theme.key)
        : rows.filter(row => new RegExp(`(^|[^a-z0-9])${escapedTerm(theme.key)}([^a-z0-9]|$)`, 'i').test(`${row.title || ''} ${row.topic || ''} ${row.section || ''}`));
      makeMagic({ title: `Emerging theme · ${theme.label}`, eyebrow: 'Repeated across recent stubs', description: 'A recurring topic from newly collected stubs, joined with matching history and saved videos.', rows: matchingRows, seedIds: theme.rows.map(row => row.id), limit: 60 });
    }

    const responseItems = result.map(item => {
      const snapshot = magicPlaylistSnapshots.get(item.id);
      if (snapshot) item.firstVideoId = snapshot.items[0]?.id || '';
      return item;
    });
    magicPlaylistResponseCache.set(cacheKey, { playlists: responseItems, expiresAt: now + 20_000 });
    while (magicPlaylistResponseCache.size > 12) magicPlaylistResponseCache.delete(magicPlaylistResponseCache.keys().next().value);
    while (magicPlaylistSnapshots.size > 120) magicPlaylistSnapshots.delete(magicPlaylistSnapshots.keys().next().value);
    return responseItems;
  };

  if (request.method === 'GET' && url.pathname === '/api/magic-playlists') {
    const timeZone = magicTimeZone(url.searchParams.get('timezone'));
    const localOnly = url.searchParams.get('local') === '1';
    sendJson(response, 200, localizeCachedImages(buildMagicPlaylists(timeZone, localOnly)));
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/playlists') {
    const rows = database.prepare(`
      SELECT p.playlist_id AS id, p.title, p.source, p.kind, p.source_url AS sourceUrl, p.channel,
        p.thumbnail, p.rules_json AS rulesJson, p.declared_item_count AS declaredItemCount, p.is_complete AS isComplete,
        p.created_at AS createdAt, p.updated_at AS updatedAt,
        (SELECT COUNT(*) FROM playlist_items i JOIN videos v ON v.video_id = i.video_id
          WHERE i.playlist_id = p.playlist_id AND v.kind <> 'short') AS capturedCount
      FROM playlists p WHERE p.kind <> 'download-group'
      ORDER BY CASE p.source WHEN 'local' THEN 0 ELSE 1 END, p.updated_at DESC, p.title COLLATE NOCASE
    `).all();
    sendJson(response, 200, rows.map(row => {
      const { rulesJson, ...publicRow } = row;
      if (row.kind !== 'smart') return publicRow;
      const rules = readSmartPlaylistRules(row.rulesJson);
      const items = smartPlaylistItems(rules);
      return { ...publicRow, rules, capturedCount: items.length, generatedCount: items.length, declaredItemCount: items.length };
    }));
    return;
  }

  const playlistActionMatch = /^\/api\/playlists\/([A-Za-z0-9_-]{1,160})\/(duplicate|redownload)$/.exec(url.pathname);
  if (request.method === 'POST' && playlistActionMatch) {
    const [, playlistId, action] = playlistActionMatch;
    const playlist = database.prepare(`SELECT playlist_id AS id, title, source, kind, thumbnail, rules_json AS rulesJson,
      declared_item_count AS declaredItemCount, is_complete AS isComplete FROM playlists WHERE playlist_id = ?`).get(playlistId);
    if (!playlist) { sendJson(response, 404, { error: 'Playlist not found.' }); return; }
    const items = playlist.kind === 'smart'
      ? smartPlaylistItems(readSmartPlaylistRules(playlist.rulesJson)).map(item => ({ id: item.id, thumbnail: item.thumbnail }))
      : database.prepare(`SELECT i.video_id AS id, v.thumbnail
      FROM playlist_items i LEFT JOIN videos v ON v.video_id = i.video_id
      WHERE i.playlist_id = ? AND COALESCE(v.kind, 'normal') <> 'short'
      ORDER BY i.position, i.added_at, i.item_id`).all(playlistId);

    if (action === 'duplicate') {
      const id = randomUUID().replaceAll('-', '');
      const now = new Date().toISOString();
      const cover = playlist.thumbnail || items.find(item => item.thumbnail)?.thumbnail || '';
      let title = '';
      database.exec('BEGIN IMMEDIATE');
      try {
        let suffix = 2;
        title = `${playlist.title} (${suffix})`;
        const titleExists = database.prepare("SELECT 1 FROM playlists WHERE source = 'local' AND title = ? COLLATE NOCASE LIMIT 1");
        while (titleExists.get(title)) title = `${playlist.title} (${++suffix})`;
        if (playlist.kind === 'smart') {
          database.prepare(`INSERT INTO playlists (playlist_id, title, source, kind, thumbnail, rules_json,
            declared_item_count, is_complete, created_at, updated_at)
            VALUES (?, ?, 'local', 'smart', ?, ?, ?, 1, ?, ?)`).run(id, title, cover, playlist.rulesJson || '{}', items.length, now, now);
        } else {
          database.prepare(`INSERT INTO playlists (playlist_id, title, source, kind, thumbnail,
            declared_item_count, is_complete, created_at, updated_at)
            VALUES (?, ?, 'local', 'manual', ?, ?, 1, ?, ?)`).run(id, title, cover, items.length, now, now);
          const insertItem = database.prepare(`INSERT INTO playlist_items (playlist_id, video_id, position, source_key, added_at)
            VALUES (?, ?, ?, ?, ?)`);
          items.forEach((item, position) => insertItem.run(id, item.id, position, `duplicate:${randomUUID()}`, now));
        }
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        console.error('[playlist] Could not duplicate playlist:', error);
        sendJson(response, 500, { error: 'This playlist could not be duplicated.' });
        return;
      }
      sendJson(response, 201, { id, title, source: 'local', kind: playlist.kind === 'smart' ? 'smart' : 'manual', thumbnail: cover,
        capturedCount: items.length, declaredItemCount: items.length, isComplete: true, createdAt: now, updatedAt: now });
      return;
    }

    if (networkMode !== 'online' || offlinePreparationRequested) {
      sendJson(response, 409, { error: 'Go Online before queuing playlist downloads.', mode: reportedNetworkMode() });
      return;
    }
    const now = new Date().toISOString();
    const enqueue = database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
      VALUES (?, 0, 'pending', ?, 'Queued from playlist', ?)
      ON CONFLICT(video_id) DO UPDATE SET attempts = 0, status = 'pending', next_retry_at = excluded.next_retry_at,
        last_error = excluded.last_error, updated_at = excluded.updated_at`);
    const enqueuePlaylistItem = database.prepare(`INSERT OR IGNORE INTO playlist_download_queue (video_id, playlist_id, queued_at)
      VALUES (?, ?, ?)`);
    let queued = 0;
    let alreadyLocal = 0;
    let alreadyQueued = 0;
    let paused = 0;
    let skipped = 0;
    const seen = new Set();
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const item of items) {
        const id = String(item.id || '');
        if (!/^[A-Za-z0-9_-]{11}$/.test(id) || seen.has(id)) { skipped += 1; continue; }
        seen.add(id);
        if (getStoredMediaPath(id)) { alreadyLocal += 1; continue; }
        if (isAcquisitionExcluded(id)) { skipped += 1; continue; }
        if (jobs.has(id)) { alreadyQueued += 1; continue; }
        const retry = database.prepare('SELECT status FROM download_retry_queue WHERE video_id = ?').get(id);
        if (retry && ['pending', 'running', 'waiting-live'].includes(retry.status)) { alreadyQueued += 1; continue; }
        if (retry?.status === 'paused-limit' && areDownloadProtectionsActive()) { paused += 1; continue; }
        const video = database.prepare('SELECT kind FROM videos WHERE video_id = ?').get(id);
        if (!video || video.kind === 'short') { skipped += 1; continue; }
        enqueue.run(id, now, now);
        enqueuePlaylistItem.run(id, playlistId, now);
        saveDownload(id, 'error', 'Queued from playlist.', 0, 'Queued for download');
        queued += 1;
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      console.error('[playlist] Could not queue playlist downloads:', error);
      sendJson(response, 500, { error: 'Playlist downloads could not be queued.' });
      return;
    }
    sendJson(response, 202, { playlistId, queued, alreadyLocal, alreadyQueued, paused, skipped,
      captureIncomplete: playlist.source === 'youtube' && !Boolean(playlist.isComplete), total: items.length });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/playlists') {
    try {
      const body = await readBody(request);
      const title = cleanRepeatedLabel(body.title).slice(0, 120);
      if (!title) { sendJson(response, 400, { error: 'Enter a playlist name.' }); return; }
      if (body.kind === 'smart') {
        const rules = normalizeSmartPlaylistRules(body.rules);
        const items = smartPlaylistItems(rules);
        const id = randomUUID().replaceAll('-', '');
        const now = new Date().toISOString();
        database.prepare(`INSERT INTO playlists (playlist_id, title, source, kind, thumbnail, rules_json,
          declared_item_count, is_complete, created_at, updated_at)
          VALUES (?, ?, 'local', 'smart', ?, ?, ?, 1, ?, ?)`).run(
          id, title, items[0]?.thumbnail || '', JSON.stringify(rules), items.length, now, now
        );
        sendJson(response, 201, { id, title, source: 'local', kind: 'smart', thumbnail: items[0]?.thumbnail || '',
          rules, capturedCount: items.length, generatedCount: items.length, declaredItemCount: items.length,
          isComplete: true, createdAt: now, updatedAt: now });
        return;
      }
      if (body.fromQueue === true) {
        database.exec('BEGIN IMMEDIATE');
        try {
          const queueRows = database.prepare(`SELECT q.video_id AS id, v.thumbnail
            FROM playback_queue q JOIN videos v ON v.video_id = q.video_id
            WHERE v.kind <> 'short'
            ORDER BY q.position, q.item_id`).all();
          if (!queueRows.length) {
            database.exec('ROLLBACK');
            sendJson(response, 409, { error: 'The Up next queue is empty.' });
            return;
          }
          const id = randomUUID().replaceAll('-', '');
          const now = new Date().toISOString();
          database.prepare(`INSERT INTO playlists (playlist_id, title, source, kind, thumbnail,
            declared_item_count, is_complete, created_at, updated_at)
            VALUES (?, ?, 'local', 'manual', ?, ?, 1, ?, ?)`).run(id, title, queueRows[0].thumbnail || '', queueRows.length, now, now);
          const insertItem = database.prepare(`INSERT INTO playlist_items (playlist_id, video_id, position, source_key, added_at)
            VALUES (?, ?, ?, ?, ?)`);
          queueRows.forEach((item, position) => insertItem.run(id, item.id, position, `queue-save:${randomUUID()}`, now));
          database.exec('COMMIT');
          sendJson(response, 201, {
            id, title, source: 'local', kind: 'manual', thumbnail: queueRows[0].thumbnail || '',
            createdAt: now, updatedAt: now, capturedCount: queueRows.length,
            declaredItemCount: queueRows.length, isComplete: true
          });
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
        return;
      }
      const id = randomUUID().replaceAll('-', '');
      const now = new Date().toISOString();
      database.prepare(`INSERT INTO playlists (playlist_id, title, source, kind, created_at, updated_at)
        VALUES (?, ?, 'local', 'manual', ?, ?)`).run(id, title, now, now);
      sendJson(response, 201, { id, title, source: 'local', kind: 'manual', createdAt: now, updatedAt: now, capturedCount: 0, declaredItemCount: 0 });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Playlist could not be created.' });
    }
    return;
  }

  const playlistMatch = /^\/api\/playlists\/([A-Za-z0-9_-]{1,160})(?:\/(items|reorder)(?:\/([0-9]{1,12}))?)?$/.exec(url.pathname);
  if (playlistMatch) {
    const playlistId = playlistMatch[1];
    const action = playlistMatch[2] || '';
    const itemRoute = action === 'items';
    const itemVideoId = playlistMatch[3] || '';
    const playlist = database.prepare(`SELECT playlist_id AS id, title, source, kind, source_url AS sourceUrl, rules_json AS rulesJson,
      channel, thumbnail, declared_item_count AS declaredItemCount, is_complete AS isComplete,
      created_at AS createdAt, updated_at AS updatedAt FROM playlists WHERE playlist_id = ?`).get(playlistId);

    if (request.method === 'GET' && !action) {
      if (!playlist) {
        const snapshotKey = String(url.searchParams.get('snapshot') || playlistId);
        const magic = magicPlaylistSnapshots.get(snapshotKey);
        if (magic?.id === playlistId && magic.expiresAt > Date.now()) {
          const { expiresAt, ...publicPlaylist } = magic;
          sendJson(response, 200, localizeCachedImages(publicPlaylist));
          return;
        }
      }
      if (!playlist) { sendJson(response, 404, { error: 'Playlist not found.' }); return; }
      if (playlist.kind === 'smart') {
        const rules = readSmartPlaylistRules(playlist.rulesJson);
        const snapshot = resolveSmartPlaylistSnapshot(playlistId, rules, String(url.searchParams.get('snapshot') || ''));
        const items = snapshot.items;
        const { rulesJson, ...publicPlaylist } = playlist;
        sendJson(response, 200, { ...publicPlaylist, rules, declaredItemCount: items.length,
          isComplete: true, generatedCount: items.length, generatedAt: new Date().toISOString(), snapshotId: snapshot.id, items });
        return;
      }
      const items = database.prepare(`
        SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.avatar, v.duration, v.meta, v.kind,
          v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
          i.item_id AS itemId, i.position, i.added_at AS addedAt, d.acquired_at AS acquiredAt,
          CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS downloaded,
          COALESCE(w.view_count, 0) AS viewCount
        FROM playlist_items i JOIN videos v ON v.video_id = i.video_id
        LEFT JOIN downloads d ON d.video_id = v.video_id
        LEFT JOIN video_views w ON w.video_id = v.video_id
        WHERE i.playlist_id = ? AND v.kind <> 'short' ORDER BY i.position ASC, i.added_at ASC
      `).all(playlistId);
      sendJson(response, 200, { ...playlist, isComplete: Boolean(playlist.isComplete), items });
      return;
    }

    if (request.method === 'PATCH' && !action) {
      if (!playlist) { sendJson(response, 404, { error: 'Playlist not found.' }); return; }
      if (playlist.source !== 'local' || ['watch-later', 'daily-mix'].includes(playlist.kind)) { sendJson(response, 409, { error: 'This playlist cannot be renamed.' }); return; }
      try {
        const body = await readBody(request);
        const title = cleanRepeatedLabel(body.title).slice(0, 120);
        if (!title) { sendJson(response, 400, { error: 'Enter a playlist name.' }); return; }
        const updatedAt = new Date().toISOString();
        database.prepare('UPDATE playlists SET title = ?, updated_at = ? WHERE playlist_id = ? AND source = \'local\'').run(title, updatedAt, playlistId);
        sendJson(response, 200, { ...playlist, title, updatedAt });
      } catch (error) {
        const tooLarge = error instanceof RangeError;
        sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Playlist could not be renamed.' });
      }
      return;
    }

    if (request.method === 'DELETE' && !action) {
      if (!playlist) { sendJson(response, 404, { error: 'Playlist not found.' }); return; }
      if (playlist.source !== 'local' || ['watch-later', 'daily-mix'].includes(playlist.kind)) { sendJson(response, 409, { error: 'This playlist cannot be deleted.' }); return; }
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare('DELETE FROM playlist_items WHERE playlist_id = ?').run(playlistId);
        database.prepare('DELETE FROM playlists WHERE playlist_id = ? AND source = \'local\'').run(playlistId);
        database.exec('COMMIT');
      } catch (error) { database.exec('ROLLBACK'); throw error; }
      sendJson(response, 200, { deleted: true });
      return;
    }

    if (request.method === 'POST' && itemRoute && !itemVideoId) {
      if (!playlist) { sendJson(response, 404, { error: 'Playlist not found.' }); return; }
      if (playlist.source !== 'local' || ['daily-mix', 'smart'].includes(playlist.kind)) { sendJson(response, 409, { error: 'This playlist is generated automatically and cannot be edited item by item.' }); return; }
      try {
        const body = await readBody(request);
        const videoId = String(body.videoId || '');
        const video = /^[A-Za-z0-9_-]{11}$/.test(videoId) ? database.prepare('SELECT kind FROM videos WHERE video_id = ?').get(videoId) : null;
        if (!video) {
          sendJson(response, 404, { error: 'Video not found in the local library.' }); return;
        }
        if (video.kind === 'short') { sendJson(response, 409, { error: 'Shorts stay in the Shorts feed and cannot be added to playlists.' }); return; }
        const position = database.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM playlist_items WHERE playlist_id = ?').get(playlistId).position;
        const now = new Date().toISOString();
        const result = database.prepare(`INSERT INTO playlist_items (playlist_id, video_id, position, source_key, added_at)
          VALUES (?, ?, ?, ?, ?)`).run(playlistId, videoId, position, `local:${randomUUID()}`, now);
        database.prepare('UPDATE playlists SET updated_at = ? WHERE playlist_id = ?').run(now, playlistId);
        sendJson(response, 201, { added: true, position });
      } catch (error) {
        const tooLarge = error instanceof RangeError;
        sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Video could not be added.' });
      }
      return;
    }

    if (request.method === 'DELETE' && itemRoute && itemVideoId) {
      if (!playlist) { sendJson(response, 404, { error: 'Playlist not found.' }); return; }
      if (playlist.source !== 'local' || ['daily-mix', 'smart'].includes(playlist.kind)) { sendJson(response, 409, { error: 'This playlist is generated automatically and cannot be edited item by item.' }); return; }
      const now = new Date().toISOString();
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare('DELETE FROM playlist_items WHERE playlist_id = ? AND item_id = ?').run(playlistId, Number(itemVideoId));
        const remaining = database.prepare('SELECT item_id AS id FROM playlist_items WHERE playlist_id = ? ORDER BY position, added_at, item_id').all(playlistId);
        const setPosition = database.prepare('UPDATE playlist_items SET position = ? WHERE playlist_id = ? AND item_id = ?');
        remaining.forEach((item, position) => setPosition.run(position, playlistId, item.id));
        database.prepare('UPDATE playlists SET updated_at = ? WHERE playlist_id = ?').run(now, playlistId);
        database.exec('COMMIT');
      } catch (error) { database.exec('ROLLBACK'); throw error; }
      sendJson(response, 200, { removed: true });
      return;
    }

    if (request.method === 'POST' && action === 'reorder') {
      if (!playlist) { sendJson(response, 404, { error: 'Playlist not found.' }); return; }
      if (playlist.source !== 'local' || ['daily-mix', 'smart'].includes(playlist.kind)) { sendJson(response, 409, { error: 'This playlist is generated automatically and cannot be edited item by item.' }); return; }
      try {
        const body = await readBody(request);
        const ids = Array.isArray(body.itemIds) ? body.itemIds.slice(0, 10000).map(item => Number(item)) : [];
        const current = database.prepare('SELECT item_id AS id FROM playlist_items WHERE playlist_id = ? ORDER BY position, added_at, item_id').all(playlistId).map(item => item.id);
        const valid = new Set(current);
        if (ids.length !== current.length || ids.some(id => !valid.has(id)) || new Set(ids).size !== ids.length) {
          sendJson(response, 400, { error: 'The playlist order did not match its current videos.' }); return;
        }
        database.exec('BEGIN IMMEDIATE');
        try {
          const setPosition = database.prepare('UPDATE playlist_items SET position = ? WHERE playlist_id = ? AND item_id = ?');
          ids.forEach((id, position) => setPosition.run(position, playlistId, id));
          database.prepare('UPDATE playlists SET updated_at = ? WHERE playlist_id = ?').run(new Date().toISOString(), playlistId);
          database.exec('COMMIT');
        } catch (error) { database.exec('ROLLBACK'); throw error; }
        sendJson(response, 200, { reordered: true });
      } catch (error) {
        const tooLarge = error instanceof RangeError;
        sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Playlist order could not be saved.' });
      }
      return;
    }
  }

  if (request.method === 'GET' && url.pathname === '/api/history/overview') {
    try { sendJson(response, 200, await getHistoryOverview()); }
    catch (error) {
      console.warn('[history-overview] Could not prepare expanded library stats:', error.message || error);
      sendJson(response, 500, { error: 'Expanded library statistics could not be prepared.' });
    }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/stats') {
    await refreshExternalStorageAvailability();
    const mediaFiles = await listLocalMediaFiles();
    const mediaStats = await Promise.all(mediaFiles.map(async mediaFile => {
      try { return { ...mediaFile, stat: await stat(mediaFile.filePath) }; } catch { return null; }
    }));
    const availableMedia = mediaStats.filter(file => file?.stat.isFile());
    const localVideos = availableMedia.filter(file => file.kind === 'video').length;
    const localShorts = availableMedia.filter(file => file.kind === 'short').length;
    const localFiles = localVideos + localShorts;
    const activeMediaBytes = availableMedia.reduce((total, file) => total + file.stat.size, 0);
    const storageLocationBuckets = new Map((await mediaStorageLocationCounts()).map(location => [location.key, location]));
    const distributedFiles = [...storageLocationBuckets.values()].reduce((total, location) => total + location.files, 0);
    const distributedBytes = [...storageLocationBuckets.values()].reduce((total, location) => total + location.bytes, 0);
    const storageDistribution = {
      totalFiles: distributedFiles,
      totalBytes: distributedBytes,
      externalVolumeUnavailable: externalMediaTargetUnavailable,
      externalSnapshotAt: !externalStorageTarget ? lastKnownExternalStorageDistribution?.recordedAt || '' : '',
      locations: [...storageLocationBuckets.values()]
    };
    const quarantineFiles = await readdir(quarantineDirectory).catch(() => []);
    const quarantineStats = await Promise.all(quarantineFiles.filter(name => /^[A-Za-z0-9_-]{11}-\d+\.(?:webm|mp4)$/i.test(name)).map(async name => {
      try { return await stat(path.join(quarantineDirectory, name)); } catch { return null; }
    }));
    const mediaBytes = activeMediaBytes + quarantineStats.reduce((total, file) => total + (file?.size || 0), 0);
    const mediaIntegrity = database.prepare(`SELECT
      COALESCE(SUM(CASE WHEN status = 'ready' AND integrity_status = 'verified' THEN 1 ELSE 0 END), 0) AS verified,
      COALESCE(SUM(CASE WHEN status = 'ready' AND integrity_status = 'container-checked' THEN 1 ELSE 0 END), 0) AS containerChecked,
      COALESCE(SUM(CASE WHEN status = 'ready' AND integrity_status = 'torrent-verified' THEN 1 ELSE 0 END), 0) AS torrentVerified,
      COALESCE(SUM(CASE WHEN status = 'ready' AND integrity_status NOT IN ('verified', 'container-checked', 'torrent-verified') THEN 1 ELSE 0 END), 0) AS unchecked,
      COALESCE(SUM(CASE WHEN integrity_status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
      FROM downloads`).get();
    mediaIntegrity.failed = Math.max(mediaIntegrity.failed, quarantineFiles.filter(name => /^[A-Za-z0-9_-]{11}-\d+\.(?:webm|mp4)$/i.test(name)).length);
    const historicalViews = database.prepare('SELECT COALESCE(SUM(view_count), 0) AS total FROM video_views').get().total;
    const playbackTotals = database.prepare(`SELECT
      COALESCE(SUM(playback_ms), 0) AS totalPlaybackMs,
      COALESCE(SUM(content_ms), 0) AS totalContentMs
      FROM playback_sessions`).get();
    const playbackMs = Math.max(0, Number(playbackTotals.totalPlaybackMs) || 0);
    const adAvoidanceEstimate = {
      breaks: Math.round(playbackMs * 3 / (10 * 60_000)),
      secondsLow: Math.floor(playbackMs * 0.2 / 1000),
      secondsHigh: Math.ceil(playbackMs * 0.3 / 1000)
    };
    const extensionVideos = database.prepare('SELECT COUNT(*) AS total FROM videos').get().total;
    const durationVersion = database.prepare(`SELECT extension_version AS version, MAX(last_seen_at) AS lastSeen
      FROM extension_duration_baseline GROUP BY extension_version ORDER BY lastSeen DESC LIMIT 1`).get();
    const durationBaseline = durationVersion ? database.prepare(`SELECT
      COUNT(*) AS sampled,
      COALESCE(SUM(first_has_duration), 0) AS firstWithDuration,
      COALESCE(SUM(last_has_duration), 0) AS latestWithDuration,
      COALESCE(SUM(CASE WHEN first_has_duration = 0 AND last_has_duration = 1 THEN 1 ELSE 0 END), 0) AS filledLater
      FROM extension_duration_baseline WHERE extension_version = ?`).get(durationVersion.version) : null;
    if (durationBaseline) {
      durationBaseline.version = durationVersion.version;
      durationBaseline.firstRatePercent = durationBaseline.sampled ? Math.round(durationBaseline.firstWithDuration * 100 / durationBaseline.sampled) : 0;
      durationBaseline.latestRatePercent = durationBaseline.sampled ? Math.round(durationBaseline.latestWithDuration * 100 / durationBaseline.sampled) : 0;
    }
    const activeDownloads = database.prepare(`SELECT COUNT(*) AS total FROM downloads d
      LEFT JOIN download_retry_queue q ON q.video_id = d.video_id
      WHERE d.status = 'downloading' OR q.status = 'waiting-live'`).get().total;
    const pausedDownloads = database.prepare(`SELECT COUNT(*) AS total FROM download_retry_queue q
      WHERE q.status IN ('paused', 'paused-offline') AND NOT EXISTS (
        SELECT 1 FROM downloads d WHERE d.video_id = q.video_id AND d.status = 'importing'
      )`).get().total;
    const queuedDownloads = database.prepare(`SELECT COUNT(*) AS total FROM download_retry_queue q
      WHERE q.status = 'pending' AND NOT EXISTS (
        SELECT 1 FROM downloads d WHERE d.video_id = q.video_id AND d.status = 'importing'
      )`).get().total;
    const activeChannelCaptures = database.prepare("SELECT COUNT(*) AS total FROM channel_captures WHERE status IN ('opening', 'queued', 'collecting')").get().total;
    const durationLookupActive = Boolean(database.prepare("SELECT 1 FROM video_duration_lookups WHERE status = 'running' LIMIT 1").get());
    const pendingDurations = database.prepare(`SELECT COUNT(*) AS total FROM videos v
      LEFT JOIN video_duration_lookups l ON l.video_id = v.video_id
      LEFT JOIN video_source_availability a ON a.video_id = v.video_id
      WHERE trim(v.duration) = '' AND (l.video_id IS NULL OR l.status IN ('pending', 'running', 'ready', 'extension', 'capturing', 'extension-retry')
        OR (l.status = 'unavailable' AND l.next_attempt_at NOT IN ('', 'never') AND l.next_attempt_at <= ?
          AND (a.status = 'unavailable' OR l.updated_at <= ?)))`)
      .get(new Date().toISOString(), new Date(Date.now() - backgroundDurationUnavailableRetryMs).toISOString()).total;
    const downloadMetadataCounts = database.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN m.status = 'ready' THEN 1 ELSE 0 END), 0) AS ready,
      COALESCE(SUM(CASE WHEN m.status = 'running' THEN 1 ELSE 0 END), 0) AS active
      FROM downloads d LEFT JOIN download_metadata m ON m.video_id = d.video_id WHERE d.status = 'ready'`).get();
    const currentMetadata = database.prepare("SELECT phase, message FROM download_metadata WHERE status = 'running' ORDER BY updated_at DESC LIMIT 1").get();
    const downloadMetadata = {
      total: downloadMetadataCounts.total,
      ready: downloadMetadataCounts.ready,
      pending: Math.max(0, downloadMetadataCounts.total - downloadMetadataCounts.ready),
      active: downloadMetadataCounts.active > 0,
      phase: currentMetadata?.phase || '',
      message: currentMetadata?.message || ''
    };
    sendJson(response, 200, { localFiles, localVideos, localShorts, mediaBytes, mediaIntegrity, storageDistribution, mediaFolder: mediaFolderStatus(), historicalViews,
      totalPlaybackMs: playbackTotals.totalPlaybackMs, totalContentMs: playbackTotals.totalContentMs, adAvoidanceEstimate, extensionVideos, activeDownloads, pausedDownloads, queuedDownloads,
      youtubeCooldownUntil: getEnforcedYoutubeDownloadCooldownUntil(), activeChannelCaptures, durationLookupActive, pendingDurations, durationBaseline, downloadMetadata });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/extension/diagnostics' && localExtensionRequest) {
    const requestedCommentLimit = Number(url.searchParams.get('maxTabs'));
    if (Number.isInteger(requestedCommentLimit) && requestedCommentLimit >= 1 && requestedCommentLimit <= commentBackfillMaximumConcurrency) {
      const savedLimit = database.prepare('SELECT setting_value AS value FROM app_settings WHERE setting_key = ?').get(commentBackfillConcurrencyKey)?.value;
      if (savedLimit !== String(requestedCommentLimit)) persistAppSetting(commentBackfillConcurrencyKey, requestedCommentLimit);
    }
    const durationCounts = database.prepare(`SELECT COUNT(*) AS missing,
      COALESCE(SUM(CASE WHEN l.video_id IS NULL OR l.status IN ('pending', 'running') THEN 1 ELSE 0 END), 0) AS queued,
      COALESCE(SUM(CASE WHEN l.status = 'extension' THEN 1 ELSE 0 END), 0) AS waitingExtension,
      COALESCE(SUM(CASE WHEN l.status = 'capturing' THEN 1 ELSE 0 END), 0) AS capturing,
      COALESCE(SUM(CASE WHEN l.status = 'extension-retry' THEN 1 ELSE 0 END), 0) AS retrying,
      COALESCE(SUM(CASE WHEN l.status = 'unavailable' THEN 1 ELSE 0 END), 0) AS unavailable
      FROM videos v LEFT JOIN video_duration_lookups l ON l.video_id = v.video_id WHERE trim(v.duration) = ''`).get();
    const durationSamples = database.prepare(`SELECT v.video_id AS videoId, v.title, v.channel,
      CASE WHEN l.video_id IS NULL THEN 'queued'
        WHEN l.status = 'extension' THEN 'waiting-extension'
        WHEN l.status = 'extension-retry' THEN 'retrying'
        ELSE l.status END AS status,
      COALESCE(NULLIF(l.message, ''), 'A local video length has not been saved yet.') AS message,
      COALESCE(l.extension_attempts, 0) AS attempts, l.next_attempt_at AS nextAttemptAt,
      COALESCE(l.updated_at, v.last_seen) AS updatedAt
      FROM videos v LEFT JOIN video_duration_lookups l ON l.video_id = v.video_id
      WHERE trim(v.duration) = '' AND (l.video_id IS NULL OR l.status IN ('pending', 'running', 'extension', 'capturing', 'extension-retry', 'unavailable'))
      ORDER BY CASE l.status WHEN 'capturing' THEN 0 WHEN 'extension' THEN 1 WHEN 'extension-retry' THEN 2
        WHEN 'pending' THEN 3 WHEN 'running' THEN 4 WHEN 'unavailable' THEN 5 ELSE 3 END,
        COALESCE(l.updated_at, v.last_seen) ASC LIMIT 6`).all();
    const mediaCounts = database.prepare(`SELECT
      COALESCE(SUM(CASE WHEN status = 'downloading' THEN 1 ELSE 0 END), 0) AS active,
      COALESCE(SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END), 0) AS ready
      FROM downloads`).get();
    const downloadRetryCounts = database.prepare(`SELECT
      COALESCE(SUM(CASE WHEN status IN ('pending', 'waiting-live') THEN 1 ELSE 0 END), 0) AS queued,
      COALESCE(SUM(CASE WHEN status IN ('paused', 'paused-offline', 'paused-limit', 'exhausted') THEN 1 ELSE 0 END), 0) AS paused
      FROM download_retry_queue q
      WHERE NOT EXISTS (SELECT 1 FROM downloads d WHERE d.video_id = q.video_id AND d.status = 'importing')`).get();
    const activeMediaSamples = database.prepare(`SELECT v.video_id AS videoId, v.title, v.channel, d.status,
      d.stage AS phase, d.message, d.progress, 0 AS attempts, '' AS nextAttemptAt, d.updated_at AS updatedAt
      FROM downloads d JOIN videos v ON v.video_id = d.video_id WHERE d.status = 'downloading'
      ORDER BY d.updated_at DESC LIMIT 4`).all();
    const retryMediaSamples = database.prepare(`SELECT v.video_id AS videoId, v.title, v.channel, q.status,
      COALESCE(d.stage, 'Queued for download') AS phase,
      COALESCE(NULLIF(q.last_error, ''), d.message, '') AS message,
      d.progress, q.attempts, q.next_retry_at AS nextAttemptAt, q.updated_at AS updatedAt
      FROM download_retry_queue q JOIN videos v ON v.video_id = q.video_id
      LEFT JOIN downloads d ON d.video_id = q.video_id
      WHERE q.status IN ('pending', 'waiting-live', 'paused', 'paused-offline', 'paused-limit', 'exhausted')
        AND COALESCE(d.status, '') <> 'importing'
      ORDER BY CASE q.status WHEN 'pending' THEN 0 WHEN 'waiting-live' THEN 1 ELSE 2 END, q.next_retry_at, q.updated_at DESC LIMIT 4`).all();
    const staleChannelBefore = new Date(Date.now() - backgroundCaptureStaleMs).toISOString();
    const channelCounts = database.prepare(`SELECT
      COALESCE(SUM(CASE WHEN status IN ('opening', 'collecting') AND updated_at > ? THEN 1 ELSE 0 END), 0) AS active,
      COALESCE(SUM(CASE WHEN status = 'stale' OR (status IN ('opening', 'collecting') AND updated_at <= ?) THEN 1 ELSE 0 END), 0) AS stale,
      COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
      COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS errors
      FROM channel_captures`).get(staleChannelBefore, staleChannelBefore);
    const recentChannelErrorsSince = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    const channelSamples = database.prepare(`SELECT channel_key AS channel, tab_key AS tab, status, phase, message, updated_at AS updatedAt
      FROM channel_captures WHERE status IN ('opening', 'collecting', 'queued', 'error')
        AND (status <> 'error' OR updated_at >= ?)
      ORDER BY CASE WHEN status IN ('opening', 'collecting') AND updated_at > ? THEN 0
        WHEN status IN ('opening', 'collecting') THEN 1 WHEN status = 'queued' THEN 2 ELSE 3 END,
        updated_at DESC LIMIT 4`).all(recentChannelErrorsSince, staleChannelBefore);
    const localMetadataCounts = database.prepare(`SELECT
      COALESCE(SUM(CASE WHEN m.status = 'running' THEN 1 ELSE 0 END), 0) AS active,
      COALESCE(SUM(CASE WHEN m.status = 'waiting-extension' THEN 1 ELSE 0 END), 0) AS waitingExtension,
      COALESCE(SUM(CASE WHEN m.status IN ('pending', 'retry') OR m.status IS NULL THEN 1 ELSE 0 END), 0) AS queued
      FROM downloads d LEFT JOIN download_metadata m ON m.video_id = d.video_id WHERE d.status = 'ready'`).get();
    const browserMetadataCapture = database.prepare(`SELECT
      COUNT(*) AS total,
      COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
      COALESCE(SUM(CASE WHEN status = 'capturing' THEN 1 ELSE 0 END), 0) AS active,
      COALESCE(SUM(CASE WHEN status = 'retry' THEN 1 ELSE 0 END), 0) AS retrying
      FROM browser_metadata_capture_queue WHERE status <> 'ready'`).get();
    browserMetadataCapture.samples = database.prepare(`SELECT q.video_id AS videoId, q.provider, q.objective,
      q.status, q.message, q.attempts, q.next_attempt_at AS nextAttemptAt, q.updated_at AS updatedAt, v.title
      FROM browser_metadata_capture_queue q JOIN videos v ON v.video_id = q.video_id
      WHERE q.status <> 'ready'
      ORDER BY CASE q.status WHEN 'capturing' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, q.updated_at DESC LIMIT 5`).all();
    const commentBackfillCounts = database.prepare('SELECT status, COUNT(*) AS count FROM comment_backfill_queue GROUP BY status').all();
    const commentBackfillCountMap = Object.fromEntries(commentBackfillCounts.map(item => [item.status, Number(item.count) || 0]));
    sendJson(response, 200, {
      updatedAt: new Date().toISOString(), mode: reportedNetworkMode(),
      internetAvailable: connectivityStatus.available, connectivityNotice,
      preparation: offlinePreparation,
      videoLengths: durationCounts, videoLengthSamples: durationSamples,
      mediaDownloads: { ...mediaCounts, ...downloadRetryCounts, samples: [...activeMediaSamples, ...retryMediaSamples] },
      channelCaptures: { ...channelCounts, samples: channelSamples },
      downloadedMetadata: localMetadataCounts,
      browserMetadataCapture,
      commentBackfill: {
        maxConcurrency: commentBackfillConcurrency(), active: commentJobs.size,
        queued: (commentBackfillCountMap.queued || 0) + (commentBackfillCountMap.retry || 0),
        nextBatchAt: database.prepare("SELECT setting_value AS value FROM app_settings WHERE setting_key = 'comment_backfill_next_start_at'").get()?.value || ''
      }
    });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/extension/metadata-capture-jobs' && localExtensionRequest) {
    if (reportedNetworkMode() !== 'online' || connectivityStatus.available === false) {
      sendJson(response, 200, { job: null, mode: reportedNetworkMode() });
      return;
    }
    const now = new Date().toISOString();
    // Browser captures can pause for a user-solved CAPTCHA or age check.
    // Match the extension's ten-minute grace period before re-queuing the stub.
    const staleBefore = new Date(Date.now() - 10 * 60_000).toISOString();
    const staleBrowserProbes = database.prepare(`SELECT a.video_id AS id FROM video_source_availability a
      JOIN video_duration_lookups l ON l.video_id = a.video_id
      WHERE a.status IN ('private', 'unavailable') AND a.browser_status = 'pending'
        AND l.status = 'capturing' AND l.updated_at <= ?`).all(staleBefore);
    for (const item of staleBrowserProbes) {
      recordYouTubeBrowserAccess(item.id, 'blocked', 'The signed-in browser capture did not finish. Use Retry to start another check.');
      setDurationLookup(item.id, 'unavailable', 'The one automatic signed-in browser check did not finish.', 'never');
      updateDownloadedMetadata(item.id, 'source-paused', 'source check', 'The signed-in browser check did not finish. Use Retry to start another check.');
    }
    database.prepare("UPDATE video_duration_lookups SET status = 'extension-retry', message = 'The extension capture tab did not finish; it will retry automatically.', updated_at = ? WHERE status = 'capturing' AND updated_at <= ?")
      .run(now, staleBefore);
    const exhausted = database.prepare(`SELECT l.video_id AS id FROM video_duration_lookups l
      WHERE l.status IN ('extension', 'extension-retry') AND l.extension_attempts >= 3
        AND NOT EXISTS (SELECT 1 FROM video_source_availability a WHERE a.video_id = l.video_id AND
          (a.status = 'removed' OR a.status IN ('private', 'unavailable') AND a.browser_status <> 'accessible'))`).all();
    for (const item of exhausted) {
      const message = 'The YouTube page did not provide a video length after three browser attempts. YourTube will retry its metadata lookup later.';
      setDurationLookup(item.id, 'unavailable', message);
      const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(item.id);
      if (downloaded) updateDownloadedMetadata(item.id, 'retry', 'extension capture', message, {
        nextAttemptAt: new Date(Date.now() + backgroundDurationUnavailableRetryMs).toISOString()
      });
    }
    const retryBefore = new Date(Date.now() - 5 * 60_000).toISOString();
    const job = database.prepare(`SELECT v.video_id AS videoId, v.url, v.title, v.duration, l.updated_at AS queuedAt
      FROM video_duration_lookups l JOIN videos v ON v.video_id = l.video_id
      WHERE l.extension_attempts < 3 AND (l.status = 'extension' OR (l.status = 'extension-retry' AND l.updated_at <= ?))
        AND NOT EXISTS (SELECT 1 FROM video_source_availability a WHERE a.video_id = l.video_id AND
          (a.status = 'removed' OR a.status IN ('private', 'unavailable') AND
            (a.browser_status = 'blocked' OR a.browser_attempts >= 1 AND a.browser_status <> 'accessible')))
      ORDER BY CASE l.status WHEN 'extension' THEN 0 ELSE 1 END, l.updated_at ASC LIMIT 1`).get(retryBefore);
    const adapterCondition = browserMetadataAdapterPairs.map(() => '(q.provider = ? AND q.objective = ?)').join(' OR ');
    const adapterParams = browserMetadataAdapterPairs.flatMap(({ provider, objective }) => [provider, objective]);
    const externalJobs = adapterCondition ? database.prepare(`SELECT q.video_id AS videoId, q.provider, q.objective,
        q.source_url AS sourceUrl, q.created_at AS queuedAt, v.title, x.source_id AS sourceId
      FROM browser_metadata_capture_queue q
      JOIN videos v ON v.video_id = q.video_id
      JOIN external_media_sources x ON x.video_id = q.video_id AND x.provider = q.provider
      WHERE (${adapterCondition})
        AND (q.status = 'queued' OR (q.status = 'retry' AND (q.next_attempt_at = '' OR q.next_attempt_at <= ?)))
      ORDER BY CASE q.status WHEN 'queued' THEN 0 ELSE 1 END, q.created_at ASC LIMIT 100`)
      .all(...adapterParams, now) : [];
    let externalJob = null;
    for (const candidate of externalJobs) {
      const adapter = browserMetadataAdapters[candidate.provider]?.[candidate.objective];
      if (adapter?.ready(candidate.videoId)) {
        const recoveredAt = new Date().toISOString();
        database.prepare(`UPDATE browser_metadata_capture_queue SET status = 'ready', capture_id = '', next_attempt_at = '',
          message = 'A complete metadata snapshot was already saved.', updated_at = ?
          WHERE video_id = ? AND provider = ? AND objective = ? AND status IN ('queued', 'retry')`)
          .run(recoveredAt, candidate.videoId, candidate.provider, candidate.objective);
        recordSystemAction({ actor: 'system', action: 'metadata.capture_completed', entityType: 'video',
          entityId: candidate.videoId, outcome: 'already-ready', reasonCode: 'saved-result-recovered',
          sourceComponent: `metadata-adapter.${candidate.provider}`, ruleId: 'browser-metadata-recovery-v1',
          evidence: 'A previous capture saved a complete snapshot before its queue acknowledgement completed.',
          details: { provider: candidate.provider, objective: candidate.objective } });
        continue;
      }
      externalJob = candidate;
      break;
    }
    if (externalJob && (!job || externalJob.queuedAt <= job.queuedAt)) {
      const captureId = randomUUID();
      const claimedAt = new Date().toISOString();
      const claimed = database.prepare(`UPDATE browser_metadata_capture_queue SET capture_id = ?, status = 'capturing',
        attempts = attempts + 1, next_attempt_at = '', message = 'The extension opened the source page to capture its conversation.', updated_at = ?
        WHERE video_id = ? AND provider = ? AND objective = ?
          AND (status = 'queued' OR (status = 'retry' AND (next_attempt_at = '' OR next_attempt_at <= ?)))`)
        .run(captureId, claimedAt, externalJob.videoId, externalJob.provider, externalJob.objective, now);
      if (claimed.changes) {
        recordSystemAction({ action: 'metadata.capture_started', entityType: 'video', entityId: externalJob.videoId,
          outcome: 'capturing', reasonCode: `${externalJob.provider}-${externalJob.objective}`,
          sourceComponent: `metadata-adapter.${externalJob.provider}`,
          ruleId: 'browser-metadata-claim-v1', details: { provider: externalJob.provider, objective: externalJob.objective, captureId } });
        sendJson(response, 200, { job: { ...externalJob, captureId }, mode: reportedNetworkMode() });
        return;
      }
    }
    if (!job) {
      sendJson(response, 200, { job: null, mode: reportedNetworkMode() });
      return;
    }
    const isDownloaded = Boolean(database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(job.videoId));
    const missing = isDownloaded ? downloadedMetadataGaps(job.videoId) : [];
    const fields = [];
    if (!String(job.duration || '').trim() || /^(LIVE|UPCOMING)$/i.test(String(job.duration || '').trim())) fields.push('duration');
    if (missing.includes('channel name')) fields.push('channel');
    if (!fields.length) fields.push('duration');
    database.prepare("UPDATE video_duration_lookups SET status = 'capturing', extension_attempts = extension_attempts + 1, message = 'The extension is opening this video in the signed-in YouTube browser to read its rendered metadata.', updated_at = ? WHERE video_id = ? AND status IN ('extension', 'extension-retry')")
      .run(now, job.videoId);
    if (['private', 'unavailable'].includes(youtubeSourceAvailability(job.videoId)?.status)) reserveYouTubeBrowserProbe(job.videoId);
    sendJson(response, 200, { job: { ...job, fields }, mode: reportedNetworkMode() });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/extension/metadata-capture-result' && localExtensionRequest) {
    try {
      const parsed = await readBody(request, 32_000);
      const captureId = String(parsed.captureId || '');
      if (!/^[a-f0-9-]{36}$/i.test(captureId)) { sendJson(response, 400, { error: 'A valid metadata capture ID is required.' }); return; }
      const result = finishBrowserMetadataCapture(captureId, {
        failed: parsed.failed !== false,
        message: String(parsed.message || 'The provider page did not return the requested metadata.'),
        reasonCode: 'adapter-capture-failed'
      });
      if (!result) { sendJson(response, 409, { error: 'This browser metadata capture is no longer active.' }); return; }
      sendJson(response, 200, { accepted: true, ...result });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : error.message || 'Metadata capture result could not be saved.' });
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/extension/video-metadata' && localExtensionRequest) {
    try {
      const parsed = await readBody(request, 16_000_000);
      const id = String(parsed.videoId || '');
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) { sendJson(response, 400, { error: 'A valid video ID is required.' }); return; }
      const video = database.prepare('SELECT url FROM videos WHERE video_id = ?').get(id);
      if (!video) { sendJson(response, 404, { error: 'The video stub no longer exists.' }); return; }
      if (isYouTubeSourceRemoved(id)) {
        sendJson(response, 409, { error: 'YouTube explicitly reports this source as removed. Use Retry to run a manual source recheck.' }); return;
      }
      const now = new Date().toISOString();
      const current = database.prepare('SELECT status FROM video_duration_lookups WHERE video_id = ?').get(id);
      if (!current || !['capturing', 'extension', 'extension-retry'].includes(current.status)) {
        sendJson(response, 409, { error: 'This extension metadata capture is no longer queued.' }); return;
      }
      const requestedFields = new Set((Array.isArray(parsed.requestedFields) ? parsed.requestedFields : []).map(field => String(field).toLowerCase()));
      const requestedChannelMissing = requestedFields.has('channel') && !cleanChannelName(parsed.channel);
      const requestedDurationMissing = requestedFields.has('duration') && !(Number(parsed.durationSeconds) > 0 || cleanDurationLabel(parsed.duration));
      const hasPageData = Boolean(parsed.title || parsed.channel || parsed.thumbnail || parsed.avatar || Number(parsed.durationSeconds) > 0 || parsed.commentsCaptured === true || parsed.publishedAt || parsed.publishedAge);
      if (hasPageData) recordYouTubeBrowserAccess(id, 'accessible', 'The signed-in YouTube page returned rendered video metadata.');
      if (parsed.failed === true && (!hasPageData || requestedChannelMissing || requestedDurationMissing)) {
        const missingField = requestedChannelMissing ? 'channel name' : requestedDurationMissing ? 'video length' : '';
        const defaultMessage = missingField
          ? `YouTube did not expose the requested ${missingField} in the browser page.`
          : 'YouTube did not expose the requested metadata in the browser page.';
        const message = String(parsed.message || defaultMessage).replace(/\s+/g, ' ').slice(0, 400);
        const sourceFailure = classifyYouTubeSourceUnavailable(message);
        if (sourceFailure?.status === 'removed') {
          recordYouTubeSourceUnavailable(id, sourceFailure);
          sendJson(response, 200, { accepted: true, retry: false, sourceUnavailable: true, message: sourceFailure.message });
          return;
        }
        const publicSourcePaused = isYouTubeSourceUnavailable(id);
        if (publicSourcePaused) {
          if (!hasPageData) recordYouTubeBrowserAccess(id, 'blocked', message);
          const state = youtubeSourceAvailability(id);
          const retryAt = state?.status === 'unavailable' ? state.nextCheckAt : '';
          setDurationLookup(id, 'unavailable', message, retryAt || 'never');
          const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(id);
          if (downloaded) updateDownloadedMetadata(id, retryAt ? 'retry' : 'source-paused', 'source check',
            'The one signed-in browser check did not provide all requested fields. Use Retry to check again.',
            { nextAttemptAt: retryAt });
          sendJson(response, 200, { accepted: true, retry: false, browserAccess: hasPageData ? 'accessible' : 'blocked', message: 'The signed-in browser check did not provide all requested fields. Automatic retries are paused.' });
          return;
        }
        const attempts = Number(database.prepare('SELECT extension_attempts AS attempts FROM video_duration_lookups WHERE video_id = ?').get(id)?.attempts) || 0;
        const exhausted = attempts >= 3;
        const retryMessage = exhausted
          ? 'The YouTube page did not provide a video length after three browser attempts. YourTube will retry its metadata lookup later.'
          : `${message} The extension will retry in five minutes.`;
        setDurationLookup(id, exhausted ? 'unavailable' : 'extension-retry', retryMessage);
        const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(id);
        if (downloaded) updateDownloadedMetadata(id, exhausted ? 'retry' : 'waiting-extension', 'extension capture', retryMessage, {
          nextAttemptAt: exhausted ? new Date(Date.now() + backgroundDurationUnavailableRetryMs).toISOString() : ''
        });
        sendJson(response, 200, { accepted: true, duration: '', retry: true });
        return;
      }

      const title = String(parsed.title || '').trim().slice(0, 500);
      const channel = cleanChannelName(parsed.channel);
      const channelId = String(parsed.channelId || '').trim().slice(0, 100);
      const channelKey = cleanChannelKey(parsed.channelKey || parsed.channelUrl || (/^UC[A-Za-z0-9_-]{20,32}$/.test(channelId) ? `channel/${channelId}` : ''));
      const channelUrl = channelKey ? `https://www.youtube.com/${channelKey}` : '';
      const thumbnail = safeImage(parsed.thumbnail);
      const avatar = safeImage(parsed.avatar);
      const durationSeconds = Number(parsed.durationSeconds);
      const duration = formatDurationSeconds(durationSeconds) || cleanDurationLabel(parsed.duration);
      const description = String(parsed.description || '').slice(0, 20_000);
      const viewCount = Number.isFinite(Number(parsed.viewCount)) ? Number(parsed.viewCount) : null;
      const likeCount = Number.isFinite(Number(parsed.likeCount)) ? Number(parsed.likeCount) : null;
      const commentCount = Number.isFinite(Number(parsed.commentCount)) ? Number(parsed.commentCount) : null;
      const channelFollowerCount = Number.isFinite(Number(parsed.channelFollowerCount)) ? Number(parsed.channelFollowerCount) : null;
      const tags = Array.isArray(parsed.tags) ? parsed.tags.slice(0, 100).map(value => String(value).slice(0, 200)) : [];
      const publication = cleanPublishedAt(parsed.publishedAt, parsed.publishedAtPrecision);
      const info = {
        id, title, fulltitle: title, channel, uploader: channel, channel_id: channelId, channel_url: channelUrl,
        uploader_url: channelUrl, duration: durationSeconds, duration_string: duration,
        published_at: publication.publishedAt, published_at_precision: publication.precision, published_age: String(parsed.publishedAge || '').slice(0, 100),
        thumbnail, channel_thumbnail: avatar, description, view_count: viewCount, like_count: likeCount,
        comment_count: commentCount, channel_follower_count: channelFollowerCount, tags,
        webpage_url: video.url, extractor: 'youtube-page', extractor_key: 'YoutubePage',
        metadata_source: 'youtube-page', extractorMetadataCaptured: false
      };
      recordYouTubeBrowserAccess(id, 'accessible', 'The signed-in YouTube page returned rendered video metadata.');
      saveVideoMetadataFromInfo(id, info);
      if (duration) saveVideoDuration(id, { duration: durationSeconds || undefined, duration_string: duration });
      if (Array.isArray(parsed.comments) && parsed.commentsCaptured === true) {
        const existingComments = getComments(id)?.comments || [];
        const capturedComments = cleanComments(parsed.comments);
        const comments = cleanComments([...capturedComments, ...existingComments]);
        if (capturedComments.length || !existingComments.length) {
          const message = comments.length >= commentSnapshotLimit
            ? `${commentSnapshotVersion}; ${comments.length} saved from the rendered YouTube page.`
            : `Extension captured ${capturedComments.length} rendered comments; ${comments.length} saved locally.`;
          saveComments(id, 'ready', comments, message);
        }
      }
      const savedDuration = database.prepare('SELECT duration FROM videos WHERE video_id = ?').get(id)?.duration || '';
      if (/^UPCOMING$/i.test(String(savedDuration).trim())) {
        const retryAt = new Date(Date.now() + 6 * 60 * 60_000).toISOString();
        setDurationLookup(id, 'upcoming', 'YouTube marks this video as Upcoming. Its length will be checked again after the scheduled start.', retryAt);
        sendJson(response, 200, { accepted: true, duration: 'UPCOMING', retry: true });
        return;
      }
      const hasDuration = Boolean(String(savedDuration).trim()) && !/^(LIVE|UPCOMING)$/i.test(String(savedDuration).trim());
      if (hasDuration) {
        const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(id);
        const savedChannel = database.prepare('SELECT channel FROM videos WHERE video_id = ?').get(id)?.channel || '';
        if (downloaded && (!String(savedChannel).trim() || /^(youtube|channel unavailable)$/i.test(String(savedChannel).trim()))) {
          const attempts = Number(database.prepare('SELECT extension_attempts AS attempts FROM video_duration_lookups WHERE video_id = ?').get(id)?.attempts) || 0;
          const exhausted = attempts >= 3;
          const retryAt = exhausted ? new Date(Date.now() + backgroundDurationUnavailableRetryMs).toISOString() : '';
          const message = exhausted
            ? 'The YouTube page did not provide a channel name after three browser captures. YourTube will retry metadata later.'
            : 'The video length is saved, but the channel name is still missing. The extension will retry this metadata capture in five minutes.';
          setDurationLookup(id, exhausted ? 'unavailable' : 'extension-retry', message, retryAt);
          updateDownloadedMetadata(id, exhausted ? 'retry' : 'waiting-extension', 'extension capture', message, { nextAttemptAt: retryAt });
          sendJson(response, 200, { accepted: true, duration: String(savedDuration).trim(), retry: true });
          return;
        }
        recordExtensionDuration(parsed.extensionVersion, { id, duration: String(savedDuration).trim() }, 'metadata-fallback', now);
        setDurationLookup(id, 'ready', 'Video length captured from the rendered YouTube page by the extension.');
        if (!downloaded || parsed.commentsCaptured === true) {
          database.prepare('UPDATE video_duration_lookups SET extension_attempts = 0 WHERE video_id = ?').run(id);
        }
        if (downloaded) updateDownloadedMetadata(id, 'pending', 'queued', 'Browser metadata captured; storing the video details and images locally.', { attempts: 0, nextAttemptAt: '' });
      } else {
        const detail = String(parsed.message || '').replace(/\s+/g, ' ').slice(0, 300);
        const attempts = Number(database.prepare('SELECT extension_attempts AS attempts FROM video_duration_lookups WHERE video_id = ?').get(id)?.attempts) || 0;
        const exhausted = attempts >= 3;
        const message = exhausted
          ? 'The YouTube page did not provide a video length after three browser attempts. YourTube will retry its metadata lookup later.'
          : detail
            ? `${detail} The extension will retry in five minutes.`
            : 'The extension captured the YouTube page, but it did not expose a video length. It will retry in five minutes.';
        setDurationLookup(id, exhausted ? 'unavailable' : 'extension-retry', message);
        const downloaded = database.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status = 'ready'").get(id);
        if (downloaded) updateDownloadedMetadata(id, exhausted ? 'retry' : 'waiting-extension', 'extension capture', message, {
          nextAttemptAt: exhausted ? new Date(Date.now() + backgroundDurationUnavailableRetryMs).toISOString() : ''
        });
      }
      sendJson(response, 200, { accepted: true, duration: hasDuration ? duration : '', retry: !hasDuration });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Browser metadata could not be saved.' });
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/background-queue/retry') {
    try {
      const body = await readBody(request);
      const type = String(body.type || '');
      const id = String(body.id || '');
      if (!id || id.length > 200) { sendJson(response, 400, { error: 'A valid background job id is required.' }); return; }
      if (reportedNetworkMode() !== 'online' || connectivityStatus.available !== true || offlinePreparationRequested) {
        sendJson(response, 409, { error: 'Go Online with an active internet connection before retrying this job.', mode: reportedNetworkMode() }); return;
      }
      const now = new Date().toISOString();
      if (type === 'downloaded-metadata') {
        const row = database.prepare(`SELECT m.status, COALESCE(l.status, '') AS durationStatus
          FROM download_metadata m JOIN downloads d ON d.video_id = m.video_id
          LEFT JOIN video_duration_lookups l ON l.video_id = m.video_id
          WHERE m.video_id = ? AND d.status = 'ready'`).get(id);
        if (!row || !['retry', 'waiting-extension', 'source-unavailable', 'source-paused'].includes(row.status)) { sendJson(response, 409, { error: 'This local metadata job is no longer retryable.' }); return; }
        if (['source-unavailable', 'source-paused'].includes(row.status)) {
          const result = queueYouTubeSourceRecheck(id);
          if (!result.queued) { sendJson(response, 404, { error: result.error || 'The source recheck could not be queued.' }); return; }
          sendJson(response, 202, result);
          return;
        }
        if (row.status === 'waiting-extension' && ['capturing', 'running'].includes(row.durationStatus)) { sendJson(response, 409, { error: 'The extension is already capturing this video metadata.' }); return; }
        if (row.status === 'waiting-extension') queueExtensionMetadataCapture(id, 'Manual retry requested.', { force: true, manual: true });
        else updateDownloadedMetadata(id, 'pending', 'queued', 'Manual retry requested; waiting for the metadata worker.', { attempts: 0, nextAttemptAt: '' });
        sendJson(response, 202, { queued: true, message: 'Local metadata retry queued.' });
        return;
      }
      if (type === 'video-length') {
        const video = database.prepare('SELECT url, duration FROM videos WHERE video_id = ?').get(id);
        const lookup = database.prepare('SELECT status, next_attempt_at AS nextAttemptAt FROM video_duration_lookups WHERE video_id = ?').get(id);
        const sourceUnavailable = isYouTubeSourceUnavailable(id);
        if (!video || String(video.duration || '').trim() && !/^UPCOMING$/i.test(String(video.duration).trim()) || ['running', 'capturing', 'ready', 'source-recheck-queued'].includes(lookup?.status) || lookup?.status === 'unavailable' && lookup.nextAttemptAt === 'never' && !sourceUnavailable) {
          sendJson(response, 409, { error: 'This video-length job is no longer retryable.' }); return;
        }
        if (sourceUnavailable || ['private', 'removed', 'unavailable'].includes(youtubeSourceAvailability(id)?.status)) {
          const result = queueYouTubeSourceRecheck(id);
          if (!result.queued) { sendJson(response, 404, { error: result.error || 'The source recheck could not be queued.' }); return; }
          sendJson(response, 202, result);
          return;
        }
        queueExtensionMetadataCapture(id, 'Manual video-length retry requested.', { force: true, manual: true });
        sendJson(response, 202, { queued: true, message: 'Video-length capture queued for the extension.' });
        return;
      }
      if (type === 'comments') {
        if (!isYouTubeMediaSource(id)) { sendJson(response, 409, { error: 'Comments can only be retried for YouTube videos.' }); return; }
        if (isYouTubeSourceUnavailable(id)) { sendJson(response, 409, { error: 'YouTube reports this source as unavailable; comment capture is paused.' }); return; }
        const comments = database.prepare("SELECT status FROM video_comments WHERE video_id = ?").get(id);
        if (comments?.status !== 'error') { sendJson(response, 409, { error: 'This comment job is no longer retryable.' }); return; }
        beginComments(id);
        sendJson(response, 202, { queued: true, message: 'Comment collection restarted.' });
        return;
      }
      if (type === 'comment-backfill') {
        if (isYouTubeSourceUnavailable(id)) { sendJson(response, 409, { error: 'YouTube reports this source as unavailable; comment expansion is paused.' }); return; }
        const row = database.prepare("SELECT status FROM comment_backfill_queue WHERE video_id = ?").get(id);
        if (row?.status !== 'retry') { sendJson(response, 409, { error: 'This comment expansion is no longer retryable.' }); return; }
        database.prepare(`UPDATE comment_backfill_queue SET status = 'queued', attempts = 0, next_attempt_at = '',
          message = 'Manual retry requested; waiting for an available comment slot.', updated_at = ? WHERE video_id = ?`).run(now, id);
        runCommentBackfillQueue();
        sendJson(response, 202, { queued: true, message: 'Comment expansion retry queued.' });
        return;
      }
      if (type === 'channel-capture') {
        const row = database.prepare(`SELECT capture_id AS id, channel_key AS channelKey, tab_key AS tab, status, updated_at AS updatedAt
          FROM channel_captures WHERE capture_id = ?`).get(id);
        const terminalFailure = row && ['error', 'failed', 'stale'].includes(row.status);
        const staleActive = row && ['opening', 'queued', 'collecting'].includes(row.status) && Date.now() - Date.parse(row.updatedAt) > backgroundCaptureStaleMs;
        if (!row || (!terminalFailure && !staleActive)) {
          sendJson(response, 409, { error: 'This channel capture is no longer retryable.' }); return;
        }
        database.prepare("UPDATE channel_captures SET status = 'opening', phase = 'opening', message = 'Manual retry requested.', updated_at = ? WHERE capture_id = ?").run(now, id);
        sendJson(response, 202, { queued: true, message: 'Channel section capture restarted.', extensionMessage: { type: 'yourtube:collect-channel', captureId: row.id, channelKey: row.channelKey, tab: row.tab } });
        return;
      }
      if (type === 'search') {
        const row = database.prepare('SELECT search_id AS id, query, status, updated_at AS updatedAt FROM search_sessions WHERE search_id = ?').get(id);
        const terminalFailure = row && ['error', 'failed'].includes(row.status);
        const staleActive = ['collecting', 'stale'].includes(row?.status) && (row.status === 'stale' || Date.now() - Date.parse(row.updatedAt) > backgroundCaptureStaleMs);
        if (!row || (!terminalFailure && !staleActive)) {
          sendJson(response, 409, { error: 'This search capture is no longer retryable.' }); return;
        }
        database.prepare("UPDATE search_sessions SET status = 'collecting', updated_at = ? WHERE search_id = ?").run(now, id);
        sendJson(response, 202, { queued: true, message: 'Search capture restarted; existing results are kept.', extensionMessage: { type: 'yourtube:open-search', searchId: row.id, query: row.query } });
        return;
      }
      sendJson(response, 400, { error: 'This background job does not support manual retry.' });
    } catch (error) {
      sendJson(response, 400, { error: error.message || 'Background job could not be retried.' });
    }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/background-queue') {
    const staleChannelBefore = new Date(Date.now() - backgroundCaptureStaleMs).toISOString();
    const mediaFolderImportRows = database.prepare(`SELECT d.video_id AS videoId, COALESCE(v.title, d.video_id) AS title,
      COALESCE(v.channel, '') AS channel, d.status, d.stage AS phase, d.message, d.updated_at AS updatedAt
      FROM downloads d LEFT JOIN videos v ON v.video_id = d.video_id
      WHERE d.status = 'importing' AND d.origin = 'media-folder'
      ORDER BY d.updated_at`).all();
    const activeMedia = database.prepare(`SELECT d.video_id AS videoId, v.title, v.channel, d.status,
      d.stage AS phase, d.message, d.progress, d.updated_at AS updatedAt
      FROM downloads d LEFT JOIN videos v ON v.video_id = d.video_id
      WHERE d.status = 'downloading' ORDER BY d.updated_at DESC`).all();
    const queuedMedia = database.prepare(`SELECT q.video_id AS videoId, v.title, v.channel, q.status,
      COALESCE(d.stage, 'Queued for download') AS phase,
      COALESCE(NULLIF(q.last_error, ''), d.message, '') AS message,
      q.attempts, q.next_retry_at AS nextAttemptAt, q.updated_at AS updatedAt
      FROM download_retry_queue q LEFT JOIN videos v ON v.video_id = q.video_id
      LEFT JOIN downloads d ON d.video_id = q.video_id
      WHERE q.status IN ('pending', 'waiting-live') AND COALESCE(d.status, '') <> 'importing'
      ORDER BY q.next_retry_at, q.updated_at`).all()
      .map(item => ({ ...item, retryAction: item.status === 'pending' ? { type: 'media', id: item.videoId } : null }));
    const heldMedia = database.prepare(`SELECT q.video_id AS videoId, v.title, v.channel, q.status,
      COALESCE(d.stage, 'Paused') AS phase,
      COALESCE(NULLIF(q.last_error, ''), d.message, '') AS message,
      q.attempts, q.next_retry_at AS nextAttemptAt, q.updated_at AS updatedAt
      FROM download_retry_queue q LEFT JOIN videos v ON v.video_id = q.video_id
      LEFT JOIN downloads d ON d.video_id = q.video_id
      WHERE q.status IN ('paused', 'paused-offline', 'paused-limit', 'exhausted')
        AND COALESCE(d.status, '') <> 'importing' ORDER BY q.updated_at DESC`).all()
      .map(item => ({ ...item, retryAction: { type: 'media', id: item.videoId } }));
    const localMetadata = database.prepare(`SELECT d.video_id AS videoId, v.title, v.channel,
      COALESCE(m.status, 'pending') AS status, COALESCE(m.phase, 'queued') AS phase,
      COALESCE(m.message, 'Waiting for local metadata preparation.') AS message,
      COALESCE(l.status, '') AS durationStatus,
      COALESCE(m.attempts, 0) AS attempts, m.next_attempt_at AS nextAttemptAt,
      COALESCE(m.updated_at, d.updated_at) AS updatedAt
      FROM downloads d JOIN videos v ON v.video_id = d.video_id
      LEFT JOIN download_metadata m ON m.video_id = d.video_id
      LEFT JOIN video_duration_lookups l ON l.video_id = d.video_id
      WHERE d.status = 'ready' AND COALESCE(m.status, 'pending') <> 'ready'
      ORDER BY CASE m.status WHEN 'running' THEN 0 WHEN 'retry' THEN 2 ELSE 1 END,
      d.acquired_at DESC`).all()
      .map(item => ({ ...item, retryAction: item.status === 'retry' || item.status === 'source-unavailable' || item.status === 'waiting-extension' && ['extension', 'extension-retry', 'unavailable'].includes(item.durationStatus) ? { type: 'downloaded-metadata', id: item.videoId } : null }));
    const durationRows = database.prepare(`SELECT v.video_id AS videoId, v.title, v.channel,
      CASE l.status WHEN 'extension' THEN 'waiting-extension' WHEN 'capturing' THEN 'capturing' WHEN 'extension-retry' THEN 'retrying' ELSE COALESCE(l.status, 'queued') END AS status,
      l.status AS lookupStatus, l.next_attempt_at AS nextAttemptAt,
      CASE WHEN l.status IN ('extension', 'capturing', 'extension-retry') THEN 'Extension capture' ELSE 'Video length' END AS phase,
      COALESCE(NULLIF(l.message, ''), 'A local video length has not been saved yet.') AS message,
      l.updated_at AS updatedAt
      FROM videos v LEFT JOIN video_duration_lookups l ON l.video_id = v.video_id
      LEFT JOIN video_source_availability a ON a.video_id = v.video_id
      WHERE trim(v.duration) = '' AND (l.video_id IS NULL OR l.status IN ('pending', 'running', 'extension', 'capturing', 'extension-retry')
        OR (l.status = 'unavailable' AND l.next_attempt_at NOT IN ('', 'never') AND l.next_attempt_at <= ?
          AND (a.status = 'unavailable' OR l.updated_at <= ?)))
      ORDER BY CASE l.status WHEN 'running' THEN 0 WHEN 'pending' THEN 1 WHEN 'unavailable' THEN 2 ELSE 3 END,
        v.last_seen DESC`).all(new Date().toISOString(), new Date(Date.now() - backgroundDurationUnavailableRetryMs).toISOString())
      .map(item => ({ ...item, retryAction: !item.lookupStatus || ['pending', 'extension', 'extension-retry'].includes(item.lookupStatus) || item.lookupStatus === 'unavailable' && item.nextAttemptAt !== 'never' ? { type: 'video-length', id: item.videoId } : null }));
    const durationLimits = database.prepare(`SELECT v.video_id AS videoId, v.title, v.channel, 'unavailable' AS status,
      a.status AS sourceAvailabilityStatus, 'Video length' AS phase, l.message, l.updated_at AS updatedAt
      FROM video_duration_lookups l JOIN videos v ON v.video_id = l.video_id
      LEFT JOIN video_source_availability a ON a.video_id = v.video_id
      WHERE trim(v.duration) = '' AND l.status = 'unavailable' AND l.next_attempt_at = 'never'
      ORDER BY l.updated_at DESC`).all()
      .map(item => ({ ...item, retryAction: ['private', 'removed', 'unavailable'].includes(item.sourceAvailabilityStatus) ? { type: 'video-length', id: item.videoId } : null }));
    const comments = database.prepare(`SELECT c.video_id AS videoId, v.title, v.channel, c.status,
      'Comments' AS phase, c.message, c.updated_at AS updatedAt
      FROM video_comments c JOIN videos v ON v.video_id = c.video_id
      WHERE c.status IN ('loading', 'error')
        AND NOT EXISTS (SELECT 1 FROM torrent_media_sources t WHERE t.video_id = c.video_id)
        AND NOT EXISTS (SELECT 1 FROM external_media_sources x WHERE x.video_id = c.video_id)
      ORDER BY c.updated_at DESC`).all()
      .map(item => ({ ...item, retryAction: item.status === 'error' ? { type: 'comments', id: item.videoId } : null }));
    const commentBackfillCounts = database.prepare(`SELECT status, COUNT(*) AS count FROM comment_backfill_queue GROUP BY status`).all();
    const commentBackfillCountMap = Object.fromEntries(commentBackfillCounts.map(item => [item.status, Number(item.count) || 0]));
    const commentBackfillTotal = Object.values(commentBackfillCountMap).reduce((sum, count) => sum + count, 0);
    const commentBackfillRemaining = (commentBackfillCountMap.queued || 0) + (commentBackfillCountMap.retry || 0) + (commentBackfillCountMap.running || 0);
    const commentBackfillItems = database.prepare(`SELECT q.video_id AS videoId, COALESCE(v.title, q.video_id) AS title,
      COALESCE(v.channel, '') AS channel, q.status, 'Expand to 1,000 comments' AS phase,
      q.message, q.attempts, q.next_attempt_at AS nextAttemptAt, q.updated_at AS updatedAt
      FROM comment_backfill_queue q LEFT JOIN videos v ON v.video_id = q.video_id
      WHERE q.status IN ('running', 'queued', 'retry')
      ORDER BY CASE q.status WHEN 'running' THEN 0 WHEN 'retry' THEN 1 ELSE 2 END, q.created_at LIMIT 20`).all()
      .map(item => ({ ...item, retryAction: item.status === 'retry' ? { type: 'comment-backfill', id: item.videoId } : null }));
    const commentBackfillLimit = commentBackfillConcurrency();
    const channelCaptureRows = database.prepare(`SELECT capture_id AS id, channel_key AS channel,
      tab_key AS tab, status, phase, message, video_count AS videoCount, created_at AS createdAt,
      updated_at AS updatedAt
      FROM channel_captures WHERE status IN ('opening', 'queued', 'collecting', 'error', 'failed', 'stale')
      ORDER BY CASE WHEN status IN ('opening', 'collecting') AND updated_at > ? THEN 0
        WHEN status = 'queued' THEN 1 ELSE 2 END, updated_at DESC`).all(staleChannelBefore);
    const freshActiveChannelKeys = new Set(channelCaptureRows
      .filter(item => ['opening', 'collecting'].includes(item.status) && Date.now() - Date.parse(item.updatedAt) <= backgroundCaptureStaleMs)
      .map(item => item.channel));
    const canAdvanceChannelCaptures = reportedNetworkMode() === 'online' && connectivityStatus.available !== false;
    const channelCaptures = channelCaptureRows.map(item => {
        const ageMs = Date.now() - Date.parse(item.updatedAt);
        const stale = item.status === 'stale' || ['opening', 'collecting'].includes(item.status) && ageMs > backgroundCaptureStaleMs;
        const orphanedQueue = item.status === 'queued' && canAdvanceChannelCaptures && !freshActiveChannelKeys.has(item.channel) && ageMs > backgroundCaptureStaleMs;
        const terminalFailure = ['error', 'failed', 'stale'].includes(item.status);
        return {
          ...item,
          ...(stale || orphanedQueue ? {
            status: 'stale', phase: 'stalled',
            message: orphanedQueue
              ? 'This section has waited more than five minutes without an active channel capture. Saved videos remain available; revisit this channel if prefetch has stopped.'
              : 'No extension progress for five minutes. Captured videos remain saved; revisit this channel if capture has stopped.'
          } : {}),
          title: `${item.channel} · ${item.tab}`,
          retryAction: stale || orphanedQueue || terminalFailure ? { type: 'channel-capture', id: item.id } : null
        };
      });
    const channelMetadata = [...channelLookups.entries()]
      .filter(([, lookup]) => lookup.status === 'loading')
      .map(([videoId, lookup]) => {
        const video = database.prepare('SELECT title, channel FROM videos WHERE video_id = ?').get(videoId);
        return { videoId, title: video?.title || videoId, channel: video?.channel || '', status: 'running', phase: 'Channel details', message: lookup.message || 'Looking up channel details.' };
      });
    const searchSessions = database.prepare(`SELECT s.search_id AS id, s.query AS title, s.status,
      'YouTube search capture' AS phase,
      (SELECT COUNT(*) FROM search_results r WHERE r.search_id = s.search_id) AS resultCount,
      s.updated_at AS updatedAt
      FROM search_sessions s WHERE s.status IN ('collecting', 'error', 'failed', 'stale') ORDER BY s.updated_at DESC`).all()
      .map(item => {
        const stale = item.status === 'stale' || item.status === 'collecting' && Date.now() - Date.parse(item.updatedAt) > backgroundCaptureStaleMs;
        const terminalFailure = ['error', 'failed', 'stale'].includes(item.status);
        return {
          ...item,
          status: stale ? 'stale' : item.status,
          retryAction: stale || terminalFailure ? { type: 'search', id: item.id } : null,
          message: stale
            ? `No new results for five minutes. ${item.resultCount} captured results remain saved; run the search again if you need more.`
            : `${item.resultCount} results stored so far.`
        };
      });
    const preparation = ['queued', 'running', 'paused'].includes(offlinePreparation.status)
      ? [{ id: 'offline-preparation', title: 'Offline library preparation', status: offlinePreparation.status,
          phase: offlinePreparation.phase, message: offlinePreparation.message,
          progress: offlinePreparation.total ? Math.round(offlinePreparation.completed * 100 / offlinePreparation.total) : null,
          completed: offlinePreparation.completed, total: offlinePreparation.total }]
      : [];
    const groups = [
      { key: 'media-folder-imports', label: 'Media folder imports', description: 'Stable files copied into the media folder are integrity-checked before becoming playable.', items: mediaFolderImportRows },
      { key: 'active-media', label: 'Active media downloads', items: activeMedia },
      { key: 'queued-media', label: 'Queued download attempts', items: queuedMedia },
      { key: 'held-media', label: 'Paused or held downloads', items: heldMedia },
      { key: 'local-metadata', label: 'Downloaded video metadata', items: localMetadata },
      { key: 'video-lengths', label: 'Video lengths', description: 'Metadata only; no media is downloading. Server yt-dlp lookups are paced at about one item every five minutes; the extension is used when yt-dlp cannot provide a length. Server lookups pause Offline and during active download or comment work.', items: durationRows },
      { key: 'video-length-limits', label: 'Known video-length limits', items: durationLimits },
      { key: 'comments', label: 'Comment collection', items: comments },
      { key: 'comment-backfill', label: 'Historical comment expansion',
        description: `${commentBackfillTotal - commentBackfillRemaining}/${commentBackfillTotal} existing snapshots processed. Up to ${commentBackfillLimit} comment fetches run in parallel while you browse; a new batch starts about once per minute while Online. Showing up to 20 next items.`,
        items: commentBackfillItems, totalCount: commentBackfillRemaining },
      { key: 'channel-captures', label: 'Channel section captures', items: channelCaptures },
      { key: 'channel-metadata', label: 'Channel detail lookups', items: channelMetadata },
      { key: 'searches', label: 'YouTube search captures', items: searchSessions },
      { key: 'offline-preparation', label: 'Offline preparation', items: preparation }
    ].map(group => ({ ...group, count: group.totalCount ?? group.items.length }));
    sendJson(response, 200, {
      updatedAt: new Date().toISOString(), mode: reportedNetworkMode(),
      totalItems: groups.reduce((total, group) => total + group.count, 0), groups
    });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/search-sessions') {
    try {
      if (mediaDiscoveryPaused()) { const mode = reportedNetworkMode(); sendJson(response, 409, { error: mode === 'preparing' ? 'Search collection is paused while YourTube is switching to Offline.' : 'Search collection is unavailable in Offline mode.', mode }); return; }
      const parsed = await readBody(request);
      if (mediaDiscoveryPaused()) { const mode = reportedNetworkMode(); sendJson(response, 409, { error: mode === 'preparing' ? 'Search collection is paused while YourTube is switching to Offline.' : 'Search collection is unavailable in Offline mode.', mode }); return; }
      const searchId = String(parsed.searchId || '');
      const query = String(parsed.query || '').trim().slice(0, 200);
      if (!/^[a-f0-9-]{36}$/i.test(searchId) || !query) { sendJson(response, 400, { error: 'A search id and query are required.' }); return; }
      const now = new Date().toISOString();
      database.prepare(`INSERT INTO search_sessions (search_id, query, status, updated_at) VALUES (?, ?, 'collecting', ?)
        ON CONFLICT(search_id) DO UPDATE SET query = excluded.query, status = 'collecting', updated_at = excluded.updated_at`).run(searchId, query, now);
      database.prepare('DELETE FROM search_results WHERE search_id = ?').run(searchId);
      sendJson(response, 201, { searchId, query, status: 'collecting' });
    } catch { sendJson(response, 400, { error: 'Request body must be valid JSON.' }); }
    return;
  }

  const searchSessionMatch = /^\/api\/search-sessions\/([a-f0-9-]{36})$/i.exec(url.pathname);
  if (request.method === 'GET' && searchSessionMatch) {
    const session = database.prepare('SELECT search_id AS searchId, query, status, updated_at AS updatedAt FROM search_sessions WHERE search_id = ?').get(searchSessionMatch[1]);
    if (!session) { sendJson(response, 404, { error: 'Search session not found.' }); return; }
    if (session.status === 'collecting' && Date.now() - Date.parse(session.updatedAt) > backgroundCaptureStaleMs) {
      session.status = 'stale';
      session.message = 'No new results arrived for five minutes. Existing captured results are still available.';
    } else if (session.status === 'stale') session.message = 'No new results arrived for five minutes. Existing captured results are still available.';
    const videos = database.prepare(`
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.avatar, v.duration, v.meta, v.kind, v.section, v.topic,
        v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge, sr.position, d.acquired_at AS acquiredAt,
        CASE WHEN d.video_id IS NULL THEN 0 ELSE 1 END AS downloaded, COALESCE(w.view_count, 0) AS viewCount
      FROM search_results sr JOIN videos v ON v.video_id = sr.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
      LEFT JOIN video_views w ON w.video_id = v.video_id
      WHERE sr.search_id = ? ORDER BY sr.position ASC
    `).all(searchSessionMatch[1]);
    sendJson(response, 200, { ...session, videos });
    return;
  }

  if (request.method === 'POST' && searchSessionMatch) {
    if (String(request.headers.origin || '') !== `http://${request.headers.host || ''}`) { sendJson(response, 403, { error: 'Search display acknowledgement must come from YourTube.' }); return; }
    const result = database.prepare("UPDATE search_sessions SET status = 'displayed', updated_at = ? WHERE search_id = ? AND status = 'ready'").run(new Date().toISOString(), searchSessionMatch[1]);
    sendJson(response, result.changes ? 200 : 409, { status: result.changes ? 'displayed' : 'not-ready' });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/search-sync' && extensionOrigin) {
    try {
      const parsed = await readBody(request);
      if (mediaDiscoveryPaused()) { const mode = reportedNetworkMode(); sendJson(response, 409, { error: mode === 'preparing' ? 'New media discovery is paused while YourTube is switching to Offline.' : 'YourTube is offline.', mode }); return; }
      const searchId = String(parsed.searchId || '');
      const query = String(parsed.query || '').trim().slice(0, 200);
      const session = /^[a-f0-9-]{36}$/i.test(searchId)
        ? database.prepare('SELECT query, status FROM search_sessions WHERE search_id = ?').get(searchId)
        : null;
      if (!session || query !== session.query || session.status === 'displayed') { sendJson(response, 404, { error: 'Search session is missing or no longer active.' }); return; }
      const incomingVideos = Array.isArray(parsed.videos) ? parsed.videos.slice(0, 500) : [];
      const now = new Date().toISOString();
      let acceptedVideos = 0;
      database.exec('BEGIN IMMEDIATE');
      try {
        incomingVideos.forEach((raw, position) => {
          const video = cleanVideo({ ...raw, section: 'search', topic: '', topicQuery: query }, position);
          if (!video) return;
          recordExtensionDuration(parsed.extensionVersion, video, 'search', now);
          database.prepare(`INSERT INTO videos (video_id, url, title, channel, channel_key, channel_url, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'search', ?, ?, ?, ?)
            ON CONFLICT(video_id) DO UPDATE SET url = excluded.url, title = excluded.title, channel = excluded.channel,
              channel_key = CASE WHEN excluded.channel_key <> '' THEN excluded.channel_key ELSE videos.channel_key END,
              channel_url = CASE WHEN excluded.channel_url <> '' THEN excluded.channel_url ELSE videos.channel_url END,
              thumbnail = CASE WHEN EXISTS (SELECT 1 FROM video_thumbnail_assets WHERE video_id = videos.video_id)
                THEN videos.thumbnail ELSE excluded.thumbnail END,
              avatar = excluded.avatar,
              duration = CASE WHEN trim(excluded.duration) <> '' THEN excluded.duration ELSE videos.duration END,
              meta = excluded.meta, topic = CASE WHEN trim(excluded.topic) <> '' THEN excluded.topic ELSE videos.topic END,
              last_seen = excluded.last_seen`)
            .run(video.id, video.url, video.title, video.channel, video.channelKey, video.channelUrl, video.thumbnail, video.avatar, video.duration, video.meta, video.kind, video.topic, video.position, now, now);
          if (video.kind === 'short') {
            database.prepare("UPDATE videos SET kind = 'short' WHERE video_id = ?").run(video.id);
            isolateShortFromStandardFlows(video.id);
          }
          saveVideoPublication(video.id, video);
          database.prepare(`INSERT INTO search_results (search_id, video_id, position) VALUES (?, ?, ?)
            ON CONFLICT(search_id, video_id) DO UPDATE SET position = excluded.position`).run(searchId, video.id, video.position);
          database.prepare(`INSERT INTO video_provisions (video_id, category, first_seen, last_seen) VALUES (?, 'search', ?, ?)
            ON CONFLICT(video_id, category) DO UPDATE SET last_seen = excluded.last_seen`).run(video.id, now, now);
          recordVideoProvenance(video.id, raw.provenance, now, {
            sourceType: 'search', sourceKey: searchId, sourceLabel: `YouTube search · ${query}`,
            sourceUrl: 'https://www.youtube.com/results'
          });
          acceptedVideos += 1;
        });
        // A user may open a result while the YouTube tab is still collecting.
        // Keep that search's recommendation candidates growing as new stubs arrive.
        const historyExists = database.prepare('SELECT 1 FROM search_history WHERE search_id = ?').get(searchId);
        if (historyExists) {
          const nextPosition = database.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS position FROM search_history_results WHERE search_id = ?').get(searchId).position;
          const addHistoryResult = database.prepare(`INSERT OR IGNORE INTO search_history_results (search_id, video_id, position) VALUES (?, ?, ?)`);
          const historyCount = database.prepare('SELECT COUNT(*) AS count FROM search_history_results WHERE search_id = ?').get(searchId).count;
          const newSearchResults = database.prepare('SELECT video_id FROM search_results WHERE search_id = ? ORDER BY position').all(searchId);
          let position = Math.max(nextPosition, historyCount);
          for (const item of newSearchResults) {
            if (addHistoryResult.run(searchId, item.video_id, position).changes) position += 1;
          }
        }
        if (parsed.complete === true) database.prepare("UPDATE search_sessions SET status = 'ready', updated_at = ? WHERE search_id = ?").run(now, searchId);
        else database.prepare("UPDATE search_sessions SET status = 'collecting', updated_at = ? WHERE search_id = ? AND status IN ('collecting', 'stale')").run(now, searchId);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      scheduleBackgroundDurationLookup();
      sendJson(response, 200, { acceptedVideos, status: parsed.complete === true ? 'ready' : 'collecting', mode: reportedNetworkMode() });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Search results could not be saved.' });
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/channel-sync' && extensionOrigin) {
    try {
      const parsed = await readBody(request);
      if (mediaDiscoveryPaused()) { const mode = reportedNetworkMode(); sendJson(response, 409, { error: mode === 'preparing' ? 'New media discovery is paused while YourTube is switching to Offline.' : 'YourTube is offline.', mode }); return; }
      const captureId = String(parsed.captureId || '');
      const session = /^[a-f0-9-]{36}$/i.test(captureId)
        ? database.prepare('SELECT channel_key AS channelKey, tab_key AS tab, created_at AS createdAt FROM channel_captures WHERE capture_id = ?').get(captureId)
        : null;
      const channelKey = cleanChannelKey(parsed.channel?.key || parsed.channelKey);
      if (!session || channelKey !== session.channelKey || (parsed.tab && parsed.tab !== session.tab)) {
        sendJson(response, 404, { error: 'Channel capture is missing or no longer active.' }); return;
      }
      const now = new Date().toISOString();
      const channel = parsed.channel && typeof parsed.channel === 'object' ? parsed.channel : {};
      const name = cleanChannelName(channel.name);
      const description = String(channel.description || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
      const avatar = safeImage(channel.avatar);
      const banner = safeImage(channel.banner);
      const subscriberCount = cleanRepeatedLabel(channel.subscriberCount).slice(0, 80);
      const videoCount = cleanRepeatedLabel(channel.videoCount).slice(0, 80);
      const channelUrl = `https://www.youtube.com/${channelKey}`;
      const channelOwnsVideoTab = ['videos', 'shorts', 'streams'].includes(session.tab);
      const incomingVideos = Array.isArray(parsed.videos) ? parsed.videos.slice(0, 500) : [];
      let acceptedVideos = 0;
      let phase = '';
      let captureStatus = '';
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare(`INSERT INTO channels (channel_key, channel_url, name, description, avatar, banner, subscriber_count, video_count, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(channel_key) DO UPDATE SET channel_url = excluded.channel_url,
            name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE channels.name END,
            description = CASE WHEN excluded.description <> '' THEN excluded.description ELSE channels.description END,
            avatar = CASE WHEN excluded.avatar <> '' THEN excluded.avatar ELSE channels.avatar END,
            banner = CASE WHEN excluded.banner <> '' THEN excluded.banner ELSE channels.banner END,
            subscriber_count = CASE WHEN excluded.subscriber_count <> '' THEN excluded.subscriber_count ELSE channels.subscriber_count END,
            video_count = CASE WHEN excluded.video_count <> '' THEN excluded.video_count ELSE channels.video_count END,
            updated_at = excluded.updated_at`)
          .run(channelKey, channelUrl, name, description, avatar, banner, subscriberCount, videoCount, now, now);
        const upsertChannelVideo = database.prepare(`INSERT INTO videos
          (video_id, url, title, channel, channel_key, channel_url, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'channel', '', ?, ?, ?)
          ON CONFLICT(video_id) DO UPDATE SET title = excluded.title,
            channel = CASE WHEN trim(excluded.channel) <> '' THEN excluded.channel
              WHEN lower(trim(videos.channel)) IN ('youtube', 'channel unavailable') THEN '' ELSE videos.channel END,
            channel_key = CASE WHEN excluded.channel_key <> '' THEN excluded.channel_key ELSE videos.channel_key END,
            channel_url = CASE WHEN excluded.channel_url <> '' THEN excluded.channel_url ELSE videos.channel_url END,
            section = CASE WHEN videos.section = 'channel' THEN excluded.section ELSE videos.section END,
            thumbnail = CASE WHEN EXISTS (SELECT 1 FROM video_thumbnail_assets WHERE video_id = videos.video_id)
              THEN videos.thumbnail WHEN excluded.thumbnail <> '' THEN excluded.thumbnail ELSE videos.thumbnail END,
            avatar = CASE WHEN excluded.avatar <> '' THEN excluded.avatar ELSE videos.avatar END,
            duration = CASE WHEN trim(excluded.duration) <> '' AND
              (trim(videos.duration) = '' OR upper(trim(videos.duration)) IN ('LIVE', 'UPCOMING') OR upper(trim(excluded.duration)) NOT IN ('LIVE', 'UPCOMING'))
              THEN excluded.duration ELSE videos.duration END,
            meta = CASE WHEN excluded.meta <> '' THEN excluded.meta ELSE videos.meta END,
            last_seen = videos.last_seen`);
        const saveItem = database.prepare(`INSERT INTO channel_items (channel_key, video_id, tab_key, position, added_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(channel_key, video_id, tab_key) DO UPDATE SET position = excluded.position, added_at = excluded.added_at`);
        incomingVideos.forEach((raw, position) => {
          const channelName = cleanChannelName(raw.channel) || (channelOwnsVideoTab ? name : '');
          const video = cleanVideo({
            ...raw,
            channel: channelName,
            channelKey: raw.channelKey || (channelOwnsVideoTab ? channelKey : ''),
            channelUrl: raw.channelUrl || (channelOwnsVideoTab ? channelUrl : '')
          }, position);
          if (!video) return;
          recordExtensionDuration(parsed.extensionVersion, video, 'channel', now);
          upsertChannelVideo.run(video.id, video.url, video.title, video.channel, video.channelKey, video.channelUrl,
            video.thumbnail, video.avatar || avatar, video.duration, video.meta, video.kind, video.position, now, now);
          if (video.kind === 'short') {
            database.prepare("UPDATE videos SET kind = 'short' WHERE video_id = ?").run(video.id);
            isolateShortFromStandardFlows(video.id);
          }
          saveVideoPublication(video.id, video);
          saveItem.run(channelKey, video.id, session.tab, video.position, now);
          const channelTabLabel = ({ home: 'Home', videos: 'Videos', shorts: 'Shorts', streams: 'Live', playlists: 'Playlists', community: 'Community' })[session.tab] || 'Videos';
          recordVideoProvenance(video.id, raw.provenance, now, {
            sourceType: 'channel', sourceKey: `${channelKey}:${session.tab}`,
            sourceLabel: `Channel · ${name || channelKey} · ${channelTabLabel}`, sourceUrl: channelUrl
          });
          const savedDuration = database.prepare('SELECT duration FROM videos WHERE video_id = ?').get(video.id)?.duration || '';
          if (/^UPCOMING$/i.test(String(savedDuration).trim())) {
            const retryAt = new Date(Date.now() + 6 * 60 * 60_000).toISOString();
            setDurationLookup(video.id, 'upcoming', 'YouTube marks this video as Upcoming. Its length will be checked again after the scheduled start.', retryAt);
          } else if (savedDuration) {
            setDurationLookup(video.id, 'ready', 'Video length captured from the channel page.');
            database.prepare('UPDATE video_duration_lookups SET extension_attempts = 0 WHERE video_id = ?').run(video.id);
          } else {
            queueExtensionMetadataCapture(video.id, 'Channel capture did not include a video length.');
          }
          acceptedVideos += 1;
        });
        if (name && channelOwnsVideoTab) {
          database.prepare(`UPDATE videos SET channel = ?
            WHERE (channel_key = ? OR video_id IN (
              SELECT video_id FROM channel_items WHERE channel_key = ? AND tab_key IN ('videos', 'shorts', 'streams')
            )) AND (trim(channel) = '' OR lower(trim(channel)) IN ('youtube', 'channel unavailable'))`)
            .run(name, channelKey, channelKey);
        }
        const complete = parsed.complete === true;
        const finalFailure = parsed.final === true && !complete;
        const capturedVideoCount = database.prepare('SELECT COUNT(*) AS count FROM channel_items WHERE channel_key = ? AND tab_key = ?').get(channelKey, session.tab).count;
        phase = complete ? 'complete' : finalFailure ? 'incomplete' : parsed.phase === 'priority' ? 'priority' : 'background';
        const captureMessage = String(parsed.message || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
        captureStatus = finalFailure ? 'error' : complete ? 'complete' : 'collecting';
        database.prepare(`UPDATE channel_captures SET
          status = CASE WHEN status = 'complete' THEN 'complete' ELSE ? END,
          phase = CASE WHEN status = 'complete' THEN 'complete' ELSE ? END,
          video_count = ?, message = CASE WHEN status = 'complete' THEN message ELSE ? END,
          updated_at = ? WHERE capture_id = ?`)
          .run(captureStatus, phase, capturedVideoCount, finalFailure ? captureMessage : '', now, captureId);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      scheduleBackgroundDurationLookup();
      sendJson(response, 200, { captureId, channelKey, acceptedVideos, phase, status: captureStatus, mode: reportedNetworkMode() });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      const invalidPayload = error instanceof SyntaxError;
      if (!tooLarge && !invalidPayload) console.error('[channel-sync] Could not persist captured channel data:', error);
      sendJson(response, tooLarge ? 413 : invalidPayload ? 400 : 500, { error: tooLarge ? 'Request too large' : invalidPayload ? 'Invalid channel data payload.' : 'Channel data could not be saved; retry the capture.' });
    }
    return;
  }

  const recommendationsMatch = /^\/api\/videos\/([A-Za-z0-9_-]{11})\/recommendations$/.exec(url.pathname);
  if (request.method === 'GET' && recommendationsMatch) {
    const current = database.prepare('SELECT topic FROM videos WHERE video_id = ?').get(recommendationsMatch[1]);
    if (!current) { sendJson(response, 404, { error: 'Video is not in the local feed.' }); return; }
    const downloadedUnwatchedQuery = database.prepare(`
      SELECT v.video_id AS id, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.duration, v.kind, v.topic,
        v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
        d.acquired_at AS acquiredAt, d.expires_at AS expiresAt, COALESCE(p.current_time, 0) AS currentTime,
        COALESCE(p.duration, 0) AS progressDuration, COALESCE(p.completed, 0) AS completed,
        1 AS downloaded, COALESCE(w.view_count, 0) AS viewCount
      FROM videos v JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
      LEFT JOIN video_progress p ON p.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      WHERE v.video_id <> ? AND v.kind <> 'short' AND COALESCE(p.completed, 0) = 0
        AND (COALESCE(p.duration, 0) <= 0 OR p.current_time < p.duration * 0.95)
      ORDER BY d.acquired_at DESC
    `);
    const localOnlyRecommendations = url.searchParams.get('localOnly') === '1';
    let downloadedUnwatched = [];
    for (const video of downloadedUnwatchedQuery.iterate(recommendationsMatch[1])) {
      const mediaPath = getStoredMediaPath(video.id);
      if (localOnlyRecommendations && !mediaPath) continue;
      downloadedUnwatched.push({
        ...video,
        localMediaAvailable: Boolean(mediaPath),
        mediaExtension: mediaPath ? path.extname(mediaPath).slice(1).toLowerCase() : ''
      });
      if (downloadedUnwatched.length >= 12) break;
    }
    const deletingSoon = autoDeleteEnabled ? database.prepare(`
      SELECT v.video_id AS id, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.duration, v.kind, v.topic,
        v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
        d.expires_at AS expiresAt, d.acquired_at AS acquiredAt,
        COALESCE(p.current_time, 0) AS currentTime, COALESCE(p.duration, 0) AS progressDuration,
        COALESCE(p.completed, 0) AS completed, 1 AS downloaded, COALESCE(w.view_count, 0) AS viewCount
      FROM videos v JOIN downloads d ON d.video_id = v.video_id AND d.status = 'ready'
      LEFT JOIN video_progress p ON p.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      WHERE v.video_id <> ? AND v.kind <> 'short' AND d.expires_at > ? AND d.expires_at <= ?
        AND NOT EXISTS (SELECT 1 FROM video_preferences pref WHERE pref.video_id = v.video_id AND pref.kept = 1)
      ORDER BY d.expires_at ASC LIMIT 12
    `).all(recommendationsMatch[1], new Date().toISOString(), new Date(Date.now() + 60 * 60 * 1000).toISOString()) : [];
    const deletingSoonIds = new Set(deletingSoon.map(video => video.id));
    downloadedUnwatched = downloadedUnwatched.filter(video => !deletingSoonIds.has(video.id));
    const selectedIds = new Set([...downloadedUnwatched, ...deletingSoon].map(video => video.id));
    const recentSearches = database.prepare('SELECT search_id AS searchId, query, selected_video_id AS selectedVideoId FROM search_history ORDER BY searched_at DESC LIMIT 100').all();
    const searchCandidates = database.prepare(`
      SELECT v.video_id AS id, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.duration, v.kind, v.topic,
        v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
        COALESCE(d.status, '') = 'ready' AS downloaded,
        CASE WHEN d.status = 'ready' THEN d.acquired_at ELSE v.last_seen END AS acquiredAt,
        COALESCE(p.current_time, 0) AS currentTime, COALESCE(p.duration, 0) AS progressDuration,
        COALESCE(p.completed, 0) AS completed, COALESCE(w.view_count, 0) AS viewCount
      FROM search_history_results sr JOIN videos v ON v.video_id = sr.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id
      LEFT JOIN video_progress p ON p.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      WHERE sr.search_id = ? AND v.video_id <> ? AND v.kind <> 'short'
        AND COALESCE(p.current_time, 0) <= 0 AND COALESCE(p.completed, 0) = 0
        AND COALESCE(w.view_count, 0) = 0
        AND NOT EXISTS (SELECT 1 FROM search_history clicked WHERE clicked.selected_video_id = v.video_id)
        AND NOT EXISTS (SELECT 1 FROM search_history_clicks clicked WHERE clicked.video_id = v.video_id)
      ORDER BY sr.position ASC LIMIT 100
    `);
    const searchRecommendations = [];
    for (const search of recentSearches) {
      const candidate = searchCandidates.all(search.searchId, search.selectedVideoId || '').find(video => !selectedIds.has(video.id));
      if (candidate) {
        candidate.searchQuery = search.query;
        candidate.searchId = search.searchId;
        searchRecommendations.push(candidate);
        selectedIds.add(candidate.id);
      }
      if (searchRecommendations.length >= 12) break;
    }
    const homepageStubs = database.prepare(`
      SELECT v.video_id AS id, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl, v.thumbnail, v.duration, v.kind, v.topic,
        v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
        CASE WHEN d.status = 'ready' THEN d.acquired_at ELSE v.last_seen END AS acquiredAt,
        COALESCE(p.current_time, 0) AS currentTime, COALESCE(p.duration, 0) AS progressDuration,
        COALESCE(p.completed, 0) AS completed,
        CASE WHEN d.status = 'ready' THEN 1 ELSE 0 END AS downloaded, COALESCE(w.view_count, 0) AS viewCount
      FROM videos v JOIN video_provisions vp ON vp.video_id = v.video_id AND vp.category = 'homepage'
      LEFT JOIN downloads d ON d.video_id = v.video_id
      LEFT JOIN video_progress p ON p.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      WHERE v.video_id <> ? AND v.kind <> 'short' AND COALESCE(d.status, '') <> 'ready'
      ORDER BY v.last_seen DESC, v.position ASC, v.first_seen DESC LIMIT 48
    `).all(recommendationsMatch[1]).filter(video => !selectedIds.has(video.id));
    sendJson(response, 200, { downloadedUnwatched, deletingSoon, autoDeleteEnabled, searchRecommendations: mediaDiscoveryPaused() ? [] : searchRecommendations, homepageStubs: mediaDiscoveryPaused() ? [] : homepageStubs });
    return;
  }

  const commentsMatch = /^\/api\/videos\/([A-Za-z0-9_-]{11})\/comments$/.exec(url.pathname);
  if (request.method === 'GET' && commentsMatch) {
    const id = commentsMatch[1];
    const video = database.prepare('SELECT video_id FROM videos WHERE video_id = ?').get(id);
    if (!video) { sendJson(response, 404, { error: 'Video is not in the local feed.' }); return; }
    if (videoSourceProvider(id) === 'torrent') {
      const current = getComments(id);
      const tvmaze = getTorrentTvmazeMetadata(id);
      sendJson(response, 200, { ...current, tvmaze });
      return;
    }
    if (videoSourceProvider(id) === 'x') {
      if (reportedNetworkMode() === 'online' && connectivityStatus.available !== false) {
        queueBrowserMetadataCapture(id, 'x', 'replies');
      }
      sendJson(response, 200, getComments(id));
      return;
    }
    if (!isYouTubeMediaSource(id)) { sendJson(response, 200, unavailableCommentsForSource(id)); return; }
    const cached = getComments(id);
    const sourceUnavailable = isYouTubeSourceUnavailable(id);
    if (sourceUnavailable && cached?.status !== 'ready') {
      const state = youtubeSourceAvailability(id);
      sendJson(response, 200, localizeUnavailableSourceComments(id, { status: 'unavailable', comments: cached?.comments || [], message: state?.reason || cached?.message || 'YouTube reports this video as unavailable.' }));
      return;
    }
    if (networkMode === 'offline' && (!cached || cached.status === 'error')) {
      sendJson(response, 200, { status: 'unavailable', comments: [], message: cached?.message || 'Comments were not cached before Offline mode was enabled.' });
      return;
    }
    if (cached && cached.status !== 'error') {
      if (!sourceUnavailable && networkMode !== 'offline' && commentsNeedThreadRefresh(cached) && !commentJobs.has(id)) {
        beginComments(id, { preserveExisting: true, refreshThreadStructure: true });
      }
      if (!sourceUnavailable && !cached.channel && networkMode !== 'offline') beginChannelLookup(id);
      sendJson(response, 200, localizeUnavailableSourceComments(id, getComments(id) || cached));
      return;
    }
    beginComments(id);
    sendJson(response, 200, getComments(id) || { status: 'loading', comments: [], message: 'Loading comments…' });
    return;
  }

  const videoMatch = /^\/api\/videos\/([A-Za-z0-9_-]{11})$/.exec(url.pathname);
  if (request.method === 'POST' && url.pathname === '/api/extension/acquisition-event' && localExtensionRequest) {
    try {
      const body = await readBody(request, 32_000);
      const eventUuid = String(body.eventUuid || '').trim();
      const runId = String(body.runId || '').trim();
      const acquisitionId = String(body.acquisitionId || '').trim();
      const action = String(body.action || '').trim();
      const allowedActions = new Set([
        'acquisition.run.started', 'acquisition.run.completed', 'acquisition.run.failed', 'acquisition.run.paused',
        'acquisition.job.started', 'acquisition.job.completed', 'acquisition.job.failed', 'acquisition.job.interrupted'
      ]);
      const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!uuidPattern.test(eventUuid) || !uuidPattern.test(runId) || !allowedActions.has(action)
        || (action.startsWith('acquisition.job.') && !uuidPattern.test(acquisitionId))) {
        sendJson(response, 400, { error: 'A valid event UUID, run UUID, acquisition UUID for job events, and supported action are required.' });
        return;
      }
      const jobId = String(body.jobId || '').slice(0, 100);
      const provider = String(body.provider || '').slice(0, 40);
      const isRunEvent = action.startsWith('acquisition.run.');
      let receipt;
      database.exec('BEGIN IMMEDIATE');
      try {
        const existing = database.prepare('SELECT event_id AS eventId FROM system_action_ledger_receipts WHERE client_event_uuid = ?').get(eventUuid);
        if (existing) receipt = { eventId: existing.eventId, duplicate: true };
        else {
          const eventId = recordSystemAction({
            actor: 'extension', action, entityType: isRunEvent ? 'automatic-acquisition-run' : 'automatic-acquisition',
            entityId: isRunEvent ? runId : acquisitionId,
            outcome: String(body.outcome || '').slice(0, 120), reasonCode: String(body.reasonCode || '').slice(0, 120),
            sourceComponent: 'extension-acquisition-scheduler', ruleId: 'independent-source-scheduler-v1',
            details: {
              runId, acquisitionId, jobId, provider,
              clientOccurredAt: String(body.occurredAt || '').slice(0, 40),
              details: body.details && typeof body.details === 'object' ? body.details : {}
            }
          });
          database.prepare('INSERT INTO system_action_ledger_receipts (client_event_uuid, event_id, received_at) VALUES (?, ?, ?)')
            .run(eventUuid, eventId, new Date().toISOString());
          receipt = { eventId, duplicate: false };
        }
        database.exec('COMMIT');
      } catch (error) {
        try { database.exec('ROLLBACK'); } catch {}
        throw error;
      }
      sendJson(response, 200, { ok: true, ...receipt });
    } catch (error) {
      const message = String(error?.message || error).slice(0, 300);
      const busy = error?.code === 'SQLITE_BUSY' || error?.errcode === 5 || /database is locked|database is busy/i.test(message);
      sendJson(response, busy ? 503 : 400, { error: message });
    }
    return;
  }
  if (request.method === 'GET' && url.pathname === '/api/system-ledger') {
    const videoId = String(url.searchParams.get('videoId') || '').trim();
    const entityId = String(url.searchParams.get('entityId') || '').trim().slice(0, 200);
    const entityType = String(url.searchParams.get('entityType') || '').trim().slice(0, 80);
    const action = String(url.searchParams.get('action') || '').trim().slice(0, 120);
    const limit = Math.max(1, Math.min(200, Number.parseInt(url.searchParams.get('limit') || '50', 10) || 50));
    const before = Math.max(0, Number.parseInt(url.searchParams.get('before') || '0', 10) || 0);
    if (videoId && !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      sendJson(response, 400, { error: 'videoId must be an 11-character media ID.' });
      return;
    }
    const filters = [];
    const parameters = [];
    if (videoId) { filters.push("entity_type = 'video' AND entity_id = ?"); parameters.push(videoId); }
    if (entityId) { filters.push('entity_id = ?'); parameters.push(entityId); }
    if (entityType) { filters.push('entity_type = ?'); parameters.push(entityType); }
    if (action) { filters.push('action = ?'); parameters.push(action); }
    if (before) { filters.push('event_id < ?'); parameters.push(before); }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const rows = database.prepare(`SELECT event_id AS eventId, occurred_at AS occurredAt, actor, action,
      entity_type AS entityType, entity_id AS entityId, outcome, reason_code AS reasonCode,
      source_component AS sourceComponent, rule_id AS ruleId, evidence, details_json AS detailsJson
      FROM system_action_ledger ${where} ORDER BY event_id DESC LIMIT ?`).all(...parameters, limit);
    const events = rows.map(row => {
      let details = {};
      try { details = JSON.parse(row.detailsJson || '{}'); } catch {}
      delete row.detailsJson;
      return { ...row, details };
    });
    sendJson(response, 200, { events, nextBefore: events.at(-1)?.eventId || null, appendOnly: true });
    return;
  }
  const restoreExclusionMatch = /^\/api\/videos\/([A-Za-z0-9_-]{11})\/restore-exclusion$/.exec(url.pathname);
  if (request.method === 'POST' && restoreExclusionMatch) {
    try {
      const id = restoreExclusionMatch[1];
      const result = restoreAcquisitionExclusion(id, {
        actor: 'user', reasonCode: 'false-positive-review'
      });
      if (!result.restored) {
        recordSystemAction({
          actor: 'user', action: 'acquisition.exclusion_restore_rejected', entityType: 'video', entityId: id,
          outcome: result.alreadyAvailable ? 'already-available' : 'no-exclusion-found',
          reasonCode: 'false-positive-review', sourceComponent: 'manual-review',
          details: { requestedAction: 'restore-exclusion' }
        });
        sendJson(response, result.alreadyAvailable ? 200 : 404, result.alreadyAvailable
          ? { restored: false, alreadyAvailable: true }
          : { error: 'No acquisition exclusion exists for this video.' });
        return;
      }
      scheduleBackgroundDurationLookup();
      sendJson(response, 200, { ...result, message: 'The exclusion was reversed and logged. The video can be acquired again.' });
    } catch (error) {
      sendJson(response, 500, { error: 'The acquisition exclusion could not be restored.', detail: sanitizeLedgerText(error.message, 300) });
    }
  }
  const subtitleMatch = /^\/api\/videos\/([A-Za-z0-9_-]{11})\/subtitles\/([1-9]\d{0,2})$/.exec(url.pathname);
  if (subtitleMatch && ['GET', 'HEAD'].includes(request.method)) {
    const id = subtitleMatch[1];
    const number = Number(subtitleMatch[2]);
    const subtitle = torrentSubtitleTracks(id).find(track => track.number === number);
    if (!subtitle) { response.writeHead(404).end('Subtitle track not found'); return; }
    const fileName = `${id}.subtitle-${number}.vtt`;
    const filePath = mediaStorageRoots.map(root => path.join(root.torrents, 'subtitles', fileName)).find(existsSync);
    if (!filePath) { response.writeHead(404).end('Subtitle file not found'); return; }
    let fileInfo;
    try { fileInfo = await stat(filePath); } catch { response.writeHead(404).end('Subtitle file not found'); return; }
    if (!fileInfo.isFile()) { response.writeHead(404).end('Subtitle file not found'); return; }
    response.writeHead(200, {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Content-Length': fileInfo.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    if (request.method === 'HEAD') response.end();
    else createReadStream(filePath).pipe(response);
    return;
  }
  if (request.method === 'POST' && url.pathname === '/api/videos/resolve') {
    try {
      const body = await readBody(request);
      const id = String(body.videoId || '').trim();
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(response, 400, { error: 'Enter a valid 11-character YouTube video ID.' });
        return;
      }
      const existing = database.prepare(`SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey,
          v.channel_url AS channelUrl, v.thumbnail, ${channelAvatarSelect('v')} AS avatar, v.duration, v.topic,
          vm.metadata_json AS metadataJson,
          COALESCE(NULLIF(v.published_at, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt'), '') AS publishedAt,
          COALESCE(NULLIF(v.published_at_precision, ''), CASE WHEN COALESCE(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt'), '') <> '' THEN CASE WHEN instr(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt'), 'T') > 0 THEN 'exact' ELSE 'date' END ELSE '' END, '') AS publishedAtPrecision,
          COALESCE(NULLIF(v.published_age, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAge'), '') AS publishedAge,
          COALESCE(NULLIF(ems.provider, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourceProvider'), 'youtube') AS sourceProvider,
          COALESCE(NULLIF(ems.source_id, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourceId'), '') AS sourceId,
          COALESCE(NULLIF(ems.source_url, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourceUrl'), '') AS sourceUrl,
          d.status AS downloadStatus, d.integrity_status AS integrityStatus, d.integrity_file_size AS localFileSizeBytes,
          COALESCE(w.view_count, 0) AS viewCount, COALESCE(pref.liked, 0) AS liked, COALESCE(pref.kept, 0) AS kept
        FROM videos v LEFT JOIN video_metadata vm ON vm.video_id = v.video_id
        LEFT JOIN external_media_sources ems ON ems.video_id = v.video_id
        LEFT JOIN downloads d ON d.video_id = v.video_id
        LEFT JOIN video_views w ON w.video_id = v.video_id
        LEFT JOIN video_preferences pref ON pref.video_id = v.video_id WHERE v.video_id = ?`).get(id);
      if (existing) {
        existing.details = watchMetadataFromStored(existing.metadataJson);
        existing.provenance = watchVideoProvenance(id);
        existing.keptLocal = keptLocalMediaState(id);
        delete existing.metadataJson;
        sendJson(response, 200, localizeCachedImages(existing));
        return;
      }
      if (isAcquisitionExcluded(id)) {
        const exclusion = database.prepare('SELECT reason, excluded_at AS excludedAt FROM acquisition_exclusions WHERE video_id = ?').get(id);
        recordSystemAction({
          action: 'video.resolve_blocked', entityType: 'video', entityId: id,
          outcome: 'blocked', reasonCode: exclusion?.reason || 'acquisition-excluded',
          sourceComponent: 'video-id-resolver', ruleId: 'acquisition-exclusion-state-v1',
          details: { excludedAt: exclusion?.excludedAt || '' }
        });
        sendJson(response, 409, {
          code: 'acquisition_excluded', error: 'This video is excluded from YourTube acquisition.',
          exclusionReason: exclusion?.reason || '', excludedAt: exclusion?.excludedAt || ''
        });
        return;
      }
      if (mediaDiscoveryPaused()) {
        recordSystemAction({
          action: 'video.resolve_rejected', entityType: 'video', entityId: id,
          outcome: 'rejected', reasonCode: 'discovery-paused', sourceComponent: 'video-id-resolver',
          ruleId: 'online-discovery-required-v1',
          details: { networkMode: reportedNetworkMode() }
        });
        sendJson(response, 409, { error: 'Go Online to add a new video ID to YourTube.' , mode: reportedNetworkMode() });
        return;
      }

      const now = new Date().toISOString();
      database.prepare(`INSERT OR IGNORE INTO videos
        (video_id, url, title, channel, channel_key, channel_url, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
        VALUES (?, ?, ?, '', '', '', ?, '', '', 'Added from a direct YouTube video ID.', 'normal', 'search', '', 0, ?, ?)`)
        .run(id, `https://www.youtube.com/watch?v=${id}`, id, `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, now, now);
      database.prepare(`INSERT INTO video_provisions (video_id, category, first_seen, last_seen) VALUES (?, 'direct', ?, ?)
        ON CONFLICT(video_id, category) DO UPDATE SET last_seen = excluded.last_seen`).run(id, now, now);
      recordVideoProvenance(id, null, now, { sourceType: 'direct-id', sourceKey: id, sourceLabel: 'Direct video ID' });
      recordSystemAction({
        action: 'video.direct_id_resolved', entityType: 'video', entityId: id,
        outcome: 'stub-created', sourceComponent: 'video-id-resolver',
        ruleId: 'direct-youtube-id-v1',
        details: { metadataPending: true, provider: 'youtube' }
      });
      const video = database.prepare(`SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey,
          v.channel_url AS channelUrl, v.thumbnail, ${channelAvatarSelect('v')} AS avatar, v.duration, v.topic,
          d.status AS downloadStatus, d.integrity_status AS integrityStatus, d.integrity_file_size AS localFileSizeBytes,
          v.published_at AS publishedAt, v.published_at_precision AS publishedAtPrecision, v.published_age AS publishedAge,
          COALESCE(w.view_count, 0) AS viewCount, COALESCE(pref.liked, 0) AS liked, COALESCE(pref.kept, 0) AS kept
        FROM videos v LEFT JOIN video_views w ON w.video_id = v.video_id
        LEFT JOIN downloads d ON d.video_id = v.video_id
        LEFT JOIN video_preferences pref ON pref.video_id = v.video_id WHERE v.video_id = ?`).get(id);
      if (video) {
        video.sourceProvider = 'youtube';
        video.details = watchMetadataFromStored('{}');
        video.provenance = watchVideoProvenance(id);
        video.keptLocal = keptLocalMediaState(id);
      }
      sendJson(response, 201, video);
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'The YouTube video ID could not be added.' });
    }
    return;
  }

  if (request.method === 'GET' && videoMatch) {
    const video = database.prepare(`
      SELECT v.video_id AS id, v.url, v.title, v.channel, v.channel_key AS channelKey, v.channel_url AS channelUrl,
        v.thumbnail, ${channelAvatarSelect('v')} AS avatar, v.duration, v.kind, v.topic,
        CASE WHEN EXISTS (SELECT 1 FROM homepage_category_videos cv WHERE cv.video_id = v.video_id AND cv.category_key = 'live')
          OR EXISTS (SELECT 1 FROM channel_items ci WHERE ci.video_id = v.video_id AND ci.tab_key = 'streams')
          OR EXISTS (SELECT 1 FROM video_provenance vp WHERE vp.video_id = v.video_id AND
            ((vp.source_type = 'homepage-section' AND vp.source_key = 'category:live') OR
             (vp.source_type = 'channel' AND vp.source_key LIKE '%:streams')))
          THEN 1 ELSE 0 END AS isLiveFeed,
        COALESCE(
          NULLIF(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.live_status'), ''),
          NULLIF(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.extractor.live_status'), ''),
          ''
        ) AS liveStatus,
        vm.metadata_json AS metadataJson,
        COALESCE(NULLIF(v.published_at, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt'), '') AS publishedAt,
        COALESCE(NULLIF(v.published_at_precision, ''), CASE WHEN COALESCE(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt'), '') <> '' THEN CASE WHEN instr(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAt'), 'T') > 0 THEN 'exact' ELSE 'date' END ELSE '' END, '') AS publishedAtPrecision,
        COALESCE(NULLIF(v.published_age, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourcePublishedAge'), '') AS publishedAge,
        COALESCE(NULLIF(ems.provider, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourceProvider'), 'youtube') AS sourceProvider,
        COALESCE(NULLIF(ems.source_id, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourceId'), '') AS sourceId,
        COALESCE(NULLIF(ems.source_url, ''), json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END, '$.sourceUrl'), '') AS sourceUrl,
        d.status AS downloadStatus, d.integrity_status AS integrityStatus, d.integrity_file_size AS localFileSizeBytes,
        COALESCE(w.view_count, 0) AS viewCount,
        COALESCE(pref.liked, 0) AS liked, COALESCE(pref.kept, 0) AS kept
      FROM videos v LEFT JOIN video_metadata vm ON vm.video_id = v.video_id
      LEFT JOIN external_media_sources ems ON ems.video_id = v.video_id
      LEFT JOIN downloads d ON d.video_id = v.video_id
      LEFT JOIN video_views w ON w.video_id = v.video_id
      LEFT JOIN video_preferences pref ON pref.video_id = v.video_id WHERE v.video_id = ?
    `).get(videoMatch[1]);
    if (video) {
      // The Watch view uses this to choose an existing local copy before it
      // considers a current Live stream. A ready database record by itself is
      // not enough when a file was moved or removed outside the app.
      video.localMediaAvailable = Boolean(getStoredMediaPath(video.id));
      video.mediaExtension = getStoredMediaExtension(video.id);
      video.keptLocal = keptLocalMediaState(video.id);
      video.details = watchMetadataFromStored(video.metadataJson);
      video.provenance = watchVideoProvenance(video.id);
      video.subtitles = torrentSubtitleTracks(videoMatch[1]);
      const torrentSource = torrentMediaSource(videoMatch[1]);
      if (torrentSource) {
        video.sourceProvider = 'torrent';
        video.sourceId = torrentSource.infoHash;
        video.torrentName = torrentSource.torrentName;
        video.torrentPath = torrentSource.torrentPath;
        video.tvmaze = getTorrentTvmazeMetadata(videoMatch[1]);
        try {
          const metadata = JSON.parse(database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(videoMatch[1])?.value || '{}');
          video.torrentCollection = metadata?.torrent?.collection || null;
        } catch { video.torrentCollection = null; }
      }
      const liveBroadcast = knownLiveBroadcast(video.id);
      if (liveBroadcast) {
        video.isLive = true;
        video.isLiveFeed = 1;
        video.liveStatus = liveBroadcast.liveStatus;
        video.duration = 'LIVE';
      }
      delete video.metadataJson;
    }
    const localizedVideo = video ? localizeCachedImages(video) : null;
    if (localizedVideo && video.sourceProvider === 'youtube') {
      const sourceAvailability = localizedVideo.sourceAvailability || youtubeSourceAvailability(video.id);
      const events = database.prepare(`SELECT status, reason, observed_at AS observedAt, access_method AS accessMethod, confidence
        FROM video_source_availability_events WHERE video_id = ? ORDER BY observed_at DESC LIMIT 16`).all(video.id);
      const recheck = database.prepare(`SELECT method, status, attempts, requested_at AS requestedAt, updated_at AS updatedAt, message
        FROM video_source_rechecks WHERE video_id = ?`).get(video.id) || null;
      if (sourceAvailability || events.length || recheck) localizedVideo.sourceAvailability = {
        ...(sourceAvailability || {}),
        events,
        recheck
      };
    }
    if (!video && isAcquisitionExcluded(videoMatch[1])) {
      const exclusion = database.prepare('SELECT reason, excluded_at AS excludedAt FROM acquisition_exclusions WHERE video_id = ?').get(videoMatch[1]);
      recordSystemAction({
        action: 'video.read_excluded', entityType: 'video', entityId: videoMatch[1],
        outcome: 'not-returned', reasonCode: exclusion?.reason || 'acquisition-excluded',
        sourceComponent: 'video-api', ruleId: 'acquisition-exclusion-state-v1',
        details: { excludedAt: exclusion?.excludedAt || '' }
      });
    }
    sendJson(response, video ? 200 : 404, localizedVideo || { error: 'Video is not in the local feed.' });
    return;
  }

  const progressMatch = /^\/api\/progress\/([A-Za-z0-9_-]{11})$/.exec(url.pathname);
  if (progressMatch && request.method === 'GET') {
    const row = database.prepare(`
      SELECT progress.current_time AS currentTime, progress.duration AS duration, progress.completed AS completed,
        progress.updated_at AS updatedAt
      FROM video_progress AS progress WHERE progress.video_id = ?
    `).get(progressMatch[1]);
    sendJson(response, 200, row || { currentTime: 0, duration: 0, updatedAt: null });
    return;
  }
  if (progressMatch && request.method === 'POST') {
    const exists = database.prepare('SELECT 1 AS found FROM videos WHERE video_id = ?').get(progressMatch[1]);
    if (!exists) { sendJson(response, 404, { error: 'Video is not in the local feed.' }); return; }
    try {
      const payload = await readBody(request);
      const currentTime = Number(payload.currentTime);
      const duration = Number(payload.duration);
      const completed = payload.completed === true;
      const playbackSession = payload.playbackSession && typeof payload.playbackSession === 'object'
        ? payload.playbackSession : null;
      if (!Number.isFinite(currentTime) || !Number.isFinite(duration) || currentTime < 0 || duration < 0) {
        sendJson(response, 400, { error: 'Playback progress must be non-negative numbers.' });
        return;
      }
      if (playbackSession && (!/^[a-f0-9-]{36}$/i.test(String(playbackSession.sessionId || ''))
        || !Number.isSafeInteger(playbackSession.sequence) || playbackSession.sequence < 1
        || !Number.isSafeInteger(playbackSession.playbackMs) || playbackSession.playbackMs < 0
        || !Number.isSafeInteger(playbackSession.contentMs) || playbackSession.contentMs < 0)) {
        sendJson(response, 400, { error: 'Playback session totals are invalid.' });
        return;
      }
      const now = new Date().toISOString();
      const videoId = progressMatch[1];
      let acceptedSessionUpdate = true;
      database.exec('BEGIN IMMEDIATE');
      try {
        if (playbackSession) {
          const previous = database.prepare('SELECT video_id AS videoId, sequence FROM playback_sessions WHERE session_id = ?')
            .get(playbackSession.sessionId);
          if (previous && previous.videoId !== videoId) {
            database.exec('ROLLBACK');
            sendJson(response, 409, { error: 'A playback session cannot be assigned to another video.' });
            return;
          }
          acceptedSessionUpdate = !previous || playbackSession.sequence > previous.sequence;
        }
        if (acceptedSessionUpdate && duration > 0) {
          database.prepare(`
            INSERT INTO video_progress (video_id, current_time, duration, completed, updated_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(video_id) DO UPDATE SET current_time = excluded.current_time,
              duration = excluded.duration, completed = excluded.completed, updated_at = excluded.updated_at
          `).run(videoId, completed ? 0 : Math.min(currentTime, duration), duration, completed ? 1 : 0, now);
        }
        if (playbackSession && acceptedSessionUpdate) {
          database.prepare(`
            INSERT INTO playback_sessions (session_id, video_id, sequence, playback_ms, content_ms, started_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id) DO UPDATE SET sequence = excluded.sequence,
              playback_ms = MAX(playback_sessions.playback_ms, excluded.playback_ms),
              content_ms = MAX(playback_sessions.content_ms, excluded.content_ms), updated_at = excluded.updated_at
            WHERE excluded.sequence > playback_sessions.sequence
          `).run(playbackSession.sessionId, videoId, playbackSession.sequence,
            playbackSession.playbackMs, playbackSession.contentMs, now, now);
        }
        database.exec('COMMIT');
      } catch (error) {
        try { database.exec('ROLLBACK'); } catch {}
        throw error;
      }
      if (playbackSession && acceptedSessionUpdate) invalidateHistoryOverviewCache();
      const storedDuration = database.prepare('SELECT duration FROM videos WHERE video_id = ?').get(videoId)?.duration;
      const playbackDuration = formatDurationSeconds(duration);
      if (!String(storedDuration || '').trim() && playbackDuration) {
        saveDurationLabel(videoId, playbackDuration);
        setDurationLookup(videoId, 'ready', 'Duration recorded from local playback metadata.');
      }
      if (payload.playing === true) scheduleBackgroundDurationLookup(videoId);
      sendJson(response, 200, { currentTime: completed ? 0 : currentTime, duration, completed, updatedAt: now,
        playbackSessionAccepted: acceptedSessionUpdate });
    } catch {
      sendJson(response, 400, { error: 'Playback progress must be valid JSON.' });
    }
    return;
  }

  const viewMatch = /^\/api\/views\/([A-Za-z0-9_-]{11})$/.exec(url.pathname);
  if (request.method === 'POST' && viewMatch) {
    const id = viewMatch[1];
    const exists = database.prepare('SELECT kind FROM videos WHERE video_id = ?').get(id);
    if (!exists) { sendJson(response, 404, { error: 'Video is not in the local feed.' }); return; }
    database.prepare(`
      INSERT INTO video_views (video_id, view_count, updated_at) VALUES (?, 1, ?)
      ON CONFLICT(video_id) DO UPDATE SET view_count = video_views.view_count + 1, updated_at = excluded.updated_at
    `).run(id, new Date().toISOString());
    const result = database.prepare('SELECT view_count AS viewCount FROM video_views WHERE video_id = ?').get(id);
    if (exists.kind === 'short') {
      const cachedShort = shortsApiCache?.find(video => video.id === id);
      if (cachedShort) cachedShort.viewCount = result.viewCount;
    }
    sendJson(response, 200, result);
    return;
  }

  if (request.method === 'DELETE' && url.pathname === '/api/downloads/paused') {
    const paused = database.prepare("SELECT video_id AS id FROM download_retry_queue WHERE status IN ('paused', 'paused-offline', 'paused-limit')").all();
    let deleted = 0;
    let skipped = 0;
    for (const { id } of paused) {
      if (jobs.has(id)) { skipped += 1; continue; }
      const mediaExists = Boolean(getStoredMediaPath(id));
      if (mediaExists) {
        try { await verifyLocalMediaIntegrity(id); }
        catch (error) {
          await recordMediaIntegrityFailure(id, error);
          skipped += 1;
          continue;
        }
        saveDownload(id, 'ready', '', 100, 'Ready to play');
        database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
        database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
        deleted += 1;
        continue;
      }
      await discardDownloadFiles(id);
      database.prepare("DELETE FROM downloads WHERE video_id = ? AND status IN ('paused', 'paused-offline')").run(id);
      database.prepare("DELETE FROM download_retry_queue WHERE video_id = ? AND status IN ('paused', 'paused-offline', 'paused-limit')").run(id);
      database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
      deleted += 1;
    }
    sendJson(response, 200, { deleted, skipped });
    return;
  }

  const stopAcquisitionMatch = /^\/api\/downloads\/([A-Za-z0-9_-]{11})\/stop$/.exec(url.pathname);
  if (request.method === 'POST' && stopAcquisitionMatch) {
    const id = stopAcquisitionMatch[1];
    const job = jobs.get(id);
    if (mediaFolderImportJobs.has(id) || integrityVerificationJobs.has(id)) {
      sendJson(response, 409, { error: 'A local integrity check is running; it cannot be stopped as a media acquisition.' });
      return;
    }
    if (downloadStartingIds.has(id) && !job) {
      sendJson(response, 409, { error: 'The download is still starting. Try Stop & skip again in a moment.' });
      return;
    }
    if (job?.isLive) {
      sendJson(response, 409, { error: 'Live captures use their dedicated End or Discard controls.' });
      return;
    }
    if (job) {
      if (job.stopForSkip) { sendJson(response, 202, { stopping: true, stage: job.stage }); return; }
      if (!job.process || typeof job.process.kill !== 'function') {
        sendJson(response, 409, { error: 'YourTube cannot safely stop this acquisition because its process handle is unavailable. It remains active.' });
        return;
      }
      const previousStage = job.stage;
      job.stopForSkip = true;
      job.stopPreviousStage = previousStage;
      job.stage = 'Stopping acquisition for playlist skip…';
      saveDownload(id, 'downloading', '', job.progress, job.stage);
      let stopSignal = 'SIGINT';
      let signalResult = sendAcquisitionStopSignal(job, stopSignal);
      if (!signalResult.sent && !signalResult.exited) {
        stopSignal = 'SIGTERM';
        signalResult = sendAcquisitionStopSignal(job, stopSignal);
      }
      if (!signalResult.sent) {
        job.stopForSkip = false;
        delete job.stopPreviousStage;
        job.stage = previousStage;
        saveDownload(id, 'downloading', '', job.progress, previousStage);
        try {
          recordSystemAction({
            actor: 'user', action: 'download.acquisition_stop_failed', entityType: 'video', entityId: id,
            outcome: 'failed', reasonCode: 'stop-signal-rejected', sourceComponent: 'watch-acquisition-controller',
            ruleId: 'stop-acquisition-and-advance-v1', evidence: 'The acquisition process rejected both graceful stop signals and remains active.',
            details: { error: signalResult.error, stage: previousStage }
          });
        } catch (error) {
          console.error(`[download] Could not record stop failure for ${id}:`, error);
        }
        sendJson(response, 503, { error: `YourTube could not stop this acquisition safely: ${signalResult.error || 'the process rejected stop signals'}. The acquisition is still active; try again shortly.` });
        return;
      }
      if (!signalResult.exited) {
        scheduleAcquisitionStopFallback(id, job, stopSignal === 'SIGINT' ? 'SIGTERM' : 'SIGKILL', stopSignal === 'SIGINT' ? 5_000 : 3_000);
      }
      try {
        recordSystemAction({
          actor: 'user', action: 'download.acquisition_stopped', entityType: 'video', entityId: id,
          outcome: 'stopping', reasonCode: 'user-skipped-acquisition', sourceComponent: 'watch-acquisition-controller',
          ruleId: 'stop-acquisition-and-advance-v1', evidence: 'The user stopped an active media acquisition to continue playback.',
          details: { progress: Number(job.progress) || 0, stage: previousStage, signal: stopSignal, fallbackScheduled: !signalResult.exited }
        });
      } catch (error) {
        console.error(`[download] Could not record stop request for ${id}:`, error);
      }
      sendJson(response, 202, { stopping: true, stage: job.stage, signal: stopSignal, fallbackScheduled: !signalResult.exited });
      return;
    }

    const retry = database.prepare('SELECT status FROM download_retry_queue WHERE video_id = ?').get(id);
    const playlistQueued = database.prepare('SELECT 1 FROM playlist_download_queue WHERE video_id = ?').get(id);
    const download = database.prepare('SELECT status, progress FROM downloads WHERE video_id = ?').get(id);
    if (!retry && !playlistQueued && !['downloading', 'pending'].includes(String(download?.status || ''))) {
      sendJson(response, 409, { error: 'This video no longer has an active or queued acquisition.' });
      return;
    }
    if (getStoredMediaPath(id)) {
      sendJson(response, 409, { error: 'A local media file is already present; YourTube kept it intact.' });
      return;
    }
    database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
    markDownloadPausedByUser(id, Number(download?.progress) || 0, 'Acquisition stopped by you. Choose Retry to continue this download later.');
    recordSystemAction({
      actor: 'user', action: 'download.acquisition_stopped', entityType: 'video', entityId: id,
      outcome: 'paused', reasonCode: 'user-skipped-queued-acquisition', sourceComponent: 'watch-acquisition-controller',
      ruleId: 'stop-acquisition-and-advance-v1', evidence: 'The user stopped a queued acquisition before transfer began.',
      details: { retryStatus: retry?.status || '', removedFromPlaylistDownloadQueue: Boolean(playlistQueued) }
    });
    void runPlaylistDownloadQueue().catch(error => console.error('Playlist download queue after user stop:', error));
    void runDownloadRetries().catch(error => console.error('Download retries after user stop:', error));
    sendJson(response, 202, { stopping: false, status: 'paused', stage: 'Paused by you' });
    return;
  }

  const postponeMatch = /^\/api\/downloads\/([A-Za-z0-9_-]{11})\/postpone$/.exec(url.pathname);
  if (request.method === 'POST' && postponeMatch) {
    const id = postponeMatch[1];
    if (!autoDeleteEnabled) { sendJson(response, 409, { error: 'Auto-delete must be enabled to postpone deletion.' }); return; }
    const download = database.prepare("SELECT status, expires_at AS expiresAt FROM downloads WHERE video_id = ?").get(id);
    if (!download || download.status !== 'ready') { sendJson(response, 404, { error: 'This video is not in your downloaded library.' }); return; }
    const expiresAtMs = Date.parse(download.expiresAt);
    const remainingMs = expiresAtMs - Date.now();
    if (!Number.isFinite(expiresAtMs) || remainingMs <= 0 || remainingMs > autoDeletePostponeWindowMs) {
      sendJson(response, 409, { error: 'Postpone is available during the final five minutes before deletion.' });
      return;
    }
    const postponedUntil = new Date(Date.now() + mediaLifetimeMs).toISOString();
    const result = database.prepare("UPDATE downloads SET expires_at = ?, expiry_paused_ms = NULL WHERE video_id = ? AND status = 'ready' AND expires_at = ?")
      .run(postponedUntil, id, download.expiresAt);
    if (!result.changes) { sendJson(response, 409, { error: 'The deletion timer changed. Refresh and try again.' }); return; }
    sendJson(response, 200, { postponed: true, expiresAt: postponedUntil });
    return;
  }

  const pauseMatch = /^\/api\/downloads\/([A-Za-z0-9_-]{11})\/pause$/.exec(url.pathname);
  if (request.method === 'POST' && pauseMatch) {
    const id = pauseMatch[1];
    const integrityJob = mediaFolderImportJobs.get(id);
    if (integrityJob) {
      if (!integrityJob.pauseRequested) {
        integrityJob.stage = 'Pausing integrity check…';
        pauseIntegrityJob(integrityJob);
        saveDownload(id, 'importing', 'Pausing the local media integrity check.', 0, integrityJob.stage);
      }
      sendJson(response, 202, { status: 'importing', stage: integrityJob.stage, pauseRequested: true });
      return;
    }
    const job = jobs.get(id);
    if (!job) {
      const download = database.prepare('SELECT status, origin FROM downloads WHERE video_id = ?').get(id);
      if (download?.status === 'importing' && getStoredMediaPath(id)) {
        const message = markMediaIntegrityPaused(id);
        sendJson(response, 202, { status: 'paused', stage: 'Integrity check paused', message, pauseRequested: false });
        return;
      }
      if (download?.origin === 'media-folder' && download.status === 'paused') {
        const message = markMediaIntegrityPaused(id);
        sendJson(response, 202, { status: 'paused', stage: 'Integrity check paused', message, pauseRequested: false });
        return;
      }
      if (download?.status === 'importing' && download?.origin === 'media-folder') {
        const message = 'The imported media file is no longer present in the configured media folder. Refresh the Downloads view after the folder is available.';
        database.prepare(`UPDATE downloads SET status = 'error', message = ?, progress = 0,
          stage = 'Local file missing', updated_at = ? WHERE video_id = ? AND status = 'importing'`)
          .run(message, new Date().toISOString(), id);
        sendJson(response, 202, { status: 'error', message });
        return;
      }
      sendJson(response, 409, { error: 'This item is not an active download or local integrity check.' });
      return;
    }
    if (job.pauseRequested || job.offlinePauseRequested || job.endRequested || job.finishRequested || job.discardRequested) {
      sendJson(response, 202, { status: 'downloading', stage: job.stage, pauseRequested: job.pauseRequested });
      return;
    }
    job.pauseRequested = true;
    job.stage = 'Pausing download…';
    saveDownload(id, 'downloading', '', job.progress, job.stage);
    try { job.process.kill('SIGINT'); }
    catch {
      job.pauseRequested = false;
      sendJson(response, 500, { error: 'Could not pause the download.' });
      return;
    }
    sendJson(response, 202, { status: 'downloading', stage: job.stage, pauseRequested: true });
    return;
  }

  const finishMatch = /^\/api\/downloads\/([A-Za-z0-9_-]{11})\/finish$/.exec(url.pathname);
  if (request.method === 'POST' && finishMatch) {
    const id = finishMatch[1];
    const job = jobs.get(id);
    if (!job) { sendJson(response, 404, { error: 'This download is no longer active.' }); return; }
    if (!finishWindowElapsed(job.startedAt)) {
      sendJson(response, 409, { error: 'Finish and save becomes available after this download has run for 20 minutes.' });
      return;
    }
    if (job.finishRequested || job.endRequested || job.discardRequested || job.pauseRequested || job.offlinePauseRequested) {
      sendJson(response, 202, { status: 'downloading', stage: job.stage, finishRequested: job.finishRequested || job.endRequested });
      return;
    }
    const previousStage = job.stage;
    job.finishRequested = true;
    job.finishPhase = 'stopping';
    job.stage = job.isLive ? 'Ending live capture and finalizing audio/video…' : 'Stopping video transfer to save the current footage…';
    saveDownload(id, 'downloading', '', job.progress, job.stage);
    try { job.process.kill('SIGINT'); }
    catch {
      job.finishRequested = false;
      job.finishPhase = '';
      job.stage = previousStage;
      saveDownload(id, 'downloading', '', job.progress, previousStage);
      sendJson(response, 500, { error: `Could not stop the ${job.isLive ? 'live capture' : 'video transfer'} to finish and save it.` });
      return;
    }
    sendJson(response, 202, { status: 'downloading', stage: job.stage, finishRequested: true });
    return;
  }

  const liveActionMatch = /^\/api\/downloads\/([A-Za-z0-9_-]{11})\/(end|discard)$/.exec(url.pathname);
  if (request.method === 'POST' && liveActionMatch) {
    const [, id, action] = liveActionMatch;
    const job = jobs.get(id);
    if (!job || !job.isLive) { sendJson(response, 409, { error: 'This video is not an active live capture.' }); return; }
    if (action === 'end' && !finishWindowElapsed(job.startedAt)) {
      sendJson(response, 409, { error: 'Finish and save becomes available after this download has run for 20 minutes.' });
      return;
    }
    if (job.endRequested || job.finishRequested || job.discardRequested || job.pauseRequested || job.offlinePauseRequested) { sendJson(response, 202, { status: 'downloading', stage: job.stage }); return; }
    if (action === 'end') {
      job.endRequested = true;
      job.stage = 'Finalizing and saving the local copy…';
      saveDownload(id, 'downloading', '', job.progress, job.stage);
    } else {
      job.discardRequested = true;
      job.stage = 'Stopping and discarding the live capture…';
      saveDownload(id, 'downloading', '', job.progress, job.stage);
    }
    try { job.process.kill('SIGINT'); }
    catch { sendJson(response, 500, { error: 'Could not stop the live capture.' }); return; }
    sendJson(response, 202, { status: 'downloading', stage: job.stage, action });
    return;
  }

  if (request.method === 'POST' && /^\/api\/downloads\/[A-Za-z0-9_-]{11}$/.test(url.pathname)) {
    const id = url.pathname.split('/').at(-1);
    if (jobs.has(id)) { sendJson(response, 202, getDownload(id) || { status: 'downloading', message: '' }); return; }
    if (!getStoredMediaPath(id)) {
      const liveBroadcast = knownLiveBroadcast(id);
      if (liveBroadcast) {
        clearKnownLiveDownloadWork(id, { trigger: 'user-download' });
        sendJson(response, 409, livePlaybackRedirect(id, liveBroadcast));
        return;
      }
    }
    if (getStoredMediaPath(id)) {
      const previousDownload = database.prepare('SELECT status, origin FROM downloads WHERE video_id = ?').get(id);
      const previousStatus = previousDownload?.status;
      if (previousStatus !== 'ready' || !hasSavedIntegrityChecksum(id)) {
        const isMediaFolderCheck = previousDownload?.origin === 'media-folder';
        if (isMediaFolderCheck && mediaFolderImportJobs.has(id)) {
          sendJson(response, 202, getDownload(id) || { status: 'importing', message: 'Local integrity check is already running.' });
          return;
        }
        const integrityJob = isMediaFolderCheck ? createMediaFolderIntegrityJob() : null;
        if (integrityJob) {
          mediaFolderImports.add(id);
          mediaFolderImportJobs.set(id, integrityJob);
          saveDownload(id, 'importing', 'Checking a local media file before saving it to the library.', 0, integrityJob.stage);
        }
        try {
          await verifyLocalMediaIntegrity(id, integrityJob ? { downloadJob: integrityJob } : {});
          throwIfIntegrityPaused(integrityJob);
        }
        catch (error) {
          if (error.code === 'INTEGRITY_PAUSED') {
            const message = markMediaIntegrityPaused(id);
            sendJson(response, 202, getDownload(id) || { status: 'paused', message });
            return;
          }
          await recordMediaIntegrityFailure(id, error);
          sendJson(response, 202, getDownload(id) || { status: 'error', message: error.message });
          return;
        } finally {
          if (integrityJob) {
            mediaFolderImportJobs.delete(id);
            mediaFolderImports.delete(id);
            scheduleMediaFolderScan(500);
          }
        }
      }
      saveDownload(id, 'ready', '', 100, 'Ready to play');
      sendJson(response, 200, getDownload(id));
      return;
    }
    if (networkMode === 'offline' || offlinePreparationRequested) { sendJson(response, 409, { error: 'New downloads are unavailable while Offline mode is active or preparing.', mode: reportedNetworkMode() }); return; }
    const blockedUntil = Date.parse(getYoutubeDownloadCooldownUntil());
    if (areDownloadProtectionsActive() && Number.isFinite(blockedUntil) && blockedUntil > Date.now()) {
      sendJson(response, 429, { error: 'YouTube sign-in cooldown is active. Manual retries and new downloads are unavailable until it ends.', retryAt: new Date(blockedUntil).toISOString() });
      return;
    }
    const retry = database.prepare('SELECT status, next_retry_at FROM download_retry_queue WHERE video_id = ?').get(id);
    const explicitlyRetried = url.searchParams.get('retry') === '1';
    const explicitlyRetryable = retry && ['pending', 'paused', 'paused-offline', 'paused-limit', 'exhausted'].includes(retry.status);
    if (retry && ['pending', 'waiting-live', 'running', 'exhausted'].includes(retry.status) && !explicitlyRetried && !jobs.has(id)) {
      // A watch page refresh is a status check in practice. Do not let its
      // initial POST bypass the queued backoff or start a second attempt.
      const current = getDownload(id);
      sendJson(response, current?.status === 'downloading' ? 200 : 202, current || { status: 'error', retryStatus: retry.status, retryAt: retry.next_retry_at });
      return;
    }
    if (retry && ['paused', 'paused-offline', 'paused-limit'].includes(retry.status) && !explicitlyRetried) {
      const current = getDownload(id);
      sendJson(response, 202, current || { status: 'paused', retryStatus: retry.status, retryAt: retry.next_retry_at });
      return;
    }
    if (explicitlyRetryable && explicitlyRetried) {
      const retryNow = new Date().toISOString();
      database.prepare("UPDATE download_retry_queue SET attempts = 0, status = 'running', next_retry_at = ?, last_error = 'Manual retry requested.', updated_at = ? WHERE video_id = ?")
        .run(retryNow, retryNow, id);
      saveDownload(id, 'error', 'Manual retry requested.', 0, 'Retrying now');
    }
    if (explicitlyRetried && database.prepare('SELECT 1 FROM playlist_download_queue WHERE video_id = ?').get(id)) {
      const retryNow = new Date().toISOString();
      const message = 'Manual retry requested; keeping this item in its playlist download order.';
      database.prepare("UPDATE download_retry_queue SET attempts = 0, status = 'pending', next_retry_at = ?, last_error = ?, updated_at = ? WHERE video_id = ?")
        .run(retryNow, message, retryNow, id);
      saveDownload(id, 'error', message, 0, 'Queued in playlist order');
      await runDownloadRetries();
      sendJson(response, 202, getDownload(id) || { status: 'error', message });
      return;
    }
    if (areDownloadProtectionsActive() && jobs.size && !jobs.has(id)) {
      const now = new Date().toISOString();
      const message = 'Queued behind the current download to avoid simultaneous requests to YouTube.';
      database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
        VALUES (?, 0, 'pending', ?, ?, ?) ON CONFLICT(video_id) DO UPDATE SET
        status = 'pending', next_retry_at = excluded.next_retry_at, last_error = excluded.last_error, updated_at = excluded.updated_at`)
        .run(id, now, message, now);
      saveDownload(id, 'error', message, 0, 'Waiting in download queue');
      sendJson(response, 202, getDownload(id));
      return;
    }
    const result = await beginDownload(id);
    if (!result) { sendJson(response, 404, { error: 'Video is not in the local feed.' }); return; }
    sendJson(response, result.status === 'ready' ? 200 : 202, result);
    return;
  }

  const downloadStatusMatch = /^\/api\/downloads\/([A-Za-z0-9_-]{11})$/.exec(url.pathname);
  if (request.method === 'GET' && downloadStatusMatch) {
    const result = getDownload(downloadStatusMatch[1]);
    sendJson(response, result ? 200 : 404, result || { error: 'No download job found.' });
    return;
  }

  const dismissDownloadMatch = /^\/api\/downloads\/([A-Za-z0-9_-]{11})\/dismiss$/.exec(url.pathname);
  if (request.method === 'POST' && dismissDownloadMatch) {
    const id = dismissDownloadMatch[1];
    if (jobs.has(id) || downloadStartingIds.has(id) || mediaFolderImports.has(id) || mediaFolderImportJobs.has(id) || integrityVerificationJobs.has(id)) {
      sendJson(response, 409, { error: 'This item is active. Pause it before dismissing it from downloads.' });
      return;
    }
    const torrentImport = database.prepare(`SELECT d.status, d.origin, d.stage, d.updated_at AS updatedAt,
        t.info_hash AS infoHash,
        CAST(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END,
          '$.torrent.collection.position') AS INTEGER) AS episodePosition
      FROM downloads d
      LEFT JOIN torrent_media_sources t ON t.video_id = d.video_id
      LEFT JOIN video_metadata vm ON vm.video_id = d.video_id
      WHERE d.video_id = ?`).get(id);
    if (torrentImport?.status === 'importing' && torrentImport.origin === 'torrent-import') {
      const infoHash = String(torrentImport.infoHash || '').toLowerCase();
      if (!/^[a-f0-9]{40}$/.test(infoHash)) {
        sendJson(response, 409, { error: 'This torrent import has no recoverable torrent identity.' });
        return;
      }
      if (mediaDirectoryIsExternal && externalMediaTargetUnavailable) {
        sendJson(response, 409, { error: 'Reconnect the external library drive before dismissing this import. Its media may still be stored there.' });
        return;
      }
      if (getStoredMediaPath(id)) {
        sendJson(response, 409, { error: 'A local media file is present. Resume its integrity check instead of dismissing it.' });
        return;
      }
      let acquisition = { status: 'idle' };
      try { acquisition = JSON.parse(await readFile(torrentAcquisitionStatusPath, 'utf8')); } catch {}
      if (torrentAcquisitionWorkerForHash(acquisition, infoHash)) {
        sendJson(response, 409, { error: 'This torrent is active in the acquisition worker. Pause it from Home Cinema before dismissing the import.' });
        return;
      }
      const stage = String(torrentImport.stage || '');
      const ageMs = Date.now() - Date.parse(torrentImport.updatedAt || '');
      const isStale = stage === 'Import stopped · rerun torrent:import'
        || stage === 'Waiting for torrent folder worker'
        || !Number.isFinite(ageMs) || ageMs >= 60_000;
      if (!isStale) {
        sendJson(response, 409, { error: 'This torrent import is still fresh. Wait for its worker update before dismissing it.' });
        return;
      }

      const collectionPath = path.join(torrentCollectionsDirectory, `${infoHash}.json`);
      const planPath = path.join(torrentPlansDirectory, `${infoHash}.json`);
      let collection = null;
      let previousPlan = null;
      try { collection = JSON.parse(await readFile(collectionPath, 'utf8')); } catch {}
      try { previousPlan = JSON.parse(await readFile(planPath, 'utf8')); } catch {}
      if (!collection || !Array.isArray(collection.episodes) || !collection.episodes.length) {
        sendJson(response, 409, { error: 'The torrent collection plan is unavailable, so this import cannot be safely dismissed.' });
        return;
      }
      const episodeNumber = Math.max(1, Number(torrentImport.episodePosition) + 1 || 1);
      const episodeCount = collection.episodes.length;
      if (episodeNumber > episodeCount) {
        sendJson(response, 409, { error: 'The torrent episode no longer matches its collection plan.' });
        return;
      }
      const allEpisodes = Array.from({ length: episodeCount }, (_, index) => index + 1);
      const includedEpisodes = [...new Set((Array.isArray(previousPlan?.includedEpisodes)
        ? previousPlan.includedEpisodes.map(Number)
        : allEpisodes.filter(number => collection.episodes[number - 1]?.state !== 'excluded'))
        .filter(number => Number.isInteger(number) && number >= 1 && number <= episodeCount && number !== episodeNumber))];
      const episodeOrder = [...new Set((Array.isArray(previousPlan?.episodeOrder) ? previousPlan.episodeOrder.map(Number) : includedEpisodes)
        .filter(number => includedEpisodes.includes(number)))];
      for (const number of includedEpisodes) if (!episodeOrder.includes(number)) episodeOrder.push(number);
      const now = new Date().toISOString();
      const nextPlan = {
        ...(previousPlan || {}), infoHash, includedEpisodes, episodeOrder,
        paused: Boolean(previousPlan?.paused), startImmediately: false, updatedAt: now
      };
      await writeRuntimeJson(planPath, nextPlan);
      const dismissed = database.prepare(`UPDATE downloads SET status = 'discarded',
        message = 'Stale torrent import dismissed by the user; torrent metadata and seeding files were retained.',
        progress = 0, stage = 'Dismissed', updated_at = ?
        WHERE video_id = ? AND status = 'importing' AND origin = 'torrent-import'`).run(now, id);
      if (!dismissed.changes) {
        if (previousPlan) await writeRuntimeJson(planPath, previousPlan);
        else await unlink(planPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
        sendJson(response, 409, { error: 'This import changed while it was being dismissed. Refresh Downloads and try again.' });
        return;
      }
      recordSystemAction({ actor: 'user', action: 'torrent.stale_import_dismissed', entityType: 'video', entityId: id,
        outcome: 'succeeded', reasonCode: 'stale-import-dismissed-by-user', sourceComponent: 'downloads-action-controller',
        ruleId: 'stale-torrent-import-dismiss-v1', evidence: 'The import had no active torrent worker and no local media file; its episode was removed from the acquisition plan.',
        details: { infoHash, episodeNumber, metadataRetained: true, torrentFilesRetained: true } });
      sendJson(response, 200, { dismissed: true, id, torrentImport: true, metadataPreserved: true });
      return;
    }
    const retry = database.prepare('SELECT status FROM download_retry_queue WHERE video_id = ?').get(id);
    const dismissibleStatuses = ['pending', 'waiting-live', 'paused', 'paused-offline', 'paused-limit', 'exhausted'];
    if (!retry || !dismissibleStatuses.includes(retry.status)) {
      sendJson(response, 404, { error: 'This item is no longer waiting in the download queue.' });
      return;
    }
    const download = database.prepare('SELECT status FROM downloads WHERE video_id = ?').get(id);
    if (!download) { sendJson(response, 404, { error: 'This download record no longer exists.' }); return; }
    if (['downloading', 'importing', 'ready'].includes(download.status)) {
      sendJson(response, 409, { error: 'This item is active or already saved locally.' });
      return;
    }

    const localMediaPreserved = Boolean(getStoredMediaPath(id));
    const now = new Date().toISOString();
    database.exec('BEGIN IMMEDIATE');
    try {
      const removed = database.prepare(`DELETE FROM download_retry_queue WHERE video_id = ?
        AND status IN ('pending', 'waiting-live', 'paused', 'paused-offline', 'paused-limit', 'exhausted')`).run(id);
      if (!removed.changes) {
        database.exec('ROLLBACK');
        sendJson(response, 409, { error: 'The item started processing before it could be dismissed. Refresh downloads and try again.' });
        return;
      }
      database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
      if (!localMediaPreserved) {
        database.prepare(`UPDATE downloads SET status = 'discarded', message = 'Removed from the download queue.',
          progress = 0, stage = 'Dismissed', updated_at = ? WHERE video_id = ? AND status NOT IN ('downloading', 'importing', 'ready')`).run(now, id);
      }
      database.exec('COMMIT');
      sendJson(response, 200, { dismissed: true, id, localMediaPreserved });
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch {}
      console.error(`Could not dismiss queued download ${id}:`, error);
      sendJson(response, 500, { error: 'This queued download could not be dismissed.' });
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/downloads/delete-group') {
    try {
      const body = await readBody(request);
      const removeFromQueue = body.removeFromQueue === true;
      const videoIds = [...new Set((Array.isArray(body.videoIds) ? body.videoIds : [])
        .map(value => String(value || '')).filter(id => /^[A-Za-z0-9_-]{11}$/.test(id)))].slice(0, 2000);
      let deleted = 0;
      for (const id of videoIds) {
        if (jobs.has(id) || downloadStartingIds.has(id) || mediaFolderImports.has(id) || mediaFolderImportJobs.has(id) || integrityVerificationJobs.has(id)) continue;
        const current = database.prepare("SELECT status FROM downloads WHERE video_id = ?").get(id);
        if (!['ready', 'deleted', 'expired'].includes(current?.status) || !getStoredMediaPath(id)) continue;
        downloadStartingIds.add(id);
        try {
          await discardDownloadFiles(id);
          const result = database.prepare(`UPDATE downloads SET status = 'deleted', message = 'The local media copy was deleted; saved video metadata was retained.',
            progress = 0, stage = 'Deleted locally', updated_at = ? WHERE video_id = ? AND status IN ('ready', 'deleted', 'expired')`).run(new Date().toISOString(), id);
          if (result.changes) {
            database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
            if (removeFromQueue) database.prepare('DELETE FROM playback_queue WHERE video_id = ?').run(id);
            deleted += 1;
          }
        } catch (error) {
          console.error(`Could not delete grouped local media ${id}:`, error);
        } finally {
          downloadStartingIds.delete(id);
        }
      }
      sendJson(response, 200, { deleted, requested: videoIds.length });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Grouped media could not be deleted.' });
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/downloads/play-group') {
    try {
      const body = await readBody(request);
      const groupKey = String(body.groupKey || '').trim().slice(0, 240);
      const title = cleanRepeatedLabel(body.title).slice(0, 120);
      const requestedItems = Array.isArray(body.items) ? body.items.slice(0, 1000) : [];
      if (!groupKey || !title || !requestedItems.length) {
        sendJson(response, 400, { error: 'A downloaded group with playable videos is required.' }); return;
      }
      const seen = new Set();
      const items = [];
      for (const candidate of requestedItems) {
        const id = String(candidate?.videoId || '');
        if (!/^[A-Za-z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
        seen.add(id);
        const video = database.prepare(`SELECT v.video_id AS id, v.kind, v.thumbnail
          FROM videos v JOIN downloads d ON d.video_id = v.video_id
          WHERE v.video_id = ? AND d.status = 'ready'`).get(id);
        if (!video || video.kind === 'short' || !getStoredMediaPath(id)) continue;
        items.push(video);
      }
      if (!items.length) { sendJson(response, 409, { error: 'This group has no locally playable videos.' }); return; }

      const playlistId = `download-group-${createHash('sha256').update(groupKey).digest('hex').slice(0, 40)}`;
      const now = new Date().toISOString();
      const insertPlaylistItem = database.prepare(`INSERT INTO playlist_items (playlist_id, video_id, position, source_key, added_at)
        VALUES (?, ?, ?, ?, ?)`);
      const insertQueueItem = database.prepare(`INSERT INTO playback_queue
        (video_id, position, added_at, source_playlist_id, source_playlist_position) VALUES (?, ?, ?, ?, ?)`);
      const resultItems = [];
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare(`INSERT INTO playlists (playlist_id, title, source, kind, thumbnail, declared_item_count, is_complete, created_at, updated_at)
          VALUES (?, ?, 'local', 'download-group', ?, ?, 1, ?, ?)
          ON CONFLICT(playlist_id) DO UPDATE SET title = excluded.title, thumbnail = excluded.thumbnail,
            declared_item_count = excluded.declared_item_count, is_complete = 1, updated_at = excluded.updated_at`)
          .run(playlistId, title, items[0].thumbnail || '', items.length, now, now);
        database.prepare('DELETE FROM playlist_items WHERE playlist_id = ?').run(playlistId);
        database.exec('DELETE FROM playback_queue');
        items.forEach((item, position) => {
          insertPlaylistItem.run(playlistId, item.id, position, `download-group:${item.id}`, now);
          const queued = insertQueueItem.run(item.id, position, now, playlistId, position);
          resultItems.push({ id: item.id, queueItemId: Number(queued.lastInsertRowid), position });
        });
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      sendJson(response, 200, { playlistId, title, queued: resultItems.length, items: resultItems });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'This downloaded group could not be opened for playback.' });
    }
    return;
  }

  const downloadDeleteMatch = /^\/api\/downloads\/([A-Za-z0-9_-]{11})$/.exec(url.pathname);
  if (request.method === 'DELETE' && downloadDeleteMatch) {
    const id = downloadDeleteMatch[1];
    if (jobs.has(id)) { sendJson(response, 409, { error: 'This video is still downloading.' }); return; }
    const download = database.prepare("SELECT status FROM downloads WHERE video_id = ?").get(id);
    if (!download || !['ready', 'deleted', 'expired'].includes(download.status) || !getStoredMediaPath(id)) { sendJson(response, 404, { error: 'This video is not in your downloaded library.' }); return; }
    try {
      await discardDownloadFiles(id);
      database.prepare(`UPDATE downloads SET status = 'deleted', message = 'The local media copy was deleted; saved video metadata was retained.',
        progress = 0, stage = 'Deleted locally', updated_at = ? WHERE video_id = ? AND status IN ('ready', 'deleted', 'expired')`).run(new Date().toISOString(), id);
      database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
      sendJson(response, 200, { deleted: true, id, metadataRetained: true });
    } catch (error) {
      console.error(`Could not delete local media ${id}:`, error);
      sendJson(response, 500, { error: 'The local media file could not be deleted.' });
    }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/downloads/available') {
    const rows = database.prepare("SELECT video_id AS id FROM downloads WHERE status = 'ready'").all();
    const ids = rows.filter(row => Boolean(getStoredMediaPath(row.id))).map(row => row.id);
    sendJson(response, 200, { ids });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/downloads/recent') {
    const recentCutoff = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const recentKind = url.searchParams.get('kind');
    await reconcileRecentlyReacquiredMedia(recentCutoff);
    const recentRowsForKind = kind => {
      const kindClause = kind === 'shorts' ? "AND v.kind = 'short'" : kind === 'videos' ? "AND COALESCE(v.kind, '') <> 'short'" : '';
      return database.prepare(`
        SELECT v.video_id AS id, v.title, v.channel, v.thumbnail, v.avatar, v.duration, v.kind,
          d.acquired_at AS acquiredAt, COALESCE(w.view_count, 0) AS viewCount
        FROM downloads d JOIN videos v ON v.video_id = d.video_id
        LEFT JOIN video_views w ON w.video_id = v.video_id
        WHERE d.status = 'ready' AND d.acquired_at >= ? ${kindClause}
        ORDER BY d.acquired_at DESC, v.video_id
        LIMIT 12
      `).all(recentCutoff).filter(row => Boolean(getStoredMediaPath(row.id)));
    };
    if (recentKind === 'split') {
      sendJson(response, 200, {
        videos: localizeCachedImages(recentRowsForKind('videos')),
        shorts: localizeCachedImages(recentRowsForKind('shorts'))
      });
    } else {
      sendJson(response, 200, localizeCachedImages(recentRowsForKind(recentKind)));
    }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/downloads') {
    const includeFileStats = url.searchParams.get('includeFileStats') === '1';
    const sourceRows = listDownloadLibraryRows(database);
    const rows = [];
    for (let offset = 0; offset < sourceRows.length; offset += 64) {
      const batch = await Promise.all(sourceRows.slice(offset, offset + 64).map(async row => {
        const mediaPath = getStoredMediaPath(row.id, row.kind);
        if (!mediaPath) {
          downloadedMediaFileSizeCache.delete(row.id);
          return { ...row, downloaded: 0, previouslyDownloaded: 1, localMediaAvailable: false, fileSizeBytes: 0, mediaExtension: '' };
        }
        let fileSizeBytes = Math.max(0, Number(row.fileSizeBytes) || 0);
        if (includeFileStats && fileSizeBytes === 0) {
          const cached = downloadedMediaFileSizeCache.get(row.id);
          if (cached?.path === mediaPath && Date.now() - cached.checkedAt < downloadedMediaFileSizeCacheTtlMs) fileSizeBytes = cached.size;
          else {
            try {
              const mediaStat = await stat(mediaPath);
              fileSizeBytes = mediaStat.size;
              downloadedMediaFileSizeCache.set(row.id, { path: mediaPath, size: fileSizeBytes, checkedAt: Date.now() });
            } catch {}
          }
        }
        return { ...row, downloaded: 1, previouslyDownloaded: 1, localMediaAvailable: true, fileSizeBytes, mediaExtension: path.extname(mediaPath).slice(1).toLowerCase() };
      }));
      rows.push(...batch.filter(Boolean));
    }
    const topicsByVideo = new Map(rows.map(row => {
      const topic = normalizeTopicLabel(row.topic);
      return [row.id, new Set(topic ? [topic] : [])];
    }));
    const provisionsByVideo = new Map(rows.map(row => [row.id, new Set()]));
    for (let offset = 0; offset < rows.length; offset += 500) {
      const ids = rows.slice(offset, offset + 500).map(row => row.id);
      const placeholders = ids.map(() => '?').join(',');
      const capturedTopics = database.prepare(`
        SELECT id, topic FROM (
          SELECT hp.video_id AS id,
            CASE WHEN trim(hs.topic) <> '' THEN trim(hs.topic)
              WHEN hs.kind IN ('topic', 'feed') THEN trim(hs.title) ELSE '' END AS topic
          FROM homepage_placements hp
          JOIN homepage_sections hs ON hs.capture_id = hp.capture_id AND hs.section_key = hp.section_key
          WHERE hp.video_id IN (${placeholders})
            AND lower(trim(hs.title)) NOT IN ('for you', 'top news', 'shorts', 'explore more topics', 'watch again', 'continue watching', 'recommended for you', 'because you watched', 'recently uploaded', 'new to you', 'subscriptions', 'your videos', 'history')
          UNION ALL
          SELECT video_id AS id, trim(hc.title) AS topic
          FROM homepage_category_videos hcv
          JOIN homepage_categories hc ON hc.category_key = hcv.category_key
          WHERE hcv.video_id IN (${placeholders})
            AND lower(trim(hc.title)) NOT IN ('all', 'watched', 'recently uploaded')
        ) WHERE trim(topic) <> ''
      `).all(...ids, ...ids);
      for (const item of capturedTopics) {
        const topic = normalizeTopicLabel(item.topic);
        if (topic) topicsByVideo.get(item.id)?.add(topic);
      }
      const provenance = database.prepare(`SELECT video_id AS id, category FROM video_provisions WHERE video_id IN (${placeholders})`).all(...ids);
      for (const item of provenance) provisionsByVideo.get(item.id)?.add(item.category);
    }
    for (const row of rows) {
      row.topics = [...(topicsByVideo.get(row.id) || [])];
      row.sourceCategories = [...(provisionsByVideo.get(row.id) || [])];
    }
    sendJson(response, 200, localizeCachedImages(rows));
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/media-folder/status') {
    await refreshExternalStorageAvailability();
    sendJson(response, 200, mediaFolderStatus());
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/media-storage/reconcile') {
    await refreshExternalStorageAvailability();
    const items = listMediaStorageConflicts();
    const pendingCount = Number(database.prepare("SELECT COUNT(*) AS count FROM media_storage_conflicts WHERE status = 'unresolved'").get()?.count) || 0;
    const preservedCount = Number(database.prepare("SELECT COUNT(*) AS count FROM media_storage_conflicts WHERE status = 'preserved'").get()?.count) || 0;
    const historicalConflictCount = Math.max(0, Number(lastMediaStorageMove?.conflicts) || 0);
    sendJson(response, 200, { items, pendingCount, preservedCount,
      historicalConflictCount: Math.max(0, historicalConflictCount - pendingCount),
      externalVolumeAvailable: Boolean(externalStorageTarget),
      storagePreference: mediaStoragePreference,
      lastMove: lastMediaStorageMove || null });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/media-storage/reconcile/bulk') {
    if (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive
      || mediaStorageMigrationPromise || mediaStorageTransitionPending) {
      sendJson(response, 409, { error: 'A storage move or reconciliation is already running. Try again when it finishes.' });
      return;
    }
    const body = await readBody(request, 8_000);
    const decision = String(body?.decision || '');
    if (!['source', 'destination', 'both'].includes(decision)) {
      sendJson(response, 400, { error: 'Choose source, destination, or both for the bulk decision.' });
      return;
    }
    if (serverShuttingDown) {
      sendJson(response, 503, { error: 'YourTube is shutting down and cannot start a bulk reconciliation.' });
      return;
    }
    if (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive
      || mediaStorageMigrationPromise || mediaStorageTransitionPending) {
      sendJson(response, 409, { error: 'A storage move or reconciliation started while the request was being prepared. Try again when it finishes.' });
      return;
    }

    mediaStorageBulkReconcileActive = true;
    const runId = randomUUID();
    const counts = { appliedCount: 0, staleCount: 0, failedCount: 0, skippedCount: 0 };
    const failures = [];
    try {
      const blockers = await getMediaStorageBlockers({ includeReconciliation: false });
      if (blockers.length) {
        sendJson(response, 409, { error: `Wait for ${blockers.join(', ')} to finish before reconciling copies.`, blockers });
        return;
      }
      const target = await discoverExternalStorageTarget();
      if (!target) {
        sendJson(response, 409, { error: 'Connect the external drive before reconciling copies.' });
        return;
      }
      const conflicts = listMediaStorageConflicts({ status: 'unresolved', limit: null });
      recordMediaStorageAction({ actor: 'user', action: 'media.storage_bulk_reconciliation_started',
        entityType: 'storage', entityId: runId, outcome: 'started', reasonCode: 'user-requested-bulk-choice',
        sourceComponent: 'media-storage', evidence: 'The user applied one storage choice to all unresolved file comparisons.',
        details: { decision, conflictCount: conflicts.length } });

      for (let index = 0; index < conflicts.length; index += 1) {
        const conflict = readMediaStorageConflict(conflicts[index].id);
        if (!conflict || conflict.status !== 'unresolved') {
          counts.skippedCount += 1;
          continue;
        }
        try {
          const result = await resolveMediaStorageConflict(conflict, decision, target);
          if (result.stale) counts.staleCount += 1;
          else counts.appliedCount += 1;
        } catch (error) {
          counts.failedCount += 1;
          if (failures.length < 20) failures.push({ id: conflict.id, message: error?.message || 'Reconciliation failed.' });
          if (error?.code === 'EXTERNAL_MEDIA_UNAVAILABLE') {
            counts.skippedCount += conflicts.length - index - 1;
            break;
          }
        }
      }
      const pendingCount = Number(database.prepare("SELECT COUNT(*) AS count FROM media_storage_conflicts WHERE status = 'unresolved'").get()?.count) || 0;
      recordMediaStorageAction({ actor: 'user', action: 'media.storage_bulk_reconciliation_completed',
        entityType: 'storage', entityId: runId, outcome: counts.failedCount || counts.staleCount ? 'partial' : 'completed',
        reasonCode: 'bulk-choice-applied-per-file', sourceComponent: 'media-storage',
        evidence: 'Every attempted copy choice rechecked both file hashes; unresolved or changed files remain available for review.',
        details: { decision, ...counts, pendingCount } });
      sendJson(response, 200, { runId, decision, ...counts, pendingCount, failures });
    } catch (error) {
      sendJson(response, error?.code === 'EXTERNAL_MEDIA_UNAVAILABLE' ? 409 : 500,
        { error: error?.message || 'The bulk reconciliation could not be completed.' });
    } finally {
      mediaStorageBulkReconcileActive = false;
      runNextIntegrityVerifications();
      scheduleMediaFolderScan(500);
      reconcileRemovableMediaStorage().catch(error => console.error('[media-storage] Could not resume storage reconciliation:', error.message || error));
    }
    return;
  }

  const mediaStorageConflictRoute = url.pathname.match(/^\/api\/media-storage\/reconcile\/([0-9a-f-]{36})$/i);
  if (mediaStorageConflictRoute && request.method === 'GET') {
    await refreshExternalStorageAvailability();
    const conflict = readMediaStorageConflict(mediaStorageConflictRoute[1]);
    if (!conflict) { sendJson(response, 404, { error: 'Reconciliation item not found.' }); return; }
    const history = database.prepare(`SELECT outcome, source_sha256 AS sourceSha256,
      destination_sha256 AS destinationSha256, expected_sha256 AS expectedSha256, occurred_at AS occurredAt
      FROM media_storage_file_ledger WHERE category = ? AND relative_path = ?
        AND source_path = ? AND destination_path = ? ORDER BY action_id DESC LIMIT 20`)
      .all(conflict.category, conflict.relativePath, conflict.sourcePath, conflict.destinationPath);
    sendJson(response, 200, { conflict, history,
      externalVolumeAvailable: Boolean(externalStorageTarget) });
    return;
  }

  if (mediaStorageConflictRoute && request.method === 'POST') {
    if (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive
      || mediaStorageMigrationPromise || mediaStorageTransitionPending) {
      sendJson(response, 409, { error: 'A storage move or reconciliation is running. Try this individual choice again when it finishes.' });
      return;
    }
    const conflict = readMediaStorageConflict(mediaStorageConflictRoute[1]);
    if (!conflict) { sendJson(response, 404, { error: 'Reconciliation item not found.' }); return; }
    if (conflict.status !== 'unresolved') { sendJson(response, 409, { error: 'This item has already been resolved.' }); return; }
    const body = await readBody(request, 8_000);
    const decision = String(body?.decision || '');
    if (!['source', 'destination', 'both'].includes(decision)) {
      sendJson(response, 400, { error: 'Choose source, destination, or both for this file.' });
      return;
    }
    if (mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive
      || mediaStorageMigrationPromise || mediaStorageTransitionPending) {
      sendJson(response, 409, { error: 'A storage move or reconciliation started while the request was being prepared. Try again when it finishes.' });
      return;
    }
    mediaStorageConflictResolutionActive = true;
    try {
      const blockers = await getMediaStorageBlockers({ includeReconciliation: false });
      if (blockers.length) {
        sendJson(response, 409, { error: `Wait for ${blockers.join(', ')} to finish before reconciling copies.`, blockers });
        return;
      }
      const target = await discoverExternalStorageTarget();
      if (!target) { sendJson(response, 409, { error: 'Connect the external drive before reconciling copies.' }); return; }
      const result = await resolveMediaStorageConflict(conflict, decision, target);
      if (result.stale) {
        sendJson(response, 409, { error: 'A file changed after this comparison was loaded. The latest checksums are saved; review the refreshed item before choosing.', refreshed: true });
        return;
      }
      sendJson(response, 200, { resolved: true, conflictId: conflict.id, decision, status: result.status });
    } catch (error) {
      const message = error?.message || 'Could not reconcile this file safely.';
      sendJson(response, error?.code === 'EXTERNAL_MEDIA_UNAVAILABLE' ? 409 : 400, { error: message });
    } finally {
      mediaStorageConflictResolutionActive = false;
      runNextIntegrityVerifications();
      scheduleMediaFolderScan(500);
      reconcileRemovableMediaStorage().catch(error => console.error('[media-storage] Could not resume storage reconciliation:', error.message || error));
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/media-storage/move') {
    const body = await readBody(request, 8_000);
    const destination = body?.destination === 'external' || body?.destination === 'local' ? body.destination : '';
    if (!destination) {
      sendJson(response, 400, { error: 'Choose external or local storage.' });
      return;
    }
    if (serverShuttingDown || mediaStorageMigrationPromise || mediaStorageTransitionPending
      || mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) {
      sendJson(response, 409, { error: 'A library move or reconciliation is already being prepared or running.' });
      return;
    }
    const target = await discoverExternalStorageTarget();
    if (!target) {
      sendJson(response, 409, { error: 'Connect the external YourTube drive before moving the library.' });
      return;
    }
    if (serverShuttingDown || mediaStorageMigrationPromise || mediaStorageTransitionPending
      || mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive) {
      sendJson(response, 409, { error: 'A library move or reconciliation started while the request was being prepared. Try again when it finishes.' });
      return;
    }
    const requestId = randomUUID();
    mediaStorageMoveRequested = destination;
    database.prepare(`INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`)
      .run('media_storage_move_requested', destination, new Date().toISOString());
    updateMediaStorageStatus({ state: 'detected', phase: 'requested', transitionId: requestId,
      startedAt: new Date().toISOString(), destination, requestedBy: 'user',
      activeDirectory: mediaDirectory,
      targetDirectory: destination === 'external' ? target.mediaDirectory : localMediaDirectory,
      externalDirectory: target.mediaDirectory, waitingFor: [], moved: 0, deduplicated: 0, keptLocal: 0, conflicts: 0,
      completedFiles: 0, completedBytes: 0, totalFiles: 0, totalBytes: 0,
      currentFile: '', currentFileBytes: 0, currentFileSize: 0,
      message: `Your request to move the library to ${destination === 'external' ? 'the external drive' : 'this computer'} is queued.` });
    recordMediaStorageAction({ actor: 'user', action: 'media.storage_migration_requested', entityType: 'storage', entityId: requestId,
      outcome: 'queued', reasonCode: 'user-requested-location-change', sourceComponent: 'media-storage',
      evidence: 'The user selected a library destination in the Downloaded storage panel.',
      details: { actor: 'user', destination, activeDirectory: mediaDirectory,
        targetDirectory: destination === 'external' ? target.mediaDirectory : localMediaDirectory,
        externalDirectory: target.mediaDirectory } });
    reconcileRemovableMediaStorage().catch(error => console.error('[media-storage] Could not start requested library move:', error.message || error));
    sendJson(response, 202, { accepted: true, destination, storage: mediaFolderStatus().storage });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/torrents/collections') {
    let acquisition = { status: 'idle' };
    try { acquisition = JSON.parse(await readFile(torrentAcquisitionStatusPath, 'utf8')); } catch {}
    const workerRunning = Boolean(torrentWorkerProcess && torrentWorkerProcess.exitCode === null && torrentWorkerProcess.signalCode === null);
    const acquiredRows = database.prepare(`
      SELECT t.info_hash AS infoHash, t.torrent_name AS torrentName, t.torrent_path AS torrentPath,
        t.file_size_bytes AS fileSizeBytes, t.created_at AS createdAt,
        v.video_id AS id, v.title, v.thumbnail, v.duration, d.status AS downloadStatus,
        d.acquired_at AS acquiredAt,
        CAST(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END,
          '$.torrent.collection.position') AS INTEGER) AS episodePosition,
        CAST(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END,
          '$.torrent.collection.count') AS INTEGER) AS declaredEpisodeCount
      FROM torrent_media_sources t
      JOIN videos v ON v.video_id = t.video_id
      LEFT JOIN downloads d ON d.video_id = t.video_id
      LEFT JOIN video_metadata vm ON vm.video_id = t.video_id
      ORDER BY t.created_at DESC
    `).all();
    const groups = new Map();
    for (const row of acquiredRows) {
      if (!groups.has(row.infoHash)) groups.set(row.infoHash, {
        infoHash: row.infoHash, title: row.torrentName, torrentName: row.torrentName,
        state: 'complete', episodes: [], createdAt: row.createdAt
      });
      const group = groups.get(row.infoHash);
      group.episodeCount = Math.max(Number(group.episodeCount) || 0, Number(row.declaredEpisodeCount) || 0);
      const hasPosition = row.episodePosition !== null && row.episodePosition !== undefined && Number.isInteger(Number(row.episodePosition));
      const locallyAvailable = row.downloadStatus === 'ready' && Boolean(getStoredMediaPath(row.id));
      group.episodes.push({
        number: hasPosition ? Number(row.episodePosition) + 1 : group.episodes.length + 1,
        path: row.torrentPath, title: row.title || path.basename(row.torrentPath || ''),
        id: row.id, thumbnail: row.thumbnail || '', duration: row.duration || '',
        fileSizeBytes: Number(row.fileSizeBytes) || 0, downloadStatus: row.downloadStatus || 'unknown',
        acquiredAt: row.acquiredAt || '', included: true,
        state: locallyAvailable ? 'saved' : row.downloadStatus === 'importing' ? 'verifying' : 'queued'
      });
    }
    const collectionFiles = await readdir(torrentCollectionsDirectory, { withFileTypes: true }).catch(() => []);
    const removedInfoHashes = new Set();
    for (const entry of collectionFiles) {
      if (!entry.isFile() || !/^[a-f0-9]{40}\.json$/i.test(entry.name)) continue;
      const infoHash = entry.name.slice(0, 40).toLowerCase();
      let collection;
      try { collection = JSON.parse(await readFile(path.join(torrentCollectionsDirectory, entry.name), 'utf8')); } catch { continue; }
      if (!collection || collection.infoHash !== infoHash || !Array.isArray(collection.episodes)) continue;
      if (collection.removedAt) {
        removedInfoHashes.add(infoHash);
        continue;
      }
      const group = groups.get(infoHash) || {
        infoHash, title: collection.title || collection.torrentName || 'Torrent collection',
        torrentName: collection.torrentName || '', createdAt: collection.createdAt || '', episodes: []
      };
      group.filelistId = String(collection.filelistId
        || collection.manifestName?.match(/^[a-f0-9]{40}-(\d+)-/i)?.[1] || group.filelistId || '');
      const planPath = path.join(torrentPlansDirectory, `${infoHash}.json`);
      let plan = null;
      try { plan = JSON.parse(await readFile(planPath, 'utf8')); } catch {}
      const hasExplicitPlan = Array.isArray(plan?.includedEpisodes);
      const selected = new Set(hasExplicitPlan ? plan.includedEpisodes.map(Number) : []);
      const existingByPath = new Map(group.episodes.map(episode => [episode.path, episode]));
      group.title = collection.title || group.title;
      group.torrentName = collection.torrentName || group.torrentName;
      group.episodeCount = collection.episodes.length;
      group.state = collection.state || group.state || 'cooldown';
      group.cooldownUntil = collection.cooldownUntil || '';
      group.updatedAt = collection.updatedAt || '';
      group.torrentPayloadProgress = Number(collection.torrentPayloadProgress) || 0;
      group.torrentPayloadState = collection.torrentPayloadState || '';
      group.torrentPayloadClientState = collection.torrentPayloadClientState || '';
      group.torrentPayloadBytesDone = Number(collection.torrentPayloadBytesDone) || 0;
      group.torrentPayloadBytesTotal = Number(collection.torrentPayloadBytesTotal) || 0;
      group.torrentPayloadUpdatedAt = collection.torrentPayloadUpdatedAt || '';
      group.includedEpisodes = [...selected];
      group.episodeOrder = Array.isArray(plan?.episodeOrder) ? plan.episodeOrder.map(Number) : [];
      group.paused = Boolean(plan?.paused);
      group.startImmediately = Boolean(plan?.startImmediately);
      group.controlAvailable = !['complete', 'error', 'removed'].includes(group.state);
      const groupAcquisition = torrentAcquisitionForHash(acquisition, infoHash);
      const groupWorker = torrentAcquisitionWorkerForHash(acquisition, infoHash);
      group.active = Boolean(groupWorker);
      group.acquisitionStatus = groupAcquisition?.status || '';
      group.progress = group.active ? Math.max(0, Math.min(100, Number(groupAcquisition.percent) || 0)) : 0;
      group.stage = group.active ? groupAcquisition.stage || '' : '';
      group.activeEpisodeNumber = group.active ? Number(groupAcquisition.episodeNumber) || 0 : 0;
      group.bytesDone = group.active ? Number(groupAcquisition.bytesDone) || 0 : 0;
      group.totalBytes = group.active ? Number(groupAcquisition.totalBytes) || 0 : 0;
      group.downloadSpeed = group.active ? Number(groupAcquisition.downloadSpeed) || 0 : 0;
      group.peerCount = group.active ? Number(groupAcquisition.peerCount) || 0 : 0;
      group.etaSeconds = group.active ? Number(groupAcquisition.etaSeconds) || 0 : 0;
      group.message = group.active ? groupAcquisition.message || '' : '';
      group.episodes = collection.episodes.map((episode, index) => {
        const number = Number(episode.number) || index + 1;
        const saved = existingByPath.get(episode.path) || {};
        const isActive = group.active && group.activeEpisodeNumber === number;
        const locallyAvailable = Boolean(saved.id && getStoredMediaPath(saved.id));
        const isIncluded = hasExplicitPlan ? selected.has(number) : episode.state !== 'excluded';
        const status = locallyAvailable ? 'saved'
          : saved.downloadStatus === 'importing' ? 'verifying'
            : !isIncluded ? 'excluded'
              : group.paused ? 'paused'
              : isActive ? (groupAcquisition.status === 'importing' ? 'verifying' : groupAcquisition.status)
                : episode.state === 'saved' ? 'queued' : episode.state || 'queued';
        return {
          ...episode, number, title: saved.title || episode.title || path.basename(episode.path || ''),
          id: saved.id || '', thumbnail: saved.thumbnail || '', duration: saved.duration || '',
          fileSizeBytes: Number(episode.fileSizeBytes ?? saved.fileSizeBytes) || 0,
          downloadStatus: saved.downloadStatus || '', acquiredAt: saved.acquiredAt || '',
          included: isIncluded, state: status,
          progress: isActive ? group.progress : status === 'saved' ? 100 : 0,
          stage: isActive ? group.stage : status === 'verifying' ? 'Checking local media' : ''
        };
      }).sort((left, right) => left.number - right.number || left.path.localeCompare(right.path));
      groups.set(infoHash, group);
    }
    // Show manifests from the inbox before the worker has created collection sidecars.
    // This keeps queued FileList/manual torrents visible when the torrent backend is waiting.
    const inboxEntries = await readdir(torrentInboxDirectory, { withFileTypes: true }).catch(() => []);
    for (const entry of inboxEntries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.torrent') || entry.name.startsWith('.')) continue;
      try {
        const manifestPath = path.join(torrentInboxDirectory, entry.name);
        const [bytes, manifestStat] = await Promise.all([readFile(manifestPath), stat(manifestPath)]);
        if (manifestStat.size < 1 || Date.now() - manifestStat.mtimeMs < 2_000) continue;
        const parsed = parseBencode(bytes);
        const infoHash = createHash('sha1').update(bytes.subarray(parsed.infoStart, parsed.infoEnd)).digest('hex');
        if (groups.has(infoHash) || removedInfoHashes.has(infoHash)) continue;
        const manifest = torrentFileList(parsed.info);
        const videos = manifest.files.filter(file => /\.(?:mkv|mp4|webm)$/i.test(file.path));
        if (!videos.length || videos.length > 500) continue;
        const matchingAcquisition = torrentAcquisitionForHash(acquisition, infoHash);
        const matchingWorker = torrentAcquisitionWorkerForHash(acquisition, infoHash);
        const waitingForBackend = acquisition.status === 'waiting-backend';
        const active = Boolean(matchingWorker);
        const torrentTitle = manifest.multiFile
          ? path.basename(manifest.torrentName, path.extname(manifest.torrentName)).replace(/[._]+/g, ' ').trim() || manifest.torrentName
          : path.basename(manifest.torrentName, path.extname(manifest.torrentName)) || manifest.torrentName;
        groups.set(infoHash, {
          infoHash, title: torrentTitle, torrentName: manifest.torrentName, manifestName: entry.name,
          filelistId: String(entry.name.match(/^[a-f0-9]{40}-(\d+)-/i)?.[1] || ''),
          createdAt: manifestStat.birthtime?.toISOString?.() || manifestStat.mtime.toISOString(),
          updatedAt: manifestStat.mtime.toISOString(), state: active ? matchingAcquisition?.status || 'preparing' : 'queued',
          queuedOnly: true, workerRunning, workerMessage: !workerRunning
            ? 'Torrent acquisition worker is not running. Start or restart the YourTube server to continue.'
            : waitingForBackend ? acquisition.message || 'Waiting for the torrent client to connect.'
              : 'Queued for the torrent acquisition worker.',
          controlAvailable: !['complete', 'error', 'removed'].includes(matchingAcquisition?.status || 'queued'), active,
          acquisitionStatus: matchingAcquisition?.status || '',
          progress: active ? Math.max(0, Math.min(100, Number(matchingAcquisition.percent) || 0)) : 0,
          stage: active ? matchingAcquisition.stage || '' : '',
          activeEpisodeNumber: active ? Number(matchingAcquisition.episodeNumber) || 0 : 0,
          bytesDone: active ? Number(matchingAcquisition.bytesDone) || 0 : 0,
          totalBytes: active ? Number(matchingAcquisition.totalBytes) || 0 : 0,
          downloadSpeed: active ? Number(matchingAcquisition.downloadSpeed) || 0 : 0,
          peerCount: active ? Number(matchingAcquisition.peerCount) || 0 : 0,
          etaSeconds: active ? Number(matchingAcquisition.etaSeconds) || 0 : 0,
          message: active ? matchingAcquisition.message || '' : '',
          episodeCount: videos.length, downloadedCount: 0, includedCount: videos.length,
          missingCount: videos.length, redownloadAvailable: false, paused: false,
          includedEpisodes: videos.map((_, index) => index + 1),
          episodeOrder: videos.map((_, index) => index + 1),
          episodes: videos.map((video, index) => ({
            number: index + 1, path: video.path, title: path.basename(video.path),
            fileSizeBytes: video.length, included: true,
            state: active && Number(matchingAcquisition.episodeNumber) === index + 1 ? matchingAcquisition.status : 'queued',
            progress: active && Number(matchingAcquisition.episodeNumber) === index + 1 ? Number(matchingAcquisition.percent) || 0 : 0
          }))
        });
      } catch {
        // The worker owns rejection logging; the Home Cinema endpoint polls frequently.
      }
    }
    const collections = [...groups.values()].filter(group => !removedInfoHashes.has(group.infoHash)).map(group => {
      group.episodes.sort((left, right) => left.number - right.number || left.path.localeCompare(right.path));
      group.downloadedCount = group.episodes.filter(episode => episode.state === 'saved').length;
      group.includedCount = group.episodes.filter(episode => episode.included).length;
      group.episodeCount = Math.max(Number(group.episodeCount) || 0, group.episodes.length);
      group.active = Boolean(group.active);
      group.missingCount = group.episodes.filter(episode => !episode.id || !getStoredMediaPath(episode.id)).length;
      group.redownloadAvailable = group.state === 'complete' && !group.active && group.episodes.some(episode => episode.id);
      if (acquisition.status === 'waiting-backend' && ['queued', 'cooldown', 'paused'].includes(group.state)) {
        group.workerMessage = acquisition.message || 'Waiting for the torrent client to connect; episode controls remain available.';
      } else if (!workerRunning && ['queued', 'cooldown', 'paused'].includes(group.state)) {
        group.workerMessage = 'Torrent acquisition worker is not running. Start or restart the YourTube server to continue.';
      } else if (['queued', 'cooldown', 'paused'].includes(group.state) && !group.workerMessage) {
        group.workerMessage = 'Queued for the torrent acquisition worker.';
      }
      group.workerRunning = workerRunning;
      const enrichment = getFilelistCollectionEnrichment(database, group.infoHash);
      group.filelistId = enrichment.filelistId || group.filelistId || '';
      Object.assign(group, enrichment);
      return group;
    }).sort((left, right) => Number(right.active) - Number(left.active)
      || String(right.updatedAt || right.createdAt || '').localeCompare(String(left.updatedAt || left.createdAt || '')));
    sendJson(response, 200, localizeCachedImages(collections.slice(0, 100)));
    return;
  }

  const torrentRemoveMatch = /^\/api\/torrents\/([a-f0-9]{40})$/i.exec(url.pathname);
  if (request.method === 'DELETE' && torrentRemoveMatch) {
    const infoHash = torrentRemoveMatch[1].toLowerCase();
    const torrentRows = database.prepare(`SELECT t.video_id AS id, t.torrent_path AS torrentPath,
        t.torrent_name AS torrentName, t.file_size_bytes AS fileSizeBytes, v.title
      FROM torrent_media_sources t JOIN videos v ON v.video_id = t.video_id WHERE t.info_hash = ?`).all(infoHash);
    const collectionPath = path.join(torrentCollectionsDirectory, `${infoHash}.json`);
    let collection = null;
    try { collection = JSON.parse(await readFile(collectionPath, 'utf8')); } catch {}
    if (!torrentRows.length && !collection) {
      const inboxEntries = await readdir(torrentInboxDirectory, { withFileTypes: true }).catch(() => []);
      const queuedManifestPaths = [];
      for (const entry of inboxEntries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.torrent') || entry.name.startsWith('.')) continue;
        const manifestPath = path.join(torrentInboxDirectory, entry.name);
        try {
          const bytes = await readFile(manifestPath);
          const parsed = parseBencode(bytes);
          const queuedInfoHash = createHash('sha1').update(bytes.subarray(parsed.infoStart, parsed.infoEnd)).digest('hex');
          if (queuedInfoHash === infoHash) queuedManifestPaths.push(manifestPath);
        } catch {}
      }
      if (!queuedManifestPaths.length) {
        sendJson(response, 404, { error: 'This torrent collection is not in the local library.' });
        return;
      }
      let acquisition = { status: 'idle' };
      try { acquisition = JSON.parse(await readFile(torrentAcquisitionStatusPath, 'utf8')); } catch {}
      const matchingAcquisition = torrentAcquisitionWorkerForHash(acquisition, infoHash);
      if (matchingAcquisition) {
        sendJson(response, 409, { error: 'Wait for this torrent to leave the active worker before removing its queued manifest.' });
        return;
      }
      try {
        await Promise.all(queuedManifestPaths.map(file => unlink(file)));
        recordSystemAction({
          actor: 'user', action: 'torrent.queued_manifest_removed', entityType: 'torrent', entityId: infoHash,
          outcome: 'succeeded', reasonCode: 'user-requested', sourceComponent: 'home-cinema',
          ruleId: 'torrent-queued-manifest-removal-v1', details: { manifestsRemoved: queuedManifestPaths.length }
        });
        sendJson(response, 200, { removed: true, queuedManifestsRemoved: queuedManifestPaths.length, localFilesRemoved: 0 });
      } catch (error) {
        console.error(`[torrent] Could not remove queued manifest ${infoHash}:`, error.message || error);
        sendJson(response, 500, { error: 'The queued torrent manifest could not be removed.' });
      }
      return;
    }
    let acquisition = { status: 'idle' };
    try { acquisition = JSON.parse(await readFile(torrentAcquisitionStatusPath, 'utf8')); } catch {}
    if (torrentAcquisitionWorkerForHash(acquisition, infoHash)) {
      sendJson(response, 409, { error: 'Wait for the active torrent acquisition to finish before removing this collection.' });
      return;
    }
    const blockedIds = torrentRows.map(row => row.id).filter(id => jobs.has(id) || downloadStartingIds.has(id)
      || mediaFolderImports.has(id) || mediaFolderImportJobs.has(id) || integrityVerificationJobs.has(id));
    if (blockedIds.length) {
      sendJson(response, 409, { error: 'One or more episodes are being prepared. Wait for them to finish before removing this collection.' });
      return;
    }
    try {
      const now = new Date().toISOString();
      const planPath = path.join(torrentPlansDirectory, `${infoHash}.json`);
      let previousPlan = null;
      try { previousPlan = JSON.parse(await readFile(planPath, 'utf8')); } catch {}
      const previousCollection = collection ? JSON.parse(JSON.stringify(collection)) : null;
      const restoreRemovalMarker = async () => {
        if (previousCollection) await writeRuntimeJson(collectionPath, previousCollection);
        else await unlink(collectionPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (previousPlan) await writeRuntimeJson(planPath, previousPlan);
        else await unlink(planPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
      };
      const fallbackEpisodes = torrentRows.map((row, index) => ({
        number: index + 1, path: row.torrentPath, title: row.title || path.basename(row.torrentPath || ''),
        fileSizeBytes: Number(row.fileSizeBytes) || 0, state: 'queued'
      }));
      collection = {
        ...(collection && typeof collection === 'object' ? collection : {}),
        infoHash,
        title: collection?.title || torrentRows[0]?.torrentName || 'Torrent collection',
        torrentName: collection?.torrentName || torrentRows[0]?.torrentName || '',
        createdAt: collection?.createdAt || now,
        episodes: Array.isArray(collection?.episodes) ? collection.episodes : fallbackEpisodes,
        state: 'removed', removedAt: now, updatedAt: now
      };
      await writeRuntimeJson(collectionPath, collection);
      await writeRuntimeJson(planPath, {
        infoHash, includedEpisodes: [], episodeOrder: [], paused: true,
        startImmediately: false, updatedAt: now
      });
      const inboxEntries = await readdir(torrentInboxDirectory, { withFileTypes: true }).catch(() => []);
      await Promise.all(inboxEntries.filter(entry => entry.isFile()
        && entry.name.startsWith(`${infoHash}-`) && entry.name.toLowerCase().endsWith('.torrent'))
        .map(entry => unlink(path.join(torrentInboxDirectory, entry.name)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        })));
      try { acquisition = JSON.parse(await readFile(torrentAcquisitionStatusPath, 'utf8')); } catch { acquisition = { status: 'idle' }; }
      if (torrentAcquisitionWorkerForHash(acquisition, infoHash)) {
        await restoreRemovalMarker();
        sendJson(response, 409, { error: 'The torrent worker started this collection during removal. Its local episodes were left untouched; try again when it finishes.' });
        return;
      }
      const newlyBlockedIds = torrentRows.map(row => row.id).filter(id => jobs.has(id) || downloadStartingIds.has(id)
        || mediaFolderImports.has(id) || mediaFolderImportJobs.has(id) || integrityVerificationJobs.has(id));
      if (newlyBlockedIds.length) {
        await restoreRemovalMarker();
        sendJson(response, 409, { error: 'An episode started preparing during removal. Its local files were left untouched; try again when it finishes.' });
        return;
      }
      let removedFiles = 0;
      const removeQueued = database.prepare('DELETE FROM playback_queue WHERE video_id = ?');
      for (const row of torrentRows) {
        const download = database.prepare('SELECT status FROM downloads WHERE video_id = ?').get(row.id);
        if (['ready', 'deleted', 'expired'].includes(download?.status) && getStoredMediaPath(row.id)) {
          await discardDownloadFiles(row.id);
          const result = database.prepare(`UPDATE downloads SET status = 'deleted',
            message = 'The local torrent collection was removed; saved metadata and subtitles were retained.',
            progress = 0, stage = 'Removed from Home Cinema', updated_at = ?
            WHERE video_id = ? AND status IN ('ready', 'deleted', 'expired')`).run(now, row.id);
          if (result.changes) {
            database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(row.id);
            removedFiles += 1;
          }
        }
        removeQueued.run(row.id);
      }
      recordSystemAction({
        actor: 'user', action: 'torrent.collection_removed', entityType: 'torrent-collection', entityId: infoHash,
        outcome: 'succeeded', reasonCode: 'user-requested', sourceComponent: 'home-cinema',
        ruleId: 'torrent-collection-removal-v1',
        details: { episodes: torrentRows.length, localFilesRemoved: removedFiles, metadataRetained: true, subtitlesRetained: true }
      });
      sendJson(response, 200, { removed: true, episodes: torrentRows.length, localFilesRemoved: removedFiles, metadataRetained: true, subtitlesRetained: true });
    } catch (error) {
      console.error(`[torrent] Could not remove collection ${infoHash}:`, error.message || error);
      sendJson(response, 500, { error: 'The torrent collection could not be removed completely.' });
    }
    return;
  }

  const torrentRedownloadMatch = /^\/api\/torrents\/([a-f0-9]{40})\/redownload$/i.exec(url.pathname);
  if (request.method === 'POST' && torrentRedownloadMatch) {
    const infoHash = torrentRedownloadMatch[1].toLowerCase();
    if (redownloadingTorrentHashes.has(infoHash)) {
      sendJson(response, 409, { error: 'This torrent is already being queued for download.' });
      return;
    }
    redownloadingTorrentHashes.add(infoHash);
    let temporaryManifestPath = '';
    try {
      const body = await readBody(request, 2_000_000, { allowEmpty: true });
      const requestedVideoId = String(body.videoId || '').trim();
      const manualRetryRequested = body.retryNow === true;
      if (requestedVideoId && !/^[A-Za-z0-9_-]{11}$/.test(requestedVideoId)) {
        sendJson(response, 400, { error: 'A valid torrent episode ID is required.' });
        return;
      }
      const torrentRows = database.prepare(`SELECT t.video_id AS id, t.torrent_path AS torrentPath,
          t.torrent_name AS torrentName, t.file_size_bytes AS fileSizeBytes,
          v.title, CAST(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END,
            '$.torrent.collection.position') AS INTEGER) AS episodePosition
        FROM torrent_media_sources t JOIN videos v ON v.video_id = t.video_id
        LEFT JOIN video_metadata vm ON vm.video_id = t.video_id
        WHERE t.info_hash = ? ORDER BY CASE WHEN episodePosition IS NULL THEN 1 ELSE 0 END, episodePosition, t.torrent_path`).all(infoHash);
      if (!torrentRows.length) { sendJson(response, 404, { error: 'This torrent is not in the local library.' }); return; }
      const requestedTorrentRow = requestedVideoId ? torrentRows.find(row => row.id === requestedVideoId) : null;
      if (requestedVideoId && !requestedTorrentRow) { sendJson(response, 404, { error: 'This video is not part of the selected torrent.' }); return; }

      let acquisition = { status: 'idle' };
      try { acquisition = JSON.parse(await readFile(torrentAcquisitionStatusPath, 'utf8')); } catch {}
      const matchingAcquisition = torrentAcquisitionWorkerForHash(acquisition, infoHash);
      if (matchingAcquisition) {
        sendJson(response, 409, { error: 'This torrent is already acquiring. Wait for the current job to finish.' });
        return;
      }
      const queuedManifestEntries = (await Promise.all([torrentInboxDirectory, torrentMediaDirectory].map(directory =>
        readdir(directory, { withFileTypes: true }).catch(() => [])
      ))).flat();
      const alreadyQueued = queuedManifestEntries
        .some(entry => entry.isFile() && entry.name.startsWith(`${infoHash}-`) && entry.name.toLowerCase().endsWith('.torrent'));
      if (alreadyQueued) {
        if (manualRetryRequested) {
          const retryRequestsDirectory = path.join(dataDirectory, 'torrents', 'retry-requests');
          await mkdir(retryRequestsDirectory, { recursive: true });
          await writeRuntimeJson(path.join(retryRequestsDirectory, `${infoHash}-${requestedVideoId || 'collection'}.json`), {
            infoHash, videoId: requestedVideoId, requestedAt: new Date().toISOString()
          });
          recordSystemAction({ actor: 'user', action: 'torrent.import_retry_requested',
            entityType: requestedVideoId ? 'video' : 'torrent-collection', entityId: requestedVideoId || infoHash,
            outcome: 'queued', reasonCode: 'user-requested-stale-import-retry', sourceComponent: 'downloads-action-controller',
            ruleId: 'torrent-import-manual-retry-v1', evidence: 'A queued torrent manifest existed; a worker retry request was persisted to release its backoff.',
            details: { infoHash, videoId: requestedVideoId, alreadyQueued: true } });
        }
        sendJson(response, 202, { queued: true, alreadyQueued: true, retryRequested: manualRetryRequested,
          queuedEpisodes: requestedVideoId ? 1 : torrentRows.length });
        return;
      }

      const collectionPath = path.join(torrentCollectionsDirectory, `${infoHash}.json`);
      let collection = null;
      try { collection = JSON.parse(await readFile(collectionPath, 'utf8')); } catch {}
      const preferredManifestName = path.basename(String(collection?.manifestName || ''));
      const archivedManifest = await findArchivedTorrentManifest(infoHash, preferredManifestName);
      if (!archivedManifest) {
        sendJson(response, 404, { error: 'YourTube could not find the archived torrent manifest for this item.' });
        return;
      }

      const rowByPath = new Map(torrentRows.map(row => [row.torrentPath, row]));
      const hasPack = (Array.isArray(collection?.episodes) && collection.episodes.length > 1) || torrentRows.length > 1;
      const episodes = hasPack
        ? (Array.isArray(collection?.episodes) && collection.episodes.length > 1
            ? collection.episodes.map((episode, index) => ({ ...episode, number: Number(episode.number) || index + 1 }))
            : torrentRows.map((row, index) => ({ number: index + 1, path: row.torrentPath, title: row.title, fileSizeBytes: row.fileSizeBytes })))
        : [];
      const missingNumbers = [];
      let locallyAvailableCount = 0;
      const reconciledEpisodes = episodes.map((episode, index) => {
        const row = rowByPath.get(episode.path);
        const isLocal = Boolean(row?.id && getStoredMediaPath(row.id));
        if (isLocal) locallyAvailableCount += 1;
        else if (!requestedVideoId || row?.id === requestedVideoId) missingNumbers.push(Number(episode.number) || index + 1);
        return { ...episode, state: isLocal ? 'saved' : 'queued' };
      });
      if (!hasPack) {
        const isLocal = Boolean(torrentRows[0].id && getStoredMediaPath(torrentRows[0].id));
        if (isLocal) locallyAvailableCount = 1;
        else if (!requestedVideoId || torrentRows[0].id === requestedVideoId) missingNumbers.push(1);
      }
      if (!missingNumbers.length) {
        sendJson(response, 200, { queued: false, queuedEpisodes: 0, alreadyLocal: locallyAvailableCount, message: requestedVideoId ? 'This episode is already available locally.' : 'All videos from this torrent are already available locally.' });
        return;
      }

      const now = new Date().toISOString();
      await mkdir(torrentInboxDirectory, { recursive: true });
      const manifestToken = randomUUID();
      temporaryManifestPath = path.join(torrentInboxDirectory, `.${infoHash}-${manifestToken}.torrent.part`);
      const queuedManifestPath = path.join(torrentInboxDirectory, `${infoHash}-${manifestToken}.torrent`);
      await copyFile(archivedManifest, temporaryManifestPath, fsConstants.COPYFILE_EXCL);
      if (hasPack) {
        const cooldownUntil = new Date(Date.now() + 60_000).toISOString();
        collection = {
          ...(collection && collection.infoHash === infoHash ? collection : {}),
          infoHash,
          title: collection?.title || torrentRows[0].torrentName || 'Torrent collection',
          torrentName: collection?.torrentName || torrentRows[0].torrentName || '',
          manifestName: path.basename(archivedManifest),
          createdAt: collection?.createdAt || now,
          state: 'cooldown', cooldownUntil,
          removedAt: '',
          completedCount: locallyAvailableCount,
          episodes: reconciledEpisodes
        };
        const episodeOrder = [...missingNumbers];
        const planPath = path.join(torrentPlansDirectory, `${infoHash}.json`);
        await writeRuntimeJson(planPath, {
          infoHash, includedEpisodes: [...missingNumbers], episodeOrder,
          paused: false, startImmediately: false, updatedAt: now
        });
        await writeRuntimeJson(collectionPath, collection);
      }
      await rename(temporaryManifestPath, queuedManifestPath);
      temporaryManifestPath = '';
      if (!hasPack && collection?.removedAt) {
        collection = { ...collection, removedAt: '', state: 'complete', updatedAt: now };
        await writeRuntimeJson(collectionPath, collection);
      }
      if (manualRetryRequested) {
        recordSystemAction({ actor: 'user', action: 'torrent.import_retry_requested',
          entityType: requestedVideoId ? 'video' : 'torrent-collection', entityId: requestedVideoId || infoHash,
          outcome: 'queued', reasonCode: 'user-requested-stale-import-retry', sourceComponent: 'downloads-action-controller',
          ruleId: 'torrent-import-manual-retry-v1', evidence: 'The archived torrent manifest was requeued for an immediate folder-worker retry.',
          details: { infoHash, videoId: requestedVideoId, queuedEpisodes: missingNumbers.length, alreadyQueued: false } });
      }
      sendJson(response, 202, { queued: true, queuedEpisodes: missingNumbers.length, alreadyLocal: locallyAvailableCount });
    } catch (error) {
      if (temporaryManifestPath) await unlink(temporaryManifestPath).catch(() => {});
      if (error instanceof SyntaxError) {
        sendJson(response, 400, { error: 'The optional torrent redownload request body must be valid JSON.' });
        return;
      }
      console.error(`[torrent] Could not queue redownload for ${infoHash}:`, error.message || error);
      sendJson(response, 500, { error: 'The archived torrent could not be queued for download.' });
    } finally {
      redownloadingTorrentHashes.delete(infoHash);
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/torrents/plan') {
    try {
      const body = await readBody(request, 16_000);
      const infoHash = String(body.infoHash || '').trim().toLowerCase();
      const action = String(body.action || '').trim();
      if (!/^[a-f0-9]{40}$/.test(infoHash)) { sendJson(response, 400, { error: 'A valid torrent identity is required.' }); return; }
      const collectionPath = path.join(torrentCollectionsDirectory, `${infoHash}.json`);
      let collection;
      try { collection = JSON.parse(await readFile(collectionPath, 'utf8')); }
      catch {
        // A queued manifest may be visible in Home Cinema before the worker has
        // had a chance to create its sidecars (for example while qBittorrent is down).
        const inboxEntries = await readdir(torrentInboxDirectory, { withFileTypes: true }).catch(() => []);
        let queuedManifestName = '';
        for (const entry of inboxEntries) {
          if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.torrent') || entry.name.startsWith('.')) continue;
          try {
            const bytes = await readFile(path.join(torrentInboxDirectory, entry.name));
            const parsed = parseBencode(bytes);
            const candidateHash = createHash('sha1').update(bytes.subarray(parsed.infoStart, parsed.infoEnd)).digest('hex');
            if (candidateHash !== infoHash) continue;
            const manifest = torrentFileList(parsed.info);
            const videos = manifest.files.filter(file => /\.(?:mkv|mp4|webm)$/i.test(file.path));
            if (!videos.length || videos.length > 500) break;
            const now = new Date().toISOString();
            collection = {
              infoHash, title: manifest.multiFile
                ? path.basename(manifest.torrentName, path.extname(manifest.torrentName)).replace(/[._]+/g, ' ').trim() || manifest.torrentName
                : path.basename(manifest.torrentName, path.extname(manifest.torrentName)) || manifest.torrentName,
              torrentName: manifest.torrentName, manifestName: entry.name,
              createdAt: now, updatedAt: now, state: 'queued', removedAt: '', cooldownUntil: '',
              episodes: videos.map((video, index) => ({
                number: index + 1, path: video.path, title: path.basename(video.path),
                fileSizeBytes: video.length, state: 'queued'
              }))
            };
            queuedManifestName = entry.name;
            break;
          } catch {}
        }
        if (!collection) { sendJson(response, 404, { error: 'This torrent pack is no longer available for changes.' }); return; }
        await mkdir(torrentCollectionsDirectory, { recursive: true });
        await writeRuntimeJson(collectionPath, collection);
        const initialPlanPath = path.join(torrentPlansDirectory, `${infoHash}.json`);
        const initialNumbers = collection.episodes.map(episode => episode.number);
        await mkdir(torrentPlansDirectory, { recursive: true });
        await writeRuntimeJson(initialPlanPath, {
          infoHash, includedEpisodes: initialNumbers, episodeOrder: initialNumbers,
          paused: false, startImmediately: false, manifestName: queuedManifestName,
          updatedAt: new Date().toISOString()
        });
      }
      const canControl = collection.infoHash === infoHash
        && !['complete', 'error', 'removed'].includes(collection.state);
      if (!canControl) { sendJson(response, 409, { error: 'This torrent pack is no longer acquiring. Its episode plan is read-only.' }); return; }
      const episodeCount = Array.isArray(collection.episodes) ? collection.episodes.length : 0;
      if (episodeCount < 1 || episodeCount > 500) { sendJson(response, 409, { error: 'This torrent does not contain a selectable video collection.' }); return; }
      const allEpisodes = Array.from({ length: episodeCount }, (_, index) => index + 1);
      const planPath = path.join(torrentPlansDirectory, `${infoHash}.json`);
      let plan = null;
      try { plan = JSON.parse(await readFile(planPath, 'utf8')); } catch {}
      const validNumbers = values => [...new Set((Array.isArray(values) ? values : [])
        .map(Number).filter(number => Number.isInteger(number) && number >= 1 && number <= episodeCount))];
      let included = plan && Array.isArray(plan.includedEpisodes)
        ? validNumbers(plan.includedEpisodes) : allEpisodes;
      let order = plan && Array.isArray(plan.episodeOrder)
        ? validNumbers(plan.episodeOrder) : [...included];
      for (const number of included) if (!order.includes(number)) order.push(number);
      let paused = Boolean(plan?.paused);
      let startImmediately = Boolean(plan?.startImmediately);
      const episodeNumber = Number(body.episodeNumber);
      switch (action) {
        case 'download-all':
          included = allEpisodes;
          order = allEpisodes;
          paused = false;
          startImmediately = true;
          break;
        case 'pause-all':
          paused = true;
          break;
        case 'resume-all':
          paused = false;
          startImmediately = true;
          break;
        case 'download-only':
          if (!Number.isInteger(episodeNumber) || episodeNumber < 1 || episodeNumber > episodeCount) { sendJson(response, 400, { error: 'Choose an episode from this torrent pack.' }); return; }
          included = [episodeNumber];
          order = [episodeNumber];
          paused = false;
          startImmediately = true;
          break;
        case 'download-first':
          if (!Number.isInteger(episodeNumber) || episodeNumber < 1 || episodeNumber > episodeCount) { sendJson(response, 400, { error: 'Choose an episode from this torrent pack.' }); return; }
          included = [...new Set([episodeNumber, ...included])];
          order = [episodeNumber, ...order.filter(number => number !== episodeNumber)];
          paused = false;
          startImmediately = true;
          break;
        case 'exclude-episode':
          if (!Number.isInteger(episodeNumber) || episodeNumber < 1 || episodeNumber > episodeCount) { sendJson(response, 400, { error: 'Choose an episode from this torrent pack.' }); return; }
          included = included.filter(number => number !== episodeNumber);
          order = order.filter(number => number !== episodeNumber);
          break;
        default:
          sendJson(response, 400, { error: 'Unknown torrent pack action.' });
          return;
      }
      const nextPlan = { infoHash, includedEpisodes: included, episodeOrder: order, paused, startImmediately, updatedAt: new Date().toISOString() };
      await mkdir(torrentPlansDirectory, { recursive: true });
      const temporaryPath = `${planPath}.${process.pid}.tmp`;
      await writeFile(temporaryPath, `${JSON.stringify(nextPlan)}\n`, { mode: 0o600 });
      await rename(temporaryPath, planPath);
      sendJson(response, 200, { ok: true, plan: nextPlan });
    } catch (error) {
      sendJson(response, 400, { error: error.message || 'Could not update the torrent episode plan.' });
    }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/torrents/acquisition') {
    let acquisition = { status: 'idle' };
    try { acquisition = JSON.parse(await readFile(torrentAcquisitionStatusPath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') console.warn('[torrent-folder] Could not read acquisition progress:', error.message || error); }
    const workerRunning = Boolean(torrentWorkerProcess && torrentWorkerProcess.exitCode === null && torrentWorkerProcess.signalCode === null);
    const refreshJobState = job => {
      const updatedAt = Date.parse(job.updatedAt || '');
      const stale = !Number.isFinite(updatedAt) || Date.now() - updatedAt > 20_000;
      if (!workerRunning && !['idle', 'complete', 'error', 'retrying', 'stopped', 'waiting-backend'].includes(job.status)) {
        return { ...job, status: 'restarting', stage: 'Torrent worker reconnecting', message: 'The acquisition worker is restarting; staged data is preserved.' };
      }
      if (workerRunning && stale && !['idle', 'complete', 'error', 'retrying', 'stopped', 'waiting-backend'].includes(job.status)) {
        return { ...job, status: 'stale', stage: 'Progress update delayed', message: 'The torrent worker has not reported progress recently.' };
      }
      return job;
    };
    const allJobs = (Array.isArray(acquisition.jobs) ? acquisition.jobs
      : Array.isArray(acquisition.activeJobs) ? acquisition.activeJobs : []).map(refreshJobState);
    const activeHashes = new Set((Array.isArray(acquisition.activeJobs) ? acquisition.activeJobs : [])
      .map(job => String(job.infoHash || '').toLowerCase()));
    const activeJobs = allJobs.filter(job => activeHashes.has(String(job.infoHash || '').toLowerCase()));
    const primary = activeJobs[0] || allJobs[0] || refreshJobState(acquisition);
    const activeCount = Number(acquisition.activeCount);
    const workerSlots = Number(acquisition.workerSlots);
    sendJson(response, 200, {
      ...primary, activeJobs, jobs: allJobs,
      activeCount: Number.isFinite(activeCount) ? activeCount : activeJobs.length,
      workerSlots: Number.isFinite(workerSlots) && workerSlots > 0 ? workerSlots : 2, workerRunning
    });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/downloads/kept-local') {
    const counts = database.prepare(`SELECT
      SUM(CASE WHEN k.status IN ('queued', 'copying', 'waiting-drive', 'waiting-media', 'retry') THEN 1 ELSE 0 END) AS inProgress,
      SUM(CASE WHEN k.status IN ('failed', 'conflict') THEN 1 ELSE 0 END) AS attention,
      SUM(CASE WHEN k.status = 'ready' THEN 1 ELSE 0 END) AS ready
      FROM kept_local_media k JOIN video_preferences p ON p.video_id = k.video_id AND p.kept = 1
      WHERE k.status <> 'released'`).get();
    const rows = database.prepare(`SELECT v.video_id AS id, v.title, v.channel, v.thumbnail, v.avatar, v.duration,
        v.kind, k.status, k.size_bytes AS sizeBytes, k.copied_bytes AS copiedBytes,
        k.message, k.attempts, k.updated_at AS updatedAt, k.completed_at AS completedAt,
        COALESCE((SELECT source_label FROM video_provenance vp WHERE vp.video_id = v.video_id
          ORDER BY vp.last_seen DESC, vp.source_type LIMIT 1), '') AS sourceLabel
      FROM kept_local_media k JOIN video_preferences p ON p.video_id = k.video_id AND p.kept = 1
      JOIN videos v ON v.video_id = k.video_id
      WHERE k.status <> 'released' AND (k.status <> 'ready' OR k.video_id IN (
        SELECT ready.video_id FROM kept_local_media ready
        JOIN video_preferences readyPref ON readyPref.video_id = ready.video_id AND readyPref.kept = 1
        WHERE ready.status = 'ready' ORDER BY ready.completed_at DESC, ready.updated_at DESC LIMIT 8
      ))
      ORDER BY CASE k.status WHEN 'copying' THEN 0 WHEN 'queued' THEN 1 WHEN 'waiting-drive' THEN 2
        WHEN 'waiting-media' THEN 3 WHEN 'retry' THEN 4 WHEN 'failed' THEN 5 WHEN 'conflict' THEN 6 ELSE 7 END,
        k.updated_at DESC, v.title COLLATE NOCASE`).all();
    sendJson(response, 200, localizeCachedImages({
      items: rows,
      summary: { inProgress: Number(counts.inProgress) || 0, attention: Number(counts.attention) || 0, ready: Number(counts.ready) || 0 }
    }));
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/downloads/active') {
    const rows = database.prepare(`
      SELECT v.video_id AS id, v.title, v.channel, v.thumbnail, v.duration, d.status AS status,
        d.progress, d.updated_at AS updatedAt, d.started_at AS startedAt,
        d.origin AS origin, COALESCE(t.file_size_bytes, 0) AS sourceFileBytes,
        t.info_hash AS torrentInfoHash,
        trim(COALESCE(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END,
          '$.torrent.collection.title'), '')) AS torrentCollectionTitle,
        CAST(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END,
          '$.torrent.collection.position') AS INTEGER) AS torrentEpisodePosition,
        CAST(json_extract(CASE WHEN json_valid(vm.metadata_json) THEN vm.metadata_json ELSE '{}' END,
          '$.torrent.collection.count') AS INTEGER) AS torrentEpisodeCount,
        CASE WHEN d.status = 'importing' THEN 'integrity'
          WHEN q.status IN ('paused-offline', 'paused-limit') THEN 'paused' ELSE q.status END AS retryStatus,
        CASE WHEN q.status = 'paused-offline' THEN 'Paused for Offline mode'
          WHEN q.status = 'paused-limit' THEN 'Paused during YouTube cooldown'
          ELSE d.stage END AS stage,
        d.message AS message, q.last_error AS retryError, q.attempts AS retryAttempts,
        q.next_retry_at AS retryAt
      FROM downloads d JOIN videos v ON v.video_id = d.video_id
      LEFT JOIN download_retry_queue q ON q.video_id = d.video_id
      LEFT JOIN torrent_media_sources t ON t.video_id = d.video_id
      LEFT JOIN video_metadata vm ON vm.video_id = v.video_id
      WHERE d.status IN ('downloading', 'importing') OR q.status IN ('pending', 'waiting-live', 'paused', 'paused-offline', 'paused-limit')
      ORDER BY d.updated_at DESC
    `).all();
    let torrentAcquisition = { status: 'idle' };
    try { torrentAcquisition = JSON.parse(await readFile(torrentAcquisitionStatusPath, 'utf8')); } catch {}
    const withLiveStats = await Promise.all(rows.map(async row => {
      const job = jobs.get(row.id) || mediaFolderImportJobs.get(row.id);
      const isTorrentImport = row.status === 'importing' && row.origin === 'torrent-import'
        && !job?.integrityQueued && !job?.integrityChecking;
      const isTorrentImportStopped = isTorrentImport && row.stage === 'Import stopped · rerun torrent:import';
      const activeTorrentWorker = isTorrentImport && row.torrentInfoHash
        ? torrentAcquisitionWorkerForHash(torrentAcquisition, row.torrentInfoHash)
        : null;
      const torrentImportAgeMs = Date.now() - Date.parse(row.updatedAt || '');
      const isTorrentImportStale = isTorrentImport && !activeTorrentWorker && (isTorrentImportStopped
        || row.stage === 'Waiting for torrent folder worker'
        || !Number.isFinite(torrentImportAgeMs) || torrentImportAgeMs >= 60_000);
      const localMediaAvailable = Boolean(getStoredMediaPath(row.id));
      const torrentRecoveryBlockedReason = isTorrentImportStale && !localMediaAvailable
        ? !/^[a-f0-9]{40}$/.test(String(row.torrentInfoHash || '').toLowerCase())
          ? 'The torrent source identity is missing, so this item cannot be safely resumed.'
          : mediaDirectoryIsExternal && externalMediaTargetUnavailable
            ? 'Reconnect the external library drive before retrying. The media may still be stored there.'
            : ''
        : '';
      return {
        ...row,
        youtubeCooldownUntil: getEnforcedYoutubeDownloadCooldownUntil(),
        isTorrentImport,
        isTorrentPackEpisode: row.origin === 'torrent-import' && Number(row.torrentEpisodeCount) > 1,
        isTorrentImportStopped,
        isTorrentImportStale,
        localMediaAvailable,
        torrentRecoveryAvailable: isTorrentImportStale && !torrentRecoveryBlockedReason,
        torrentRecoveryBlockedReason,
        torrentDismissAvailable: isTorrentImportStale && !localMediaAvailable && !torrentRecoveryBlockedReason,
        isIntegrityImport: !isTorrentImport && (row.status === 'importing' || Boolean(job?.integrityQueued || job?.integrityChecking)),
        isLive: Boolean(job?.isLive),
        integrityQueued: Boolean(!isTorrentImport && (job?.integrityQueued || row.status === 'importing' && !job)),
        integrityChecking: Boolean(job?.integrityChecking),
        integrityProgress: Number.isFinite(job?.integrityProgress) ? job.integrityProgress : null,
        integrityPhase: job?.integrityPhase || '',
        finishAvailable: finishWindowElapsed(row.startedAt || job?.startedAt),
        pauseRequested: Boolean(job?.pauseRequested),
        finishRequested: Boolean(job?.finishRequested),
        endRequested: Boolean(job?.endRequested),
        discardRequested: Boolean(job?.discardRequested),
        fileBytes: await currentDownloadBytes(row.id)
      };
    }));
    sendJson(response, 200, withLiveStats);
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/external-media/replies' && localExtensionRequest) {
    try {
      const body = await readBody(request, 8_000_000);
      const parsed = parseXStatusUrl(body.sourceUrl);
      if (!parsed) { sendJson(response, 400, { error: 'A valid X status URL is required to save replies.' }); return; }
      const captureId = String(body.captureId || '');
      let assignedJob = null;
      if (captureId) {
        assignedJob = database.prepare(`SELECT video_id AS videoId, provider, objective FROM browser_metadata_capture_queue
          WHERE capture_id = ? AND status = 'capturing'`).get(captureId);
        if (!assignedJob || assignedJob.provider !== 'x' || assignedJob.objective !== 'replies') {
          sendJson(response, 409, { error: 'This X reply capture is no longer active.' }); return;
        }
      }
      const source = database.prepare(`SELECT video_id AS id FROM external_media_sources
        WHERE provider = 'x' AND source_id = ?`).get(parsed.sourceId);
      if (!source) {
        if (assignedJob) {
          database.prepare(`DELETE FROM browser_metadata_capture_queue WHERE capture_id = ? AND status = 'capturing'`).run(captureId);
          recordSystemAction({ actor: 'extension', action: 'metadata.capture_cancelled', entityType: 'video',
            entityId: assignedJob.videoId, outcome: 'cancelled', reasonCode: 'x-source-removed-during-capture',
            sourceComponent: 'metadata-adapter.x', ruleId: 'browser-metadata-result-v1',
            evidence: 'The saved X source was removed before its replies were captured.',
            details: { provider: 'x', objective: 'replies', captureId } });
        }
        sendJson(response, 200, { ok: true, captured: false, reason: 'source-not-saved', message: 'Save this X post to YourTube before capturing its replies.' });
        return;
      }
      if (assignedJob && assignedJob.videoId !== source.id) {
        sendJson(response, 409, { error: 'The X post does not match the assigned metadata capture.' }); return;
      }
      const rawComments = Array.isArray(body.comments) ? body.comments.slice(0, 1000) : [];
      const safeComments = rawComments.flatMap(comment => {
        if (!comment || typeof comment !== 'object') return [];
        const commentId = String(comment.id || '').trim();
        if (!/^\d{1,40}$/.test(commentId)) return [];
        const parent = String(comment.parent || '').trim();
        if (parent && parent.toLowerCase() !== 'root' && !/^\d{1,40}$/.test(parent)) return [];
        const authorUrl = String(comment.authorUrl || '').trim();
        let safeAuthorUrl = '';
        try {
          const author = new URL(authorUrl);
          if (author.protocol === 'https:' && ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(author.hostname)) safeAuthorUrl = author.href.slice(0, 2000);
        } catch {}
        const authorThumbnail = safeImage(comment.authorThumbnail || '');
        return [{
          id: commentId,
          parent: parent.toLowerCase() === 'root' ? parsed.sourceId : parent,
          author: String(comment.author || '').slice(0, 200),
          authorId: String(comment.authorId || '').slice(0, 300),
          authorUrl: safeAuthorUrl,
          authorThumbnail: authorThumbnail && isAllowedXImageSource(authorThumbnail) ? authorThumbnail : '',
          text: String(comment.text || '').slice(0, 4000),
          likes: Number(comment.likes) || 0,
          replyCount: Number(comment.replyCount) || 0,
          published: String(comment.published || '').slice(0, 100),
          timestamp: comment.timestamp !== null && comment.timestamp !== '' && Number.isFinite(Number(comment.timestamp))
            ? Number(comment.timestamp) : null,
          replyCountKnownZero: comment.replyCountKnownZero === true
        }];
      }).filter(comment => comment.text.trim());
      if (!safeComments.some(comment => comment.id === parsed.sourceId)) {
        sendJson(response, 400, { error: 'The captured X thread must include its original post.' });
        return;
      }
      const rootReplyCount = Number(safeComments.find(comment => comment.id === parsed.sourceId)?.replyCount) || 0;
      const rootHasKnownNoReplies = body.comments?.find?.(comment => String(comment?.id || '') === parsed.sourceId)?.replyCountKnownZero === true;
      if (safeComments.length === 1 && !rootHasKnownNoReplies) {
        const message = rootReplyCount > 0
          ? `X showed the original post but none of its ${rootReplyCount} reported replies. The browser adapter will retry.`
          : 'X showed the original post, but has not shown whether replies are available. The browser adapter will retry.';
        if (assignedJob) {
          const retry = finishBrowserMetadataCapture(captureId, {
            failed: true, message, reasonCode: 'x-replies-not-rendered'
          });
          sendJson(response, 202, { ok: true, captured: false, retry: true, ...retry });
        } else {
          const queue = reportedNetworkMode() === 'online' && connectivityStatus.available !== false
            ? queueBrowserMetadataCapture(source.id, 'x', 'replies', { reason: message })
            : { queued: false, status: 'offline' };
          sendJson(response, 202, { ok: true, captured: false, retry: queue.queued,
            message: queue.queued ? message : 'The X thread is incomplete. Set YourTube Online to queue a browser recapture.' });
        }
        return;
      }
      const saved = saveXReplySnapshot(source.id, parsed.sourceId, parsed.sourceUrl, safeComments);
      const queue = assignedJob ? finishBrowserMetadataCapture(captureId, {
        failed: false, message: `Captured ${saved.count} X posts in the thread.`, reasonCode: 'x-replies-captured'
      }) : null;
      sendJson(response, 200, { ok: true, captured: true, provider: 'x', sourceId: parsed.sourceId, ...saved, queue });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'The captured X reply thread was too large.' : error.message || 'X replies could not be saved.' });
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/external-media' && localExtensionRequest) {
    let externalProviderLabel = 'X';
    try {
      if (networkMode !== 'online' || offlinePreparationRequested) {
        sendJson(response, 409, { error: 'External media acquisition is unavailable while YourTube is Offline or switching Offline.', mode: reportedNetworkMode() });
        return;
      }
      if (connectivityStatus.available === false) {
        sendJson(response, 503, { error: 'YourTube is Online, but the internet connection is unavailable. The external item was not queued.' });
        return;
      }
      const body = await readBody(request, 40_000);
      externalProviderLabel = body.provider === 'yahoo' ? 'Yahoo' : 'X';
      if (body.provider === 'yahoo') {
        const queued = await queueYahooMediaCapture(body, { metadataOnly: body.metadataOnly === true });
        const statusCode = queued.metadataOnly || queued.download?.status === 'ready' ? 200 : 202;
        sendJson(response, statusCode, queued);
        return;
      }
      const parsed = parseXStatusUrl(body.sourceUrl);
      if (!parsed) { sendJson(response, 400, { error: 'Open a supported X post containing a video, then use its YourTube download control.' }); return; }

      const cleanText = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      const suppliedTitle = cleanText(body.title).slice(0, 500);
      const authorName = cleanText(body.authorName).slice(0, 200);
      const validXImage = value => {
        const source = safeImage(value);
        return source && isAllowedXImageSource(source) ? source : '';
      };
      const id = externalLocalVideoId('x', parsed.sourceId);
      const priorSource = database.prepare('SELECT video_id AS id FROM external_media_sources WHERE provider = ? AND source_id = ?').get('x', parsed.sourceId);
      const existingVideo = database.prepare('SELECT title, channel, thumbnail, avatar, duration FROM videos WHERE video_id = ?').get(id);
      const priorTitle = String(existingVideo?.title || '').trim();
      const priorAuthor = String(existingVideo?.channel || '').trim();
      const title = suppliedTitle || (priorTitle && !/^X video(?:\s|$)/i.test(priorTitle) ? priorTitle : `X video${parsed.handle ? ` · @${parsed.handle}` : ''}`);
      const priorAuthorIsFallback = !priorAuthor || /^(?:X creator unavailable|channel unavailable)$/i.test(priorAuthor)
        || parsed.handle && priorAuthor.toLowerCase() === `@${parsed.handle}`.toLowerCase();
      const author = authorName || (!priorAuthorIsFallback ? priorAuthor : parsed.handle ? `@${parsed.handle}` : 'X creator unavailable');
      const thumbnail = validXImage(body.thumbnail) || String(existingVideo?.thumbnail || '').trim();
      const avatar = validXImage(body.avatar) || String(existingVideo?.avatar || '').trim();
      const durationSeconds = Math.max(0, Math.min(24 * 60 * 60, Number(body.durationSeconds) || 0));
      const duration = durationSeconds > 0 ? formatDurationSeconds(durationSeconds) : String(existingVideo?.duration || '').trim();
      let previousMetadata = {};
      try { previousMetadata = JSON.parse(database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value || '{}'); } catch {}
      const description = cleanText(body.description).slice(0, 5000);
      const acquisitionTopic = cleanText(body.acquisitionTopic).slice(0, 160);
      const previousAcquisitionTopics = Array.isArray(previousMetadata.acquisitionTopics) ? previousMetadata.acquisitionTopics : [];
      const acquisitionTopics = [...new Set([...previousAcquisitionTopics, ...(acquisitionTopic ? [acquisitionTopic] : [])])].slice(-30);
      const alreadyHasCapture = Boolean(priorSource?.id);
      const metadataAddsInformation = !alreadyHasCapture
        || suppliedTitle && suppliedTitle !== String(previousMetadata.sourceTitle || priorTitle)
        || authorName && authorName !== String(previousMetadata.sourceAuthor || priorAuthor)
        || description && description !== String(previousMetadata.sourceDescription || '')
        || acquisitionTopic && !previousAcquisitionTopics.includes(acquisitionTopic)
        || validXImage(body.thumbnail) && !String(existingVideo?.thumbnail || '').trim()
        || validXImage(body.avatar) && !String(existingVideo?.avatar || '').trim()
        || durationSeconds > 0 && !String(existingVideo?.duration || '').trim();
      if (body.metadataOnly === true && alreadyHasCapture && !metadataAddsInformation) {
        sendJson(response, 200, { ok: true, id: priorSource.id, duplicate: true, metadataOnly: true, message: 'This X post was already captured; no duplicate update was needed.' });
        return;
      }
      const now = new Date().toISOString();
      const issues = [externalIssue('id-mapping', `X post ID ${parsed.sourceId} is mapped to YourTube ID ${id}.`, 'The source link is stored separately; local media filenames, playback, and checksums use the stable YourTube ID.')];
      if (/^X video(?:\s|$)/i.test(title)) issues.push(externalIssue('title-missing', 'The post did not expose readable text to use as a title.', 'A fallback title was saved; the captured text can be updated later without changing the media ID.'));
      if (/^(?:X creator unavailable|channel unavailable|@[\p{L}\p{N}._-]+)$/iu.test(author)) issues.push(externalIssue('author-missing', 'The post did not expose the creator display name.', 'The media remains linked to its X status URL; yt-dlp metadata or a later page capture can fill the creator name.'));
      if (!thumbnail) issues.push(externalIssue('thumbnail-missing', 'No supported X thumbnail was visible when the download was requested.', 'The local media can still be acquired; the card will use YourTube’s placeholder until a thumbnail is captured.'));
      if (!avatar) issues.push(externalIssue('avatar-missing', 'No X profile avatar was available to store.', 'The card will use the author initials until an avatar is captured.'));
      if (!duration) issues.push(externalIssue('duration-pending', 'The X player had not exposed its duration yet.', 'YourTube will probe the finished local media file and save its actual duration.'));

      if (priorSource?.id) {
        const existingIssues = externalMediaSource(priorSource.id)?.issues || [];
        for (const oldIssue of existingIssues) {
          if (oldIssue?.code === 'extractor-id-differs') issues.push(oldIssue);
        }
      }
      database.exec('BEGIN IMMEDIATE');
      try {
        upsertVideo.run(id, parsed.sourceUrl, title, author, '', '', thumbnail, avatar, duration,
          'Captured from X by the YourTube browser extension.', 'short', 'search', '', 0, now, now);
        database.prepare(`INSERT INTO video_provisions (video_id, category, first_seen, last_seen) VALUES (?, 'external', ?, ?)
          ON CONFLICT(video_id, category) DO UPDATE SET last_seen = excluded.last_seen`).run(id, now, now);
        recordVideoProvenance(id, { sourceType: 'external', sourceKey: `x:${parsed.sourceId}`, sourceLabel: 'X', sourceUrl: parsed.sourceUrl }, now,
          { sourceType: 'external', sourceKey: `x:${parsed.sourceId}`, sourceLabel: 'X', sourceUrl: parsed.sourceUrl });
        database.prepare(`INSERT INTO external_media_sources (video_id, provider, source_id, source_url, extractor_id, issues_json, created_at, updated_at)
          VALUES (?, 'x', ?, ?, '', ?, ?, ?)
          ON CONFLICT(video_id) DO UPDATE SET source_url = excluded.source_url, issues_json = excluded.issues_json, updated_at = excluded.updated_at`)
          .run(id, parsed.sourceId, parsed.sourceUrl, JSON.stringify(issues), now, now);
        const metadata = {
          ...previousMetadata,
          sourceProvider: 'x', sourceId: parsed.sourceId, sourceUrl: parsed.sourceUrl,
          sourceTitle: suppliedTitle || previousMetadata.sourceTitle || title,
          sourceAuthor: authorName || previousMetadata.sourceAuthor || author,
          sourceDescription: description || previousMetadata.sourceDescription || '',
          acquisitionTopics,
          sourceCapturedAt: body.title || body.authorName || body.description || acquisitionTopic ? now : previousMetadata.sourceCapturedAt || now,
          metadataSource: previousMetadata.extractorMetadataCaptured ? 'yt-dlp' : body.title || body.authorName || body.description ? 'browser-page' : previousMetadata.metadataSource || 'url-ingest',
          idMapping: { sourceId: parsed.sourceId, localId: id },
          issues
        };
        database.prepare(`INSERT INTO video_metadata (video_id, metadata_json, local_assets_json, updated_at) VALUES (?, ?, '[]', ?)
          ON CONFLICT(video_id) DO UPDATE SET metadata_json = excluded.metadata_json, updated_at = excluded.updated_at`)
          .run(id, JSON.stringify(metadata), now);
        database.prepare(`INSERT OR IGNORE INTO video_comments (video_id, status, comments_json, message, updated_at)
          VALUES (?, 'unavailable', '[]', 'Open the original X post in your browser with the YourTube extension active to capture its loaded replies.', ?)`)
          .run(id, now);
        isolateShortFromStandardFlows(id);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      externalMediaPublicById.set(id, { provider: 'x', sourceId: parsed.sourceId, sourceUrl: parsed.sourceUrl, extractorId: '', issues });

      if (body.metadataOnly === true) {
        sendJson(response, 200, { id, provider: 'x', sourceId: parsed.sourceId, sourceUrl: parsed.sourceUrl, issues, metadataOnly: true, updated: alreadyHasCapture });
        return;
      }

      if (getStoredMediaPath(id)) {
        const current = database.prepare('SELECT status FROM downloads WHERE video_id = ?').get(id);
        if (current?.status !== 'ready' || !hasSavedIntegrityChecksum(id)) await beginDownload(id);
      } else {
        const retry = database.prepare('SELECT status FROM download_retry_queue WHERE video_id = ?').get(id);
        if (!retry || !['pending', 'running', 'waiting-live', 'paused', 'paused-offline', 'paused-limit', 'exhausted'].includes(retry.status)) {
          saveDownload(id, 'error', 'Queued from X in the browser.', 0, 'Waiting in download queue');
          database.prepare(`INSERT INTO download_retry_queue (video_id, attempts, status, next_retry_at, last_error, updated_at)
            VALUES (?, 0, 'pending', ?, 'Queued from X in the browser.', ?)
            ON CONFLICT(video_id) DO UPDATE SET attempts = 0, status = 'pending', next_retry_at = excluded.next_retry_at,
              last_error = excluded.last_error, updated_at = excluded.updated_at`).run(id, now, now);
          await runDownloadRetries();
        }
      }
      const download = getDownload(id) || { status: 'error', message: 'The download queue did not create a status record.' };
      if (download.status === 'ready' && externalMetadataNeedsRefresh(id)) {
        updateDownloadedMetadata(id, 'pending', 'queued', 'Refreshing X metadata from yt-dlp for this existing local file.', { attempts: 0, nextAttemptAt: '' });
        setTimeout(() => runDownloadedMetadataQueue().catch(error => console.warn('[download-metadata] X refresh:', error.message || error)), 0).unref();
      }
      sendJson(response, download.status === 'ready' ? 200 : 202, { id, provider: 'x', sourceId: parsed.sourceId, sourceUrl: parsed.sourceUrl, issues, download });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? `${externalProviderLabel} capture details were too large.` : error.message || `${externalProviderLabel} media could not be queued.` });
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/sync') {
    try {
      if (mediaDiscoveryPaused()) { const mode = reportedNetworkMode(); sendJson(response, 409, { error: mode === 'preparing' ? 'New media discovery is paused while YourTube is switching to Offline.' : 'YourTube is offline.', mode }); return; }
      const parsed = await readBody(request);
      if (mediaDiscoveryPaused()) { const mode = reportedNetworkMode(); sendJson(response, 409, { error: mode === 'preparing' ? 'New media discovery is paused while YourTube is switching to Offline.' : 'YourTube is offline.', mode }); return; }
      const incomingVideos = Array.isArray(parsed.videos) ? parsed.videos.slice(0, 500) : [];
      const incomingSubscriptions = Array.isArray(parsed.subscriptions) ? parsed.subscriptions.slice(0, 500) : [];
      const incomingPlaylists = Array.isArray(parsed.playlists) ? parsed.playlists.slice(0, 30) : [];
      const provisionCategory = parsed.provisionCategory === 'other' ? 'other' : 'homepage';
      const incomingHomepageCategories = provisionCategory === 'homepage' && Array.isArray(parsed.homepageCategories)
        ? parsed.homepageCategories.slice(0, 60) : [];
      const homepageLayout = provisionCategory === 'homepage' && /^[a-f0-9-]{36}$/i.test(String(parsed.homepageLayout?.captureId || ''))
        ? parsed.homepageLayout : null;
      const extensionVersion = String(parsed.extensionVersion || '').trim().slice(0, 40) || 'unknown';
      const now = new Date().toISOString();
      let acceptedVideos = 0;
      let acceptedSubscriptions = 0;
      let acceptedPlaylists = 0;
      let acceptedPlaylistItems = 0;
      database.exec('BEGIN IMMEDIATE');
      try {
        incomingVideos.forEach((raw, position) => {
          const video = cleanVideo(raw, position);
          if (!video) return;
          recordExtensionDuration(extensionVersion, video, provisionCategory, now);
          upsertVideo.run(video.id, video.url, video.title, video.channel, video.channelKey, video.channelUrl, video.thumbnail, video.avatar, video.duration, video.meta, video.kind, video.section, video.topic, video.position, now, now);
          saveVideoPublication(video.id, video);
          if (video.kind === 'short') {
            isolateShortFromStandardFlows(video.id);
          }
          database.prepare(`INSERT INTO video_provisions (video_id, category, first_seen, last_seen) VALUES (?, ?, ?, ?)
            ON CONFLICT(video_id, category) DO UPDATE SET last_seen = excluded.last_seen`).run(video.id, provisionCategory, now, now);
          const fallbackSource = provisionCategory === 'homepage'
            ? { sourceType: 'homepage', sourceKey: 'homepage', sourceLabel: 'YouTube homepage', sourceUrl: 'https://www.youtube.com/' }
            : { sourceType: 'youtube-page', sourceLabel: 'YouTube page' };
          recordVideoProvenance(video.id, raw.provenance || parsed.sourceContext, now, fallbackSource);
          const sourceChannelKey = cleanChannelKey(raw.sourceChannelKey);
          const sourceTab = ['home', 'videos', 'shorts', 'streams', 'playlists', 'community'].includes(raw.sourceTab) ? raw.sourceTab : '';
          if (sourceChannelKey && sourceTab) {
            const sourceChannelUrl = channelUrlForKey(sourceChannelKey, sourceTab);
            database.prepare(`INSERT INTO channels (channel_key, channel_url, name, description, avatar, banner, subscriber_count, video_count, created_at, updated_at)
              VALUES (?, ?, ?, '', '', '', '', '', ?, ?)
              ON CONFLICT(channel_key) DO UPDATE SET channel_url = excluded.channel_url,
                name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE channels.name END, updated_at = excluded.updated_at`)
              .run(sourceChannelKey, sourceChannelUrl, video.channel, now, now);
            database.prepare(`INSERT INTO channel_items (channel_key, video_id, tab_key, position, added_at)
              VALUES (?, ?, ?, ?, ?) ON CONFLICT(channel_key, video_id, tab_key)
              DO UPDATE SET position = excluded.position, added_at = excluded.added_at`)
              .run(sourceChannelKey, video.id, sourceTab, video.position, now);
          }
          acceptedVideos += 1;
        });
        incomingSubscriptions.forEach((raw, position) => {
          const subscription = cleanSubscription(raw, position);
          if (!subscription) return;
          upsertSubscription.run(subscription.key, subscription.name, subscription.avatar, position, now);
          acceptedSubscriptions += 1;
        });
        const saveHomepageCategory = database.prepare(`INSERT INTO homepage_categories
          (category_key, title, sort_position, discovered_at, last_seen, last_captured_at)
          VALUES (?, ?, ?, ?, ?, '') ON CONFLICT(category_key) DO UPDATE SET title = excluded.title,
          sort_position = excluded.sort_position, last_seen = excluded.last_seen`);
        const seenHomepageCategoryKeys = new Set();
        incomingHomepageCategories.forEach((raw, position) => {
          const title = String(raw?.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
          const key = String(raw?.key || '').toLowerCase();
          if (!title || !/^[a-z0-9-]{1,70}$/.test(key) || seenHomepageCategoryKeys.has(key)) return;
          seenHomepageCategoryKeys.add(key);
          const requestedPosition = Number.parseInt(raw?.position, 10);
          const categoryPosition = Number.isInteger(requestedPosition) && requestedPosition >= 0 ? Math.min(requestedPosition, 10000) : position;
          saveHomepageCategory.run(key, title, categoryPosition, now, now);
        });
        incomingPlaylists.forEach(raw => {
          const playlist = cleanPlaylist(raw);
          if (!playlist) return;
          const existing = database.prepare('SELECT source, title FROM playlists WHERE playlist_id = ?').get(playlist.id);
          if (existing?.source === 'local') return;
          const playlistTitle = playlist.title || existing?.title || (playlist.kind === 'mix' ? 'YouTube Mix' : 'YouTube playlist');
          const nonShortDeclaredCount = Math.max(0, playlist.itemCount - playlist.items.filter(video => video.kind === 'short').length);
          database.prepare(`INSERT INTO playlists
            (playlist_id, title, source, kind, source_url, channel, thumbnail, declared_item_count, is_complete, created_at, updated_at)
            VALUES (?, ?, 'youtube', ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(playlist_id) DO UPDATE SET
              title = CASE WHEN lower(excluded.title) IN ('youtube playlist', 'youtube mix')
                AND playlists.title <> '' AND lower(playlists.title) NOT IN ('youtube playlist', 'youtube mix')
                THEN playlists.title ELSE excluded.title END,
              kind = excluded.kind, source_url = excluded.source_url,
              channel = CASE WHEN excluded.channel <> '' THEN excluded.channel ELSE playlists.channel END,
              thumbnail = CASE WHEN excluded.thumbnail <> '' THEN excluded.thumbnail ELSE playlists.thumbnail END,
              declared_item_count = MAX(playlists.declared_item_count, excluded.declared_item_count),
              is_complete = MAX(playlists.is_complete, excluded.is_complete), updated_at = excluded.updated_at
            WHERE playlists.source = 'youtube'`)
            .run(playlist.id, playlistTitle, playlist.kind, playlist.sourceUrl, playlist.channel, playlist.thumbnail,
              nonShortDeclaredCount, playlist.complete ? 1 : 0, now, now);
          acceptedPlaylists += 1;
          const addItem = database.prepare(`INSERT INTO playlist_items (playlist_id, video_id, position, source_key, added_at)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT(playlist_id, source_key) DO UPDATE SET
              video_id = excluded.video_id, position = excluded.position`);
          playlist.items.forEach((video, position) => {
            const itemPosition = Number.isInteger(video.position) ? video.position : position;
            recordExtensionDuration(extensionVersion, video, 'playlist', now);
            recordVideoProvenance(video.id, null, now, {
              sourceType: 'playlist', sourceKey: playlist.id,
              sourceLabel: `YouTube playlist · ${playlist.title || 'YouTube playlist'}`, sourceUrl: playlist.sourceUrl
            });
            upsertPlaylistVideo.run(video.id, video.url, video.title, video.channel, video.channelKey, video.channelUrl, video.thumbnail, video.avatar,
              video.duration, video.meta, video.kind, position, now, now);
            if (video.kind === 'short') database.prepare("UPDATE videos SET kind = 'short' WHERE video_id = ?").run(video.id);
            const storedKind = database.prepare('SELECT kind FROM videos WHERE video_id = ?').get(video.id)?.kind;
            saveVideoPublication(video.id, video);
            if (storedKind === 'short') {
              isolateShortFromStandardFlows(video.id);
            } else {
              database.prepare(`INSERT INTO video_provisions (video_id, category, first_seen, last_seen)
                VALUES (?, 'playlist', ?, ?) ON CONFLICT(video_id, category) DO UPDATE SET last_seen = excluded.last_seen`)
                .run(video.id, now, now);
              addItem.run(playlist.id, video.id, itemPosition, `youtube:${itemPosition}`, now);
              acceptedPlaylistItems += 1;
            }
          });
          if (playlist.complete) {
            const capturedKeys = new Set(playlist.items.flatMap((video, position) =>
              video.kind === 'short' ? [] : [`youtube:${Number.isInteger(video.position) ? video.position : position}`]));
            const previousItems = database.prepare("SELECT source_key AS sourceKey FROM playlist_items WHERE playlist_id = ? AND source_key LIKE 'youtube:%'").all(playlist.id);
            const removeItem = database.prepare('DELETE FROM playlist_items WHERE playlist_id = ? AND source_key = ?');
            for (const item of previousItems) if (!capturedKeys.has(item.sourceKey)) removeItem.run(playlist.id, item.sourceKey);
            database.prepare(`UPDATE playlists SET declared_item_count = (
              SELECT COUNT(*) FROM playlist_items i JOIN videos v ON v.video_id = i.video_id
              WHERE i.playlist_id = playlists.playlist_id AND v.kind <> 'short'
            ) WHERE playlist_id = ?`).run(playlist.id);
          }
        });
        if (homepageLayout) {
          const captureId = String(homepageLayout.captureId);
          database.prepare(`INSERT INTO homepage_captures (capture_id, captured_at, first_seen, last_seen)
            VALUES (?, ?, ?, ?) ON CONFLICT(capture_id) DO UPDATE SET captured_at = excluded.captured_at, last_seen = excluded.last_seen`)
            .run(captureId, now, now, now);
          database.prepare('DELETE FROM homepage_placements WHERE capture_id = ?').run(captureId);
          database.prepare('DELETE FROM homepage_sections WHERE capture_id = ?').run(captureId);
          const sectionRows = Array.isArray(homepageLayout.sections) ? homepageLayout.sections.slice(0, 80) : [];
          const insertSection = database.prepare(`INSERT INTO homepage_sections
            (capture_id, section_key, title, kind, topic, section_position) VALUES (?, ?, ?, ?, ?, ?)`);
          const insertPlacement = database.prepare(`INSERT OR IGNORE INTO homepage_placements
            (capture_id, section_key, video_id, position, mix_id) VALUES (?, ?, ?, ?, ?)`);
          const hasVideo = database.prepare('SELECT 1 FROM videos WHERE video_id = ?');
          const seenSectionKeys = new Set();
          let placementCount = 0;
          sectionRows.forEach((rawSection, sectionIndex) => {
            const sectionKey = String(rawSection?.key || '').trim().slice(0, 120);
            if (!/^[a-z0-9:_-]{1,120}$/i.test(sectionKey) || seenSectionKeys.has(sectionKey)) return;
            seenSectionKeys.add(sectionKey);
            const title = String(rawSection?.title || '').replace(/\s+/g, ' ').trim().slice(0, 160) || 'YouTube';
            const kind = ['for-you', 'feed', 'topic', 'shorts'].includes(rawSection?.kind) ? rawSection.kind : 'feed';
            const topic = String(rawSection?.topic || '').replace(/\s+/g, ' ').trim().slice(0, 80);
            const requestedPosition = Number.parseInt(rawSection?.position, 10);
            const sectionPosition = Number.isInteger(requestedPosition) && requestedPosition >= 0 ? Math.min(requestedPosition, 10000) : sectionIndex;
            insertSection.run(captureId, sectionKey, title, kind, topic, sectionPosition);
            const entries = Array.isArray(rawSection?.placements) ? rawSection.placements.slice(0, 500) : [];
            entries.forEach((entry, entryIndex) => {
              if (placementCount >= 2000) return;
              const id = String(entry?.id || '');
              if (!/^[A-Za-z0-9_-]{11}$/.test(id) || !hasVideo.get(id)) return;
              const requestedItemPosition = Number.parseInt(entry?.position, 10);
              const itemPosition = Number.isInteger(requestedItemPosition) && requestedItemPosition >= 0 ? Math.min(requestedItemPosition, 100000) : entryIndex;
              const rawMixId = String(entry?.mixId || '');
              const mixId = /^RD[A-Za-z0-9_-]{1,158}$/.test(rawMixId) ? rawMixId : '';
              insertPlacement.run(captureId, sectionKey, id, itemPosition, mixId);
              placementCount += 1;
            });
          });
          database.prepare(`DELETE FROM homepage_placements WHERE capture_id NOT IN
            (SELECT capture_id FROM homepage_captures ORDER BY last_seen DESC LIMIT 24)`).run();
          database.prepare(`DELETE FROM homepage_sections WHERE capture_id NOT IN
            (SELECT capture_id FROM homepage_captures ORDER BY last_seen DESC LIMIT 24)`).run();
          database.prepare(`DELETE FROM homepage_captures WHERE capture_id NOT IN
            (SELECT capture_id FROM homepage_captures ORDER BY last_seen DESC LIMIT 24)`).run();
        }
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      scheduleBackgroundDurationLookup();
      const total = database.prepare('SELECT COUNT(*) AS count FROM videos').get().count;
      const withChannels = database.prepare("SELECT COUNT(*) AS count FROM videos WHERE trim(channel) <> ''").get().count;
      const currentCategoryKeys = [...new Set(incomingHomepageCategories
        .filter(item => /^[a-z0-9-]{1,70}$/.test(String(item?.key || '').toLowerCase()) && String(item?.title || '').trim())
        .map(item => String(item.key).toLowerCase()))];
      const homepageCategoriesToCapture = currentCategoryKeys.length
        ? database.prepare(`SELECT category_key AS key, title, sort_position AS position FROM homepage_categories
            WHERE (last_captured_at = '' OR last_captured_at < ?) AND category_key IN (${currentCategoryKeys.map(() => '?').join(',')})
            ORDER BY sort_position, title COLLATE NOCASE LIMIT 60`)
          .all(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), ...currentCategoryKeys)
        : [];
      console.log(`Extension sync: ${acceptedVideos} cards, ${acceptedSubscriptions} subscriptions, ${acceptedPlaylists} playlists, ${acceptedPlaylistItems} playlist entries; ${withChannels} video authors stored.`);
      sendJson(response, 200, { acceptedVideos, acceptedSubscriptions, acceptedPlaylists, acceptedPlaylistItems, total, homepageCategoriesToCapture, mode: reportedNetworkMode() });
    } catch (error) {
      const tooLarge = error instanceof RangeError;
      sendJson(response, tooLarge ? 413 : 400, { error: tooLarge ? 'Request too large' : 'Request body must be valid JSON.' });
    }
    return;
  }

  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('Not found');
});

const startupNow = new Date();
if (downloadProtectionMode === 'off') {
  // Keep previously paused items visible for explicit retry, but drop the
  // shared cooldown so it cannot block new attempts while protections are off.
  database.prepare('DELETE FROM app_settings WHERE setting_key = ?').run(youtubeCooldownKey);
}
for (const retry of database.prepare("SELECT video_id AS id, attempts, status FROM download_retry_queue WHERE status IN ('running', 'pending')").all()) {
  if (interruptedFinishIds.has(retry.id)) continue;
  if (retry.attempts >= maxDownloadAttempts) {
    const message = 'Paused after 10 failed attempts. Choose Retry to try again.';
    database.prepare("UPDATE download_retry_queue SET status = 'paused', last_error = ?, updated_at = ? WHERE video_id = ?")
      .run(message, startupNow.toISOString(), retry.id);
    database.prepare("UPDATE downloads SET status = 'paused', message = ?, stage = 'Paused after 10 failed attempts', updated_at = ? WHERE video_id = ?")
      .run(message, startupNow.toISOString(), retry.id);
  } else if (retry.status === 'running') {
    // Recover an interrupted process without restarting its retry backoff clock.
    database.prepare("UPDATE download_retry_queue SET status = 'pending', updated_at = ? WHERE video_id = ?")
      .run(startupNow.toISOString(), retry.id);
  }
}
for (const failed of database.prepare(`SELECT video_id AS id, message FROM downloads
  WHERE status = 'error' AND video_id NOT IN (SELECT video_id FROM download_retry_queue)
    AND NOT (COALESCE(origin, '') = 'media-folder' AND COALESCE(stage, '') = 'Waiting for media-folder scan')`).all()) {
  if (failed.message === 'Download was interrupted. Try again.') {
    const now = new Date();
    const updatedAt = now.toISOString();
    markRestartInterrupted.run(restartRecoveryMessage, updatedAt, failed.id);
    queueRestartInterrupted.run(failed.id, new Date(now.getTime() + downloadRetryDelay).toISOString(), restartRecoveryMessage, updatedAt);
  } else {
    recordDownloadFailure(failed.id, failed.message);
  }
}
if (networkMode === 'offline' || offlinePreparationRequested) pauseRetryQueueForOffline();
if (youtubeRateLimitIsActive()) {
  if (!explicitOfflinePreference) {
    if (networkMode !== 'offline') switchOfflineForConnectionLoss();
    setAutoOnlineAfterConnectivityLoss(true);
    if (offlinePreparationPaused) {
      offlinePreparation = { ...offlinePreparation, status: 'paused', message: 'Background preparation is paused because YouTube is rate limiting requests. It will resume when the Online pause ends.' };
      setOfflinePreparationTarget('paused');
      saveOfflinePreparationCheckpoint(offlinePreparation);
    }
  }
  connectivityNotice = youtubeRateLimitMessage();
}
const finalizedStartupCaptures = finalizeStalledCaptures();
if (finalizedStartupCaptures.channel || finalizedStartupCaptures.searches) {
  console.log(`Finalized stale captures: ${finalizedStartupCaptures.channel} channel sections, ${finalizedStartupCaptures.searches} searches.`);
}
const downloadRetryTimer = setInterval(() => { runDownloadRetries().catch(error => console.error('Download retry queue:', error)); }, 1_000);
downloadRetryTimer.unref();
const keptLocalMediaTimer = setInterval(() => { void processKeptLocalMediaQueue(); }, 15_000);
keptLocalMediaTimer.unref();
const finishRecoveryTimer = setInterval(() => { resumePendingFinishRecoveries(); }, 1_000);
finishRecoveryTimer.unref();
const mediaCleanupTimer = setInterval(() => { cleanupExpiredMedia().catch(error => console.error('Expired media cleanup:', error)); }, 60_000);
mediaCleanupTimer.unref();
const mediaFolderPeriodicScanTimer = setInterval(handleMediaFolderChange, mediaFolderScanMs);
mediaFolderPeriodicScanTimer.unref();
cleanupExpiredMedia().catch(error => console.error('Expired media cleanup:', error));
const connectivityMonitorTimer = setInterval(() => { monitorInternetConnectivity().catch(error => console.error('Internet connectivity check:', error)); }, 10_000);
connectivityMonitorTimer.unref();
const backgroundDurationLookupTimer = setInterval(() => scheduleBackgroundDurationLookup(), 30_000);
backgroundDurationLookupTimer.unref();
const staleCaptureTimer = setInterval(() => {
  try { finalizeStalledCaptures(); }
  catch (error) { console.error('Stale capture finalization:', error); }
}, 60_000);
staleCaptureTimer.unref();
const downloadedMetadataTimer = setInterval(() => runDownloadedMetadataQueue().catch(error => console.error('Downloaded metadata preparation:', error)), 5_000);
downloadedMetadataTimer.unref();
const youtubeSourceRecheckTimer = setInterval(() => runYouTubeSourceRechecks().catch(error => console.error('YouTube source recheck:', error)), 2_000);
youtubeSourceRecheckTimer.unref();
const torrentMetadataTimer = setInterval(() => runTorrentMetadataQueue().catch(error => console.error('TVmaze torrent enrichment:', error)), 10_000);
torrentMetadataTimer.unref();
const torrentThumbnailBackfillTimer = setInterval(() => backfillTorrentVideoThumbnails().catch(error => console.error('Torrent thumbnail enrichment:', error)), 15_000);
torrentThumbnailBackfillTimer.unref();
const filelistMetadataTimer = setInterval(() => runFilelistMetadataQueue().catch(error => console.error('FileList collection enrichment:', error)), 15_000);
filelistMetadataTimer.unref();
const commentBackfillTimer = setInterval(() => {
  try { runCommentBackfillQueue(); }
  catch (error) { console.error('Historical comment expansion:', error); }
}, 15_000);
commentBackfillTimer.unref();

let shutdownPromise = null;
let forceShutdownRequested = false;
let shutdownExitCode = 0;
let mustExitAfterShutdown = false;
const shutdownIntegrityIds = new Set();
const shutdownMediaFolderIds = new Set();
const shutdownGraceMs = Math.max(1_000, Number(process.env.YOURTUBE_SHUTDOWN_TIMEOUT_MS) || 30_000);

function shutdownWorkPending() {
  return Boolean(jobs.size || downloadStartingIds.size || mediaFolderImports.size || mediaFolderImportJobs.size ||
    integrityVerificationJobs.size || activeChildProcesses.size || commentJobs.size || remoteImageInFlight.size ||
    mediaFolderScanPromise || offlinePreparationTask || downloadedMetadataWorkerRunning || backgroundDurationLookupRunning || keptLocalMediaWorkerRunning ||
    commentBackfillWorkerRunning || playlistDownloadQueueRunning || torrentThumbnailBackfillRunning ||
    mediaStorageMigrationPromise || mediaStorageBulkReconcileActive || mediaStorageConflictResolutionActive
    || [...channelLookups.values()].some(lookup => lookup.status === 'loading'));
}

function stopBackgroundWork() {
  mediaStorageMigrationAbortController?.abort(Object.assign(new Error('Server shutdown interrupted the library move.'), {
    code: 'STORAGE_MOVE_INTERRUPTED'
  }));
  offlinePreparationRun += 1;
  if (offlinePreparation.status === 'running') {
    offlinePreparation = {
      ...offlinePreparation,
      status: 'paused',
      message: 'Preparation paused during server shutdown; it will resume after restart.'
    };
    saveOfflinePreparationCheckpoint(offlinePreparation);
  }
  for (const timer of [downloadRetryTimer, finishRecoveryTimer, mediaCleanupTimer, mediaFolderPeriodicScanTimer,
    connectivityMonitorTimer, backgroundDurationLookupTimer, staleCaptureTimer, downloadedMetadataTimer, youtubeSourceRecheckTimer, commentBackfillTimer, keptLocalMediaTimer,
    mediaStorageMonitor]) {
    clearInterval(timer);
  }
  for (const controller of keptLocalMediaAbortControllers.values()) {
    controller.abort(Object.assign(new Error('Server shutdown paused the local media copy.'), { code: 'KEEP_COPY_PAUSED' }));
  }
  clearInterval(livePlaybackCleanupTimer);
  for (const token of livePlaybackSessions.keys()) releaseLivePlaybackSession(token, 'server-shutdown');
  clearTimeout(mediaFolderScanTimer);
  clearTimeout(mediaFolderWatcherRetryTimer);
  mediaFolderWatcherRetryTimer = null;
  for (const watcher of mediaFolderWatchers.values()) {
    try { watcher?.close(); } catch {}
  }
  mediaFolderWatchers.clear();
  clearTimeout(torrentWorkerRestartTimer);
  torrentWorkerRestartTimer = null;
  torrentWorkerProcess = null;

  for (const id of integrityVerificationJobs.keys()) shutdownIntegrityIds.add(id);
  for (const id of mediaFolderImports) shutdownMediaFolderIds.add(id);
  for (const id of mediaFolderImportJobs.keys()) shutdownMediaFolderIds.add(id);
  for (const [, job] of mediaFolderImportJobs) pauseIntegrityJob(job);
  for (const job of jobs.values()) {
    job.shutdownWasUserPaused = Boolean(job.pauseRequested);
    job.shutdownWasOfflinePaused = Boolean(job.offlinePauseRequested);
    job.shutdownRequested = true;
    for (const child of [job.process, job.audioProcess]) {
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGINT'); } catch {}
      }
    }
  }
  for (const child of activeChildProcesses) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGINT'); } catch {}
    }
  }
}

function checkpointInterruptedWork() {
  const now = new Date();
  const nowIso = now.toISOString();
  const mediaFolderIds = new Set([...shutdownMediaFolderIds, ...mediaFolderImports, ...mediaFolderImportJobs.keys()]);
  for (const [id, job] of jobs) {
    if (job.acquisitionExclusionReason) continue;
    preserveJobForShutdown(id, job);
  }
  for (const id of new Set([...shutdownIntegrityIds, ...integrityVerificationJobs.keys()])) {
    if (mediaFolderIds.has(id)) continue;
    const row = database.prepare('SELECT origin, progress FROM downloads WHERE video_id = ?').get(id);
    if (!row || row.origin === 'media-folder') {
      mediaFolderIds.add(id);
      continue;
    }
    preserveDownloadForShutdown(id, Number(row.progress) || 0);
  }
  for (const id of mediaFolderIds) {
    database.prepare(`UPDATE downloads SET status = 'error',
      message = 'The local integrity check stopped during server shutdown. YourTube will scan the media folder and resume it after restart.',
      progress = 0, stage = 'Waiting for media-folder scan', updated_at = ?
      WHERE video_id = ? AND status IN ('importing', 'paused')`).run(nowIso, id);
    database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
  }

  for (const row of database.prepare("SELECT video_id AS id, progress FROM downloads WHERE status = 'downloading'").all()) {
    const job = jobs.get(row.id);
    if (job) preserveJobForShutdown(row.id, job);
    else preserveDownloadForShutdown(row.id, Number(row.progress) || 0);
  }
  database.prepare(`UPDATE download_retry_queue SET status = 'pending', next_retry_at = ?,
    last_error = CASE WHEN trim(last_error) = '' THEN 'Retry will resume after server startup.' ELSE last_error END, updated_at = ?
    WHERE status = 'running'`).run(nowIso, nowIso);
  database.prepare(`UPDATE download_metadata SET status = 'pending', phase = 'queued',
    message = 'Metadata preparation paused during server shutdown; it will resume after restart.',
    next_attempt_at = '', updated_at = ? WHERE status = 'running'`).run(nowIso);
  database.prepare(`UPDATE video_duration_lookups SET status = 'pending',
    message = 'Duration lookup paused during server shutdown; it will resume after restart.', updated_at = ?
    WHERE status = 'running'`).run(nowIso);
  const commentsRetryAt = new Date(now.getTime() + commentBackfillPaceMs).toISOString();
  database.prepare(`UPDATE comment_backfill_queue SET status = 'retry', next_attempt_at = ?,
    message = 'Comment expansion paused during server shutdown; it will resume after restart.', updated_at = ?
    WHERE status = 'running'`).run(commentsRetryAt, nowIso);
  database.prepare(`UPDATE video_comments SET status = 'error',
    message = 'Comment lookup stopped during server shutdown. Reload to try again.', updated_at = ? WHERE status = 'loading'`).run(nowIso);
}

async function waitForShutdownWork(deadline) {
  while (!forceShutdownRequested && shutdownWorkPending() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function gracefulShutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  serverShuttingDown = true;
  shutdownExitCode = signal === 'SIGINT' ? 130 : 143;
  console.log(`\nYourTube received ${signal}; stopping new work and preserving active jobs…`);
  stopBackgroundWork();

  let serverClosedNormally = false;
  let serverClosed = Promise.resolve();
  try {
    serverClosed = new Promise(resolve => server.close(() => {
      serverClosedNormally = true;
      resolve();
    }));
    server.closeIdleConnections?.();
  } catch (error) {
    if (error?.code === 'ERR_SERVER_NOT_RUNNING') serverClosedNormally = true;
    else console.warn('Could not close the HTTP listener cleanly:', error.message || error);
  }

  shutdownPromise = (async () => {
    const deadline = Date.now() + shutdownGraceMs;
    await Promise.all([
      waitForShutdownWork(deadline),
      new Promise(resolve => {
        const timer = setTimeout(resolve, Math.max(1, deadline - Date.now()));
        serverClosed.then(() => { clearTimeout(timer); resolve(); });
      })
    ]);

    if (!serverClosedNormally) {
      mustExitAfterShutdown = true;
      server.closeAllConnections?.();
    }
    if (shutdownWorkPending() || forceShutdownRequested || mustExitAfterShutdown) {
      console.warn('Shutdown grace period ended; terminating remaining subprocesses after saving restart state.');
      for (const child of activeChildProcesses) {
        try { child.kill('SIGKILL'); } catch {}
      }
      server.closeAllConnections?.();
      await waitForShutdownWork(Date.now() + 2_000);
      if (shutdownWorkPending()) mustExitAfterShutdown = true;
    }

    try {
      checkpointInterruptedWork();
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (error) {
      console.error('Could not finish the shutdown checkpoint:', error.message || error);
    }
    try { database.close(); }
    catch (error) { console.error('Could not close the YourTube database cleanly:', error.message || error); }
    console.log('YourTube shutdown complete. Active downloads and checks will recover on the next start.');
    process.exitCode = shutdownExitCode;
    if (shutdownWorkPending() || forceShutdownRequested || mustExitAfterShutdown) process.exit(shutdownExitCode);
  })();
  return shutdownPromise;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!shutdownPromise) {
      void gracefulShutdown(signal);
      return;
    }
    forceShutdownRequested = true;
    console.warn(`Received another ${signal}; forcing shutdown after the recovery checkpoint.`);
    for (const child of activeChildProcesses) {
      try { child.kill('SIGKILL'); } catch {}
    }
    server.closeAllConnections?.();
  });
}

process.once('exit', () => {
  for (const child of activeChildProcesses) {
    try { child.kill('SIGKILL'); } catch {}
  }
});

function startTorrentFolderWorker() {
  if (serverShuttingDown || torrentWorkerProcess) return;
  const child = spawnTracked(process.execPath, [path.join(root, 'scripts', 'watch-torrents.js')], {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      YOURTUBE_MEDIA_DIR: mediaDirectory,
      YOURTUBE_TORRENT_STAGING_DIR: torrentStagingDirectory,
      YOURTUBE_MEDIA_SEARCH_DIRS: mediaStorageRoots.map(root => root.directory).join(path.delimiter),
      YOURTUBE_EXTERNAL_MEDIA_UNAVAILABLE: externalMediaTargetUnavailable ? '1' : '0',
      YOURTUBE_EXTERNAL_MEDIA_VOLUME_ROOT: externalStorageTarget?.volumeRoot || configuredVolumeRoot(configuredExternalMediaDirectory)
    }
  });
  torrentWorkerProcess = child;
  const restart = (code, signal) => {
    if (torrentWorkerProcess !== child) return;
    torrentWorkerProcess = null;
    if (torrentWorkerStorageRestart) {
      torrentWorkerStorageRestart = false;
      if (!serverShuttingDown) {
        torrentWorkerRestartTimer = setTimeout(() => {
          torrentWorkerRestartTimer = null;
          startTorrentFolderWorker();
        }, 500);
        torrentWorkerRestartTimer.unref?.();
      }
      return;
    }
    if (serverShuttingDown || torrentWorkerRestartTimer) return;
    console.warn(`[torrent-folder] Acquisition worker stopped${signal ? ` (${signal})` : ` with exit code ${code}`}; restarting in 5 seconds.`);
    torrentWorkerRestartTimer = setTimeout(() => {
      torrentWorkerRestartTimer = null;
      startTorrentFolderWorker();
    }, 5_000);
    torrentWorkerRestartTimer.unref?.();
  };
  child.once('error', error => {
    console.error('[torrent-folder] Could not start acquisition worker:', error.message || error);
    restart(null, 'spawn error');
  });
  child.once('close', restart);
}

server.listen(port, host, () => {
  console.log(`YourTube local feed: http://${host}:${port}`);
  console.log(`Download protections: ${downloadProtectionMode}`);
  console.log(`Media folder: ${mediaDirectory}${configuredExternalMediaDirectory ? ` (USB target: ${configuredExternalMediaDirectory})` : ''}`);
  if (configuredExternalMediaDirectory && externalMediaTargetUnavailable) {
    console.log('[media-storage] USB target is not mounted; YourTube is using the local library and will move assets when the volume appears.');
  }
  if (fallbackMediaDirectories.length) console.log(`Additional media folders: ${fallbackMediaDirectories.join(', ')}`);
  handleMediaFolderChange();
  startTorrentFolderWorker();
  mediaStorageMonitor = setInterval(() => {
    reconcileRemovableMediaStorage().catch(error => console.error('[media-storage] Volume check failed:', error.message || error));
  }, 5_000);
  mediaStorageMonitor.unref?.();
  setTimeout(() => {
    reconcileRemovableMediaStorage().catch(error => console.error('[media-storage] Initial volume check failed:', error.message || error));
  }, 1_000).unref?.();
  monitorInternetConnectivity().catch(error => console.error('Internet connectivity check:', error));
  setTimeout(() => { void processKeptLocalMediaQueue(); }, 500).unref();
  resumePendingFinishRecoveries();
  setTimeout(() => scheduleBackgroundDurationLookup(), 1500).unref();
  setTimeout(() => runDownloadedMetadataQueue().catch(error => console.error('Downloaded metadata preparation:', error)), 5000).unref();
  setTimeout(() => runYouTubeSourceRechecks().catch(error => console.error('YouTube source recheck:', error)), 1500).unref();
  setTimeout(() => runTorrentMetadataQueue().catch(error => console.error('TVmaze torrent enrichment:', error)), 7000).unref();
  setTimeout(() => backfillTorrentVideoThumbnails().catch(error => console.error('Torrent thumbnail enrichment:', error)), 9000).unref();
  if (offlinePreparationRequested && networkMode !== 'offline') {
    setTimeout(() => {
      if (offlinePreparationRequested) prepareOfflineCache().catch(error => console.error('Offline cache preparation:', error));
    }, 0);
  } else if (offlinePreparationBackground && networkMode === 'online') {
    setTimeout(() => {
      if (offlinePreparationBackground && networkMode === 'online') prepareOfflineCache({ backgroundOnly: true }).catch(error => console.error('Background preparation:', error));
    }, 0);
  }
});
