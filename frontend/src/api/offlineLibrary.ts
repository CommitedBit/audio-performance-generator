import { createStore, get, set } from 'idb-keyval';
import { newId } from '../lib/id';
import {
  accountSignal, currentLibraryCheck, inspectionSignal, invalidateInspection, libraryCheckKey,
  lockDownloads, offlineMarker, onAccountChange,
} from './accountScope';
import { currentSession } from './accounts';
import type { OfflineRef } from './offlineFiles';
import type { LibraryProject } from './library';

export { lockDownloads };
export type Entry = Required<OfflineRef>;
export const editorWindow = 7 * 86400000;
type Directory = { version: 1; accountId: string; marker: string; projects: Entry[] };
export type OfflineLibrary = Directory & { current: () => boolean };

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function valid(entry: Entry) {
  return !!entry && id(entry.id) && typeof entry.title === 'string' && !!entry.title.trim() &&
    [...entry.title].length <= 160 && !entry.title.includes('\0') &&
    (entry.role === 'owner' || entry.role === 'editor') && Number.isSafeInteger(entry.revision) &&
    entry.revision >= 0 && typeof entry.integrity === 'string' && /^[a-f0-9]{64}$/.test(entry.integrity) &&
    Number.isSafeInteger(entry.checkedAt) && entry.checkedAt > 0 && entry.checkedAt <= 8640000000000000 &&
    Array.isArray(entry.sources) && Array.from(entry.sources).every(s => s && id(s.audioId) && typeof s.label === 'string');
}

// The directory holds identifying text in IndexedDB alongside the private
// packages. The marker is local to this browser and never sent to the server.
function marker() {
  return localStorage.getItem(offlineMarker);
}

async function bounded<T>(work: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  const limit = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  let cancel!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(limit.reason);
    limit.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    limit.removeEventListener('abort', cancel);
  }
}

let database: ReturnType<typeof createStore> | undefined;
function index() {
  return database ??= createStore('story-offline-library', 'library');
}

export async function offlineLibrary(signal: AbortSignal): Promise<OfflineLibrary | undefined> {
  signal.throwIfAborted();
  const key = marker();
  if (!key) return;
  const current = () => {
    try { return !signal.aborted && marker() === key; } catch { return false; }
  };
  const saved = await bounded(get<Directory>('current', index()), signal);
  if (!current() || !saved || saved.version !== 1 || saved.marker !== key || !id(saved.accountId) ||
      !Array.isArray(saved.projects) || !saved.projects.length || !Array.from(saved.projects).every(valid) ||
      new Set(saved.projects.map(p => p.id)).size !== saved.projects.length) return;
  return { ...saved, current };
}

// Apply a withdrawal before verifying any recordings. Navigation can
// cancel that longer inspection. Only a fresh inspection may republish.
export async function retireWithdrawn(accountId: string, rows: LibraryProject[], signal: AbortSignal) {
  let key: string | null = null;
  try {
    key = marker();
    if (!key) return;
    const previous = await offlineLibrary(signal);
    if (!previous?.current()) return;
    const byId = new Map(rows.map(row => [row.id, row]));
    if (previous.accountId === accountId && previous.projects.every(entry => {
      const row = byId.get(entry.id);
      return row?.role === entry.role && (row.role === 'owner' || row.canDownload === true);
    })) return;
  } catch { /* A failed directory read cannot confirm continuing access. */ }
  try {
    if (!signal.aborted && key && marker() === key) localStorage.removeItem(offlineMarker);
  } catch { /* Storage denied. */ }
}

export function watchOfflineAccess() {
  const changed = (event: StorageEvent) => {
    if (!event.key || event.key === offlineMarker ||
        (event.key === libraryCheckKey && !currentLibraryCheck())) invalidateInspection();
  };
  window.addEventListener('storage', changed);
  const remove = onAccountChange(local => {
    const actor = currentSession;
    if (local || typeof actor === 'string') {
      lockDownloads();
      return;
    }
    // A fresh online window can encounter a different signed-in account.
    // Do not carry the previous person's directory into the next outage.
    const scope = accountSignal();
    void offlineLibrary(scope).then(saved => {
      if (saved?.current() && saved.accountId !== actor.id) lockDownloads();
    }).catch(() => { if (!scope.aborted) lockDownloads(); });
  });
  return () => {
    window.removeEventListener('storage', changed);
    remove();
  };
}

// Only called after reinspection of the full authorized library. A withdrawn
// grant or missing package must not reappear from an older readiness flag.
export async function rememberDownloads(accountId: string, projects: Entry[], cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, accountSignal(), inspectionSignal()]);
  signal.throwIfAborted();
  if (typeof currentSession !== 'object' || currentSession.id !== accountId) throw new Error('Account changed.');
  if (!currentLibraryCheck()) throw new Error('Refresh Projects to check access.');
  if (!projects.length) {
    // This list is still authoritative for a subsequent Download click.
    // Other tabs receive the removal and must refresh their older lists.
    try { localStorage.removeItem(offlineMarker); } catch { /* Storage denied. */ }
    return;
  }
  const prior = marker();
  try {
    const saved = await offlineLibrary(signal);
    signal.throwIfAborted();
    if (saved?.current() && saved.accountId === accountId &&
        JSON.stringify(saved.projects) === JSON.stringify(projects)) return;
    const next: Directory = { version: 1, accountId, marker: newId(), projects };
    if (marker() !== prior) throw new Error('Downloads changed.');
    await bounded(set('current', next, index()), signal);
    signal.throwIfAborted();
    // A late transaction cannot unlock storage after sign-out. The next
    // open checks both markers before returning even a project title.
    if (marker() !== prior || !currentLibraryCheck()) throw new Error('Downloads changed.');
    localStorage.setItem(offlineMarker, next.marker);
  } catch (error) {
    if (!signal.aborted && marker() === prior) lockDownloads();
    throw error;
  }
}
