import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountSignal, resetAccountScope } from './accountScope';
import { accountRequest, requestSession } from './accounts';
import { prepareEditor } from './editorShell';
import type { LibraryProject } from './library';
import { downloadProject } from './downloads';

vi.mock('./editorShell', () => ({ prepareEditor: vi.fn() }));
const disk = vi.hoisted(() => ({
  open: vi.fn(), get: vi.fn(), put: vi.fn(), abort: vi.fn(), commit: vi.fn(),
}));
vi.mock('idb-keyval', () => ({
  createStore: disk.open,
  promisifyRequest: disk.commit,
}));

const send = vi.fn<typeof fetch>();
const user = { id: 'ada', name: 'Ada', kind: 'full', admin: false };
const row = { id: 'sea', role: 'owner', title: 'Harbor', updatedAt: 50, revision: 3 } as const;
const tag = '"3-' + 'a'.repeat(64) + '"';
const clip = { id: 'c', trackId: 't', label: 'Sea', audioId: 'a', start: 4, offset: 1, duration: 2,
  sourceDuration: 7, gain: .7, fadeIn: .1, fadeOut: .2 };
const document = { schemaVersion: 1, project: { id: row.id, name: row.title,
  tracks: [{ id: 't', name: 'Sea', type: 'sfx' }],
  clips: [clip, { ...clip, id: 'd', start: 10, offset: 3 }, { ...clip, id: 'e', audioId: 'b' }] } };
const draft = { id: 'line', revision: 2, text: 'My draft', settings: { model: 'voice', voice: '', seconds: null } };
const drafts = { voice: [draft], music: [], sfx: [] };
const bytes = new Uint8Array([97, 98, 99]);
const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const audio = ['a', 'b'].map(audioId => ({ audioId, duration: 7, bytes: 3, sha256 }));
const manifest = { accountId: user.id, checkedAt: 150, revision: 3, etag: tag, role: 'owner', document, drafts, audio };
function reply(overrides = {}, role = 'owner') {
  return Response.json({ ...manifest, role, ...overrides },
    { headers: { ETag: tag, 'X-Story-Role': role, 'Cache-Control': 'no-store' } });
}
function recording(data = bytes, extra = {}, status = 200) {
  return new Response(data, { status, headers: {
    'Content-Type': 'audio/wav', 'X-Story-Audio-SHA256': sha256, 'Cache-Control': 'no-store', ...extra,
  } });
}
function queue(...responses: Response[]) {
  for (const response of responses) send.mockResolvedValueOnce(response);
}
function download(item: LibraryProject = row, signal = new AbortController().signal) {
  return downloadProject(item, signal);
}

let destination: string[];
let old: unknown;
let onRead: () => void;
beforeEach(async () => {
  for (const fn of [disk.get, disk.put, disk.commit, disk.abort, vi.mocked(prepareEditor)]) fn.mockClear();
  vi.stubGlobal('fetch', send.mockReset().mockRejectedValue(new Error('unexpected request')));
  queue(Response.json(user));
  await requestSession('GET');
  send.mockClear();
  vi.mocked(prepareEditor).mockResolvedValue('ready');
  old = undefined;
  onRead = () => {};
  disk.get.mockImplementation(() => {
    const request = { result: old, onsuccess: () => {} };
    queueMicrotask(() => { onRead(); request.onsuccess(); });
    return request;
  });
  disk.commit.mockImplementation(() => new Promise<void>((resolve, reject) => {
    disk.put.mockImplementation(() => queueMicrotask(resolve));
    disk.abort.mockImplementation(() => reject(new Error('Aborted')));
  }));
  disk.open.mockImplementation((db: string, name: string) => {
    destination = [db, name];
    return (mode: string, use: (store: unknown) => unknown) => {
      expect(mode).toBe('readwrite');
      return use({ get: disk.get, put: disk.put, transaction: { abort: disk.abort } });
    };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('extends only the download deadline, including when an ordinary recording is named download', async () => {
  const deadline = vi.spyOn(AbortSignal, 'timeout');
  queue(reply(), recording(), recording(), reply(), recording());
  await download();
  await accountRequest('audio/download', 'GET', undefined, undefined, user.id, { projectId: row.id });
  expect(deadline.mock.calls.map(([ms]) => ms)).toEqual([600000, 600000, 600000, 600000, 15000]);
});

it.each(['owner', 'editor', 'guest'])('saves two full recordings once and the latest private drafts for %s', async kind => {
  const role = kind === 'owner' ? 'owner' : 'editor';
  if (kind === 'guest') {
    queue(Response.json({ ...user, kind }));
    await requestSession('GET');
    send.mockClear();
  }
  const fresh = { ...drafts, voice: [{ ...draft, revision: 3, text: 'Latest' }] };
  queue(reply({}, role), recording(), recording(), reply({ checkedAt: 175, drafts: fresh }, role));
  await expect(download({ ...row, role, canDownload: role === 'editor' })).resolves
    .toEqual({ revision: 3, recordings: 2 });
  expect(prepareEditor).toHaveBeenCalled();
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/projects/sea/download', '/api/v1/audio/a', '/api/v1/audio/b', '/api/v1/projects/sea/download',
  ]);
  for (const [url, init] of send.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Story-Account')).toBe('ada');
    expect(headers.get('X-Story-Project')).toBe('sea');
    expect(headers.get('X-Story-Download')).toBe(String(url).includes('audio/') ? tag : null);
    expect(headers.has('X-API-Key')).toBe(false);
    expect(init).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store', method: 'GET' });
  }
  expect(destination).toEqual(['story-offline-projects', 'packages']);
  expect(disk.get).toHaveBeenCalledWith(['ada', 'sea']);
  expect(disk.put).toHaveBeenCalledTimes(1);
  const [stored, key] = disk.put.mock.calls[0];
  expect(key).toEqual(['ada', 'sea']);
  expect(stored).toEqual({ ...manifest, role, drafts: fresh, checkedAt: 175, format: 1, projectId: row.id,
    audio: audio.map(a => ({ ...a, blob: expect.any(Blob) })) });
  for (const source of stored.audio) expect(new Uint8Array(await source.blob.arrayBuffer())).toEqual(bytes);
});

it('stores empty projects without asking for any audio or publishing readiness', async () => {
  const empty = { document: { ...document, project: { ...document.project, clips: [] } }, audio: [] };
  queue(reply(empty), reply(empty));
  await expect(download()).resolves.toEqual({ revision: 3, recordings: 0 });
  expect(send).toHaveBeenCalledTimes(2);
  expect(disk.put.mock.calls[0][0]).not.toHaveProperty('verified');
});

it.each([
  { role: 'listener', canDownload: true }, { role: 'viewer', canDownload: true },
  { role: 'editor', canCopy: true }, { role: 'editor', canDownload: false }, { id: '../escape' },
] as const)('blocks an ineligible library row %# before requesting data', async change => {
  await expect(download({ ...row, ...change })).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  expect(disk.put).not.toHaveBeenCalled();
});

it('needs a signed-in account even for an old Owner row', async () => {
  queue(new Response(null, { status: 401 }));
  await requestSession('GET');
  await expect(download()).rejects.toThrow(/permission/);
  expect(send).toHaveBeenCalledTimes(1);
  expect(prepareEditor).not.toHaveBeenCalled();
});

it('does not let a changed manifest role reuse a library grant', async () => {
  queue(reply({}, 'editor'));
  await expect(download()).rejects.toThrow(/permission/);
  expect(send).toHaveBeenCalledTimes(1);
});

it('requires a prepared editor before fetching private files', async () => {
  vi.mocked(prepareEditor).mockResolvedValueOnce('failed');
  await expect(download()).rejects.toThrow(/editor/i);
  expect(send).not.toHaveBeenCalled();
});

it.each([
  { accountId: 'other' }, { role: 'editor' }, { etag: '"3-' + 'b'.repeat(64) + '"' },
  { revision: 4 }, { checkedAt: 0 }, { checkedAt: Number.MAX_SAFE_INTEGER }, { voiceSamples: ['secret'] }, { takes: [] },
  { document: { ...document, project: { ...document.project, id: 'other' } } },
  { audio: [] }, { audio: [audio[0], audio[0]] }, { audio: [...audio, { ...audio[0], audioId: 'take' }] },
  { audio: [{ ...audio[0], duration: 2 }, audio[1]] }, { audio: [{ ...audio[0], bytes: 0 }, audio[1]] },
  { audio: [{ ...audio[0], sha256: 'short' }, audio[1]] }, { audio: [{ ...audio[0], sample: true }, audio[1]] },
  { drafts: { voice: [], music: [] } }, { drafts: { ...drafts, other: [] } },
  { drafts: { ...drafts, voice: [draft, draft] } }, { drafts: { ...drafts, voice: [{ ...draft, author: 'other' }] } },
  { drafts: { ...drafts, voice: [{ ...draft, settings: { ...draft.settings, sample: 'voice' } }] } },
  { drafts: { ...drafts, voice: [{ ...draft, revision: -1 }] } },
])('rejects a mismatched or excessive manifest %# before any media request', async change => {
  queue(reply(change));
  await expect(download()).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  expect(disk.put).not.toHaveBeenCalled();
});

it.each([
  () => recording(bytes, {}, 206), () => recording(bytes, { 'Content-Range': 'bytes 0-2/4' }),
  () => recording(bytes, { 'Content-Type': 'text/html' }), () => recording(bytes, { 'Cache-Control': 'public' }),
  () => recording(bytes, { 'X-Story-Audio-SHA256': 'f'.repeat(64) }),
  () => recording(bytes.slice(1)), () => recording(new Uint8Array([99, 98, 97])),
  () => new Response(null, { status: 403 }), () => new Response(null, { status: 412 }),
])('rejects nonmatching recording %# without writing the first source', async bad => {
  queue(reply(), recording(), bad(), reply());
  await expect(download()).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(3);
  expect(disk.put).not.toHaveBeenCalled();
});

it.each([
  () => new Response(null, { status: 403 }), () => reply({ accountId: 'other' }), () => reply({}, 'editor'),
  () => reply({ checkedAt: 100 }), () => reply({ audio: [audio[0], { ...audio[1], sha256: 'f'.repeat(64) }] }),
  () => reply({ document: { ...document, project: { ...document.project, name: 'New' } } }),
])('rechecks membership and the saved version before writing %#', async last => {
  queue(reply(), recording(), recording(), last());
  await expect(download()).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(4);
  expect(disk.put).not.toHaveBeenCalled();
});

it('detects a replaced timeline with the same revision number', async () => {
  const etag = '"3-' + 'b'.repeat(64) + '"';
  const replaced = reply({ etag });
  replaced.headers.set('ETag', etag);
  queue(reply(), recording(), recording(), replaced);
  await expect(download()).rejects.toThrow(/changed/);
  expect(disk.put).not.toHaveBeenCalled();
});

it.each([
  ['editor', 0], ['manifest', 1], ['media', 2], ['recheck', 4], ['transaction', 4],
] as const)('stops when the initial account visit ends during %s', async (stage, count) => {
  const before = accountSignal();
  const first = reply(), blob = recording(), last = reply();
  if (stage === 'editor') vi.mocked(prepareEditor).mockImplementationOnce(async () => { resetAccountScope(); return 'ready'; });
  if (stage === 'manifest' || stage === 'recheck') {
    const response = stage === 'manifest' ? first : last;
    vi.spyOn(response, 'json').mockImplementation(async () => { resetAccountScope(); return manifest; });
  }
  if (stage === 'media') vi.spyOn(blob, 'blob').mockImplementation(async () => {
    resetAccountScope();
    return new Blob([bytes], { type: 'audio/wav' });
  });
  if (stage === 'transaction') onRead = () => resetAccountScope();
  queue(first, blob, recording(), last);
  await expect(download()).rejects.toThrow();
  expect(before.aborted).toBe(true);
  expect(send).toHaveBeenCalledTimes(count);
  expect(disk.put).not.toHaveBeenCalled();
});

it.each([{ revision: 4, checkedAt: 100 }, { revision: 3, checkedAt: 250 }])(
  'keeps a newer package committed by another window %#', async newer => {
    old = { ...manifest, ...newer, projectId: row.id, format: 1 };
    queue(reply(), recording(), recording(), reply());
    await expect(download()).rejects.toThrow();
    expect(disk.put).not.toHaveBeenCalled();
  });

it('aborts the pending write when the library closes', async () => {
  const controller = new AbortController();
  disk.commit.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
    disk.abort.mockImplementation(() => reject(new Error('aborted transaction')));
    disk.put.mockImplementation(() => {
      controller.abort();
      resolve();
    });
  }));
  queue(reply(), recording(), recording(), reply());
  await expect(download(row, controller.signal)).rejects.toThrow(/stopped/);
  expect(disk.abort).toHaveBeenCalledTimes(1);
});

it('rejects storage failure even after a successful fetch', async () => {
  disk.commit.mockImplementationOnce(() => {
    return new Promise<void>((_, reject) => {
      disk.put.mockImplementation(() => reject(new Error('private path')));
    });
  });
  queue(reply(), recording(), recording(), reply());
  await expect(download()).rejects.toThrow(/storage/i);
  expect(disk.put).toHaveBeenCalledTimes(1);
});
