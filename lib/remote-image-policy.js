// Offline preparation may fetch while still Online. Once Offline or a
// connection loss is recorded, only locally cached images may be used.
export function canFetchRemoteImages(networkMode, internetAvailable) {
  return networkMode !== 'offline' && internetAvailable !== false;
}

export function createImageFailureLog({ now = Date.now, intervalMs = 60_000, log = console.info } = {}) {
  const hosts = new Map();
  return function reportNotFound(source, reason) {
    let host;
    try { host = new URL(source).hostname; } catch { return; }
    const time = now();
    const previous = hosts.get(host);
    if (previous && time - previous.at < intervalMs) {
      previous.suppressed += 1;
      return;
    }
    const count = previous?.suppressed || 0;
    log(`[remote-image] ${reason}; URL unavailable for 30 days${count ? ` (${count} similar warnings suppressed)` : ''}`);
    hosts.set(host, { at: time, suppressed: 0 });
  };
}
