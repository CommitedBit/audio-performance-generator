import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invalidateInspection, resetAccountScope } from './accountScope';
import { requestSession } from './accounts';
import { listProjects, offlineCheck, timeline, type LibraryProject } from './library';
import { type OfflineWork } from './offlineWork';
import { sealPackage } from './packageIntegrity';
import { OfflineConflict } from './offlineEdits';
import { syncOffline } from './offlineSync';

const io = vi.hoisted(() => ({
  has: vi.fn(), lock: vi.fn(), read: vi.fn(), acknowledge: vi.fn(), package: vi.fn(),
  edits: vi.fn(), refresh: vi.fn(), started: vi.fn(),
}));
vi.mock('./downloadLock', () => ({ holdDownload: io.lock }));
vi.mock('./offlineWork', () => ({ hasWork: io.has, readWork: io.read, acknowledgeWork: io.acknowledge }));
vi.mock('./packageStore', () => ({ packageState: io.package }));
vi.mock('./offlineEdits', () => ({ syncEdits: io.edits, OfflineConflict: class extends Error {} }));
vi.mock('./downloads', () => ({ refreshSyncedDownload: io.refresh }));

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
let stored: { current: Awaited<ReturnType<typeof sealPackage>>; attempt?: { token: string } };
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
      stored = { ...stored, ...change(stored) };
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

it('requires the refreshed download to include the revision from the fresh access check', async () => {
  send.mockResolvedValueOnce(authorized('editor', 8));
  io.read.mockResolvedValue({ work: { edits: [], drafts: work.drafts }, generation: 'gen' });
  io.edits.mockResolvedValue(3);
  const results = await run();
  expect(io.refresh.mock.calls[0][2]).toBe(8);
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
  expect(io.edits).toHaveBeenCalledWith(base, work.edits, expect.any(AbortSignal));
  expect(stored.attempt).toEqual({ token: 'sync/gen' });
  expect(io.acknowledge).toHaveBeenCalledWith(base, 'gen', expect.any(AbortSignal));
  expect(io.refresh).toHaveBeenCalledWith(item, stored.current, 6, 'sync/gen', expect.any(AbortSignal));
  expect(report.get('sea')).toEqual({ state: 'synced', timeline: true, drafts: true });
});

it.each(['ungranted','viewer','listener','busy','unavailable','active','no work','offline','expired scope',
  'package','role','account','revision','attempt','moved','missing','altered'])(
  'never uploads from an ineligible or unverified local state (%s)', async fault => {
    if (fault === 'ungranted') item = await list({ ...row, canDownload: false });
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
