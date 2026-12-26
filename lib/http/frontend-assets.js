import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants as zlibConstants, createGzip } from 'node:zlib';
import { renderHeaderChrome } from './header-chrome.js';

const FRONTEND_ASSETS = new Map([
  ['/x-character-filter.js', ['x-character-filter.js', 'text/javascript; charset=utf-8']],
  ['/x-character-filter.css', ['x-character-filter.css', 'text/css; charset=utf-8']],
  ['/header-chrome.css', ['header-chrome.css', 'text/css; charset=utf-8']],
  ['/header-chrome.js', ['header-chrome.js', 'text/javascript; charset=utf-8']],
  ['/media-download-limit.js', ['media-download-limit.js', 'text/javascript; charset=utf-8']],
  ['/background-traffic.js', ['background-traffic.js', 'text/javascript; charset=utf-8']],
  ['/activity-bubbles.js', ['activity-bubbles.js', 'text/javascript; charset=utf-8']],
  ['/notification-center.js', ['notification-center.js', 'text/javascript; charset=utf-8']],
  ['/notification-center.css', ['notification-center.css', 'text/css; charset=utf-8']],
  ['/sidebar-compact.js', ['sidebar-compact.js', 'text/javascript; charset=utf-8']],
  ['/shorts-source-filters.js', ['shorts-source-filters.js', 'text/javascript; charset=utf-8']],
  ['/shorts-acquisition-window.js', ['shorts-acquisition-window.js', 'text/javascript; charset=utf-8']],
  ['/sidebar-compact.css', ['sidebar-compact.css', 'text/css; charset=utf-8']],
  ['/connection-notice.js', ['connection-notice.js', 'text/javascript; charset=utf-8']],
  ['/shorts-deferred.js', ['shorts-deferred.js', 'text/javascript; charset=utf-8']],
  ['/extension-acquisition.js', ['extension-acquisition.js', 'text/javascript; charset=utf-8']],
  ['/app-router.js', ['app-router.js', 'text/javascript; charset=utf-8']],
  ['/header-value-ticker.js', ['header-value-ticker.js', 'text/javascript; charset=utf-8']],
  ['/vendor/vue.global.prod.js', ['vendor/vue.global.prod.js', 'text/javascript; charset=utf-8']],
  ['/styles/home.css', ['styles/home.css', 'text/css; charset=utf-8']],
  ['/styles/reconcile.css', ['styles/reconcile.css', 'text/css; charset=utf-8']],
  ['/styles/mini-player.css', ['styles/mini-player.css', 'text/css; charset=utf-8']],
  ['/design-system.css', ['design-system.css', 'text/css; charset=utf-8']],
  ['/js/home-app.js', ['js/home-app.js', 'text/javascript; charset=utf-8']],
  ['/js/home-tooltips.js', ['js/home-tooltips.js', 'text/javascript; charset=utf-8']],
  ['/js/x-comment-parents.js', ['js/x-comment-parents.js', 'text/javascript; charset=utf-8']],
  ['/js/player-app.js', ['js/player-app.js', 'text/javascript; charset=utf-8']]
]);
const assetVersionCache = new Map();

async function frontendAssetVersion(publicDirectory, pathname) {
  const asset = FRONTEND_ASSETS.get(pathname);
  if (!asset) return '';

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
  let versioned = renderHeaderChrome(html);
  const assets = [...FRONTEND_ASSETS.keys()];
  const versions = await Promise.all(assets.map(pathname => frontendAssetVersion(publicDirectory, pathname)));
  for (const [index, pathname] of assets.entries()) {
    const version = versions[index];
    versioned = versioned.replaceAll(`"${pathname}"`, `"${pathname}?v=${version}"`);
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
    const requestedVersion = String(searchParams.get('v') || '');
    const currentVersion = await frontendAssetVersion(publicDirectory, pathname);
    if (requestedVersion && requestedVersion === currentVersion) {
      cacheControl = 'public, max-age=31536000, immutable';
    }
    const responseHeaders = {
      'content-type': asset[1],
      'cache-control': cacheControl,
      'vary': 'Accept-Encoding'
    };
    if (response.__acceptsGzip && body.length >= 1024) {
      responseHeaders['content-encoding'] = 'gzip';
      response.writeHead(200, responseHeaders);
      pipeline(Readable.from([body]), createGzip({ level: zlibConstants.Z_BEST_SPEED }), response).catch(() => {});
    } else {
      responseHeaders['content-length'] = body.length;
      response.writeHead(200, responseHeaders);
      response.end(body);
    }
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Frontend asset not found');
  }
  return true;
}
