import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { newId } from '../lib/id';
import { submission } from './drafts';
import { acknowledgeWork, hasWork, OfflineWorkError, readWork, writeWork, type OfflineWork, type WorkBase } from './offlineWork';

const disk = vi.hoisted(() => ({ open: vi.fn(), put: vi.fn() }));
vi.mock('idb-keyval', async importOriginal => ({ ...await importOriginal(), createStore: disk.open }));

const signal = new AbortController().signal;
const clip = { id: 'line', trackId: 'voice', audioId: 'a', blobId: 'sea:a', projectId: 'sea',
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
