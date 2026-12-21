// Each visit to an account has a distinct lifetime, even after switching
// away and back to the same ID. Old continuations must never use a new cookie.
let lifetime = new AbortController();
const listeners = new Set<(localWrite: boolean) => void>();

// The shared marker contains no account, project or session identifier.
// Remove it synchronously on sign-out, even if IndexedDB is blocked.
export const offlineMarker = 'story.offline.library';
let inspection = new AbortController();

export function inspectionSignal() {
  return inspection.signal;
}

export function invalidateInspection() {
  const previous = inspection;
  inspection = new AbortController();
  previous.abort();
}

export function lockDownloads() {
  invalidateInspection();
  try { localStorage.removeItem(offlineMarker); } catch { /* Storage denied. */ }
}

export function accountSignal(): AbortSignal {
  return lifetime.signal;
}

export function onAccountChange(callback: (localWrite: boolean) => void): () => void {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}

export function resetAccountScope(localWrite = false) {
  const previous = lifetime;
  lifetime = new AbortController();
  previous.abort();
  for (const callback of [...listeners]) callback(localWrite);
}

// A failed check or a page going into the back/forward cache suspends
// playback without destroying the current writer's unsaved draft.
const pauseListeners = new Set<() => void>();

export function onAccessPaused(callback: () => void): () => void {
  pauseListeners.add(callback);
  return () => { pauseListeners.delete(callback); };
}

export function pausePlayback(): void {
  for (const callback of [...pauseListeners]) callback();
}
