import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClipAudioError } from '../engine/ClipAudioError';
import { OfflineFileError, openOffline, type OfflineRef } from './offlineFiles';
import { sealPackage, type SealedPackage } from './packageIntegrity';
import { packageState } from './packageStore';
import { permissionTime } from './offlineRenewal';

vi.mock('./offlineRenewal', () => ({ permissionTime: vi.fn() }));
const permission = vi.mocked(permissionTime);
vi.mock('./packageStore', () => ({ packageState: vi.fn() }));
const read = vi.mocked(packageState);
const network = vi.fn();
const week = 7 * 86400000;
const checkedAt = 1700000000000;
const blob = (data = 'abc') => new Blob([data], { type: 'audio/wav' });
let saved: SealedPackage;
let ref: OfflineRef;
let cancel: AbortController;
const open = () => openOffline('ada', ref, cancel.signal);

it('provides the verified recording descriptions without blobs to the local writer', async () => {
  const { recovery } = await open();
  expect(recovery).toEqual({ ...saved, audio: saved.audio.map(({ blob, ...file }) => ({ ...file, type: blob.type })) });
});

async function fixture(role: 'owner' | 'editor') {
  const clip = { id: 'line', trackId: 't', audioId: 'a', label: 'Voice', start: 2, offset: 1, duration: 2,
    sourceDuration: 7, gain: .5, fadeIn: .25, fadeOut: .75 };
  saved = await sealPackage({
    format: 1, accountId: 'ada', projectId: 'sea', role, checkedAt, revision: 3,
    etag: '"3-' + 'a'.repeat(64) + '"',
    document: { schemaVersion: 1, project: { id: 'sea', name: 'Sea',
      tracks: [{ id: 't', name: 'Sound', type: 'voice' }],
      clips: [clip, { ...clip, id: 'echo', offset: 3 }, { ...clip, id: 'gull', audioId: 'b', label: 'Gull' }] } },
    drafts: { voice: [{ id: 'd', revision: 1, text: 'secret', settings: { model: '', voice: '', seconds: null } }],
      music: [], sfx: [] },
    audio: ['a', 'b'].map(audioId => ({ audioId, bytes: 3, duration: 7, blob: blob(),
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' })),
  }, cancel.signal);
  ref = { id: 'sea', title: 'Sea', role, revision: 3, integrity: saved.integrity,
    sources: [{ audioId: 'a', label: 'Voice' }, { audioId: 'b', label: 'Gull' }] };
  read.mockResolvedValue({ current: saved });
}

beforeEach(async () => {
  vi.stubGlobal('fetch', network.mockReset().mockRejectedValue(new Error('no network')));
  vi.spyOn(Date, 'now').mockReturnValue(checkedAt);
  cancel = new AbortController();
  read.mockReset();
  permission.mockReset().mockImplementation(async s => s.checkedAt);
  await fixture('editor');
});
afterEach(() => {
  expect(network).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('opens the verified timeline and author drafts and shares verification across simultaneous clips', async () => {
  const hashes = saved.audio.map(f => vi.spyOn(f.blob, 'arrayBuffer'));
  const result = await open();
  expect(Object.keys(result).sort()).toEqual(['checkedAt', 'drafts', 'etag', 'load', 'project', 'recovery']);
  expect(result.drafts).toEqual(saved.drafts);
  expect(result.etag).toBe(saved.etag);
  expect(result.checkedAt).toBe(checkedAt);
  expect(result.project).toMatchObject(saved.document.project);
  expect(result.project.clips[1]).toMatchObject({ projectId: 'sea', blobId: 'sea:a' });
  expect(read).toHaveBeenCalledWith('ada', 'sea', cancel.signal);
  for (const hash of hashes) expect(hash).toHaveBeenCalledTimes(1);
  read.mockClear();
  const blobs = await Promise.all(result.project.clips.map(c => result.load(c)));
  expect(blobs).toEqual([saved.audio[0].blob, saved.audio[0].blob, saved.audio[1].blob]);
  expect(read).toHaveBeenCalledTimes(2);
  for (const hash of hashes) expect(hash).toHaveBeenCalledTimes(2);
});

it.each([
  { id: 'other' }, { title: 'Different' }, { role: 'owner' }, { revision: 4 }, { integrity: '0'.repeat(64) },
  { checkedAt: checkedAt - 1 },
] as Partial<OfflineRef>[])('rejects a mismatched index binding %#', async patch => {
  await expect(openOffline('ada', { ...ref, ...patch }, cancel.signal)).rejects.toBeInstanceOf(OfflineFileError);
});

it('rejects the wrong account, missing package or blocked storage without disclosing details', async () => {
  await expect(openOffline('bee', ref, cancel.signal)).rejects.toBeInstanceOf(OfflineFileError);
  read.mockResolvedValueOnce({});
  await expect(open()).rejects.toThrow(/Reconnect.*Retry download/);
  read.mockRejectedValueOnce(new Error('secret path'));
  await expect(open()).rejects.toThrow(/^(?!.*secret).*Reconnect.*Retry download/);
});

it.each(['missing file', 'missing blob', 'short file', 'same size damage'])(
  'identifies the affected recording for %s using trusted metadata only', async reason => {
    if (reason === 'missing file') saved.audio.pop();
    else if (reason === 'missing blob') Reflect.deleteProperty(saved.audio[1], 'blob');
    else saved.audio[1].blob = blob(reason === 'short file' ? 'ab' : 'xyz');
    if (reason === 'same size damage') delete ref.sources;
    else saved.document.project.clips[2].label = 'untrusted';
    await expect(open()).rejects.toThrow(/^(?!.*untrusted).*Gull.*Reconnect.*Retry download/);
  });

it('never displays altered clip labels or draft text', async () => {
  saved.document.project.clips[2].label = 'secret';
  saved.audio[1].blob = blob('xyz');
  await expect(open()).rejects.toThrow(/^(?!.*secret).*Reconnect.*Retry download/);
});

it.each(['pending', 'changed', 'missing'])('checks %s again after verification on open and load', async reason => {
  const result = await open();
  const state = reason === 'pending' ? { current: saved, attempt: { token: 'other' } }
    : reason === 'changed' ? { current: { ...saved, integrity: 'c'.repeat(64) } } : {};
  for (const act of [open, () => result.load(result.project.clips[0])]) {
    read.mockResolvedValueOnce({ current: saved }).mockResolvedValueOnce(state);
    await expect(act()).rejects.toBeInstanceOf(OfflineFileError);
  }
});

it('catches a changed timeline even when the second read still has the original seal', async () => {
  const changed = structuredClone(saved);
  changed.document.project.clips[0].gain = 0;
  read.mockResolvedValueOnce({ current: saved }).mockResolvedValueOnce({ current: changed });
  await expect(open()).rejects.toBeInstanceOf(OfflineFileError);
});

it('does not open or play through an interrupted replacement', async () => {
  const result = await open();
  read.mockResolvedValueOnce({ current: saved, attempt: { token: 'interrupted' } });
  await expect(open()).rejects.toBeInstanceOf(OfflineFileError);
  read.mockResolvedValueOnce({ current: saved, attempt: { token: 'interrupted' } });
  await expect(result.load(result.project.clips[0])).rejects.toBeInstanceOf(OfflineFileError);
});

it.each(['damaged', 'unavailable'])('after a successful play correctly identifies the %s second source', async reason => {
  const { load, project } = await open();
  await Promise.all(project.clips.map(clip => load(clip)));
  if (reason === 'damaged') saved.audio[1].blob = blob('bad');
  else saved.audio.pop();
  const retry = Promise.all(project.clips.map(clip => load(clip)));
  await expect(retry).rejects.toBeInstanceOf(ClipAudioError);
  await expect(retry).rejects.toMatchObject({ clip: { id: 'gull', audioId: 'b' }, reason });
});

it('rejects clips outside this project or rebound to a different recording', async () => {
  const { load, project } = await open();
  const [clip] = project.clips;
  for (const change of [{ id: 'new' }, { projectId: 'lake' }, { blobId: 'sea:b' }, { audioId: 'b' }, { sourceDuration: 12 }]) {
    await expect(load({ ...clip, ...change })).rejects.toThrow();
  }
});

it('binds the original reference even if the caller changes its copy after opening', async () => {
  const { project, load } = await open();
  ref.id = 'lake';
  ref.integrity = 'stale';
  await expect(load(project.clips[0])).resolves.toBeInstanceOf(Blob);
});

it('enforces seven days including the exact boundary and future checks for Editors', async () => {
  vi.mocked(Date.now).mockReturnValue(checkedAt + week - 1);
  const { project, load } = await open();
  for (const now of [checkedAt + week, checkedAt - 1]) {
    vi.mocked(Date.now).mockReturnValue(now);
    await expect(open()).rejects.toThrow(/Reconnect/);
    await expect(load(project.clips[0])).rejects.toThrow(/Reconnect/);
  }
});

it('lets Owners use older downloads but refuses future timestamps', async () => {
  await fixture('owner');
  vi.mocked(Date.now).mockReturnValue(checkedAt + week * 8);
  const { project, load } = await open();
  await expect(load(project.clips[0])).resolves.toBeInstanceOf(Blob);
  vi.mocked(Date.now).mockReturnValue(checkedAt - 1);
  await expect(open()).rejects.toThrow(/Reconnect/);
});

it('rechecks expiry after the final read', async () => {
  const result = await open();
  read.mockResolvedValueOnce({ current: saved }).mockImplementationOnce(async () => {
    vi.mocked(Date.now).mockReturnValue(checkedAt + week);
    return { current: saved };
  });
  await expect(result.load(result.project.clips[0])).rejects.toThrow(/Reconnect/);
});

it('honors cancellation on open, after reading and across playback attempts', async () => {
  const { project, load } = await open();
  const stop = new AbortController();
  const first = load(project.clips[0], stop.signal);
  stop.abort();
  await expect(first).rejects.toBe(stop.signal.reason);
  await expect(load(project.clips[0])).resolves.toBeInstanceOf(Blob);
  read.mockResolvedValueOnce({ current: saved }).mockImplementationOnce(async () => {
    cancel.abort();
    return { current: saved };
  });
  await expect(open()).rejects.toMatchObject({ name: 'AbortError' });
  await expect(load(project.clips[0])).rejects.toBe(cancel.signal.reason);
  await expect(open()).rejects.toBe(cancel.signal.reason);
});

it('uses a renewed Editor check on open and playback until the exact seven-day deadline', async () => {
  const renewed = checkedAt + week + 1;
  ref.checkedAt = renewed;
  permission.mockResolvedValue(renewed);
  vi.mocked(Date.now).mockReturnValue(renewed + week - 1);
  const { project, load, checkedAt: effective } = await open();
  expect(effective).toBe(renewed);
  expect(permission).toHaveBeenCalledWith(saved, undefined, cancel.signal);
  await expect(load(project.clips[0])).resolves.toBeInstanceOf(Blob);
  expect(saved.checkedAt).toBe(checkedAt);
  for (const now of [renewed + week, renewed - 1]) {
    vi.mocked(Date.now).mockReturnValue(now);
    await expect(load(project.clips[0])).rejects.toThrow(/Reconnect/);
    await expect(open()).rejects.toThrow(/Reconnect/);
  }
});

it('rechecks renewal after hashing on open and playback and never trusts the index alone', async () => {
  const renewed = checkedAt + week + 1;
  ref.checkedAt = renewed;
  vi.mocked(Date.now).mockReturnValue(renewed);
  await expect(open()).rejects.toThrow(/Reconnect/);
  permission.mockResolvedValue(renewed);
  const { project, load } = await open();
  for (const act of [open, () => load(project.clips[0])]) {
    permission.mockResolvedValueOnce(renewed).mockResolvedValueOnce(checkedAt);
    await expect(act()).rejects.toThrow(/Reconnect/);
    permission.mockResolvedValueOnce(renewed - 1);
    await expect(act()).rejects.toThrow(/Reconnect/);
  }
});

it('skips the renewal store for the original grant and refuses a changed Owner timestamp', async () => {
  ref.checkedAt = checkedAt;
  await open();
  await fixture('owner');
  ref.checkedAt = checkedAt + 1;
  vi.mocked(Date.now).mockReturnValue(checkedAt + 1);
  await expect(open()).rejects.toBeInstanceOf(OfflineFileError);
  expect(permission).not.toHaveBeenCalled();
});

it('rejects an altered renewal when the verified download is still within its original window', async () => {
  ref.checkedAt = checkedAt + 4;
  vi.mocked(Date.now).mockReturnValue(checkedAt + 5);
  permission.mockResolvedValue(checkedAt + 3);
  await expect(open()).rejects.toThrow(/permission check/);
});
