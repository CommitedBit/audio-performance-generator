import { createStore, promisifyRequest } from 'idb-keyval';
import { newId } from '../lib/id';
import { MIN_CLIP_SECONDS } from '../lib/trim';
import {
  applyEdit, sameTiming, timingOf, type ClipTiming, type TimelineEdit,
} from '../store/timelineEdits';
import { combineTiming, coversLater, finalTiming, laterTiming, rightTrimGroup } from './offlineTiming';
import { isSetting, settingGroup, type Setting } from './offlineSettings';
import type { Clip, Project } from '../types/timeline';
import { validVariants, type DraftKind, type Submission, type Variant } from './drafts';
import type { OfflineRef } from './offlineFiles';
import { normalizeRecovery, type RecoveryPackage } from './packageIntegrity';

export type WorkBase = {
  accountId: string; ref: OfflineRef; project: Project; drafts: Record<DraftKind, Variant[]>; etag: string;
  recovery?: RecoveryPackage;
};
export type OfflineWork = {
  edits: readonly TimelineEdit[];
  drafts: Partial<Record<DraftKind, Submission[]>>;
};
// A replacement is submitted against the verified comparison, which can
// already include a rename absent from the original offline package.
type ComparisonTitle = { savedTitle?: string };
type NumericDecision = ComparisonTitle & {
  editId: string; clipId: string; mine: number; saved: number; revision: number;
  etag: string; use: 'mine' | 'saved'; requestId: string;
};
export type MoveDecision = NumericDecision & { savedDuration?: number; matched?: true };
export type EdgeDecision = ComparisonTitle & {
  kind: 'edges'; editId: string; clipId: string; revision: number; etag: string;
  saved: ClipTiming; combined: ClipTiming; covered?: readonly string[];
};
// Retain the first opposing edge or the cut that made a position-only
// choice unsafe. A second race can undo that cut before confirmation.
export type TimingDecision = Omit<NumericDecision, 'mine' | 'saved'> & {
  // Older decisions must replay the original full timing body and ID.
  rightOnly?: true;
  matched?: true;
  kind: 'timing'; initial: ClipTiming | null; mine: ClipTiming; saved: ClipTiming; covered?: readonly string[];
};
export type SettingDecision = NumericDecision & { setting: Setting; covered?: readonly string[] };
export type Decision = MoveDecision | EdgeDecision | TimingDecision | SettingDecision;
type Restored = { work: OfflineWork; generation?: string; project: Project; decisions?: readonly Decision[] };

export class OfflineWorkError extends Error {}

function check(valid: unknown): asserts valid {
  if (!valid) throw new OfflineWorkError('Local changes do not match this download. Keep the browser data and reopen the original project.');
}

function record(item: unknown, size?: number) {
  return item && typeof item === 'object' && Object.getPrototypeOf(item) === Object.prototype &&
    (size === undefined || Object.keys(item).length === size);
}

function list(items: unknown) {
  if (!Array.isArray(items)) return false;
  const keys = Object.keys(items);
  return keys.length === items.length && keys.every((key, index) => key === String(index));
}

function uuid(id: unknown) {
  return typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
}

// The same before values and trim bounds must still be valid when this
// sequence is eventually submitted to the server.
function replay(clip: Clip, edit: TimelineEdit) {
  const { kind, before, after } = edit;
  const minimum = Math.min(MIN_CLIP_SECONDS, clip.duration);
  const source = clip.sourceDuration!;
  if (kind === 'timing') {
    check(record(before, 3) && record(after, 3) && sameTiming(clip, before) && !sameTiming(before, after));
    check([after.start, after.offset, after.duration].every(n => Number.isFinite(n) && n >= 0));
  } else {
    check(['move', 'trimStart', 'trimEnd', 'gain', 'fadeIn', 'fadeOut'].includes(kind));
    const field = kind === 'move' ? 'start' : kind === 'trimStart' ? 'offset' : kind === 'trimEnd' ? 'duration' : kind;
    check(before === clip[field] && Number.isFinite(after) && after >= 0 && after !== before);
    if (kind === 'trimStart') {
      check(after >= clip.offset - Math.min(clip.start, clip.offset) && after <= clip.offset + (clip.duration - minimum));
    }
    if (kind === 'trimEnd') check(after <= Math.max(minimum, source - clip.offset));
  }
  const next = applyEdit(clip, edit);
  check(next.duration >= minimum && next.offset < source && next.offset + next.duration - source <= 1e-9 &&
    Number.isFinite(next.start + next.duration) && Number.isFinite(next.fadeIn! + next.fadeOut!));
  return next;
}

function restore(base: WorkBase, work: OfflineWork, decisions?: readonly Decision[]): Project {
  check(record(work, 2) && list(work.edits) && record(work.drafts));
  const ids = new Set<string>();
  // Keep the placement just before each contested move or trim. The final
  // placement can depend on several later gestures on the same clip.
  const placements = new Map<string, { edit: TimelineEdit; source: Clip }>();
  const clips = new Map(base.project.clips.map(clip => [clip.id, clip]));
  for (const edit of work.edits) {
    check(record(edit, 7) && edit.projectId === base.ref.id && edit.baseRevision === base.ref.revision &&
      uuid(edit.editId) && !ids.has(edit.editId));
    ids.add(edit.editId);
    const clip = clips.get(edit.clipId);
    check(clip);
    if (decisions && edit.kind !== 'timing') {
      placements.set(edit.editId, { edit, source: clip });
    }
    clips.set(clip.id, replay(clip, edit));
  }
  for (const [kind, items] of Object.entries(work.drafts)) {
    check((kind === 'voice' || kind === 'music' || kind === 'sfx') && list(items));
    const targets = new Map<string | null, number>(base.drafts[kind].map(v => [v.id, v.revision]));
    targets.set(null, 0);
    for (const item of items) {
      check(record(item, 4) && uuid(item.requestId) && !ids.has(item.requestId) &&
        targets.has(item.id) && targets.get(item.id) === item.revision);
      ids.add(item.requestId);
      targets.delete(item.id);
      const { value } = item;
      check(record(value, 2) && record(value.settings, 3) && validVariants([{ ...value, id: 'local', revision: 1 }]));
      check(![value.text, value.settings.model, value.settings.voice].some(s => /[\uD800-\uDFFF]/u.test(s)));
    }
  }
  if (decisions) {
    // The disputed edit starts the comparison, but later offline drags
    // on that same clip determine the position the user actually chose.
    const targets = new Map<string, number>();
    const decidedTiming = new Set<string>();
    const ends = new Map<string, TimingDecision>();
    const positions = new Map<string, MoveDecision>();
    const decidedSettings = new Set<string>();
    for (const edit of work.edits) {
      if (edit.kind !== 'move') continue;
      targets.set(edit.clipId, edit.after);
    }
    for (const choice of decisions) {
      check(record(choice) && Number.isSafeInteger(choice.revision) && choice.revision > base.ref.revision &&
        typeof choice.etag === 'string' && /^"[1-9]\d*-[a-f0-9]{64}"$/.test(choice.etag) &&
        choice.etag.startsWith('"' + choice.revision + '-'));
      const renamed = Number('savedTitle' in choice);
      if (renamed) check(typeof choice.savedTitle === 'string' && choice.savedTitle.trim() &&
        !choice.savedTitle.includes('\0') && [...choice.savedTitle].length <= 160 && choice.savedTitle !== base.project.name);
      const placement = placements.get(choice.editId);
      check(placement && placement.edit.clipId === choice.clipId);
      const { edit } = placement;
      const earlier = ends.get(edit.clipId);
      const selected = earlier?.[earlier.use];
      // An earlier duration choice changes the timing a later disputed
      // move must preserve, even if the user kept the saved duration.
      const position = positions.get(edit.clipId);
      const source = selected ? { ...placement.source, duration: selected.duration, offset: selected.offset } :
        position ? { ...placement.source, start: position[position.use] } : placement.source;
      if ('setting' in choice) {
        check(isSetting(edit) && edit.kind === choice.setting);
        const { later, mine } = settingGroup(work.edits, edit);
        check(record(choice, (later.length ? 10 : 9) + renamed) && uuid(choice.requestId) && !ids.has(choice.requestId) &&
          (choice.use === 'mine' || choice.use === 'saved') && Number.isFinite(choice.saved) && choice.saved >= 0 &&
          choice.mine === mine && mine !== choice.saved && coversLater(choice.covered, later) &&
          (!later.length || list(choice.covered)));
        for (const gesture of [edit, ...later]) {
          check(!decidedSettings.has(gesture.editId));
          decidedSettings.add(gesture.editId);
        }
        ids.add(choice.requestId);
        continue;
      }
      check(!isSetting(edit));
      if (position) check(edit.kind === 'trimEnd' &&
        work.edits.indexOf(placements.get(position.editId)!.edit) < work.edits.indexOf(edit));
      const later = laterTiming(work.edits, edit).filter(e =>
        !earlier?.covered?.includes(e.editId) && !(position && e.kind === 'move'));
      const coupled = edit.kind === 'move' && later.some(e => e.kind === 'trimStart');
      if ('kind' in choice) {
        check(record(choice.saved, 3));
        if (edit.kind === 'move') {
          check(choice.kind === 'timing' && (coupled ? choice.initial === null : choice.initial !== null));
        }
        const right = 'rightOnly' in choice ? rightTrimGroup(edit, later, source, choice.saved, choice.initial) : undefined;
        if ('rightOnly' in choice) {
          check(choice.kind === 'timing' && choice.rightOnly === true && right && !earlier);
          if (choice.initial !== null) {
            check(record(choice.initial, 3) && choice.initial.offset !== source.offset);
            replay(source, { ...edit, kind: 'timing', before: timingOf(source), after: choice.initial });
          }
          ends.set(edit.clipId, choice);
        } else if (earlier) {
          check(edit.kind === 'move' && work.edits.indexOf(placements.get(earlier.editId)!.edit) < work.edits.indexOf(edit));
        }
        const scope = right?.cuts ?? later;
        check(coversLater(choice.covered, scope) && (!scope.length || list(choice.covered)));
        // A right-only choice may coexist with a separate move decision.
        check(!decidedTiming.has(choice.clipId));
        if (!right) decidedTiming.add(choice.clipId);
        if (edit.kind === 'move' || scope.some(e => e.kind === 'move')) {
          check(targets.delete(choice.clipId));
        }
        const matched = 'matched' in choice;
        if (matched) check(choice.kind === 'timing' && choice.matched === true && choice.use === 'saved' &&
          right && later.some(e => e.kind === 'move') && sameTiming(choice.saved, right.mine));
        const extra = Number(scope.length > 0) + Number(!!right) + Number(matched) + renamed;
        const initial = choice.kind === 'edges' ? choice.saved : choice.initial;
        const mine = choice.kind === 'edges' ? choice.combined : choice.mine;
        check(record(mine, 3));
        if (right) {
          check(sameTiming(right.mine, mine));
        } else if (edit.kind === 'move' && initial !== null) {
          check(record(initial, 3) && (source.offset !== initial.offset || source.duration !== initial.duration));
          replay(source, { ...edit, kind: 'timing', before: timingOf(source), after: initial });
          check(sameTiming(mine, finalTiming(source, edit, later)));
        } else if (edit.kind === 'trimEnd' && choice.kind === 'timing' && initial !== null &&
            record(initial, 3) && sameTiming(initial, mine)) {
          // The peer's new left handle crossed a selected right cut.
          // Only the already chosen source end can anchor this alternative.
          const prior = rightTrimGroup(edit, later, source, initial, initial);
          check(prior && later.every(e => e.kind === 'trimEnd') && sameTiming(prior.mine, mine));
        } else if (initial !== null) {
          check(record(initial, 3));
          const remote = replay(source, { ...edit, kind: 'timing', before: timingOf(source), after: initial });
          try {
            const combined = combineTiming(source, edit, later, remote);
            check(combined && sameTiming(combined, mine));
          } catch { throw new OfflineWorkError('The saved trim could not be verified. Keep the original download.'); }
        } else check(sameTiming(mine, finalTiming(source, edit, later)));
        if (choice.kind === 'edges') check(record(choice, 7 + extra));
        else {
          check(choice.kind === 'timing' && record(choice, 10 + extra) && uuid(choice.requestId) && !ids.has(choice.requestId) &&
            (choice.use === 'saved' || choice.use === 'mine'));
          ids.add(choice.requestId);
        }
        // A later cut can restore the original placement. In that case
        // the local replay has already checked the original geometry.
        const remote = sameTiming(source, choice.saved) ? source :
          replay(source, { ...edit, kind: 'timing', before: timingOf(source), after: choice.saved });
        if (!matched) replay(remote, { ...edit, kind: 'timing', before: choice.saved, after: mine });
        continue;
      }
      const matched = 'matched' in choice;
      if (matched) {
        check(choice.matched === true && choice.use === 'saved' && choice.mine === choice.saved &&
          choice.savedDuration !== undefined && later.some(e => e.kind === 'trimEnd') &&
          later.every(e => e.kind === 'trimEnd' || e.kind === 'move'));
      }
      if (choice.savedDuration !== undefined && (!matched || choice.savedDuration !== source.duration)) {
        replay(source, { ...edit, kind: 'trimEnd', before: source.duration, after: choice.savedDuration });
      }
      check(record(choice, (choice.savedDuration === undefined ? 8 : 9) + renamed + Number(matched)) &&
        uuid(choice.requestId) && !ids.has(choice.requestId) && (choice.use === 'mine' || choice.use === 'saved') &&
        edit.kind === 'move' && !coupled && targets.get(choice.clipId) === choice.mine &&
        Number.isFinite(choice.mine) && Number.isFinite(choice.saved) && choice.saved >= 0 && (matched || choice.mine !== choice.saved));
      // A dependent cut starts at the chosen position. The original
      // queue may still have some of the resolved drags after the cut.
      positions.set(edit.clipId, choice);
      ids.add(choice.requestId);
      targets.delete(choice.clipId);
    }
  }
  return { ...base.project, clips: [...clips.values()] };
}

type Binding = Pick<RecoveryPackage, 'accountId' | 'projectId' | 'revision' | 'integrity' | 'etag'>;

// IndexedDB transactions cannot wait for WebCrypto. Check the association
// here. Recovery must also verify the seal before trusting the contents.
function boundRecovery(value: unknown, binding: Binding) {
  let saved: RecoveryPackage;
  try { saved = normalizeRecovery(value); }
  catch { throw new OfflineWorkError('Could not verify the recovery data. Keep this browser’s local changes.'); }
  check(saved.accountId === binding.accountId && saved.projectId === binding.projectId &&
    saved.revision === binding.revision && saved.integrity === binding.integrity && saved.etag === binding.etag);
  return saved;
}

function snapshotRecovery({ recovery, accountId, ref, etag }: WorkBase) {
  if (recovery === undefined) return;
  const saved = boundRecovery(recovery, {
    accountId, projectId: ref.id, revision: ref.revision, integrity: ref.integrity, etag,
  });
  check(saved.role === ref.role);
  return saved;
}

function storedRecovery(cursor: IDBCursorWithValue, accountId: string, projectId: string) {
  const row = cursor.value;
  check(record(row) && row.accountId === accountId && row.projectId === projectId &&
    uuid(row.generation) && record(row.work, 2));
  // Format 3 keeps older clients from dropping the only surviving base
  // on their next edit. Decisions are optional only in this format.
  const recoverable = row.format === 3;
  const decided = Object.hasOwn(row, 'decisions');
  check(recoverable || row.format === (decided ? 2 : 1));
  check(Object.keys(row).length === 8 + Number(recoverable) + Number(decided));
  if (decided) check(list(row.decisions) && row.decisions.length);
  if (recoverable) return boundRecovery(row.recovery, row);
}

function read(base: WorkBase, cursor: IDBCursorWithValue | null): Restored {
  if (!cursor) return { work: { edits: [], drafts: {} }, project: base.project };
  const saved = storedRecovery(cursor, base.accountId, base.ref.id);
  const row = cursor.value;
  check((!saved || saved.role === base.ref.role) && row.revision === base.ref.revision &&
    row.integrity === base.ref.integrity && row.etag === base.etag);
  const project = restore(base, row.work, row.decisions);
  return { work: row.work, generation: row.generation, project, ...(row.decisions && { decisions: row.decisions }) };
}

let database: ReturnType<typeof createStore> | undefined;

async function transaction<T>(
  key: string[], signal: AbortSignal, mode: 'readonly' | 'readwrite',
  handle: (cursor: IDBCursorWithValue | null, store: IDBObjectStore) => T,
): Promise<T> {
  signal.throwIfAborted();
  const open = database ??= createStore('story-offline-work', 'work');
  const limit = new AbortController();
  const stop = AbortSignal.any([signal, limit.signal]);
  const timer = setTimeout(() => limit.abort(), 30_000);
  let opened = false;
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => {
      // Sync may cancel before our timeout. Retrying a blocked open must
      // get a fresh promise without discarding another caller’s connection.
      if (database === open && (!opened || limit.signal.aborted)) database = undefined;
      reject(stop.reason);
    };
    stop.addEventListener('abort', cancel, { once: true });
  });
  try {
    const result = open(mode, async store => {
      stop.throwIfAborted();
      opened = true;
      const tx = store.transaction;
      const abort = () => {
        try { tx.abort(); } catch { /* Already complete. */ }
      };
      stop.addEventListener('abort', abort, { once: true });
      let error: unknown;
      let value!: T;
      try {
        // Cursor distinguishes a corrupt undefined value from an absent key.
        // Compare and write in this callback while the transaction is active.
        const request = store.openCursor(key);
        request.onsuccess = () => {
          if (stop.aborted) return;
          try { value = handle(request.result, store); }
          catch (cause) { error = cause; abort(); }
        };
        await promisifyRequest(tx);
        return value;
      } catch (cause) {
        throw error ?? cause;
      } finally {
        stop.removeEventListener('abort', abort);
      }
    });
    const value = await Promise.race([result, cancelled]);
    stop.throwIfAborted();
    return value;
  } catch (cause) {
    signal.throwIfAborted();
    if (cause instanceof OfflineWorkError) throw cause;
    if (cause instanceof DOMException && cause.name === 'QuotaExceededError') {
      throw new OfflineWorkError('Browser storage is full. Free space and retry saving.');
    }
    throw new OfflineWorkError('Browser storage is unavailable. Allow storage and try again.');
  } finally {
    stop.removeEventListener('abort', cancel);
    clearTimeout(timer);
  }
}

export function hasWork(accountId: string, projectId: string, signal: AbortSignal) {
  return transaction([accountId, projectId], signal, 'readonly', cursor => !!cursor);
}

export function readRecovery(accountId: string, projectId: string, signal: AbortSignal): Promise<RecoveryPackage | undefined> {
  return transaction([accountId, projectId], signal, 'readonly',
    cursor => cursor ? storedRecovery(cursor, accountId, projectId) : undefined);
}

export function readWork(base: WorkBase, signal: AbortSignal) {
  return transaction([base.accountId, base.ref.id], signal, 'readonly', cursor => read(base, cursor));
}

export async function writeWork(
  base: WorkBase, work: OfflineWork, expected: string | undefined, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const { accountId, ref: { id: projectId, revision, integrity }, etag } = base;
  const key = [accountId, projectId];
  let snapshot: OfflineWork;
  try { snapshot = structuredClone(work); }
  catch { throw new OfflineWorkError('Could not save these changes. Check your edits and try again.'); }
  restore(base, snapshot);
  const metadata = snapshotRecovery(base);
  return transaction(key, signal, 'readwrite', (cursor, store) => {
    const current = read(base, cursor);
    if (current.decisions) throw new OfflineWorkError('Reconnect to finish syncing timeline changes before editing.');
    if (current.generation !== expected) {
      throw new OfflineWorkError('Another window changed this project. Reopen it before saving again.');
    }
    const generation = newId();
    const recovery = cursor?.value.recovery ?? metadata;
    store.put({ format: recovery ? 3 : 1, accountId, projectId, revision, integrity, etag,
      generation, work: snapshot, ...(recovery && { recovery }) }, key);
    return generation;
  });
}

export async function recordDecision(
  base: WorkBase, generation: string, decision: Decision, signal: AbortSignal, next = newId(),
): Promise<string> {
  signal.throwIfAborted();
  const key = [base.accountId, base.ref.id];
  const choice = structuredClone(decision);
  const metadata = snapshotRecovery(base);
  return transaction(key, signal, 'readwrite', (cursor, store) => {
    const current = read(base, cursor);
    if (!cursor || current.generation !== generation) {
      throw new OfflineWorkError('The saved work changed. Reopen Projects to compare the positions again.');
    }
    const decisions = [...(current.decisions ?? [])];
    const index = decisions.findIndex(d => d.editId === choice.editId);
    const peerCut = 'kind' in choice && choice.kind === 'timing' && choice.initial !== null &&
      record(choice.saved, 3) && record(choice.initial, 3) &&
      current.work.edits.some(e => e.editId === choice.editId && e.kind === 'move') &&
      sameTiming(choice.saved, choice.initial);
    if (index < 0) {
      if ('kind' in choice && choice.kind === 'timing') check(choice.initial === null || peerCut);
      decisions.push(choice);
    } else {
      const previous = decisions[index];
      check(choice.revision > previous.revision && 'requestId' in choice);
      if ('requestId' in previous) check(choice.requestId !== previous.requestId);
      if ('kind' in previous) {
        check('kind' in choice && choice.kind === 'timing');
        if (previous.kind === 'timing') check(previous.use === 'mine');
        const initial = previous.kind === 'edges' ? previous.saved : previous.initial;
        if (previous.kind === 'timing' && previous.rightOnly && !choice.rightOnly) {
          if (choice.initial !== null) check(sameTiming(choice.initial, previous.mine) && sameTiming(choice.mine, previous.mine));
          else check(choice.covered?.some(id => current.work.edits.some(e => e.editId === id && e.kind === 'move')));
        } else if (previous.kind === 'timing' && previous.rightOnly && choice.rightOnly &&
            previous.saved.offset !== choice.saved.offset) {
          check(choice.initial === null || sameTiming(choice.initial, choice.saved));
          const clip = base.project.clips.find(c => c.id === choice.clipId);
          check(clip);
          try {
            const combined = combineTiming({ ...clip, ...previous.saved }, {
              editId: previous.requestId, kind: 'trimEnd', projectId: base.ref.id, clipId: clip.id,
              before: previous.saved.duration, after: previous.mine.duration, baseRevision: previous.revision,
            }, [], { ...clip, ...choice.saved });
            check(combined && sameTiming(combined, choice.mine));
          } catch { throw new OfflineWorkError('The saved trim could not be verified. Keep the original download.'); }
        } else check(initial === null ? choice.initial === null : choice.initial && sameTiming(initial, choice.initial));
      } else if ('setting' in previous) {
        check(previous.use === 'mine' && 'setting' in choice && previous.setting === choice.setting);
      } else if ('kind' in choice) {
        check(previous.use === 'mine' && peerCut);
      } else check(!previous.matched && !('setting' in choice));
      decisions[index] = choice;
    }
    restore(base, current.work, decisions);
    check(uuid(next) && next !== generation);
    const recovery = cursor.value.recovery ?? metadata;
    store.put({ ...cursor.value, format: recovery ? 3 : 2, generation: next, decisions,
      ...(recovery && { recovery }) }, key);
    return next;
  });
}

// A newer edit can land while a server reply is in flight. Validate and
// remove the confirmed generation in the same transaction as the read.
export async function acknowledgeWork(base: WorkBase, generation: string, signal: AbortSignal): Promise<void> {
  const key = [base.accountId, base.ref.id];
  return transaction(key, signal, 'readwrite', (cursor, store) => {
    if (!cursor || read(base, cursor).generation !== generation) {
      throw new OfflineWorkError('The saved work changed. Reopen Projects to check what still needs syncing.');
    }
    store.delete(key);
  });
}
