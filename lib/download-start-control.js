// Track preparation before a child process exists so a stop can cancel it.
export function createDownloadStartControl() {
  const active = new Map();
  return {
    begin(id) {
      const token = { cancelled: false };
      if (!active.has(id)) active.set(id, new Set());
      active.get(id).add(token);
      return token;
    },
    end(id, token) {
      const tokens = active.get(id);
      tokens?.delete(token);
      if (!tokens?.size) active.delete(id);
    },
    cancel(id) {
      const tokens = active.get(id);
      if (!tokens?.size) return false;
      for (const token of tokens) token.cancelled = true;
      return true;
    },
    has(id) { return active.has(id); }
  };
}
