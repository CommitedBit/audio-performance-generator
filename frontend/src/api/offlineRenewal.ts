import { createStore, get, update, type UseStore } from 'idb-keyval';
import type { SealedPackage } from './packageIntegrity';

type Key = [string, string, string, number];
type Receipt = {
  format: 1; accountId: string; projectId: string; integrity: string; originalCheckedAt: number;
  checkedAt: number; checksum: string;
};

let permissions: UseStore | undefined;

async function checksum(key: Key, time: number) {
  const bytes = new TextEncoder().encode(JSON.stringify([1, ...key, time]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

function receipt(key: Key, value?: Receipt) {
  if (!value || Object.keys(value).length !== 7 || value.format !== 1 ||
      value.accountId !== key[0] || value.projectId !== key[1] || value.integrity !== key[2] ||
      value.originalCheckedAt !== key[3] || !Number.isSafeInteger(value.checkedAt) ||
      value.checkedAt <= key[3] || value.checkedAt > 8640000000000000 ||
      typeof value.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(value.checksum)) return;
  return value;
}

// Keep permission independent of the sealed download. Replacing that seal
// would strand local edits bound to the exact original package.
export async function permissionTime(
  saved: SealedPackage, confirmed: number | undefined, signal: AbortSignal,
): Promise<number> {
  signal.throwIfAborted();
  const { accountId, projectId, integrity, checkedAt: originalCheckedAt } = saved;
  if (saved.role !== 'editor') return originalCheckedAt;
  const key: Key = [accountId, projectId, integrity, originalCheckedAt];
  const open = permissions ??= createStore('story-offline-permissions', 'permissions');
  const limit = new AbortController();
  const stop = AbortSignal.any([signal, limit.signal]);
  const timer = setTimeout(() => {
    if (permissions === open) permissions = undefined;
    limit.abort();
  }, 10_000);
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(stop.reason);
    stop.addEventListener('abort', cancel, { once: true });
  });
  const access: UseStore = (mode, run) => open(mode, async store => {
    stop.throwIfAborted();
    const abort = () => {
      try { store.transaction.abort(); } catch { /* Already committed. */ }
    };
    stop.addEventListener('abort', abort, { once: true });
    try { return await run(store); }
    finally { stop.removeEventListener('abort', abort); }
  });
  let trusted = originalCheckedAt;
  const now = Date.now();
  async function renew() {
    const changed = Symbol();
    for (;;) {
      const prior = receipt(key, await get<Receipt>(key, access));
      if (prior && prior.checksum === await checksum(key, prior.checkedAt)) trusted = prior.checkedAt;
      if (confirmed === undefined || !Number.isSafeInteger(confirmed) || confirmed <= trusted || confirmed > now) {
        return trusted;
      }
      const digest = await checksum(key, confirmed);
      stop.throwIfAborted();
      try {
        // WebCrypto cannot run inside an active IndexedDB transaction.
        // Compare the receipt we checked inside update and retry if a
        // competing window wrote a new one while we hashed it.
        await update<Receipt>(key, value => {
          stop.throwIfAborted();
          const current = receipt(key, value);
          if (prior?.checkedAt !== current?.checkedAt || prior?.checksum !== current?.checksum) throw changed;
          if (confirmed > Date.now()) throw new Error();
          return { format: 1, accountId, projectId, integrity, originalCheckedAt, checkedAt: confirmed, checksum: digest };
        }, access);
        return confirmed;
      } catch (error) {
        if (error !== changed) throw error;
      }
    }
  }
  try {
    const time = await Promise.race([renew(), cancelled]);
    signal.throwIfAborted();
    return time;
  } catch {
    signal.throwIfAborted();
    // A failed write never creates time. Retain the last verified grant.
    return trusted;
  } finally {
    clearTimeout(timer);
    stop.removeEventListener('abort', cancel);
  }
}
