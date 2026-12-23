import { parentPort, workerData } from 'node:worker_threads';
import { openDatabase } from './database/connection.js';
import { backfillShortsWallpaperBatch } from './database/shorts-wallpaper-metadata.js';

// Panopticon keeps only the small display fields from extractor documents.
// Run historical projection work away from the HTTP event loop.
const database = openDatabase(workerData.databasePath);
try {
  let total = 0;
  for (;;) {
    const count = backfillShortsWallpaperBatch(database, 32);
    total += count;
    if (!count) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  parentPort.postMessage({ type: 'complete', total });
} finally {
  database.close();
}
