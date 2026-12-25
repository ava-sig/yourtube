// All dates in the chart are UTC week starts. Playback is attributed to the
// session's start week; missing historical timing is never estimated.
export function getHistoryInsights(database, { now = Date.now(), availableFiles = [], storageLocations = [] } = {}) {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7) - 77);
  const weeks = Array.from({ length: 12 }, (_, index) => {
    const date = new Date(start.getTime() + index * 7 * 86400000);
    return { week: date.toISOString().slice(0, 10), playbackMs: 0, acquisitions: 0, stubs: 0 };
  });
  const byWeek = new Map(weeks.map(week => [week.week, week]));
  const weekSql = column => `date(${column}, 'weekday 0', '-6 days')`;
  for (const [table, column, value, field] of [
    ['playback_sessions', 'started_at', 'SUM(playback_ms)', 'playbackMs'],
    ['media_acquisition_events', 'acquired_at', 'COUNT(*)', 'acquisitions'],
    ['videos', 'first_seen', 'COUNT(*)', 'stubs']
  ]) {
    const rows = database.prepare(`SELECT ${weekSql(column)} AS week, ${value} AS total
      FROM ${table} WHERE ${column} >= ? GROUP BY week`).all(start.toISOString().slice(0, 10));
    for (const row of rows) if (byWeek.has(row.week)) byWeek.get(row.week)[field] = Number(row.total) || 0;
  }
  const coverage = database.prepare(`SELECT COUNT(*) AS viewedVideos,
    COALESCE(SUM(view_count), 0) AS views,
    COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM playback_sessions p
      WHERE p.video_id = w.video_id AND p.playback_ms > 0) THEN 1 ELSE 0 END), 0) AS timedVideos
    FROM video_views w WHERE view_count > 0`).get();
  const sessions = database.prepare(`SELECT COUNT(*) AS sessions,
    COUNT(DISTINCT CASE WHEN playback_ms > 0 THEN date(started_at) END) AS activeDays,
    COALESCE(MAX(playback_ms), 0) AS longestMs FROM playback_sessions`).get();
  const sources = database.prepare(`SELECT COALESCE(NULLIF(e.provider, ''),
    CASE WHEN t.video_id IS NOT NULL THEN 'torrent'
      WHEN v.video_id IS NULL THEN 'unknown' ELSE 'youtube-or-local' END) AS provider,
    COUNT(*) AS sessions, COUNT(DISTINCT p.video_id) AS videos, SUM(p.playback_ms) AS playbackMs
    FROM playback_sessions p LEFT JOIN videos v ON v.video_id = p.video_id
    LEFT JOIN external_media_sources e ON e.video_id = p.video_id
    LEFT JOIN torrent_media_sources t ON t.video_id = p.video_id
    GROUP BY 1 ORDER BY playbackMs DESC`).all();
  const channels = database.prepare(`SELECT v.channel, SUM(p.playback_ms) AS playbackMs,
    COUNT(DISTINCT p.video_id) AS videos FROM playback_sessions p JOIN videos v ON v.video_id = p.video_id
    WHERE trim(v.channel) <> '' GROUP BY v.channel ORDER BY playbackMs DESC LIMIT 5`).all();
  const ready = database.prepare(`SELECT video_id AS id, integrity_status AS integrityStatus
    FROM downloads WHERE status = 'ready'`).all();
  const readyById = new Map(ready.map(row => [row.id, row.integrityStatus]));
  const availableIds = new Set(availableFiles.map(file => file.id));
  const verified = [...availableIds].filter(id => ['verified', 'torrent-verified'].includes(readyById.get(id))).length;
  const containerChecked = [...availableIds].filter(id => readyById.get(id) === 'container-checked').length;
  return {
    weeks, sources, channels, storageLocations,
    coverage: { ...coverage, untimedVideos: Number(coverage.viewedVideos) - Number(coverage.timedVideos) },
    sessions,
    health: { available: availableIds.size, verified, containerChecked, readyButUnavailable: ready.filter(row => !availableIds.has(row.id)).length,
      savedStubs: Number(database.prepare('SELECT COUNT(*) AS n FROM videos').get().n) || 0 }
  };
}
