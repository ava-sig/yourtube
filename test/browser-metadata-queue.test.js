import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { selectDueBrowserMetadataJobs } from '../lib/browser-metadata-queue.js';

test('due retries compete with new work without admitting future or unsupported jobs', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE videos(video_id, title);
    CREATE TABLE external_media_sources(video_id, provider, source_id);
    CREATE TABLE browser_metadata_capture_queue(video_id, provider, objective,
      source_url, status, next_attempt_at, updated_at);
    INSERT INTO videos VALUES ('new','New'),('retry','Retry'),('future','Future'),('other','Other');
    INSERT INTO external_media_sources VALUES ('new','x','1'),('retry','x','2'),
      ('future','x','3'),('other','yahoo','4');
    INSERT INTO browser_metadata_capture_queue VALUES
      ('new','x','replies','','queued','','2026-12-23T12:00:00Z'),
      ('retry','x','replies','','retry','2026-12-23T11:00:00Z','2026-12-23T09:00:00Z'),
      ('future','x','replies','','retry','2026-12-24T11:00:00Z','2026-12-23T09:00:00Z'),
      ('other','yahoo','replies','','queued','','2026-12-23T08:00:00Z');`);
  const jobs = selectDueBrowserMetadataJobs(db, [{ provider: 'x', objective: 'replies' }], '2026-12-23T13:00:00Z');
  assert.deepEqual(jobs.map(job => job.videoId), ['retry', 'new']);
  assert.equal(jobs[0].queuedAt, '2026-12-23T11:00:00Z');
  assert.equal(jobs[0].requestedAt, '2026-12-23T09:00:00Z');
  assert.deepEqual(selectDueBrowserMetadataJobs(db, [], '2026-12-23T13:00:00Z'), []);
  db.close();
});
