(() => {
  // Find newly discovered stubs beyond the playback window without changing
  // the saved playlist order or restarting paused jobs.
  function unqueued(items, excludedIds = new Set(), limit = 15) {
    const seen = new Set(excludedIds);
    return items.filter(item => {
      if (!item || !/^[A-Za-z0-9_-]{11}$/.test(String(item.id || '')) || seen.has(item.id)
        || Number(item.downloaded) === 1 || Number(item.viewCount) !== 0 || item.deferredFromShorts
        || item.downloadDismissedAt || item.sourceAvailabilityStatus === 'removed' || item.downloadStatus || item.retryStatus) return false;
      seen.add(item.id);
      return true;
    }).sort((a, b) => {
      const observed = item => Date.parse(item.seenAt || '') || 0;
      return observed(b) - observed(a) || String(a.id).localeCompare(String(b.id));
    }).slice(0, Math.max(0, limit));
  }
  const isExcludedFromLive = item => Number(item?.downloaded) !== 1
    && (item?.sourceAvailabilityStatus === 'removed' || Boolean(item?.downloadDismissedAt));
  window.yourtubeShortsAcquisitionWindow = Object.freeze({ unqueued, isExcludedFromLive });
})();
