#!/usr/bin/env node

import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { link, mkdir, readFile, readdir, rename, stat, unlink } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTorrentMediaSchema } from '../lib/torrent-schema.js';
import { torrentFileList } from '../lib/torrent-manifest.js';
import { assertMediaFingerprint, ensureMediaIntegrityHistorySchema, getMediaFingerprint, migrateMediaIntegrityHistory, rememberMediaFingerprint, torrentFileFingerprint } from '../lib/media-integrity-history.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const usage = 'Usage: npm run torrent:import -- <file.torrent> <completed-video.mp4|completed-video.webm|completed-video.mkv> [--subtitle <subtitle-file>]...\nFor automated multi-file acquisition, YourTube selects and verifies each manifest path through its configured torrent client.\nMatching .srt, .ass, .ssa, and .vtt files beside the video are found automatically.';
const cliArguments = process.argv.slice(2);
const positionalArguments = [];
const explicitSubtitleArguments = [];
const namedArguments = new Map();
let argumentError = '';
for (let index = 0; index < cliArguments.length; index += 1) {
  const argument = cliArguments[index];
  if (argument === '--subtitle') {
    const subtitlePath = cliArguments[index + 1];
    if (!subtitlePath || subtitlePath.startsWith('--')) {
      argumentError = 'Each --subtitle option needs a file path.';
      break;
    }
    explicitSubtitleArguments.push(subtitlePath);
    index += 1;
  } else if (['--torrent-path', '--collection-title', '--collection-position', '--collection-count'].includes(argument)) {
    const value = cliArguments[index + 1];
    if (!value || value.startsWith('--') || namedArguments.has(argument)) {
      argumentError = `${argument} needs one value and may only be used once.`;
      break;
    }
    namedArguments.set(argument, value);
    index += 1;
  } else if (['--verified-by-webtorrent', '--verified-by-qbittorrent'].includes(argument)) {
    if (namedArguments.has('--verified-by-torrent-client')) { argumentError = 'Only one --verified-by-* verification option may be used.'; break; }
    namedArguments.set('--verified-by-torrent-client', argument === '--verified-by-qbittorrent' ? 'qBittorrent' : 'WebTorrent');
  } else if (argument.startsWith('--')) {
    argumentError = `Unknown option: ${argument}`;
    break;
  } else if (positionalArguments.length < 2) {
    positionalArguments.push(argument);
  } else {
    argumentError = `Unexpected argument: ${argument}`;
    break;
  }
}
const [torrentArgument, payloadArgument] = positionalArguments;
const resolveInputPath = value => value ? path.resolve(value.replace(/^~(?=\/)/, process.env.HOME || '')) : '';
const torrentPath = resolveInputPath(torrentArgument);
const payloadPath = resolveInputPath(payloadArgument);
const explicitSubtitlePaths = explicitSubtitleArguments.map(resolveInputPath);
const selectedTorrentPath = namedArguments.get('--torrent-path') || '';
const verifiedByTorrentClient = namedArguments.get('--verified-by-torrent-client') || '';
const collectionTitle = String(namedArguments.get('--collection-title') || '').trim().slice(0, 500);
const collectionPosition = Number(namedArguments.get('--collection-position'));
const collectionCount = Number(namedArguments.get('--collection-count'));
const maximumTorrentBytes = 4 * 1024 * 1024;
const maximumPieceLength = 64 * 1024 * 1024;
const maximumSubtitleBytes = 64 * 1024 * 1024;
const textSubtitleCodecs = new Set(['ass', 'mov_text', 'ssa', 'subrip', 'text', 'webvtt']);
const externalSubtitleExtensions = new Set(['.ass', '.srt', '.ssa', '.vtt']);
let importInterrupted = false;
let activeImportChild = null;
let progressLineOpen = false;
const importAbortController = new AbortController();
let forcedChildStopTimer = null;

function requestImportStop(signal) {
  importInterrupted = true;
  importAbortController.abort();
  if (!activeImportChild) return;
  activeImportChild.kill(signal === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
  clearTimeout(forcedChildStopTimer);
  forcedChildStopTimer = setTimeout(() => activeImportChild?.kill('SIGKILL'), 5_000);
  forcedChildStopTimer.unref();
}

process.on('SIGINT', () => requestImportStop('SIGINT'));
process.on('SIGTERM', () => requestImportStop('SIGTERM'));

function fail(message) {
  throw new Error(message);
}

function parseBencode(buffer) {
  let offset = 0;
  let nodes = 0;
  let infoNode = null;

  function parse(depth = 0) {
    if (depth > 50 || ++nodes > 250_000 || offset >= buffer.length) fail('The torrent manifest is malformed or too deeply nested.');
    const start = offset;
    const marker = buffer[offset];

    if (marker >= 48 && marker <= 57) {
      const colon = buffer.indexOf(58, offset);
      if (colon < 0) fail('The torrent manifest contains a malformed byte string.');
      const lengthText = buffer.toString('ascii', offset, colon);
      if (!/^(0|[1-9]\d*)$/.test(lengthText)) fail('The torrent manifest contains an invalid byte-string length.');
      const length = Number(lengthText);
      if (!Number.isSafeInteger(length) || length > buffer.length - colon - 1) fail('The torrent manifest contains an out-of-range byte string.');
      offset = colon + 1;
      const value = buffer.subarray(offset, offset + length);
      offset += length;
      return { value, start, end: offset };
    }

    if (marker === 105) {
      const end = buffer.indexOf(101, offset + 1);
      if (end < 0) fail('The torrent manifest contains an unterminated integer.');
      const raw = buffer.toString('ascii', offset + 1, end);
      if (!/^(0|-?[1-9]\d*)$/.test(raw)) fail('The torrent manifest contains an invalid integer.');
      const value = Number(raw);
      if (!Number.isSafeInteger(value)) fail('The torrent manifest contains an integer outside the supported range.');
      offset = end + 1;
      return { value, start, end: offset };
    }

    if (marker === 108) {
      offset += 1;
      const value = [];
      while (buffer[offset] !== 101) {
        if (offset >= buffer.length) fail('The torrent manifest contains an unterminated list.');
        value.push(parse(depth + 1).value);
      }
      offset += 1;
      return { value, start, end: offset };
    }

    if (marker === 100) {
      offset += 1;
      const value = new Map();
      while (buffer[offset] !== 101) {
        if (offset >= buffer.length) fail('The torrent manifest contains an unterminated dictionary.');
        const keyNode = parse(depth + 1);
        if (!Buffer.isBuffer(keyNode.value)) fail('The torrent manifest contains a non-string dictionary key.');
        const key = keyNode.value.toString('utf8');
        if (value.has(key)) fail('The torrent manifest contains a duplicate dictionary key.');
        const valueNode = parse(depth + 1);
        value.set(key, valueNode.value);
        if (depth === 0 && key === 'info') infoNode = valueNode;
      }
      offset += 1;
      return { value, start, end: offset };
    }

    fail('The torrent manifest contains an unknown bencode marker.');
  }

  const rootNode = parse();
  if (offset !== buffer.length || !(rootNode.value instanceof Map) || !infoNode) fail('The torrent manifest is incomplete or has trailing data.');
  return { root: rootNode.value, info: infoNode.value, infoStart: infoNode.start, infoEnd: infoNode.end };
}

function textField(dictionary, ...keys) {
  for (const key of keys) {
    const value = dictionary.get(key);
    if (Buffer.isBuffer(value)) {
      const text = value.toString('utf8').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (text) return text;
    }
  }
  return '';
}

function formatDuration(seconds) {
  const value = Math.max(1, Math.floor(seconds));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor(value % 3600 / 60);
  const remainder = value % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}` : `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function displayCodec(codec) {
  return ({
    h264: 'AVC (H.264)',
    eac3: 'E-AC-3 (Dolby Digital Plus)',
    ac3: 'AC-3 (Dolby Digital)',
    aac: 'AAC'
  })[String(codec || '').toLowerCase()] || String(codec || 'unknown').toUpperCase();
}

function checkImportInterrupted() {
  if (!importInterrupted) return;
  const error = new Error('Import interrupted. Temporary output will be removed.');
  error.code = 'IMPORT_CANCELLED';
  throw error;
}

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = value / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && scaled >= 1024; index += 1) {
    scaled /= 1024;
    unit = units[index];
  }
  return `${scaled.toFixed(scaled >= 10 ? 0 : 1)} ${unit}`;
}

function showProgress(label, percent, detail = '') {
  const bounded = Math.max(0, Math.min(100, Number(percent) || 0));
  const filled = Math.round(bounded / 100 * 24);
  const bar = `${'█'.repeat(filled)}${'░'.repeat(24 - filled)}`;
  process.stdout.write(`\r${label} [${bar}] ${Math.floor(bounded)}%${detail ? ` · ${detail}` : ''}   `);
  progressLineOpen = true;
}

function finishProgressLine() {
  if (!progressLineOpen) return;
  process.stdout.write('\n');
  progressLineOpen = false;
}

async function sha256File(filePath, onProgress = null) {
  const hash = createHash('sha256');
  let readBytes = 0;
  for await (const chunk of createReadStream(filePath, { signal: importAbortController.signal })) {
    checkImportInterrupted();
    hash.update(chunk);
    readBytes += chunk.length;
    onProgress?.(readBytes);
  }
  return hash.digest('hex');
}

function sameFileVersion(left, right) {
  return Boolean(left && right && left.isFile() && right.isFile()
    && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeMs === right.mtimeMs);
}

async function sha256StableFile(filePath, onProgress = null) {
  const before = await stat(filePath);
  const checksum = await sha256File(filePath, bytes => onProgress?.(bytes, before.size));
  const after = await stat(filePath);
  if (!sameFileVersion(before, after)) fail('A file changed while it was being checked. Retry after it has settled.');
  return { checksum, stat: after };
}

async function verifyTorrentPayload(filePath, { size, pieceLength, pieces }, onProgress = null) {
  const before = await stat(filePath);
  if (!before.isFile() || before.size !== size) fail(`Payload size does not match the torrent manifest (expected ${size} bytes, found ${before.size}).`);
  let pieceHash = createHash('sha1');
  let pieceBytes = 0;
  let pieceIndex = 0;
  let readBytes = 0;

  for await (const chunk of createReadStream(filePath, { signal: importAbortController.signal })) {
    checkImportInterrupted();
    readBytes += chunk.length;
    onProgress?.(readBytes, size, pieceIndex, pieces.length / 20);
    let position = 0;
    while (position < chunk.length) {
      const take = Math.min(pieceLength - pieceBytes, chunk.length - position);
      pieceHash.update(chunk.subarray(position, position + take));
      pieceBytes += take;
      position += take;
      if (pieceBytes === pieceLength || readBytes === size && position === chunk.length) {
        const expected = pieces.subarray(pieceIndex * 20, pieceIndex * 20 + 20);
        const actual = pieceHash.digest();
        if (actual.length !== expected.length || !actual.equals(expected)) fail(`Torrent piece ${pieceIndex + 1} failed its SHA-1 check; the payload may be incomplete or altered.`);
        pieceIndex += 1;
        pieceBytes = 0;
        pieceHash = createHash('sha1');
      }
    }
  }

  const after = await stat(filePath);
  if (readBytes !== size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino || before.dev !== after.dev) {
    fail('The payload changed while it was being verified. Retry after the file has settled.');
  }
  if (pieceIndex !== pieces.length / 20 || pieceBytes !== 0) fail('The payload ended before every torrent piece could be verified.');
  return { checksum: '', stat: after };
}

function fileIdentity(file) {
  return JSON.stringify([
    Number(file?.dev) || 0,
    Number(file?.ino) || 0,
    Number(file?.size) || 0,
    Number(file?.mtimeMs || 0).toFixed(3),
    Number(file?.ctimeMs || 0).toFixed(3)
  ]);
}

function probeVideo(filePath) {
  const executable = process.env.FFPROBE_PATH || 'ffprobe';
  const result = spawnSync(executable, [
    '-v', 'error', '-show_entries', 'format=duration,bit_rate:stream=index,codec_type,codec_name,profile,level,pix_fmt,width,height,avg_frame_rate,r_frame_rate,bit_rate,channels,channel_layout:stream_tags=language,title',
    '-of', 'json', filePath
  ], { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
  if (result.error?.code === 'ENOENT') fail('ffprobe was not found. Install ffmpeg (which includes ffprobe) and retry.');
  if (result.status !== 0) fail('ffprobe could not read the completed media file.');
  let details;
  try { details = JSON.parse(result.stdout); } catch { fail('ffprobe returned invalid media details.'); }
  const video = details.streams?.find(stream => stream.codec_type === 'video');
  if (!video) fail('The payload has no video stream.');
  const duration = Number(details.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) fail('The media file has no finite playable duration.');
  const numberOrNull = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
  const frameRate = value => {
    const [numerator, denominator] = String(value || '').split('/').map(Number);
    return Number.isFinite(numerator) && Number.isFinite(denominator) && numerator > 0 && denominator > 0
      ? Number((numerator / denominator).toFixed(3))
      : null;
  };
  const streamMetadata = stream => ({
    index: Number.isInteger(Number(stream.index)) ? Number(stream.index) : null,
    codec: String(stream.codec_name || '').toLowerCase(),
    profile: String(stream.profile || ''),
    level: numberOrNull(stream.level),
    bitrate: numberOrNull(stream.bit_rate),
    language: String(stream.tags?.language || ''),
    title: String(stream.tags?.title || ''),
    ...(stream.codec_type === 'video' ? {
      pixelFormat: String(stream.pix_fmt || ''),
      width: numberOrNull(stream.width),
      height: numberOrNull(stream.height),
      frameRate: frameRate(stream.avg_frame_rate) || frameRate(stream.r_frame_rate)
    } : {}),
    ...(stream.codec_type === 'audio' ? {
      channels: numberOrNull(stream.channels),
      channelLayout: String(stream.channel_layout || '')
    } : {})
  });
  const streams = details.streams || [];
  return {
    duration,
    durationLabel: formatDuration(duration),
    bitrate: numberOrNull(details.format?.bit_rate),
    video: streamMetadata(video),
    audioTracks: streams.filter(stream => stream.codec_type === 'audio').map(streamMetadata),
    subtitleTracks: streams.filter(stream => stream.codec_type === 'subtitle').map(streamMetadata)
  };
}

function probeSubtitleFile(filePath) {
  const executable = process.env.FFPROBE_PATH || 'ffprobe';
  const result = spawnSync(executable, [
    '-v', 'error', '-show_entries', 'stream=index,codec_type,codec_name:stream_tags=language,title',
    '-of', 'json', filePath
  ], { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
  if (result.error?.code === 'ENOENT') fail('ffprobe was not found. Install ffmpeg (which includes ffprobe) and retry.');
  if (result.status !== 0) fail(`ffprobe could not read subtitle file ${path.basename(filePath)}.`);
  let details;
  try { details = JSON.parse(result.stdout); } catch { fail(`ffprobe returned invalid subtitle details for ${path.basename(filePath)}.`); }
  return (details.streams || []).filter(stream => stream.codec_type === 'subtitle').map(stream => ({
    index: Number.isInteger(Number(stream.index)) ? Number(stream.index) : null,
    codec: String(stream.codec_name || '').toLowerCase(),
    language: String(stream.tags?.language || ''),
    title: String(stream.tags?.title || '')
  }));
}

function languageFromSubtitleName(filePath, stems) {
  const base = path.basename(filePath, path.extname(filePath));
  const stem = stems.find(candidate => base.toLowerCase().startsWith(`${candidate.toLowerCase()}.`));
  if (!stem) return { language: '', title: '' };
  const suffix = base.slice(stem.length + 1);
  const tokens = suffix.split(/[._-]+/).filter(Boolean);
  const aliases = new Map([
    ['en', 'en'], ['eng', 'en'], ['english', 'en'],
    ['de', 'de'], ['deu', 'de'], ['ger', 'de'], ['german', 'de'],
    ['fr', 'fr'], ['fra', 'fr'], ['fre', 'fr'], ['french', 'fr'],
    ['es', 'es'], ['spa', 'es'], ['spanish', 'es'],
    ['it', 'it'], ['ita', 'it'], ['italian', 'it'],
    ['pt', 'pt'], ['por', 'pt'], ['portuguese', 'pt'],
    ['nl', 'nl'], ['nld', 'nl'], ['dut', 'nl'], ['dutch', 'nl'],
    ['ro', 'ro'], ['ron', 'ro'], ['rum', 'ro'], ['romanian', 'ro'],
    ['pl', 'pl'], ['pol', 'pl'], ['ru', 'ru'], ['rus', 'ru'],
    ['ja', 'ja'], ['jpn', 'ja'], ['ko', 'ko'], ['kor', 'ko'],
    ['zh', 'zh'], ['zho', 'zh'], ['chi', 'zh'], ['ar', 'ar'], ['ara', 'ar']
  ]);
  const languageToken = tokens.find(token => aliases.has(token.toLowerCase()));
  const language = languageToken ? aliases.get(languageToken.toLowerCase()) : '';
  const titleTokens = tokens.map(token => ({
    sdh: 'SDH', cc: 'CC', forced: 'Forced', commentary: 'Commentary', signs: 'Signs'
  }[token.toLowerCase()] || (aliases.has(token.toLowerCase())
    ? ({ en: 'English', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', pt: 'Portuguese', nl: 'Dutch', ro: 'Romanian', pl: 'Polish', ru: 'Russian', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', ar: 'Arabic' }[aliases.get(token.toLowerCase())] || token)
    : token)));
  return { language, title: titleTokens.join(' ') };
}

async function discoverExternalSubtitleSources({ payloadPath: mediaPath, torrentName, explicitPaths }) {
  const stems = [...new Set([
    path.basename(mediaPath, path.extname(mediaPath)),
    path.basename(torrentName, path.extname(torrentName))
  ].filter(Boolean))];
  const candidates = new Map();
  for (const stem of stems) {
    const directory = path.dirname(mediaPath);
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !externalSubtitleExtensions.has(path.extname(entry.name).toLowerCase())) continue;
      const base = path.basename(entry.name, path.extname(entry.name));
      if (base.toLowerCase() !== stem.toLowerCase() && !base.toLowerCase().startsWith(`${stem.toLowerCase()}.`)) continue;
      const resolved = path.resolve(directory, entry.name);
      candidates.set(resolved, { path: resolved, explicit: false });
    }
  }
  for (const filePath of explicitPaths) candidates.set(path.resolve(filePath), { path: path.resolve(filePath), explicit: true });

  const sources = [];
  for (const candidate of candidates.values()) {
    const extension = path.extname(candidate.path).toLowerCase();
    if (!externalSubtitleExtensions.has(extension)) {
      if (candidate.explicit) fail(`Unsupported external subtitle format: ${path.basename(candidate.path)}. Use SRT, ASS, SSA, or VTT.`);
      continue;
    }
    const sourceStat = await stat(candidate.path).catch(error => {
      if (candidate.explicit) fail(`Could not read subtitle file ${candidate.path}: ${error.message}`);
      return null;
    });
    if (!sourceStat?.isFile() || sourceStat.size <= 0 || sourceStat.size > maximumSubtitleBytes) {
      if (candidate.explicit) fail(`Subtitle file ${candidate.path} must be a non-empty file no larger than 64 MiB.`);
      console.warn(`Skipping matching subtitle ${path.basename(candidate.path)}: it is empty or larger than 64 MiB.`);
      continue;
    }
    let tracks;
    try { tracks = probeSubtitleFile(candidate.path); }
    catch (error) {
      if (candidate.explicit) throw error;
      console.warn(`Skipping matching subtitle ${path.basename(candidate.path)}: ${error.message}`);
      continue;
    }
    const supportedTracks = tracks.filter(track => textSubtitleCodecs.has(track.codec) && Number.isInteger(track.index));
    if (!supportedTracks.length) {
      if (candidate.explicit) fail(`No supported text subtitle track was found in ${path.basename(candidate.path)}.`);
      console.warn(`Skipping matching subtitle ${path.basename(candidate.path)}: no supported text track was found.`);
      continue;
    }
    const fallback = languageFromSubtitleName(candidate.path, stems);
    for (const track of supportedTracks) {
      sources.push({
        inputPath: candidate.path,
        sourceStat,
        sourceType: 'sidecar',
        sourceFileName: path.basename(candidate.path),
        track: {
          ...track,
          language: track.language && !['und', 'unknown'].includes(track.language.toLowerCase())
            ? track.language : fallback.language,
          title: track.title || fallback.title || 'Subtitles'
        }
      });
    }
  }
  return sources;
}

function mp4NeedsBrowserNormalization(sourceMedia) {
  const video = sourceMedia?.video;
  const audio = sourceMedia?.audioTracks?.[0] || null;
  const browserVideo = video?.codec === 'h264' && ['yuv420p', 'yuvj420p'].includes(video.pixelFormat);
  const browserAudio = !audio || audio.codec === 'aac' && Number(audio.channels) <= 6;
  return !browserVideo || !browserAudio;
}

async function normalizeMediaForBrowser(inputPath, temporaryOutputPath, sourceMedia, onProgress = null) {
  const executable = process.env.FFMPEG_PATH || 'ffmpeg';
  const canCopyVideo = sourceMedia.video.codec === 'h264' && ['yuv420p', 'yuvj420p'].includes(sourceMedia.video.pixelFormat);
  const sourceAudio = sourceMedia.audioTracks[0] || null;
  const audioChannels = Math.max(1, Math.min(6, Number(sourceAudio?.channels) || 2));
  const canCopyAudio = sourceAudio?.codec === 'aac' && Number(sourceAudio.channels) <= 6;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a:0?', '-dn',
    '-map_metadata', '-1', '-map_chapters', '-1',
    ...(canCopyVideo
      ? ['-c:v', 'copy']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p']),
    ...(!sourceAudio ? [] : canCopyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', audioChannels > 2 ? '512k' : '192k', '-ac', String(audioChannels)]),
    '-metadata', 'creation_time=1970-01-01T00:00:00Z',
    '-movflags', '+faststart'
  ];
  if (sourceAudio?.language) args.push('-metadata:s:a:0', `language=${sourceAudio.language}`);
  if (sourceAudio?.title) args.push('-metadata:s:a:0', `title=${sourceAudio.title}`);
  args.push('-f', 'mp4', temporaryOutputPath);
  let stderr = '';
  await new Promise((resolve, reject) => {
    const child = spawn(executable, [
      '-hide_banner', '-nostdin', '-v', 'error', '-stats_period', '0.5', '-progress', 'pipe:1',
      // Torrents can be piece-perfect while containing malformed source packets.
      // Discard damaged packets and let FFmpeg recover around bad E-AC-3 frames
      // instead of aborting an otherwise playable episode at its first decode error.
      '-fflags', '+discardcorrupt', '-err_detect', 'ignore_err', '-max_error_rate', '1.0',
      ...args.slice(4)
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    activeImportChild = child;
    let stdoutBuffer = '';
    let settled = false;
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('Media conversion exceeded six hours and was stopped.'));
    }, 6 * 60 * 60 * 1000);
    timeout.unref();
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(forcedChildStopTimer);
      forcedChildStopTimer = null;
      if (activeImportChild === child) activeImportChild = null;
      if (error) reject(error);
      else resolve();
    };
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
      if (elapsedSeconds !== null && sourceMedia.duration > 0) {
        onProgress?.(Math.max(0, Math.min(100, elapsedSeconds / sourceMedia.duration * 100)));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-6000); });
    child.once('error', error => finish(Object.assign(new Error(error.code === 'ENOENT'
      ? 'ffmpeg was not found. Install ffmpeg and retry the torrent import.'
      : 'Could not start media normalization.'), { cause: error })));
    child.once('close', code => {
      if (importInterrupted) { finish(Object.assign(new Error('Import cancelled by Ctrl+C.'), { code: 'IMPORT_CANCELLED' })); return; }
      if (code === 0) { finish(null); return; }
      const detail = stderr.trim().split('\n').slice(-4).join(' ').slice(-600);
      finish(new Error(`ffmpeg could not prepare this media for browser playback${detail ? `: ${detail}` : '.'}`));
    });
  });
  const converted = probeVideo(temporaryOutputPath);
  if (Math.abs(converted.duration - sourceMedia.duration) > 2) fail('The prepared MP4 duration differs too much from its source.');
  return {
    ...converted,
    videoCopied: canCopyVideo,
    audioCopied: canCopyAudio,
    outputAudioChannels: sourceAudio ? (canCopyAudio ? sourceAudio.channels : audioChannels) : null,
    recoverableDecodeErrors: /invalid data found|error decoding|corrupt(?:ed)? packet/i.test(stderr),
    subtitleTracks: [],
    skippedSubtitleTracks: 0
  };
}

async function extractWebVttTrack(inputPath, outputPath, streamIndex, duration, onProgress = null) {
  const executable = process.env.FFMPEG_PATH || 'ffmpeg';
  await new Promise((resolve, reject) => {
    const child = spawn(executable, [
      '-hide_banner', '-nostdin', '-v', 'error', '-stats_period', '0.5', '-progress', 'pipe:1', '-xerror',
      '-i', inputPath, '-map', `0:${streamIndex}`, '-vn', '-an', '-c:s', 'webvtt', '-f', 'webvtt', outputPath
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    activeImportChild = child;
    let stderr = '';
    let stdoutBuffer = '';
    let settled = false;
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('Subtitle extraction exceeded six hours and was stopped.'));
    }, 6 * 60 * 60 * 1000);
    timeout.unref();
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(forcedChildStopTimer);
      forcedChildStopTimer = null;
      if (activeImportChild === child) activeImportChild = null;
      if (error) reject(error);
      else resolve();
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      const lines = (stdoutBuffer + chunk).split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      for (const line of lines) {
        const [key, rawValue] = line.split('=', 2);
        const value = String(rawValue || '').trim();
        if ((key === 'out_time_us' || key === 'out_time_ms') && duration > 0) {
          const microseconds = Number(value);
          if (Number.isFinite(microseconds)) onProgress?.(Math.max(0, Math.min(100, microseconds / 1_000_000 / duration * 100)));
        } else if (key === 'progress' && value === 'end') onProgress?.(100);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-6000); });
    child.once('error', error => finish(new Error(error.code === 'ENOENT'
      ? 'ffmpeg was not found. Install ffmpeg to extract subtitle tracks.'
      : 'Could not start subtitle extraction.')));
    child.once('close', code => {
      if (importInterrupted) { finish(Object.assign(new Error('Import interrupted.'), { code: 'IMPORT_CANCELLED' })); return; }
      if (code === 0) { finish(null); return; }
      const detail = stderr.trim().split('\n').slice(-4).join(' ').slice(-600);
      finish(new Error(`ffmpeg could not extract subtitle track ${streamIndex}${detail ? `: ${detail}` : '.'}`));
    });
  });
}

async function extractTorrentSubtitles({ subtitleDirectory, videoId, sources, duration, temporaryPaths, onProgress }) {
  const supportedSources = sources.filter(source => textSubtitleCodecs.has(source.track.codec) && Number.isInteger(source.track.index));
  const extractedTracks = [];
  let skippedTrackCount = sources.length - supportedSources.length;
  for (const [index, source] of supportedSources.entries()) {
    checkImportInterrupted();
    const { track } = source;
    const sourceNumber = index + 1;
    const temporaryPath = path.join(subtitleDirectory, `.torrent-subtitle-${process.pid}-${randomUUID()}.vtt.part`);
    temporaryPaths.push(temporaryPath);
    onProgress?.(sourceNumber, supportedSources.length, 0, track);
    try {
      await extractWebVttTrack(source.inputPath, temporaryPath, track.index, duration, percent => {
        onProgress?.(sourceNumber, supportedSources.length, percent, track);
      });
    } catch (error) {
      await unlink(temporaryPath).catch(() => {});
      skippedTrackCount += 1;
      console.warn(`Skipping subtitle track ${track.title || track.language || sourceNumber}: ${error.message || error}`);
      continue;
    }
    if (!sameFileVersion(await stat(source.inputPath), source.sourceStat)) {
      fail(`Subtitle source ${source.sourceFileName} changed during extraction. Retry after the file has settled.`);
    }
    const webVtt = await readFile(temporaryPath);
    if (webVtt.subarray(0, 6).toString('utf8') !== 'WEBVTT') {
      await unlink(temporaryPath).catch(() => {});
      skippedTrackCount += 1;
      console.warn(`Skipping subtitle track ${track.title || track.language || sourceNumber}: FFmpeg did not produce valid WebVTT.`);
      continue;
    }
    const number = extractedTracks.length + 1;
    const fileName = `${videoId}.subtitle-${number}.vtt`;
    const finalPath = path.join(subtitleDirectory, fileName);
    const checksum = createHash('sha256').update(webVtt).digest('hex');
    try { await rename(temporaryPath, finalPath); }
    catch (error) {
      if (!['EEXIST', 'EPERM'].includes(error.code)) throw error;
      await unlink(finalPath).catch(unlinkError => { if (unlinkError.code !== 'ENOENT') throw unlinkError; });
      await rename(temporaryPath, finalPath);
    }
    extractedTracks.push({
      number,
      streamIndex: track.index,
      sourceType: source.sourceType,
      sourceFileName: source.sourceFileName,
      fileName,
      title: track.title,
      language: track.language,
      codec: track.codec,
      fileSizeBytes: webVtt.length,
      checksum
    });
  }
  return { tracks: extractedTracks, skippedTrackCount };
}

function existingDatabasePath() {
  const dataDirectory = path.resolve(process.env.YOURTUBE_DATA_DIR || path.join(root, 'data'));
  const isRepositoryDefault = dataDirectory === path.resolve(root, 'data');
  const databasePath = path.join(dataDirectory, isRepositoryDefault ? 'yourtube.runtime.sqlite' : 'yourtube.sqlite');
  if (!existsSync(databasePath)) {
    fail(`YourTube database not found at ${databasePath}. Start YourTube once first, or set YOURTUBE_DATA_DIR to the active data folder.`);
  }
  return { dataDirectory, databasePath };
}

function assignLocalId(database, infoHash, torrentPath = '') {
  const existing = database.prepare('SELECT video_id AS id FROM torrent_media_sources WHERE info_hash = ? AND torrent_path = ?').get(infoHash, torrentPath);
  if (existing) return existing.id;
  for (let collision = 0; collision < 100; collision += 1) {
    const input = `torrent:${infoHash}:${torrentPath}${collision ? `:${collision}` : ''}`;
    const id = createHash('sha256').update(input).digest('base64url').slice(0, 11);
    if (!database.prepare('SELECT 1 FROM videos WHERE video_id = ?').get(id)) return id;
  }
  fail('Could not assign a stable YourTube ID because of repeated ID collisions.');
}

async function installPayload(source, destination, expectedChecksum, expectedSize, verifiedSourceStat, verifiedExistingDestinationStat = null, onProgress = null, allowVerifiedReplacement = false) {
  if (path.resolve(source) === path.resolve(destination)) {
    const current = await stat(source);
    if (!sameFileVersion(current, verifiedSourceStat)) fail('The payload changed after verification. Retry after the file has settled.');
    return 'already in the YourTube media folder';
  }
  const existing = await stat(destination).catch(() => null);
  if (existing) {
    if (allowVerifiedReplacement && verifiedExistingDestinationStat
      && sameFileVersion(existing, verifiedExistingDestinationStat)) {
      if (!expectedChecksum) fail(`Cannot safely replace ${destination} without a checksum for the prepared media.`);
      if (!sameFileVersion(await stat(source), verifiedSourceStat)) fail('The prepared media changed before installation.');
      // The prepared output lives beside the destination. Rename atomically replaces
      // the verified old file while leaving the torrent client's original payload intact.
      await rename(source, destination);
      const replaced = await stat(destination);
      if (replaced.size !== expectedSize) fail('The replacement media size did not match the prepared output.');
      return 'atomically replaced the previously verified, incompatible media';
    }
    if (!existing.isFile() || existing.size !== expectedSize) {
      fail(`A different file already occupies ${destination}; it was left untouched.`);
    }
    const existingIsAlreadyVerified = sameFileVersion(existing, verifiedSourceStat)
      || sameFileVersion(existing, verifiedExistingDestinationStat);
    if (!existingIsAlreadyVerified) {
      if (!expectedChecksum) fail(`A different or unverified file already occupies ${destination}; it was left untouched.`);
      const checked = await sha256StableFile(destination, onProgress);
      if (checked.checksum !== expectedChecksum) fail(`A different file already occupies ${destination}; it was left untouched.`);
    }
    return 'already present';
  }

  try {
    await link(source, destination);
    const linked = await stat(destination);
    if (!sameFileVersion(linked, verifiedSourceStat)) {
      await unlink(destination).catch(() => {});
      fail('The payload changed while it was being linked into the media folder. Retry after the file has settled.');
    }
    return 'linked in place (same filesystem; no second media copy)';
  } catch (error) {
    if (error.code === 'EEXIST') return installPayload(source, destination, expectedChecksum, expectedSize, verifiedSourceStat, verifiedExistingDestinationStat, onProgress, allowVerifiedReplacement);
    if (error.code !== 'EXDEV' && error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
  }

  const temporary = `${destination}.importing-${process.pid}-${randomUUID()}.part`;
  const copyHash = expectedChecksum ? createHash('sha256') : null;
  let copiedBytes = 0;
  try {
    await pipeline(
      createReadStream(source, { signal: importAbortController.signal }),
      new Transform({
        transform(chunk, encoding, callback) {
          checkImportInterrupted();
          copyHash?.update(chunk);
          copiedBytes += chunk.length;
          onProgress?.(copiedBytes, expectedSize);
          callback(null, chunk);
        }
      }),
      createWriteStream(temporary, { flags: 'wx' }),
      { signal: importAbortController.signal }
    );
    const copiedStat = await stat(temporary);
    const copiedChecksum = copyHash?.digest('hex') || '';
    if (copiedStat.size !== expectedSize || expectedChecksum && copiedChecksum !== expectedChecksum) {
      fail('The copied payload did not match the verified source; the incomplete copy was removed.');
    }
    if (!sameFileVersion(await stat(source), verifiedSourceStat)) fail('The source media changed during installation; the incomplete copy was removed.');
    await rename(temporary, destination);
    return 'copied into the YourTube media folder (different filesystem)';
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function processIsRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function cleanAbandonedImportParts(directory) {
  const now = Date.now();
  const legacyPartMaxAgeMs = 24 * 60 * 60 * 1000;
  const entries = await readdir(directory, { withFileTypes: true });
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const normalizedOwner = entry.name.match(/^\.torrent-import-(\d+)-[\da-f-]+\.mp4\.part$/i);
    const installOwner = entry.name.match(/\.importing-(\d+)-[\da-f-]+\.part$/i);
    const subtitleOwner = entry.name.match(/^\.torrent-subtitle-(\d+)-[\da-f-]+\.vtt\.part$/i);
    const isLegacyPart = /^\.torrent-import-[\da-f-]+\.mp4\.part$/i.test(entry.name)
      || /\.importing-[\da-f-]+\.part$/i.test(entry.name);
    if (!normalizedOwner && !installOwner && !subtitleOwner && !isLegacyPart) continue;

    const partPath = path.join(directory, entry.name);
    const partStat = await stat(partPath).catch(() => null);
    if (!partStat?.isFile()) continue;
    const ownerPid = Number(normalizedOwner?.[1] || installOwner?.[1] || subtitleOwner?.[1]);
    if (ownerPid && await processIsRunning(ownerPid)) continue;
    if (!ownerPid && now - partStat.mtimeMs < legacyPartMaxAgeMs) continue;
    await unlink(partPath).then(() => { removed += 1; }).catch(() => {});
  }
  if (removed) console.log(`Removed ${removed} abandoned torrent-import temporary ${removed === 1 ? 'file' : 'files'}.`);
}

async function main() {
  if (cliArguments.some(argument => ['--help', '-h'].includes(argument))) {
    console.log(usage);
    return;
  }
  if (argumentError) fail(`${argumentError}\n${usage}`);
  if (!torrentArgument || !payloadArgument) {
    console.log(usage);
    process.exitCode = 2;
    return;
  }
  const torrentStat = await stat(torrentPath).catch(() => null);
  if (!torrentStat?.isFile() || torrentStat.size <= 0 || torrentStat.size > maximumTorrentBytes) fail('Provide a readable .torrent file no larger than 4 MiB.');
  const torrentBytes = await readFile(torrentPath);
  const torrent = parseBencode(torrentBytes);
  const info = torrent.info;
  if (!(info instanceof Map)) fail('The torrent manifest has no valid info dictionary.');
  if (info.has('meta version')) fail('This first import supports BitTorrent v1 manifests only.');
  const manifest = torrentFileList(info);
  const selectedFile = selectedTorrentPath
    ? manifest.files.find(file => file.path === selectedTorrentPath)
    : manifest.multiFile ? null : manifest.files[0];
  if (!selectedFile) fail(manifest.multiFile
    ? 'A multi-file torrent needs a valid --torrent-path selected by the WebTorrent acquisition worker.'
    : 'The selected path does not exist in the torrent manifest.');
  if (manifest.multiFile && !verifiedByTorrentClient) fail('Multi-file torrent payloads must be acquired and piece-verified by YourTube’s torrent acquisition worker.');
  const length = selectedFile.length;
  const totalTorrentLength = manifest.files.reduce((total, file) => total + file.length, 0);
  const pieceLength = info.get('piece length');
  const pieces = info.get('pieces');
  const torrentName = manifest.torrentName;
  if (!Number.isSafeInteger(length) || length <= 0 || !Number.isSafeInteger(totalTorrentLength) || totalTorrentLength <= 0
    || !Number.isSafeInteger(pieceLength) || pieceLength <= 0 || pieceLength > maximumPieceLength || !Buffer.isBuffer(pieces)) {
    fail('The torrent must be a non-empty BitTorrent v1 manifest with supported piece metadata.');
  }
  const expectedPieceCount = Math.ceil(totalTorrentLength / pieceLength);
  if (pieces.length !== expectedPieceCount * 20) fail('Torrent piece metadata does not match the declared payload size.');
  const extension = path.extname(payloadPath).slice(1).toLowerCase();
  if (!['mp4', 'webm', 'mkv'].includes(extension)) fail('This import accepts MP4, WebM, and MKV files.');
  let mediaExtension = extension === 'mkv' ? 'mp4' : extension;
  const manifestExtension = path.extname(selectedFile.path).slice(1).toLowerCase();
  if (manifestExtension && manifestExtension !== extension) fail(`Payload extension .${extension} does not match torrent path .${manifestExtension}.`);

  const payloadStat = await stat(payloadPath).catch(() => null);
  if (!payloadStat?.isFile() || payloadStat.size !== length) {
    fail(`Payload size does not match the torrent manifest (expected ${length} bytes, found ${payloadStat?.size ?? 'no readable file'}).`);
  }
  const sidecarSubtitleSources = await discoverExternalSubtitleSources({
    payloadPath,
    torrentName: selectedFile.path,
    explicitPaths: explicitSubtitlePaths
  });
  const infoHash = createHash('sha1').update(torrentBytes.subarray(torrent.infoStart, torrent.infoEnd)).digest('hex');
  const title = path.basename(selectedFile.path, path.extname(selectedFile.path)).replace(/[._]+/g, ' ').trim().slice(0, 500)
    || path.basename(payloadPath, path.extname(payloadPath)).slice(0, 500);
  if (manifest.multiFile && (!collectionTitle || !Number.isInteger(collectionPosition) || collectionPosition < 0
    || !Number.isInteger(collectionCount) || collectionCount < 1 || collectionPosition >= collectionCount)) {
    fail('Multi-file imports need collection title, position, and count supplied by the acquisition worker.');
  }
  const torrentIdentityPath = manifest.multiFile ? selectedFile.path : '';
  const { dataDirectory, databasePath } = existingDatabasePath();
  const mediaDirectory = path.resolve(process.env.YOURTUBE_MEDIA_DIR || path.join(dataDirectory, 'media'));
  const torrentMediaDirectory = path.join(mediaDirectory, 'torrents');
  const subtitleDirectory = path.join(torrentMediaDirectory, 'subtitles');
  await mkdir(torrentMediaDirectory, { recursive: true });
  await mkdir(subtitleDirectory, { recursive: true });
  await cleanAbandonedImportParts(torrentMediaDirectory);
  await cleanAbandonedImportParts(subtitleDirectory);
  let normalizedTempPath = '';
  let normalizedForPlayback = false;
  const temporarySubtitlePaths = [];
  let database;
  let importId = '';
  let priorDownload = null;
  try {
    database = new DatabaseSync(databasePath);
    database.exec('PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL;');
    ensureTorrentMediaSchema(database);
    ensureMediaIntegrityHistorySchema(database);
    importId = assignLocalId(database, infoHash, torrentIdentityPath);
    const id = importId;
    migrateMediaIntegrityHistory(database, { videoId: id });
    priorDownload = database.prepare(`SELECT status, progress, message, stage, origin,
      integrity_status AS integrityStatus, integrity_checksum AS integrityChecksum,
      integrity_file_size AS integrityFileSize, integrity_file_mtime_ms AS integrityFileMtimeMs,
      integrity_file_identity AS integrityFileIdentity
      FROM downloads WHERE video_id = ?`).get(importId) || null;
    const registeredAt = new Date().toISOString();
    const initialVideoUrl = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(title)}`;

    database.exec('BEGIN IMMEDIATE');
    try {
      database.prepare(`INSERT OR IGNORE INTO videos
        (video_id, url, title, channel, channel_key, channel_url, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
        VALUES (?, ?, ?, 'Torrent import', '', '', '', '', '', ?, 'normal', 'search', '', 0, ?, ?)`)
        .run(importId, initialVideoUrl, title, manifest.multiFile ? `Episode ${collectionPosition + 1} of ${collectionTitle}` : 'Imported from a torrent.', registeredAt, registeredAt);
      database.prepare(`INSERT INTO torrent_media_sources
        (video_id, info_hash, torrent_path, torrent_name, file_extension, file_size_bytes, piece_length, piece_count, payload_checksum, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
        ON CONFLICT(info_hash, torrent_path) DO UPDATE SET torrent_name = excluded.torrent_name, file_extension = excluded.file_extension,
          file_size_bytes = excluded.file_size_bytes, piece_length = excluded.piece_length,
          piece_count = excluded.piece_count, updated_at = excluded.updated_at`)
        .run(importId, infoHash, torrentIdentityPath, torrentName, extension, length, pieceLength, expectedPieceCount, registeredAt, registeredAt);
      database.prepare(`INSERT INTO downloads (video_id, status, message, progress, stage, updated_at, origin)
        VALUES (?, 'importing', 'Checking the torrent manifest and verifying its pieces.', 0, 'Verifying torrent pieces', ?, 'torrent-import')
        ON CONFLICT(video_id) DO UPDATE SET status = 'importing', message = excluded.message, progress = 0,
          stage = excluded.stage, updated_at = excluded.updated_at, origin = 'torrent-import'`).run(importId, registeredAt);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    console.log(`${manifest.multiFile ? `Torrent collection ${collectionPosition + 1}/${collectionCount}` : 'Torrent import'} queued for ${title}. Progress will appear here and in YourTube Downloads.`);

    let lastProgressAt = 0;
    let lastDatabaseWriteAt = 0;
    let lastRenderedPercent = -1;
    let lastSavedProgressBucket = -1;
    let currentProgressStage = '';
    const reportProgress = (stage, percent, detail = '', message = '') => {
      checkImportInterrupted();
      const value = Math.max(0, Math.min(100, Number(percent) || 0));
      const nowMs = Date.now();
      if (currentProgressStage !== stage) {
        finishProgressLine();
        currentProgressStage = stage;
        lastSavedProgressBucket = -1;
        lastRenderedPercent = -1;
        lastProgressAt = 0;
        lastDatabaseWriteAt = 0;
      }
      if (nowMs - lastProgressAt >= 500 || Math.floor(value) !== lastRenderedPercent || value >= 100) {
        showProgress(stage, value, detail);
        lastProgressAt = nowMs;
        lastRenderedPercent = Math.floor(value);
      }
      const savedProgressBucket = Math.floor(value / 5);
      if (nowMs - lastDatabaseWriteAt >= 1500 || savedProgressBucket !== lastSavedProgressBucket || value >= 100) {
        database.prepare(`UPDATE downloads SET progress = ?, stage = ?, message = ?, updated_at = ?
          WHERE video_id = ? AND status = 'importing' AND origin = 'torrent-import'`)
          .run(value, stage, message || stage, new Date().toISOString(), importId);
        lastDatabaseWriteAt = nowMs;
        lastSavedProgressBucket = savedProgressBucket;
      }
    };

    reportProgress(verifiedByTorrentClient ? 'Torrent pieces verified' : 'Verifying torrent pieces', verifiedByTorrentClient ? 100 : 0,
      verifiedByTorrentClient ? `${formatBytes(length)} · verified by ${verifiedByTorrentClient}` : `0 B / ${formatBytes(length)}`,
      verifiedByTorrentClient ? `${verifiedByTorrentClient} already verified the torrent pieces; skipping a second full-file read.` : 'Checking the torrent piece hashes in one pass.');
    let payload;
    if (verifiedByTorrentClient) {
      const verifiedStat = await stat(payloadPath);
      if (!sameFileVersion(payloadStat, verifiedStat) || verifiedStat.size !== length) {
        fail('The torrent client’s verified payload changed before YourTube could import it.');
      }
      payload = { checksum: '', stat: verifiedStat };
    } else {
      payload = await verifyTorrentPayload(payloadPath, { size: length, pieceLength, pieces }, (done, total) => {
        reportProgress('Verifying torrent pieces', done / total * 100, `${formatBytes(done)} / ${formatBytes(total)}`, 'Checking the torrent piece hashes in one pass.');
      });
    }
    finishProgressLine();
    database.prepare(`UPDATE torrent_media_sources SET payload_checksum = ?, updated_at = ? WHERE video_id = ?`)
      .run(payload.checksum, new Date().toISOString(), importId);
    reportProgress('Inspecting media tracks', 100, 'Reading duration, codecs, languages, and subtitles.', 'Torrent payload verified. Inspecting its media tracks.');
    let sourceMedia = probeVideo(payloadPath);
    finishProgressLine();
    database.prepare(`UPDATE videos SET duration = ?, meta = 'Imported from a verified torrent.' WHERE video_id = ?`)
      .run(sourceMedia.durationLabel, importId);
    const subtitleSources = [
      ...sourceMedia.subtitleTracks.map(track => ({
        inputPath: payloadPath,
        sourceStat: payload.stat,
        sourceType: 'embedded',
        sourceFileName: path.basename(payloadPath),
        track
      })),
      ...sidecarSubtitleSources
    ];

    let localMediaPath = payloadPath;
    let localMediaPayload = payload;
    let media = sourceMedia;
    normalizedForPlayback = extension === 'mkv' || extension === 'mp4' && mp4NeedsBrowserNormalization(sourceMedia);
    if (normalizedForPlayback) {
      mediaExtension = 'mp4';
      normalizedTempPath = path.join(torrentMediaDirectory, `.torrent-import-${process.pid}-${randomUUID()}.mp4.part`);
      const normalized = await normalizeMediaForBrowser(payloadPath, normalizedTempPath, sourceMedia, percent => {
        reportProgress('Preparing browser-playable MP4', percent, '', 'Remuxing supported tracks and converting only incompatible codecs.');
      });
      finishProgressLine();
      localMediaPath = normalizedTempPath;
      reportProgress('Checking prepared MP4 checksum', 0, 'Starting checksum pass.', 'Verifying the prepared local media before it is installed.');
      localMediaPayload = await sha256StableFile(normalizedTempPath, (done, total) => {
        reportProgress('Checking prepared MP4 checksum', done / total * 100, `${formatBytes(done)} / ${formatBytes(total)}`, 'Verifying the prepared local media before it is installed.');
      });
      finishProgressLine();
      media = { ...sourceMedia, normalization: normalized };
    }
    const subtitleResult = await extractTorrentSubtitles({
      subtitleDirectory,
      videoId: id,
      sources: subtitleSources,
      duration: sourceMedia.duration,
      temporaryPaths: temporarySubtitlePaths,
      onProgress: (number, total, percent, track) => {
        const label = track.title || track.language || `Track ${number}`;
        reportProgress(`Extracting subtitles ${number}/${total}`, percent, label, `Creating browser-readable WebVTT for ${label}.`);
      }
    });
    const subtitleTracks = subtitleResult.tracks;
    if (normalizedForPlayback) finishProgressLine();
    media = {
      ...media,
      normalization: {
        ...(media.normalization || {}),
        subtitleTracks: subtitleTracks.map(track => ({ ...track })),
        skippedSubtitleTracks: subtitleResult.skippedTrackCount
      }
    };
    const destination = path.join(torrentMediaDirectory, `${id}.${mediaExtension}`);
    let verifiedExistingDestinationStat = null;
    let replaceVerifiedExisting = false;
    if (path.resolve(localMediaPath) === path.resolve(destination)) {
      verifiedExistingDestinationStat = localMediaPayload.stat;
    } else {
      const existing = await stat(destination).catch(() => null);
      if (existing) {
        if (!existing.isFile()) fail(`A different file already occupies ${destination}; it was left untouched.`);
        let existingMatchesPreparedOutput = sameFileVersion(existing, localMediaPayload.stat);
        if (!existingMatchesPreparedOutput && localMediaPayload.checksum && existing.size === localMediaPayload.stat.size) {
          reportProgress('Comparing existing local media', 0, 'Checking the file already stored under this ID.', 'Checking whether this prepared output is already present.');
          const checkedExisting = await sha256StableFile(destination, (done, total) => {
            reportProgress('Comparing existing local media', done / total * 100, `${formatBytes(done)} / ${formatBytes(total)}`, 'Checking whether this prepared output is already present.');
          });
          finishProgressLine();
          existingMatchesPreparedOutput = checkedExisting.checksum === localMediaPayload.checksum;
          if (existingMatchesPreparedOutput) verifiedExistingDestinationStat = checkedExisting.stat;
        }
        if (existingMatchesPreparedOutput) {
          verifiedExistingDestinationStat = existing;
        } else {
          let priorIntegrityProvesExisting = false;
          if (priorDownload?.status === 'ready'
            && priorDownload.integrityStatus === 'torrent-verified'
            && Number(priorDownload.integrityFileSize) === existing.size
            && Number(priorDownload.integrityFileMtimeMs) === existing.mtimeMs
            && priorDownload.integrityFileIdentity === fileIdentity(existing)) {
            priorIntegrityProvesExisting = true;
          } else if (priorDownload?.status === 'ready'
            && ['verified', 'container-checked'].includes(priorDownload.integrityStatus)
            && /^[a-f0-9]{64}$/i.test(String(priorDownload.integrityChecksum || ''))
            && Number(priorDownload.integrityFileSize) === existing.size
            && Number(priorDownload.integrityFileMtimeMs) === existing.mtimeMs) {
            if (priorDownload.integrityFileIdentity === fileIdentity(existing)) {
              priorIntegrityProvesExisting = true;
            } else {
              priorIntegrityProvesExisting = (await sha256StableFile(destination)).checksum === priorDownload.integrityChecksum;
            }
          }

          if (priorIntegrityProvesExisting) {
            verifiedExistingDestinationStat = existing;
            replaceVerifiedExisting = normalizedForPlayback;
          } else {
            if (!localMediaPayload.checksum || existing.size !== localMediaPayload.stat.size) {
              fail(`A different or unverified file already occupies ${destination}; it was left untouched.`);
            }
            reportProgress('Comparing existing local media', 0, 'Checking the file already stored under this ID.', 'Checking whether this imported media is already present.');
            const checkedExisting = await sha256StableFile(destination, (done, total) => {
              reportProgress('Comparing existing local media', done / total * 100, `${formatBytes(done)} / ${formatBytes(total)}`, 'Checking whether this imported media is already present.');
            });
            finishProgressLine();
            if (checkedExisting.checksum !== localMediaPayload.checksum) {
              fail(`A different file already occupies ${destination}; it was left untouched.`);
            }
            verifiedExistingDestinationStat = checkedExisting.stat;
          }
        }
      }
    }
    const now = new Date().toISOString();
    const savedFingerprint = getMediaFingerprint(database, id);
    const torrentFingerprint = normalizedForPlayback ? '' : torrentFileFingerprint(infoHash, torrentIdentityPath, length);
    if (savedFingerprint && !localMediaPayload.checksum) {
      reportProgress('Checking previous media fingerprint', 0, 'Comparing with the first verified copy.', 'Checking the saved SHA-256 fingerprint.');
      localMediaPayload = await sha256StableFile(localMediaPath);
      finishProgressLine();
    }
    // Compare before installing or replacing any library file.
    assertMediaFingerprint(database, id, { sha256: localMediaPayload.checksum, torrentFingerprint });
    const videoUrl = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(title)}${torrentIdentityPath ? `&torrentPath=${encodeURIComponent(torrentIdentityPath)}` : ''}`;
    const alreadyReadyAndVerified = !replaceVerifiedExisting && ((priorDownload?.status === 'ready'
      && ['verified', 'container-checked'].includes(priorDownload.integrityStatus)
      && priorDownload.integrityChecksum === localMediaPayload.checksum
      && Number(priorDownload.integrityFileSize) === localMediaPayload.stat.size
      && verifiedExistingDestinationStat?.size === localMediaPayload.stat.size
      && Number(priorDownload.integrityFileMtimeMs) === verifiedExistingDestinationStat.mtimeMs
      || priorDownload?.status === 'ready'
      && ['verified', 'container-checked'].includes(priorDownload.integrityStatus)
      && /^[a-f0-9]{64}$/i.test(String(priorDownload.integrityChecksum || ''))
      && verifiedExistingDestinationStat?.size === Number(priorDownload.integrityFileSize)
      && Number(priorDownload.integrityFileMtimeMs) === verifiedExistingDestinationStat.mtimeMs
      || priorDownload?.status === 'ready'
      && priorDownload.integrityStatus === 'torrent-verified'
      && verifiedExistingDestinationStat?.size === localMediaPayload.stat.size
      && Number(priorDownload.integrityFileSize) === verifiedExistingDestinationStat.size
      && Number(priorDownload.integrityFileMtimeMs) === verifiedExistingDestinationStat.mtimeMs
      && priorDownload.integrityFileIdentity === fileIdentity(verifiedExistingDestinationStat)));
    const metadata = {
      sourceProvider: 'torrent',
      torrent: {
        infoHash, name: torrentName, path: torrentIdentityPath, fileExtension: extension, fileSizeBytes: length,
        pieceLength, pieceCount: expectedPieceCount,
        pieceVerification: verifiedByTorrentClient || 'YourTube BitTorrent v1 piece hashes',
        fingerprint: { scheme: 'btih-v1-file', infoHash, path: torrentIdentityPath, fileSizeBytes: length, pieceLength, pieceCount: expectedPieceCount },
        ...(payload.checksum ? { payloadChecksum: payload.checksum } : {}),
        ...(manifest.multiFile ? { collection: { id: `torrent-${infoHash}`, title: collectionTitle, position: collectionPosition, count: collectionCount } } : {}),
        localMediaExtension: mediaExtension,
        sourceMediaInfo: sourceMedia,
        subtitleTracks,
        ...(normalizedForPlayback ? { normalization: {
          container: 'mp4',
          video: media.normalization.videoCopied ? 'copied without re-encoding' : 'transcoded to H.264',
          audio: media.normalization.audioCopied ? 'copied as AAC' : media.normalization.outputAudioChannels ? `converted to AAC ${media.normalization.outputAudioChannels}-channel` : 'no audio stream',
          recoverableDecodeErrors: Boolean(media.normalization.recoverableDecodeErrors),
          subtitles: media.normalization.subtitleTracks,
          skippedSubtitleTracks: media.normalization.skippedSubtitleTracks
        } } : {}),
        importedAt: now
      },
      durationSeconds: media.duration,
      metadataSource: 'torrent-manifest-and-local-file'
    };

    database.exec('BEGIN IMMEDIATE');
    try {
      database.prepare(`INSERT OR IGNORE INTO videos
        (video_id, url, title, channel, channel_key, channel_url, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
        VALUES (?, ?, ?, 'Torrent import', '', '', '', '', ?, 'Imported from a verified torrent.', 'normal', 'search', '', 0, ?, ?)`)
        .run(id, videoUrl, title, media.durationLabel, now, now);
      database.prepare(`INSERT INTO torrent_media_sources
        (video_id, info_hash, torrent_path, torrent_name, file_extension, file_size_bytes, piece_length, piece_count, payload_checksum, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(info_hash, torrent_path) DO UPDATE SET torrent_name = excluded.torrent_name, file_extension = excluded.file_extension,
          file_size_bytes = excluded.file_size_bytes, piece_length = excluded.piece_length,
          piece_count = excluded.piece_count, payload_checksum = excluded.payload_checksum, updated_at = excluded.updated_at`)
        .run(id, infoHash, torrentIdentityPath, torrentName, extension, length, pieceLength, expectedPieceCount, payload.checksum, now, now);
      database.prepare(`INSERT INTO video_provisions (video_id, category, first_seen, last_seen) VALUES (?, 'torrent', ?, ?)
        ON CONFLICT(video_id, category) DO UPDATE SET last_seen = excluded.last_seen`).run(id, now, now);
      database.prepare(`INSERT INTO video_provenance
        (video_id, source_type, source_key, source_label, source_url, first_seen, last_seen, observations)
        VALUES (?, 'torrent', ?, ?, ?, ?, ?, 1)
        ON CONFLICT(video_id, source_type, source_key) DO UPDATE SET last_seen = excluded.last_seen,
          observations = video_provenance.observations + 1`).run(id, `${infoHash}:${torrentIdentityPath}`, manifest.multiFile ? `Torrent collection · ${collectionTitle}` : 'Torrent import', videoUrl, now, now);
      const previousMetadata = database.prepare('SELECT metadata_json AS value FROM video_metadata WHERE video_id = ?').get(id)?.value;
      let mergedMetadata = metadata;
      try { mergedMetadata = { ...JSON.parse(previousMetadata || '{}'), ...metadata }; } catch {}
      database.prepare(`INSERT INTO video_metadata (video_id, metadata_json, local_assets_json, updated_at) VALUES (?, ?, '[]', ?)
        ON CONFLICT(video_id) DO UPDATE SET metadata_json = excluded.metadata_json, updated_at = excluded.updated_at`)
        .run(id, JSON.stringify(mergedMetadata), now);
      database.prepare(`INSERT OR IGNORE INTO video_comments (video_id, status, comments_json, message, updated_at)
        VALUES (?, 'unavailable', '[]', 'This local torrent import has no captured platform comments.', ?)`).run(id, now);
      database.prepare(`INSERT OR IGNORE INTO torrent_tvmaze_metadata
        (video_id, status, identity_json, metadata_json, message, updated_at)
        VALUES (?, 'queued', '{}', '{}', 'Waiting for TVmaze episode matching.', ?)`).run(id, now);
      database.prepare(`INSERT INTO torrent_metadata_queue
        (video_id, status, attempts, next_attempt_at, message, created_at, updated_at)
        VALUES (?, 'queued', 0, '', 'Waiting for TVmaze episode matching and discussion capture.', ?, ?)
        ON CONFLICT(video_id) DO UPDATE SET status = 'queued', attempts = 0, next_attempt_at = '',
          message = excluded.message, updated_at = excluded.updated_at`)
        .run(id, now, now);
      database.prepare(`INSERT INTO download_metadata (video_id, status, phase, attempts, next_attempt_at, message, updated_at)
        VALUES (?, 'ready', 'complete', 0, '', 'Torrent metadata is stored locally; no platform metadata lookup is needed.', ?)
        ON CONFLICT(video_id) DO UPDATE SET status = 'ready', phase = 'complete', attempts = 0,
          next_attempt_at = '', message = excluded.message, updated_at = excluded.updated_at`).run(id, now);
      database.prepare('DELETE FROM video_duration_lookups WHERE video_id = ?').run(id);
      if (manifest.multiFile) {
        const playlistId = `torrent-${infoHash}`;
        database.prepare(`INSERT INTO playlists (playlist_id, title, source, kind, source_url, thumbnail,
          declared_item_count, is_complete, created_at, updated_at)
          VALUES (?, ?, 'local', 'torrent-collection', ?, '', ?, ?, ?, ?)
          ON CONFLICT(playlist_id) DO UPDATE SET declared_item_count = MAX(playlists.declared_item_count, excluded.declared_item_count),
            is_complete = MAX(playlists.is_complete, excluded.is_complete), updated_at = excluded.updated_at`)
          .run(playlistId, collectionTitle, `magnet:?xt=urn:btih:${infoHash}`, collectionCount,
            collectionPosition === collectionCount - 1 ? 1 : 0, now, now);
        database.prepare(`INSERT INTO playlist_items (playlist_id, video_id, position, source_key, added_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(playlist_id, source_key) DO UPDATE SET video_id = excluded.video_id,
            position = excluded.position, added_at = excluded.added_at`)
          .run(playlistId, id, collectionPosition, `torrent:${infoHash}:${torrentIdentityPath}`, now);
      }
      if (!alreadyReadyAndVerified) {
        database.prepare(`INSERT INTO downloads (video_id, status, message, progress, stage, updated_at, origin)
          VALUES (?, 'importing', 'Torrent pieces verified. Preparing local media integrity check.', 0, 'Waiting for media-folder scan', ?, 'torrent-import')
          ON CONFLICT(video_id) DO UPDATE SET status = 'importing', message = excluded.message, progress = 0,
            stage = excluded.stage, updated_at = excluded.updated_at, origin = 'torrent-import'`).run(id, now);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }

    try {
      reportProgress('Installing prepared media', 0, '', 'Installing the verified media into YourTube’s local library.');
      const installMethod = await installPayload(
        localMediaPath, destination, localMediaPayload.checksum, localMediaPayload.stat.size,
        localMediaPayload.stat, verifiedExistingDestinationStat,
        (done, total) => reportProgress('Installing prepared media', done / total * 100, `${formatBytes(done)} / ${formatBytes(total)}`, 'Copying the prepared file into YourTube’s media folder.'),
        replaceVerifiedExisting
      );
      reportProgress('Installing prepared media', 100, `${formatBytes(localMediaPayload.stat.size)} installed`, 'Verified media installed into YourTube’s media folder.');
      finishProgressLine();
      const installedStat = await stat(destination);
      if (!installedStat.isFile() || installedStat.size !== localMediaPayload.stat.size) {
        fail('The installed media size did not match the torrent-verified payload.');
      }
      if (savedFingerprint && torrentFingerprint && localMediaPayload.checksum) {
        rememberMediaFingerprint(database, id, { checkedAt: new Date().toISOString(),
          sha256: localMediaPayload.checksum, torrentFingerprint });
      }
      const canTrustTorrentPieces = !normalizedForPlayback
        && !/^(1|true|yes|on)$/i.test(String(process.env.YOURTUBE_KEEP_TRANSCRIPTION_AUDIO || 'off').trim());
      if (!alreadyReadyAndVerified && canTrustTorrentPieces) {
        const proofSaved = database.prepare(`UPDATE downloads SET integrity_status = 'torrent-verified', integrity_checked_at = ?,
          integrity_file_size = ?, integrity_file_mtime_ms = ?, integrity_file_identity = ?, integrity_checksum = ?,
          updated_at = ? WHERE video_id = ? AND status = 'importing' AND origin = 'torrent-import'`)
          .run(new Date().toISOString(), installedStat.size, installedStat.mtimeMs, fileIdentity(installedStat), localMediaPayload.checksum, new Date().toISOString(), id);
        if (proofSaved.changes !== 1) fail('Could not bind the verified torrent pieces to the installed media file.');
      }
      if (alreadyReadyAndVerified) {
        database.prepare(`UPDATE downloads SET status = 'ready', message = ?, progress = 0, stage = '', updated_at = ?, origin = 'torrent-import'
          WHERE video_id = ?`).run('This media file was already integrity-verified and remains ready.', new Date().toISOString(), id);
      } else {
        if (canTrustTorrentPieces) {
          const readyAt = new Date().toISOString();
          const firstCheckedAt = rememberMediaFingerprint(database, id, { checkedAt: readyAt,
            sha256: localMediaPayload.checksum, torrentFingerprint });
          const ready = database.prepare(`UPDATE downloads SET status = 'ready', previously_downloaded = 1,
            acquired_at = ?, expires_at = '', expiry_paused_ms = NULL, started_at = '',
            message = ?, progress = 100, stage = 'Ready to play', updated_at = ?, origin = 'torrent-import'
            WHERE video_id = ? AND integrity_status = 'torrent-verified' AND integrity_file_identity = ?`)
            .run(firstCheckedAt, 'Torrent pieces verified; media is ready without a duplicate full-file scan.', readyAt, id, fileIdentity(installedStat));
          if (ready.changes === 1) {
            const previousCount = database.prepare('SELECT COUNT(*) AS count FROM media_acquisition_events WHERE video_id = ?').get(id).count;
            const eventIdentity = createHash('sha256').update(`${id}\0${randomUUID()}`).digest('hex');
            database.prepare(`INSERT INTO media_acquisition_events
              (video_id, provider, kind, file_size_bytes, file_checksum, file_mtime_ms, file_identity, is_redownload, acquired_at, method)
              VALUES (?, 'torrent', 'video', ?, ?, ?, ?, ?, ?, 'torrent-import')`)
              .run(id, installedStat.size, localMediaPayload.checksum, installedStat.mtimeMs, eventIdentity, previousCount ? 1 : 0, readyAt);
          }
          database.prepare('DELETE FROM download_retry_queue WHERE video_id = ?').run(id);
          database.prepare('DELETE FROM playlist_download_queue WHERE video_id = ?').run(id);
          reportProgress('Ready to play', 100, `${formatBytes(installedStat.size)} · torrent verified`, 'Torrent-verified media is ready; no separate FFmpeg integrity decode was run.');
        } else {
          reportProgress('Waiting for media integrity check', 99, '', normalizedForPlayback
            ? 'The browser-compatible MP4 output still needs YourTube’s media integrity check.'
            : 'YourTube will prepare transcription audio before marking the file ready.');
        }
      }
      console.log(manifest.multiFile
        ? `Imported episode ${collectionPosition + 1}/${collectionCount} into “${collectionTitle}”.`
        : 'Imported one playable file from a BitTorrent v1 manifest.');
      console.log(`YourTube ID: ${id}`);
      console.log(`Title: ${title}`);
      console.log(`Duration: ${media.durationLabel}`);
      const videoTrack = sourceMedia.video;
      const level = videoTrack.level ? `@L${videoTrack.level % 10 ? (videoTrack.level / 10).toFixed(1) : videoTrack.level / 10}` : '';
      const dimensions = videoTrack.width && videoTrack.height ? `${videoTrack.width}x${videoTrack.height}` : 'unknown resolution';
      const fps = videoTrack.frameRate ? ` · ${videoTrack.frameRate} FPS` : '';
      const sourceBitrate = videoTrack.bitrate || sourceMedia.bitrate;
      console.log(`Source video: ${displayCodec(videoTrack.codec)} ${videoTrack.profile}${level} · ${dimensions}${fps}${sourceBitrate ? ` · ${Math.round(sourceBitrate / 1000)} kb/s` : ''}`);
      for (const [index, track] of sourceMedia.audioTracks.entries()) {
        const layout = track.channelLayout.replace(/\([^)]*\)/g, '') || `${track.channels || '?'} channels`;
        console.log(`Source audio ${index + 1}: ${track.title || track.language || 'language unspecified'} · ${displayCodec(track.codec)} · ${layout}${track.bitrate ? ` · ${Math.round(track.bitrate / 1000)} kb/s` : ''}`);
      }
      for (const [index, track] of sourceMedia.subtitleTracks.entries()) {
        console.log(`Source subtitle ${index + 1}: ${track.title || track.language || 'language unspecified'} · ${displayCodec(track.codec)}`);
      }
      console.log(`Torrent payload: ${length} bytes · ${extension.toUpperCase()}`);
      if (normalizedForPlayback) {
        const normalization = media.normalization;
        const audioLabel = normalization.audioCopied ? 'AAC stream-copied' : normalization.outputAudioChannels ? `AAC ${normalization.outputAudioChannels}-channel` : 'no audio stream';
        console.log(`Prepared local media: ${localMediaPayload.stat.size} bytes · MP4 · video ${normalization.videoCopied ? 'stream-copied' : 'converted to H.264'} · audio ${audioLabel}`);
        if (normalization.recoverableDecodeErrors) console.warn('FFmpeg skipped recoverable damaged source packets while preparing this torrent media.');
        if (normalization.subtitleTracks.length) console.log(`Subtitles extracted for playback: ${normalization.subtitleTracks.map(track => track.title || track.language || track.codec).join(', ')}`);
        if (normalization.skippedSubtitleTracks) console.log(`Subtitle tracks skipped: ${normalization.skippedSubtitleTracks} unsupported or malformed track(s)`);
      }
      console.log(`Media install: ${installMethod}`);
      console.log(`Torrent info hash: ${infoHash}`);
      console.log(`Torrent fingerprint: BitTorrent v1 ${infoHash} · ${torrentIdentityPath || path.basename(selectedFile.path)} · ${length} bytes · ${expectedPieceCount} piece hashes`);
      console.log(verifiedByTorrentClient
        ? `Piece verification: already completed by ${verifiedByTorrentClient}; YourTube skipped a duplicate payload read.`
        : `Piece verification: ${expectedPieceCount}/${expectedPieceCount} SHA-1 piece hashes passed in one pass.`);
      if (subtitleTracks.length) console.log(`WebVTT subtitles saved: ${subtitleTracks.length} track${subtitleTracks.length === 1 ? '' : 's'} under media/torrents/subtitles/`);
      if (normalizedForPlayback) console.log(`Prepared media SHA-256: ${localMediaPayload.checksum}`);
      console.log(alreadyReadyAndVerified
        ? 'This exact media file was already verified and remains ready to play.'
        : !normalizedForPlayback && !/^(1|true|yes|on)$/i.test(String(process.env.YOURTUBE_KEEP_TRANSCRIPTION_AUDIO || 'off').trim())
          ? 'Torrent-verified media is ready to play; no duplicate FFmpeg decode or checksum pass was run.'
          : 'YourTube will run the required local media processing before marking the file ready to play.');
      console.log(`Local player: http://127.0.0.1:${process.env.PORT || '4173'}/watch/${id}`);
    } catch (error) { throw error; }
  } catch (error) {
    finishProgressLine();
    if (database && importId) {
      try {
        if (priorDownload?.status === 'ready') {
          database.prepare(`UPDATE downloads SET status = 'ready', message = ?, progress = ?, stage = ?, updated_at = ?, origin = ? WHERE video_id = ?`)
            .run(priorDownload.message || '', Number(priorDownload.progress) || 0, priorDownload.stage || '', new Date().toISOString(), priorDownload.origin || 'torrent-import', importId);
        } else if (importInterrupted || error.code === 'IMPORT_CANCELLED') {
          database.prepare(`UPDATE downloads SET status = 'importing', message = ?, progress = ?, stage = ?, updated_at = ? WHERE video_id = ?`)
            .run('Import was interrupted. Re-run the torrent import to continue.', 0, 'Import stopped · rerun torrent:import', new Date().toISOString(), importId);
        } else {
          database.prepare(`UPDATE downloads SET status = 'error', message = ?, progress = 0, stage = 'Torrent import needs attention', updated_at = ? WHERE video_id = ?`)
            .run(String(error.message || error).slice(0, 1000), new Date().toISOString(), importId);
        }
      } catch {}
    }
    throw error;
  } finally {
    clearTimeout(forcedChildStopTimer);
    activeImportChild?.kill('SIGTERM');
    activeImportChild = null;
    database?.close();
    if (normalizedTempPath) await unlink(normalizedTempPath).catch(() => {});
    await Promise.all(temporarySubtitlePaths.map(filePath => unlink(filePath).catch(() => {})));
    finishProgressLine();
  }
}

main().catch(error => {
  if (importInterrupted || error.code === 'IMPORT_CANCELLED') {
    console.error('Torrent import interrupted. Temporary files were cleaned up where possible.');
    process.exitCode = 130;
  } else {
    console.error(`Torrent import failed: ${error.message || error}`);
    process.exitCode = 1;
  }
});
