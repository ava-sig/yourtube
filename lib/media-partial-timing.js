// ffprobe packet timestamps describe the data actually present in a partial
// file, unlike a container's advertised duration.
export function createPacketSpan() {
  let first = Infinity;
  let last = -Infinity;
  let remainder = '';
  const consumeLine = line => {
    const [pts, duration] = line.trim().split(',');
    if (!pts || pts === 'N/A') return;
    const start = Number(pts);
    const length = duration && duration !== 'N/A' ? Number(duration) : 0;
    if (!Number.isFinite(start) || !Number.isFinite(length) || length < 0) return;
    first = Math.min(first, start);
    last = Math.max(last, start + length);
  };
  return {
    push(chunk) {
      const lines = (remainder + chunk).split(/\r?\n/);
      remainder = lines.pop() || '';
      for (const line of lines) consumeLine(line);
    },
    seconds() {
      if (remainder) { consumeLine(remainder); remainder = ''; }
      return Number.isFinite(first) && last > first ? last - first : null;
    }
  };
}

export function partialTimingMatches(videoSeconds, audioSeconds, targetSeconds) {
  if (![videoSeconds, audioSeconds, targetSeconds].every(value => Number.isFinite(value) && value > 0)) return false;
  const tolerance = Math.max(2, Math.min(5, targetSeconds * 0.01));
  return Math.abs(videoSeconds - targetSeconds) <= tolerance
    && Math.abs(audioSeconds - videoSeconds) <= tolerance;
}
