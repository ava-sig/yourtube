import { DatabaseSync } from 'node:sqlite';

export function openDatabase(databasePath) {
  const database = new DatabaseSync(databasePath);
  database.exec('PRAGMA busy_timeout = 5000;');
  return database;
}
