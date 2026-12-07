import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const FILELIST_ORIGIN = 'https://filelist.io';
const MAX_SEARCH_RESPONSE_BYTES = 5_000_000;
const MAX_TORRENT_BYTES = 4 * 1024 * 1024;
const MAX_DETAILS_RESPONSE_BYTES = 5_000_000;
const MAX_RESULTS = 30;
const MAX_TORRENT_COMMENTS = 100;
const REQUIRED_SESSION_COOKIES = ['pass', 'PHPSESSID', 'uid'];

function httpError(message, status = 502) {
  return Object.assign(new Error(message), { status });
}

function decodeEntities(value) {
  return String(value || '').replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi, (entity, token) => {
    const lower = token.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'nbsp') return ' ';
    const codePoint = lower.startsWith('#x') ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    return Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint) : entity;
  });
}

function parseAttributes(serialized) {
  const attributes = {};
  const pattern = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of serialized.matchAll(pattern)) {
    attributes[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attributes;
}

function stripHtml(value) {
  return decodeEntities(String(value || '')
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/(?:p|div|tr|td|th|li|h[1-6]|blockquote|br)\s*>/gi, ' ')
    .replace(/<br\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' '))
    .replace(/[\t\r\n\u00a0]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function safeFilelistImage(value) {
  try {
    const image = new URL(value, FILELIST_ORIGIN);
    return image.protocol === 'https:' && image.hostname === 'image.tmdb.org' ? image.href : '';
  } catch { return ''; }
}

function parseFilelistComments(html, filelistId) {
  const start = html.toLowerCase().indexOf('comments for');
  if (start < 0) return { comments: [], truncated: false };
  const section = html.slice(start);
  const rows = [...section.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/gi)].map(match => ({
    html: match[0], index: match.index, end: match.index + match[0].length
  }));
  const comments = [];
  for (let index = 0; index < rows.length && comments.length < MAX_TORRENT_COMMENTS; index += 1) {
    const header = rows[index];
    if (!/class\s*=\s*['"][^'"]*\bcolhead\b/i.test(header.html)) continue;
    const commentId = (header.html.match(/#\s*(\d{3,})/) || [])[1]
      || (header.html.match(/name\s*=\s*['"]comm(\d+)['"]/i) || [])[1];
    if (!commentId) continue;
    const authorLink = [...header.html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)]
      .find(match => /userdetails\.php\?id=/i.test(match[1]));
    const authorAttributes = authorLink ? parseAttributes(authorLink[1]) : {};
    const authorId = (authorAttributes.href?.match(/[?&]id=(\d+)/i) || [])[1] || '';
    const author = stripHtml(authorLink?.[2] || '').slice(0, 120);
    const headerText = stripHtml(header.html);
    const postedAt = (headerText.match(/\bat\s+(.+?\bGMT\b)/i) || [])[1] || '';
    const bodyRow = rows[index + 1];
    if (!bodyRow || bodyRow.index < header.end) continue;
    const cells = [...bodyRow.html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td\s*>/gi)];
    const text = stripHtml(cells.at(-1)?.[1] || '').slice(0, 8_000);
    if (!text) continue;
    comments.push({
      id: String(commentId),
      author: author || 'FileList member',
      authorId,
      text,
      postedAt: postedAt.slice(0, 80),
      sourceUrl: `${FILELIST_ORIGIN}/details.php?id=${encodeURIComponent(filelistId)}#comm${commentId}`
    });
  }
  return { comments, truncated: comments.length >= MAX_TORRENT_COMMENTS };
}

export function parseFilelistTorrentDetails(html, filelistId, sourceUrl = `${FILELIST_ORIGIN}/details.php?id=${encodeURIComponent(filelistId)}`) {
  const bodyStart = html.toLowerCase().indexOf('<body');
  const detailsEnd = html.toLowerCase().indexOf('comments for');
  const detailsHtml = html.slice(bodyStart >= 0 ? bodyStart : 0, detailsEnd >= 0 ? detailsEnd : html.length);
  const pageTitle = stripHtml((html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i) || [])[1] || '')
    .replace(/\s*(?:::|[-–])\s*FileList\s*$/i, '').slice(0, 300);
  const heading = stripHtml((detailsHtml.match(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]\s*>/i) || [])[1] || '');
  const title = (heading || pageTitle).slice(0, 300);
  const text = stripHtml(detailsHtml);
  const poster = [...detailsHtml.matchAll(/<img\b([^>]*)>/gi)]
    .map(match => safeFilelistImage(parseAttributes(match[1]).src || ''))
    .find(source => source && /\/w(?:300|500|780|original)\b/i.test(new URL(source).pathname))
    || [...detailsHtml.matchAll(/<img\b([^>]*)>/gi)]
      .map(match => safeFilelistImage(parseAttributes(match[1]).src || '')).find(Boolean) || '';
  const runtimeIndex = text.search(/\b(?:un?kown|unknown)\s+runtime\b/i);
  let description = '';
  if (runtimeIndex >= 0) {
    const afterRuntime = text.slice(runtimeIndex).replace(/^\s*(?:un?kown|unknown)\s+runtime\s*/i, '');
    description = afterRuntime.split(/\b(?:Next episode\s*:|Video Codec\b|Duration\s*\d)/i)[0].trim().slice(0, 1_800);
  }
  const releaseDate = (text.match(/\b(19\d{2}|20\d{2})-(\d{2})-(\d{2})\b/) || [])[0] || '';
  const category = (text.match(/\bCategory\s+(.+?)\s+Size\b/i) || [])[1]?.trim().slice(0, 120) || '';
  const size = (text.match(/\bSize\s+([\d.,]+\s*(?:B|KB|MB|GB|TB))\b/i) || [])[1]?.replace(/\s+/g, ' ') || '';
  const uploadedBy = (text.match(/\bUploaded by\s+(.+?)\s+Uploaded at\b/i) || [])[1]?.trim().slice(0, 120) || '';
  const uploadedAt = (text.match(/\bUploaded at\s+(.+?\bGMT\b)/i) || [])[1]?.trim().slice(0, 100) || '';
  const numberAfter = label => Number((text.match(new RegExp(`\\b${label}\\s+([\\d,]+)`, 'i')) || [])[1]?.replaceAll(',', '') || 0);
  const details = {
    title, releaseDate, description, poster, category, size, uploadedBy, uploadedAt,
    fileCount: numberAfter('Files'), snatches: numberAfter('Snatches'),
    seeders: numberAfter('Seeders'), leechers: numberAfter('Leechers'),
    source: 'FileList', sourceUrl, filelistId: String(filelistId)
  };
  const parsedComments = parseFilelistComments(html, filelistId);
  return { details, comments: parsedComments.comments, commentsTruncated: parsedComments.truncated };
}

async function readBoundedBody(response, maxBytes) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw httpError('FileList response exceeded the size limit.', 413);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

function parseSearchResults(html) {
  const results = [];
  const seen = new Set();
  const anchors = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  for (const match of html.matchAll(anchors)) {
    const attributes = parseAttributes(match[1]);
    const href = attributes.href || '';
    let resultId = '';
    try {
      const link = new URL(href, FILELIST_ORIGIN);
      if (link.origin === FILELIST_ORIGIN && /(?:^|\/)details\.php$/i.test(link.pathname)) {
        const candidate = link.searchParams.get('id') || '';
        if (/^\d{1,12}$/.test(candidate)) resultId = candidate;
      }
    } catch {}
    if (!resultId || seen.has(resultId)) continue;
    const anchorText = decodeEntities(match[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')).trim();
    const title = String(attributes.title || anchorText).replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!title) continue;
    seen.add(resultId);
    results.push({ id: resultId, title, source: 'FileList' });
    if (results.length >= MAX_RESULTS) break;
  }
  return results;
}

async function loadSettings(dataDirectory) {
  const settingsPath = path.resolve(process.env.YOURTUBE_FILELIST_CONFIG || path.join(dataDirectory, 'filelist-client.json'));
  let settings;
  try {
    settings = JSON.parse(await readFile(settingsPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { settingsPath, cookieHeader: '' };
    throw httpError('FileList settings could not be read. Check the local JSON config file.', 503);
  }
  const cookieHeader = typeof settings?.cookieHeader === 'string' ? settings.cookieHeader.trim() : '';
  if (cookieHeader.length > 8_000 || /[\r\n]/.test(cookieHeader)) {
    throw httpError('FileList settings are invalid. The session cookie must be one line and under 8 KB.', 503);
  }
  return { settingsPath, cookieHeader };
}

export async function persistFilelistSession(dataDirectory, cookies) {
  if (!cookies || typeof cookies !== 'object' || Array.isArray(cookies)) {
    throw httpError('FileList did not provide a valid signed-in session.', 400);
  }
  const selected = {};
  for (const name of REQUIRED_SESSION_COOKIES) {
    const value = cookies[name];
    if (typeof value !== 'string' || !value || value.length > 4096 || /[;\r\n]/.test(value)) {
      throw httpError('FileList sign-in is incomplete. Finish signing in, then try again.', 400);
    }
    selected[name] = value;
  }
  const cookieHeader = REQUIRED_SESSION_COOKIES.map(name => `${name}=${selected[name]}`).join('; ');
  if (cookieHeader.length > 8_000) throw httpError('FileList session data exceeded its safe size limit.', 400);
  const settingsPath = path.resolve(process.env.YOURTUBE_FILELIST_CONFIG || path.join(dataDirectory, 'filelist-client.json'));
  const temporaryPath = `${settingsPath}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(path.dirname(settingsPath), { recursive: true });
  try {
    await writeFile(temporaryPath, `${JSON.stringify({ cookieHeader }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporaryPath, settingsPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw httpError('YourTube could not securely save the FileList session. Check the data-folder permissions.', 500);
  }
  return { configured: true, settingsFile: path.basename(settingsPath), maxResults: MAX_RESULTS };
}

export class FilelistClient {
  constructor({ cookieHeader, timeoutMs = 15_000 }) {
    this.cookieHeader = cookieHeader;
    this.timeoutMs = timeoutMs;
  }

  async request(url, { referer = '', maxBytes = MAX_SEARCH_RESPONSE_BYTES } = {}) {
    let target = new URL(url);
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      if (target.origin !== FILELIST_ORIGIN || target.protocol !== 'https:') {
        throw httpError('FileList redirected outside its secure site; the request was stopped.');
      }
      let response;
      try {
        response = await fetch(target, {
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
            'accept-language': 'en-GB,en-US;q=0.9,en;q=0.8',
            cookie: this.cookieHeader,
            priority: 'u=0, i',
            'sec-ch-ua': '"Not-A.Brand";v="99", "Google Chrome";v="157", "Chromium";v="157"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-platform': '"macOS"',
            'sec-fetch-dest': 'document',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'same-origin',
            'sec-fetch-user': '?1',
            'upgrade-insecure-requests': '1',
            'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
            ...(referer ? { referer } : {})
          }
        });
      } catch (error) {
        if (error.name === 'TimeoutError' || error.name === 'AbortError') throw httpError('FileList did not respond before the request timed out.', 504);
        throw httpError(`Could not reach FileList: ${String(error.message || error).slice(0, 180)}`);
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location || redirectCount === 5) throw httpError('FileList returned an incomplete redirect.');
        await response.body?.cancel().catch(() => {});
        target = new URL(location, target);
        continue;
      }
      if (response.status === 401 || response.status === 403) throw httpError('FileList rejected the saved session. Choose “Sign in here” to refresh it.', 401);
      if (response.status === 429) throw httpError('FileList is rate limiting requests. Wait before searching again.', 429);
      if (!response.ok) throw httpError(`FileList returned HTTP ${response.status}.`);
      const contentLength = Number(response.headers.get('content-length')) || 0;
      if (contentLength > maxBytes) throw httpError('FileList response exceeded the size limit.', 413);
      let bytes;
      try {
        bytes = await readBoundedBody(response, maxBytes);
      } catch (error) {
        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
          throw httpError('FileList did not finish responding before the request timed out.', 504);
        }
        throw error;
      }
      const finalUrl = new URL(response.url || target.href);
      if (finalUrl.origin !== FILELIST_ORIGIN || /(?:^|\/)login\.php$/i.test(finalUrl.pathname)) {
        throw httpError('FileList needs a fresh signed-in session. Choose “Sign in here” to refresh it.', 401);
      }
      return { response, bytes, url: finalUrl };
    }
    throw httpError('FileList redirected too many times.');
  }

  async search(query) {
    const url = new URL('/browse.php', FILELIST_ORIGIN);
    url.search = new URLSearchParams({ search: query, cat: '0', searchin: '1', sort: '2' }).toString();
    const { bytes } = await this.request(url, { referer: url.href });
    const html = bytes.toString('utf8');
    if (/form\b[^>]*action=["'][^"']*login\.php|<title>[^<]*\blog\s*in\b/i.test(html.slice(0, 200_000))) {
      throw httpError('FileList needs a fresh signed-in session. Choose “Sign in here” to refresh it.', 401);
    }
    return parseSearchResults(html);
  }

  async downloadTorrent(torrentId) {
    const url = new URL('/download.php', FILELIST_ORIGIN);
    url.searchParams.set('id', torrentId);
    const { bytes, response } = await this.request(url, {
      referer: `${FILELIST_ORIGIN}/details.php?id=${encodeURIComponent(torrentId)}`,
      maxBytes: MAX_TORRENT_BYTES
    });
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!bytes.length || (!contentType.includes('bittorrent') && bytes[0] !== 100)) {
      throw httpError('FileList did not return a torrent manifest. Check the selected result and your session.', 422);
    }
    return bytes;
  }

  async fetchTorrentDetails(torrentId) {
    if (!/^\d{1,12}$/.test(String(torrentId || ''))) throw httpError('The FileList torrent ID is invalid.', 400);
    const url = new URL('/details.php', FILELIST_ORIGIN);
    url.searchParams.set('id', String(torrentId));
    const { bytes, url: finalUrl } = await this.request(url, {
      referer: `${FILELIST_ORIGIN}/browse.php`, maxBytes: MAX_DETAILS_RESPONSE_BYTES
    });
    const html = bytes.toString('utf8');
    if (/form\b[^>]*action=["'][^"']*login\.php|<title[^>]*>[^<]*\blog\s*in\b/i.test(html.slice(0, 200_000))) {
      throw httpError('FileList needs a fresh signed-in session. Choose “Sign in here” to refresh it.', 401);
    }
    const result = parseFilelistTorrentDetails(html, String(torrentId), finalUrl.href);
    if (!result.details.title || result.details.title.toLowerCase() === 'filelist') {
      throw httpError('FileList returned a page without torrent details. The torrent may have been removed.', 404);
    }
    return result;
  }
}

export async function filelistSettingsStatus(dataDirectory) {
  const { settingsPath, cookieHeader } = await loadSettings(dataDirectory);
  return {
    configured: Boolean(cookieHeader),
    settingsFile: path.basename(settingsPath),
    maxResults: MAX_RESULTS
  };
}

export async function createFilelistClient(dataDirectory) {
  const { cookieHeader } = await loadSettings(dataDirectory);
  if (!cookieHeader) throw httpError('FileList is not connected. Choose “Sign in here” in Home Cinema.', 503);
  return new FilelistClient({ cookieHeader });
}

export function filelistSearchErrorStatus(error) {
  if (error instanceof RangeError) return 413;
  if (error instanceof SyntaxError) return 400;
  return Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
}
