import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from './accounts';
import { resetAccountScope } from './accountScope';
import { startAutosave } from './autosave';
import { choosePosition, openProject } from './library';
import store from '../store/useProjectStore';

const storage = vi.hoisted(() => new Map<string, unknown>());
const persist = vi.hoisted(() => vi.fn(async (key: string, value: unknown) => {
  storage.set(key, structuredClone(value));
}));
const remove = vi.hoisted(() => vi.fn(async (key: string) => { storage.delete(key); }));
const read = vi.hoisted(() => vi.fn(async (key: string) => structuredClone(storage.get(key))));
const list = vi.hoisted(() => vi.fn(async () => [...storage.keys()]));
vi.mock('idb-keyval', () => ({
  createStore: () => null,
  keys: list,
  get: read,
  set: persist,
  del: remove,
}));
const row = { id: 'A', title: 'Harbor', role: 'editor', updatedAt: 1, revision: 1 } as const;
const tag = (revision: number) => '"' + revision + '-' + 'c'.repeat(64) + '"';
function response(revision: number, start: number, role = 'editor') {
  return Response.json({ schemaVersion: 1, project: { id: row.id, name: row.title,
    tracks: [{ id: 't', name: 'Sea', type: 'sfx' }],
    clips: [{ id: 'c', trackId: 't', label: 'private words', audioId: 'a', start, offset: 0, duration: 1,
      sourceDuration: 1, gain: .4, fadeIn: 0, fadeOut: 0 }],
  } }, { headers: { ETag: tag(revision), 'X-Story-Role': role, 'X-Story-Merge': '1',
    'X-Story-Edits': '1', 'X-Story-Live': '1' } });
}
const send = vi.fn<typeof fetch>();
let stop: () => void;
const locks = new Set<string>();
const open = () => openProject(row, new AbortController().signal);
async function visit(account = 'writer') {
  stop?.();
  resetAccountScope();
  store.setState(store.getInitialState(), true);
  await Promise.resolve();
  send.mockResolvedValueOnce(Response.json({ id: account, name: 'Rae', kind: 'guest', admin: false }));
  await requestSession('GET');
  stop = startAutosave();
}
beforeEach(async () => {
  vi.stubGlobal('fetch', send.mockReset());
  vi.stubGlobal('indexedDB', {});
  vi.stubGlobal('navigator', { locks: {
    request: async (name: string, _: unknown, callback: (lock: unknown) => Promise<void>) => {
      if (locks.has(name)) return callback(null);
      locks.add(name);
      try { await callback({ name }); } finally { locks.delete(name); }
    },
  } });
  storage.clear();
  remove.mockReset();
  read.mockReset();
  list.mockReset();
  persist.mockReset();
  await visit();
  send.mockResolvedValueOnce(response(1, .6));
  await open();
  send.mockClear();
});
afterEach(() => {
  stop();
  resetAccountScope();
  vi.unstubAllGlobals();
});
async function interrupted() {
  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  store.getState().moveClip('c', .8);
  await vi.waitFor(() => expect(store.getState().saveError).toBeDefined());
  expect(send).toHaveBeenCalledTimes(1);
  return JSON.parse(send.mock.calls[0][1]?.body as string);
}
function accepted(editId: string, revision = 2, start = .8) {
  const r = response(revision, start);
  r.headers.set('X-Story-Edit-Id', editId);
  r.headers.set('X-Story-Edit-Revision', String(revision));
  r.headers.set('X-Story-Base', tag(revision - 1));
  return r;
}

it.each([false, true])('recovers the original edit across tab loss, previously committed=%s', async committed => {
  const move = await interrupted();
  await visit();
  send.mockClear().mockResolvedValueOnce(response(committed ? 2 : 1, committed ? .8 : .6))
    .mockResolvedValueOnce(accepted(move.editId));
  await open();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  const [, request] = send.mock.calls[1];
  expect(JSON.parse(request!.body as string)).toEqual(move);
  expect(new Headers(request?.headers).get('X-Story-Base')).toBe(tag(1));
  expect(new Headers(request?.headers).get('X-Story-Recover')).toBe('1');
  await vi.waitFor(() => expect(storage.size).toBe(0));
  expect(store.getState().project.clips[0].start).toBe(.8);
  expect(store.getState().pendingEdits).toEqual([]);
  await visit();
  send.mockClear().mockResolvedValueOnce(response(2, .8));
  await open();
  expect(send).toHaveBeenCalledTimes(1);
});

it('preserves later edits queued while the first reply is outstanding', async () => {
  let lose!: (r: Response) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { lose = resolve; }));
  store.getState().moveClip('c', .8);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  store.getState().moveClip('c', .9);
  const edits = store.getState().pendingEdits;
  lose(new Response(null, { status: 503 }));
  await vi.waitFor(() => expect(store.getState().saveError).toBeDefined());
  await visit();
  send.mockClear().mockResolvedValueOnce(response(2, .8))
    .mockResolvedValueOnce(accepted(edits[0].editId))
    .mockResolvedValueOnce(accepted(edits[1].editId, 3, .9));
  await open();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  expect(send.mock.calls.slice(1).map(([, init]) => JSON.parse(init!.body as string))).toEqual(edits);
  await vi.waitFor(() => expect(storage.size).toBe(0));
  expect(store.getState().project.clips[0].start).toBe(.9);
});

it('keeps the queue locked through the last checkpoint after sign-out', async () => {
  const first = await interrupted();
  const [key] = storage.keys();
  let finish!: () => void;
  persist.mockImplementationOnce((key, value) => new Promise<void>(resolve => {
    finish = () => { storage.set(key, structuredClone(value)); resolve(); };
  }));
  store.getState().moveClip('c', .9);
  const edits = store.getState().pendingEdits;
  await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(2));

  // If the new visit reads the old prefix, its ACK will delete both edits.
  await visit();
  let acknowledge!: (r: Response) => void;
  const reply = new Promise<Response>(resolve => { acknowledge = resolve; });
  send.mockClear().mockResolvedValueOnce(response(1, .6)).mockImplementationOnce(() => reply);
  await open();
  finish();
  await persist.mock.results[1].value;
  acknowledge(accepted(first.editId));
  await vi.waitFor(() => {
    expect(store.getState().saving).toBeFalsy();
    expect(store.getState().cleaningDevice).toBeFalsy();
  });
  expect(storage.get(key)).toMatchObject({ edits });
  await vi.waitFor(() => expect(locks.has(key)).toBe(false));
  expect(send).toHaveBeenCalledTimes(1);

  send.mockReset();
  await visit();
  send.mockClear().mockResolvedValueOnce(response(1, .6))
    .mockResolvedValueOnce(accepted(first.editId))
    .mockResolvedValueOnce(accepted(edits[1].editId, 3, .9));
  await open();
  await vi.waitFor(() => expect(storage.size).toBe(0));
  expect(send.mock.calls.slice(1).map(([, init]) => JSON.parse(init!.body as string))).toEqual(edits);
});

it('holds the lock through a pending deletion and rejects writes after retirement', async () => {
  await interrupted();
  const [key] = storage.keys();
  const state = store.getState();
  const journal = state.server!.journal!;
  let finish!: () => void;
  remove.mockImplementationOnce(key => new Promise<void>(resolve => {
    finish = () => { storage.delete(key); resolve(); };
  }));
  const discarded = journal.discard();
  await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
  await visit();
  const held = locks.has(key);
  finish();
  await discarded;
  await vi.waitFor(() => expect(locks.has(key)).toBe(false));
  expect(held).toBe(true);
  journal.write(state);
  await expect(journal.flush(state)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(journal.discard()).rejects.toMatchObject({ name: 'AbortError' });
  expect(persist).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(1);
});

it.each([false, true])('blocks stale writes through discard, deletion fails=%s', async blocked => {
  const move = await interrupted();
  const state = store.getState();
  const journal = state.server!.journal!;
  let finish!: () => void;
  remove.mockImplementationOnce(key => new Promise<void>((resolve, reject) => {
    finish = () => {
      if (blocked) return reject(new Error('blocked'));
      storage.delete(key);
      resolve();
    };
  }));
  const discarded = journal.discard();
  await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  // Even a stale retry callback must not checkpoint this queue behind the
  // deletion or tell autosave it may send the abandoned edit.
  journal.write(state);
  const retry = journal.flush(state).then(() => true, () => false);
  finish();
  if (blocked) await expect(discarded).rejects.toThrow(/could not discard/i);
  else await discarded;
  expect(await retry).toBe(false);
  expect(persist).toHaveBeenCalledOnce();
  if (blocked) {
    expect([...storage.values()][0]).toMatchObject({ edits: [move] });
    send.mockResolvedValueOnce(accepted(move.editId));
    state.saveError!.retry();
    await vi.waitFor(() => expect(store.getState().pendingEdits).toEqual([]));
    expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toEqual(move);
  }
  await visit();
  send.mockClear().mockResolvedValueOnce(response(blocked ? 2 : 1, blocked ? .8 : .6));
  await open();
  expect(store.getState().pendingEdits).toEqual([]);
  expect(storage.size).toBe(0);
  expect(send).toHaveBeenCalledOnce();
});

it('keeps a newer gesture that supersedes discard without reviving the old snapshot', async () => {
  await interrupted();
  const old = store.getState();
  const journal = old.server!.journal!;
  let finish!: () => void;
  remove.mockImplementationOnce(key => new Promise<void>(resolve => {
    finish = () => { storage.delete(key); resolve(); };
  }));
  const discarded = journal.discard();
  await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  store.getState().moveClip('c', .9);
  const latest = store.getState();
  journal.write(old);
  finish();
  await discarded;
  await journal.flush(latest);
  expect(persist).toHaveBeenCalledTimes(2);
  expect([...storage.values()][0]).toMatchObject({ edits: latest.pendingEdits });
  expect(send).toHaveBeenCalledOnce();
});

it('releases an unclaimed queue when the visit ends during inspection', async () => {
  await interrupted();
  const [key] = storage.keys();
  await visit();
  let finish!: () => void;
  read.mockImplementationOnce(key => new Promise(resolve => {
    finish = () => resolve(structuredClone(storage.get(key)));
  }));
  send.mockClear().mockResolvedValueOnce(response(1, .6));
  const opening = open();
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(locks.has(key)).toBe(true);
  resetAccountScope();
  await vi.waitFor(() => expect(locks.has(key)).toBe(false));
  finish();
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
  expect(store.getState().server).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps pending intent private across account changes and a downgrade to Viewer', async () => {
  const move = await interrupted();
  expect(storage.size).toBe(1);
  expect(JSON.stringify([...storage.values()])).not.toMatch(/private words|Harbor|blobId|tracks|cookie|Rae/);
  for (const [actor, role] of [['other','editor'], ['writer','viewer']]) {
    await visit(actor);
    send.mockClear().mockResolvedValueOnce(response(1, .6, role));
    await open();
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.getState().project.clips[0].start).toBe(.6);
    expect(store.getState().pendingEdits).toEqual([]);
    expect(storage.size).toBe(1);
  }
  await visit();
  send.mockClear().mockResolvedValueOnce(response(1, .6)).mockResolvedValueOnce(accepted(move.editId));
  await open();
  await vi.waitFor(() => expect(storage.size).toBe(0));
  expect(send).toHaveBeenCalledTimes(2);
});

it('does not start sending before the local write completes, even on failure', async () => {
  let resume!: () => void;
  persist.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  store.getState().moveClip('c', .8);
  await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
  expect(send).not.toHaveBeenCalled();
  resume();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
});

it.each(['locks','indexedDB','scan'])('offers only the saved timeline if %s is unavailable', async problem => {
  await visit();
  if (problem === 'scan') list.mockRejectedValueOnce(new Error('blocked'));
  else vi.stubGlobal(problem === 'locks' ? 'navigator' : 'indexedDB', undefined);
  send.mockClear().mockResolvedValueOnce(response(1, .6));
  expect(await open()).toBe(true);
  store.getState().moveClip('c', .8);
  expect(store.getState().server?.journalIssue).toBe('unavailable');
  expect(store.getState().project.clips[0].start).toBe(.6);
  expect(send).toHaveBeenCalledTimes(1);
});

it('opens the authorized version when the edited clip was removed, preserving the private queue', async () => {
  await interrupted();
  await visit();
  const latest = response(2, .6);
  const doc = await latest.json();
  doc.project.clips = [];
  send.mockClear().mockResolvedValueOnce(Response.json(doc, { headers: latest.headers }));
  expect(await open()).toBe(true);
  expect(store.getState().server?.journalIssue).toBe('unmatched');
  expect(store.getState().project.clips).toEqual([]);
  expect(storage.size).toBe(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it('reports another abandoned queue until a second open recovers it, ignoring active tabs', async () => {
  const first = await interrupted();
  const [[key, initial]] = [...storage] as [string, { edits: [{ editId: string }] }][];
  const second = structuredClone(initial);
  second.edits[0].editId = 'other';
  storage.set(key + '-other', second);
  storage.set(key + '-busy', initial);
  locks.add(key + '-busy');
  await visit();
  send.mockClear().mockResolvedValueOnce(response(1, .6)).mockResolvedValueOnce(accepted(first.editId));
  await open();
  await vi.waitFor(() => expect(storage.size).toBe(2));
  expect(store.getState().server?.journalIssue).toBe('additional');
  send.mockClear().mockResolvedValueOnce(response(2, .8)).mockResolvedValueOnce(accepted('other'));
  await open();
  await vi.waitFor(() => expect(storage.size).toBe(1));
  expect(store.getState().server?.journalIssue).toBeUndefined();
  expect(storage.has(key + '-busy')).toBe(true);
  locks.delete(key + '-busy');
});

it.each([false, true])('awaits confirmed discard after access stops, deletion fails=%s', async blocked => {
  await interrupted();
  const stopped = { ...store.getState().server!, liveStopped: 'denied' as const };
  store.setState({ server: stopped });
  vi.stubGlobal('window', { confirm: () => true });
  if (blocked) remove.mockRejectedValueOnce(new Error('quota'));
  send.mockClear().mockResolvedValueOnce(response(1, .6));
  if (blocked) {
    await expect(open()).rejects.toThrow(/could not discard/i);
    expect(store.getState().server).toBe(stopped);
    expect(storage.size).toBe(1);
    send.mockResolvedValueOnce(response(1, .6));
  }
  expect(await open()).toBe(true);
  expect(storage.size).toBe(0);
  await visit();
  send.mockClear().mockResolvedValueOnce(response(1, .6));
  await open();
  expect(send).toHaveBeenCalledTimes(1);
  expect(store.getState().pendingEdits).toEqual([]);
});

it('retries a failed checkpoint before sending anything to the gateway', async () => {
  persist.mockRejectedValueOnce(new Error('quota'));
  store.getState().moveClip('c', .8);
  await vi.waitFor(() => expect(store.getState().saveError?.message).toMatch(/on this device/));
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(accepted(store.getState().pendingEdits[0].editId));
  store.getState().saveError!.retry();
  await vi.waitFor(() => expect(store.getState().pendingEdits).toHaveLength(0));
  expect(send).toHaveBeenCalledTimes(1);
  expect(storage.size).toBe(0);
});

it('reports a device failure on later work even when the first save has already failed', async () => {
  await interrupted();
  const failedSave = store.getState().saveError;
  persist.mockRejectedValueOnce(new Error('full'));
  store.getState().updateClip('c', { gain: .95 });
  await vi.waitFor(() => expect(store.getState().deviceError).toBeDefined());
  store.getState().deviceError!.retry();
  await vi.waitFor(() => expect(store.getState().deviceError).toBeUndefined());
  expect([...storage.values()][0]).toMatchObject({ edits: [{ after: .8 }, { after: .95 }] });
  expect(store.getState().saveError).toBe(failedSave);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(['receipt', 'choice'])('reports and retries local deletion after a %s without resending', async action => {
  remove.mockRejectedValueOnce(new Error('blocked'));
  let complete!: (r: Response) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  store.getState().moveClip('c', .8);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const id = store.getState().pendingEdits[0].editId;
  if (action === 'receipt') complete(accepted(id));
  else {
    const r = response(2, .9);
    r.headers.set('X-Story-Base', tag(1));
    r.headers.set('X-Story-Edit-Id', id);
    r.headers.set('X-Story-Conflict', 'move');
    complete(new Response(r.body, { status: 412, headers: r.headers }));
    await vi.waitFor(() => expect(store.getState().server?.position).toBeDefined());
    send.mockResolvedValueOnce(response(2, .9));
    await choosePosition(store.getState().server!.position!, 'saved');
  }
  await vi.waitFor(() => expect(store.getState().deviceError).toBeDefined());
  expect(store.getState().pendingEdits).toEqual([]);
  expect(storage.size).toBe(1);
  store.getState().deviceError!.retry();
  await vi.waitFor(() => expect(storage.size).toBe(0));
  expect(store.getState().deviceError).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(action === 'receipt' ? 1 : 2);
});

it.each([false, true])('recovers the original opposite trim after a merged gain, queued move=%s', async move => {
  const start = move ? .75 : .6;
  const revision = move ? 4 : 3;
  const parent = move ? 4 : 1;
  async function cut(step = revision, duration = .75) {
    const r = response(step, step === 3 ? .6 : start);
    const data = await r.json();
    Object.assign(data.project.clips[0], { gain: .7, duration });
    return Response.json(data, { headers: r.headers });
  }
  async function acknowledge(step: number) {
    const ack = await cut(step);
    ack.headers.set('X-Story-Base', tag(1));
    ack.headers.set('X-Story-Edit-Revision', String(step));
    ack.headers.set('X-Story-Edit-Id', store.getState().pendingEdits[0].editId);
    return ack;
  }
  send.mockImplementationOnce(() => acknowledge(3)).mockResolvedValueOnce(await cut(3));
  if (move) send.mockImplementationOnce(() => acknowledge(4));
  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  store.getState().updateClip('c', { gain: .7 });
  if (move) store.getState().moveClip('c', start);
  store.getState().updateClip('c', { offset: .25, duration: .75, start: start + .25 });
  const trim = store.getState().pendingEdits.at(-1)!;
  await vi.waitFor(() => expect(store.getState().saveError).toBeDefined());
  expect(store.getState().pendingEdits).toEqual([trim]);
  expect([...storage.values()][0]).toMatchObject({
    etag: tag(revision), edits: [trim], timing: [{ start, offset: 0, duration: 1 }],
  });
  await visit();
  const comparison = await cut();
  comparison.headers.set('X-Story-Base', tag(parent));
  comparison.headers.set('X-Story-Conflict', 'edges');
  comparison.headers.set('X-Story-Edit-Id', trim.editId);
  send.mockClear().mockResolvedValueOnce(await cut())
    .mockResolvedValueOnce(new Response(comparison.body, { status: 412, headers: comparison.headers }))
    .mockImplementationOnce(async () => {
      const r = await cut(revision + 1, .5);
      const data = await r.json();
      Object.assign(data.project.clips[0], { offset: .25, start: start + .25 });
      r.headers.set('X-Story-Base', tag(revision));
      r.headers.set('X-Story-Edit-Revision', String(revision + 1));
      r.headers.set('X-Story-Edit-Id', store.getState().pendingEdits[0].editId);
      return Response.json(data, { headers: r.headers });
    });
  await open();
  await vi.waitFor(() => expect(storage.size).toBe(0));
  expect(send).toHaveBeenCalledTimes(3);
  expect(new Headers(send.mock.calls[1][1]?.headers).get('X-Story-Base')).toBe(tag(parent));
  expect(JSON.parse(send.mock.calls[1][1]!.body as string)).toEqual(trim);
  expect(JSON.parse(send.mock.calls[2][1]!.body as string)).toMatchObject({
    kind: 'timing', before: { start, offset: 0, duration: .75 },
    after: { start: start + .25, offset: .25, duration: .5 }, baseRevision: revision,
  });
  expect(store.getState().project.clips[0]).toMatchObject({ gain: .7, start: start + .25, offset: .25, duration: .5 });
});

it.each([['saved', false], ['mine', false], ['identical', false], ['mine', true]] as const)(
  'restores a pending right trim at the accepted start after resolving the move as %s, reset=%s', async (action, reset) => {
    async function peer(step = 4, marker?: 'move' | 'timing' | 'timing-return') {
      const r = response(step, step === 7 ? .6 : step === 5 ? .9 : .8);
      const data = await r.json();
      Object.assign(data.project.clips[0], { gain: .7, duration: step === 7 ? 1 : .75 });
      if (marker) {
        r.headers.set('X-Story-Base', tag(1));
        r.headers.set('X-Story-Edit-Id', store.getState().pendingEdits[0].editId);
        r.headers.set('X-Story-Conflict', marker);
      }
      return Response.json(data, { headers: r.headers, status: marker ? 412 : 200 });
    }
    async function receipt(step: number) {
      const r = await peer(step);
      r.headers.set('X-Story-Base', tag(step === 4 ? 1 : 4));
      r.headers.set('X-Story-Edit-Id', store.getState().pendingEdits[0].editId);
      r.headers.set('X-Story-Edit-Revision', String(step));
      return r;
    }
    send.mockImplementationOnce(() => receipt(4)).mockResolvedValueOnce(await peer())
      .mockImplementationOnce(() => peer(4, 'move'));
    if (action !== 'identical') send.mockResolvedValueOnce(await peer());
    send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const { moveClip, updateClip } = store.getState();
    updateClip('c', { gain: .7 });
    moveClip('c', action === 'identical' ? .8 : .9);
    updateClip('c', { duration: .5 });
    const trim = store.getState().pendingEdits[2];
    if (action !== 'identical') {
      await vi.waitFor(() => expect(store.getState().server?.position).toBeDefined());
      await choosePosition(store.getState().server!.position!, action);
    }
    await vi.waitFor(() => expect(store.getState().saveError).toBeDefined());
    const start = action === 'mine' ? .9 : .8;
    expect(store.getState().project.clips[0]).toMatchObject({ start, duration: .5 });
    expect(store.getState().project.clips[0]).not.toHaveProperty('comparisonStart');
    const edits = store.getState().pendingEdits;
    expect(edits.at(-1)).toEqual(trim);
    await visit();
    send.mockClear().mockResolvedValueOnce(await peer());
    if (action === 'mine') send.mockImplementationOnce(() => receipt(5));
    const revision = reset ? 7 : action === 'mine' ? 5 : 4;
    send.mockImplementationOnce(() => peer(revision, reset ? 'timing-return' : 'timing'));
    await open();
    await vi.waitFor(() => expect(store.getState().saving).toBeFalsy());
    expect(store.getState().server?.journalIssue).toBeUndefined();
    const saved = { start: reset ? .6 : start, duration: reset ? 1 : .75 };
    expect(store.getState().server?.position).toMatchObject({
      timing: true, durationOnly: true, saved, mine: { start: saved.start, duration: .5 },
    });
    expect(store.getState().project.clips[0]).not.toHaveProperty('comparisonStart');
    expect(send.mock.calls.slice(1).map(([, init]) => JSON.parse(init!.body as string))).toEqual(edits);
    send.mockResolvedValueOnce(await peer(revision));
    await choosePosition(store.getState().server!.position!, 'saved');
    await vi.waitFor(() => expect(storage.size).toBe(0));
    expect(store.getState().project.clips[0]).toMatchObject(saved);
  });

it('does not republish an unchanged queue when access stops during confirmed project switch', async () => {
  await interrupted();
  vi.stubGlobal('window', { confirm: () => true });
  let release!: () => void;
  remove.mockImplementationOnce(key => new Promise<void>(resolve => {
    release = () => { storage.delete(key); resolve(); };
  }));
  const next = response(1, .6);
  const data = await next.json();
  data.project.id = 'other';
  send.mockResolvedValueOnce(Response.json(data, { headers: next.headers }));
  const switching = openProject({ ...row, id: 'other' }, new AbortController().signal);
  await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  store.setState({ server: { ...store.getState().server!, liveStopped: 'denied' } });
  release();
  expect(await switching).toBe(false);
  expect(store.getState().server?.liveStopped).toBe('denied');
  await visit();
  send.mockClear().mockResolvedValueOnce(response(1, .6));
  await open();
  expect(storage.size).toBe(0);
  expect(send).toHaveBeenCalledOnce();
});

it.each(['start', 'offset', 'duration', 'move base', 'comparison start'])(
  'rejects a mismatched %s in a right trim behind a replacement move', async fault => {
    const move = await interrupted();
    const [[key, entry]] = [...storage];
    const trim = { ...move, kind: 'trimEnd', editId: 'trim', before: .75, after: .5 };
    const origin = { start: fault === 'start' ? .9 : .8, offset: fault === 'offset' ? .1 : 0,
      duration: fault === 'duration' ? .65 : .75, comparisonStart: fault === 'comparison start' ? -1 : .6 };
    storage.set(key, { ...entry as object, etag: tag(3), parents: [undefined, tag(1)], timing: [undefined, origin],
      edits: [{ ...move, baseRevision: fault === 'move base' ? 2 : 3 }, trim] });
    await visit();
    send.mockClear().mockResolvedValueOnce(response(3, .6));
    await open();
    expect(store.getState().server?.journalIssue).toBe('unmatched');
    expect(storage.size).toBe(1);
    expect(send).toHaveBeenCalledOnce();
  });
