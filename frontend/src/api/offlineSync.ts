import { accountSignal, inspectionSignal, lockDownloads } from './accountScope';
import { accountRequest, currentSession } from './accounts';
import { holdDownload } from './downloadLock';
import { refreshSyncedDownload } from './downloads';
import { requestDrafts } from './drafts';
import { editCheck, offlineCheck, timeline, version, type LibraryProject } from './library';
import { OfflineConflict, syncEdits } from './offlineEdits';
import { acknowledgeWork, decideMove, hasWork, readWork, type MoveDecision, type WorkBase } from './offlineWork';
import { newId } from '../lib/id';
import { verifyPackage } from './packageIntegrity';
import { packageState } from './packageStore';

export type OfflineChoice = Omit<MoveDecision, 'use' | 'requestId'> & {
  label: string; accountId: string; projectId: string; generation: string;
};
export type Selection = OfflineChoice & { use: MoveDecision['use'] };

export type SyncResult = {
  choice?: OfflineChoice;
  state: 'busy' | 'pending' | 'held' | 'conflict' | 'synced' | 'refresh' | 'unavailable';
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
  const project = timeline(await response.json(), item.id);
  signal.throwIfAborted();
  return { ...current, project };
}

function matches(click: Selection, choice: OfflineChoice) {
  return click.accountId === choice.accountId && click.projectId === choice.projectId &&
    click.generation === choice.generation && click.editId === choice.editId && click.clipId === choice.clipId &&
    click.label === choice.label && click.revision === choice.revision && click.etag === choice.etag &&
    click.mine === choice.mine && click.saved === choice.saved;
}

async function syncOne(
  item: LibraryProject, accountId: string, signal: AbortSignal, result: SyncResult, click?: Selection,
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
  const { work, generation, decisions } = await readWork(base, signal);
  check(generation && (!attempt || attempt.token === 'sync/' + generation));
  const checked = await checkAccess(item, accountId, signal);
  check(editCheck(item, accountId));
  for (const decision of decisions ?? []) {
    // A saved-position decision can skip the move entirely. Its snapshot
    // must still be reachable before retiring any work after a restart.
    check(checked.revision > decision.revision ||
      (checked.revision === decision.revision && checked.etag === decision.etag));
  }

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
  // Reproduce the conflict under this lock. The editor can have closed,
  // or a newer comparison can have arrived since the buttons were drawn.
  let active = generation;
  let choices = decisions;
  let latest: number;
  for (;;) {
    try {
      latest = choices ? await syncEdits(base, work.edits, signal, choices) : await syncEdits(base, work.edits, signal);
      break;
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof OfflineConflict) || !error.move) throw error;
      const move = error.move;
      check(move.revision >= checked.revision);
      if (move.revision === checked.revision) {
        check(move.etag === checked.etag && checked.project.clips.find(c => c.id === move.clipId)?.start === move.saved);
      }
      const comparison = { ...move, accountId, projectId: id, generation: active };
      if (!click || !matches(click, comparison)) {
        result.state = 'conflict';
        result.choice = comparison;
        return;
      }
      const { editId, clipId, mine, saved, revision, etag } = move;
      const decision = { editId, clipId, mine, saved, revision, etag, use: click.use, requestId: newId() };
      if (attempt) {
        // Equal positions can diverge again after interrupted retirement.
        // Clear our old marker while the original work still exists, or it
        // would permanently block the new generation on the next visit.
        await packageState(accountId, id, signal, state => {
          check(state.current?.integrity === base.ref.integrity && state.attempt?.token === 'sync/' + active);
          return { publish: state.current };
        });
      }
      // The choice and its request ID must survive even a lost first reply.
      active = await decideMove(base, active, decision, signal);
      choices = [...(choices ?? []).filter(d => d.editId !== editId), decision];
      click = undefined;
      signal.throwIfAborted();
    }
  }
  signal.throwIfAborted();
  result.timeline = work.edits.length > 0;
  const token = 'sync/' + active;

  // A crash between separate stores must never expose an old package
  // without its edits. The same generation can resume past this marker
  // by replaying its original, idempotent requests.
  await packageState(accountId, id, signal, state => {
    check(state.current?.integrity === saved.integrity && (!state.attempt || state.attempt.token === token));
    return { attempt: { token } };
  });
  await acknowledgeWork(base, active, signal);
  // Losing the offline grant leaves the Editor free to finish online.
  // Retain the marker so the stale download cannot be opened or renewed.
  if (!offlineCheck(item, accountId)) {
    result.state = 'synced';
    return;
  }
  result.state = 'refresh';
  await refreshSyncedDownload(item, saved, Math.max(checked.revision, latest), token, signal);
  result.state = 'synced';
}

// Only a fresh Projects visit or Refresh starts sync. Selecting Downloaded
// to inspect local files never initiates a write to the server.
export async function syncOffline(
  rows: LibraryProject[], accountId: string, cancel: AbortSignal,
  blocked: (id: string) => boolean, started: () => void, click?: Selection,
) {
  const results = new Map<string, SyncResult>();
  const visit = AbortSignal.any([cancel, accountSignal()]);
  const access = AbortSignal.any([visit, inspectionSignal()]);
  for (const item of rows) {
    visit.throwIfAborted();
    if (click && (click.accountId !== accountId || click.projectId !== item.id)) continue;
    if (access.aborted || typeof currentSession !== 'object' || currentSession.id !== accountId) break;
    const status: SyncResult = { state: 'pending', timeline: false, drafts: false };
    const lock = new AbortController();
    const signal = AbortSignal.any([lock.signal, access]);
    try {
      // A blocked store affects every story. Bound that initial wait once
      // so a storage outage cannot strand the online library.
      if (!await hasWork(accountId, item.id, AbortSignal.any([signal, AbortSignal.timeout(2500)]))) continue;
      results.set(item.id, status);
      if (item.role !== 'owner' && item.role !== 'editor') {
        status.state = 'held';
        continue;
      }
      check(editCheck(item, accountId));
      if (blocked(item.id) || await holdDownload(accountId, item.id, 'exclusive', signal) !== 'held') {
        status.state = 'busy';
        continue;
      }
      started();
      await syncOne(item, accountId, signal, status, click);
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
