import { YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS } from './youtube-source-policy.js';

function ensureColumn(database, table, column, definition) {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(item => item.name === column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
export function migrateYouTubeSourceAvailability(database, now = new Date().toISOString()) {
  for (const [column, definition] of [
    ['confidence', "TEXT NOT NULL DEFAULT ''"],
    ['access_method', "TEXT NOT NULL DEFAULT 'public-server'"],
    ['next_check_at', "TEXT NOT NULL DEFAULT ''"],
    ['browser_status', "TEXT NOT NULL DEFAULT 'unknown'"],
    ['browser_reason', "TEXT NOT NULL DEFAULT ''"],
    ['browser_checked_at', "TEXT NOT NULL DEFAULT ''"],
    ['browser_attempts', 'INTEGER NOT NULL DEFAULT 0']
  ]) ensureColumn(database, 'video_source_availability', column, definition);
  ensureColumn(database, 'video_source_availability_events', 'access_method', "TEXT NOT NULL DEFAULT 'public-server'");
  ensureColumn(database, 'video_source_availability_events', 'confidence', "TEXT NOT NULL DEFAULT ''");
  database.prepare(`UPDATE video_source_availability SET
    confidence = CASE WHEN status = 'unavailable' THEN 'uncertain' WHEN status IN ('private', 'removed') THEN 'explicit' ELSE 'observed' END
    WHERE confidence = ''`).run();
  const missingCooldowns = database.prepare(`SELECT video_id AS videoId, last_checked_at AS lastCheckedAt
    FROM video_source_availability WHERE status = 'unavailable' AND next_check_at = ''`).all();
  const saveCooldown = database.prepare('UPDATE video_source_availability SET next_check_at = ? WHERE video_id = ?');
  for (const row of missingCooldowns) {
    const checkedAt = Date.parse(row.lastCheckedAt);
    const fallbackAt = Date.parse(now);
    const baseAt = Number.isFinite(checkedAt) ? checkedAt : fallbackAt;
    if (Number.isFinite(baseAt)) saveCooldown.run(new Date(baseAt + YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS).toISOString(), row.videoId);
  }
  database.prepare(`UPDATE video_source_rechecks SET status = 'queued', updated_at = ?,
    message = 'Recheck resumed after server restart.' WHERE status = 'running'`).run(now);
}
