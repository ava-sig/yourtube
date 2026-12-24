import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureCoreDatabaseSchema } from '../lib/database/schema.js';
import { listRecentAcquisitions, listAvailableRecentAcquisitions } from '../lib/database/repositories/download-library.js';
import { ensureMediaIntegrityHistorySchema, getMediaFingerprint, rememberMediaFingerprint,
  assertMediaFingerprint, migrateMediaIntegrityHistory, torrentFileFingerprint, isVerifiedMediaRepresentation,
  rememberVerifiedRepresentation } from '../lib/media-integrity-history.js';

const first = '2026-01-02T03:04:05.000Z';
const later = '2026-12-02T03:04:05.000Z';
const hash = 'a'.repeat(64);
const other = 'b'.repeat(64);
function fixture() {
  const db = new DatabaseSync(':memory:');
  ensureMediaIntegrityHistorySchema(db);
  db.exec(`CREATE TABLE downloads (video_id TEXT PRIMARY KEY, integrity_status TEXT, integrity_checksum TEXT,
    integrity_checked_at TEXT, acquired_at TEXT);
    CREATE TABLE torrent_media_sources (video_id TEXT PRIMARY KEY, info_hash TEXT, torrent_path TEXT, file_size_bytes INTEGER);`);
  return db;
}

test('moves and redownloads retain the first check and reject different bytes', () => {
  const db = fixture();
  try {
    rememberMediaFingerprint(db, 'video', { checkedAt: first, sha256: hash });
    assert.equal(rememberMediaFingerprint(db, 'video', { checkedAt: later, sha256: hash }), first);
    assert.throws(() => rememberMediaFingerprint(db, 'video', { checkedAt: later, sha256: other }), /fingerprint/);
    assert.equal(getMediaFingerprint(db, 'video').sha256, hash);
  } finally { db.close(); }
});

test('a remux can match verified streams without replacing the first file checksum', () => {
  const db = fixture();
  try {
    rememberVerifiedRepresentation(db, 'video', { checkedAt: first, sha256: hash, streamFingerprint: 'streams-1' });
    assert.equal(rememberVerifiedRepresentation(db, 'video', { checkedAt: later, sha256: other, streamFingerprint: 'streams-1' }), 'stream-match');
    assert.equal(getMediaFingerprint(db, 'video').sha256, hash);
    assert.equal(getMediaFingerprint(db, 'video').firstCheckedAt, first);
    assert.equal(isVerifiedMediaRepresentation(db, 'video', other), true);
    assert.throws(() => rememberVerifiedRepresentation(db, 'video', { checkedAt: later, sha256: 'c'.repeat(64),
      streamFingerprint: 'different', freshSource: true }), /paused for review/);
  } finally { db.close(); }
});

test('legacy source redownload is recorded separately and cannot bless arbitrary local changes', () => {
  const db = fixture();
  try {
    rememberMediaFingerprint(db, 'video', { checkedAt: first, sha256: hash });
    assert.throws(() => rememberVerifiedRepresentation(db, 'video', { checkedAt: later, sha256: other, streamFingerprint: 'streams-2' }), /fingerprint|representation/);
    assert.equal(rememberVerifiedRepresentation(db, 'video', { checkedAt: later, sha256: other,
      streamFingerprint: 'streams-2', freshSource: true }), 'source-redownload-unmatched');
    assert.equal(getMediaFingerprint(db, 'video').sha256, hash);
    assert.equal(getMediaFingerprint(db, 'video').firstCheckedAt, first);
    assert.equal(rememberVerifiedRepresentation(db, 'video', { checkedAt: later, sha256: 'c'.repeat(64),
      streamFingerprint: 'streams-2' }), 'source-redownload-stream-match');
    assert.throws(() => rememberVerifiedRepresentation(db, 'video', { checkedAt: later, sha256: 'd'.repeat(64),
      streamFingerprint: 'different', freshSource: true }), /paused for review/);
  } finally { db.close(); }
});

test('torrent proof can be extended with a matching verified copy checksum', () => {
  const db = fixture();
  try {
    const proof = torrentFileFingerprint('c'.repeat(40), 'Season/episode.mkv', 123);
    rememberMediaFingerprint(db, 'video', { checkedAt: first, torrentFingerprint: proof });
    assert.throws(() => assertMediaFingerprint(db, 'video', { sha256: hash }), /fingerprint/);
    rememberMediaFingerprint(db, 'video', { checkedAt: later, sha256: hash, torrentFingerprint: proof });
    assert.equal(getMediaFingerprint(db, 'video').firstCheckedAt, first);
    assertMediaFingerprint(db, 'video', { sha256: hash });
  } finally { db.close(); }
});

test('single-file torrents retain a usable proof without a path', () => {
  const db = fixture();
  try {
    const proof = torrentFileFingerprint('c'.repeat(40), '', 123);
    assert.ok(proof);
    assert.equal(torrentFileFingerprint('c'.repeat(40), null, 123), '');
    assert.equal(rememberMediaFingerprint(db, 'single', { checkedAt: first, torrentFingerprint: proof }), first);
    assert.equal(rememberMediaFingerprint(db, 'single', { checkedAt: later, torrentFingerprint: proof }), first);
  } finally { db.close(); }
});

test('targeted migration prefers verification evidence over a copied file timestamp', () => {
  const db = fixture();
  try {
    const copiedMtime = '2020-01-01T00:00:00.000Z';
    const insert = db.prepare('INSERT INTO downloads VALUES (?, ?, ?, ?, ?)');
    insert.run('one', 'verified', hash, first, copiedMtime);
    insert.run('two', 'verified', other, later, copiedMtime);
    migrateMediaIntegrityHistory(db, { videoId: 'one' });
    assert.equal(getMediaFingerprint(db, 'one').firstCheckedAt, first);
    assert.equal(getMediaFingerprint(db, 'two'), null);
    assert.equal(db.prepare("SELECT acquired_at FROM downloads WHERE video_id = 'two'").get().acquired_at, copiedMtime);
  } finally { db.close(); }
});

test('migration restores the earliest recorded evidence and is idempotent', () => {
  const db = fixture();
  try {
    db.prepare('INSERT INTO downloads VALUES (?, ?, ?, ?, ?)').run('video', 'verified', other, later, later);
    db.prepare(`INSERT INTO media_acquisition_events (video_id, acquired_at, file_checksum, file_identity)
      VALUES (?, ?, ?, ?)`).run('video', first, hash, 'event');
    migrateMediaIntegrityHistory(db);
    migrateMediaIntegrityHistory(db);
    assert.equal(getMediaFingerprint(db, 'video').firstCheckedAt, first);
    assert.equal(getMediaFingerprint(db, 'video').sha256, hash);
    assert.equal(db.prepare('SELECT acquired_at FROM downloads').get().acquired_at, first);
  } finally { db.close(); }
});

test('recent downloads use acquisition events without changing the first verified time', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
      VALUES ('abcdefghijk', '', 'Example', '', '', '', '', '', 'video', '', '', 0, ?, ?)` ).run(first, first);
    db.prepare("INSERT INTO downloads (video_id, status, acquired_at, updated_at) VALUES ('abcdefghijk', 'ready', ?, ?)").run(first, later);
    db.prepare(`INSERT INTO media_acquisition_events (video_id, acquired_at, file_identity, is_redownload)
      VALUES ('abcdefghijk', ?, 'new-copy', 1)`).run(later);
    const [row] = listRecentAcquisitions(db, '2026-11-01T00:00:00.000Z', 'videos');
    assert.equal(row.acquiredAt, first);
    assert.equal(row.lastAcquiredAt, later);
  } finally { db.close(); }
});

test('recent downloads continue past unavailable copies to fill visible slots', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureCoreDatabaseSchema(db);
    const video = db.prepare(`INSERT INTO videos (video_id, url, title, channel, thumbnail, avatar, duration, meta, kind, section, topic, position, first_seen, last_seen)
      VALUES (?, '', '', '', '', '', '', '', 'video', '', '', 0, ?, ?)`);
    const download = db.prepare("INSERT INTO downloads (video_id, status, acquired_at, updated_at) VALUES (?, 'ready', ?, ?)");
    for (let i = 0; i < 65; i++) {
      const id = `video-${String(i).padStart(2, '0')}`;
      const time = i < 50 ? later : first;
      video.run(id, time, time);
      download.run(id, time, time);
    }
    const rows = listAvailableRecentAcquisitions(db, '2026-01-01', 'videos', row => Number(row.id.slice(6)) >= 50);
    assert.equal(rows.length, 12);
    assert.ok(rows.every(row => Number(row.id.slice(6)) >= 50));
  } finally { db.close(); }
});
