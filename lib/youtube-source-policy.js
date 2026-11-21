export const YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS = 6 * 60 * 60_000;

const transientFailure = /HTTP Error 429|too many requests|rate.?limit|sign in to confirm your age|confirm your age|age[- ]restricted|confirm you(?:'|’)re not a bot|temporarily blocked|timed? ?out|network|connection|HTTP Error 5\d\d/i;
const geoRestricted = /not available in (?:your|the) (?:country|region)|geo.?restrict|not available in your location/i;

export function classifyYouTubeSourceFailure(reason) {
  const raw = String(reason || '').replace(/\s+/g, ' ').trim();
  if (!raw || transientFailure.test(raw) || geoRestricted.test(raw)) return null;
  if (/private video|this video is private|video is private|this video has been made private/i.test(raw)) {
    return {
      status: 'private',
      confidence: 'explicit',
      accessMethod: 'public-server',
      message: 'The public server check reports this video as private. A signed-in browser may still be able to access it.'
    };
  }
  if (/removed by (?:the )?uploader|video has been removed|video was removed|video has been deleted|video was deleted|account associated with this video has been terminated/i.test(raw)) {
    return {
      status: 'removed',
      confidence: 'explicit',
      accessMethod: 'public-server',
      message: 'YouTube explicitly reports that this video was removed or its account was terminated.'
    };
  }
  if (/HTTP Error 404(?::|\s)|\bvideo unavailable\b|this video is no longer available|video does not exist|video not found/i.test(raw)) {
    return {
      status: 'unavailable',
      confidence: 'uncertain',
      accessMethod: 'public-server',
      retryAfterMs: YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS,
      message: 'A public server check returned an ambiguous unavailable response. YourTube will recheck after a cooldown.'
    };
  }
  return null;
}

export function classifyYouTubeInfoFailure(info) {
  const availability = String(info?.availability || '').trim().toLowerCase();
  if (availability === 'private') return classifyYouTubeSourceFailure('This video is private');
  if (['removed', 'deleted'].includes(availability)) return classifyYouTubeSourceFailure('This video has been removed');
  if (availability === 'unavailable') return classifyYouTubeSourceFailure('Video unavailable');
  return null;
}

export function youtubeAcquisitionDecision(state, {
  method = 'public-server',
  manual = false,
  now = Date.now()
} = {}) {
  if (!state || state.status === 'available') return { allowed: true, reason: '', retryAt: '' };
  if (method === 'local') return { allowed: true, reason: '', retryAt: '' };
  if (manual) return { allowed: true, reason: 'User requested a manual recheck.', retryAt: '' };

  if (method === 'signed-in-browser') {
    if (state.status === 'removed') return { allowed: false, reason: state.reason || 'YouTube explicitly reports this source as removed.', retryAt: '' };
    if (state.browserStatus === 'accessible') return { allowed: true, reason: '', retryAt: '' };
    if (state.browserStatus === 'blocked' || Number(state.browserAttempts) >= 1) {
      return { allowed: false, reason: state.browserReason || state.reason || 'The automatic signed-in browser check has already been used.', retryAt: '' };
    }
    return { allowed: true, reason: '', retryAt: '' };
  }

  if (state.status === 'private' || state.status === 'removed') {
    return { allowed: false, reason: state.reason || 'The public server check cannot access this source.', retryAt: state.nextCheckAt || '' };
  }
  if (state.status === 'unavailable') {
    const checkedAt = Date.parse(state.nextCheckAt || '');
    const fallbackAt = Date.parse(state.lastCheckedAt || '') + YOUTUBE_SOURCE_RECHECK_COOLDOWN_MS;
    const retryAtMs = Number.isFinite(checkedAt) && checkedAt > 0 ? checkedAt : fallbackAt;
    if (Number.isFinite(retryAtMs) && retryAtMs > now) {
      return { allowed: false, reason: state.reason || 'The last public check was ambiguous.', retryAt: new Date(retryAtMs).toISOString() };
    }
  }
  return { allowed: true, reason: '', retryAt: '' };
}
