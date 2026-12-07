import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';

const FRONTEND_ASSETS = new Map([
  ['/styles/home.css', ['styles/home.css', 'text/css; charset=utf-8']],
  ['/styles/mini-player.css', ['styles/mini-player.css', 'text/css; charset=utf-8']],
  ['/design-system.css', ['design-system.css', 'text/css; charset=utf-8']],
  ['/js/home-app.js', ['js/home-app.js', 'text/javascript; charset=utf-8']],
  ['/js/home-tooltips.js', ['js/home-tooltips.js', 'text/javascript; charset=utf-8']],
  ['/js/player-app.js', ['js/player-app.js', 'text/javascript; charset=utf-8']]
]);
const assetVersionCache = new Map();

async function frontendAssetVersion(publicDirectory, pathname) {
  const asset = FRONTEND_ASSETS.get(pathname);
  if (!asset || !asset[1].startsWith('text/css')) return '';

  const filePath = path.join(publicDirectory, asset[0]);
  const info = await stat(filePath);
  const cacheKey = `${info.mtimeMs}:${info.size}`;
  const cached = assetVersionCache.get(filePath);
  if (cached?.cacheKey === cacheKey) return cached.version;

  const bytes = await readFile(filePath);
  const version = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  assetVersionCache.set(filePath, { cacheKey, version });
  return version;
}

export async function versionFrontendDocument(html, publicDirectory) {
  let versioned = html;
  for (const [pathname, asset] of FRONTEND_ASSETS) {
    if (!asset[1].startsWith('text/css')) continue;
    const version = await frontendAssetVersion(publicDirectory, pathname);
    versioned = versioned.replaceAll(`href="${pathname}"`, `href="${pathname}?v=${version}"`);
  }
  return versioned;
}

export async function serveFrontendAsset(response, pathname, publicDirectory, searchParams = new URLSearchParams()) {
  const asset = FRONTEND_ASSETS.get(pathname);
  if (!asset) return false;

  try {
    const filePath = path.join(publicDirectory, asset[0]);
    const body = await readFile(filePath);
    let cacheControl = 'no-cache';
    if (asset[1].startsWith('text/css')) {
      const requestedVersion = String(searchParams.get('v') || '');
      const currentVersion = await frontendAssetVersion(publicDirectory, pathname);
      if (requestedVersion && requestedVersion === currentVersion) {
        cacheControl = 'public, max-age=31536000, immutable';
      }
    }
    response.writeHead(200, {
      'content-type': asset[1],
      'cache-control': cacheControl
    });
    response.end(body);
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Frontend asset not found');
  }
  return true;
}
