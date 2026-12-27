import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { newId } from '../lib/id';
import { requestSession } from './accounts';
import { submission } from './drafts';
import { OfflineConflict, syncEdits } from './offlineEdits';
import { documentFor } from './library';
import type { RecoveryPackage } from './packageIntegrity';
import {
  acknowledgeWork, recordDecision, hasWork, OfflineWorkError, readRecovery, readWork, writeWork,
  type MoveDecision, type OfflineWork, type WorkBase,
} from './offlineWork';

const disk = vi.hoisted(() => ({ open: vi.fn(), put: vi.fn() }));
vi.mock('idb-keyval', async importOriginal => ({ ...await importOriginal(), createStore: disk.open }));

const signal = new AbortController().signal;
const clip = { id: 'line', label: 'Line', trackId: 'voice', audioId: 'a', blobId: 'sea:a', projectId: 'sea',
  start: 3, offset: 1, duration: 5, sourceDuration: 8, gain: 1, fadeIn: 0, fadeOut: 0 };
const settings = { model: 'local', voice: '', seconds: null };
const base: WorkBase = {
  accountId: 'ada', etag: '"3-' + 'a'.repeat(64) + '"',
  ref: { id: 'sea', title: 'Harbor', revision: 3, role: 'editor', integrity: 'b'.repeat(64) },
  project: { id: 'sea', name: 'Harbor', tracks: [{ id: 'voice', type: 'voice', name: 'Voice' }], clips: [clip] },
  drafts: { voice: [{ id: 'v', revision: 2, text: 'Original', settings }], music: [], sfx: [] },
};
const move = { editId: newId(), projectId: 'sea', clipId: 'line', baseRevision: 3,
  kind: 'move', before: 3, after: 6 } as const;
const voice = submission({ text: ' New 🐋\n', settings }, { id: 'v', revision: 2 });
const music = submission({ text: 'Waves', settings: { ...settings, seconds: 10 } }, { id: null, revision: 0 });
const work: OfflineWork = {
  edits: [move, { ...move, editId: newId(), kind: 'trimStart', before: 1, after: 2 },
    { ...move, editId: newId(), kind: 'trimEnd', before: 4, after: 2 }],
  drafts: { voice: [voice], music: [music] },
};
const key = '["ada","sea"]';
const rows = new Map<string, unknown>();
let beforeCommit: () => Promise<void>;
let opening: () => Promise<void>;
let tail: Promise<unknown>;

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  rows.clear();
  disk.put.mockClear();
  beforeCommit = opening = async () => {};
  tail = Promise.resolve();
  disk.open.mockImplementation(() => (mode: string, use: (store: unknown) => Promise<unknown>) => {
    // IndexedDB serializes writes, staging put() until complete, including
    // the possibility of quota failure after a successful request.
    const run = tail.then(async () => {
      await opening();
      let pending: (() => void) | undefined;
      const transaction = {
        error: undefined as unknown, oncomplete: () => {}, onabort: () => {},
        abort() { pending = undefined; transaction.onabort(); },
      };
      function openCursor(parts: string[]) {
        const k = JSON.stringify(parts);
        const req = { result: rows.has(k) ? { value: structuredClone(rows.get(k)) } : null, onsuccess: () => {} };
        queueMicrotask(async () => {
          req.onsuccess();
          try {
            await beforeCommit();
            pending?.();
            transaction.oncomplete();
          } catch (error) {
            transaction.error = error;
            transaction.abort();
          }
        });
        return req;
      }
      function put(value: unknown, parts: string[]) {
        if (mode !== 'readwrite') throw new Error();
        disk.put(parts);
        const copy = structuredClone(value);
        pending = () => rows.set(JSON.stringify(parts), copy);
      }
      function remove(parts: string[]) {
        if (mode !== 'readwrite') throw new Error();
        pending = () => rows.delete(JSON.stringify(parts));
      }
      return use({ transaction, openCursor, put, delete: remove });
    });
    tail = run.catch(() => {});
    return run;
  });
});
afterEach(() => vi.useRealTimers());

it('recovers ordered gestures and exact private drafts from a separate account and project key', async () => {
  expect(await hasWork('ada', 'sea', signal)).toBe(false);
  expect(await readWork(base, signal)).toEqual({ work: { edits: [], drafts: {} }, project: base.project });
  const generation = await writeWork(base, work, undefined, signal);
  expect(disk.open).toHaveBeenCalledWith('story-offline-work', 'work');
  expect(disk.put).toHaveBeenCalledWith(['ada', 'sea']);
  expect(await hasWork('ada', 'sea', signal)).toBe(true);
  expect(await hasWork('ada', 'lake', signal)).toBe(false);
  expect(await readWork({ ...base, accountId: 'bea' }, signal)).toEqual({
    work: { edits: [], drafts: {} }, project: base.project,
  });
  expect(await readWork(base, signal)).toEqual({ generation, work, project: {
    ...base.project, clips: [{ ...clip, start: 7, offset: 2, duration: 2 }],
  } });
  expect(clip.start).toBe(3);
  expect(JSON.stringify(rows.get(key))).not.toContain('Original');
});

it('only one tab advances the same generation and no old tab can overwrite it', async () => {
  const generation = await writeWork(base, work, undefined, signal);
  const changed = { ...work, drafts: { music: [music] } };
  const first = writeWork(base, changed, generation, signal);
  const stale = writeWork(base, work, generation, signal);
  const next = await first;
  expect(next).not.toBe(generation);
  await expect(stale).rejects.toThrow(/another window/i);
  await expect(writeWork(base, work, undefined, signal)).rejects.toThrow(OfflineWorkError);
  expect(await readWork(base, signal)).toMatchObject({ generation: next, work: changed });
  rows.clear();
  await expect(writeWork(base, work, next, signal)).rejects.toThrow(OfflineWorkError);
  expect(rows.size).toBe(0);
});

it('binds saved work to the exact verified download and protects even malformed rows', async () => {
  const generation = await writeWork(base, work, undefined, signal);
  const saved = rows.get(key) as object;
  for (const row of [undefined, null, {}, { ...saved, format: 2 }, { ...saved, extra: true }, { ...saved, accountId: 'bea' },
    { ...saved, projectId: 'bay' }, { ...saved, revision: 5 }, { ...saved, etag: 'wrong' },
    { ...saved, integrity: 'c'.repeat(64) }, { ...saved, generation: 'x' }]) {
    rows.set(key, row);
    expect(await hasWork('ada', 'sea', signal)).toBe(true);
    await expect(readWork(base, signal)).rejects.toThrow(OfflineWorkError);
    await expect(writeWork(base, work, generation, signal)).rejects.toThrow(OfflineWorkError);
    expect(rows.get(key)).toBe(row);
  }
});

it('rejects invalid gesture chains, duplicate identities and unknown or damaged draft targets', async () => {
  const generation = await writeWork(base, work, undefined, signal);
  const row = rows.get(key) as object;
  const bad = [
    { ...work, unexpected: true }, { ...work, edits: new Array(2) },
    { ...work, edits: [move, { ...move, before: 6, after: 7 }] },
    ...[{ editId: 'x' }, { projectId: 'bay' }, { baseRevision: 4 }, { clipId: 'other' },
      { extra: 1 }, { before: 4 }, { after: 3 }, { after: -1 }, { after: Infinity }, { kind: 'label' },
      { kind: 'trimStart', before: 1, after: 6 }, { kind: 'trimEnd', before: 5, after: .09 },
      { kind: 'trimEnd', before: 5, after: 7.1 }].map(item => ({ ...work, edits: [{ ...move, ...item }] })),
    { ...work, drafts: { sound: [] } }, { ...work, drafts: new Map() },
    { ...work, edits: [{ ...move, kind: 'timing', before: { start: 3, offset: 1, duration: 5 },
      after: { start: 4, offset: 2, duration: 1, audioId: 'private' } }] }, { ...work, drafts: { music: [music, { ...music, requestId: newId() }] } },
    { ...work, drafts: { voice: [voice], music: [{ ...music, requestId: voice.requestId }] } },
    ...[{ id: 'other' }, { revision: 1 }, { id: null }, { requestId: 'x' }, { extra: 1 },
      { value: { text: '\uD800', settings } }, { value: { text: 'x'.repeat(10001), settings } },
      { value: { text: '', settings: { ...settings, seconds: 601 } } },
      { value: { text: '', settings: { ...settings, extra: true } } },
    ].map(item => ({ ...work, drafts: { voice: [{ ...voice, ...item }] } })),
  ];
  for (const altered of bad) {
    rows.set(key, { ...row, work: altered });
    await expect(readWork(base, signal)).rejects.toThrow(OfflineWorkError);
    await expect(writeWork(base, work, generation, signal)).rejects.toThrow(OfflineWorkError);
    rows.set(key, row);
    await expect(writeWork(base, altered as OfflineWork, generation, signal)).rejects.toThrow(OfflineWorkError);
    expect(rows.get(key)).toBe(row);
  }
});

it('waits for commit, snapshots at submission and keeps the old row on quota failure', async () => {
  const pending = gate();
  const staged = gate();
  beforeCommit = () => { staged.resolve(); return pending.promise; };
  const incoming = structuredClone(work);
  const complete = vi.fn((id: string) => id);
  const saving = writeWork(base, incoming, undefined, signal).then(complete);
  incoming.drafts.music![0].value.text = 'Later';
  await staged.promise;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(complete).not.toHaveBeenCalled();
  pending.resolve();
  const generation = await saving;
  beforeCommit = async () => { throw new DOMException('private details', 'QuotaExceededError'); };
  await expect(writeWork(base, { edits: [move], drafts: {} }, generation, signal)).rejects.toThrow(/free space/i);
  beforeCommit = async () => {};
  expect(await readWork(base, signal)).toMatchObject({ work, generation });
});

it('aborts an uncommitted write when the user leaves', async () => {
  const controller = new AbortController();
  beforeCommit = async () => controller.abort();
  await expect(writeWork(base, work, undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await tail;
  expect(disk.put).toHaveBeenCalledOnce();
  expect(rows.size).toBe(0);
});

it('a blocked open expires and a delayed callback cannot write after retry', async () => {
  vi.useFakeTimers();
  const blocked = gate();
  opening = () => blocked.promise;
  const first = writeWork(base, work, undefined, signal);
  const failure = expect(first).rejects.toThrow(/storage is unavailable/i);
  await vi.advanceTimersByTimeAsync(31000);
  await failure;
  disk.open.mockClear();
  opening = async () => {};
  blocked.resolve();
  await tail;
  expect(disk.put).not.toHaveBeenCalled();
  expect(await hasWork('ada', 'sea', signal)).toBe(false);
  expect(disk.open).toHaveBeenCalledOnce();
});

it('keeps separate existing draft targets and controls, even after an empty write', async () => {
  const clean = await writeWork(base, { edits: [], drafts: {} }, undefined, signal);
  expect(await hasWork('ada', 'sea', signal)).toBe(true);
  const fresh = submission({ text: '', settings }, { id: null, revision: 0 });
  const pending: OfflineWork = {
    edits: [
      { ...move, kind: 'gain', before: 1, after: 0 },
      { ...move, editId: newId(), kind: 'fadeIn', before: 0, after: .25 },
      { ...move, editId: newId(), kind: 'fadeOut', before: 0, after: .5 },
      { ...move, editId: newId(), kind: 'timing', before: { start: 3, offset: 1, duration: 5 },
        after: { start: 4, offset: 2, duration: 1 } },
    ],
    drafts: { voice: [voice, fresh], music: [music], sfx: [{ ...fresh, requestId: newId() }] },
  };
  const generation = await writeWork(base, pending, clean, signal);
  const restored = await readWork(base, signal);
  expect(restored.generation).toBe(generation);
  expect(restored.work).toEqual(pending);
  expect(restored.project.clips).toEqual([{ ...clip, start: 4, offset: 2, duration: 1, gain: 0, fadeIn: .25, fadeOut: .5 }]);
});

it('never surfaces invalid local contents through a failed write', async () => {
  const uncloneable = { ...work, details: function privateDraft() {} };
  await expect(writeWork(base, uncloneable, undefined, signal)).rejects.toThrow(OfflineWorkError);
  expect(disk.put).not.toHaveBeenCalled();
});

it('rejects a late read after sign out and exposes only a storage instruction on open failure', async () => {
  await writeWork(base, work, undefined, signal);
  const controller = new AbortController();
  beforeCommit = async () => controller.abort();
  await expect(readWork(base, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  opening = async () => { throw new Error('private details'); };
  await expect(hasWork('ada', 'sea', signal)).rejects.toThrow('Browser storage is unavailable. Allow storage and try again.');
});

it('acknowledges only this account and project, after the removal commits', async () => {
  const generation = await writeWork(base, work, undefined, signal);
  const other = { ...base, accountId: 'bea' };
  const theirs = await writeWork(other, work, undefined, signal);
  const staged = gate();
  const commit = gate();
  beforeCommit = () => { staged.resolve(); return commit.promise; };
  const done = vi.fn();
  const removing = acknowledgeWork(base, generation, signal).then(done);
  await staged.promise;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(rows.has(key)).toBe(true);
  expect(done).not.toHaveBeenCalled();
  commit.resolve();
  await removing;
  expect(await hasWork('ada', 'sea', signal)).toBe(false);
  expect(await readWork(other, signal)).toMatchObject({ generation: theirs, work });
  await expect(acknowledgeWork(base, generation, signal)).rejects.toThrow(OfflineWorkError);
});

it('preserves local work if the package or stored submissions no longer match', async () => {
  const generation = await writeWork(base, work, undefined, signal);
  const saved = rows.get(key) as object;
  await expect(acknowledgeWork({ ...base, etag: '"other"' }, generation, signal)).rejects.toThrow(OfflineWorkError);
  expect(rows.get(key)).toBe(saved);
  for (const row of [{ ...saved, integrity: 'c'.repeat(64) }, { ...saved, accountId: 'bea' },
    { ...saved, work: { ...work, drafts: { voice: [{ ...voice, revision: 1 }] } } }]) {
    rows.set(key, row);
    await expect(acknowledgeWork(base, generation, signal)).rejects.toThrow(OfflineWorkError);
    expect(rows.get(key)).toBe(row);
  }
});

it('serializes a replacement and its prior acknowledgment in either order', async () => {
  const generation = await writeWork(base, work, undefined, signal);
  const next = { ...work, drafts: { voice: [voice] } };
  const replacement = writeWork(base, next, generation, signal);
  const stale = acknowledgeWork(base, generation, signal);
  const updated = await replacement;
  await expect(stale).rejects.toThrow(OfflineWorkError);
  expect(await readWork(base, signal)).toMatchObject({ generation: updated, work: next });

  const confirmed = acknowledgeWork(base, updated, signal);
  const late = writeWork(base, work, updated, signal);
  await confirmed;
  await expect(late).rejects.toThrow(OfflineWorkError);
  expect(rows.has(key)).toBe(false);
});

it('keeps the same generation after abort during open, abort before commit and failed removal', async () => {
  const generation = await writeWork(base, work, undefined, signal);
  const saved = rows.get(key);
  const queued = new AbortController();
  const blocked = gate();
  opening = () => blocked.promise;
  const waiting = acknowledgeWork(base, generation, queued.signal);
  queued.abort();
  blocked.resolve();
  await expect(waiting).rejects.toBe(queued.signal.reason);
  await tail;
  expect(rows.get(key)).toBe(saved);

  const active = new AbortController();
  beforeCommit = async () => active.abort();
  await expect(acknowledgeWork(base, generation, active.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await tail;
  expect(rows.get(key)).toBe(saved);
  beforeCommit = async () => { throw new Error('private details'); };
  await expect(acknowledgeWork(base, generation, signal)).rejects.toThrow(OfflineWorkError);
  expect(rows.get(key)).toBe(saved);
  beforeCommit = async () => {};
  await acknowledgeWork(base, generation, signal);
  expect(rows.has(key)).toBe(false);
});

it('reopens storage on Refresh after the shorter sync deadline cancels a blocked first open', async () => {
  vi.resetModules();
  const { hasWork } = await import('./offlineWork');
  vi.useFakeTimers();
  // createStore caches a single pending database promise across calls.
  disk.open.mockImplementationOnce(() => () => new Promise(() => {}));
  async function inspect() {
    const visit = new AbortController();
    setTimeout(() => visit.abort(), 2500);
    const result = hasWork('ada', 'sea', visit.signal).catch(() => 'unavailable');
    await vi.advanceTimersByTimeAsync(2500);
    return result;
  }
  expect(await inspect()).toBe('unavailable');
  expect(await inspect()).toBe(false);
});

const positions: WorkBase = { ...base,
  project: { ...base.project, clips: [clip, { ...clip, id: 'echo' }] },
};
const echo = { ...move, editId: newId(), clipId: 'echo', after: 2 };
const level = { ...move, editId: newId(), kind: 'gain', before: 1, after: .5 } as const;
const last = { ...move, editId: newId(), before: 6, after: 9 };
const queue: OfflineWork = { ...work, edits: [move, echo, level, last] };
const choice: MoveDecision = {
  editId: move.editId, clipId: 'line', mine: 9, saved: 12, revision: 5,
  etag: '"5-' + 'c'.repeat(64) + '"', use: 'saved', requestId: newId(),
};
const second: MoveDecision = {
  ...choice, clipId: 'echo', editId: echo.editId, mine: 2, use: 'mine', requestId: newId(),
};
const newer: MoveDecision = {
  ...choice, saved: 7, revision: 6, etag: '"6-' + 'd'.repeat(64) + '"', use: 'mine', requestId: newId(),
};

const recovery: RecoveryPackage = {
  format: 1, accountId: base.accountId, projectId: base.ref.id, role: base.ref.role, checkedAt: 100,
  revision: base.ref.revision, etag: base.etag, integrity: base.ref.integrity, drafts: base.drafts,
  document: documentFor(positions.project),
  audio: [{ audioId: 'a', bytes: 384044, duration: 8, sha256: 'c'.repeat(64), type: 'audio/wav' }],
};
const recoverable = { ...positions, recovery };

it('commits the recovery metadata with the exact queue and keeps it across edits and choices', async () => {
  const incoming = structuredClone(recovery);
  const saving = writeWork({ ...positions, recovery: incoming }, queue, undefined, signal);
  incoming.drafts.voice[0].text = 'Later';
  incoming.audio[0].type = 'changed';
  const first = await saving;
  expect(disk.put).toHaveBeenCalledOnce();
  expect(rows.get(key)).toEqual({ format: 3, accountId: 'ada', projectId: 'sea', generation: first,
    integrity: base.ref.integrity, revision: 3, etag: base.etag, work: queue, recovery });
  expect(await readRecovery('ada', 'sea', signal)).toEqual(recovery);
  expect(await readRecovery('bea', 'sea', signal)).toBeUndefined();
  expect(await readRecovery('ada', 'lake', signal)).toBeUndefined();
  const changed = await writeWork(positions, queue, first, signal);
  expect(await readRecovery('ada', 'sea', signal)).toEqual(recovery);
  const chosen = await recordDecision(positions, changed, choice, signal);
  expect(await readRecovery('ada', 'sea', signal)).toEqual(recovery);
  const last = await recordDecision(recoverable, chosen, newer, signal);
  expect(rows.get(key)).toMatchObject({ format: 3, generation: last, recovery });
  expect(await readWork(positions, signal)).toMatchObject({ generation: last, work: queue, decisions: [newer] });
  await expect(acknowledgeWork(positions, chosen, signal)).rejects.toThrow(OfflineWorkError);
  expect(await readRecovery('ada', 'sea', signal)).toEqual(recovery);
  await acknowledgeWork(positions, last, signal);
  expect(await readRecovery('ada', 'sea', signal)).toBeUndefined();
});

it('keeps legacy formats readable and adds recovery only on an authorized next write', async () => {
  const first = await writeWork(positions, queue, undefined, signal);
  expect(rows.get(key)).toMatchObject({ format: 1 });
  expect(await readRecovery('ada', 'sea', signal)).toBeUndefined();
  const original = rows.get(key);
  await expect(writeWork(recoverable, queue, newId(), signal)).rejects.toThrow(OfflineWorkError);
  expect(rows.get(key)).toBe(original);
  beforeCommit = async () => { throw new DOMException('full', 'QuotaExceededError'); };
  await expect(writeWork(recoverable, queue, first, signal)).rejects.toThrow(/free space/i);
  expect(rows.get(key)).toBe(original);
  beforeCommit = async () => {};
  await writeWork(recoverable, queue, first, signal);
  expect(await readRecovery('ada', 'sea', signal)).toEqual(recovery);
  rows.set(key, original);
  const chosen = await recordDecision(positions, first, choice, signal);
  expect(rows.get(key)).toMatchObject({ format: 2 });
  expect(await readRecovery('ada', 'sea', signal)).toBeUndefined();
  const last = await recordDecision(recoverable, chosen, second, signal);
  expect(await readRecovery('ada', 'sea', signal)).toEqual(recovery);
  expect(await readWork(positions, signal)).toMatchObject({ generation: last, decisions: [choice, second] });
});

it('refuses media and a recovery base from another download before recording any work', async () => {
  const lake = { projectId: 'lake', document: documentFor({ ...positions.project, id: 'lake' }) };
  for (const patch of [{ accountId: 'bea' }, lake, { revision: 4, etag: '"4-' + 'a'.repeat(64) + '"' }, { role: 'owner' },
    { etag: '"3-' + 'c'.repeat(64) + '"' }, { integrity: 'd'.repeat(64) },
    { audio: [{ ...recovery.audio[0], blob: new Blob(['private']) }] }]) {
    const invalid = { ...recovery, ...patch } as RecoveryPackage;
    await expect(writeWork({ ...positions, recovery: invalid }, queue, undefined, signal)).rejects.toThrow(OfflineWorkError);
  }
  expect(disk.put).not.toHaveBeenCalled();
});

it('withholds damaged or unbound recovery rows and preserves them on failed reads and writes', async () => {
  const generation = await writeWork(recoverable, queue, undefined, signal);
  const saved = rows.get(key) as object;
  for (const patch of [{ format: 4 }, { format: 1 }, { recovery: undefined }, { extra: true },
    { accountId: 'bea' }, { projectId: 'lake' }, { generation: 'x' }, { revision: 5 },
    { integrity: 'c'.repeat(64) }, { etag: '"3-' + 'c'.repeat(64) + '"' }, { decisions: [] },
    { recovery: { ...recovery, accountId: 'bea' } }, { recovery: { ...recovery, audio: [] } }]) {
    const damaged = { ...saved, ...patch };
    rows.set(key, damaged);
    await expect(readRecovery('ada', 'sea', signal)).rejects.toThrow(OfflineWorkError);
    await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
    await expect(writeWork(recoverable, queue, generation, signal)).rejects.toThrow(OfflineWorkError);
    await expect(recordDecision(recoverable, generation, choice, signal)).rejects.toThrow(OfflineWorkError);
    await expect(acknowledgeWork(positions, generation, signal)).rejects.toThrow(OfflineWorkError);
    expect(rows.get(key)).toBe(damaged);
  }
});

it('persists one choice per clip and refreshes only the disputed edit without rewriting the queue', async () => {
  const original = await writeWork(positions, queue, undefined, signal);
  const { project, decisions } = await readWork(positions, signal);
  expect(decisions).toBeUndefined();
  const incoming = { ...choice };
  const recording = recordDecision(positions, original, incoming, signal);
  incoming.use = 'mine';
  const first = await recording;
  expect(first).not.toBe(original);
  expect(await readWork(positions, signal)).toEqual({ work: queue, project, generation: first, decisions: [choice] });
  const both = await recordDecision(positions, first, second, signal);
  const replaced = await recordDecision(positions, both, newer, signal);
  expect(new Set([original, first, both, replaced]).size).toBe(4);
  expect(await readWork(positions, signal)).toEqual({ work: queue, project, generation: replaced, decisions: [newer, second] });
  await expect(writeWork(positions, queue, replaced, signal)).rejects.toThrow(OfflineWorkError);
  await expect(acknowledgeWork(positions, both, signal)).rejects.toThrow(OfflineWorkError);
  await acknowledgeWork(positions, replaced, signal);
  expect(await hasWork('ada', 'sea', signal)).toBe(false);
});

it('rejects invalid comparisons and malformed stored decisions on every read or write', async () => {
  const original = await writeWork(positions, queue, undefined, signal);
  const initial = rows.get(key);
  const patches = [{ editId: level.editId }, { editId: newId() }, { editId: echo.editId }, { clipId: 'echo' },
    { mine: 6 }, { saved: 9 }, { saved: Infinity }, { saved: -1 }, { saved: '12' },
    { revision: 3, etag: base.etag }, { revision: 5.5 }, { revision: 6 },
    { etag: '"05-' + 'c'.repeat(64) + '"' }, { etag: 'bad' }, { use: 'both' }, { requestId: 'x' },
    { requestId: echo.editId }, { requestId: voice.requestId }, { extra: true }];
  for (const patch of patches) {
    await expect(recordDecision(positions, original, { ...choice, ...patch } as MoveDecision, signal)).rejects.toThrow(OfflineWorkError);
    expect(rows.get(key)).toBe(initial);
  }
  const committed = await recordDecision(positions, original, choice, signal);
  const row = rows.get(key) as object;
  for (const decisions of [undefined, [], new Array(1), [choice, newer], [choice, { ...second, requestId: choice.requestId }],
    ...patches.map(patch => [{ ...choice, ...patch }])]) {
    const broken = { ...row, decisions };
    rows.set(key, broken);
    await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
    await expect(recordDecision(positions, committed, newer, signal)).rejects.toThrow(OfflineWorkError);
    await expect(acknowledgeWork(positions, committed, signal)).rejects.toThrow(OfflineWorkError);
    expect(rows.get(key)).toBe(broken);
  }
});

it('protects a decision against stale clicks, mismatched downloads and a racing tab', async () => {
  const start = await writeWork(positions, queue, undefined, signal);
  await expect(recordDecision({ ...positions, accountId: 'bea' }, start, choice, signal)).rejects.toThrow(OfflineWorkError);
  await expect(recordDecision({ ...positions, etag: 'other' }, start, choice, signal)).rejects.toThrow(OfflineWorkError);
  const first = recordDecision(positions, start, choice, signal);
  const racing = recordDecision(positions, start, second, signal);
  const generation = await first;
  await expect(racing).rejects.toThrow(OfflineWorkError);
  for (const invalid of [{ ...choice, requestId: newId() }, { ...choice, revision: 4,
    etag: '"4-' + 'f'.repeat(64) + '"', requestId: newId() }, { ...newer, requestId: choice.requestId },
    { ...newer, editId: last.editId }, { ...second, requestId: choice.requestId }]) {
    await expect(recordDecision(positions, generation, invalid, signal)).rejects.toThrow(OfflineWorkError);
  }
  expect(await readWork(positions, signal)).toMatchObject({ work: queue, generation, decisions: [choice] });
});

it('keeps prior alternatives until the new choice commits, including abort and quota failures', async () => {
  const generation = await writeWork(positions, queue, undefined, signal);
  const first = await recordDecision(positions, generation, choice, signal);
  const original = rows.get(key);
  const leave = new AbortController();
  beforeCommit = async () => leave.abort();
  await expect(recordDecision(positions, first, newer, leave.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await tail;
  expect(rows.get(key)).toBe(original);
  beforeCommit = async () => { throw new DOMException('private details', 'QuotaExceededError'); };
  await expect(recordDecision(positions, first, newer, signal)).rejects.toThrow(/free space/i);
  expect(rows.get(key)).toBe(original);
  beforeCommit = async () => {};
  const updated = await recordDecision(positions, first, newer, signal);
  expect(await readWork(positions, signal)).toMatchObject({ work: queue, generation: updated, decisions: [newer] });
});

it('retains opposing trims and their original queue together and rejects damaged decisions', async () => {
  const trim = { ...move, kind: 'trimStart', before: 1, after: 2 } as const;
  const edits = { ...work, edits: [trim, echo] };
  const first = await writeWork(recoverable, edits, undefined, signal);
  const edge = { editId: trim.editId, clipId: 'line', kind: 'edges', revision: 5, etag: choice.etag,
    saved: { start: 3, offset: 1, duration: 4 }, combined: { start: 4, offset: 2, duration: 3 } } as const;
  const next = await recordDecision(recoverable, first, edge, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation: next, work: edits, decisions: [edge] });
  await expect(acknowledgeWork(positions, first, signal)).rejects.toThrow(OfflineWorkError);
  await expect(writeWork(positions, edits, next, signal)).rejects.toThrow(OfflineWorkError);
  const row = rows.get(key) as object;
  for (const patch of [{ editId: echo.editId }, { clipId: 'echo' }, { revision: 6 },
    { saved: { ...edge.saved, start: 4 } }, { combined: { ...edge.combined, duration: 2 } },
    { saved: { ...edge.saved, duration: 9 }, combined: { ...edge.combined, duration: 8 } }]) {
    rows.set(key, { ...row, decisions: [{ ...edge, ...patch }] });
    await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
  }
  rows.set(key, { ...row, decisions: [edge, edge] });
  await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
  rows.set(key, { ...row, work: { ...edits, edits: [...edits.edits, work.edits[2]] } });
  await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
});

it('atomically refreshes a combined trim decision without reusing an earlier request or losing the queue', async () => {
  const trim = { ...move, kind: 'trimStart', before: 1, after: 2 } as const;
  const edits = { ...work, edits: [trim, echo] };
  const first = await writeWork(recoverable, edits, undefined, signal);
  const edge = { editId: trim.editId, clipId: 'line', kind: 'edges', revision: 5, etag: choice.etag,
    saved: { start: 3, offset: 1, duration: 4 }, combined: { start: 4, offset: 2, duration: 3 } } as const;
  const next = await recordDecision(recoverable, first, edge, signal);
  const pick = { kind: 'timing', editId: trim.editId, clipId: 'line', revision: 6, etag: '"6-' + 'a'.repeat(64) + '"',
    saved: { ...edge.saved, duration: 3 }, mine: edge.combined, initial: edge.saved, use: 'mine', requestId: newId() } as const;
  for (const patch of [{ revision: 5, etag: edge.etag }, { requestId: echo.editId }, { initial: null },
    { mine: { ...pick.mine, duration: 4 } }, { saved: { ...pick.saved, duration: 99 } }]) {
    await expect(recordDecision(recoverable, next, { ...pick, ...patch }, signal)).rejects.toThrow(OfflineWorkError);
  }
  expect((await readWork(recoverable, signal)).decisions).toEqual([edge]);
  const chosen = await recordDecision(recoverable, next, pick, signal);
  expect(await readWork(recoverable, signal)).toMatchObject({ generation: chosen, work: edits, decisions: [pick] });
  const later = { ...pick, revision: 7, etag: '"7-' + 'a'.repeat(64) + '"', saved: { ...pick.saved, duration: 2 } };
  await expect(recordDecision(recoverable, chosen, later, signal)).rejects.toThrow(OfflineWorkError);
  const keep = { ...later, use: 'saved', requestId: newId() } as const;
  const last = await recordDecision(recoverable, chosen, keep, signal);
  expect(await readWork(recoverable, signal)).toMatchObject({ generation: last, work: edits, decisions: [keep] });
});

it('binds a merged timing decision to all and only later gestures on its clip across restarts', async () => {
  const trim = { ...move, kind: 'trimStart', before: 1, after: 2 } as const;
  const again = { ...trim, editId: newId(), before: 2, after: 3 };
  const drag = { ...move, editId: newId(), before: 4 };
  const edits = { ...work, edits: [trim, echo, drag, level, again] };
  const first = await writeWork(recoverable, edits, undefined, signal);
  const edge = { editId: trim.editId, clipId: 'line', kind: 'edges', revision: 5, etag: choice.etag,
    saved: { start: 3, offset: 1, duration: 4 }, combined: { start: 7, offset: 3, duration: 2 },
    covered: [drag.editId, again.editId] } as const;
  const next = await recordDecision(recoverable, first, edge, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation: next, work: edits, decisions: [edge] });
  const pick = { kind: 'timing', editId: trim.editId, clipId: 'line', revision: 6, etag: '"6-' + 'a'.repeat(64) + '"',
    saved: { ...edge.saved, duration: 3 }, mine: edge.combined, initial: edge.saved,
    covered: edge.covered, use: 'mine', requestId: newId() } as const;
  const generation = await recordDecision(recoverable, next, pick, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation, work: edits, decisions: [pick] });
  const row = rows.get(key) as object;
  for (const patch of [{ covered: [again.editId, drag.editId] }, { covered: [drag.editId] }, { covered: new Array(2) },
    { covered: [echo.editId, again.editId] }, { covered: [drag.editId, level.editId] },
    { mine: { ...pick.mine, start: 6 } }, { initial: null }]) {
    rows.set(key, { ...row, decisions: [{ ...pick, ...patch }] });
    await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
    await expect(acknowledgeWork(positions, generation, signal)).rejects.toThrow(OfflineWorkError);
  }
});

it('persists the complete local timing for conflicting later cuts without accepting a fabricated merge', async () => {
  const trim = { ...move, kind: 'trimStart', before: 1, after: 2 } as const;
  const end = work.edits[2];
  const edits = { ...work, edits: [trim, echo, end] };
  const first = await writeWork(recoverable, edits, undefined, signal);
  const edge = { editId: trim.editId, clipId: 'line', kind: 'edges', revision: 5, etag: choice.etag,
    saved: { start: 3, offset: 1, duration: 4 }, combined: { start: 4, offset: 2, duration: 3 },
    covered: [end.editId] } as const;
  await expect(recordDecision(recoverable, first, edge, signal)).rejects.toThrow(OfflineWorkError);
  const pick = { kind: 'timing', editId: trim.editId, clipId: 'line', revision: 5, etag: choice.etag, saved: edge.saved,
    mine: { ...edge.combined, duration: 2 }, initial: null, covered: edge.covered, use: 'saved', requestId: newId() } as const;
  const generation = await recordDecision(recoverable, first, pick, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation, work: edits, decisions: [pick] });
});

it('rejects overlapping timing choices in either order before any retirement', async () => {
  const trim = { ...move, kind: 'trimStart', before: 1, after: 2 } as const;
  const again = { ...trim, editId: newId(), before: 2, after: 3 };
  const edits = { ...work, edits: [trim, echo, again] };
  const first = await writeWork(recoverable, edits, undefined, signal);
  const edge = { editId: trim.editId, clipId: 'line', kind: 'edges', revision: 5, etag: choice.etag,
    saved: { start: 3, offset: 1, duration: 4 }, combined: { start: 5, offset: 3, duration: 2 },
    covered: [again.editId] } as const;
  const next = await recordDecision(recoverable, first, edge, signal);
  const pick = { kind: 'timing', editId: again.editId, clipId: 'line', revision: 6, etag: '"6-' + 'a'.repeat(64) + '"',
    saved: { ...edge.saved, duration: 3 }, mine: { ...edge.combined, duration: 3 }, initial: null,
    use: 'mine', requestId: newId() } as const;
  const row = rows.get(key) as object;
  for (const decisions of [[edge, pick], [pick, edge]]) {
    rows.set(key, { ...row, decisions });
    await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
    await expect(acknowledgeWork(positions, next, signal)).rejects.toThrow(OfflineWorkError);
  }
});

it('recovers the full moved and trimmed placement through a second choice and rejects partial choices', async () => {
  const trim = { ...move, editId: newId(), kind: 'trimStart', before: 1, after: 2 } as const;
  const edits = { ...work, edits: [move, level, trim, echo] };
  const first = await writeWork(recoverable, edits, undefined, signal);
  const pick = { ...choice, kind: 'timing', initial: null, covered: [trim.editId], use: 'mine',
    saved: { start: 8, offset: 1, duration: 5 }, mine: { start: 7, offset: 2, duration: 4 } } as const;
  await expect(recordDecision(recoverable, first, { ...choice, mine: 6 }, signal)).rejects.toThrow(OfflineWorkError);
  const next = await recordDecision(recoverable, first, pick, signal);
  expect(await readWork(positions, signal)).toMatchObject({ work: edits, generation: next, decisions: [pick] });
  const latest = { ...pick, ...newer, kind: 'timing', mine: pick.mine, saved: { ...pick.saved, start: 11 },
    requestId: newId(), use: 'saved' } as const;
  const generation = await recordDecision(recoverable, next, latest, signal);
  expect(await readWork(positions, signal)).toMatchObject({ work: edits, generation, decisions: [latest] });
  const row = rows.get(key) as object;
  for (const patch of [{ covered: [] }, { covered: [echo.editId] }, { mine: { ...pick.mine, start: 6 } },
    { initial: pick.saved }, { requestId: trim.editId }]) {
    rows.set(key, { ...row, decisions: [{ ...latest, ...patch }] });
    await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
    await expect(acknowledgeWork(positions, generation, signal)).rejects.toThrow(OfflineWorkError);
  }
});

it('does not authorize a full timing replacement for a position-only queue', async () => {
  const first = await writeWork(recoverable, queue, undefined, signal);
  const pick = { ...choice, kind: 'timing', initial: null, covered: [last.editId],
    saved: { start: 8, offset: 1, duration: 5 }, mine: { start: 9, offset: 1, duration: 5 } } as const;
  await expect(recordDecision(recoverable, first, pick, signal)).rejects.toThrow(OfflineWorkError);
  expect(await readWork(positions, signal)).toMatchObject({ generation: first, work: queue });
});

it.each(['gain', 'fadeIn', 'fadeOut'] as const)('binds the final %s choice to only that control through a second dispute', async setting => {
  const first = { ...level, kind: setting, before: clip[setting] };
  const again = { ...first, editId: newId(), before: .5, after: .6 };
  const edits = { ...work, edits: [first, echo, move, again] };
  const initial = await writeWork(recoverable, edits, undefined, signal);
  const pick = { ...choice, editId: first.editId, mine: .6, saved: .7, use: 'mine', setting, covered: [again.editId] } as const;
  for (const patch of [{ setting: 'move' }, { mine: .5 }, { saved: .6 }, { covered: [move.editId] },
    { covered: undefined }, { saved: -1 }, { requestId: echo.editId }]) {
    await expect(recordDecision(recoverable, initial, { ...pick, ...patch } as typeof pick, signal)).rejects.toThrow(OfflineWorkError);
  }
  const next = await recordDecision(recoverable, initial, pick, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation: next, work: edits, decisions: [pick] });
  const latest = { ...pick, revision: newer.revision, etag: newer.etag, saved: .4, use: 'saved', requestId: newId() } as const;
  await expect(recordDecision(recoverable, next, { ...latest, requestId: pick.requestId }, signal)).rejects.toThrow(OfflineWorkError);
  const generation = await recordDecision(recoverable, next, latest, signal);
  const withMove = await recordDecision(recoverable, generation, second, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation: withMove, work: edits, decisions: [latest, second] });
  const row = rows.get(key) as object;
  for (const decisions of [[latest, { ...latest, editId: again.editId, covered: undefined, requestId: newId() }],
    [{ ...latest, covered: new Array(1) }], [{ ...latest, covered: [echo.editId] }], [{ ...latest, mine: .2 }]]) {
    rows.set(key, { ...row, decisions });
    await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
    await expect(acknowledgeWork(positions, withMove, signal)).rejects.toThrow(OfflineWorkError);
  }
});

it.each([false, true])('binds move timing to a verified peer cut across restart (prior choice %s)', async previous => {
  const initial = await writeWork(recoverable, queue, undefined, signal);
  const position = { ...choice, use: 'mine' } as const;
  const first = previous ? await recordDecision(recoverable, initial, position, signal) : initial;
  const peer = { start: 4, offset: 2, duration: 4 };
  const pick = { ...newer, kind: 'timing', initial: peer, saved: peer, mine: { start: 9, offset: 1, duration: 5 },
    covered: [last.editId], use: 'mine' } as const;
  for (const patch of [{ initial: null }, { initial: { ...peer, start: 8 } },
    { initial: { ...pick.mine, start: 11 }, saved: { ...pick.mine, start: 11 } },
    { mine: { ...pick.mine, start: 6 } }, { requestId: echo.editId }]) {
    await expect(recordDecision(recoverable, first, { ...pick, ...patch }, signal)).rejects.toThrow(OfflineWorkError);
  }
  const next = await recordDecision(recoverable, first, pick, signal);
  expect(await readWork(positions, signal)).toMatchObject({ work: queue, generation: next, decisions: [pick] });
  const keep = { ...pick, revision: 7, etag: '"7-' + 'e'.repeat(64) + '"', saved: { ...pick.mine, start: 10 },
    use: 'saved', requestId: newId() } as const;
  const generation = await recordDecision(recoverable, next, keep, signal);
  expect(await readWork(positions, signal)).toMatchObject({ work: queue, generation, decisions: [keep] });
});

it('preserves the independent peer duration needed to verify a later position return', async () => {
  const first = await writeWork(recoverable, queue, undefined, signal);
  const pick = { ...choice, use: 'mine', savedDuration: 3 } as const;
  const next = await recordDecision(recoverable, first, pick, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation: next, decisions: [pick], work: queue });
  const row = rows.get(key) as object;
  for (const savedDuration of [0, -1, 9, NaN, undefined]) {
    rows.set(key, { ...row, decisions: [{ ...pick, savedDuration }] });
    await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
    await expect(acknowledgeWork(positions, next, signal)).rejects.toThrow(OfflineWorkError);
  }
});

it('binds a right-only decision to the peer start and the final cut without claiming the move', async () => {
  const trim = { ...move, editId: newId(), kind: 'trimEnd', before: 5, after: 4 } as const;
  const end = { ...trim, editId: newId(), before: 4, after: 3 };
  const edits = { ...work, edits: [trim, move, level, end] };
  const first = await writeWork(recoverable, edits, undefined, signal);
  const saved = { start: 8, offset: 1, duration: 2 };
  const pick = { ...choice, kind: 'timing', rightOnly: true, editId: trim.editId, initial: null, savedTitle: 'New harbor',
    saved, mine: { ...saved, duration: 3 }, covered: [end.editId], use: 'mine' } as const;
  const next = await recordDecision(recoverable, first, pick, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation: next, work: edits, decisions: [pick] });
  const latest = { ...pick, revision: newer.revision, etag: newer.etag, requestId: newId(),
    saved: { ...saved, start: 9 }, mine: { ...pick.mine, start: 9 } };
  const chosen = await recordDecision(recoverable, next, latest, signal);
  const drag = { ...choice, requestId: newId(), mine: move.after, saved: 9 };
  const final = await recordDecision(recoverable, chosen, drag, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation: final, work: edits, decisions: [latest, drag] });
  const row = rows.get(key) as object;
  for (const patch of [{ covered: [move.editId, end.editId] }, { covered: [] }, { initial: saved },
    { mine: pick.mine }, { mine: { ...latest.mine, duration: 4 } }, { mine: { ...latest.mine, offset: 2 } },
    { saved: { ...latest.saved, offset: 2 } }, { rightOnly: false }, { requestId: move.editId },
    { savedTitle: '' }, { savedTitle: 'x'.repeat(161) }, { savedTitle: null }, { savedTitle: 'bad\0' }]) {
    rows.set(key, { ...row, decisions: [{ ...latest, ...patch }, drag] });
    await expect(readWork(positions, signal)).rejects.toThrow(OfflineWorkError);
    await expect(acknowledgeWork(positions, final, signal)).rejects.toThrow(OfflineWorkError);
  }
});

it.each(['mine', 'saved'] as const)('restores a later %s move comparison over a chosen saved duration', async use => {
  const trim = { ...move, editId: newId(), kind: 'trimEnd', before: 5, after: 4 } as const;
  const edits = { ...work, edits: [trim, move, level] };
  const first = await writeWork(recoverable, edits, undefined, signal);
  const saved = { start: 3, offset: 1, duration: 3 };
  const pick = { ...choice, kind: 'timing', rightOnly: true, editId: trim.editId, initial: null,
    saved, mine: { ...saved, duration: 4 }, use: 'saved' } as const;
  const next = await recordDecision(recoverable, first, pick, signal);
  const peer = { start: 4, offset: 2, duration: 2 };
  const disputed = { ...newer, kind: 'timing', initial: peer, saved: peer, mine: { ...saved, start: move.after }, use } as const;
  for (const duration of [4, 5]) {
    await expect(recordDecision(recoverable, next, { ...disputed, mine: { ...disputed.mine, duration } }, signal))
      .rejects.toThrow(OfflineWorkError);
  }
  const last = await recordDecision(recoverable, next, disputed, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation: last, work: edits, decisions: [pick, disputed] });
});

it('binds a new opposing handle to the selected end before retaining the combined duration', async () => {
  const trim = { ...move, editId: newId(), kind: 'trimEnd', before: 5, after: 4 } as const;
  const edits = { ...work, edits: [trim, level] };
  const first = await writeWork(recoverable, edits, undefined, signal);
  const saved = { start: 8, offset: 1, duration: 3 };
  const pick = { ...choice, kind: 'timing', rightOnly: true, editId: trim.editId, initial: null,
    saved, mine: { ...saved, duration: 4 }, use: 'mine' } as const;
  const next = await recordDecision(recoverable, first, pick, signal);
  const peer = { start: 9, offset: 2, duration: 2 };
  const combined = { ...pick, revision: newer.revision, etag: newer.etag, requestId: newId(),
    initial: peer, saved: peer, mine: { ...peer, duration: 3 } };
  for (const patch of [{ initial: null }, { mine: pick.mine }, { saved: { ...peer, start: 10 } },
    { mine: { ...combined.mine, duration: 4 } }]) {
    await expect(recordDecision(recoverable, next, { ...combined, ...patch }, signal)).rejects.toThrow(OfflineWorkError);
  }
  const last = await recordDecision(recoverable, next, combined, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation: last, work: edits, decisions: [combined] });
});

it('verifies the previous peer start on a crossed right cut after restart', async () => {
  const trim = { ...move, editId: newId(), kind: 'trimEnd', before: 5, after: 2 } as const;
  const edits = { ...work, edits: [trim] };
  const first = await writeWork(recoverable, edits, undefined, signal);
  const saved = { start: 8, offset: 1, duration: 4 };
  const pick = { ...choice, kind: 'timing', rightOnly: true, editId: trim.editId, initial: null,
    saved, mine: { ...saved, duration: 2 }, use: 'mine' } as const;
  const next = await recordDecision(recoverable, first, pick, signal);
  const crossed = { ...newer, kind: 'timing', editId: trim.editId, initial: pick.mine, mine: pick.mine,
    saved: { start: 11, offset: 4, duration: 1 } } as const;
  await expect(recordDecision(recoverable, next, { ...crossed, mine: { ...pick.mine, start: 3 } }, signal))
    .rejects.toThrow(OfflineWorkError);
  const final = await recordDecision(recoverable, next, crossed, signal);
  expect(await readWork(positions, signal)).toMatchObject({ generation: final, decisions: [crossed] });
});

it.each([
  { first: 'move', repeated: false }, { first: 'move', repeated: true },
  { first: 'trimEnd', repeated: false }, { first: 'trimEnd', repeated: true },
])('recovers a lost reply after a matching $first and a peer left trim (repeat $repeated)',
  async ({ first, repeated }) => {
    const moveFirst = first === 'move';
    const story = (start: number, offset: number, duration: number, gain = 1) =>
      ({ ...base.project, clips: [{ ...clip, start, offset, duration, gain }] });
    const original = { ...base, project: story(10, 0, 6) };
    const peer = moveFirst ? story(15, 0, 5) : story(18, 0, 4);
    const trim = { ...move, editId: newId(), kind: 'trimEnd', before: 6, after: repeated && !moveFirst ? 5 : 4 } as const;
    const drag = { ...move, before: 10, after: repeated && moveFirst ? 13 : 15 };
    const end = { ...trim, editId: newId(), before: 5, after: 4 };
    const shift = { ...drag, editId: newId(), before: 13, after: 15 };
    const pair = moveFirst ? [drag, trim] : [trim, drag];
    const edits = [...pair, ...(repeated ? [moveFirst ? shift : end] : []), level];
    await writeWork(original, { ...work, edits }, undefined, signal);
    const tag = (revision: number) => '"' + revision + '-' + 'a'.repeat(64) + '"';
    const requestId = newId();
    let committed = false;
    const requests: unknown[] = [];
    const send = vi.fn<typeof fetch>(async (_, init) => {
      const edit = JSON.parse(String(init?.body));
      const parent = new Headers(init?.headers).get('X-Story-Base')!;
      requests.push({ edit, parent });
      const headers = new Headers({ 'X-Story-Role': 'editor', 'X-Story-Edits': '1', 'Cache-Control': 'no-store',
        'X-Story-Base': parent, 'X-Story-Edit-Id': edit.editId, ETag: tag(committed ? 7 : 5) });
      if (edit.editId === requestId) {
        if (!committed) {
          committed = true;
          throw new TypeError('lost reply');
        }
        headers.set('X-Story-Edit-Revision', '6');
        headers.set('X-Story-Committed-ETag', tag(6));
      } else if (edit.editId === level.editId) {
        headers.set('ETag', tag(8));
        headers.set('X-Story-Edit-Revision', '8');
        return Response.json(documentFor(story(16, 1, 3, level.after)), { headers });
      } else {
        headers.set('X-Story-Conflict', !committed && edit.kind === 'move' ? 'move' : 'timing');
        const current = committed ? story(16, 1, 3) : peer;
        return Response.json(documentFor(current), { headers, status: 412 });
      }
      return Response.json(documentFor(story(16, 1, 3)), { headers });
    });
    vi.stubGlobal('fetch', send.mockResolvedValueOnce(Response.json({ id: 'ada', name: 'Ada', kind: 'guest', admin: false })));
    try {
      await requestSession('GET');
      async function retry() {
        const row = await readWork(original, signal);
        const revision = committed ? 7 : 5;
        const project = committed ? story(16, 1, 3) : peer;
        return syncEdits(original, row.work.edits, signal, row.decisions, { revision, etag: tag(revision), project });
      }
      let dispute: unknown = await retry().catch(error => error);
      if (dispute instanceof OfflineConflict && dispute.edges) {
        const row = await readWork(original, signal);
        await recordDecision(original, row.generation!, dispute.edges.decision, signal);
        dispute = await retry().catch(error => error);
      }
      if (!(dispute instanceof OfflineConflict)) throw new Error('Expected a comparison');
      const comparison = moveFirst ? dispute.timing?.comparison : dispute.move;
      if (!comparison) throw new Error('Expected an independent choice');
      const { label, ...fields } = comparison;
      expect(label).toBe(clip.label);
      expect(fields).toMatchObject(moveFirst
        ? { editId: trim.editId, rightOnly: true, mine: { start: 15, duration: 4 }, saved: { start: 15, duration: 5 } }
        : { editId: drag.editId, mine: 15, saved: 18 });
      const row = await readWork(original, signal);
      const generation = await recordDecision(original, row.generation!, { ...fields, use: 'mine', requestId }, signal);
      await expect(retry()).rejects.toThrow('lost reply');
      expect(await readWork(original, signal)).toMatchObject({ generation, work: { ...work, edits } });
      await expect(retry()).resolves.toBe(8);
      const replacement = { edit: { ...pair[1], before: moveFirst ? 5 : 18, editId: requestId, baseRevision: 5 }, parent: tag(5) };
      expect(requests).toEqual([...pair.map(edit => ({ edit, parent: tag(3) })),
        replacement, replacement, { edit: level, parent: tag(3) }]);
      await acknowledgeWork(original, generation, signal);
    } finally {
      vi.unstubAllGlobals();
    }
  });

it('accepts a matching right end only for the exact final cut before a separate move', async () => {
  const trim = { ...move, editId: newId(), kind: 'trimEnd', before: 5, after: 4 } as const;
  const end = { ...trim, editId: newId(), before: 4, after: 3 };
  const edits = { ...work, edits: [trim, move, end] };
  const generation = await writeWork(recoverable, edits, undefined, signal);
  const saved = { start: 8, offset: 1, duration: 3 };
  const match = { ...choice, kind: 'timing', rightOnly: true, matched: true, editId: trim.editId, initial: null,
    saved, mine: saved, covered: [end.editId], use: 'saved' } as const;
  const next = await recordDecision(recoverable, generation, match, signal);
  const row = rows.get(key) as object;
  for (const patch of [{ use: 'mine' }, { matched: false }, { matched: undefined }, { rightOnly: false },
    { saved: { ...saved, duration: 2 } }, { covered: [move.editId, end.editId] }, { covered: [] }]) {
    rows.set(key, { ...row, decisions: [{ ...match, ...patch }] });
    await expect(readWork(recoverable, signal)).rejects.toThrow(OfflineWorkError);
    await expect(acknowledgeWork(recoverable, next, signal)).rejects.toThrow(OfflineWorkError);
  }
  rows.set(key, { ...row, work: { ...work, edits: [trim, end] } });
  await expect(readWork(recoverable, signal)).rejects.toThrow(OfflineWorkError);
});

it('uses the preallocated next generation only when fresh and well formed', async () => {
  const first = await writeWork(recoverable, queue, undefined, signal);
  const next = newId();
  for (const invalid of [first, 'not-a-generation']) {
    await expect(recordDecision(recoverable, first, choice, signal, invalid)).rejects.toThrow(OfflineWorkError);
    expect((await readWork(recoverable, signal)).generation).toBe(first);
  }
  expect(await recordDecision(recoverable, first, choice, signal, next)).toBe(next);
  expect(await readWork(recoverable, signal)).toMatchObject({ generation: next, decisions: [choice] });
});

it('binds a matching position to the final drag without claiming the independent right end', async () => {
  const trim = { ...move, editId: newId(), kind: 'trimEnd', before: 5, after: 4 } as const;
  const edits = { ...work, edits: [move, trim, last, level] };
  const generation = await writeWork(recoverable, edits, undefined, signal);
  const match = { ...choice, matched: true, savedDuration: 5, saved: last.after, use: 'saved' } as const;
  const next = await recordDecision(recoverable, generation, match, signal);
  const row = rows.get(key) as object;
  const cut = { ...newer, kind: 'timing', editId: trim.editId, initial: null,
    saved: { start: 10, offset: 2, duration: 4 }, mine: { start: last.after, offset: 1, duration: 4 } } as const;
  await expect(recordDecision(recoverable, next, { ...cut, covered: [last.editId] }, signal)).rejects.toThrow(OfflineWorkError);
  const confirmed = await recordDecision(recoverable, next, cut, signal);
  expect(await readWork(recoverable, signal)).toMatchObject({ generation: confirmed, decisions: [match, cut] });
  for (const patch of [{ use: 'mine' }, { matched: false }, { matched: undefined }, { saved: 7 },
    { savedDuration: -1 }, { savedDuration: 9 }, { savedDuration: undefined }, { mine: move.after, saved: move.after }]) {
    rows.set(key, { ...row, decisions: [{ ...match, ...patch }] });
    await expect(readWork(recoverable, signal)).rejects.toThrow(OfflineWorkError);
    await expect(acknowledgeWork(recoverable, next, signal)).rejects.toThrow(OfflineWorkError);
  }
  rows.set(key, { ...row, work: { ...work, edits: [move, last, level] } });
  await expect(readWork(recoverable, signal)).rejects.toThrow(OfflineWorkError);
});

it.each([
  { positionUse: 'saved', use: 'saved', repeated: false }, { positionUse: 'saved', use: 'mine', repeated: false },
  { positionUse: 'saved', use: 'saved', repeated: true }, { positionUse: 'saved', use: 'mine', repeated: true },
  { positionUse: 'mine', use: 'saved', repeated: false }, { positionUse: 'mine', use: 'mine', repeated: false },
  { positionUse: 'mine', use: 'saved', repeated: true }, { positionUse: 'mine', use: 'mine', repeated: true },
] as const)('reopens after choosing $positionUse position and $use timing over a peer left trim (repeat $repeated)',
  async ({ positionUse, use, repeated }) => {
    const trim = { ...move, kind: 'trimEnd', before: 5, after: 3, editId: newId() } as const;
    const end = { ...trim, editId: newId(), before: 3, after: 2 };
    const edits = [move, trim, ...(repeated ? [last, end] : []), echo];
    const position = { ...choice, use: positionUse, mine: repeated ? last.after : move.after };
    const start = position[positionUse];
    const saved = { start: start + 1, offset: 2, duration: 4 };
    const mine = { start, offset: 1, duration: repeated ? end.after : trim.after };
    const tag = (revision: number) => '"' + revision + '-' + 'd'.repeat(64) + '"';
    const compared = positionUse === 'mine' ? 7 : 6;
    const pick = { ...newer, revision: compared, etag: tag(compared), kind: 'timing', editId: trim.editId,
      initial: null, saved, mine, use, ...(repeated && { covered: [end.editId] }) } as const;
    const first = await writeWork(recoverable, { edits, drafts: {} }, undefined, signal);
    const selected = await recordDecision(recoverable, first, position, signal);
    const requests: unknown[] = [];
    let peerCut = false;
    const send = vi.fn<typeof fetch>(async (_, init) => {
      const edit = JSON.parse(String(init?.body));
      const parent = new Headers(init?.headers).get('X-Story-Base')!;
      requests.push({ edit, parent });
      const positioning = edit.editId === position.requestId;
      const conflict = edit.editId === trim.editId;
      const moved = edit.editId === echo.editId;
      if (conflict) peerCut = true;
      const revision = positioning && !peerCut ? 6 : positioning || conflict ? compared :
        compared + Number(use === 'mine') + Number(moved);
      const headers = new Headers({ 'X-Story-Role': 'editor', 'X-Story-Edits': '1', 'Cache-Control': 'no-store',
        'X-Story-Base': parent, 'X-Story-Edit-Id': edit.editId, ETag: tag(revision) });
      if (conflict) headers.set('X-Story-Conflict', 'timing');
      else headers.set('X-Story-Edit-Revision', String(positioning ? 6 : revision));
      // Reopening recovers the original move receipt alongside the newer peer cut.
      if (positioning && peerCut) headers.set('X-Story-Committed-ETag', tag(6));
      const bounds = positioning && !peerCut ? { start } : positioning || conflict ? saved : pick[use];
      const clips = [{ ...clip, ...bounds }, { ...clip, id: echo.clipId, start: moved ? echo.after : echo.before }];
      return Response.json(documentFor({ ...base.project, clips }), { headers, status: conflict ? 412 : 200 });
    });
    vi.stubGlobal('fetch', send.mockResolvedValueOnce(Response.json({ id: 'ada', name: 'Ada', kind: 'guest', admin: false })));
    try {
      await requestSession('GET');
      async function reopen() {
        const row = await readWork(recoverable, signal);
        return syncEdits(recoverable, row.work.edits, signal, row.decisions);
      }
      const dispute = await reopen().catch(error => error);
      if (!(dispute instanceof OfflineConflict) || !dispute.timing) throw new Error('Expected a timing comparison');
      const { label, ...comparison } = dispute.timing.comparison;
      expect(label).toBe(clip.label);
      const decision = { ...comparison, use, requestId: pick.requestId };
      expect.soft(decision).toEqual(pick);
      if (repeated) {
        await expect(recordDecision(recoverable, selected, { ...pick, covered: [last.editId, end.editId] }, signal))
          .rejects.toThrow(OfflineWorkError);
      }
      const generation = await recordDecision(recoverable, selected, decision, signal);
      expect(await readWork(recoverable, signal)).toMatchObject({ generation, decisions: [position, pick] });
      expect(await reopen()).toBe(compared + Number(use === 'mine') + 1);
      const drag = { ...move, baseRevision: position.revision, before: position.saved, after: start, editId: position.requestId };
      const prefix = positionUse === 'mine' ? [{ edit: drag, parent: position.etag }] : [];
      const timing = { ...trim, kind: 'timing', baseRevision: compared, before: saved, after: mine, editId: pick.requestId };
      expect(requests).toEqual([...prefix, { edit: trim, parent: base.etag }, ...prefix,
        ...(use === 'mine' ? [{ edit: timing, parent: pick.etag }] : []), { edit: echo, parent: base.etag }]);
      await acknowledgeWork(recoverable, generation, signal);
      expect(await hasWork(base.accountId, base.ref.id, signal)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
