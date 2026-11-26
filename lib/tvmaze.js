const apiBase = 'https://api.tvmaze.com';
const pageBase = 'https://www.tvmaze.com';
const parserVersion = 'tvmaze-discussion-v1';
const apiCache = new Map();
let nextRequestAt = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function pacedFetch(url, options = {}) {
  const cached = apiCache.get(url);
  if (cached?.expiresAt > Date.now()) return cached.value;
  const delay = Math.max(0, nextRequestAt - Date.now());
  if (delay) await sleep(delay);
  nextRequestAt = Date.now() + 650;

  let response;
  try {
    response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
      headers: { 'user-agent': 'YourTube local torrent metadata lookup', accept: 'application/json' },
      ...options
    });
  } catch (error) {
    throw new Error(`TVmaze request failed: ${String(error?.message || error).slice(0, 240)}`);
  }
  if (response.status === 404) return null;
  if (response.status === 429) {
    const retryAfter = Math.max(10, Math.min(3600, Number(response.headers.get('retry-after')) || 60));
    throw Object.assign(new Error(`TVmaze rate limited the lookup; retry in ${retryAfter} seconds.`), { retryAfterMs: retryAfter * 1000 });
  }
  if (!response.ok) throw new Error(`TVmaze returned HTTP ${response.status}.`);
  const declaredLength = Number(response.headers.get('content-length')) || 0;
  if (declaredLength > 5_000_000) throw new Error('TVmaze response exceeded the 5 MB safety limit.');
  const body = await response.text();
  if (body.length > 5_000_000) throw new Error('TVmaze response exceeded the 5 MB safety limit.');
  let value;
  try { value = JSON.parse(body); }
  catch { throw new Error('TVmaze returned invalid JSON.'); }
  apiCache.set(url, { value, expiresAt: Date.now() + 24 * 60 * 60_000 });
  return value;
}

function normalizeTitle(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, ' and ').replace(/\bmini series\b/g, ' miniseries ')
    .replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

function releaseStem(value) {
  return String(value || '').split(/[\\/]/).at(-1).replace(/\.(?:mkv|mp4|webm|avi|mov|m4v)$/i, '')
    .replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function cleanShowTitle(value) {
  return releaseStem(value)
    .replace(/\bS\d{1,2}[ ._-]*E\d{1,3}(?:[ ._-]*E?\d{1,3})?\b.*$/i, '')
    .replace(/\b\d{1,2}x\d{1,3}\b.*$/i, '')
    .replace(/\b(?:part|episode|ep)\s*[-._ ]?\d{1,3}\b.*$/i, '')
    .replace(/\b(?:2160|1440|1080|720|576|480)p\b.*$/i, '')
    .replace(/\b(?:x26[45]|h\.?26[45]|av1|web[ .-]?dl|web[ .-]?rip|blu[ .-]?ray|brrip|dvdrip|hdr10?|dovi|proper|repack|aac\d?(?:\.\d)?|ddp?\d?(?:\.\d)?|ac3|eac3|dts(?:-hd)?|10bit|8bit)\b.*$/i, '')
    .replace(/\b(?:19|20)\d{2}\b/g, '')
    .replace(/[\s-]+$/g, '').trim();
}

export function torrentEpisodeIdentity({ torrentName = '', torrentPath = '', collectionTitle = '', collectionPosition = -1, collectionCount = 0 } = {}) {
  const file = releaseStem(torrentPath || torrentName);
  const pack = releaseStem(collectionTitle || torrentName);
  const full = `${file} ${pack}`;
  const year = Number(full.match(/\b((?:19|20)\d{2})\b/)?.[1]) || 0;
  const seasonMatch = file.match(/\bS(\d{1,2})[ ._-]*E(\d{1,3})\b/i)
    || file.match(/\b(\d{1,2})x(\d{1,3})\b/i);
  let season = seasonMatch ? Number(seasonMatch[1]) : 0;
  let episodeNumber = seasonMatch ? Number(seasonMatch[2]) : 0;
  let episodeHint = '';
  if (seasonMatch) {
    const suffix = file.slice(seasonMatch.index + seasonMatch[0].length)
      .replace(/^[\s._-]+/, '');
    episodeHint = cleanShowTitle(suffix);
  }
  const partMatch = file.match(/\b(?:part|episode|ep)\s*[-._ ]?(\d{1,3})\b/i);
  if (!episodeNumber && partMatch && Number(collectionCount) > 1) {
    season = 1;
    episodeNumber = Number(partMatch[1]);
    episodeHint = '';
  }
  const sourceForTitle = seasonMatch ? file.slice(0, seasonMatch.index) : partMatch ? file.slice(0, partMatch.index) : pack;
  const showTitle = cleanShowTitle(sourceForTitle) || cleanShowTitle(pack) || cleanShowTitle(file);
  return {
    showTitle,
    year,
    season,
    episodeNumber,
    episodeHint,
    collectionPosition: Number.isInteger(Number(collectionPosition)) ? Number(collectionPosition) : -1,
    collectionCount: Number(collectionCount) || 0
  };
}

function titleSimilarity(query, candidate) {
  const left = normalizeTitle(query).split(' ').filter(Boolean);
  const right = normalizeTitle(candidate).split(' ').filter(Boolean);
  if (!left.length || !right.length) return 0;
  if (left.join(' ') === right.join(' ')) return 1;
  if (left.join(' ').includes(right.join(' ')) || right.join(' ').includes(left.join(' '))) return 0.86;
  const rightSet = new Set(right);
  const overlap = left.filter(token => rightSet.has(token)).length;
  return overlap / new Set([...left, ...right]).size;
}

function chooseShow(results, identity) {
  const candidates = (Array.isArray(results) ? results : []).map(result => {
    const show = result?.show;
    if (!show?.id || !show.name) return null;
    const premieredYear = Number(String(show.premiered || '').slice(0, 4)) || 0;
    const similarity = titleSimilarity(identity.showTitle, show.name);
    const yearMatch = Boolean(identity.year && premieredYear === identity.year);
    const yearBonus = yearMatch ? 0.25 : 0;
    return { show, similarity, yearMatch, score: similarity + yearBonus };
  }).filter(Boolean).sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best || best.similarity < (best.yearMatch ? 0.2 : 0.48) || (candidates[1] && best.score - candidates[1].score < 0.10)) return null;
  return best.show;
}

function stripHtml(value) {
  const decodePoint = value => {
    const point = Number(value);
    return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '\uFFFD';
  };
  const decodeHexPoint = value => {
    const point = parseInt(value, 16);
    return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '\uFFFD';
  };
  return String(value || '').replace(/<\s*br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&quot;|&#34;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, point) => decodePoint(point))
    .replace(/&#x([\da-f]+);/gi, (_, point) => decodeHexPoint(point))
    .replace(/[\t ]+/g, ' ').replace(/ *\n */g, '\n').trim();
}

function tvmazeImageUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'static.tvmaze.com' ? url.href : '';
  } catch { return ''; }
}

function parseDiscussion(html, sourceUrl, episodeId) {
  const sectionIndex = html.search(/<section\b[^>]*\bid=["']episode-discussion["']/i);
  if (sectionIndex < 0) throw new Error('TVmaze episode page has no Episode Discussion section.');
  const listIndex = html.indexOf('id="comment-listview"', sectionIndex);
  if (listIndex < 0) throw new Error('TVmaze Episode Discussion markup changed; no comment list was found.');
  const listEnd = html.indexOf('to leave a comment on this episode', listIndex);
  const list = html.slice(listIndex, listEnd >= 0 ? listEnd : Math.min(html.length, listIndex + 1_500_000));
  const starts = [...list.matchAll(/<div\s+data-key=["'](\d+)["'][^>]*>/gi)];
  return starts.flatMap((match, index) => {
    const start = match.index;
    const end = starts[index + 1]?.index ?? list.length;
    const block = list.slice(start, end);
    const id = String(match[1]);
    const usernameBlock = block.match(/<span\b[^>]*class=["'][^"']*\busername\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i)?.[1] || '';
    const authorAnchor = usernameBlock.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    const author = stripHtml(authorAnchor?.[2] || usernameBlock).slice(0, 160);
    const avatarTag = block.match(/<img\b[^>]*>/i)?.[0] || '';
    const avatarSource = /\bcircle\b/i.test(avatarTag.match(/\bclass=["']([^"']*)["']/i)?.[1] || '')
      ? tvmazeImageUrl(avatarTag.match(/\bsrc=["']([^"']+)["']/i)?.[1] || '') : '';
    const posted = stripHtml(block.match(/<small\b[^>]*>[\s\S]*?<span\b[^>]*class=["'][^"']*\bdata\b[^"']*["'][^>]*>([\s\S]*?)<\/span>[\s\S]*?<\/small>/i)?.[1] || '');
    const textHtml = block.match(/<article\b[^>]*class=["'][^"']*\bcontent\b[^"']*\brendered-content\b[^"']*["'][^>]*>([\s\S]*?)<\/article>/i)?.[1] || '';
    const text = stripHtml(textHtml).slice(0, 12_000);
    if (!author || !text) return [];
    const votes = Number(block.match(/<span\b[^>]*class=["'][^"']*\bupvote-vote\b[^"']*["'][^>]*>(\d+)/i)?.[1]) || 0;
    const profilePath = authorAnchor?.[1] || '';
    const authorUrl = profilePath.startsWith('/') ? `${pageBase}${profilePath}` : '';
    return [{
      id: `tvmaze-${episodeId}-${id}`,
      providerCommentId: id,
      parent: 'root',
      author,
      authorUrl,
      authorThumbnail: avatarSource,
      published: posted,
      text,
      likes: votes,
      sourceUrl: `${sourceUrl}#comment-${id}`
    }];
  });
}

export async function lookupTorrentTvmazeMetadata(options = {}) {
  const identity = torrentEpisodeIdentity(options);
  if (!identity.showTitle) return { status: 'needs-review', message: 'Could not identify a TV series title in the torrent filename.' };
  const query = new URL(`${apiBase}/search/shows`);
  query.searchParams.set('q', identity.showTitle);
  const searchResults = await pacedFetch(query.href);
  const show = chooseShow(searchResults, identity);
  if (!show) return { status: 'needs-review', message: `TVmaze did not return one confident match for “${identity.showTitle}”.`, identity };

  let episode = null;
  if (identity.season > 0 && identity.episodeNumber > 0) {
    const episodeUrl = new URL(`${apiBase}/shows/${Number(show.id)}/episodebynumber`);
    episodeUrl.searchParams.set('season', String(identity.season));
    episodeUrl.searchParams.set('number', String(identity.episodeNumber));
    episode = await pacedFetch(episodeUrl.href);
  } else if (identity.episodeHint) {
    const episodes = await pacedFetch(`${apiBase}/shows/${Number(show.id)}/episodes`);
    const ranked = (Array.isArray(episodes) ? episodes : []).map(item => ({ item, score: titleSimilarity(identity.episodeHint, item.name) })).sort((a, b) => b.score - a.score);
    if (ranked[0]?.score >= 0.72 && (!ranked[1] || ranked[0].score - ranked[1].score >= 0.1)) episode = ranked[0].item;
  }
  if (!episode?.id) return { status: 'needs-review', message: `TVmaze matched “${show.name}”, but the torrent filename did not identify a unique episode.`, identity, show: { id: show.id, name: show.name } };

  const seasons = await pacedFetch(`${apiBase}/shows/${Number(show.id)}/seasons`);
  const season = (Array.isArray(seasons) ? seasons : []).find(item => Number(item.number) === Number(episode.season)) || null;
  const canonicalPage = `${pageBase}/episodes/${Number(episode.id)}`;
  return {
    status: 'matched',
    message: '',
    identity,
    metadata: {
      provider: 'tvmaze',
      show: {
        id: Number(show.id), name: String(show.name || ''), premiered: show.premiered || '',
        image: tvmazeImageUrl(show.image?.original || show.image?.medium)
      },
      season: season ? {
        id: Number(season.id), number: Number(season.number) || 0, name: String(season.name || ''),
        image: tvmazeImageUrl(season.image?.original || season.image?.medium)
      } : null,
      episode: {
        id: Number(episode.id), name: String(episode.name || ''), season: Number(episode.season) || 0,
        number: Number(episode.number) || 0, airdate: episode.airdate || '', runtime: Number(episode.runtime) || 0,
        summary: stripHtml(episode.summary || ''), image: tvmazeImageUrl(episode.image?.original || episode.image?.medium),
        sourceUrl: episode.url || canonicalPage
      },
      sourceUrl: episode.url || canonicalPage,
      fetchedAt: new Date().toISOString()
    }
  };
}

export async function scrapeTvmazeEpisodeDiscussion(episodeId) {
  const id = Number(episodeId);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('A valid TVmaze episode ID is required.');
  const initialUrl = `${pageBase}/episodes/${id}`;
  let response;
  try {
    response = await fetch(initialUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(20_000),
      headers: { 'user-agent': 'YourTube local metadata capture', accept: 'text/html' }
    });
  } catch (error) {
    throw new Error(`TVmaze discussion fetch failed: ${String(error?.message || error).slice(0, 240)}`);
  }
  const finalUrl = new URL(response.url || initialUrl);
  if (finalUrl.protocol !== 'https:' || finalUrl.hostname !== 'www.tvmaze.com' || !finalUrl.pathname.startsWith(`/episodes/${id}/`)) {
    throw new Error('TVmaze redirected the episode lookup outside its canonical episode page.');
  }
  if (response.status === 429) {
    const retryAfter = Math.max(60, Math.min(86400, Number(response.headers.get('retry-after')) || 3600));
    throw Object.assign(new Error(`TVmaze discussion page is rate limited; retry in ${retryAfter} seconds.`), { retryAfterMs: retryAfter * 1000 });
  }
  if (!response.ok) throw new Error(`TVmaze discussion page returned HTTP ${response.status}.`);
  const html = await response.text();
  if (html.length > 5_000_000) throw new Error('TVmaze discussion page exceeded the 5 MB safety limit.');
  const comments = parseDiscussion(html, finalUrl.href, id);
  return { comments, sourceUrl: finalUrl.href, parserVersion };
}

export const tvmazeDiscussionParserVersion = parserVersion;
