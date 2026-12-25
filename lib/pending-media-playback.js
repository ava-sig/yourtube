// A completed file may be played while verification is queued. Bind permission
// to the exact file version so a replacement or a still-growing file cannot
// inherit it.
export function allowPendingMediaPlayback(job, filePath, identity) {
  if (!job || !filePath || !identity) return;
  job.pendingPlayback = { filePath, identity };
}

export function matchesPendingMediaPlayback(job, filePath, identity) {
  const pending = job?.pendingPlayback;
  return Boolean(pending && filePath && identity && pending.filePath === filePath && pending.identity === identity);
}
