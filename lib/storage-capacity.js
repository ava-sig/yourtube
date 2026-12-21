import { statfs, stat, mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_STORAGE_RESERVE_BYTES = 256 * 1024 * 1024;
export const isStorageFullError = error => error?.code === 'ENOSPC' || error?.code === 'EDQUOT'
  || /\bENOSPC\b|no space left on device|disk (?:is )?full|quota exceeded/i.test(String(error?.message || error || ''));

export function isWithinStorageRoot(root, file) {
  if (!root || !file) return false;
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// A configured directory may not exist yet. Inspect its nearest existing parent.
export async function storageFreeBytes(directory, { statfsImpl = statfs, statImpl = stat } = {}) {
  let current = path.resolve(directory);
  for (;;) {
    try {
      const info = await statImpl(current);
      if (!info.isDirectory()) return null;
      const fs = await statfsImpl(current, { bigint: true });
      const bytes = fs.bavail * fs.bsize;
      return Number(bytes > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : bytes);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

export function createStorageCapacityMonitor({ reserveBytes = DEFAULT_STORAGE_RESERVE_BYTES,
  getFreeBytes = storageFreeBytes, onChange = () => {}, now = Date.now } = {}) {
  let state = { full: false, path: '', freeBytes: null, changedAt: '', reason: '' };
  let lastWriteFailure = 0;
  let revision = 0;
  function change(full, directory, freeBytes, reason) {
    const changed = state.full !== full || (full && state.path !== directory);
    state = { ...state, full, path: directory || state.path, freeBytes, reason,
      ...(changed ? { changedAt: new Date(now()).toISOString(), revision: ++revision } : {}) };
    if (changed) onChange({ ...state });
    return { ...state };
  }
  return {
    get state() { return { ...state }; },
    reserveBytes,
    markFull(directory) {
      lastWriteFailure = now();
      return change(true, directory, state.freeBytes, 'write-failed');
    },
    unavailable() {
      if (!state.full) return { ...state };
      lastWriteFailure = 0;
      return change(false, '', null, 'volume-unavailable');
    },
    async check(directory) {
      if (!directory) return { ...state };
      const free = await getFreeBytes(directory);
      // An unavailable volume cannot prove that a previously full one recovered.
      if (free === null) return { ...state };
      if (free < reserveBytes) return change(true, directory, free, 'low-space');
      // Allow a failed writer to settle before reporting recovery.
      if (state.full && state.path === directory && now() - lastWriteFailure < 30_000 && lastWriteFailure) {
        return { ...state, freeBytes: free };
      }
      return change(false, directory, free, 'space-available');
    }
  };
}

// Publish complete images only. If the external write fails, retry on the
// computer without leaving a truncated file in the cache.
export async function writeStorageAsset(destination, localDestination, bytes, {
  onFull = () => {}, write = writeFile, move = rename, remove = unlink
} = {}) {
  async function install(target) {
    const temporary = `${target}.partial-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      await mkdir(path.dirname(target), { recursive: true });
      await write(temporary, bytes);
      await move(temporary, target);
    } finally { await remove(temporary).catch(() => {}); }
  }
  try { await install(destination); }
  catch (error) {
    if (destination === localDestination || !isStorageFullError(error)) throw error;
    onFull(error);
    await install(localDestination);
  }
}
