// Editing spans two IndexedDB databases. Exclude a replacement from
// verification through close, including the first edit before its commit.
// Concurrent downloads already arbitrate with package attempt tokens.
export async function holdDownload(
  account: string, project: string, mode: LockMode, signal: AbortSignal,
): Promise<'unavailable' | 'busy' | 'held'> {
  signal.throwIfAborted();
  if (!globalThis.navigator?.locks) return 'unavailable';
  return new Promise((resolve, reject) => {
    void navigator.locks.request('story-download/' + account + '/' + project, { mode, ifAvailable: true }, lock => {
      signal.throwIfAborted();
      resolve(lock ? 'held' : 'busy');
      if (lock) return new Promise<void>(release => {
        signal.addEventListener('abort', () => release(), { once: true });
      });
    }).catch(reject);
  });
}
