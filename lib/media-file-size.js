import { stat } from 'node:fs/promises';

// Prefer the file actually being verified, including files on secondary volumes.
export async function mediaFileBytes(filePath, fallback = async () => 0) {
  if (filePath) {
    try {
      const info = await stat(filePath);
      if (info.isFile()) return info.size;
    } catch {}
  }
  return fallback();
}
