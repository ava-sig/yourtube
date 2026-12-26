#!/usr/bin/env node
// Merge already-staged media on one volume. Files are hard-linked, so staging
// remains available without doubling disk use. No source or destination is deleted.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const values = key => args.flatMap((arg, i) => arg === key && args[i + 1] ? [args[i + 1]] : []);
const root = values('--volume-root')[0];
const destination = values('--destination')[0];
const sources = values('--source');
const apply = args.includes('--apply');
if (!root || !destination || !sources.length) {
  console.error('Usage: node scripts/import-library.js --volume-root PATH --destination PATH --source PATH [--source PATH] [--apply]');
  process.exit(2);
}
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const volume = await fs.realpath(root);
const volumeStat = await fs.stat(volume);
if (volumeStat.dev === (await fs.stat(path.dirname(volume))).dev) {
  throw new Error('Volume root is not a separate mounted filesystem.');
}
const dest = path.resolve(destination);
if (!inside(volume, dest)) throw new Error('Destination must be inside the mounted volume.');
const sourceRoots = [];
for (const source of sources) {
  const resolved = await fs.realpath(source);
  if (!inside(volume, resolved) || inside(resolved, dest) || inside(dest, resolved) || resolved === dest) {
    throw new Error('Sources and destination must be separate directories on the volume.');
  }
  if ((await fs.stat(resolved)).dev !== volumeStat.dev) throw new Error('Source is on another filesystem.');
  sourceRoots.push(resolved);
}
async function ensureDirectory(directory, create) {
  const relative = path.relative(volume, directory);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Path outside volume.');
  let current = volume;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    if (create) await fs.mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const info = await fs.lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== volumeStat.dev) throw new Error('Unsafe directory: ' + current);
  }
}
async function* files(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || /(?:\.part|\.moving|\.tmp)$/.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* files(file);
    else if (entry.isFile()) yield file;
  }
}
async function checksum(file) {
  const before = await fs.stat(file);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const after = await fs.stat(file);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
    throw new Error('File changed while hashing: ' + file);
  }
  return hash.digest('hex');
}
const exists = async file => fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
const emit = record => process.stdout.write(JSON.stringify(record) + '\n');
const hashes = new Map();
const counts = { linked: 0, identical: 0, conflict: 0, planned: 0, errors: 0 };
const destInfo = await exists(dest);
if (destInfo) {
  await ensureDirectory(dest, false);
  for await (const file of files(dest)) hashes.set(await checksum(file), file);
}
for (const source of sourceRoots) {
  for await (const file of files(source)) {
    const relative = path.relative(source, file);
    const target = path.join(dest, relative);
    try {
      const digest = await checksum(file);
      const existing = await exists(target);
      if (existing) {
        await ensureDirectory(path.dirname(target), false);
        if (!existing.isFile() || existing.isSymbolicLink() || await checksum(target) !== digest) {
          counts.conflict++;
          emit({ action: 'conflict', source: file, target, sha256: digest });
          continue;
        }
        counts.identical++;
        hashes.set(digest, target);
        emit({ action: 'identical', source: file, target, sha256: digest });
        continue;
      }
      if (!apply) {
        counts.planned++;
        emit({ action: 'planned', source: file, target, sha256: digest });
        continue;
      }
      await ensureDirectory(path.dirname(target), true);
      const original = hashes.get(digest) || file;
      await fs.link(original, target); // Exclusive creation, same filesystem.
      hashes.set(digest, target);
      counts.linked++;
      emit({ action: 'linked', source: file, target, sha256: digest });
    } catch (error) {
      counts.errors++;
      emit({ action: 'error', source: file, target, error: error.message });
    }
  }
}
emit({ action: 'summary', ...counts, applied: apply });
if (counts.errors || counts.conflict) process.exitCode = 2;
