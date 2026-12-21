// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, set } from 'idb-keyval';
import { currentSession, requestSession, accountRequest } from './accounts';
import { editCheck, listProjects, offlineCheck } from './library';
import { inspectionSignal } from './accountScope';
import { lockDownloads, offlineLibrary, rememberDownloads, watchOfflineAccess } from './offlineLibrary';

vi.mock('idb-keyval', () => ({ createStore: vi.fn(() => vi.fn()), get: vi.fn(), set: vi.fn() }));
const alice = { id: 'writer', name: 'Alice', kind: 'full', admin: false };
const bob = { ...alice, name: 'Bob', id: 'visitor' };
const file = { id: 'a', title: 'Only Alice', revision: 1, role: 'owner', integrity: 'b'.repeat(64),
  checkedAt: 12, sources: [{ audioId: 'music', label: 'Prelude' }] } as const;
const row = () => ({ ...file, sources: [...file.sources] });
const send = vi.fn<typeof fetch>();
const signal = () => new AbortController().signal;
const signIn = async (user = alice) => {
  send.mockResolvedValueOnce(Response.json(user));
  await requestSession('POST');
};
let saved: unknown;
let stop: () => void;
beforeEach(async () => {
  localStorage.clear();
  vi.stubGlobal('fetch', send.mockReset());
  vi.mocked(get).mockReset().mockImplementation(async () => structuredClone(saved));
  vi.mocked(set).mockReset().mockImplementation(async (_key, state) => { saved = structuredClone(state); });
  saved = undefined;
  stop = watchOfflineAccess();
  await signIn();
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('still retires a withdrawn download when a later check in another tab fails', async () => {
  const shared = { ...row(), role: 'editor' as const };
  await rememberDownloads(alice.id, [shared], signal());
  const open = await offlineLibrary(signal());
  expect(open?.current()).toBe(true);
  let finish!: (response: Response) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const withdrawal = listProjects(signal());
  localStorage.setItem('story.offline.check', 'another-tab');
  window.dispatchEvent(new StorageEvent('storage', { key: 'story.offline.check' }));
  finish(Response.json({ projects: [] }));
  await expect(withdrawal).rejects.toThrow();
  expect(open?.current()).toBe(false);
  expect(await offlineLibrary(signal())).toBeUndefined();
});

it('prevents a late inspection from publishing when another tab checks access before any directory exists', async () => {
  let finish!: (response: Response) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const old = listProjects(signal());
  const key = 'story.offline.check';
  const token = localStorage.getItem(key);
  expect(token).toBeTruthy();
  expect(token).not.toContain(alice.id);
  localStorage.setItem(key, 'new-check');
  finish(Response.json({ projects: [] }));
  await expect(old).rejects.toThrow();
  await expect(rememberDownloads(alice.id, [row()], signal())).rejects.toThrow();
  expect(set).not.toHaveBeenCalled();
  expect(await offlineLibrary(signal())).toBeUndefined();
});

it('revokes a prior permission check before a delayed storage event arrives', async () => {
  const editor = { id: file.id, title: file.title, role: 'editor', revision: 1, updatedAt: null, canDownload: true };
  send.mockResolvedValueOnce(Response.json({ projects: [editor] }, { headers: {
    'Cache-Control': 'no-store', 'X-Story-Account': alice.id, 'X-Story-Checked-At': '200',
  } }));
  const [item] = await listProjects(signal());
  expect(offlineCheck(item, alice.id)).toBe(200);
  localStorage.setItem('story.offline.check', 'newer');
  expect(offlineCheck(item, alice.id)).toBeUndefined();
  expect(editCheck(item, alice.id)).toBeUndefined();
});

it('does not publish after a different tab checks the library during a storage write', async () => {
  send.mockResolvedValueOnce(Response.json({ projects: [] }));
  await listProjects(signal());
  vi.mocked(set).mockImplementationOnce(async (_k, state) => {
    saved = state;
    localStorage.setItem('story.offline.check', 'new-check');
  });
  await expect(rememberDownloads(alice.id, [row()], signal())).rejects.toThrow();
  expect(await offlineLibrary(signal())).toBeUndefined();
});

it('keeps the active directory but retires late inspection on an overlapping tab check', async () => {
  await rememberDownloads(alice.id, [row()], signal());
  const before = await offlineLibrary(signal());
  send.mockResolvedValueOnce(Response.json({ projects: [{ id: file.id, title: file.title, role: 'owner',
    updatedAt: null, revision: 1 }] }));
  await listProjects(signal());
  const scope = inspectionSignal();
  window.dispatchEvent(new StorageEvent('storage', { key: 'story.offline.check' }));
  expect(scope.aborted).toBe(false);
  localStorage.setItem('story.offline.check', 'new-check');
  window.dispatchEvent(new StorageEvent('storage', { key: 'story.offline.check' }));
  expect(scope.aborted).toBe(true);
  expect(before?.current()).toBe(true);
});

it('offers only this account’s inspected copies and leaves identifying data out of shared notifications', async () => {
  expect(await offlineLibrary(signal())).toBeUndefined();
  await rememberDownloads(alice.id, [row()], signal());
  const directory = await offlineLibrary(signal());
  expect(directory).toMatchObject({ accountId: alice.id, projects: [file] });
  expect(JSON.stringify(localStorage)).not.toMatch(/writer|Alice|Only Alice|Prelude|music/);
  expect(directory?.current()).toBe(true);
  lockDownloads();
  expect(directory?.current()).toBe(false);
  expect(await offlineLibrary(signal())).toBeUndefined();
  expect(saved).toBeDefined();
});

it.each(['removed', 'viewer', 'withdrawn', 'changed owner'])(
  'retires a %s grant before the next package inspection can be interrupted', async change => {
    const shared = { ...row(), role: 'editor' as const };
    await rememberDownloads(alice.id, [shared, { ...row(), id: 'other' }], signal());
    const previous = await offlineLibrary(signal());
    const guest = { id: file.id, title: file.title, role: 'editor', updatedAt: null, revision: 1, canDownload: true };
    const other = { id: 'other', title: 'Unrelated', role: 'owner', updatedAt: null, revision: 1 };
    const listing = change === 'removed' ? [other] : [other, { ...guest, canDownload: change !== 'withdrawn',
      role: change === 'viewer' ? 'viewer' : change === 'changed owner' ? 'owner' : 'editor' }];
    send.mockResolvedValueOnce(Response.json({ projects: listing }));
    const cancel = new AbortController();
    await listProjects(cancel.signal);
    cancel.abort();
    expect(previous?.current()).toBe(false);
    expect(await offlineLibrary(signal())).toBeUndefined();
    expect(vi.mocked(set)).toHaveBeenCalledTimes(1);
  });

it('keeps a currently authorized directory during the inspection of a newer library', async () => {
  const shared = { ...row(), role: 'editor' as const };
  await rememberDownloads(alice.id, [shared], signal());
  const previous = await offlineLibrary(signal());
  const item = { id: file.id, title: file.title, role: 'editor', updatedAt: null, revision: 2, canDownload: true };
  send.mockResolvedValueOnce(Response.json({ projects: [item] }));
  await listProjects(signal());
  expect(previous?.current()).toBe(true);
});

it.each(['switch', 'logout', 'expired', 'disabled', 'forbidden', 'permission loss'])(
  'retires offline access on %s', async reason => {
    await rememberDownloads(alice.id, [row()], signal());
    const active = await offlineLibrary(signal());
    expect(active?.current()).toBe(true);
    if (reason === 'switch') await signIn(bob);
    if (reason === 'logout') {
      send.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await requestSession('DELETE');
    }
    if (reason === 'expired' || reason === 'disabled') {
      send.mockResolvedValueOnce(new Response(null, { status: reason === 'expired' ? 401 : 404 }));
      await requestSession('GET');
    }
    if (reason === 'forbidden') {
      send.mockResolvedValueOnce(new Response(null, { status: 403 }));
      await accountRequest('projects/a/download', 'GET', undefined, signal(), alice.id, { projectId: 'a' });
    }
    if (reason === 'permission loss') await rememberDownloads(alice.id, [], signal());
    expect(active?.current()).toBe(false);
    expect(await offlineLibrary(signal())).toBeUndefined();
  });

it('keeps a changed library away from previously opened pages', async () => {
  await rememberDownloads(alice.id, [row()], signal());
  const a = await offlineLibrary(signal());
  const other = { ...row(), id: 'b', title: 'New' };
  await rememberDownloads(alice.id, [other], signal());
  expect(a?.current()).toBe(false);
  expect((await offlineLibrary(signal()))?.projects).toEqual([other]);
});

it('locks an earlier login even if the new login response cannot be read', async () => {
  await rememberDownloads(alice.id, [row()], signal());
  send.mockResolvedValueOnce(new Response('bad json'));
  await expect(requestSession('POST')).rejects.toThrow();
  expect(await offlineLibrary(signal())).toBeUndefined();
});

it('cannot unlock on a late first write after losing access', async () => {
  vi.mocked(set).mockImplementationOnce(async (_k, data) => { saved = data; lockDownloads(); });
  await expect(rememberDownloads(alice.id, [row()], signal())).rejects.toThrow();
  expect(await offlineLibrary(signal())).toBeUndefined();
});

it('cannot republish after a user switch during a slow write', async () => {
  vi.mocked(set).mockImplementationOnce(async (_k, data) => { saved = data; await signIn(bob); });
  await expect(rememberDownloads(alice.id, [row()], signal())).rejects.toThrow();
  expect(currentSession).toEqual(bob);
  expect(await offlineLibrary(signal())).toBeUndefined();
  await expect(rememberDownloads(alice.id, [row()], signal())).rejects.toThrow();
});

it('discards a late read after locking and rejects a cancelled inspection', async () => {
  await rememberDownloads(alice.id, [row()], signal());
  vi.mocked(get).mockImplementationOnce(async () => { lockDownloads(); return saved; });
  expect(await offlineLibrary(signal())).toBeUndefined();
  const ctrl = new AbortController();
  ctrl.abort();
  await expect(rememberDownloads(alice.id, [row()], ctrl.signal)).rejects.toThrow();
});

it('will not announce a saved download when the directory write fails', async () => {
  await rememberDownloads(alice.id, [row()], signal());
  vi.mocked(set).mockRejectedValueOnce(new DOMException('private', 'QuotaExceededError'));
  await expect(rememberDownloads(alice.id, [{ ...row(), revision: 2 }], signal())).rejects.toThrow();
  expect(await offlineLibrary(signal())).toBeUndefined();
});

it.each([{ role: 'viewer' }, { revision: -1 }, { id: '../b' }, { integrity: '' }, { checkedAt: 0 },
  { sources: [{ audioId: 'a', label: 42 }] }])('withholds corrupt directory data %#', async change => {
  await rememberDownloads(alice.id, [row()], signal());
  Object.assign((saved as { projects: object[] }).projects[0], change);
  expect(await offlineLibrary(signal())).toBeUndefined();
});
