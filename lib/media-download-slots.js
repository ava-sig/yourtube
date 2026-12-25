export const MEDIA_DOWNLOAD_LIMITS = Object.freeze([5, 10, 20, 30]);
export const DEFAULT_MEDIA_DOWNLOAD_LIMIT = 5;

export function validMediaDownloadLimit(value) {
  return MEDIA_DOWNLOAD_LIMITS.includes(Number(value));
}

// Reserve before asynchronous preparation starts. A job and its reservation
// share an ID, so a transfer occupies one slot throughout the handoff.
export function createMediaDownloadSlots({ getLimit, getActiveIds }) {
  const reservations = new Map();
  function occupied() { return new Set([...getActiveIds(), ...reservations.keys()]); }
  return {
    available() { return Math.max(0, getLimit() - occupied().size); },
    reserve(id) {
      const active = occupied();
      if (active.has(id)) return null;
      if (active.size >= getLimit()) return null;
      const token = Symbol(id);
      reservations.set(id, token);
      return token;
    },
    has(id) { return occupied().has(id); },
    release(id, token) {
      if (token && reservations.get(id) === token) reservations.delete(id);
    }
  };
}
