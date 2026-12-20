import { accountSignal, inspectionSignal, lockDownloads } from './accountScope';
import { accountRequest, currentSession } from './accounts';
import { holdDownload } from './downloadLock';
import { refreshSyncedDownload } from './downloads';
import { requestDrafts } from './drafts';
import { offlineCheck, timeline, version, type LibraryProject } from './library';
import { OfflineConflict, syncEdits } from './offlineEdits';
import { acknowledgeWork, hasWork, readWork, type WorkBase } from './offlineWork';
import { verifyPackage } from './packageIntegrity';
import { packageState } from './packageStore';

export type SyncResult = {
  state: 'busy' | 'pending' | 'conflict' | 'synced' | 'refresh' | 'unavailable';
  timeline: boolean; drafts: boolean;
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Sync could not be confirmed.');
}

// Permission may have changed while checking media. Read the current story
// before sending any local data, including the author's private drafts.
async function checkAccess(item: LibraryProject, accountId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await accountRequest(`projects/${item.id}`, 'GET', undefined, signal, accountId,
    { projectId: item.id });
  if (response.headers.get('X-Story-Role') !== item.role && response.status === 200) lockDownloads();
  const current = version(response);
  const headers = response.headers;
  check(current.role === item.role && item.revision !== null && current.revision >= item.revision &&
    headers.get('X-Story-Edits') === '1' && headers.get('X-Story-Merge') === '1' && !headers.has('Content-Range') &&
    headers.get('Cache-Control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store'));
  timeline(await response.json(), item.id);
  signal.throwIfAborted();
  return current.revision;
}

async function syncOne(
  item: LibraryProject, accountId: string, signal: AbortSignal, result: SyncResult,
) {
  const { id } = item;
  const { current, attempt } = await packageState(accountId, id, signal);
  const saved = await verifyPackage(current, accountId, id, signal);
  check(saved.role === item.role && item.revision !== null && saved.revision <= item.revision);
  const project = timeline(saved.document, id);
  const base: WorkBase = {
    accountId, project, drafts: saved.drafts, etag: saved.etag,
    ref: { id, title: project.name, role: saved.role, revision: saved.revision, integrity: saved.integrity },
  };
  const { work, generation } = await readWork(base, signal);
  const token = 'sync/' + generation;
  check(generation && (!attempt || attempt.token === token));
  const checked = await checkAccess(item, accountId, signal);

  let wroteDraft = false;
  for (const kind of ['voice', 'music', 'sfx'] as const) {
    for (const entry of work.drafts[kind] ?? []) {
      signal.throwIfAborted();
      const savedDraft = await requestDrafts(id, accountId, kind, signal, entry);
      check(savedDraft.receipt);
      wroteDraft = true;
    }
  }
  result.drafts = wroteDraft;
  const latest = await syncEdits(base, work.edits, signal);
  signal.throwIfAborted();
  result.timeline = work.edits.length > 0;

  // A crash between separate stores must never expose an old package
  // without its edits. The same generation can resume past this marker
  // by replaying its original, idempotent requests.
  await packageState(accountId, id, signal, state => {
    check(state.current?.integrity === saved.integrity && (!state.attempt || state.attempt.token === token));
    return { attempt: { token } };
  });
  await acknowledgeWork(base, generation, signal);
  result.state = 'refresh';
  await refreshSyncedDownload(item, saved, Math.max(checked, latest), token, signal);
  result.state = 'synced';
}

// Only a fresh Projects visit or Refresh starts sync. Selecting Downloaded
// to inspect local files never initiates a write to the server.
export async function syncOffline(
  rows: LibraryProject[], accountId: string, cancel: AbortSignal,
  blocked: (id: string) => boolean, started: () => void,
) {
  const results = new Map<string, SyncResult>();
  const visit = AbortSignal.any([cancel, accountSignal()]);
  const access = AbortSignal.any([visit, inspectionSignal()]);
  for (const item of rows) {
    visit.throwIfAborted();
    if (item.role !== 'owner' && (item.role !== 'editor' || !item.canDownload)) continue;
    if (access.aborted || typeof currentSession !== 'object' || currentSession.id !== accountId) break;
    const status: SyncResult = { state: 'pending', timeline: false, drafts: false };
    const lock = new AbortController();
    const signal = AbortSignal.any([lock.signal, access]);
    try {
      // A blocked store affects every story. Bound that initial wait once
      // so a storage outage cannot strand the online library.
      if (!await hasWork(accountId, item.id, AbortSignal.any([signal, AbortSignal.timeout(2500)]))) continue;
      results.set(item.id, status);
      check(offlineCheck(item, accountId));
      if (blocked(item.id) || await holdDownload(accountId, item.id, 'exclusive', signal) !== 'held') {
        status.state = 'busy';
        continue;
      }
      started();
      await syncOne(item, accountId, signal, status);
    } catch (error) {
      visit.throwIfAborted();
      if (!results.has(item.id)) {
        status.state = 'unavailable';
        results.set(item.id, status);
        break;
      }
      if (error instanceof OfflineConflict) status.state = 'conflict';
    } finally {
      lock.abort();
    }
  }
  visit.throwIfAborted();
  return results;
}
