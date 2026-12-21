import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { activityBubbleFor, readActivityBubbles } from '../lib/activity-bubbles.js';
import { isDeferredXShort } from '../lib/shorts-deferred.js';

test('activity maps only meaningful transitions and includes media identity', () => {
  const row = { eventId: 7, videoId: 'abcdefghijk', title: 'A Short', kind: 'short', provider: 'x', detailsJson: '{}' };
  assert.deepEqual(activityBubbleFor({ ...row, action: 'download.status_changed', outcome: 'downloading' }),
    { id: 7, label: 'Downloading Short', provider: 'x', videoId: 'abcdefghijk', title: 'A Short', kind: 'short' });
  assert.equal(activityBubbleFor({ ...row, action: 'download.status_changed', outcome: 'paused' }), null);
  assert.equal(activityBubbleFor({ eventId: 8, action: 'acquisition.job.started', detailsJson: '{"provider":"yahoo"}' }).label,
    'Looking for Yahoo Finance videos');
});

test('activity cursor starts at the latest event and returns subsequent titled events', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE system_action_ledger(event_id INTEGER PRIMARY KEY, occurred_at TEXT, action TEXT, outcome TEXT, details_json TEXT, entity_type TEXT, entity_id TEXT);
      CREATE TABLE videos(video_id TEXT PRIMARY KEY, title TEXT, kind TEXT);
      CREATE TABLE external_media_sources(video_id TEXT PRIMARY KEY, provider TEXT);
      CREATE TABLE torrent_media_sources(video_id TEXT PRIMARY KEY);
      INSERT INTO videos VALUES ('abcdefghijk', 'Example', 'video');`);
    assert.deepEqual(readActivityBubbles(db, null), { cursor: 0, events: [] });
    db.prepare('INSERT INTO system_action_ledger VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(1, new Date().toISOString(), 'activity.comments_started', '', '{}', 'video', 'abcdefghijk');
    const batch = readActivityBubbles(db, 0);
    assert.equal(batch.cursor, 1);
    assert.equal(batch.events[0].title, 'Example');
    assert.equal(batch.events[0].label, 'Getting comments');
    assert.deepEqual(readActivityBubbles(db, 1), { cursor: 1, events: [] });
    assert.deepEqual(readActivityBubbles(db, 99), { cursor: 1, events: [], reset: true });
    const insert = db.prepare('INSERT INTO system_action_ledger VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (let id = 2; id < 75; id++) insert.run(id, new Date().toISOString(), 'download.status_changed', 'ready', '{}', 'video', 'abcdefghijk');
    assert.equal(readActivityBubbles(db, 0).events[0].id, 1);
  } finally { db.close(); }
});

test('only unavailable X videos are deferred and ready copies return to the feed', () => {
  const reason = 'X did not expose a downloadable video for this post on the latest request. Automatic retries are paused.';
  assert.equal(isDeferredXShort('x', 'paused', reason), true);
  assert.equal(isDeferredXShort('x', 'queued', reason), true);
  assert.equal(isDeferredXShort('x', 'ready', reason), false);
  assert.equal(isDeferredXShort('youtube', 'paused', reason), false);
  assert.equal(isDeferredXShort('x', 'paused', 'User paused this download'), false);
});
