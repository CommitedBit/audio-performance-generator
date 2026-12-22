import { createStore, promisifyRequest } from 'idb-keyval';
import type { SealedPackage } from './packageIntegrity';

export type Attempt = { token: string; minimumRevision?: number; nextGeneration?: string; candidate?: SealedPackage };
type State = { current?: SealedPackage; attempt?: Attempt };
type Change = (state: State) => { attempt: Attempt } | { publish: SealedPackage } | { repair: SealedPackage } | { release: true };

let packages: ReturnType<typeof createStore> | undefined;

// Keep the last complete snapshot at its original key. A second, scoped
// key marks an interruption and holds the candidate during readback.
// The token prevents an older tab from replacing another tab's work.
export async function packageState(
  account: string, project: string, signal: AbortSignal, change?: Change,
): Promise<State> {
  signal.throwIfAborted();
  const key = [account, project];
  const pending = [...key, 'attempt'];
  const limit = new AbortController();
  const stop = AbortSignal.any([signal, limit.signal]);
  const open = packages ??= createStore('story-offline-projects', 'packages');
  // A blocked IndexedDB open may produce neither a success nor an error.
  // A retry must not reuse the same unresolved connection promise.
  const timer = setTimeout(() => {
    if (packages === open) packages = undefined;
    limit.abort();
  }, 30_000);
  let cancel!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(stop.reason);
    stop.addEventListener('abort', cancel, { once: true });
  });
  try {
    const work = open(change ? 'readwrite' : 'readonly', async store => {
      stop.throwIfAborted();
      const tx = store.transaction;
      const abort = () => {
        try { tx.abort(); } catch { /* Already finished. */ }
      };
      stop.addEventListener('abort', abort, { once: true });
      let error: unknown;
      try {
        const first = store.get(key);
        const last = store.get(pending);
        // Run writes inside the last request handler. Safari can close a
        // transaction before a later asynchronous continuation runs.
        if (change) last.onsuccess = () => {
          if (stop.aborted) return;
          try {
            const next = change({ current: first.result, attempt: last.result });
            if ('attempt' in next) {
              store.put(next.attempt, pending);
            } else if ('repair' in next) {
              // Restoring the original bytes does not retire a sync marker.
              store.put(next.repair, key);
            } else {
              store.delete(pending);
              if ('publish' in next) store.put(next.publish, key);
            }
          } catch (cause) {
            error = cause;
            abort();
          }
        };
        await promisifyRequest(tx);
        return { current: first.result, attempt: last.result };
      } catch (cause) {
        throw error ?? cause;
      } finally {
        stop.removeEventListener('abort', abort);
      }
    });
    return await Promise.race([work, stopped]);
  } finally {
    stop.removeEventListener('abort', cancel);
    clearTimeout(timer);
  }
}
