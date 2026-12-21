// Only these transitions are suitable for the transient activity surface.
export function activityBubbleFor(row) {
  let details = {};
  try { details = JSON.parse(row.detailsJson || '{}'); } catch {}
  if (!details || typeof details !== 'object') details = {};
  if (row.action === 'acquisition.job.started') {
    const provider = details.provider;
    const label = { x: 'Looking for X videos', yahoo: 'Looking for Yahoo Finance videos', youtube: 'Looking for YouTube videos' }[provider];
    return label ? { id: row.eventId, label, provider, videoId: '', title: '', kind: '' } : null;
  }
  if (!row.videoId || !/^[A-Za-z0-9_-]{11}$/.test(row.videoId)) return null;
  const provider = row.provider || details.provider || 'youtube';
  let label = '';
  if (row.action === 'download.status_changed' && row.outcome === 'downloading') {
    label = row.kind === 'short' ? 'Downloading Short' : 'Downloading video';
  } else if (row.action === 'activity.comments_started' || (row.action === 'metadata.capture_started' && details.objective === 'replies')) {
    label = 'Getting comments';
  } else if (row.action === 'activity.avatars_started') {
    label = 'Getting avatars';
  }
  if (!label) return null;
  return { id: row.eventId, label, provider, videoId: row.videoId, title: row.title || 'Untitled video', kind: row.kind || 'video' };
}

export function readActivityBubbles(database, after) {
  const latest = Number(database.prepare('SELECT COALESCE(MAX(event_id), 0) AS id FROM system_action_ledger').get().id);
  if (after === null) return { cursor: latest, events: [] };
  // Avoid replaying an old backlog after a tab resumes or a database is replaced.
  if (after > latest) return { cursor: latest, events: [], reset: true };
  const since = new Date(Date.now() - 10_000).toISOString();
  const rows = database.prepare(`SELECT l.event_id AS eventId, l.action, l.outcome, l.details_json AS detailsJson,
      v.video_id AS videoId, v.title, v.kind,
      COALESCE(x.provider, CASE WHEN t.video_id IS NOT NULL THEN 'torrent' END) AS provider
    FROM system_action_ledger l
    LEFT JOIN videos v ON l.entity_type = 'video' AND v.video_id = l.entity_id
    LEFT JOIN external_media_sources x ON x.video_id = v.video_id
    LEFT JOIN torrent_media_sources t ON t.video_id = v.video_id
    WHERE l.event_id > ? AND l.event_id <= ? AND l.occurred_at >= ?
      AND (l.action IN ('acquisition.job.started', 'activity.comments_started', 'activity.avatars_started')
        OR (l.action = 'download.status_changed' AND l.outcome = 'downloading')
        OR (l.action = 'metadata.capture_started' AND json_extract(l.details_json, '$.objective') = 'replies'))
    ORDER BY l.event_id DESC LIMIT 50`).all(after, latest, since);
  return { cursor: latest, events: rows.reverse().map(activityBubbleFor).filter(Boolean) };
}
