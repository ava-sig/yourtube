import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createFilelistClient } from './filelist-client.js';

const PARSER_VERSION = 'filelist-details-v1';
const REFRESH_INTERVAL_MS = 24 * 60 * 60_000;
const hashJson = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validInfoHash = value => /^[a-f0-9]{40}$/i.test(String(value || ''));

function recordLedgerSafely(recordSystemAction, entry) {
  try { recordSystemAction(entry); }
  catch (error) {
    console.warn('[filelist] Could not record enrichment in the system ledger:', error.message || error);
  }
}

export function enqueueFilelistCollectionMetadata(database, infoHash, filelistId, { force = false } = {}) {
  const normalizedHash = String(infoHash || '').toLowerCase();
  const normalizedId = String(filelistId || '');
  if (!validInfoHash(normalizedHash) || !/^\d{1,12}$/.test(normalizedId)) return false;
  const existing = database.prepare(`SELECT provider_item_id AS providerItemId, status
    FROM torrent_collection_metadata WHERE info_hash = ?`).get(normalizedHash);
  if (!force && existing?.providerItemId === normalizedId && existing.status === 'ready') return false;
  const now = new Date().toISOString();
  const sourceUrl = `https://filelist.io/details.php?id=${encodeURIComponent(normalizedId)}`;
  database.prepare(`INSERT INTO torrent_collection_metadata
      (info_hash, provider_item_id, status, source_url, parser_version, message, attempts,
        next_attempt_at, created_at, updated_at)
    VALUES (?, ?, 'queued', ?, ?, '', 0, '', ?, ?)
    ON CONFLICT(info_hash) DO UPDATE SET provider_item_id = excluded.provider_item_id,
      status = 'queued', source_url = excluded.source_url, parser_version = excluded.parser_version,
      message = '', attempts = 0, next_attempt_at = '', updated_at = excluded.updated_at`)
    .run(normalizedHash, normalizedId, sourceUrl, PARSER_VERSION, now, now);
  return true;
}

export function requeueFilelistSessionRequiredMetadata(database) {
  const now = new Date().toISOString();
  return database.prepare(`UPDATE torrent_collection_metadata
    SET status = 'queued', attempts = 0, next_attempt_at = '', message = '', updated_at = ?
    WHERE status = 'needs-session'`).run(now).changes;
}

export function getFilelistCollectionEnrichment(database, infoHash) {
  const metadataRow = database.prepare(`SELECT provider_item_id AS filelistId, status,
      metadata_json AS metadataJson, source_url AS sourceUrl, parser_version AS parserVersion,
      version, message, last_scraped_at AS lastScrapedAt, updated_at AS updatedAt
    FROM torrent_collection_metadata WHERE info_hash = ?`).get(infoHash);
  const commentsRow = database.prepare(`SELECT status, source_url AS sourceUrl,
      parser_version AS parserVersion, version, comments_json AS commentsJson,
      message, truncated, last_scraped_at AS lastScrapedAt
    FROM torrent_collection_comment_feeds WHERE info_hash = ? AND provider = 'filelist'`).get(infoHash);
  let metadata = {};
  let comments = [];
  try { metadata = JSON.parse(metadataRow?.metadataJson || '{}'); } catch {}
  try { comments = JSON.parse(commentsRow?.commentsJson || '[]'); } catch {}
  return {
    filelistId: metadataRow?.filelistId || metadata.filelistId || '',
    filelistDetailsUrl: metadataRow?.sourceUrl || metadata.sourceUrl || '',
    metadataStatus: metadataRow?.status || '',
    metadataVersion: Number(metadataRow?.version) || 0,
    metadataParserVersion: metadataRow?.parserVersion || '',
    metadataMessage: metadataRow?.message || '',
    metadataUpdatedAt: metadataRow?.lastScrapedAt || metadataRow?.updatedAt || '',
    filelistMetadata: metadata,
    filelistComments: Array.isArray(comments) ? comments : [],
    commentsStatus: commentsRow?.status || '',
    commentsVersion: Number(commentsRow?.version) || 0,
    commentsSourceUrl: commentsRow?.sourceUrl || '',
    commentsParserVersion: commentsRow?.parserVersion || '',
    commentsUpdatedAt: commentsRow?.lastScrapedAt || '',
    commentsMessage: commentsRow?.message || '',
    commentsTruncated: Boolean(commentsRow?.truncated)
  };
}

async function recoverExistingFilelistCollections(database, collectionsDirectory, torrentInboxDirectory) {
  const candidates = [];
  for (const entry of await readdir(collectionsDirectory, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || !/^[a-f0-9]{40}\.json$/i.test(entry.name)) continue;
    try {
      const collection = JSON.parse(await readFile(path.join(collectionsDirectory, entry.name), 'utf8'));
      const filelistId = String(collection.filelistId || collection.manifestName?.match(/^[a-f0-9]{40}-(\d+)-/i)?.[1] || '');
      if (validInfoHash(collection.infoHash) && /^\d{1,12}$/.test(filelistId) && !collection.removedAt) {
        candidates.push([collection.infoHash, filelistId]);
      }
    } catch {}
  }
  for (const entry of await readdir(torrentInboxDirectory, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.torrent') || entry.name.startsWith('.')) continue;
    const match = entry.name.match(/^([a-f0-9]{40})-(\d+)-/i);
    if (match) candidates.push([match[1], match[2]]);
  }
  for (const [infoHash, filelistId] of candidates) {
    const existing = database.prepare('SELECT 1 FROM torrent_collection_metadata WHERE info_hash = ?').get(infoHash);
    if (!existing) enqueueFilelistCollectionMetadata(database, infoHash, filelistId);
  }
}

function persistMetadata(database, infoHash, filelistId, sourceUrl, details) {
  const now = new Date().toISOString();
  const metadataJson = JSON.stringify(details);
  const contentHash = hashJson(details);
  const previous = database.prepare(`SELECT version, content_hash AS contentHash FROM torrent_collection_metadata
    WHERE info_hash = ?`).get(infoHash);
  const changed = !previous || previous.contentHash !== contentHash;
  const version = previous ? Number(previous.version) + (changed ? 1 : 0) : 1;
  database.exec('BEGIN IMMEDIATE');
  try {
    if (changed) database.prepare(`INSERT INTO torrent_collection_metadata_snapshots
      (info_hash, version, provider_item_id, source_url, parser_version, content_hash, metadata_json, captured_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(infoHash, version, filelistId, sourceUrl, PARSER_VERSION, contentHash, metadataJson, now);
    database.prepare(`UPDATE torrent_collection_metadata SET status = 'ready', metadata_json = ?,
      source_url = ?, parser_version = ?, version = ?, content_hash = ?, message = '', attempts = 0,
      next_attempt_at = ?, last_scraped_at = ?, updated_at = ? WHERE info_hash = ?`)
      .run(metadataJson, sourceUrl, PARSER_VERSION, version, contentHash,
        new Date(Date.now() + REFRESH_INTERVAL_MS).toISOString(), now, now, infoHash);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return { changed, version, updatedAt: now };
}

function persistComments(database, infoHash, filelistId, sourceUrl, incoming, truncated) {
  const now = new Date().toISOString();
  const existing = database.prepare(`SELECT comments_json AS commentsJson FROM torrent_collection_comment_feeds
    WHERE info_hash = ? AND provider = 'filelist'`).get(infoHash);
  let previousComments = [];
  try { previousComments = JSON.parse(existing?.commentsJson || '[]'); } catch {}
  const merged = new Map();
  for (const comment of Array.isArray(previousComments) ? previousComments : []) {
    if (comment?.id) merged.set(String(comment.id), comment);
  }
  for (const comment of incoming) {
    if (!comment?.id) continue;
    merged.set(String(comment.id), { ...merged.get(String(comment.id)), ...comment });
  }
  const comments = [...merged.values()].sort((a, b) => Number(a.id) - Number(b.id));
  const commentsJson = JSON.stringify(comments);
  const contentHash = hashJson(comments);
  const previous = database.prepare(`SELECT version, content_hash AS contentHash FROM torrent_collection_comment_feeds
    WHERE info_hash = ? AND provider = 'filelist'`).get(infoHash);
  const changed = !previous || previous.contentHash !== contentHash;
  const version = previous ? Number(previous.version) + (changed ? 1 : 0) : 1;
  database.exec('BEGIN IMMEDIATE');
  try {
    if (changed) database.prepare(`INSERT INTO torrent_collection_comment_snapshots
      (info_hash, provider, version, provider_item_id, source_url, parser_version, content_hash,
        comments_json, comment_count, captured_at)
      VALUES (?, 'filelist', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(infoHash, version, filelistId, sourceUrl, PARSER_VERSION, contentHash, commentsJson, comments.length, now);
    database.prepare(`INSERT INTO torrent_collection_comment_feeds
      (info_hash, provider, provider_item_id, status, source_url, parser_version, version, content_hash,
        comments_json, message, truncated, last_scraped_at, updated_at)
      VALUES (?, 'filelist', ?, 'ready', ?, ?, ?, ?, ?, '', ?, ?, ?)
      ON CONFLICT(info_hash, provider) DO UPDATE SET provider_item_id = excluded.provider_item_id,
        status = 'ready', source_url = excluded.source_url, parser_version = excluded.parser_version,
        version = excluded.version, content_hash = excluded.content_hash, comments_json = excluded.comments_json,
        message = '', truncated = excluded.truncated, last_scraped_at = excluded.last_scraped_at,
        updated_at = excluded.updated_at`)
      .run(infoHash, filelistId, sourceUrl, PARSER_VERSION, version, contentHash, commentsJson,
        truncated ? 1 : 0, now, now);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return { changed, version, count: comments.length, capturedCount: incoming.length, updatedAt: now };
}

let queueRunning = false;
let recoveryScanned = false;
export async function runFilelistCollectionMetadataQueue({
  database, dataDirectory, collectionsDirectory, torrentInboxDirectory,
  networkAvailable, shuttingDown, cacheImage = async () => false, recordSystemAction = () => {}
}) {
  const isShuttingDown = () => typeof shuttingDown === 'function' ? Boolean(shuttingDown()) : Boolean(shuttingDown);
  const isOnline = () => typeof networkAvailable === 'function' ? Boolean(networkAvailable()) : Boolean(networkAvailable);
  if (queueRunning || isShuttingDown() || !isOnline()) return;
  queueRunning = true;
  try {
    if (!recoveryScanned) {
      await recoverExistingFilelistCollections(database, collectionsDirectory, torrentInboxDirectory);
      database.prepare(`UPDATE torrent_collection_metadata SET status = 'queued', updated_at = ?
        WHERE status = 'processing'`).run(new Date().toISOString());
      recoveryScanned = true;
    }
    const now = new Date().toISOString();
    const item = database.prepare(`SELECT info_hash AS infoHash, provider_item_id AS filelistId,
        attempts, source_url AS sourceUrl
      FROM torrent_collection_metadata
      WHERE status IN ('queued', 'retry', 'ready') AND (next_attempt_at = '' OR next_attempt_at <= ?)
      ORDER BY CASE WHEN status = 'ready' THEN 1 ELSE 0 END, next_attempt_at, created_at LIMIT 1`)
      .get(now);
    if (!item) return;
    database.prepare(`UPDATE torrent_collection_metadata SET status = 'processing', updated_at = ?
      WHERE info_hash = ?`).run(now, item.infoHash);
    try {
      const client = await createFilelistClient(dataDirectory);
      const result = await client.fetchTorrentDetails(item.filelistId);
      if (isShuttingDown()) return;
      const sourceUrl = result.details.sourceUrl || item.sourceUrl;
      if (result.details.poster) await Promise.resolve(cacheImage(result.details.poster)).catch(() => false);
      const metadataResult = persistMetadata(database, item.infoHash, item.filelistId, sourceUrl, result.details);
      const commentsResult = persistComments(database, item.infoHash, item.filelistId, sourceUrl, result.comments, result.commentsTruncated);
      recordLedgerSafely(recordSystemAction, {
        actor: 'system', action: 'filelist.collection_enriched', entityType: 'torrent-collection', entityId: item.infoHash,
        outcome: metadataResult.changed || commentsResult.changed ? 'updated' : 'unchanged',
        reasonCode: 'filelist-details-and-comments-scraped', sourceComponent: 'filelist.metadata-queue',
        ruleId: PARSER_VERSION,
        details: { filelistId: item.filelistId, metadataVersion: metadataResult.version,
          commentsVersion: commentsResult.version, commentsCaptured: commentsResult.capturedCount,
          commentsStored: commentsResult.count, metadataChanged: metadataResult.changed, commentsChanged: commentsResult.changed }
      });
    } catch (error) {
      if (isShuttingDown()) return;
      const attempts = Number(item.attempts || 0) + 1;
      const needsSession = error.status === 401 || (error.status === 503 && /session|connect/i.test(String(error.message || '')));
      const retryMs = Number(error.retryAfterMs)
        || Math.min(24 * 60 * 60_000, 60_000 * (2 ** Math.min(attempts - 1, 8)));
      const nextAttemptAt = needsSession ? '' : new Date(Date.now() + retryMs).toISOString();
      const status = needsSession ? 'needs-session' : 'retry';
      const message = String(error.message || error).replace(/[\r\n]+/g, ' ').slice(0, 500);
      database.prepare(`UPDATE torrent_collection_metadata SET status = ?, attempts = ?, next_attempt_at = ?,
        message = ?, updated_at = ? WHERE info_hash = ?`)
        .run(status, attempts, nextAttemptAt, message, new Date().toISOString(), item.infoHash);
      recordLedgerSafely(recordSystemAction, {
        actor: 'system', action: 'filelist.collection_enrichment_failed', entityType: 'torrent-collection', entityId: item.infoHash,
        outcome: 'failed', reasonCode: needsSession ? 'filelist-session-required' : 'filelist-page-unavailable',
        sourceComponent: 'filelist.metadata-queue', ruleId: PARSER_VERSION,
        details: { filelistId: item.filelistId, status, attempts, httpStatus: Number(error.status) || 0 }
      });
      console.warn(`[filelist] Collection ${item.infoHash}: ${message}${needsSession ? '' : '; retry scheduled.'}`);
    }
  } finally {
    queueRunning = false;
  }
}
