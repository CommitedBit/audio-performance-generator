import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from './accounts';
import { resetAccountScope } from './accountScope';
import { loadClipAudio } from '../hooks/useIndexedAudio';
import store from '../store/useProjectStore';
import { createProject, listProjects, openProject, renameProject, saveProject, downloadedIds } from './library';

const actor = { id: 'owner', name: 'Rae', kind: 'full', admin: false };
const row = { id: 'harbor-A', role: 'owner', title: 'Harbor', updatedAt: 12000, revision: 1 } as const;
const doc = { schemaVersion: 1, project: {
  id: row.id, name: row.title, tracks: [{ id: 't', name: 'Sea', type: 'sfx' }],
  clips: [{ id: 'c', trackId: 't', label: 'Call', audioId: 'a', start: 2, offset: .2, duration: .8,
    sourceDuration: 1, gain: .4, fadeIn: 1.2, fadeOut: 0 }],
} };
const tag = (n: number) => '"' + n + '-' + 'a'.repeat(64) + '"';
const response = (body: unknown = doc, role = 'owner', revision = 1) => Response.json(body, {
  headers: { ETag: tag(revision), 'X-Story-Role': role },
});
const signal = () => new AbortController().signal;
const send = vi.fn<typeof fetch>();
const confirm = vi.fn(() => true);
beforeEach(async () => {
  store.setState(store.getInitialState(), true);
  vi.stubGlobal('fetch', send.mockReset());
  vi.stubGlobal('window', { confirm: confirm.mockReset().mockReturnValue(true) });
  send.mockResolvedValueOnce(Response.json(actor));
  await requestSession('GET');
  send.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

it('lists, creates and opens using only the active account on this origin', async () => {
  send.mockResolvedValueOnce(Response.json({ projects: [row] }))
    .mockResolvedValueOnce(Response.json({ title: row.title, id: row.id, role: row.role }, { status: 201 }))
    .mockResolvedValueOnce(response());
  expect(await listProjects(signal())).toEqual([row]);
  expect((await createProject(' Harbor ', signal())).id).toBe(row.id);
  expect(await openProject(row, signal())).toBe(true);
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/projects?view=library', '/api/v1/projects', '/api/v1/projects/harbor-A',
  ]);
  expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toEqual({ title: 'Harbor' });
  for (const [, init] of send.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Story-Account')).toBe('owner');
    expect(headers.has('X-API-Key')).toBe(false);
    expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  }
  const { server, project } = store.getState();
  expect(project).toMatchObject(doc.project);
  expect(server?.clean).toBe(project);
  expect(server).toMatchObject({ id: row.id, revision: 1, role: 'owner', etag: tag(1), accountId: actor.id });
});

it('opens a demoted viewer read-only and requests the recording in the right story', async () => {
  send.mockResolvedValueOnce(response(doc, 'viewer')).mockResolvedValueOnce(new Response('wav'));
  await openProject(row, signal());
  const { project, server, updateClip, moveClip, addClip } = store.getState();
  expect(server?.role).toBe('viewer');
  updateClip('c', { gain: 7 });
  moveClip('c', 17);
  addClip('t', 'new', 3);
  expect(store.getState().project).toBe(project);
  await expect(saveProject(signal())).rejects.toThrow();
  await loadClipAudio(project.clips[0]);
  expect(send.mock.calls[1][0]).toBe('/api/v1/audio/a');
  const headers = new Headers(send.mock.calls[1][1]?.headers);
  expect(headers.get('X-Story-Project')).toBe(row.id);
  expect(headers.get('X-Story-Account')).toBe('owner');
  expect(send).toHaveBeenCalledTimes(2);
});

it('blocks listener timelines and rejects a late account response, even while parsing', async () => {
  await expect(openProject({ ...row, role: 'listener' }, signal())).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  const pending = response();
  vi.spyOn(pending, 'json').mockImplementation(async () => { resetAccountScope(); return doc; });
  send.mockResolvedValueOnce(pending);
  await expect(openProject(row, signal())).rejects.toThrow();
  expect(store.getState().server).toBeUndefined();
});

it.each([
  { ...doc, schemaVersion: 9 },
  { ...doc, project: { ...doc.project, id: 'wrong' } },
  { ...doc, project: { ...doc.project, clips: [...doc.project.clips, ...doc.project.clips] } },
  ...[{ trackId: 'elsewhere' }, { audioId: '../a' }, { duration: 2 }, { gain: -1 }, { blobId: 'x' }].map(
    extra => ({ ...doc, project: { ...doc.project, clips: [{ ...doc.project.clips[0], ...extra }] } })),
])('refuses malformed timelines without replacing the editor %#', async body => {
  const previous = store.getState();
  send.mockResolvedValueOnce(response(body));
  await expect(openProject(row, signal())).rejects.toThrow();
  expect(store.getState()).toBe(previous);
});

it('never overwrites scratch edits without confirmation or when opening is aborted', async () => {
  store.getState().addClip('track-voice', 'take', 1);
  const dirty = store.getState().project;
  confirm.mockReturnValueOnce(false);
  expect(await openProject(row, signal())).toBe(false);
  expect(store.getState().project).toBe(dirty);
  const controller = new AbortController();
  const delayed = response();
  vi.spyOn(delayed, 'json').mockImplementation(async () => { controller.abort(); return doc; });
  send.mockResolvedValueOnce(delayed);
  await expect(openProject(row, controller.signal)).rejects.toThrow();
  expect(store.getState().project).toBe(dirty);
});

it('carries the rename precondition and preserves newer local changes', async () => {
  send.mockResolvedValueOnce(response());
  await openProject(row, signal());
  store.getState().moveClip('c', 4);
  const renamed = { ...row, title: 'Reef', revision: 2 };
  send.mockResolvedValueOnce(response(renamed, 'owner', 2));
  expect(await renameProject(row, 'Reef', signal())).toEqual(renamed);
  expect(send.mock.calls[1][0]).toBe('/api/v1/projects/harbor-A/title');
  expect(new Headers(send.mock.calls[1][1]?.headers).get('If-Match')).toBe(tag(1));
  expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toEqual({
    title: 'Reef', previousTitle: 'Harbor', revision: '1',
  });
  const { server, project } = store.getState();
  expect(project.name).toBe('Reef');
  expect(server?.etag).toBe(tag(2));
  expect(project.clips[0].start).toBe(4);
  expect(server?.clean.clips[0].start).toBe(2);
});

it('does not advance a stale open document when renaming a newer remote revision', async () => {
  send.mockResolvedValueOnce(response());
  await openProject(row, signal());
  send.mockResolvedValueOnce(response({ ...row, revision: 3, title: 'Reef' }, 'owner', 3));
  await renameProject({ ...row, revision: 2 }, 'Reef', signal());
  expect(store.getState().server?.etag).toBe(tag(1));
  expect(new Headers(send.mock.calls[1][1]?.headers).has('If-Match')).toBe(false);
});

it('guards revision-zero track changes during an active title rename', async () => {
  const empty = { ...doc, project: { ...doc.project, clips: [] } };
  const item = { ...row, revision: 0 };
  send.mockResolvedValueOnce(response(empty, 'owner', 0));
  await openProject(item, signal());
  send.mockResolvedValueOnce(new Response(null, { status: 412 }));
  await expect(renameProject(item, 'River', signal())).rejects.toThrow(/changed/);
  expect(new Headers(send.mock.calls[1][1]?.headers).get('If-Match')).toBe(tag(0));
  expect(store.getState().project.name).toBe('Harbor');
});

it('does not acknowledge the wrong revision body or a missing role', async () => {
  send.mockResolvedValueOnce(Response.json(doc, { headers: { ETag: tag(1) } }));
  await expect(openProject(row, signal())).rejects.toThrow();
  send.mockResolvedValueOnce(response());
  await openProject(row, signal());
  const clean = store.getState().project;
  store.getState().moveClip('c', 23);
  send.mockResolvedValueOnce(response(doc, 'owner', 2));
  await expect(saveProject(signal())).rejects.toThrow();
  expect(store.getState().server?.clean).toBe(clean);
  expect(store.getState().project.clips[0].start).toBe(23);
});

it('rejects unsafe or ambiguous library rows before issuing an open', async () => {
  for (const projects of [[{ ...row, id: '../bad' }], [row, row], [{ ...row, role: 'unknown' }],
    [{ ...row, role: 'listener' }], [{ ...row, updatedAt: -10 }], [{ ...row, revision: -1 }]]) {
    send.mockResolvedValueOnce(Response.json({ projects }));
    await expect(listProjects(signal())).rejects.toThrow();
  }
});

it('sends only document fields with the opening tag and keeps newer edits dirty', async () => {
  send.mockResolvedValueOnce(response(doc, 'editor'));
  await openProject(row, signal());
  store.getState().updateClip('c', { gain: .8 });
  const sent = store.getState().project;
  send.mockImplementationOnce(async (_, init) => {
    expect(init?.method).toBe('PUT');
    expect(new Headers(init?.headers).get('If-Match')).toBe(tag(1));
    const saved = JSON.parse(String(init?.body));
    const expected = structuredClone(doc);
    expected.project.clips[0].gain = .8;
    expect(saved).toEqual(expected);
    store.getState().updateClip('c', { gain: .9 });
    return response(saved, 'editor', 2);
  });
  await saveProject(signal());
  expect(store.getState().server?.clean).toBe(sent);
  expect(store.getState().project.clips[0].gain).toBe(.9);
  expect(store.getState().server?.etag).toBe(tag(2));
  send.mockResolvedValueOnce(new Response(null, { status: 412 }));
  await expect(saveProject(signal())).rejects.toThrow(/changed/i);
  expect(store.getState().server?.clean).toBe(sent);
});

it('ignores obsolete opens and closes a superseded save even for the same story', async () => {
  send.mockResolvedValueOnce(response());
  await openProject(row, signal());
  store.getState().moveClip('c', 5);
  send.mockImplementationOnce(async (_, init) => {
    await openProject(row, signal());
    return response(JSON.parse(String(init?.body)), 'owner', 2);
  }).mockResolvedValueOnce(response(doc, 'owner', 3));
  await saveProject(signal());
  expect(store.getState().server?.revision).toBe(3);
  expect(store.getState().project.clips[0].start).toBe(2);
});

it('limits the download index to completed, verified packages for this account', () => {
  const receipt = { accountId: 'owner', projectId: row.id, verified: true, complete: true };
  const grants = [receipt, { ...receipt, projectId: 'guest', accountId: 'other' },
    { ...receipt, projectId: 'partial', complete: false }, { ...receipt, projectId: 'damaged', verified: false }];
  expect([...downloadedIds('owner', grants)]).toEqual([row.id]);
  expect([...downloadedIds('owner', null)]).toEqual([]);
});
