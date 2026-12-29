import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invalidateInspection, resetAccountScope } from './accountScope';
import { requestSession } from './accounts';
import { listProjects, offlineCheck, timeline, type LibraryProject } from './library';
import { type OfflineWork } from './offlineWork';
import { recoveryPackage, sealPackage } from './packageIntegrity';
import { OfflineConflict } from './offlineEdits';
import { syncOffline } from './offlineSync';

const io = vi.hoisted(() => ({
  has: vi.fn(), lock: vi.fn(), read: vi.fn(), acknowledge: vi.fn(), package: vi.fn(),
  repair: vi.fn(), recovery: vi.fn(), edits: vi.fn(), refresh: vi.fn(), started: vi.fn(), decide: vi.fn(),
}));
vi.mock('./downloadLock', () => ({ holdDownload: io.lock }));
vi.mock('./offlineWork', () => ({
  hasWork: io.has, readRecovery: io.recovery, readWork: io.read, acknowledgeWork: io.acknowledge, recordDecision: io.decide,
}));
vi.mock('./packageStore', () => ({ packageState: io.package }));
vi.mock('./offlineEdits', () => ({ syncEdits: io.edits, OfflineConflict: class extends Error {} }));
vi.mock('./downloads', async original => ({
  ...await original<typeof import('./downloads')>(), refreshSyncedDownload: io.refresh, repairDownload: io.repair,
}));

const send = vi.fn<typeof fetch>();
const actor = { id: 'ada', name: 'Ada', kind: 'guest', admin: false };
const row: LibraryProject = { id: 'sea', title: 'Harbor', role: 'editor', canDownload: true, revision: 5, updatedAt: 10 };
const doc = { schemaVersion: 1, project: { id: row.id, name: row.title, clips: [],
  tracks: [{ id: 't', name: 'Voice', type: 'voice' as const }] } };
const etag = (n: number) => '"' + n + '-' + 'a'.repeat(64) + '"';
const signal = () => new AbortController().signal;
const submitted = { id: 'line', revision: 2, requestId: 'same-id',
  value: { text: 'Private words', settings: { model: 'mine', voice: '', seconds: null } } };
const work: OfflineWork = {
  edits: [{ projectId: row.id, clipId: 'c', kind: 'trimEnd', baseRevision: 3, editId: 'trim', before: 6, after: 5 }],
  drafts: { voice: [submitted] },
};
let events: string[];
let stored: { current: Awaited<ReturnType<typeof sealPackage>>; attempt?: { token: string; minimumRevision?: number; nextGeneration?: string } };
let item: LibraryProject;
async function list(project = row, account = actor.id) {
  send.mockResolvedValueOnce(Response.json({ projects: [project] }, { headers: {
    'X-Story-Account': account, 'Cache-Control': 'no-store', 'X-Story-Checked-At': '200',
  } }));
  return (await listProjects(signal()))[0];
}
function authorized(role = 'editor', revision = 5) {
  return Response.json(doc, { headers: { 'X-Story-Role': role, ETag: etag(revision),
    'X-Story-Edits': '1', 'X-Story-Merge': '1', 'Cache-Control': 'no-store' } });
}
function receipt() {
  return Response.json({ savedId: 'line', savedRevision: 3,
    drafts: [{ ...submitted.value, id: 'line', revision: 3 }] }, { headers: { 'Cache-Control': 'no-store' } });
}
function run(cancel = signal(), blocked = () => false) {
  return syncOffline([item], actor.id, cancel, blocked, io.started);
}
beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', send);
  send.mockResolvedValueOnce(Response.json(actor));
  await requestSession('GET');
  item = await list();
  const current = await sealPackage({ format: 1, accountId: actor.id, projectId: row.id, checkedAt: 100,
    role: 'editor', revision: 3, etag: etag(3), document: structuredClone(doc), audio: [],
    drafts: { voice: [{ ...submitted.value, id: 'line', revision: 2 }], music: [], sfx: [] } }, signal());
  stored = { current };
  events = [];
  io.lock.mockResolvedValue('held');
  io.has.mockResolvedValue(true);
  io.read.mockResolvedValue({ work, project: timeline(doc, row.id), generation: 'gen' });
  io.package.mockImplementation(async (_actor, _id, _signal, change) => {
    if (change) {
      events.push('stage');
      const next = change(stored);
      if ('release' in next) delete stored.attempt;
      else if ('repair' in next) stored = { ...stored, current: next.repair };
      else stored = 'publish' in next ? { current: next.publish } : { ...stored, ...next };
    }
    return stored;
  });
  io.acknowledge.mockImplementation(async () => { events.push('ack'); });
  io.edits.mockImplementation(async () => { events.push('trim'); return 6; });
  io.refresh.mockImplementation(async () => { events.push('refresh'); });
  send.mockClear().mockImplementation(async (_url, init) => {
    events.push(init?.method === 'GET' ? 'permission' : 'draft');
    return init?.method === 'GET' ? authorized() : receipt();
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('records the upload revision before retiring edits even when refresh is interrupted', async () => {
  item = await list({ ...row, revision: 3 });
  send.mockResolvedValueOnce(authorized('editor', 3));
  io.edits.mockResolvedValueOnce(4);
  let marker: typeof stored.attempt;
  io.acknowledge.mockImplementationOnce(async () => { marker = structuredClone(stored.attempt); });
  io.refresh.mockRejectedValueOnce(new Error('lost connection'));
  expect((await run()).get(row.id)?.state).toBe('refresh');
  expect(marker).toEqual({ token: 'sync/gen', minimumRevision: 4 });
  expect(stored.attempt).toEqual(marker);
});

it('keeps the queue after a retry falls behind an earlier confirmed upload', async () => {
  const marker = { token: 'sync/gen', minimumRevision: 7 };
  stored.attempt = marker;
  expect((await run()).get(row.id)).toEqual({ state: 'pending', timeline: false, drafts: false });
  expect(events).toEqual([]);
  expect(io.edits).not.toHaveBeenCalled();
  expect(stored.attempt).toEqual(marker);
  expect(io.acknowledge).not.toHaveBeenCalled();
  expect(io.refresh).not.toHaveBeenCalled();
});

it.each(['normal', 'repair', 'choice', 'withdrawn'])('blocks a rolled-back listing before %s sync', async mode => {
  item = await list({ ...row, revision: 3, canDownload: mode !== 'withdrawn' });
  send.mockClear();
  const marker = { token: 'sync/gen', minimumRevision: 4 };
  stored.attempt = marker;
  if (mode === 'repair') evict();
  if (mode === 'choice') compare();
  else send.mockResolvedValueOnce(authorized('editor', 3));
  const previous = structuredClone(stored);
  const result = await (mode === 'choice' ? select() : run());
  expect(result.get(row.id)).toEqual({ state: 'pending', timeline: false, drafts: false });
  expect(events).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  expect(io.repair).not.toHaveBeenCalled();
  expect(io.decide).not.toHaveBeenCalled();
  expect(io.edits).not.toHaveBeenCalled();
  expect(io.acknowledge).not.toHaveBeenCalled();
  expect(stored).toEqual(previous);
});

it.each([null, -1, 3.5, NaN, 'four'])('holds a malformed minimum revision %s before repair', async minimumRevision => {
  evict();
  Object.assign(stored, { attempt: { token: 'sync/gen', minimumRevision } });
  expect((await run()).get(row.id)).toEqual({ state: 'pending', timeline: false, drafts: false });
  expect(io.repair).not.toHaveBeenCalled();
  expect(events).toEqual([]);
  expect(stored.attempt).toEqual({ token: 'sync/gen', minimumRevision });
});

it.each([{ token: 'sync/gen', nextGeneration: 'not-a-generation', minimumRevision: 4 },
  { token: 'sync/gen', nextGeneration: 'c0e042f4-f713-4844-876c-5309077bbab9' },
  { token: 'sync/', minimumRevision: 4 }, { token: null, minimumRevision: 4 }])(
  'never repairs under a malformed transition marker %#', async marker => {
    evict();
    Object.assign(stored, { attempt: marker });
    expect((await run()).get(row.id)).toEqual({ state: 'pending', timeline: false, drafts: false });
    expect(io.repair).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(stored.attempt).toEqual(marker);
  });

it('preserves a confirmed marker through interrupted repair and retries at that exact revision', async () => {
  const original = evict();
  const marker = { token: 'sync/gen', minimumRevision: 5 };
  stored.attempt = marker;
  io.edits.mockRejectedValueOnce(new Error('lost'));
  expect((await run()).get(row.id)?.state).toBe('pending');
  expect(stored).toEqual({ current: original, attempt: marker });
  expect((await run()).get(row.id)?.state).toBe('synced');
  expect(io.repair).toHaveBeenCalledOnce();
  expect(io.acknowledge).toHaveBeenCalledOnce();
});

it('requires the refreshed download to include the revision from the fresh access check', async () => {
  send.mockResolvedValueOnce(authorized('editor', 8));
  io.read.mockResolvedValue({ work: { edits: [], drafts: work.drafts }, generation: 'gen' });
  io.edits.mockResolvedValue(3);
  const results = await run();
  expect(io.refresh.mock.calls[0][2]).toBe(8);
  expect(stored.attempt?.minimumRevision).toBe(8);
  expect(results.get('sea')).toEqual({ state: 'synced', timeline: false, drafts: true });
});

it.each(['viewer', 'draft', 'edit'])('retires prior library permission immediately after %s denial', async fault => {
  if (fault === 'viewer') send.mockResolvedValueOnce(authorized('viewer'));
  if (fault === 'draft') send.mockResolvedValueOnce(authorized()).mockResolvedValueOnce(new Response(null, { status: 403 }));
  if (fault === 'edit') {
    io.edits.mockImplementationOnce(async () => {
      const { accountRequest } = await import('./accounts');
      send.mockResolvedValueOnce(new Response(null, { status: 403 }));
      const response = await accountRequest('projects/sea/edits', 'POST', '{}', signal(), actor.id, { projectId: 'sea' });
      if (response.status === 403) throw new Error();
    });
  }
  expect(offlineCheck(item, actor.id)).toBe(200);
  expect((await run()).get('sea')?.state).toBe('pending');
  expect(offlineCheck(item, actor.id)).toBeUndefined();
  expect(io.acknowledge).not.toHaveBeenCalled();
});

const move = { clipId: 'c', label: 'Harbor bells', mine: 18, saved: 14, etag: etag(5), revision: 5, editId: 'move1' };
const choice = { ...move, generation: 'gen', accountId: actor.id, projectId: row.id };
function evict() {
  const snapshot = stored.current;
  io.recovery.mockResolvedValue(recoveryPackage(snapshot));
  Reflect.deleteProperty(stored, 'current');
  io.repair.mockImplementation(async () => { events.push('repair'); return snapshot; });
  return snapshot;
}

it('restores an evicted base once, keeps work on a lost reply and replays the same requests', async () => {
  const original = evict();
  stored.attempt = { token: 'sync/gen' };
  io.edits.mockRejectedValueOnce(new Error('reply lost'));
  expect((await run()).get('sea')?.state).toBe('pending');
  expect(io.repair).toHaveBeenCalledWith(item, actor.id, recoveryPackage(original), expect.any(AbortSignal));
  expect(stored.current).toEqual(original);
  expect(io.acknowledge).not.toHaveBeenCalled();
  expect(events.indexOf('stage')).toBeLessThan(events.indexOf('draft'));
  expect((await run()).get('sea')?.state).toBe('synced');
  expect(io.repair).toHaveBeenCalledOnce();
  expect(io.edits.mock.calls.map(args => args[1])).toEqual([work.edits, work.edits]);
  expect(io.read.mock.calls[0][0].ref.revision).toBe(3);
  expect(io.acknowledge).toHaveBeenCalledOnce();
  expect(io.refresh).toHaveBeenCalledWith(item, original, 6, 'sync/gen', expect.any(AbortSignal));
});

it('repairs damaged files in an older download even without separate recovery metadata', async () => {
  const original = stored.current;
  stored.current = { ...original, audio: [null!] };
  io.repair.mockResolvedValue(original);
  expect((await run()).get('sea')?.state).toBe('synced');
  expect(io.repair).toHaveBeenCalledOnce();
  expect(stored.current).toEqual(original);
  expect(io.acknowledge).toHaveBeenCalledOnce();
});

it('uses the verified recovery base without re-downloading after withdrawal of offline access', async () => {
  item = await list({ ...row, canDownload: false });
  evict();
  expect((await run()).get('sea')).toEqual({ state: 'synced', timeline: true, drafts: true });
  expect(io.repair).not.toHaveBeenCalled();
  expect(io.refresh).not.toHaveBeenCalled();
  expect(io.acknowledge).toHaveBeenCalledOnce();
  expect(stored.current).toBeUndefined();
  expect(stored.attempt?.token).toBe('sync/gen');
});

it.each(['missing', 'modified', 'actor', 'role', 'unknown', 'network', 'disk', 'replacement', 'attempt',
  'marker', 'readback', 'identity', 'bad work', 'cancel'])(
  'keeps pending work on a failed recovery (%s)', async fault => {
    const original = evict();
    const data = recoveryPackage(original);
    if (fault === 'missing') io.recovery.mockResolvedValue(undefined);
    if (fault === 'modified') io.recovery.mockResolvedValue({ ...data, checkedAt: 123 });
    if (fault === 'actor') io.recovery.mockResolvedValue({ ...data, accountId: 'other' });
    if (fault === 'role') io.recovery.mockResolvedValue({ ...data, role: 'owner' });
    if (fault === 'unknown') stored.current = { ...original, format: 42 as 1 };
    if (fault === 'network') io.repair.mockRejectedValue(new Error());
    if (fault === 'marker') stored.attempt = { token: 'sync/other' };
    if (fault === 'bad work') io.read.mockRejectedValue(new Error());
    if (fault === 'identity') io.repair.mockResolvedValue({ ...original, integrity: 'c'.repeat(64) });
    const cancel = new AbortController();
    if (['attempt','replacement','cancel'].includes(fault)) io.repair.mockImplementation(async () => {
      if (fault === 'attempt') stored.attempt = { token: 'other' };
      if (fault === 'replacement') stored.current = { ...original, integrity: 'd'.repeat(64) };
      if (fault === 'cancel') cancel.abort();
      return original;
    });
    const save = io.package.getMockImplementation()!;
    if (['disk','readback'].includes(fault)) io.package.mockImplementation(async (...args) => {
      if (args[3] && fault === 'disk') throw new Error();
      const result = await save(...args);
      if (args[3]) stored.current = { ...original, checkedAt: 0 };
      return result;
    });
    const retry = run(cancel.signal);
    if (fault === 'cancel') await expect(retry).rejects.toThrow();
    else {
      const status = (await retry).get('sea')?.state;
      if (fault === 'missing' || fault === 'unknown') expect(status).toBe('missing');
      if (['network','disk','readback'].includes(fault)) expect(status).toBe('repair');
    }
    // A failed readback would also stop upload. The wrong base must
    // never reach the package store in the first place.
    if (fault === 'identity') {
      expect(events).not.toContain('stage');
      expect(stored.current).toBeUndefined();
    }
    if (fault === 'attempt') expect(stored.attempt?.token).toBe('other');
    if (fault === 'replacement') expect(stored.current?.integrity).toBe('d'.repeat(64));
    expect(send.mock.calls.some(([, init]) => init?.method !== 'GET')).toBe(false);
    expect(io.edits).not.toHaveBeenCalled();
    expect(io.acknowledge).not.toHaveBeenCalled();
    expect(io.refresh).not.toHaveBeenCalled();
  });

const pending = { ...work, edits: [
  { ...work.edits[0], editId: 'move1', kind: 'move', before: 0, after: 18 }, ...work.edits,
] };

it.each(['mine', 'saved'] as const)('reopens %s online after eviction and interrupted retirement', async use => {
  item = await list({ ...row, canDownload: false });
  evict();
  stored.attempt = { token: 'sync/gen' };
  compare();
  expect((await select(choice, use)).get('sea')?.state).toBe('synced');
  expect(io.decide).toHaveBeenCalledOnce();
  expect(io.acknowledge).toHaveBeenCalledOnce();
  expect(stored.current).toBeUndefined();
  expect(stored).not.toHaveProperty('current');
  expect(stored.attempt?.token).toBe('sync/next');
  expect(io.repair).not.toHaveBeenCalled();
  expect(io.refresh).not.toHaveBeenCalled();
});

async function withRecording() {
  const clip = { id: 'c', label: 'Bells', trackId: 't', audioId: 'a', start: 1, duration: 6, offset: 0,
    sourceDuration: 6, gain: 1, fadeIn: 0, fadeOut: 0 };
  const { integrity, ...base } = stored.current;
  expect(integrity).toBeTruthy();
  stored.current = await sealPackage({ ...base, document: { ...doc, project: { ...doc.project, clips: [clip] } },
    audio: [{ audioId: 'a', bytes: 3, duration: 6, blob: new Blob(['abc'], { type: 'audio/wav' }),
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }] }, signal());
}

it('can finish online from older sealed metadata when the bytes are unreadable and offline access ended', async () => {
  item = await list({ ...row, canDownload: false });
  await withRecording();
  vi.spyOn(stored.current.audio[0].blob, 'arrayBuffer').mockRejectedValue(new Error());
  expect((await run()).get('sea')?.state).toBe('synced');
  expect(io.repair).not.toHaveBeenCalled();
  expect(io.refresh).not.toHaveBeenCalled();
  expect(io.acknowledge).toHaveBeenCalledOnce();
});

it.each(['missing', 'bytes', 'persistent'])('reopens the same sealed repair after a WebKit read error (%s)', async fault => {
  await withRecording();
  const original = evict();
  stored.attempt = { token: 'sync/gen', minimumRevision: 5 };
  const fresh = structuredClone(original);
  vi.spyOn(original.audio[0].blob, 'arrayBuffer').mockImplementation(async () => {
    if (fault !== 'persistent') stored.current = fresh;
    if (fault === 'bytes') return new Uint8Array([1, 2, 3]).buffer;
    throw new DOMException('unavailable', 'NotFoundError');
  });
  if (fault === 'persistent') {
    expect((await run()).get('sea')?.state).toBe('repair');
    expect(io.acknowledge).not.toHaveBeenCalled();
    expect(io.edits).not.toHaveBeenCalled();
    expect(io.refresh).not.toHaveBeenCalled();
    return;
  }
  expect((await run()).get('sea')?.state).toBe('synced');
  expect(io.repair).toHaveBeenCalledOnce();
  expect(io.refresh.mock.calls[0][1].audio[0].blob).toBe(fresh.audio[0].blob);
  expect(io.acknowledge).toHaveBeenCalledOnce();
});

it.each(['evicted', 'version', 'account', 'project', 'marker', 'retire', 'choice'])(
  'preserves a replacement with no seal or a copied seal during %s', async fault => {
    const original = evict();
    const absent = ['evicted','retire','choice'].includes(fault);
    const replacement = absent ? { format: 4 } : {
      ...original, format: fault === 'version' ? 4 : 1,
      accountId: fault === 'account' ? 'other' : original.accountId,
      projectId: fault === 'project' ? 'other' : original.projectId,
    };
    if (fault === 'choice' || fault === 'retire') {
      item = await list({ ...row, canDownload: false });
      if (fault === 'choice') {
        stored.attempt = { token: 'sync/gen' };
        compare();
      }
      io.edits.mockReset().mockImplementationOnce(async () => {
        Object.assign(stored, { current: replacement });
        if (fault === 'choice') throw Object.assign(new OfflineConflict(), { move });
        return 6;
      });
    } else {
      if (!absent) stored.current = { ...original, audio: [null!] };
      io.repair.mockImplementationOnce(async () => {
        if (fault === 'marker') Object.assign(stored, { attempt: { format: 4 } });
        else Object.assign(stored, { current: replacement });
        return original;
      });
    }
    await (fault === 'choice' ? select() : run());
    if (fault === 'marker') expect(stored.attempt).toEqual({ format: 4 });
    else expect(stored.current).toBe(replacement);
    expect(io.decide).not.toHaveBeenCalled();
    expect(io.acknowledge).not.toHaveBeenCalled();
    expect(io.refresh).not.toHaveBeenCalled();
  });

function compare(latest = move, start = latest.saved) {
  io.read.mockResolvedValue({ work: pending, generation: 'gen' });
  io.edits.mockRejectedValueOnce(Object.assign(new OfflineConflict(), { move: latest }));
  io.decide.mockImplementation(async () => { events.push('choice'); return 'next'; });
  const project = { ...doc.project, clips: [{ id: 'c', label: 'Harbor bells', trackId: 't', audioId: 'a',
    start, duration: 6, offset: 0, sourceDuration: 6, gain: 1, fadeIn: 0, fadeOut: 0 }] };
  send.mockResolvedValueOnce(Response.json({ ...doc, project }, { headers: authorized().headers }));
}
function select(value = choice, use: 'mine' | 'saved' = 'mine') {
  return syncOffline([item], actor.id, signal(), () => false, io.started, { ...value, use });
}

it('offers both positions without consuming anything while the decision is open', async () => {
  compare();
  expect((await run()).get('sea')).toEqual({ state: 'conflict', timeline: false, drafts: true, choice });
  expect(io.decide).not.toHaveBeenCalled();
  expect(io.acknowledge).not.toHaveBeenCalled();
  expect(stored.attempt).toBeUndefined();
});

it.each(['mine', 'saved'] as const)('saves %s before submitting and retires only the new generation', async use => {
  compare();
  expect((await select(choice, use)).get('sea')).toEqual({ state: 'synced', timeline: true, drafts: true });
  const decision = io.decide.mock.calls[0][2];
  expect(decision).toEqual({ clipId: 'c', mine: 18, saved: 14, revision: 5, etag: etag(5), editId: 'move1',
    use, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  const base = io.read.mock.calls[0][0];
  expect(io.decide).toHaveBeenCalledWith(base, 'gen', decision, expect.any(AbortSignal));
  expect(io.edits).toHaveBeenNthCalledWith(2, base, pending.edits, expect.any(AbortSignal), [decision],
    expect.objectContaining({ revision: 5, etag: etag(5) }));
  expect(io.acknowledge).toHaveBeenCalledWith(base, 'next', expect.any(AbortSignal));
  expect(stored.attempt?.token).toBe('sync/next');
  expect(events).toEqual(['draft', 'choice', 'trim', 'stage', 'ack', 'refresh']);
});

it.each(['accountId','projectId','clipId','editId','generation','mine','saved','revision','etag','label'] as const)(
  'does not apply an older choice after a change to %s', async field => {
    compare();
    const changed = { ...choice, [field]: typeof choice[field] === 'number' ? 123 : 'changed' };
    const results = await select(changed);
    if (field === 'accountId' || field === 'projectId') expect(send).not.toHaveBeenCalled();
    else expect(results.get('sea')?.choice).toEqual(choice);
    expect(io.decide).not.toHaveBeenCalled();
    expect(io.acknowledge).not.toHaveBeenCalled();
  });

it('replaces an out-of-date comparison without accepting a third position', async () => {
  const next = { ...move, revision: 6, etag: etag(6), saved: 16 };
  compare(next);
  const result = (await select()).get('sea');
  expect(result?.choice).toEqual({ ...choice, ...next });
  expect(result?.state).toBe('conflict');
  expect(io.decide).not.toHaveBeenCalled();
});

it.each(['etag','earlier','position'])('refuses an inconsistent %s in the saved comparison', async fault => {
  const bad = fault === 'etag' ? { ...move, etag: '"5-' + 'b'.repeat(64) + '"' } :
    fault === 'earlier' ? { ...move, etag: etag(4), revision: 4 } : move;
  compare(bad, fault === 'position' ? 12 : 14);
  const result = (await select({ ...choice, ...bad })).get('sea');
  expect(result?.state).toBe('pending');
  expect(result?.choice).toBeUndefined();
  expect(io.decide).not.toHaveBeenCalled();
});

it('does not send a choice that failed to commit on this device', async () => {
  compare();
  io.decide.mockRejectedValueOnce(new Error('quota'));
  expect((await select()).get('sea')?.state).toBe('pending');
  expect(io.edits).toHaveBeenCalledTimes(1);
  expect(io.acknowledge).not.toHaveBeenCalled();
});

it('resumes the exact persisted decision after a lost response and keeps the other edits', async () => {
  compare();
  io.edits.mockRejectedValueOnce(new Error('lost'));
  expect((await select()).get('sea')?.state).toBe('pending');
  expect(io.acknowledge).not.toHaveBeenCalled();
  const decisions = [io.decide.mock.calls[0][2]];
  io.read.mockResolvedValue({ work: pending, generation: 'next', decisions });
  expect((await run()).get('sea')?.state).toBe('synced');
  expect(io.decide).toHaveBeenCalledTimes(1);
  expect(io.edits).toHaveBeenLastCalledWith(io.read.mock.calls[1][0], pending.edits, expect.any(AbortSignal), decisions,
    expect.objectContaining({ revision: 5, etag: etag(5) }));
  expect(io.acknowledge).toHaveBeenCalledWith(io.read.mock.calls[1][0], 'next', expect.any(AbortSignal));
});

it.each(['older', 'different'])('retains a saved choice when the server snapshot is %s', async fault => {
  const revision = fault === 'older' ? 6 : 5;
  const decision = { ...move, revision, etag: etag(revision).replace('a', 'f'), use: 'saved', requestId: 'retry' };
  io.read.mockResolvedValue({ work: pending, generation: 'next', decisions: [decision] });
  expect((await run()).get('sea')?.state).toBe('pending');
  expect(send).toHaveBeenCalledTimes(1);
  expect(io.edits).not.toHaveBeenCalled();
  expect(io.acknowledge).not.toHaveBeenCalled();
});

it.each(['before', 'after'])('keeps a confirmed floor across a crash %s writing a new choice', async phase => {
  compare();
  stored.attempt = { token: 'sync/gen', minimumRevision: 5 };
  io.decide.mockImplementationOnce(async (_base, _generation, _choice, _signal, next) => {
    if (phase === 'before') throw new Error('storage closed');
    return next;
  });
  io.edits.mockRejectedValueOnce(new Error('lost'));
  expect((await select()).get(row.id)?.state).toBe('pending');
  const next = io.decide.mock.calls[0][4];
  expect(next).toMatch(/^[0-9a-f-]{36}$/);
  expect(stored.attempt).toEqual({ token: 'sync/gen', minimumRevision: 5, nextGeneration: next });
  if (phase === 'after') {
    compare();
    io.read.mockResolvedValue({ work: pending, generation: next, decisions: [io.decide.mock.calls[0][2]] });
  }
  io.edits.mockReset().mockResolvedValue(6);
  expect((await run()).get(row.id)?.state).toBe('synced');
  expect(stored.attempt).toEqual({ token: 'sync/' + (phase === 'before' ? 'gen' : next), minimumRevision: 6 });
});

it('reopens a choice after interrupted retirement, then resumes even if the reply is lost', async () => {
  compare();
  stored.attempt = { token: 'sync/gen' };
  io.edits.mockRejectedValueOnce(new Error('lost'));
  expect((await select()).get('sea')?.state).toBe('pending');
  expect(io.decide).toHaveBeenCalledOnce();
  expect(stored.attempt).toBeUndefined();
  expect(events.indexOf('stage')).toBeLessThan(events.indexOf('choice'));
  io.read.mockResolvedValue({ work: pending, generation: 'next', decisions: [io.decide.mock.calls[0][2]] });
  expect((await run()).get('sea')?.state).toBe('synced');
  expect(stored.attempt?.token).toBe('sync/next');
});

it.each(['token', 'package'])('preserves a replacement %s while reopening a decision', async fault => {
  compare();
  stored.attempt = { token: 'sync/gen' };
  io.edits.mockReset().mockImplementationOnce(async () => {
    if (fault === 'token') stored.attempt = { token: 'replacement' };
    else stored.current = { ...stored.current, integrity: 'changed' };
    throw Object.assign(new OfflineConflict(), { move });
  });
  expect((await select()).get('sea')?.state).toBe('pending');
  expect(io.decide).not.toHaveBeenCalled();
  expect(stored.attempt).toBeDefined();
});

it('keeps an intervening conflict on the new generation for a fresh decision', async () => {
  compare();
  const next = { ...move, revision: 6, etag: etag(6), saved: 16 };
  io.edits.mockRejectedValueOnce(Object.assign(new OfflineConflict(), { move: next }));
  const result = (await select()).get('sea');
  expect(result?.choice).toEqual({ ...choice, ...next, generation: 'next' });
  expect(io.acknowledge).not.toHaveBeenCalled();
});

it('checks access before either upload, saves drafts separately and retires only the confirmed generation', async () => {
  const report = await run();
  expect(events).toEqual(['permission', 'draft', 'trim', 'stage', 'ack', 'refresh']);
  expect(send.mock.calls.map(([url, init]) => [url, init?.method, new Headers(init?.headers).get('X-Story-Account')]))
    .toEqual([['/api/v1/projects/sea', 'GET', 'ada'], ['/api/v1/projects/sea/drafts/voice', 'PUT', 'ada']]);
  expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toEqual({
    ...submitted.value, requestId: 'same-id', id: 'line', revision: 2 });
  expect(io.lock).toHaveBeenCalledWith('ada', 'sea', 'exclusive', expect.any(AbortSignal));
  expect(io.lock.mock.calls[0][3].aborted).toBe(true);
  const base = io.read.mock.calls[0][0];
  expect(base).toMatchObject({ accountId: 'ada', ref: { id: 'sea', revision: 3, role: 'editor',
    integrity: stored.current.integrity }, etag: etag(3), drafts: stored.current.drafts });
  expect(io.edits).toHaveBeenCalledWith(base, work.edits, expect.any(AbortSignal), undefined,
    expect.objectContaining({ revision: 5, etag: etag(5) }));
  expect(stored.attempt).toEqual({ token: 'sync/gen', minimumRevision: 6 });
  expect(io.acknowledge).toHaveBeenCalledWith(base, 'gen', expect.any(AbortSignal));
  expect(io.refresh).toHaveBeenCalledWith(item, stored.current, 6, 'sync/gen', expect.any(AbortSignal));
  expect(report.get('sea')).toEqual({ state: 'synced', timeline: true, drafts: true });
});

it.each([false, undefined])('syncs after offline permission becomes %s without renewing the download',
  async canDownload => {
    item = await list({ ...row, canDownload });
    send.mockClear();
    const original = stored.current;
    expect(offlineCheck(item, actor.id)).toBeUndefined();
    const report = await run();
    expect(report.get('sea')).toEqual({ state: 'synced', timeline: true, drafts: true });
    expect(events).toEqual(['permission', 'draft', 'trim', 'stage', 'ack']);
    expect(send.mock.calls.map(([url]) => url)).toEqual(['/api/v1/projects/sea', '/api/v1/projects/sea/drafts/voice']);
    for (const [, init] of send.mock.calls) {
      expect(new Headers(init?.headers).get('X-Story-Account')).toBe(actor.id);
    }
    expect(io.has).toHaveBeenCalledWith(actor.id, row.id, expect.any(AbortSignal));
    expect(io.lock).toHaveBeenCalledWith(actor.id, row.id, 'exclusive', expect.any(AbortSignal));
    expect(io.edits.mock.calls[0][1]).toEqual(work.edits);
    expect(io.acknowledge).toHaveBeenCalledWith(io.read.mock.calls[0][0], 'gen', expect.any(AbortSignal));
    expect(stored).toEqual({ current: original, attempt: { token: 'sync/gen', minimumRevision: 6 } });
    expect(io.refresh).not.toHaveBeenCalled();
  });

it.each(['viewer', 'listener'] as const)('holds edits and drafts for a %s without opening any package', async role => {
  item = await list({ ...row, role, ...(role === 'listener' && { revision: null, updatedAt: null }) });
  send.mockClear();
  expect((await run()).get('sea')).toEqual({ state: 'held', timeline: false, drafts: false });
  expect(io.has).toHaveBeenCalledWith(actor.id, row.id, expect.any(AbortSignal));
  expect(io.package).not.toHaveBeenCalled();
  expect(io.started).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(io.acknowledge).not.toHaveBeenCalled();
  io.has.mockResolvedValue(false);
  expect((await run()).size).toBe(0);
});

it('does not inspect another account or an absent membership', async () => {
  expect((await syncOffline([], actor.id, signal(), () => false, io.started)).size).toBe(0);
  send.mockResolvedValueOnce(Response.json({ ...actor, id: 'bob' }));
  await requestSession('GET');
  send.mockClear();
  expect((await run()).size).toBe(0);
  expect(io.has).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(io.package).not.toHaveBeenCalled();
  expect(io.edits).not.toHaveBeenCalled();
});

it.each(['denied', 'changed role', 'inspection', 'cancelled', 'wrong login', 'changed grant', 'missing proof'])(
  'keeps both queues on %s before online-only recovery', async fault => {
    item = await list({ ...row, canDownload: undefined });
    if (fault === 'missing proof') item = { ...item };
    const visit = new AbortController();
    send.mockClear();
    send.mockImplementationOnce(async () => {
      if (fault === 'denied') return new Response(null, { status: 403 });
      if (fault === 'changed role') return authorized('viewer');
      if (fault === 'inspection') invalidateInspection();
      if (fault === 'cancelled') visit.abort();
      if (fault === 'wrong login') resetAccountScope();
      if (fault === 'changed grant') item.canDownload = true;
      return authorized();
    });
    const response = run(visit.signal);
    if (fault === 'cancelled' || fault === 'wrong login') await expect(response).rejects.toThrow();
    else expect((await response).get(row.id)?.state).toBe('pending');
    expect(send).toHaveBeenCalledTimes(fault === 'missing proof' ? 0 : 1);
    expect(io.edits).not.toHaveBeenCalled();
    expect(io.acknowledge).not.toHaveBeenCalled();
    expect(io.refresh).not.toHaveBeenCalled();
    expect(stored.attempt).toBeUndefined();
  });

it('preserves an interrupted online-only retirement until the same receipts are replayed', async () => {
  item = await list({ ...row, canDownload: false });
  io.acknowledge.mockRejectedValueOnce(new Error('aborted'));
  expect((await run()).get(row.id)?.state).toBe('pending');
  expect(stored.attempt?.token).toBe('sync/gen');
  item = await list({ ...row, revision: 6, canDownload: false });
  send.mockResolvedValueOnce(authorized('editor', 6));
  expect((await run()).get(row.id)?.state).toBe('synced');
  const uploads = send.mock.calls.filter(([, init]) => init?.method === 'PUT');
  expect(uploads[0][1]?.body).toEqual(uploads[1][1]?.body);
  expect(io.edits.mock.calls[0][1]).toEqual(io.edits.mock.calls[1][1]);
  expect(io.refresh).not.toHaveBeenCalled();
});

it.each(['mine', 'saved'] as const)('can choose %s after an offline-only withdrawal', async use => {
  item = await list({ ...row, canDownload: undefined });
  compare();
  expect((await select(choice, use)).get(row.id)?.state).toBe('synced');
  expect(io.decide.mock.calls[0][2].use).toBe(use);
  expect(stored.attempt?.token).toBe('sync/next');
  expect(io.refresh).not.toHaveBeenCalled();
});

it.each(['viewer','listener','busy','unavailable','active','no work','offline','expired scope',
  'package','role','account','revision','attempt','moved','missing','altered'])(
  'never uploads from an ineligible or unverified local state (%s)', async fault => {
    // Editors without a download grant can still sync online.
    if (fault === 'viewer') item = await list({ ...row, role: 'viewer' });
    if (fault === 'listener') item = await list({ ...row, role: 'listener', revision: null, updatedAt: null });
    if (fault === 'busy' || fault === 'unavailable') io.lock.mockResolvedValue(fault);
    if (fault === 'no work') io.has.mockResolvedValue(false);
    if (fault === 'offline') item = { ...item };
    if (fault === 'expired scope') invalidateInspection();
    if (fault === 'package') stored.current.integrity = 'b'.repeat(64);
    if (fault === 'attempt') stored.attempt = { token: 'sync/other' };
    if (fault === 'missing') io.read.mockResolvedValue({ work });
    if (fault === 'altered') io.read.mockRejectedValue(new Error());
    if (['role','revision','account','moved'].includes(fault)) {
      const { integrity, ...value } = stored.current;
      expect(integrity).toBeTruthy();
      if (fault === 'role') value.role = 'owner';
      if (fault === 'account') value.accountId = 'other';
      if (fault === 'revision') { value.revision = 7; value.etag = etag(7); }
      if (fault === 'moved') { value.projectId = 'elsewhere'; value.document.project.id = 'elsewhere'; }
      stored.current = await sealPackage(value, signal());
    }
    send.mockClear();
    const report = await run(signal(), () => fault === 'active');
    expect(send).not.toHaveBeenCalled();
    expect(io.edits).not.toHaveBeenCalled();
    expect(io.acknowledge).not.toHaveBeenCalled();
    if (fault === 'busy' || fault === 'active') expect(report.get('sea')?.state).toBe('busy');
  });

it.each(['role','old','partial','range','cache','other story','merge','receipts','denied'])(
  'retains both queues on an invalid fresh story response (%s)', async fault => {
    let response = authorized(fault === 'role' ? 'viewer' : 'editor', fault === 'old' ? 4 : 5);
    if (fault === 'other story') response = Response.json({ ...doc, project: { ...doc.project, id: 'other' } },
      { headers: response.headers });
    if (fault === 'partial') response = Response.json(doc, { status: 206, headers: response.headers });
    if (fault === 'range') response.headers.set('Content-Range', 'bytes 0-10/12');
    if (fault === 'cache') response.headers.delete('Cache-Control');
    if (fault === 'merge') response.headers.delete('X-Story-Merge');
    if (fault === 'receipts') response.headers.delete('X-Story-Edits');
    if (fault === 'denied') response = new Response(null, { status: 403 });
    send.mockResolvedValueOnce(response);
    expect((await run()).get('sea')?.state).toBe('pending');
    expect(send).toHaveBeenCalledTimes(1);
    expect(io.edits).not.toHaveBeenCalled();
    expect(io.acknowledge).not.toHaveBeenCalled();
  });

it.each(['draft','conflict','edit','retire','ack','refresh'])('keeps retry evidence after %s failure', async failure => {
  if (failure === 'draft') send.mockResolvedValueOnce(authorized()).mockResolvedValueOnce(Response.json({ drafts: [] }));
  if (failure === 'conflict') io.edits.mockRejectedValueOnce(new OfflineConflict());
  if (failure === 'edit') io.edits.mockRejectedValueOnce(new Error());
  if (failure === 'retire') io.edits.mockImplementationOnce(async () => { stored.attempt = { token: 'other' }; return 6; });
  if (failure === 'ack') io.acknowledge.mockRejectedValueOnce(new Error());
  if (failure === 'refresh') io.refresh.mockRejectedValueOnce(new Error());
  const result = (await run()).get('sea');
  expect(result?.state).toBe(failure === 'conflict' ? 'conflict' : failure === 'refresh' ? 'refresh' : 'pending');
  expect(result?.drafts).toBe(failure !== 'draft');
  if (!['ack', 'refresh'].includes(failure)) expect(io.acknowledge).not.toHaveBeenCalled();
  if (failure === 'draft') expect(io.edits).not.toHaveBeenCalled();
  if (failure !== 'refresh') expect(io.refresh).not.toHaveBeenCalled();
  if (failure === 'ack') {
    expect(stored.attempt?.token).toBe('sync/gen');
    item = await list({ ...row, revision: 6 });
    send.mockResolvedValueOnce(authorized('editor', 6));
    expect((await run()).get('sea')?.state).toBe('synced');
    const requests = send.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(requests[0][1]?.body).toEqual(requests[1][1]?.body);
    expect(io.edits.mock.calls[0][1]).toEqual(io.edits.mock.calls[1][1]);
  }
});

it('does not acknowledge if a different verified package replaced the original during sync', async () => {
  io.edits.mockImplementationOnce(async () => {
    stored = { current: { ...stored.current, integrity: 'b'.repeat(64) } };
    return 6;
  });
  expect((await run()).get('sea')?.state).toBe('pending');
  expect(io.acknowledge).not.toHaveBeenCalled();
  expect(io.refresh).not.toHaveBeenCalled();
});

it('does not keep probing after a failed work store open', async () => {
  io.has.mockRejectedValueOnce(new Error());
  const result = await syncOffline([item, { ...item, id: 'another' }], actor.id, signal(), () => false, io.started);
  expect(io.has).toHaveBeenCalledTimes(1);
  expect(result.get('sea')?.state).toBe('unavailable');
  expect(send).not.toHaveBeenCalled();
});

it.each(['scope','navigation','inspection'])('ends the upload at a %s boundary', async fault => {
  const visit = new AbortController();
  io.edits.mockImplementation(async () => {
    if (fault === 'scope') resetAccountScope();
    if (fault === 'navigation') visit.abort();
    if (fault === 'inspection') invalidateInspection();
    return 6;
  });
  const result = run(visit.signal);
  if (fault === 'inspection') expect((await result).get('sea')?.state).toBe('pending');
  else await expect(result).rejects.toThrow();
  expect(io.acknowledge).not.toHaveBeenCalled();
  expect(io.package).toHaveBeenCalledTimes(1);
  expect(io.lock.mock.calls[0][3].aborted).toBe(true);
});

it.each(['valid', 'quota', 'different body', 'different tag', 'older'])(
  'records a confirmed edge comparison before submitting timing (%s)', async fault => {
    const revision = fault === 'older' ? 4 : 5;
    const decision = { kind: 'edges', clipId: 'c', editId: 'trim', revision,
      etag: fault === 'different tag' ? etag(5).replace('a', 'c') : etag(revision),
      saved: { start: 1, offset: 1, duration: 5 }, combined: { start: 1, offset: 1, duration: 4 } };
    const clip = { id: 'c', label: 'Bells', trackId: 't', audioId: 'a', ...decision.saved,
      sourceDuration: 6, gain: 1, fadeIn: 0, fadeOut: 0 };
    const body = { ...doc, project: { ...doc.project, clips: [clip] } };
    send.mockResolvedValueOnce(Response.json(body, { headers: authorized().headers }));
    const snapshot = timeline(body, row.id);
    if (fault === 'different body') snapshot.clips[0].gain = .5;
    io.edits.mockRejectedValueOnce(Object.assign(new OfflineConflict(), { edges: { decision, snapshot } }));
    io.decide.mockImplementation(async () => {
      events.push('combine');
      if (fault === 'quota') throw new Error('quota');
      return 'combined';
    });
    const result = (await run()).get('sea');
    if (fault === 'valid') {
      expect(result?.state).toBe('synced');
      expect(events).toEqual(['draft', 'combine', 'trim', 'stage', 'ack', 'refresh']);
      expect(io.edits.mock.calls[1][3]).toEqual([decision]);
      expect(io.acknowledge.mock.calls[0][1]).toBe('combined');
    } else {
      expect(io.decide).toHaveBeenCalledTimes(fault === 'quota' ? 1 : 0);
      expect(io.edits).toHaveBeenCalledOnce();
      expect(io.acknowledge).not.toHaveBeenCalled();
      expect(stored.attempt).toBeUndefined();
    }
  });

it('holds a persisted edge when the same version no longer contains its saved trim', async () => {
  const saved = { start: 1, offset: 1, duration: 5 };
  const decision = { kind: 'edges', clipId: 'c', editId: 'trim', revision: 5, etag: etag(5),
    saved, combined: { ...saved, duration: 4 } };
  io.read.mockResolvedValue({ work, generation: 'next', decisions: [decision] });
  expect((await run()).get('sea')?.state).toBe('pending');
  expect(send).toHaveBeenCalledOnce();
  expect(io.edits).not.toHaveBeenCalled();
  expect(io.acknowledge).not.toHaveBeenCalled();
});

it.each(['mine', 'saved', 'stale', 'stale gestures', 'different document'] as const)(
  'verifies the second trim before persisting the new timing decision (%s)', async action => {
    const initial = { start: 1, offset: 1, duration: 5 };
    const comparison = { ...move, kind: 'timing', editId: 'trim', initial, saved: { ...initial, duration: 3 },
      mine: { ...initial, duration: 4 }, covered: ['move', 'next-trim'] } as const;
    const clip = { id: 'c', label: 'Harbor bells', trackId: 't', audioId: 'a', ...comparison.saved,
      sourceDuration: 6, gain: 1, fadeIn: 0, fadeOut: 0 };
    const body = { ...doc, project: { ...doc.project, clips: [clip] } };
    send.mockResolvedValueOnce(Response.json(body, { headers: authorized().headers }));
    const snapshot = timeline(body, row.id);
    if (action === 'different document') snapshot.clips[0].gain = .5;
    const edge = { kind: 'edges', clipId: 'c', editId: 'trim', revision: 4, etag: etag(4),
      saved: initial, combined: comparison.mine, covered: comparison.covered };
    io.read.mockResolvedValue({ work, generation: 'gen', decisions: [edge] });
    io.edits.mockRejectedValueOnce(Object.assign(new OfflineConflict(), { timing: { comparison, snapshot } }));
    io.decide.mockResolvedValueOnce('fresh');
    const shown = { ...comparison, accountId: actor.id, projectId: row.id, generation: 'gen' };
    const click = { ...structuredClone(shown), use: action === 'saved' ? 'saved' as const : 'mine' as const,
      covered: action === 'stale gestures' ? ['move'] : shown.covered,
      saved: { ...shown.saved, duration: action === 'stale' ? 2 : shown.saved.duration } };
    const results = await syncOffline([item], actor.id, signal(), () => false, io.started, click);
    if (action === 'different document' || action === 'stale' || action === 'stale gestures') {
      expect(results.get(row.id)?.choice).toEqual(action === 'different document' ? undefined : shown);
      expect(io.decide).not.toHaveBeenCalled();
      expect(io.acknowledge).not.toHaveBeenCalled();
      return;
    }
    expect(results.get(row.id)?.state).toBe('synced');
    const decision = io.decide.mock.calls[0][2];
    expect(decision).toEqual({ clipId: 'c', editId: 'trim', kind: 'timing', initial, mine: comparison.mine,
      covered: comparison.covered,
      saved: comparison.saved, revision: 5, etag: etag(5), use: action, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(io.edits.mock.calls[1][3]).toEqual([decision]);
    expect(io.acknowledge).toHaveBeenCalledWith(expect.anything(), 'fresh', expect.any(AbortSignal));
  });

it.each(['mine', 'saved', 'field', 'later', 'snapshot', 'changed'] as const)(
  'revalidates the current setting and all covered edits before accepting %s', async action => {
    const comparison = { ...move, setting: 'fadeIn', mine: .8, saved: .6, covered: ['again'] } as const;
    const clip = { id: 'c', label: 'Harbor bells', trackId: 't', audioId: 'a', start: 14, duration: 6,
      offset: 0, sourceDuration: 6, gain: 1, fadeIn: .6, fadeOut: 0 };
    const body = { ...doc, project: { ...doc.project, clips: [clip] } };
    send.mockResolvedValueOnce(Response.json(body, { headers: authorized().headers }));
    const snapshot = timeline(body, row.id);
    if (action === 'snapshot') snapshot.clips[0].gain = .5;
    io.edits.mockRejectedValueOnce(Object.assign(new OfflineConflict(), { setting: { comparison, snapshot } }));
    io.decide.mockResolvedValueOnce('fresh');
    const shown = { ...choice, ...comparison };
    const click = { ...shown, setting: action === 'field' ? 'gain' as const : shown.setting,
      covered: action === 'later' ? ['other'] : shown.covered, saved: action === 'changed' ? .4 : shown.saved,
      use: action === 'saved' ? 'saved' as const : 'mine' as const };
    const results = await syncOffline([item], actor.id, signal(), () => false, io.started, click);
    if (action !== 'mine' && action !== 'saved') {
      expect(results.get(row.id)?.choice).toEqual(action === 'snapshot' ? undefined : shown);
      expect(io.decide).not.toHaveBeenCalled();
      expect(io.acknowledge).not.toHaveBeenCalled();
      return;
    }
    expect(results.get(row.id)?.state).toBe('synced');
    const decision = io.decide.mock.calls[0][2];
    expect(decision).toEqual({ clipId: 'c', editId: move.editId, setting: 'fadeIn', mine: .8, saved: .6,
      covered: ['again'], revision: 5, etag: etag(5), use: action, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(io.edits.mock.calls[1][3]).toEqual([decision]);
    expect(io.acknowledge).toHaveBeenCalledWith(expect.anything(), 'fresh', expect.any(AbortSignal));
  });

it('holds a saved setting whose value no longer matches the same revision', async () => {
  const decision = { clipId: 'c', editId: 'gain', setting: 'gain', revision: 5, etag: etag(5),
    saved: .4, mine: .6, use: 'saved', requestId: 'new' };
  io.read.mockResolvedValue({ work, generation: 'next', decisions: [decision] });
  expect((await run()).get('sea')?.state).toBe('pending');
  expect(io.edits).not.toHaveBeenCalled();
  expect(io.acknowledge).not.toHaveBeenCalled();
});

it('rechecks returned positions against the new revision and independent duration before accepting a click', async () => {
  const current = { ...move, saved: 8, savedDuration: 4 };
  for (const stale of [{ revision: 4, etag: etag(4) }, { savedDuration: 3 }]) {
    io.read.mockResolvedValue({ work: pending, generation: 'gen' });
    io.edits.mockRejectedValueOnce(Object.assign(new OfflineConflict(), { move: current }));
    const project = { ...doc.project, clips: [{ id: 'c', label: 'Harbor bells', trackId: 't', audioId: 'a',
      start: 8, duration: 4, offset: 0, sourceDuration: 6, gain: 1, fadeIn: 0, fadeOut: 0 }] };
    send.mockResolvedValueOnce(Response.json({ ...doc, project }, { headers: authorized().headers }));
    const result = await select({ ...choice, ...current, ...stale });
    expect(result.get(row.id)?.choice).toEqual({ ...choice, ...current });
    expect(io.decide).not.toHaveBeenCalled();
    expect(io.acknowledge).not.toHaveBeenCalled();
  }
});

it('persists an independent saved duration when the refreshed move is explicitly confirmed', async () => {
  const current = { ...move, saved: 8, savedDuration: 4 };
  io.read.mockResolvedValue({ work: pending, generation: 'gen' });
  io.edits.mockRejectedValueOnce(Object.assign(new OfflineConflict(), { move: current }));
  io.decide.mockResolvedValueOnce('approved');
  const project = { ...doc.project, clips: [{ id: 'c', label: 'Harbor bells', trackId: 't', audioId: 'a',
    start: 8, duration: 4, offset: 0, sourceDuration: 6, gain: 1, fadeIn: 0, fadeOut: 0 }] };
  send.mockResolvedValueOnce(Response.json({ ...doc, project }, { headers: authorized().headers }));
  const result = await select({ ...choice, ...current });
  expect(result.get(row.id)?.state).toBe('synced');
  expect(io.decide.mock.calls[0][2]).toMatchObject({ saved: 8, savedDuration: 4, mine: move.mine, use: 'mine' });
  expect(io.acknowledge).toHaveBeenCalledWith(expect.anything(), 'approved', expect.any(AbortSignal));
});

it.each(['valid', 'changed scope', 'changed title', 'permission hold'])('rechecks a right-only choice before replay (%s)', async action => {
  const saved = { start: 14, offset: 0, duration: 4 };
  const comparison = { ...move, editId: 'trim', kind: 'timing', rightOnly: true, initial: null, savedTitle: 'New harbor',
    saved, mine: { ...saved, duration: 5 } } as const;
  const clip = { ...saved, id: 'c', label: move.label, trackId: 't', audioId: 'a', sourceDuration: 6,
    gain: 1, fadeIn: 0, fadeOut: 0 };
  const body = { ...doc, project: { ...doc.project, clips: [clip], name: comparison.savedTitle } };
  const shown = { ...choice, ...comparison };
  const click = { ...shown, use: 'mine' as const, savedTitle: action === 'changed title' ? 'Other' : comparison.savedTitle,
    rightOnly: action === 'changed scope' ? undefined : true as const };
  if (action === 'permission hold') {
    io.read.mockResolvedValue({ work, generation: 'gen', decisions: [{ ...click, requestId: 'existing' }] });
    send.mockResolvedValueOnce(authorized('viewer'));
  } else {
    send.mockResolvedValueOnce(Response.json(body, { headers: authorized().headers }));
    io.edits.mockRejectedValueOnce(Object.assign(new OfflineConflict(), {
      timing: { comparison, snapshot: timeline(body, row.id) },
    }));
    io.decide.mockResolvedValueOnce('fresh');
  }
  const results = await syncOffline([item], actor.id, signal(), () => false, io.started, click);
  if (action !== 'valid') {
    expect(results.get(row.id)?.state).toBe(action === 'permission hold' ? 'pending' : 'conflict');
    expect(io.decide).not.toHaveBeenCalled();
    expect(io.acknowledge).not.toHaveBeenCalled();
    if (action === 'permission hold') {
      expect(send).toHaveBeenCalledOnce();
      expect(io.edits).not.toHaveBeenCalled();
    }
    return;
  }
  expect(results.get(row.id)?.state).toBe('synced');
  const decision = io.decide.mock.calls[0][2];
  expect(decision).toMatchObject({ rightOnly: true, use: 'mine', saved, mine: comparison.mine, savedTitle: comparison.savedTitle });
  expect(io.edits.mock.calls[1][3]).toEqual([decision]);
});
