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

it('recovers the original opposite trim after the merged gain was already acknowledged', async () => {
  async function cut(revision = 3, duration = .75) {
    const r = response(revision, .6);
    const data = await r.json();
    Object.assign(data.project.clips[0], { gain: .7, duration });
    return Response.json(data, { headers: r.headers });
  }
  const ack = await cut();
  send.mockImplementationOnce(async () => {
    ack.headers.set('X-Story-Base', tag(1));
    ack.headers.set('X-Story-Edit-Revision', '3');
    ack.headers.set('X-Story-Edit-Id', store.getState().pendingEdits[0].editId);
    return ack;
  }).mockResolvedValueOnce(await cut()).mockResolvedValueOnce(new Response(null, { status: 503 }));
  store.getState().updateClip('c', { gain: .7 });
  store.getState().updateClip('c', { offset: .25, duration: .75, start: .85 });
  const trim = store.getState().pendingEdits[1];
  await vi.waitFor(() => expect(store.getState().saveError).toBeDefined());
  expect(store.getState().pendingEdits).toEqual([trim]);
  await visit();
  const comparison = await cut();
  comparison.headers.set('X-Story-Base', tag(1));
  comparison.headers.set('X-Story-Conflict', 'edges');
  comparison.headers.set('X-Story-Edit-Id', trim.editId);
  send.mockClear().mockResolvedValueOnce(await cut())
    .mockResolvedValueOnce(new Response(comparison.body, { status: 412, headers: comparison.headers }))
    .mockImplementationOnce(async () => {
      const r = await cut(4, .5);
      const data = await r.json();
      Object.assign(data.project.clips[0], { offset: .25, start: .85 });
      r.headers.set('X-Story-Base', tag(3));
      r.headers.set('X-Story-Edit-Revision', '4');
      r.headers.set('X-Story-Edit-Id', store.getState().pendingEdits[0].editId);
      return Response.json(data, { headers: r.headers });
    });
  await open();
  await vi.waitFor(() => expect(storage.size).toBe(0));
  expect(send).toHaveBeenCalledTimes(3);
  expect(new Headers(send.mock.calls[1][1]?.headers).get('X-Story-Base')).toBe(tag(1));
  expect(JSON.parse(send.mock.calls[1][1]!.body as string)).toEqual(trim);
  expect(JSON.parse(send.mock.calls[2][1]!.body as string)).toMatchObject({
    kind: 'timing', before: { start: .6, offset: 0, duration: .75 },
    after: { start: .85, offset: .25, duration: .5 }, baseRevision: 3,
  });
  expect(store.getState().project.clips[0]).toMatchObject({ gain: .7, start: .85, offset: .25, duration: .5 });
});
