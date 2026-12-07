import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDirectory = path.resolve(process.env.YOURTUBE_DATA_DIR || path.join(root, 'data'));
const isRepositoryData = dataDirectory === path.resolve(root, 'data');
const databasePath = path.join(dataDirectory, isRepositoryData ? 'yourtube.runtime.sqlite' : 'yourtube.sqlite');
const applyChanges = process.argv.includes('--apply');

if (!existsSync(databasePath)) {
  console.error(`YourTube database not found: ${databasePath}`);
  process.exit(1);
}

const database = new DatabaseSync(databasePath);
database.exec('PRAGMA busy_timeout = 5000;');

function canonicalYahooPage(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.hostname !== 'finance.yahoo.com'
      || !/^\/videos?\/.+\d(?:-[a-z]+)?\.html$/i.test(url.pathname)) return String(value || '');
    if (url.searchParams.get('format')?.toLowerCase() === 'embed') url.searchParams.delete('format');
    return url.href;
  } catch {
    return String(value || '');
  }
}

function isLegacyYahooStream(value, sourceId) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && url.hostname === 'video.media.yql.yahoo.com'
      && /^\/v1\/video\/sapi\/hlsstreams\/[\da-f-]{36}\.m3u8$/i.test(url.pathname)
      && url.pathname.toLowerCase().endsWith(`/${String(sourceId || '').toLowerCase()}.m3u8`);
  } catch {
    return false;
  }
}

const sources = database.prepare(`SELECT x.video_id AS videoId, x.source_id AS sourceId,
    x.source_url AS sourceUrl, v.url AS videoUrl, vm.metadata_json AS metadataJson
  FROM external_media_sources x
  JOIN videos v ON v.video_id = x.video_id
  LEFT JOIN video_metadata vm ON vm.video_id = x.video_id
  WHERE lower(x.provider) = 'yahoo'`).all();
const sourceByVideoId = new Map(sources.map(row => [row.videoId, row]));

const repairs = [];
for (const row of sources) {
  let metadata = {};
  try { metadata = JSON.parse(row.metadataJson || '{}'); } catch {}
  const sourceUrl = canonicalYahooPage(row.sourceUrl);
  const videoUrl = canonicalYahooPage(row.videoUrl);
  const metadataSourceUrl = canonicalYahooPage(metadata.sourceUrl);
  const metadataUrl = canonicalYahooPage(metadata.url);
  const removeStreamLocator = isLegacyYahooStream(metadata.sourceContentUrl, row.sourceId);
  const originalMetadataSourceUrl = metadata.sourceUrl || '';
  const originalMetadataUrl = metadata.url || '';
  const changed = sourceUrl !== row.sourceUrl || videoUrl !== row.videoUrl
    || metadataSourceUrl !== originalMetadataSourceUrl || metadataUrl !== originalMetadataUrl
    || removeStreamLocator;
  if (!changed) continue;
  if (metadataSourceUrl !== originalMetadataSourceUrl) metadata.sourceUrl = metadataSourceUrl;
  if (metadataUrl !== originalMetadataUrl) metadata.url = metadataUrl;
  if (removeStreamLocator) delete metadata.sourceContentUrl;
  repairs.push({
    videoId: row.videoId,
    sourceUrlChanged: sourceUrl !== row.sourceUrl,
    videoUrlChanged: videoUrl !== row.videoUrl,
    metadataSourceUrlChanged: metadataSourceUrl !== originalMetadataSourceUrl,
    metadataUrlChanged: metadataUrl !== originalMetadataUrl,
    removedLegacyStreamLocator: removeStreamLocator,
    sourceUrl,
    videoUrl,
    metadataJson: JSON.stringify(metadata)
  });
}

const normalizedPageCount = repairs.filter(item => item.sourceUrlChanged || item.videoUrlChanged
  || item.metadataSourceUrlChanged || item.metadataUrlChanged).length;
const removedStreamCount = repairs.filter(item => item.removedLegacyStreamLocator).length;
console.log(`Yahoo source repair: ${sources.length} records scanned; ${repairs.length} records need repair.`);
console.log(`  Embed-page URLs to normalize: ${normalizedPageCount}`);
console.log(`  Expiring legacy HLS locators to remove: ${removedStreamCount}`);
if (!applyChanges) {
  console.log('Dry run only. Re-run with --apply to update the database and append ledger entries.');
  database.close();
  process.exit(0);
}
if (!repairs.length) {
  console.log('No changes required.');
  database.close();
  process.exit(0);
}

const now = new Date().toISOString();
const updateSource = database.prepare(`UPDATE external_media_sources SET source_url = ?, updated_at = ?
  WHERE video_id = ? AND provider = 'yahoo'`);
const updateVideo = database.prepare('UPDATE videos SET url = ? WHERE video_id = ?');
const updateMetadata = database.prepare('UPDATE video_metadata SET metadata_json = ?, updated_at = ? WHERE video_id = ?');
const updateProvenance = database.prepare(`UPDATE video_provenance SET source_url = ?
  WHERE video_id = ? AND source_type = 'external' AND source_url = ?`);
const insertLedger = database.prepare(`INSERT INTO system_action_ledger
  (occurred_at, actor, action, entity_type, entity_id, outcome, reason_code, source_component, rule_id, evidence, details_json)
  VALUES (?, 'system', 'yahoo.source_url_repaired', 'video', ?, 'updated', 'legacy-yahoo-url',
    'yahoo-source-repair', 'yahoo-canonical-page-v1', ?, ?)`);

database.exec('BEGIN IMMEDIATE');
try {
  for (const item of repairs) {
    const oldSourceUrl = sourceByVideoId.get(item.videoId)?.sourceUrl || '';
    updateSource.run(item.sourceUrl, now, item.videoId);
    updateVideo.run(item.videoUrl, item.videoId);
    updateMetadata.run(item.metadataJson, now, item.videoId);
    if (oldSourceUrl !== item.sourceUrl) updateProvenance.run(item.sourceUrl, item.videoId, oldSourceUrl);
    insertLedger.run(now, item.videoId,
      'Normalized Yahoo embed-page URL and/or removed an expiring legacy HLS locator.',
      JSON.stringify({
        sourceUrlNormalized: item.sourceUrlChanged,
        videoUrlNormalized: item.videoUrlChanged,
        metadataSourceUrlNormalized: item.metadataSourceUrlChanged,
        metadataUrlNormalized: item.metadataUrlChanged,
        legacyStreamLocatorRemoved: item.removedLegacyStreamLocator
      }));
  }
  database.exec('COMMIT');
} catch (error) {
  try { database.exec('ROLLBACK'); } catch {}
  database.close();
  throw error;
}

console.log(`Applied ${repairs.length} Yahoo source repairs and recorded ${repairs.length} ledger events.`);
console.log('No downloads were queued or restarted.');
database.close();
