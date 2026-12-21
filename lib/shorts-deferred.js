export function isDeferredXShort(provider, downloadStatus, message) {
  return provider === 'x' && downloadStatus !== 'ready'
    && /X did not expose a downloadable video for this post on the latest request/i.test(String(message || ''));
}
