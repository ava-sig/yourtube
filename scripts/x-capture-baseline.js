import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeCaptureMetrics, summarizeCaptureWindow } from '../lib/x-capture-metrics.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
try { process.loadEnvFile(path.join(root, '.env')); } catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const args = process.argv.slice(2);
const [mode, baselinePath] = args;
if (!['--mark', '--compare'].includes(mode) || !baselinePath || args.length !== 2) {
  throw new Error('Usage: node scripts/x-capture-baseline.js --mark|--compare <baseline.json>');
}
const data = path.resolve(process.env.YOURTUBE_DATA_DIR || path.join(root, 'data'));
const dbName = data === path.join(root, 'data') ? 'yourtube.runtime.sqlite' : 'yourtube.sqlite';
const db = new DatabaseSync(path.join(data, dbName), { readOnly: true });
const capturedAt = new Date().toISOString();
const parse = value => { try { return JSON.parse(value || '{}'); } catch { return {}; } };
function captures(where, params, limit = '') {
  return db.prepare(`SELECT capture_id AS captureId, run_id AS runId, started_at AS startedAt,
    finished_at AS finishedAt, outcome, metrics_json AS metricsJson FROM browser_capture_audit
    WHERE provider = 'x' AND objective = 'replies' ${where} ORDER BY started_at DESC, capture_id DESC ${limit}`)
    .all(...params).map(({ metricsJson, ...row }) => ({ ...row, metrics: parse(metricsJson) }));
}
function summarize(rows) {
  const outcomes = {};
  for (const row of rows) outcomes[row.outcome] = (outcomes[row.outcome] || 0) + 1;
  return { ...summarizeCaptureMetrics(rows), outcomes,
    attemptsWithReportedMetrics: rows.filter(row => Object.keys(row.metrics).length > 0).length };
}
try {
  db.exec('BEGIN');
  const queue = db.prepare(`SELECT status, count(*) AS count FROM browser_metadata_capture_queue
    WHERE provider = 'x' AND objective = 'replies' GROUP BY status ORDER BY status`).all();
  const feeds = db.prepare(`SELECT status, count(*) AS count FROM media_comment_feeds
    WHERE provider = 'x' GROUP BY status ORDER BY status`).all();
  const stubs = db.prepare("SELECT count(*) AS count FROM external_media_sources WHERE provider = 'x'").get().count;
  let result;
  if (mode === '--mark') {
    const recent = captures('', [], 'LIMIT 10');
    result = { schemaVersion: 1, capturedAt, scope: 'X reply capture attempts',
      library: { xStubs: stubs, queue, feeds }, recentTotals: summarize(recent), recentAttempts: recent };
  } else {
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
    if (baseline.schemaVersion !== 1 || !Number.isFinite(Date.parse(baseline.capturedAt))) throw new Error('Invalid baseline.');
    const rows = captures('AND started_at > ?', [baseline.capturedAt]);
    result = { baselineAt: baseline.capturedAt, comparedAt: capturedAt,
      baselineRecentTotals: baseline.recentTotals, sinceBaseline: summarize(rows),
      comparison: {
        baselineAtMark: summarizeCaptureWindow(baseline.recentAttempts || []),
        sinceBaseline: summarizeCaptureWindow(rows),
        latestMatchingWindow: summarizeCaptureWindow(rows.slice(0, (baseline.recentAttempts || []).length || 10))
      },
      interpretation: 'The mark is a point-in-time snapshot. Later attempts may still be partial or interrupted. Metrics count reported checkpoints; missing work is unknown.',
      libraryNow: { xStubs: stubs, queue, feeds } };
  }
  db.exec('COMMIT');
  const json = JSON.stringify(result, null, 2) + '\n';
  if (mode === '--mark') writeFileSync(baselinePath, json, { flag: 'wx' });
  process.stdout.write(json);
} finally { db.close(); }
