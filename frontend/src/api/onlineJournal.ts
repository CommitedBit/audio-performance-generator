import { createStore, del, get, keys, set } from 'idb-keyval';
import { newId } from '../lib/id';
import type { Clip, Project } from '../types/timeline';
import { applyEdit, changesTiming, sameTiming, type ClipTiming, type TimelineEdit } from '../store/timelineEdits';
import type { ProjectState } from '../store/useProjectStore';

type Server = NonNullable<ProjectState['server']>;
type Original = Pick<Clip, 'id' | 'audioId' | 'start' | 'offset' | 'duration' | 'gain' | 'fadeIn' | 'fadeOut'>;
type Entry = {
  account: string;
  project: string;
  etag: string;
  originals: Original[];
  edits: readonly TimelineEdit[];
  parents: (string | undefined)[];
  timing?: (ClipTiming | undefined)[];
};

let database: ReturnType<typeof createStore> | undefined;
function db() {
  return database ??= createStore('story-online-edits-v1', 'pending');
}

// A tab owns a distinct queue, even for the same signed-in Editor. A freshly
// opened tab may only recover a queue after the original writer has gone.
function claim(key: string, scope: AbortSignal, parents: WeakMap<TimelineEdit, string>, origins: TimingOrigins) {
  return new Promise<OnlineJournal | undefined>((resolve, reject) => {
    void navigator.locks.request(key, { ifAvailable: true }, lock => {
      scope.throwIfAborted();
      if (!lock) return resolve(undefined);
      return new Promise<void>(release => {
        resolve(writer(key, scope, release, parents, origins));
      });
    }).catch(reject);
  });
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Pending edits do not match this story. Keep the browser data and check the saved version.');
}

function revision(tag: string) {
  const match = typeof tag === 'string' && /^"([1-9]\d*)-[a-f0-9]{64}"$/.exec(tag);
  requireValid(match && Number.isSafeInteger(Number(match[1])));
  return Number(match[1]);
}

function original({ id, audioId, start, offset, duration, gain, fadeIn, fadeOut }: Original): Original {
  return { id, audioId, start, offset, duration, gain, fadeIn, fadeOut };
}

type TimingOrigins = WeakMap<TimelineEdit, ClipTiming>;

function restore(entry: Entry, server: Server, parents: WeakMap<TimelineEdit, string>, origins: TimingOrigins) {
  const base = revision(entry.etag);
  requireValid(entry.account === server.accountId && entry.project === server.id &&
    base <= server.revision && (base !== server.revision || server.etag === entry.etag) &&
    Array.isArray(entry.edits) && entry.edits.length && Array.isArray(entry.parents) &&
    entry.parents.length === entry.edits.length && Array.isArray(entry.originals) &&
    (entry.timing === undefined || Array.isArray(entry.timing) && entry.timing.length === entry.edits.length));

  // Reuse only the edited clips' numeric baseline. Text, tracks and audio
  // are available exclusively from the new, authorized server response.
  const originals = new Map(entry.originals.map(c => [c.id, c]));
  requireValid(originals.size === entry.originals.length &&
    originals.size === new Set(entry.edits.map(e => e.clipId)).size);
  const clean: Project = { ...server.clean, clips: server.clean.clips.map(clip => {
    const old = originals.get(clip.id);
    if (!old) return clip;
    requireValid(old.audioId === clip.audioId &&
      [old.start, old.offset, old.duration, old.gain, old.fadeIn, old.fadeOut].every(validNumber) &&
      old.duration > 0 && old.offset + old.duration <= clip.sourceDuration! + 1e-9);
    if (base === server.revision) requireValid(Object.entries(original(clip)).every(
      ([key, value]) => old[key as keyof Original] === value));
    return { ...clip, ...original(old) };
  }) };
  const clips = new Map(clean.clips.map(c => [c.id, c]));
  const ids = new Set<string>();
  const seenTiming = new Set<string>();
  entry.edits.forEach((e, i) => {
    let clip = clips.get(e.clipId);
    const tag = entry.parents[i];
    requireValid(clip && originals.has(e.clipId) && e.projectId === server.id &&
      typeof e.editId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(e.editId) && !ids.has(e.editId) &&
      Object.keys(e).length === 7 && Number.isSafeInteger(e.baseRevision) &&
      e.baseRevision >= 1 && e.baseRevision <= base);
    ids.add(e.editId);
    if (tag !== undefined) {
      const parent = revision(tag);
      requireValid(e.baseRevision <= parent && parent <= base);
      parents.set(e, tag);
    }
    const timing = entry.timing?.[i];
    if (timing !== undefined) {
      // A merged receipt can advance the clean timeline past an
      // unresolved cut. Only its first gesture can need older geometry.
      requireValid(changesTiming(e) && !seenTiming.has(clip.id) && e.baseRevision < base &&
        Object.keys(timing).length === 3 && [timing.start, timing.offset, timing.duration].every(validNumber) &&
        timing.duration > 0 && timing.offset + timing.duration <= clip.sourceDuration! + 1e-9 &&
        Number.isFinite(timing.start + timing.duration));
      origins.set(e, timing);
      clip = { ...clip, ...timing };
    }
    if (changesTiming(e)) seenTiming.add(clip.id);
    if (e.kind === 'timing') {
      requireValid(Object.keys(e.before).length === 3 && sameTiming(clip, e.before) &&
        Object.keys(e.after).length === 3 &&
        [e.after.start, e.after.duration, e.after.offset].every(validNumber));
    } else {
      requireValid(['move','trimStart','trimEnd','gain','fadeIn','fadeOut'].includes(e.kind) &&
        validNumber(e.before) && validNumber(e.after));
    }
    const next = applyEdit(clip, e);
    requireValid(next.duration > 0 && next.offset + next.duration <= clip.sourceDuration! + 1e-9 &&
      Number.isFinite(next.start + next.duration) && Number.isFinite(next.fadeIn! + next.fadeOut!));
    clips.set(clip.id, next);
  });
  return { clean, revision: base, etag: entry.etag,
    project: { ...clean, clips: [...clips.values()] }, pendingEdits: entry.edits };
}

function validNumber(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function writer(key: string, scope: AbortSignal, release: () => void,
  parents: WeakMap<TimelineEdit, string>, origins: TimingOrigins) {
  const controller = new AbortController();
  const lifetime = AbortSignal.any([controller.signal, scope]);
  let tail = Promise.resolve();
  // Stop accepting work immediately, but keep even a signed-out writer's
  // queue exclusive until its last checkpoint or deletion settles.
  lifetime.addEventListener('abort', () => { void tail.then(release); }, { once: true });
  let previous: readonly TimelineEdit[] | undefined;
  let failed = false;
  function write(state: ProjectState) {
    if (lifetime.aborted) return;
    const { server, pendingEdits: edits } = state;
    if (!server || !server.editReceipts || !server.mergeEdits || server.role === 'viewer') return;
    if (previous === edits && !failed) return;
    const empty = !previous && !edits.length;
    previous = edits;
    if (empty) return;
    const changed = new Set(edits.map(e => e.clipId));
    const value: Entry = { account: server.accountId, project: server.id, etag: server.etag, edits,
      originals: server.clean.clips.filter(c => changed.has(c.id)).map(original),
      parents: edits.map(e => parents.get(e)), timing: edits.map(e => origins.get(e)) };
    // Include new edits made while a request is in flight. An older ACK
    // must never remove the suffix or overwrite a more recent checkpoint.
    tail = tail.then(async () => {
      if (edits.length) await set(key, value, db());
      else await del(key, db());
      failed = false;
    }).catch(() => { failed = true; });
  }
  return {
    write,
    async flush(state: ProjectState) {
      lifetime.throwIfAborted();
      write(state);
      await tail;
      if (failed) throw new Error('Could not save on this device. Keep this tab open and retry the save.');
    },
    async discard() {
      lifetime.throwIfAborted();
      // Only a confirmed user action can remove an unacknowledged edit.
      // Queue the delete behind older checkpoints and ahead of any new edit.
      const removal = tail.then(() => del(key, db()));
      tail = removal.catch(() => { failed = true; });
      previous = undefined;
      try { await removal; }
      catch { throw new Error('Could not discard changes on this device. Keep this tab open and try again.'); }
    },
    close() {
      controller.abort();
    },
  };
}
export type OnlineJournal = ReturnType<typeof writer> & { recovered?: TimelineEdit };

type Recovery = {
  journal?: OnlineJournal;
  restored?: ReturnType<typeof restore>;
  issue?: Server['journalIssue'];
};

export async function resumeEdits(
  server: Server, scope: AbortSignal, parents: WeakMap<TimelineEdit, string>, origins: TimingOrigins,
): Promise<Recovery> {
  if (!server.editReceipts || !server.mergeEdits || server.role === 'viewer') return {};
  const found: Recovery = {};
  try {
    if (!globalThis.indexedDB || !globalThis.navigator?.locks) return { issue: 'unavailable' };
    const prefix = 'story-edits/' + encodeURIComponent(server.accountId) + '/' + encodeURIComponent(server.id) + '/';
    for (const key of await keys(db())) {
      if (typeof key !== 'string' || !key.startsWith(prefix)) continue;
      scope.throwIfAborted();
      const journal = await claim(key, scope, parents, origins);
      scope.throwIfAborted();
      if (!journal) continue;
      let keep = false;
      try {
        const value = await get<Entry>(key, db());
        scope.throwIfAborted();
        if (value === undefined) continue;
        // Two tabs can have different parents. Never append one tab's
        // gestures to the other or classify a still-open tab as abandoned.
        if (found.journal) {
          found.issue = 'additional';
          break;
        }
        try { found.restored = restore(value, server, parents, origins); }
        catch {
          // A version restore may have removed the source clip. Retain the
          // record separately and only show data from the authorized GET.
          found.issue = 'unmatched';
          continue;
        }
        journal.recovered = found.restored.pendingEdits[0];
        found.journal = journal;
        keep = true;
      } finally {
        if (!keep) journal.close();
      }
    }
    if (!found.journal) {
      const key = prefix + newId();
      found.journal = await claim(key, scope, parents, origins);
      scope.throwIfAborted();
      if (!found.journal) return { issue: 'unavailable' };
    }
    return found;
  } catch {
    found.journal?.close();
    scope.throwIfAborted();
    return { issue: 'unavailable' };
  }
}
