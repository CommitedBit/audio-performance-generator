import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountSignal, lockDownloads, resetAccountScope } from './accountScope';
import { accountRequest, requestSession } from './accounts';
import { packageState } from './packageStore';
import { prepareEditor } from './editorShell';
import { rememberDownloads } from './offlineLibrary';
import { openOffline } from './offlineFiles';
import { recoveryPackage, sealPackage, type SealedPackage } from './packageIntegrity';
import { listProjects, type LibraryProject } from './library';
import { downloadProject, inspectDownloads, refreshSyncedDownload, repairDownload, type Package } from './downloads';

vi.mock('./editorShell', () => ({ prepareEditor: vi.fn() }));
const pendingWork = vi.hoisted(() => vi.fn(async () => false));
vi.mock('./offlineWork', () => ({ hasWork: pendingWork }));
const permission = vi.hoisted(() => vi.fn());
vi.mock('./offlineRenewal', () => ({ permissionTime: permission }));
vi.mock('./offlineLibrary', () => ({
  rememberDownloads: vi.fn(async () => {}), retireWithdrawn: vi.fn(), editorWindow: 7 * 86400000,
}));
const disk = vi.hoisted(() => ({
  open: vi.fn(), get: vi.fn(), put: vi.fn(), putAttempt: vi.fn(), abort: vi.fn(), commit: vi.fn(),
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
  tracks: [{ id: 't', name: 'Sea', type: 'sfx' as const }],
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

it('leaves a download with local edits untouched before claiming another attempt', async () => {
  pendingWork.mockResolvedValueOnce(true);
  await expect(download()).rejects.toThrow(/sync.*local changes/i);
  expect(pendingWork).toHaveBeenCalledWith(user.id, row.id, expect.any(AbortSignal));
  expect(disk.put).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('excludes replacement while an offline editing window holds this account and story', async () => {
  const request = vi.fn((_key, _options, run) => run(null));
  vi.stubGlobal('navigator', { locks: { request } });
  await expect(download()).rejects.toThrow(/another window/);
  expect(request).toHaveBeenCalledWith('story-download/ada/sea', { mode: 'shared', ifAvailable: true }, expect.any(Function));
  expect(disk.put).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

let destination: string[];
let old: unknown;
let pending: unknown;
let onRead: () => void;
let onWrite: () => void;
let inspect: (value: unknown) => unknown;

it('requires cross-window exclusion before modifying a download', async () => {
  vi.stubGlobal('navigator', {});
  await expect(download()).rejects.toThrow(/Web Locks/);
  expect(disk.put).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

beforeEach(async () => {
  pendingWork.mockReset().mockResolvedValue(false);
  permission.mockReset().mockImplementation(async (base, checkedAt) => checkedAt ?? base.checkedAt);
  vi.stubGlobal('navigator', { locks: {
    request: (_key: string, _options: unknown, acquire: (lock: object) => Promise<void>) => acquire({}),
  } });
  for (const fn of [disk.get, disk.put, disk.commit, disk.abort, vi.mocked(prepareEditor)]) fn.mockClear();
  vi.stubGlobal('fetch', send.mockReset().mockRejectedValue(new Error('unexpected request')));
  queue(Response.json(user));
  await requestSession('GET');
  send.mockClear();
  vi.mocked(prepareEditor).mockResolvedValue('ready');
  vi.mocked(rememberDownloads).mockClear();
  old = pending = undefined;
  onRead = onWrite = () => {};
  inspect = value => value;
  disk.open.mockImplementation((db: string, name: string) => {
    destination = [db, name];
    return (mode: string, use: (store: unknown) => unknown) => {
      const transaction = { abort: disk.abort };
      const next = { old, pending };
      let stopped = false;
      disk.commit.mockImplementation(() => new Promise<void>((resolve, reject) => {
        disk.abort.mockImplementation(() => { stopped = true; reject(new Error('Aborted')); });
        // IndexedDB finishes reads in request order before committing any writes.
        queueMicrotask(() => queueMicrotask(() => {
          if (stopped) return;
          if (mode === 'readwrite') {
            old = next.old;
            pending = next.pending;
          }
          resolve();
        }));
      }));
      const get = (key: string[]) => {
        disk.get(key);
        const request = { result: undefined as unknown, onsuccess: () => {} };
        queueMicrotask(() => {
          if (stopped) return;
          if (key.length === 2) onRead();
          request.result = structuredClone(key.length === 2 ? old : inspect(pending));
          request.onsuccess();
        });
        return request;
      };
      const put = (value: unknown, key: string[]) => {
        if (key.length === 2) {
          disk.put(value, key);
          onWrite();
          next.old = structuredClone(value);
        } else {
          disk.putAttempt(value);
          next.pending = structuredClone(value);
        }
      };
      return use({ get, put, transaction, delete: () => { next.pending = undefined; } });
    };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function synced() {
  queue(reply(), recording(), recording(), reply());
  await download();
  const original = old as Package;
  const etag = '"5-' + 'b'.repeat(64) + '"';
  const changes = { ...document, project: { ...document.project, clips:
    document.project.clips.map(c => c.id === 'c' ? { ...c, start: 12, duration: 1.5 } : c) } };
  const latest = { ...drafts, voice: [{ ...draft, revision: 3, text: 'New words' }] };
  const response = reply({ revision: 5, etag, checkedAt: 500, document: changes, drafts: latest });
  response.headers.set('ETag', etag);
  pending = { token: 'sync/gen' };
  send.mockClear();
  disk.put.mockClear();
  return { original, response, latest, changes };
}

it.each(['stage', 'publish'])('detaches disk files before replacing their backing row at %s', async step => {
  const { original, response } = await synced();
  disk.putAttempt.mockClear();
  queue(response);
  await refreshSyncedDownload(row, original, 4, 'sync/gen', accountSignal());
  const staged = disk.putAttempt.mock.calls[0][0].candidate as Package;
  const published = disk.put.mock.calls[0][0] as Package;
  for (const [i, file] of staged.audio.entries()) {
    if (step === 'stage') expect(file.blob).not.toBe(original.audio[i].blob);
    // Publishing the in-memory file avoids a dependency on the temporary
    // row whose IndexedDB files are deleted in the same transaction.
    if (step === 'publish') expect(published.audio[i].blob).toBe(file.blob);
    expect(await file.blob.text()).toBe('abc');
  }
});

it('rebuilds the download from the confirmed timeline, private variants and existing recordings', async () => {
  const { original, response, changes, latest } = await synced();
  queue(response);
  await refreshSyncedDownload(row, original, 4, 'sync/gen', accountSignal());
  expect(send.mock.calls.map(([url]) => url)).toEqual(['/api/v1/projects/sea/download']);
  expect(old).toMatchObject({ revision: 5, checkedAt: 500, document: changes, drafts: latest });
  expect(pending).toBeUndefined();
  expect(await status([{ ...row, revision: 5 }])).toEqual(new Map([['sea', 'verified']]));
});

it.each(['revision', 'audio', 'bytes', 'digest', 'token', 'permission', 'role', 'changed'])(
  'does not publish a suspect refreshed package after a %s mismatch', async fault => {
    const { original, response } = await synced();
    const before = structuredClone(original);
    if (fault === 'audio') original.audio.pop();
    if (fault === 'bytes') original.audio[0].bytes++;
    if (fault === 'digest') original.audio[0].sha256 = '0'.repeat(64);
    if (fault === 'token') pending = { token: 'other' };
    if (fault === 'changed') original.projectId = 'other';
    const item: LibraryProject = fault === 'permission' ? { ...row, role: 'editor', canDownload: false } : row;
    if (fault === 'role' || fault === 'permission') original.role = 'editor';
    if (fault === 'permission') {
      const body = await response.json();
      queue(Response.json({ ...body, role: 'editor' }, { headers: {
        'Cache-Control': 'no-store', ETag: body.etag, 'X-Story-Role': 'editor' } }));
    } else queue(response);
    await expect(refreshSyncedDownload(item, original, fault === 'revision' ? 6 : 4,
      'sync/gen', accountSignal())).rejects.toThrow();
    expect(disk.put).not.toHaveBeenCalled();
    expect(pending).toBeDefined();
    expect((old as Package).document).toEqual(before.document);
    if (['permission', 'role', 'changed'].includes(fault)) expect(send).not.toHaveBeenCalled();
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
  expect(stored).toEqual({ ...manifest, integrity: expect.stringMatching(/^[a-f0-9]{64}$/), role, drafts: fresh, checkedAt: 175, format: 1, projectId: row.id,
    audio: audio.map(a => ({ ...a, blob: expect.any(Blob) })) });
  expect(pending).toBeUndefined();
  for (const source of stored.audio) expect(new Uint8Array(await source.blob.arrayBuffer())).toEqual(bytes);
});

it('checks empty projects without asking for audio or storing a readiness flag', async () => {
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
  if (stage === 'transaction') onRead = () => { if (send.mock.calls.length === 4) resetAccountScope(); };
  queue(first, blob, recording(), last);
  await expect(download()).rejects.toThrow();
  expect(before.aborted).toBe(true);
  expect(send).toHaveBeenCalledTimes(count);
  expect(disk.put).not.toHaveBeenCalled();
});

it.each([{ revision: 4, checkedAt: 100 }, { revision: 3, checkedAt: 250 }])(
  'keeps a newer package committed by another window %#', async newer => {
    old = await sealPackage({ ...manifest, ...newer, projectId: row.id, role: 'owner', format: 1,
      etag: tag.replace('3-', newer.revision + '-'),
      audio: audio.map(a => ({ ...a, blob: new Blob([bytes], { type: 'audio/wav' }) })),
    }, new AbortController().signal);
    queue(reply(), recording(), recording(), reply());
    await expect(download()).rejects.toThrow();
    expect(disk.put).not.toHaveBeenCalled();
  });

it('aborts the pending write when the library closes', async () => {
  const controller = new AbortController();
  onWrite = () => controller.abort();
  queue(reply(), recording(), recording(), reply());
  await expect(download(row, controller.signal)).rejects.toThrow(/stopped/);
  expect(disk.abort).toHaveBeenCalledTimes(1);
});

it('rejects storage failure even after a successful fetch', async () => {
  onWrite = () => { throw new Error('private path'); };
  queue(reply(), recording(), recording(), reply());
  await expect(download()).rejects.toThrow(/storage/i);
  expect(disk.put).toHaveBeenCalledTimes(1);
});

function status(items: LibraryProject[] = [row]) {
  return inspectDownloads(items, new AbortController().signal);
}

async function complete() {
  queue(reply(), recording(), recording(), reply());
  await download();
  return structuredClone(old) as typeof manifest & { integrity?: string };
}

it.each(['transient', 'missing', 'denied', 'attempt', 'changed', 'damage', 'cancel'])(
  'rechecks a just-published recording only after a transient missing blob (%s)', async fault => {
    const copy = await complete();
    const stop = new AbortController();
    disk.get.mockClear();
    const unavailable = new DOMException('unreadable', fault === 'denied' ? 'NotReadableError' : 'NotFoundError');
    const read = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementationOnce(async () => {
      if (fault === 'attempt') pending = { token: 'other' };
      if (fault === 'changed') {
        const replacement = structuredClone(old) as Package & { integrity?: string };
        delete replacement.integrity;
        old = await sealPackage({ ...replacement, checkedAt: 151 }, stop.signal);
      }
      if (fault === 'damage') {
        Object.assign(copy.audio[1], { blob: new Blob(['xyz'], { type: 'audio/wav' }) });
        old = copy;
      }
      if (fault === 'cancel') queueMicrotask(() => stop.abort());
      throw unavailable;
    });
    if (fault === 'missing') read.mockRejectedValue(unavailable);
    const result = inspectDownloads([row], stop.signal);
    if (fault === 'cancel') {
      await expect(result).rejects.toThrow();
      expect(rememberDownloads).not.toHaveBeenCalled();
      return;
    }
    expect((await result).get(row.id)).toBe(fault === 'transient' ? 'verified' : 'incomplete');
    expect(read).toHaveBeenCalledTimes(['transient', 'damage'].includes(fault) ? 3 : fault === 'missing' ? 2 : 1);
    expect(disk.get).toHaveBeenCalledTimes(fault === 'transient' ? 6 : fault === 'denied' ? 2 : 4);
    expect(send).toHaveBeenCalledTimes(4);
  });

it('publishes only a freshly inspected download for this account and role', async () => {
  expect(await status()).toEqual(new Map());
  await complete();
  expect(await status()).toEqual(new Map([[row.id, 'verified']]));
  expect(await status([{ ...row, role: 'editor' }, { ...row, role: 'viewer' }])).toEqual(new Map());
  expect((await status([{ ...row, title: 'Updated' }])).get(row.id)).toBe('incomplete');
  expect((await status([{ ...row, revision: 4 }])).get(row.id)).toBe('incomplete');
  queue(confirmed());
  const listed = await listProjects(accountSignal());
  expect((await status(listed)).get(row.id)).toBe('incomplete');
  expect(send).toHaveBeenCalledTimes(5);
});

it.each(['legacy', 'missing', 'foreign', 'same size damage', 'bad timeline', 'wrong draft', 'cleared'])(
  'does not rely on earlier verification after %s', async reason => {
    const copy = await complete();
    if (reason === 'legacy') delete copy.integrity;
    if (reason === 'missing') copy.audio.pop();
    if (reason === 'foreign') copy.accountId = 'different';
    if (reason === 'same size damage') Object.assign(copy.audio[0], { blob: new Blob(['xyz'], { type: 'audio/wav' }) });
    if (reason === 'bad timeline') copy.document.project.clips[0].offset = 0;
    if (reason === 'wrong draft') copy.drafts.voice[0].text = 'stale';
    old = reason === 'cleared' ? undefined : { ...copy };
    expect((await status()).get(row.id)).toBe(reason === 'cleared' ? undefined : 'incomplete');
  });

it.each([{ checkedAt: 900 }, { revision: 5 }])('can repair a broken seal with newer-looking metadata %#', async change => {
  old = { ...await complete(), ...change };
  expect((await status()).get(row.id)).toBe('incomplete');
  await complete();
  expect((await status()).get(row.id)).toBe('verified');
});

it('ends a failed storage check for the whole list and retries on refresh', async () => {
  await complete();
  disk.get.mockClear().mockImplementationOnce(() => { throw new DOMException('blocked', 'AbortError'); });
  expect(await status([row, { ...row, id: 'second' }])).toEqual(
    new Map([[row.id, 'unavailable'], ['second', 'unavailable']]));
  expect(disk.get).toHaveBeenCalledTimes(1);
  expect((await status()).get(row.id)).toBe('verified');
});

it('does not list a package replaced during inspection', async () => {
  await complete();
  let seen = false;
  onRead = () => {
    if (seen) pending = { token: 'new' };
    seen = true;
  };
  expect((await status()).get(row.id)).toBe('incomplete');
});

it('publishes the verified inventory only after readback, and retires withdrawn grants', async () => {
  const copy = await complete();
  expect(rememberDownloads).not.toHaveBeenCalled();
  await status();
  expect(rememberDownloads).toHaveBeenCalledWith(user.id, [{
    id: row.id, title: row.title, revision: row.revision, role: row.role,
    integrity: copy.integrity, checkedAt: copy.checkedAt,
    sources: [{ audioId: 'a', label: 'Sea' }, { audioId: 'b', label: 'Sea' }],
  }], expect.any(AbortSignal));
  await status([{ ...row, role: 'editor', canDownload: false }]);
  expect(rememberDownloads).toHaveBeenLastCalledWith(user.id, [], expect.any(AbortSignal));
});

it('withholds readiness if the browser cannot publish its offline library', async () => {
  await complete();
  vi.mocked(rememberDownloads).mockRejectedValueOnce(new Error('storage'));
  expect((await status()).get(row.id)).toBe('unavailable');
});

it('cannot republish an inspection after learning the project grant was withdrawn', async () => {
  await complete();
  onRead = () => lockDownloads();
  await expect(status()).rejects.toThrow();
  expect(rememberDownloads).not.toHaveBeenCalled();
});

const shared = { ...row, role: 'editor', canDownload: true } as const;
const week = 7 * 86400000;
const instant = week + 150;
function confirmed(checked = String(instant), account = user.id, cache = 'no-store', project = shared) {
  return Response.json({ projects: [project] }, { headers: {
    'X-Story-Account': account, 'X-Story-Checked-At': checked, 'Cache-Control': cache,
  } });
}
it('repairs the sealed base without releasing the sync marker', async () => {
  await complete();
  const restored = old as SealedPackage;
  const marker = { token: 'sync/gen', minimumRevision: 4 };
  pending = marker;
  old = undefined;
  await packageState(user.id, row.id, accountSignal(), () => ({ repair: restored }));
  expect(old).toEqual(restored);
  expect(pending).toEqual(marker);
});

it('can release a matching sync marker without writing a package', async () => {
  pending = { token: 'sync/gen' };
  disk.putAttempt.mockClear();
  await packageState(user.id, row.id, accountSignal(), () => ({ release: true }));
  expect(pending).toBeUndefined();
  expect(disk.putAttempt).not.toHaveBeenCalled();
  expect(disk.put).not.toHaveBeenCalled();
  expect(old).toBeUndefined();
});

async function stale() {
  const { original, response } = await synced();
  queue(Response.json({ projects: [{ ...row, revision: 5 }] }, { headers: {
    'X-Story-Account': user.id, 'Cache-Control': 'no-store', 'X-Story-Checked-At': '500',
  } }));
  const [item] = await listProjects(accountSignal());
  send.mockClear();
  return { item, snapshot: structuredClone(original) as SealedPackage, response };
}

it.each(['gone', 'truncated', 'corrupt', 'unreadable', 'row', 'all'])(
  'repairs just the missing bytes of a stale snapshot without adopting a new base (%s)', async fault => {
    const { item, snapshot, response } = await stale();
    const original = structuredClone(snapshot);
    const file = snapshot.audio[0];
    if (fault === 'gone') Reflect.deleteProperty(file, 'blob');
    if (fault === 'truncated') file.blob = new Blob(['ab'], { type: 'audio/wav' });
    if (fault === 'corrupt') file.blob = new Blob(['bad'], { type: 'audio/wav' });
    if (fault === 'unreadable') vi.spyOn(file.blob, 'arrayBuffer').mockRejectedValue(new Error());
    if (fault === 'row') snapshot.audio.shift();
    const all = fault === 'all';
    const last = response.clone();
    queue(response, recording(), ...(all ? [recording()] : []), last);
    const result = await repairDownload(item, user.id, all ? recoveryPackage(snapshot) : snapshot, accountSignal());
    expect(result).toEqual(original);
    expect(result.integrity).toBe(original.integrity);
    expect(await result.audio[0].blob.text()).toBe('abc');
    if (!all) {
      // Replacing a package can invalidate its original IndexedDB Blob handles.
      expect(result.audio[1].blob).not.toBe(snapshot.audio.at(-1)?.blob);
      expect(await result.audio[1].blob.text()).toBe('abc');
    }
    const manifest = '/api/v1/projects/sea/download';
    expect(send.mock.calls.map(([url]) => url)).toEqual([manifest, '/api/v1/audio/a',
      ...(all ? ['/api/v1/audio/b'] : []), manifest]);
    expect(new Headers(send.mock.calls[1][1]?.headers).get('X-Story-Download')).toBe('"5-' + 'b'.repeat(64) + '"');
    expect(disk.put).not.toHaveBeenCalled();
  });

it.each(['format', 'actor', 'role', 'wrong project', 'future', 'no grant', 'cancel', 'hash', 'changed',
  'clock', 'tag', 'revoked', 'corrupt', 'different', 'duplicate', 'unrelated', 'seal', 'draft'])(
  'preserves the old download on a repair mismatch (%s)', async fault => {
    const { item, snapshot, response } = await stale();
    Reflect.deleteProperty(snapshot.audio[0], 'blob');
    if (fault === 'format') Object.assign(snapshot, { format: 4 });
    if (fault === 'actor') snapshot.accountId = 'other';
    if (fault === 'role') snapshot.role = 'editor';
    if (fault === 'wrong project') snapshot.projectId = 'another';
    if (fault === 'future') snapshot.revision = 6;
    if (fault === 'hash') snapshot.audio[0].sha256 = 'f'.repeat(64);
    if (fault === 'different') snapshot.audio[0].duration++;
    if (fault === 'duplicate') snapshot.audio.push(snapshot.audio[1]);
    if (fault === 'unrelated') snapshot.audio[0].audioId = 'other';
    if (fault === 'seal') snapshot.integrity = 'a'.repeat(64);
    if (fault === 'draft') snapshot.drafts.voice[0].text = 'altered';
    const last = response.clone();
    const data = await last.json();
    if (fault === 'clock') data.checkedAt--;
    if (fault === 'tag') data.etag = data.etag.replaceAll('b', 'c');
    if (fault === 'changed') data.document.project.clips[0].start++;
    const after = Response.json(data, { headers: {
      'Cache-Control': 'no-store', 'X-Story-Role': 'owner', ETag: data.etag,
    } });
    queue(response, fault === 'corrupt' ? recording(new Uint8Array([1,2,3])) : recording(),
      fault === 'revoked' ? new Response(null, { status: 403 }) : after);
    const signal = fault === 'cancel' ? AbortSignal.abort() : accountSignal();
    await expect(repairDownload(fault === 'no grant' ? { ...item } : item, user.id, snapshot, signal)).rejects.toThrow();
    if (['format','actor','role','wrong project','future','no grant','cancel'].includes(fault)) {
      expect(send).not.toHaveBeenCalled();
    }
    if (['hash','different','duplicate','unrelated'].includes(fault)) expect(send.mock.calls.length).toBeLessThan(2);
    expect(disk.put).not.toHaveBeenCalled();
  });

async function storedEditor() {
  queue(reply({}, 'editor'), recording(), recording(), reply({}, 'editor'));
  await download(shared);
  send.mockClear();
  return vi.spyOn(Date, 'now').mockReturnValue(instant);
}

const advanced = { ...shared, revision: 4 };
const moved = { ...document, project: { ...document.project, clips: document.project.clips.map(
  c => c.id === clip.id ? { ...c, start: 5 } : c,
) } };
function updated(revision = 4, extra = {}) {
  const etag = tag.replace('3-', revision + '-');
  const res = reply({ etag, revision, checkedAt: instant, document: revision === 3 ? document : moved,
    drafts: { ...drafts, voice: [{ ...draft, text: 'Fresh words', revision: 3 }] }, ...extra }, 'editor');
  res.headers.set('ETag', etag);
  return res;
}
function checkedRow(project: LibraryProject) {
  return Response.json({ projects: [project] }, { headers: confirmed().headers });
}

it.each([4, -1, 3.5, 'four', null])('withholds a stale grant and manifest after sync through %s', async minimumRevision => {
  await storedEditor();
  const prior = structuredClone(old);
  pending = { token: 'sync/gen', minimumRevision };
  queue(checkedRow(shared), updated(3));
  expect((await status(await listProjects(accountSignal()))).get(row.id)).toBe('incomplete');
  expect(rememberDownloads).toHaveBeenLastCalledWith(user.id, [], expect.any(AbortSignal));
  expect(permission).not.toHaveBeenCalled();
  expect(old).toEqual(prior);
  expect(pending).toEqual({ token: 'sync/gen', minimumRevision });
});

it.each([shared, advanced])('can recover a confirmed revision $revision with a fresh grant', async current => {
  await storedEditor();
  pending = { token: 'sync/gen', minimumRevision: current.revision };
  queue(checkedRow(current), updated(current.revision));
  expect((await status(await listProjects(accountSignal()))).get(row.id)).toEqual({ checkedAt: instant });
  expect(old).toMatchObject({ revision: current.revision, drafts: { voice: [{ text: 'Fresh words' }] } });
  expect(pending).toBeUndefined();
});

it('preserves the confirmed revision across staging and a second interrupted idle refresh', async () => {
  await storedEditor();
  pending = { token: 'sync/gen', minimumRevision: 4 };
  queue(checkedRow(advanced), updated());
  vi.mocked(prepareEditor).mockResolvedValueOnce('failed');
  expect((await status(await listProjects(accountSignal()))).get(row.id)).toBe('incomplete');
  expect(pending).toMatchObject({ minimumRevision: 4, candidate: { revision: 4 } });
  queue(checkedRow(shared), updated(3));
  expect((await status(await listProjects(accountSignal()))).get(row.id)).toBe('incomplete');
  expect(pending).toMatchObject({ minimumRevision: 4 });
});

it.each(['request', 'publish'])('keeps the confirmed revision when an explicit retry fails at %s', async step => {
  await storedEditor();
  pending = { token: 'sync/gen', minimumRevision: 4 };
  if (step === 'request') queue(new Response(null, { status: 503 }));
  else {
    queue(updated(), recording(), recording(), updated());
    onWrite = () => { throw new DOMException('injected', 'QuotaExceededError'); };
  }
  await expect(download(advanced)).rejects.toThrow();
  expect(pending).toMatchObject({ minimumRevision: 4 });
  send.mockClear();
  await expect(download(shared)).rejects.toThrow(/project changed/i);
  expect(send).not.toHaveBeenCalled();
  expect(pending).toMatchObject({ minimumRevision: 4 });
});

it.each(['peer move', 'regained grant', 'interrupted draft sync'])(
  'refreshes an expired Editor download after %s before renewing and reopening', async reason => {
    const clock = await storedEditor();
    const previous = old as SealedPackage;
    const { revision } = reason === 'interrupted draft sync' ? shared : advanced;
    if (reason !== 'peer move') pending = { token: 'sync/gen' };
    if (reason === 'regained grant') {
      queue(checkedRow({ ...advanced, canDownload: false }));
      expect(await status(await listProjects(accountSignal()))).toEqual(new Map());
      expect(pending).toEqual({ token: 'sync/gen' });
      expect(permission).not.toHaveBeenCalled();
    }
    send.mockClear();
    queue(checkedRow({ ...shared, revision }), updated(revision));
    const listing = await listProjects(accountSignal());
    expect((await status(listing)).get(row.id)).toEqual({ checkedAt: instant });
    expect(pending).toBeUndefined();
    expect((old as SealedPackage).integrity).not.toEqual(previous.integrity);
    expect(permission).toHaveBeenCalledWith(old, instant, expect.any(AbortSignal));
    const [entry] = vi.mocked(rememberDownloads).mock.lastCall![1];
    expect(entry).toMatchObject({ revision, integrity: (old as SealedPackage).integrity, checkedAt: instant });
    expect(send.mock.calls.map(([url]) => url)).toEqual(['/api/v1/projects?view=library', '/api/v1/projects/sea/download']);
    clock.mockReturnValue(instant + week - 1);
    const opened = await openOffline(user.id, entry, accountSignal());
    expect(opened.project.clips[0].start).toBe(revision === 3 ? 4 : 5);
    expect(opened.drafts.voice[0].text).toBe('Fresh words');
    clock.mockReturnValue(instant + week);
    await expect(openOffline(user.id, entry, accountSignal())).rejects.toThrow(/permission check/i);
  });

it.each(['busy', 'work', 'retiring work', 'download', 'withdrawn', 'older', 'clock', 'media', 'superseded'])(
  'keeps stale downloads out of the directory and preserves the old base on %s', async reason => {
    await storedEditor();
    if (reason === 'busy') vi.stubGlobal('navigator', { locks: { request: vi.fn((_k, _o, run) => run(null)) } });
    if (reason === 'retiring work' || reason === 'work') pendingWork.mockResolvedValueOnce(true);
    if (reason === 'retiring work') pending = { token: 'sync/gen' };
    if (reason === 'download') pending = { token: 'manual' };
    const before = structuredClone({ old, pending });
    const response = reason === 'withdrawn' ? new Response(null, { status: 403 }) :
      reason === 'older' ? updated(3) :
      reason === 'clock' ? updated(4, { checkedAt: instant + 1 }) :
      reason === 'media' ? updated(4, { audio: audio.map(a => ({ ...a, sha256: 'c'.repeat(64) })) }) :
      updated();
    if (reason === 'superseded') {
      const original = response.json.bind(response);
      vi.spyOn(response, 'json').mockImplementation(() => {
        pending = { token: 'other' };
        return original();
      });
    }
    queue(checkedRow(advanced), response);
    const listing = await listProjects(accountSignal());
    if (reason === 'withdrawn') {
      await expect(status(listing)).rejects.toMatchObject({ name: 'AbortError' });
      expect(rememberDownloads).not.toHaveBeenCalled();
    } else {
      expect((await status(listing)).get(row.id)).toBe('incomplete');
      expect(rememberDownloads).toHaveBeenLastCalledWith(user.id, [], expect.any(AbortSignal));
    }
    expect(permission).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(['busy', 'work', 'retiring work', 'download'].includes(reason) ? 1 : 2);
    expect(old).toEqual(before.old);
    expect(pending).toEqual(reason === 'superseded' ? { token: 'other' } : before.pending);
  });

it.each(['revoked','viewer','removed','regranted','offline','copy','legacy','owner mixed','another visit'])(
  'keeps a superseded Editor list out of the download directory (%s)', async fault => {
    const time = await storedEditor();
    time.mockReturnValue(instant - 1);
    const original = confirmed('150');
    if (fault === 'legacy') original.headers.delete('X-Story-Checked-At');
    queue(original);
    const rows = await listProjects(accountSignal());
    const cached = structuredClone(old);
    const project = fault === 'viewer' ? { ...shared, role: 'viewer', canDownload: false } :
      { ...shared, canDownload: fault === 'regranted' };
    if (fault === 'offline') queue(new Response(null, { status: 503 }));
    else queue(Response.json({ projects: fault === 'removed' ? [] : [project] }, { headers: confirmed('151').headers }));
    if (fault === 'offline') await expect(listProjects(accountSignal())).rejects.toThrow();
    else await listProjects(accountSignal());
    if (fault === 'another visit') resetAccountScope();
    const stale = fault === 'copy' ? structuredClone(rows) : rows;
    if (fault === 'owner mixed') stale.unshift({ ...row, id: 'owned' });
    const report = await status(stale);
    expect(report.get(row.id)).toBe('unavailable');
    expect(rememberDownloads).not.toHaveBeenCalled();
    expect(permission).not.toHaveBeenCalled();
    expect(old).toEqual(cached);
  });

it.each(['verify', 'write'])('cancels a superseded directory check during %s', async stage => {
  const time = await storedEditor();
  time.mockReturnValue(instant - 1);
  queue(confirmed('150'), Response.json({ projects: [] }, { headers: confirmed('151').headers }));
  const rows = await listProjects(accountSignal());
  const withdraw = async () => { await listProjects(accountSignal()); };
  if (stage === 'verify') permission.mockImplementationOnce(async () => { await withdraw(); return 150; });
  else vi.mocked(rememberDownloads).mockImplementationOnce(async (_id, _entries, signal) => {
    await withdraw();
    signal.throwIfAborted();
  });
  await expect(status(rows)).rejects.toMatchObject({ name: 'AbortError' });
  if (stage === 'verify') expect(rememberDownloads).not.toHaveBeenCalled();
  else expect(vi.mocked(rememberDownloads).mock.calls[0][2].aborted).toBe(true);
});

it('publishes a newly granted download again only from the new list', async () => {
  const time = await storedEditor();
  time.mockReturnValue(instant - 1);
  queue(confirmed('150'), Response.json({ projects: [] }, { headers: confirmed('151').headers }), confirmed('152'));
  const previous = await listProjects(accountSignal());
  await listProjects(accountSignal());
  const latest = await listProjects(accountSignal());
  expect((await status(latest)).get(row.id)).toEqual({ checkedAt: 152 });
  expect((await status(previous)).get(row.id)).toBe('unavailable');
  expect(rememberDownloads).toHaveBeenCalledOnce();
  expect(permission).toHaveBeenCalledOnce();
});

it('renews an expired download using the server check time without replacing the project or its pending work', async () => {
  const time = await storedEditor();
  const original = structuredClone(old);
  queue(confirmed());
  const rows = await listProjects(new AbortController().signal);
  time.mockReturnValue(instant + 90000);
  expect((await status(rows)).get(row.id)).toEqual({ checkedAt: instant });
  expect(permission).toHaveBeenCalledWith(original, instant, expect.any(AbortSignal));
  expect(rememberDownloads).toHaveBeenCalledWith(user.id, [expect.objectContaining({
    checkedAt: instant, integrity: (original as { integrity: string }).integrity,
  })], expect.any(AbortSignal));
  time.mockReturnValue(instant + week);
  expect((await status(rows)).get(row.id)).toBe('paused');
  expect(rememberDownloads).toHaveBeenLastCalledWith(user.id, [], expect.any(AbortSignal));
  expect(old).toEqual(original);
  expect(send.mock.calls.map(([url]) => url)).toEqual(['/api/v1/projects?view=library']);
});

it.each(['future', 'legacy', 'negative', 'fraction', 'cacheable', 'injected', 'copy', 'prior-session'])(
  'never renews based on a %s timestamp or local reinspection', async source => {
    const clock = await storedEditor();
    const response = confirmed();
    if (source === 'future') response.headers.set('X-Story-Checked-At', String(instant + 1));
    if (source === 'legacy') response.headers.delete('X-Story-Checked-At');
    if (source === 'negative') response.headers.set('X-Story-Checked-At', '-50');
    if (source === 'fraction') response.headers.set('X-Story-Checked-At', '1.5');
    if (source === 'cacheable') response.headers.set('Cache-Control', 'public');
    if (source === 'injected') {
      response.headers.delete('X-Story-Account');
      vi.spyOn(response, 'json').mockResolvedValue({ projects: [{ ...shared, checkedAt: instant }] });
    }
    queue(response);
    const projects = await listProjects(new AbortController().signal);
    if (source === 'prior-session') resetAccountScope();
    clock.mockReturnValue(instant + 4000);
    const report = await status(source === 'copy' ? [{ ...projects[0] }] : projects);
    if (source === 'copy' || source === 'prior-session') {
      expect(report.get(row.id)).toBe('unavailable');
      expect(permission).not.toHaveBeenCalled();
      expect(rememberDownloads).not.toHaveBeenCalled();
      return;
    }
    expect(report.get(row.id)).toBe('paused');
    expect(permission).toHaveBeenCalledWith(old, undefined, expect.any(AbortSignal));
    expect(rememberDownloads).toHaveBeenLastCalledWith(user.id, [], expect.any(AbortSignal));
  });

it('uses only a committed permission receipt and withholds one that failed to save', async () => {
  await storedEditor();
  queue(confirmed());
  const rows = await listProjects(new AbortController().signal);
  permission.mockResolvedValueOnce(150).mockResolvedValueOnce(instant - 20);
  expect((await status(rows)).get(row.id)).toBe('paused');
  const local = confirmed();
  local.headers.delete('X-Story-Checked-At');
  queue(local);
  expect((await status(await listProjects(accountSignal()))).get(row.id)).toEqual({ checkedAt: instant - 20 });
  expect(permission).toHaveBeenLastCalledWith(old, undefined, expect.any(AbortSignal));
  expect(rememberDownloads).toHaveBeenLastCalledWith(user.id, [
    expect.objectContaining({ checkedAt: instant - 20 }),
  ], expect.any(AbortSignal));
});

it('only renews a matching, individually granted, verified Editor download', async () => {
  await storedEditor();
  queue(confirmed(), confirmed(), confirmed());
  const list = () => listProjects(new AbortController().signal);
  const [denied] = await list();
  expect((await status([{ ...denied, canDownload: false }])).size).toBe(0);
  const [changed] = await list();
  expect((await status([{ ...changed, revision: 4 }])).get(row.id)).toBe('unavailable');
  const rows = await list();
  vi.mocked(prepareEditor).mockResolvedValueOnce('failed');
  expect((await status(rows)).get(row.id)).toBe('unavailable');
  expect(permission).not.toHaveBeenCalled();
  permission.mockImplementationOnce(async () => { lockDownloads(); return instant; });
  vi.mocked(rememberDownloads).mockClear();
  await expect(status(rows)).rejects.toThrow();
  expect(rememberDownloads).not.toHaveBeenCalled();
});

it('fails closed when a download changes during a permission receipt write', async () => {
  await storedEditor();
  queue(confirmed());
  const rows = await listProjects(new AbortController().signal);
  permission.mockImplementationOnce(async () => { pending = { token: 'replacement' }; return instant; });
  expect((await status(rows)).get(row.id)).toBe('incomplete');
  expect(rememberDownloads).toHaveBeenLastCalledWith(user.id, [], expect.any(AbortSignal));
});

it('withholds verified status at the seven-day Editor deadline', async () => {
  const editor = { ...row, role: 'editor', canDownload: true } as const;
  queue(reply({}, 'editor'), recording(), recording(), reply({}, 'editor'));
  await download(editor);
  const time = vi.spyOn(Date, 'now').mockReturnValue(150 + 7 * 86400000 - 1);
  queue(confirmed('150'));
  const listed = await listProjects(accountSignal());
  expect((await status(listed)).get(row.id)).toEqual({ checkedAt: 150 });
  time.mockReturnValue(150 + 7 * 86400000);
  expect((await status(listed)).get(row.id)).toBe('paused');
});

it('ignores self-declared completion flags', async () => {
  old = { accountId: user.id, projectId: row.id, complete: true, verified: true };
  expect((await status()).get(row.id)).toBe('incomplete');
});

it('marks an interrupted transfer and accepts an explicit retry', async () => {
  queue(reply(), recording());
  await expect(download()).rejects.toMatchObject({ retryable: true });
  expect(old).toBeUndefined();
  expect((await status()).get(row.id)).toBe('incomplete');
  await complete();
  expect((await status()).get(row.id)).toBe('verified');
});

it('reads back the persisted candidate before replacing the previous package', async () => {
  const previous = await complete();
  inspect = value => {
    const entry = structuredClone(value) as { candidate?: typeof previous } | undefined;
    if (entry?.candidate) entry.candidate.audio.pop();
    return entry;
  };
  queue(reply(), recording(), recording(), reply({ checkedAt: 180 }));
  await expect(download()).rejects.toMatchObject({ retryable: true });
  expect(old).toEqual(previous);
  expect(disk.put).toHaveBeenCalledTimes(1);
  vi.mocked(prepareEditor).mockClear();
  expect((await status()).get(row.id)).toBe('incomplete');
  expect(prepareEditor).not.toHaveBeenCalled();
});

it('keeps the winner visible when an earlier first response arrives late', async () => {
  const first = reply();
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => {
    vi.spyOn(first, 'json').mockImplementation(() => new Promise(done => {
      resume = () => done(manifest);
      resolve();
    }));
  });
  queue(first);
  const late = download();
  await waiting;
  const winner = await complete();
  resume();
  await expect(late).rejects.toThrow();
  expect(old).toEqual(winner);
  expect((await status()).get(row.id)).toBe('verified');
});

it('rejects a different but intact package substituted during readback', async () => {
  const previous = await complete();
  inspect = value => {
    const entry = value as { candidate?: unknown } | undefined;
    return entry?.candidate ? { ...entry, candidate: previous } : value;
  };
  queue(reply(), recording(), recording(), reply({ checkedAt: 190 }));
  await expect(download()).rejects.toThrow(/verify/);
  expect(disk.put).toHaveBeenCalledTimes(1);
});

it.each([1, 2])('refuses promotion on a different token at candidate read %i', async read => {
  const previous = await complete();
  vi.mocked(prepareEditor).mockClear();
  let seen = 0;
  inspect = value => {
    const entry = value as { candidate?: unknown; token?: string } | undefined;
    return entry?.candidate && ++seen === read ? { ...entry, token: 'different' } : value;
  };
  queue(reply(), recording(), recording(), reply());
  await expect(download()).rejects.toThrow(/another download/i);
  expect(prepareEditor).toHaveBeenCalledTimes(read);
  expect(old).toEqual(previous);
  expect(disk.put).toHaveBeenCalledTimes(1);
});

it('keeps the prior package when the final write exceeds quota', async () => {
  const previous = await complete();
  onWrite = () => { throw new DOMException('injected', 'QuotaExceededError'); };
  queue(reply(), recording(), recording(), reply({ checkedAt: 190 }));
  await expect(download()).rejects.toMatchObject({ retryable: true, message: expect.stringMatching(/space/i) });
  expect(old).toEqual(previous);
  expect((await status()).get(row.id)).toBe('incomplete');
  onWrite = () => {};
  await complete();
  expect((await status()).get(row.id)).toBe('verified');
});

it('requires the public editor during verification and on reinspection', async () => {
  const previous = await complete();
  vi.mocked(prepareEditor).mockResolvedValueOnce('ready').mockResolvedValue('failed');
  queue(reply(), recording(), recording(), reply({ checkedAt: 200 }));
  await expect(download()).rejects.toMatchObject({ retryable: true });
  expect(old).toEqual(previous);
  pending = undefined;
  expect((await status()).get(row.id)).toBe('unavailable');
});

it('does not offer a retry against stale project permissions', async () => {
  queue(reply(), recording(), recording(), new Response(null, { status: 403 }));
  await expect(download()).rejects.toMatchObject({ retryable: false });
  expect(old).toBeUndefined();
});

it('discards an inspection from a previous account visit', async () => {
  await complete();
  onRead = () => resetAccountScope();
  await expect(status()).rejects.toThrow();
});
