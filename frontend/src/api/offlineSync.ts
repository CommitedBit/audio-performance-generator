import { accountSignal, inspectionSignal, lockDownloads } from './accountScope';
import { accountRequest, currentSession } from './accounts';
import { holdDownload } from './downloadLock';
import { readPublished, refreshSyncedDownload, repairDownload, sameMarker } from './downloads';
import { requestDrafts } from './drafts';
import { documentFor, editCheck, offlineCheck, timeline, version, type LibraryProject } from './library';
import { OfflineConflict, syncEdits } from './offlineEdits';
import {
  acknowledgeWork, hasWork, readRecovery, readWork, recordDecision,
  type Decision, type MoveDecision, type SettingDecision, type TimingDecision, type WorkBase,
} from './offlineWork';
import { sameTiming } from '../store/timelineEdits';
import { newId } from '../lib/id';
import { recoveryPackage, verifyPackage, verifyRecovery, type RecoveryPackage, type SealedPackage } from './packageIntegrity';
import { packageState, type Attempt } from './packageStore';

type Comparison = Omit<MoveDecision, 'use' | 'requestId'> | Omit<TimingDecision, 'use' | 'requestId'> |
  Omit<SettingDecision, 'use' | 'requestId'>;
export type OfflineChoice = Comparison & {
  label: string; accountId: string; projectId: string; generation: string;
};
export type Selection = OfflineChoice & { use: MoveDecision['use'] };

export type SyncResult = {
  choice?: OfflineChoice;
  state: 'busy' | 'pending' | 'repair' | 'missing' | 'held' | 'conflict' | 'synced' | 'refresh' | 'unavailable';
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
  if (click.savedTitle !== choice.savedTitle) return false;
  const previous = 'covered' in click ? click.covered : undefined;
  const current = 'covered' in choice ? choice.covered : undefined;
  if (previous?.length !== current?.length || current?.some((id, i) => id !== previous?.[i])) return false;
  if (('setting' in click ? click.setting : null) !== ('setting' in choice ? choice.setting : null)) return false;
  if (('savedDuration' in click ? click.savedDuration : null) !==
      ('savedDuration' in choice ? choice.savedDuration : null)) return false;
  const values = 'kind' in choice
    ? 'kind' in click && click.rightOnly === choice.rightOnly && sameTiming(click.mine, choice.mine) &&
      sameTiming(click.saved, choice.saved) &&
      (choice.initial === null ? click.initial === null : click.initial && sameTiming(click.initial, choice.initial))
    : click.mine === choice.mine && click.saved === choice.saved;
  return click.accountId === choice.accountId && click.projectId === choice.projectId &&
    click.generation === choice.generation && click.editId === choice.editId && click.clipId === choice.clipId &&
    click.label === choice.label && click.revision === choice.revision && click.etag === choice.etag && values;
}

// A missing seal on an unfamiliar row is not an empty package slot.
function samePackage(actual?: SealedPackage, expected?: SealedPackage) {
  if (expected === undefined) return actual === undefined;
  return actual?.format === expected.format && actual.accountId === expected.accountId &&
    actual.projectId === expected.projectId && actual.role === expected.role &&
    actual.revision === expected.revision && actual.etag === expected.etag && actual.integrity === expected.integrity;
}

async function recover(
  item: LibraryProject, accountId: string, current: SealedPackage | undefined, signal: AbortSignal, result: SyncResult,
): Promise<{ saved: RecoveryPackage; media?: SealedPackage; repaired?: boolean }> {
  const verified = await verifyPackage(current, accountId, item.id, signal).catch(() => undefined);
  signal.throwIfAborted();
  if (verified) return { saved: recoveryPackage(verified), media: verified };

  // Never write over a newer client’s package or another account’s work.
  result.state = 'missing';
  check(current === undefined || (current?.format === 1 && current.accountId === accountId &&
    current.projectId === item.id && current.role === item.role && current.integrity));
  const metadata = await readRecovery(accountId, item.id, signal);
  const copy = metadata && await verifyRecovery(metadata, accountId, item.id, signal);
  check(!copy || !current || copy.integrity === current.integrity);
  check(editCheck(item, accountId));
  if (!offlineCheck(item, accountId)) {
    // The work copy is enough to finish online. Do not reacquire media.
    if (copy) return { saved: copy };
    // Older work has no second copy, but an unreadable Blob may still
    // have the exact descriptor that was sealed with the original edits.
    check(current);
    return { saved: await verifyRecovery(recoveryPackage(current), accountId, item.id, signal) };
  }
  const original = current ?? copy;
  check(original);
  result.state = 'repair';
  const media = await repairDownload(item, accountId, original, signal);
  signal.throwIfAborted();
  check(media.integrity === original.integrity && offlineCheck(item, accountId));
  return { saved: recoveryPackage(media), media, repaired: true };
}

async function syncOne(
  item: LibraryProject, accountId: string, signal: AbortSignal, result: SyncResult, click?: Selection,
) {
  const { id } = item;
  const { current, attempt } = await packageState(accountId, id, signal);
  // A rolled-back server must not see private drafts or edit requests.
  // The live story check also has to reach this account-bound listing.
  if (attempt !== undefined) {
    check(typeof attempt?.token === 'string' && /^sync\/[^/]+$/.test(attempt.token));
    const { minimumRevision, nextGeneration } = attempt;
    if ('minimumRevision' in attempt) {
      check(minimumRevision !== undefined && Number.isSafeInteger(minimumRevision) && minimumRevision >= 0 &&
        item.revision !== null && item.revision >= minimumRevision);
    }
    if ('nextGeneration' in attempt) {
      check(minimumRevision !== undefined && typeof nextGeneration === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(nextGeneration));
    }
  }
  let marker = attempt;
  const { saved, media, repaired } = await recover(item, accountId, current, signal, result);
  let recordings = media;
  check(saved.role === item.role && item.revision !== null && saved.revision <= item.revision);
  const project = timeline(saved.document, id);
  const base: WorkBase = {
    accountId, project, drafts: saved.drafts, etag: saved.etag,
    recovery: saved,
    ref: { id, title: project.name, role: saved.role, revision: saved.revision, integrity: saved.integrity },
  };
  const { work, generation, decisions } = await readWork(base, signal);
  check(generation && (!attempt || attempt.token === 'sync/' + generation || attempt.nextGeneration === generation));
  if (repaired && media) {
    await packageState(accountId, id, signal, state => {
      check(samePackage(state.current, current) && sameMarker(state.attempt, marker));
      return { repair: media };
    });
    const disk = await packageState(accountId, id, signal);
    check(sameMarker(disk.attempt, marker) && disk.current?.integrity === saved.integrity);
    const confirmed = await readPublished(disk.current, accountId, id, signal, 'repair', marker);
    check(confirmed);
    recordings = confirmed;
    check(offlineCheck(item, accountId));
  }
  result.state = 'pending';
  const checked = await checkAccess(item, accountId, signal);
  check(editCheck(item, accountId));
  for (const decision of decisions ?? []) {
    // A saved-position decision can skip the move entirely. Its snapshot
    // must still be reachable before retiring any work after a restart.
    check(checked.revision > decision.revision ||
      (checked.revision === decision.revision && checked.etag === decision.etag));
    if (decision.revision === checked.revision) check((decision.savedTitle ?? project.name) === checked.project.name);
    if (('kind' in decision || 'setting' in decision) && checked.revision === decision.revision) {
      const clip = checked.project.clips.find(c => c.id === decision.clipId);
      check(clip && ('setting' in decision ? clip[decision.setting] === decision.saved : sameTiming(clip, decision.saved)));
    } else if ('savedDuration' in decision && checked.revision === decision.revision) {
      const clip = checked.project.clips.find(c => c.id === decision.clipId);
      check(clip && clip.start === decision.saved && clip.duration === decision.savedDuration);
    }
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
      latest = await syncEdits(base, work.edits, signal, choices, checked);
      break;
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof OfflineConflict)) throw error;
      let decision: Decision;
      if (error.edges) {
        decision = error.edges.decision;
        check(decision.revision > checked.revision ||
          (decision.revision === checked.revision && decision.etag === checked.etag &&
           JSON.stringify(documentFor(error.edges.snapshot)) === JSON.stringify(documentFor(checked.project))));
      } else {
        const detailed = error.setting ?? error.timing;
        const dispute = detailed?.comparison ?? error.move;
        if (!dispute) throw error;
        check(dispute.revision >= checked.revision);
        if (dispute.revision === checked.revision) {
          check(dispute.etag === checked.etag);
          if (detailed) check(JSON.stringify(documentFor(detailed.snapshot)) === JSON.stringify(documentFor(checked.project)));
          else {
            const clip = checked.project.clips.find(c => c.id === dispute.clipId);
            check(clip && clip.start === dispute.saved &&
              (error.move?.savedDuration === undefined || clip.duration === error.move.savedDuration));
          }
        }
        const comparison = { ...dispute, accountId, projectId: id, generation: active };
        if (!click || !matches(click, comparison)) {
          result.state = 'conflict';
          result.choice = comparison;
          return;
        }
        const { editId, clipId, revision, etag } = dispute;
        const fields = { editId, clipId, revision, etag, use: click.use, requestId: newId(),
          ...(dispute.savedTitle && { savedTitle: dispute.savedTitle }) };
        const covered = detailed?.comparison.covered ? { covered: detailed.comparison.covered } : {};
        if ('kind' in dispute) {
          decision = { ...fields, kind: 'timing', initial: dispute.initial, mine: dispute.mine, saved: dispute.saved,
            ...(dispute.rightOnly && { rightOnly: true }), ...covered };
        } else if (error.setting) {
          decision = { ...fields, setting: error.setting.comparison.setting, mine: dispute.mine, saved: dispute.saved, ...covered };
        } else {
          const savedDuration = error.move?.savedDuration;
          decision = { ...fields, mine: dispute.mine, saved: dispute.saved,
            ...(savedDuration !== undefined && { savedDuration }) };
        }
      }
      if (marker) {
        // These stores commit separately. Keep the confirmed revision
        // bound to either side of this exact generation change on restart.
        const next: Attempt | undefined = marker.minimumRevision === undefined ? undefined :
          { token: 'sync/' + active, minimumRevision: marker.minimumRevision, nextGeneration: newId() };
        await packageState(accountId, id, signal, state => {
          check(samePackage(state.current, media ?? current) && sameMarker(state.attempt, marker));
          return next ? { attempt: next } : { release: true };
        });
        marker = next;
      }
      // The choice and its request ID must survive even a lost first reply.
      active = marker ? await recordDecision(base, active, decision, signal, marker.nextGeneration)
        : await recordDecision(base, active, decision, signal);
      choices = [...(choices ?? []).filter(d => d.editId !== decision.editId), decision];
      click = undefined;
      signal.throwIfAborted();
    }
  }
  signal.throwIfAborted();
  result.timeline = work.edits.length > 0;
  const token = 'sync/' + active;
  // The grant may return long after retirement. A fresh manifest must
  // still include the last confirmed edit, even after a browser restart.
  const minimumRevision = Math.max(checked.revision, latest);

  // A crash between separate stores must never expose an old package
  // without its edits. The same generation can resume past this marker
  // by replaying its original, idempotent requests.
  await packageState(accountId, id, signal, state => {
    check(samePackage(state.current, media ?? current) && sameMarker(state.attempt, marker));
    return { attempt: { token, minimumRevision } };
  });
  await acknowledgeWork(base, active, signal);
  // Losing the offline grant leaves the Editor free to finish online.
  // Retain the marker so the stale download cannot be opened or renewed.
  if (!recordings || !offlineCheck(item, accountId)) {
    result.state = 'synced';
    return;
  }
  result.state = 'refresh';
  await refreshSyncedDownload(item, recordings, minimumRevision, token, signal);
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
