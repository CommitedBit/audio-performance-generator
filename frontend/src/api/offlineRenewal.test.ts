import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { permissionTime } from './offlineRenewal';
import type { SealedPackage } from './packageIntegrity';

const disk = vi.hoisted(() => ({ open: vi.fn(), put: vi.fn(), get: vi.fn() }));
vi.mock('idb-keyval', async original => ({ ...await original(), createStore: disk.open }));

const saved: SealedPackage = {
  format: 1, accountId: 'ada', projectId: 'sea', role: 'editor', revision: 0, checkedAt: 100,
  etag: '"0-' + 'a'.repeat(64) + '"', integrity: 'b'.repeat(64), audio: [],
  document: { schemaVersion: 1, project: { id: 'sea', name: 'Sea',
    tracks: [{ id: 'voice', name: 'Voice', type: 'voice' }], clips: [] } },
  drafts: { voice: [], music: [], sfx: [] },
};
const key = ['ada', 'sea', saved.integrity, 100];
const signal = new AbortController().signal;
const check = (confirmed?: number) => permissionTime(saved, confirmed, signal);
let row: unknown;
let opening: () => Promise<void>;
let beforeUpdate: () => void;
let beforeCommit: () => Promise<void>;

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(500);
  disk.put.mockClear();
  disk.get.mockClear();
  row = undefined;
  beforeUpdate = () => {};
  opening = beforeCommit = async () => {};
  // Keep the real get and update callbacks. An IDB write can still abort
  // after the put request succeeded, leaving the old row intact.
  disk.open.mockImplementation(() => async (mode: string, run: (store: unknown) => unknown) => {
    await opening();
    let aborted = false;
    const transaction = {
      oncomplete: () => {}, onabort: () => {},
      abort() { aborted = true; transaction.onabort(); },
    };
    function get(parts: unknown[]) {
      disk.get(parts);
      const req = { result: undefined as unknown, onsuccess: () => {} };
      queueMicrotask(() => {
        if (mode === 'readwrite') beforeUpdate();
        req.result = structuredClone(row);
        req.onsuccess();
      });
      return req;
    }
    function put(value: unknown, parts: unknown[]) {
      if (mode !== 'readwrite') throw new Error();
      disk.put(parts);
      queueMicrotask(async () => {
        try {
          await beforeCommit();
          if (!aborted) row = structuredClone(value);
          transaction.oncomplete();
        } catch { transaction.abort(); }
      });
    }
    return run({ transaction, get, put });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('binds renewal to the same account, story and original sealed package without changing it', async () => {
  const original = structuredClone(saved);
  expect(await check()).toBe(100);
  expect(await check(250)).toBe(250);
  expect(disk.open).toHaveBeenCalledWith('story-offline-permissions', 'permissions');
  expect(disk.get).toHaveBeenNthCalledWith(1, key);
  expect(disk.put).toHaveBeenCalledWith(key);
  const data = new TextEncoder().encode(JSON.stringify([1, ...key, 250]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  expect(row).toEqual({ format: 1, accountId: 'ada', projectId: 'sea', originalCheckedAt: 100,
    integrity: saved.integrity, checkedAt: 250, checksum: [...hash].map(b => b.toString(16).padStart(2, '0')).join('') });
  for (const proof of [undefined, 99, 100, 200, 250, 501, NaN, Infinity, 450.5]) {
    expect(await check(proof)).toBe(250);
  }
  expect(disk.put).toHaveBeenCalledOnce();
  expect(saved).toEqual(original);
});

it('never extends Owner access or starts a request for an aborted visit', async () => {
  expect(await permissionTime({ ...saved, role: 'owner' }, 300, signal)).toBe(100);
  const controller = new AbortController();
  controller.abort();
  await expect(permissionTime(saved, 300, controller.signal)).rejects.toBe(controller.signal.reason);
  expect(disk.get).not.toHaveBeenCalled();
  expect(disk.put).not.toHaveBeenCalled();
});

it('ignores a damaged or swapped receipt and repairs it only with fresh proof', async () => {
  await check(400);
  const good = row as object;
  for (const patch of [{ extra: true }, { format: 2 }, { accountId: 'eve' }, { projectId: 'other' },
    { originalCheckedAt: 99 }, { integrity: 'd'.repeat(64) }, { checkedAt: 401 }, { checksum: 'e'.repeat(64) }]) {
    row = { ...good, ...patch };
    const invalid = row;
    expect(await check()).toBe(100);
    expect(row).toBe(invalid);
    expect(await check(250)).toBe(250);
    expect(await check()).toBe(250);
  }
});

it('verifies a competing tab’s newest receipt before retrying a delayed write', async () => {
  await check(410);
  const newer = row;
  row = undefined;
  beforeUpdate = () => { row = newer; beforeUpdate = () => {}; };
  expect(await check(300)).toBe(410);
  expect(row).toBe(newer);
  const earlier = row;
  row = undefined;
  beforeUpdate = () => { row = earlier; beforeUpdate = () => {}; };
  expect(await check(450)).toBe(450);
  expect(await check()).toBe(450);
});

it('uses the last verified time on failed commit and retries the same proof', async () => {
  await check(240);
  beforeCommit = async () => { throw new Error('private details'); };
  expect(await check(340)).toBe(240);
  expect(await check()).toBe(240);
  beforeCommit = async () => {};
  expect(await check(340)).toBe(340);
  expect(await check()).toBe(340);
});

it('aborts an in-flight write on account change', async () => {
  const controller = new AbortController();
  beforeCommit = async () => controller.abort();
  await expect(permissionTime(saved, 400, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(disk.put).toHaveBeenCalledOnce();
  expect(row).toBeUndefined();
});

it('returns the original grant on blocked storage and ignores a late open', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  opening = () => new Promise<void>(done => { release = done; });
  const pending = check(450);
  await vi.advanceTimersByTimeAsync(31000);
  expect(await pending).toBe(100);
  disk.open.mockClear();
  release();
  opening = async () => {};
  expect(await check()).toBe(100);
  expect(disk.open).toHaveBeenCalledOnce();
  expect(disk.put).not.toHaveBeenCalled();
});

it('revalidates when only the competing checksum changed since the initial read', async () => {
  await check(450);
  const verified = row;
  row = { ...row as object, checksum: 'a'.repeat(64) };
  beforeUpdate = () => { row = verified; beforeUpdate = () => {}; };
  expect(await check(400)).toBe(450);
  expect(row).toBe(verified);
});

it('checks the clock immediately before update and waits for commit before extending', async () => {
  beforeUpdate = () => { vi.mocked(Date.now).mockReturnValue(299); };
  expect(await check(300)).toBe(100);
  expect(row).toBeUndefined();
  beforeUpdate = () => {};
  let release!: () => void;
  const staged = new Promise<void>(ready => {
    beforeCommit = () => new Promise<void>(resolve => { release = resolve; ready(); });
  });
  const completed = vi.fn();
  const write = check(299).then(completed);
  await staged;
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(completed).not.toHaveBeenCalled();
  release();
  await write;
  expect(completed).toHaveBeenCalledWith(299);
});
