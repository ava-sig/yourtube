import { setPriority } from 'node:os';
import { openDatabase } from './database/connection.js';
import { processPanopticonBatch } from './database/shorts-wallpaper-metadata.js';

try { setPriority(0, 10); } catch {}
const database = openDatabase(process.argv[2]);
database.exec('PRAGMA busy_timeout = 100');
let stopping = false;
let timer;
function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  database.close();
  if (process.connected) process.disconnect();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.once('disconnect', stop);
function tick() {
  if (stopping) return;
  try {
    const count = processPanopticonBatch(database);
    if (count && process.connected) process.send({ type: 'updated', count });
  } catch (error) {
    if (!String(error.message).includes('locked') && process.connected) {
      process.send({ type: 'error', message: error.message });
    }
  }
  timer = setTimeout(tick, 15_000);
}
timer = setTimeout(tick, 15_000);
