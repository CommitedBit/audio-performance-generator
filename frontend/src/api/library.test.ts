import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from './accounts';
import { startAutosave } from './autosave';
import { resumeEdits, type OnlineJournal } from './onlineJournal';
import { resetAccountScope } from './accountScope';
import { loadClipAudio } from '../hooks/useIndexedAudio';
import store from '../store/useProjectStore';

// Exercise the gateway independently of the device journal and its locks.
vi.mock('./onlineJournal', () => ({ resumeEdits: vi.fn() }));
import {
  copyProject, CopyUnconfirmed, createProject, listProjects, openProject, renameProject, saveProject,
  choosePosition, placeTake, projectAudio, editCheck, offlineCheck, parseVersion,
} from './library';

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

const freshHeaders = { 'Cache-Control': 'no-store', 'X-Story-Account': actor.id, 'X-Story-Checked-At': '100' };

it.each([undefined, false, true])('keeps edit and download checks separate for an Editor grant of %s', async canDownload => {
  const project = { ...row, role: 'editor', canDownload };
  send.mockResolvedValueOnce(Response.json({ projects: [project] }, { headers: freshHeaders }));
  const [item] = await listProjects(signal());
  expect(editCheck(item, actor.id)).toBe(100);
  expect(offlineCheck(item, actor.id)).toBe(canDownload ? 100 : undefined);
  expect(editCheck({ ...item }, actor.id)).toBeUndefined();
  expect(editCheck(item, 'other')).toBeUndefined();
  for (const mutation of [{ canDownload: !canDownload }, { id: 'changed' }, { role: 'owner' }, { revision: 9 }]) {
    Object.assign(item, mutation);
    expect(editCheck(item, actor.id)).toBeUndefined();
    expect(offlineCheck(item, actor.id)).toBeUndefined();
    Object.assign(item, project);
  }
  resetAccountScope();
  expect(editCheck(item, actor.id)).toBeUndefined();
});

it.each(['viewer', 'listener', 'missing time', 'missing actor', 'cacheable', 'future'])(
  'withholds the online edit check for a %s response', async fault => {
    const headers = new Headers(freshHeaders);
    if (fault === 'missing time') headers.delete('X-Story-Checked-At');
    if (fault === 'missing actor') headers.delete('X-Story-Account');
    if (fault === 'cacheable') headers.delete('Cache-Control');
    if (fault === 'future') headers.set('X-Story-Checked-At', String(Date.now() + 60000));
    const project = fault === 'listener' ? { ...row, role: 'listener', revision: null, updatedAt: null } :
      { ...row, role: fault === 'viewer' ? 'viewer' : 'editor' };
    send.mockResolvedValueOnce(Response.json({ projects: [project] }, { headers }));
    const [item] = await listProjects(signal());
    expect(editCheck(item, actor.id)).toBeUndefined();
    expect(offlineCheck(item, actor.id)).toBeUndefined();
  });

it('retires the prior library check before a new list can remove the project', async () => {
  const project = { ...row, role: 'editor', canDownload: true };
  send.mockResolvedValueOnce(Response.json({ projects: [project] }, { headers: freshHeaders }));
  const [item] = await listProjects(signal());
  expect(offlineCheck(item, actor.id)).toBe(100);
  send.mockResolvedValueOnce(Response.json({ projects: [] }, { headers: freshHeaders }));
  const fresh = listProjects(signal());
  expect(offlineCheck(item, actor.id)).toBeUndefined();
  expect(await fresh).toEqual([]);
  expect(editCheck(item, actor.id)).toBeUndefined();
});

it('never publishes an older grant reply after a newer library check', async () => {
  const headers = freshHeaders;
  let finish!: (response: Response) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const old = listProjects(signal());
  send.mockResolvedValueOnce(Response.json({ projects: [{ ...row, role: 'editor' }] }, { headers }));
  const [item] = await listProjects(signal());
  finish(Response.json({ projects: [{ ...row, role: 'editor', canDownload: true }] }, { headers }));
  await expect(old).rejects.toThrow();
  expect(editCheck(item, actor.id)).toBe(100);
  expect(offlineCheck(item, actor.id)).toBeUndefined();
});

it('binds a fresh Owner permission check to the account, row, role and visit for syncing', async () => {
  send.mockResolvedValueOnce(Response.json({ projects: [row] }, { headers: {
    'Cache-Control': 'no-store', 'X-Story-Account': actor.id, 'X-Story-Checked-At': '100',
  } }));
  const [item] = await listProjects(signal());
  expect(offlineCheck(item, actor.id)).toBe(100);
  expect(offlineCheck({ ...item }, actor.id)).toBeUndefined();
  expect(offlineCheck(item, 'other')).toBeUndefined();
  item.role = 'editor';
  expect(offlineCheck(item, actor.id)).toBeUndefined();
  item.role = 'owner';
  resetAccountScope();
  expect(offlineCheck(item, actor.id)).toBeUndefined();
  expect(parseVersion(tag(3))).toEqual({ revision: 3, etag: tag(3) });
});

it.each(['partial', 'range', 'different-account'])('never applies a %s library confirmation', async issue => {
  const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Story-Account': actor.id,
    'X-Story-Checked-At': String(Date.now()) });
  if (issue === 'range') headers.set('Content-Range', 'bytes 0-1/2');
  if (issue === 'different-account') headers.set('X-Story-Account', 'other');
  send.mockResolvedValueOnce(Response.json({ projects: [row] }, { status: issue === 'partial' ? 206 : 200, headers }));
  await expect(listProjects(signal())).rejects.toThrow();
});

it('retires the offline directory on an explicit library denial', async () => {
  const removeItem = vi.fn();
  vi.stubGlobal('localStorage', { removeItem });
  send.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(listProjects(signal())).rejects.toThrow();
  expect(removeItem).toHaveBeenCalledWith('story.offline.library');
});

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
  send.mockResolvedValueOnce(response(doc, 'viewer')).mockResolvedValueOnce(recording('wav'));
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

async function lostReply() {
  send.mockResolvedValueOnce(response());
  await openProject(row, signal());
  const server = store.getState().server!;
  store.getState().moveClip('c', 5);
  const sent = store.getState().project;
  send.mockRejectedValueOnce(new Error('Connection dropped'));
  await expect(saveProject(signal())).rejects.toThrow(/reach/);
  expect(send).toHaveBeenCalledTimes(2);
  const saved = structuredClone(doc);
  saved.project.clips[0].start = 5;
  expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toEqual(saved);
  expect(store.getState().server).toBe(server);
  send.mockClear();
  return { sent, saved, server };
}

it.each([false, true])('recovers the exact lost save without repeating its PUT, newer edits %s', async newer => {
  const { sent, saved } = await lostReply();
  if (newer) store.getState().updateClip('c', { gain: .9 });
  const local = store.getState().project;
  const onSubmit = vi.fn();
  send.mockResolvedValueOnce(response(saved, 'owner', 2));
  await saveProject(signal(), { sent, onSubmit });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]?.method).toBe('GET');
  expect(new Headers(send.mock.calls[0][1]?.headers).get('X-Story-Account')).toBe(actor.id);
  expect(onSubmit).not.toHaveBeenCalled();
  expect(store.getState().server?.clean).toBe(sent);
  expect(store.getState().server?.etag).toBe(tag(2));
  expect(store.getState().project).toBe(local);
  if (newer) {
    send.mockImplementationOnce(async (_, init) => response(JSON.parse(String(init?.body)), 'owner', 3));
    await saveProject(signal());
    expect(new Headers(send.mock.calls[1][1]?.headers).get('If-Match')).toBe(tag(2));
    expect(store.getState().server?.clean).toBe(local);
  }
});

it('retries the latest edit only when the original ETag and original document still match', async () => {
  const { sent } = await lostReply();
  store.getState().moveClip('c', 7);
  const local = store.getState().project;
  const onSubmit = vi.fn();
  send.mockResolvedValueOnce(response()).mockImplementationOnce(async (_, init) => {
    expect(onSubmit.mock.calls[0][0]).toBe(local);
    store.getState().moveClip('c', 9);
    return response(JSON.parse(String(init?.body)), 'owner', 2);
  });
  await saveProject(signal(), { sent, onSubmit });
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PUT']);
  expect(new Headers(send.mock.calls[1][1]?.headers).get('If-Match')).toBe(tag(1));
  expect(JSON.parse(String(send.mock.calls[1][1]?.body)).project.clips[0].start).toBe(7);
  expect(store.getState().server?.clean).toBe(local);
  expect(store.getState().project.clips[0].start).toBe(9);
});

it('keeps the correct pending snapshot across failed checks and a second lost PUT', async () => {
  const { sent, server } = await lostReply();
  store.getState().moveClip('c', 8);
  const local = store.getState().project;
  const onSubmit = vi.fn();
  send.mockRejectedValueOnce(new Error('No connection'));
  await expect(saveProject(signal(), { sent, onSubmit })).rejects.toThrow();
  expect(onSubmit).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(response()).mockRejectedValueOnce(new Error('Second reply lost'));
  await expect(saveProject(signal(), { sent, onSubmit })).rejects.toThrow();
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit.mock.calls[0][0]).toBe(local);
  expect(store.getState().server).toBe(server);
  expect(store.getState().project).toBe(local);
  send.mockResolvedValueOnce(response(JSON.parse(String(send.mock.calls[2][1]?.body)), 'owner', 2));
  await saveProject(signal(), { sent: local, onSubmit });
  expect(store.getState().server?.clean).toBe(local);
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'PUT', 'GET']);
});

it('never retries a changed base, wrong role, different project or merely similar acknowledgment', async () => {
  const { sent, saved, server } = await lostReply();
  store.getState().moveClip('c', 6);
  const local = store.getState().project;
  const newer = structuredClone(saved);
  newer.project.clips[0].start = 6;
  const responses = [
    response(newer, 'owner', 2), response(saved, 'owner', 3), response(saved, 'editor', 2),
    response(doc, 'editor'), response(doc, 'viewer'), response(saved, 'owner', 1),
    response({ ...saved, project: { ...saved.project, id: 'other' } }, 'owner', 2),
    response({ ...saved, extra: true }, 'owner', 2),
    response({ ...saved, project: { ...saved.project, extra: true } }, 'owner', 2),
    response({ ...saved, project: { ...saved.project, tracks: [{ ...saved.project.tracks[0], extra: true }] } }, 'owner', 2),
    Response.json(doc, { headers: { ETag: tag(1).replaceAll('a', 'b'), 'X-Story-Role': 'owner' } }),
  ];
  const onSubmit = vi.fn();
  for (const value of responses) {
    send.mockResolvedValueOnce(value);
    await expect(saveProject(signal(), { sent, onSubmit })).rejects.toThrow();
    expect(store.getState().server).toBe(server);
    expect(store.getState().project).toBe(local);
  }
  expect(onSubmit).not.toHaveBeenCalled();
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(responses.map(() => 'GET'));
});

it.each([true, false])('discards a late retry check after reopening the same ID, committed %s', async saved => {
  const pending = await lostReply();
  const replacement = { ...pending.server };
  const value = saved ? response(pending.saved, 'owner', 2) : response();
  vi.spyOn(value, 'json').mockImplementation(async () => {
    store.setState({ server: replacement });
    return saved ? pending.saved : doc;
  });
  send.mockResolvedValueOnce(value);
  const onSubmit = vi.fn();
  await saveProject(signal(), { sent: pending.sent, onSubmit });
  expect(store.getState().server).toBe(replacement);
  expect(onSubmit).not.toHaveBeenCalled();
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
});

it('stops between the retry check and a new PUT if account scope expires', async () => {
  const { sent, server } = await lostReply();
  send.mockResolvedValueOnce(response());
  await expect(saveProject(signal(), { sent, onSubmit: () => resetAccountScope() })).rejects.toThrow();
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
  expect(store.getState().server).toBe(server);
  expect(store.getState().project).toBe(sent);
});

it('blocks reopening and renaming a project during its save', async () => {
  const { sent } = await lostReply();
  store.setState({ saving: true });
  await expect(openProject(row, signal())).rejects.toThrow(/sav/i);
  await expect(renameProject(row, 'New name', signal())).rejects.toThrow(/sav/i);
  expect(send).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(store.getState().project).toBe(sent);
});

it.each([false, true])('allows an outgoing acknowledgment during confirmed switch unless local edits follow %s', async edit => {
  const { sent, server } = await lostReply();
  store.setState({ saving: true });
  const item = { ...row, id: 'other' };
  send.mockImplementationOnce(async () => {
    store.setState({ saving: false, server: { ...server, clean: sent, revision: 2, etag: tag(2) } });
    if (edit) store.getState().moveClip('c', 10);
    return response({ ...doc, project: { ...doc.project, id: item.id } });
  });
  expect(await openProject(item, signal())).toBe(!edit);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/save.*finish/i));
  expect(store.getState().server?.id).toBe(edit ? row.id : item.id);
  if (edit) expect(store.getState().project.clips[0].start).toBe(10);
});

it('protects the lost save from a rename even after refreshing the library', async () => {
  const { sent, saved, server } = await lostReply();
  const saveError = { message: 'Save failed', retry: vi.fn() };
  store.setState({ saveError });
  for (const revision of [1, 2]) {
    await expect(renameProject({ ...row, revision }, 'Reef', signal())).rejects.toThrow(/retry/i);
  }
  expect(send).not.toHaveBeenCalled();
  expect(store.getState().server).toBe(server);
  expect(store.getState().saveError).toBe(saveError);

  const other = { ...row, id: 'other' };
  send.mockResolvedValueOnce(response({ ...other, title: 'Bay', revision: 2 }, 'owner', 2));
  await renameProject(other, 'Bay', signal());
  expect(store.getState().server).toBe(server);
  send.mockResolvedValueOnce(response(saved, 'owner', 2));
  await saveProject(signal(), { sent });
  expect(store.getState().server?.clean).toBe(sent);
});

it('preserves edits made after a rename started and checks the returned title and revision', async () => {
  send.mockResolvedValueOnce(response());
  await openProject(row, signal());
  const before = store.getState().server;
  const renamed = { ...row, title: 'Reef', revision: 2 };
  for (const wrong of [{ ...renamed, title: 'Unrelated' }, { ...renamed, revision: 3 }]) {
    send.mockResolvedValueOnce(response(wrong, 'owner', wrong.revision));
    await expect(renameProject(row, 'Reef', signal())).rejects.toThrow();
    expect(store.getState().server).toBe(before);
  }
  send.mockImplementationOnce(async () => {
    store.getState().moveClip('c', 9);
    store.setState({ saving: true });
    return response(renamed, 'owner', 2);
  });
  await renameProject(row, 'Reef', signal());
  const { server, project } = store.getState();
  expect(project.name).toBe('Reef');
  expect(project.clips[0].start).toBe(9);
  expect(server?.clean.clips[0].start).toBe(2);
  expect(server?.etag).toBe(tag(2));
  expect(server?.clean).not.toBe(project);
});

it('ignores an obsolete rename when a newer timeline save has already won', async () => {
  send.mockResolvedValueOnce(response());
  await openProject(row, signal());
  send.mockImplementationOnce(async () => {
    store.getState().moveClip('c', 11);
    await saveProject(signal());
    return response({ ...row, title: 'Reef', revision: 2 }, 'owner', 2);
  }).mockImplementationOnce(async (_, init) => response(JSON.parse(String(init?.body)), 'owner', 2));
  await renameProject(row, 'Reef', signal());
  const { server, project } = store.getState();
  expect(project.name).toBe(row.title);
  expect(project.clips[0].start).toBe(11);
  expect(server?.clean).toBe(project);
});

it('rejects a different saving role or a retry for another story without losing the local edit', async () => {
  const { sent, saved, server } = await lostReply();
  await expect(saveProject(signal(), { sent: { ...sent, id: 'other' } })).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(response(saved, 'editor', 2));
  await expect(saveProject(signal())).rejects.toThrow();
  expect(store.getState().server).toBe(server);
  expect(store.getState().project).toBe(sent);
});

it.each([
  { status: 202, etag: tag(2) },
  { status: 200, etag: tag(2).replace('2-', '02-') },
])('does not acknowledge an unconfirmed retry response %#', async ({ status, etag }) => {
  const { sent, saved, server } = await lostReply();
  send.mockResolvedValueOnce(Response.json(saved, { status, headers: { ETag: etag, 'X-Story-Role': 'owner' } }));
  await expect(saveProject(signal(), { sent })).rejects.toThrow();
  expect(store.getState().server).toBe(server);
  expect(store.getState().project).toBe(sent);
  expect(send).toHaveBeenCalledTimes(1);
});

it('does not apply a same-story reopen overtaken by an outgoing save', async () => {
  const { server, sent } = await lostReply();
  send.mockImplementationOnce(async () => {
    store.setState({ saving: true });
    return response();
  });
  expect(await openProject(row, signal())).toBe(false);
  store.setState({ saving: false });
  send.mockImplementationOnce(async () => {
    store.setState({ server: { ...server, clean: sent, revision: 2, etag: tag(2) } });
    return response();
  });
  expect(await openProject(row, signal())).toBe(false);
  expect(store.getState().project).toBe(sent);
  expect(store.getState().server?.clean).toBe(sent);
});

async function openedRecording() {
  send.mockResolvedValueOnce(response());
  await openProject(row, signal());
  return store.getState().project.clips[0];
}

function recording(body: string, hash?: string, type = 'audio/wav') {
  const headers = new Headers({ 'Content-Type': type });
  if (hash !== undefined) headers.set('X-Story-Audio-SHA256', hash);
  return new Response(body, { headers });
}

it.each([[403, 'access'], [404, 'unavailable'], [422, 'damaged'], [503, 'unavailable'], [206, 'damaged']] as const)(
  'classifies recording response %i without exposing server data', async (status, reason) => {
    const clip = await openedRecording();
    send.mockResolvedValueOnce(new Response('private sentinel', { status }));
    await expect(loadClipAudio(clip)).rejects.toMatchObject({ reason });
    expect(store.getState().project.clips).toEqual([clip]);
  });

it('validates the delivered bytes, media type and hash and permits exact repair', async () => {
  const clip = await openedRecording();
  const hash = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  for (const item of [recording('abc', 'not-a-hash'), recording('xyz', hash), recording(''),
    recording('abc', hash, 'text/html'), recording('abc', ''), recording('abc', hash + '0')]) {
    send.mockResolvedValueOnce(item);
    await expect(loadClipAudio(clip)).rejects.toMatchObject({ reason: 'damaged' });
  }
  send.mockResolvedValueOnce(recording('abc', hash));
  expect(await (await loadClipAudio(clip)).text()).toBe('abc');
  send.mockResolvedValueOnce(recording('legacy', undefined, 'audio/mpeg'));
  expect(await (await loadClipAudio(clip)).text()).toBe('legacy');
});

it('discards recording bytes if the account changes or Stop arrives during validation', async () => {
  const clip = await openedRecording();
  const hash = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  for (const cause of ['stop', 'account']) {
    const ctrl = new AbortController();
    const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async () => {
      if (cause === 'account') resetAccountScope();
      else ctrl.abort();
      return Uint8Array.from(hash.match(/../g)!, hex => parseInt(hex, 16)).buffer;
    });
    try {
      send.mockResolvedValueOnce(recording('abc', hash));
      await expect(loadClipAudio(clip, ctrl.signal)).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      spy.mockRestore();
    }
  }
});

const writer = { ...row, role: 'editor', canCopy: true } as const;
function copyReply(init?: RequestInit, fault = '') {
  const { id, title } = JSON.parse(String(init?.body));
  const project = { ...doc.project, id: fault === 'id' ? row.id : id, name: fault === 'title' ? row.title : title };
  if (fault === 'content') project.clips = [{ ...doc.project.clips[0], audioId: 'other' }];
  return Response.json({ ...doc, project }, {
    status: fault === 'status' ? 200 : 201,
    headers: { ETag: tag(fault === 'tag' ? 2 : 1), 'X-Story-Role': fault === 'role' ? 'editor' : 'owner',
      'X-Story-Updated-At': fault === 'date' ? '9e99' : fault === 'range' ? '8640000000000001' : '12345' },
  });
}

it.each([row, writer])('copies the exact saved timeline privately as $role without changing Editor', async item => {
  const before = store.getState();
  send.mockResolvedValueOnce(response(doc, item.role)).mockImplementationOnce(async (_, init) => copyReply(init));
  const result = await copyProject(item, '   Jetty   ', signal());
  expect(result).toEqual({ id: expect.stringMatching(/^[\da-f-]{36}$/), title: 'Jetty', role: 'owner',
    updatedAt: 12345, revision: 1 });
  expect(send.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
    ['/api/v1/projects/harbor-A', 'GET'], ['/api/v1/projects/harbor-A/copy', 'POST'],
  ]);
  const init = send.mock.calls[1][1];
  expect(JSON.parse(String(init?.body))).toEqual({ id: result.id, title: result.title });
  expect(new Headers(init?.headers).get('If-Match')).toBe(tag(1));
  expect(new Headers(init?.headers).get('X-Story-Account')).toBe(actor.id);
  expect(store.getState()).toBe(before);
});

it('rejects a malformed copy grant and cannot promote a guest or a reader', async () => {
  send.mockResolvedValueOnce(Response.json({ projects: [writer] }))
    .mockResolvedValueOnce(Response.json({ projects: [{ ...writer, canCopy: 'yes' }] }));
  expect(await listProjects(signal())).toEqual([writer]);
  await expect(listProjects(signal())).rejects.toThrow();
  send.mockClear();
  await expect(copyProject({ ...writer, canCopy: false }, 'J', signal())).rejects.toThrow();
  await expect(copyProject({ ...writer, role: 'viewer' }, 'J', signal())).rejects.toThrow();
  await expect(copyProject(row, ' ', signal())).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  send.mockResolvedValueOnce(Response.json({ ...actor, kind: 'guest' }));
  await requestSession('GET');
  await expect(copyProject(writer, 'J', signal())).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(['role', 'revision', 'name', 'session', 'edits', 'save', 'etag'])(
  'blocks the copy before POST if the source changed during review (%s)', async fault => {
    // The library alone must detect a revision bump, even if the Editor
    // has no open document whose tag could catch the change.
    if (fault !== 'revision') {
      send.mockResolvedValueOnce(response());
      await openProject(row, signal());
    }
    send.mockClear().mockImplementationOnce(async () => {
      if (fault === 'session') resetAccountScope();
      if (fault === 'edits') store.setState({ project: { ...store.getState().project, clips: [] } });
      if (fault === 'save') store.setState({ saving: true });
      const fresh = response(fault === 'name' ? { ...doc, project: { ...doc.project, name: 'New' } } : doc,
        fault === 'role' ? 'editor' : 'owner', fault === 'revision' ? 2 : 1);
      if (fault === 'etag') fresh.headers.set('ETag', tag(1).replaceAll('a', 'b'));
      return fresh;
    });
    await expect(copyProject(row, 'Jetty', signal())).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it.each(['status', 'role', 'tag', 'date', 'range', 'id', 'title', 'content', 'network', 'session', 'unavailable'])(
  'reports an unconfirmed copy without retrying an uncertain write (%s)', async fault => {
    send.mockResolvedValueOnce(response()).mockImplementationOnce(async (_, init) => {
      if (fault === 'network') throw new Error('lost response');
      if (fault === 'unavailable') return new Response('', { status: 503 });
      const reply = copyReply(init, fault);
      if (fault === 'session') vi.spyOn(reply, 'json').mockImplementation(async () => {
        resetAccountScope();
        return copyReply(init).json();
      });
      return reply;
    });
    await expect(copyProject(row, 'Jetty', signal())).rejects.toBeInstanceOf(CopyUnconfirmed);
    expect(send).toHaveBeenCalledTimes(2);
  },
);

it.each([[400, /recordings/], [403, /access/], [412, /changed/]] as const)(
  'reports a rejected copy (%i) without offering a retry', async (status, message) => {
    send.mockResolvedValueOnce(response()).mockResolvedValueOnce(new Response('private', { status }));
    await expect(copyProject(row, 'Jetty', signal())).rejects.toThrow(message);
    expect(send).toHaveBeenCalledTimes(2);
  },
);

const take = { audioId: 'take-7', kind: 'sfx', duration: 3, finishedAt: 1700000000 } as const;
const takeClip = { id: 'placed', audioId: take.audioId, trackId: 't', label: 'Original words',
  start: 2.8, offset: 0, duration: 3, sourceDuration: 3, gain: 1, fadeIn: 0, fadeOut: 0 };
function placed() {
  return { schemaVersion: 1, project: { ...doc.project,
    clips: [{ ...doc.project.clips[0] }, { ...takeClip }] } };
}
async function prepareTake(role = 'owner') {
  send.mockResolvedValueOnce(response(doc, role));
  await openProject(row, signal());
  send.mockClear();
  return store.getState().project;
}
const place = (visit = signal(), retry = false) => placeTake(row.id, actor.id, take, visit, retry);

it('commits the exact placement once without autosaving, cached audio or resetting the draft visit', async () => {
  const old = await prepareTake();
  let finish!: (value: Response) => void;
  send.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const pending = place();
  expect(store.getState().server?.placement?.phase).toBe('pending');
  expect(store.getState().project).toBe(old);
  store.getState().moveClip('c', 8);
  store.getState().addClip('t', 'other', 2);
  expect(store.getState().project).toBe(old);
  await place();
  await place(signal(), true);
  await expect(renameProject(row, 'Other', signal())).rejects.toThrow(/placement/i);
  expect(send).toHaveBeenCalledOnce();
  const [url, init] = send.mock.calls[0];
  expect(url).toBe('/api/v1/projects/harbor-A/takes/take-7/place');
  expect(init).toMatchObject({ method: 'POST', body: '{}', credentials: 'same-origin', mode: 'same-origin',
    redirect: 'error', cache: 'no-store' });
  const headers = new Headers(init?.headers);
  expect(headers.get('X-Story-Account')).toBe(actor.id);
  expect(headers.get('X-Story-Project')).toBe(row.id);
  expect(headers.get('If-Match')).toBe(tag(1));
  expect(headers.has('X-API-Key')).toBe(false);
  finish(response(placed(), 'owner', 2));
  await pending;
  const { server, project } = store.getState();
  expect(project.tracks).toBe(old.tracks);
  expect(project.clips[0]).toBe(old.clips[0]);
  expect(project.clips[1]).toEqual({ ...takeClip, projectId: row.id, blobId: row.id + ':take-7' });
  expect(server?.clean).toBe(project);
  expect(server).toMatchObject({ revision: 2, etag: tag(2), placement: { phase: 'done' } });
  await place();
  expect(send).toHaveBeenCalledOnce();
});

it('retries only an uncertain action with the same take and precondition', async () => {
  const old = await prepareTake('editor');
  send.mockRejectedValueOnce(new Error('private path')).mockResolvedValueOnce(response(placed(), 'editor', 2));
  await place(signal(), true);
  expect(send).not.toHaveBeenCalled();
  await place();
  expect(store.getState().project).toBe(old);
  expect(store.getState().server?.placement?.phase).toBe('retry');
  await place();
  await placeTake(row.id, actor.id, { ...take, audioId: 'other' }, signal(), true);
  expect(send).toHaveBeenCalledOnce();
  await place(signal(), true);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toBe(send.mock.calls[0][0]);
  expect(new Headers(send.mock.calls[1][1]?.headers).get('If-Match')).toBe(tag(1));
  expect(store.getState().project.clips).toHaveLength(2);
  expect(store.getState().server?.placement?.phase).toBe('done');
});

it.each(['viewer', 'dirty', 'saving', 'failed', 'visit', 'project', 'author', 'path', 'track'] as const)(
  'does not submit placement for %s', async reason => {
    await prepareTake(reason === 'viewer' ? 'viewer' : 'owner');
    const visit = new AbortController();
    if (reason === 'dirty') store.getState().moveClip('c', 5);
    if (reason === 'saving') store.setState({ saving: true });
    if (reason === 'failed') store.setState({ saveError: { message: 'retry', retry: vi.fn() } });
    if (reason === 'visit') visit.abort();
    const selection = reason === 'path' ? { ...take, audioId: '../other' } :
      reason === 'track' ? { ...take, kind: 'speech' as const } : take;
    await placeTake(reason === 'project' ? 'other' : row.id, reason === 'author' ? 'other' : actor.id,
      selection, visit.signal);
    expect(send).not.toHaveBeenCalled();
  });

it.each(['account', 'reopen', 'role', 'abort', 'edit'] as const)(
  'drops placement after a competing %s during body reading', async action => {
    const old = await prepareTake();
    const visit = new AbortController();
    const reply = response();
    reply.json = async () => {
      if (action === 'account') resetAccountScope();
      if (action === 'reopen') await prepareTake();
      // A role refresh can replace only the authorization while leaving
      // the open timeline object untouched.
      if (action === 'role') store.setState({ server: { ...store.getState().server!, role: 'viewer', placement: undefined } });
      if (action === 'abort') visit.abort();
      if (action === 'edit') store.setState({ project: { ...old, name: 'Other' } });
      return placed();
    };
    reply.headers.set('ETag', tag(2));
    send.mockResolvedValueOnce(reply);
    await place(visit.signal);
    expect(store.getState().project.clips).toHaveLength(1);
    if (action === 'edit') expect(store.getState().project.name).toBe('Other');
    if (action === 'role') expect(store.getState().server?.role).toBe('viewer');
    expect(store.getState().server?.placement?.phase).not.toBe('pending');
  });

it.each([[403, 'denied'], [412, 'changed'], [409, 'changed'], [400, 'failed'], [503, 'retry']] as const)(
  'keeps placement private and reports HTTP %i', async (code, phase) => {
    const old = await prepareTake();
    send.mockResolvedValueOnce(new Response('private path', { status: code }));
    await place();
    expect(store.getState().server?.placement?.phase).toBe(phase);
    expect(store.getState().project).toBe(old);
    expect(send).toHaveBeenCalledOnce();
  });

it.each(['revision', 'role', 'prior', 'extra', 'wrong', 'start', 'length', 'gain', 'tracks', 'unreadable'] as const)(
  'rejects an inconsistent placement response for %s', async reason => {
    const old = await prepareTake();
    const body = placed();
    const clips = body.project.clips;
    if (reason === 'prior') clips[0].start = 1;
    if (reason === 'extra') clips.push({ ...takeClip, id: 'second' });
    if (reason === 'wrong') clips[1].audioId = 'other';
    if (reason === 'start') clips[1].start = 1;
    if (reason === 'length') clips[1].duration = 2;
    if (reason === 'gain') clips[1].gain = 2;
    if (reason === 'tracks') body.project.tracks = [{ ...doc.project.tracks[0], name: 'Changed' }];
    send.mockResolvedValueOnce(response(reason === 'unreadable' ? {} : body,
      reason === 'role' ? 'viewer' : 'owner', reason === 'revision' ? 1 : 2));
    await place();
    expect(store.getState().project).toBe(old);
    expect(store.getState().server?.placement?.phase).not.toBe('done');
    expect(store.getState().server?.revision).toBe(1);
  });

it('clears discarded identities on a fresh open with the same project and clip IDs', async () => {
  send.mockResolvedValueOnce(response()).mockResolvedValueOnce(response());
  await openProject(row, signal());
  store.getState().moveClip('c', 17);
  const [old] = store.getState().pendingEdits;
  await openProject(row, signal());
  expect(store.getState().pendingEdits).toEqual([]);
  store.getState().moveClip('c', 17);
  expect(store.getState().pendingEdits[0].editId).not.toBe(old.editId);
});

async function openEdits() {
  const initial = response();
  initial.headers.set('X-Story-Edits', '1');
  send.mockResolvedValueOnce(initial);
  await openProject(row, signal());
}

function receipt(id: string, patch: Partial<typeof doc.project.clips[number]>, revision = 2) {
  const reply = response({ ...doc, project: { ...doc.project, clips: [{ ...doc.project.clips[0], ...patch }] } },
    'owner', revision);
  reply.headers.set('X-Story-Edit-Id', id);
  reply.headers.set('X-Story-Edit-Revision', String(revision));
  return reply;
}

it('retries the same move after a lost edit reply, then sends a queued trim with its original base', async () => {
  await openEdits();
  store.getState().moveClip('c', 14);
  const sent = store.getState().project;
  const [move] = store.getState().pendingEdits;
  send.mockRejectedValueOnce(new Error('lost'));
  await expect(saveProject(signal())).rejects.toThrow();
  store.getState().updateClip('c', { start: 14, offset: .2, duration: .6 });
  const trim = store.getState().pendingEdits[1];
  send.mockResolvedValueOnce(receipt(move.editId, { start: 14 }));
  await saveProject(signal(), { sent });
  expect(store.getState().pendingEdits).toEqual([trim]);
  expect(store.getState().server?.clean.clips[0].duration).toBe(.8);
  expect(store.getState().project.clips[0].duration).toBe(.6);
  send.mockResolvedValueOnce(receipt(trim.editId, { start: 14, duration: .6 }, 3));
  await saveProject(signal());
  expect(send).toHaveBeenCalledTimes(4);
  expect(send.mock.calls[2][1]?.body).toBe(send.mock.calls[1][1]?.body);
  for (const [index, edit] of [move, move, trim].entries()) {
    const [url, init] = send.mock.calls[index + 1];
    const headers = new Headers(init?.headers);
    expect(url).toBe('/api/v1/projects/harbor-A/edits');
    expect(init?.method).toBe('POST');
    expect(headers.get('If-Match')).toBe(tag(index === 2 ? 2 : 1));
    expect(headers.get('X-Story-Account')).toBe(actor.id);
    expect(headers.get('X-Story-Project')).toBe(row.id);
    expect(JSON.parse(String(init?.body))).toEqual(edit);
    expect(edit.baseRevision).toBe(1);
  }
  expect(store.getState().pendingEdits).toEqual([]);
  expect(store.getState().server?.clean).toBe(store.getState().project);
});

it.each(['id', 'receipt', 'latest', 'body', 'denied'])('keeps edits pending on invalid %s confirmation', async fault => {
  await openEdits();
  store.getState().moveClip('c', 14);
  const { server, pendingEdits } = store.getState();
  const reply = receipt(pendingEdits[0].editId, { start: fault === 'body' ? 15 : 14 });
  if (fault === 'id') reply.headers.set('X-Story-Edit-Id', 'another');
  if (fault === 'receipt') reply.headers.set('X-Story-Edit-Revision', '3');
  if (fault === 'latest') reply.headers.set('ETag', tag(3));
  send.mockResolvedValueOnce(fault === 'denied' ? new Response(null, { status: 403 }) : reply);
  await expect(saveProject(signal())).rejects.toThrow();
  expect(store.getState().server).toBe(server);
  expect(store.getState().pendingEdits).toEqual(pendingEdits);
  expect(send.mock.calls[1][1]?.method).toBe('POST');
});

it('drains independent changes even when the final values match the clean clip', async () => {
  await openEdits();
  store.getState().updateClip('c', { gain: .6, fadeIn: .3, fadeOut: .2 });
  store.getState().updateClip('c', { gain: .4, fadeIn: 1.2, fadeOut: 0 });
  const { pendingEdits, project } = store.getState();
  const values = {};
  for (const [index, edit] of pendingEdits.entries()) {
    Object.assign(values, { [edit.kind]: edit.after });
    send.mockResolvedValueOnce(receipt(edit.editId, values, index + 2));
    await saveProject(signal());
    expect(store.getState().pendingEdits.length).toBe(5 - index);
    expect(store.getState().server?.clean === project).toBe(index === 5);
  }
  expect(send).toHaveBeenCalledTimes(7);
});

it('uses the stored left handle offset to reconstruct duration and start for a queued edit', async () => {
  await openEdits();
  store.getState().updateClip('c', { start: 2.1, offset: .2 + .1, duration: .8 - .1 });
  store.getState().moveClip('c', 6);
  const [trim, move] = store.getState().pendingEdits;
  if (trim.kind !== 'trimStart') throw new Error('Expected a left trim');
  const duration = .8 - (trim.after - trim.before);
  send.mockResolvedValueOnce(receipt(trim.editId, { start: 2.1, offset: .2 + .1, duration }));
  await saveProject(signal());
  send.mockResolvedValueOnce(receipt(move.editId, { start: 6, offset: .2 + .1, duration }, 3));
  await saveProject(signal());
  expect(store.getState().project.clips[0].duration).toBe(duration);
  expect(store.getState().server?.clean).toBe(store.getState().project);
  expect(send.mock.calls[1][1]?.method).toBe('POST');
});

it('keeps two more edits pending when an earlier receipt happens to match the final move', async () => {
  await openEdits();
  const { moveClip } = store.getState();
  moveClip('c', 4);
  const first = store.getState().pendingEdits[0];
  send.mockResolvedValueOnce(receipt(first.editId, { start: 4 }));
  const saving = saveProject(signal());
  moveClip('c', 2);
  moveClip('c', 4);
  await saving;
  expect(store.getState().server?.clean).not.toBe(store.getState().project);
  expect(store.getState().pendingEdits.map(e => e.after)).toEqual([2, 4]);
});

const firstClip = { ...doc.project.clips[0], start: 10, duration: 6, offset: 1.25, sourceDuration: 9 };
const otherClip = { ...firstClip, id: 'other', start: 25, label: 'Waves' };
type Fields = Partial<typeof firstClip>;

function mergedStory(revision: number, clip: Fields, second: Fields = {}) {
  return response({ ...doc, project: { ...doc.project,
    clips: [{ ...firstClip, ...clip }, { ...otherClip, ...second }] } }, 'owner', revision);
}

async function merging() {
  const initial = mergedStory(1, {});
  for (const flag of ['Live', 'Edits', 'Merge']) initial.headers.set('X-Story-' + flag, '1');
  send.mockResolvedValueOnce(initial);
  expect(await openProject(row, signal())).toBe(true);
}

function merged(clip: Fields, second: Fields = {}, revision = 3) {
  const reply = mergedStory(revision, clip, second);
  reply.headers.set('X-Story-Base', store.getState().server!.etag);
  reply.headers.set('X-Story-Edit-Id', store.getState().pendingEdits[0].editId);
  reply.headers.set('X-Story-Edit-Revision', String(revision));
  return reply;
}

function checkSubmission(index: number, base: number) {
  const [url, init] = send.mock.calls[index];
  expect(url).toBe('/api/v1/projects/harbor-A/edits');
  expect(init?.method).toBe('POST');
  const headers = new Headers(init?.headers);
  expect(headers.get('X-Story-Base')).toBe(tag(base));
  expect(headers.has('If-Match')).toBe(false);
  expect(headers.get('X-Story-Account')).toBe(actor.id);
  expect(headers.get('X-Story-Project')).toBe(row.id);
  return JSON.parse(String(init?.body));
}

it.each(['move', 'trimEnd'])('accepts a merged %s after the complementary edit, with no second submission', async kind => {
  await merging();
  if (kind === 'move') store.getState().moveClip('c', 14);
  else store.getState().updateClip('c', { start: 10, offset: 1.25, duration: 5 });
  const [edit] = store.getState().pendingEdits;
  store.setState({ selectedClipId: 'c', playing: true });
  send.mockResolvedValueOnce(merged({ start: 14, duration: 5 }));
  await saveProject(signal());
  expect(checkSubmission(1, 1)).toEqual(edit);
  expect(edit).toMatchObject({ kind, baseRevision: 1 });
  expect(send).toHaveBeenCalledTimes(2);
  expect(confirm).not.toHaveBeenCalled();
  const state = store.getState();
  expect(state.pendingEdits).toEqual([]);
  expect(state.server?.revision).toBe(3);
  expect(state.server?.etag).toBe(tag(3));
  expect(state.server?.clean).toBe(state.project);
  expect(state.project.clips[0]).toMatchObject({ ...firstClip, start: 14, duration: 5 });
  expect(state.selectedClipId).toBe('c');
  expect(state.playing).toBe(false);
});

it('sends the exact same base and edit after a lost merged reply and keeps a later change', async () => {
  await merging();
  store.getState().moveClip('c', 14);
  const sent = store.getState().project;
  send.mockRejectedValueOnce(new Error('lost'));
  await expect(saveProject(signal())).rejects.toThrow();
  send.mockResolvedValueOnce(merged({ start: 14, duration: 5 }));
  const retry = saveProject(signal(), { sent });
  store.getState().updateClip('c', { gain: .75 });
  const gain = store.getState().pendingEdits[1];
  await retry;
  expect(checkSubmission(2, 1)).toEqual(checkSubmission(1, 1));
  expect(store.getState().pendingEdits[0]).toBe(gain);
  expect(store.getState().server?.clean.clips[0]).toMatchObject({ gain: .4, start: 14, duration: 5 });
  expect(store.getState().project.clips[0]).toMatchObject({ gain: .75, start: 14, duration: 5 });
  send.mockResolvedValueOnce(merged({ gain: .75, start: 14, duration: 5 }, {}, 4));
  await saveProject(signal());
  expect(checkSubmission(3, 3)).toEqual(gain);
  expect(gain.baseRevision).toBe(1);
  expect(store.getState().server?.clean).toBe(store.getState().project);
});

it('keeps opposite changes to two clips on the same track when a move is queued twice', async () => {
  await merging();
  store.getState().moveClip('c', 14);
  store.getState().moveClip('c', 18);
  const second = store.getState().pendingEdits[1];
  const remote = { start: 30, offset: 1.5, duration: 4, gain: .7 };
  send.mockResolvedValueOnce(merged({ start: 14 }, remote, 6));
  await saveProject(signal());
  const state = store.getState();
  expect(state.project.clips[1]).toMatchObject({ ...otherClip, ...remote });
  expect(state.project.clips[0].start).toBe(18);
  expect(state.server?.clean.clips[0].start).toBe(14);
  expect(state.pendingEdits).toEqual([second]);
  send.mockResolvedValueOnce(merged({ start: 18 }, remote, 7));
  await saveProject(signal());
  expect(checkSubmission(2, 6)).toEqual(second);
  expect(store.getState().server?.clean).toBe(store.getState().project);
});

it.each(['base', 'missing base', 'wrong edit', 'older receipt', 'next', 'stale', 'role', 'field',
  'offset', 'name', 'audio', 'track', 'label', 'source', 'extra', 'order', 'permission', 'conflict'])(
  'preserves the queue when a merged confirmation fails validation for %s', async fault => {
    await merging();
    store.getState().moveClip('c', 14);
    const before = store.getState();
    const reply = merged({ start: 14, duration: 5 });
    const body = await reply.json();
    const head = reply.headers;
    if (fault === 'base') head.set('X-Story-Base', tag(2));
    if (fault === 'missing base') head.delete('X-Story-Base');
    if (fault === 'wrong edit') head.set('X-Story-Edit-Id', 'different');
    if (fault === 'older receipt') head.set('X-Story-Edit-Revision', '2');
    if (fault === 'next' || fault === 'stale') {
      const revision = fault === 'next' ? 2 : 1;
      head.set('X-Story-Edit-Revision', String(revision));
      head.set('ETag', tag(revision));
    }
    if (fault === 'role') head.set('X-Story-Role', 'editor');
    if (fault === 'field') body.project.clips[0].start = 19;
    if (fault === 'offset') body.project.clips[0].offset = 1;
    if (fault === 'name') body.project.name = 'Unexpected';
    if (fault === 'audio') body.project.clips[1].audioId = 'replacement';
    if (fault === 'track') body.project.tracks[0].name = 'Changed';
    if (fault === 'label') body.project.clips[1].label = 'Changed';
    if (fault === 'source') body.project.clips[0].sourceDuration = 8;
    if (fault === 'extra') body.project.clips.push({ ...otherClip, id: 'unexpected' });
    if (fault === 'order') body.project.clips.reverse();
    const status = fault === 'permission' ? 403 : fault === 'conflict' ? 412 : 200;
    send.mockResolvedValueOnce(Response.json(body, { headers: head, status }));
    await expect(saveProject(signal())).rejects.toThrow();
    expect(store.getState()).toBe(before);
    expect(send).toHaveBeenCalledTimes(2);
  });

it.each(['trimStart', 'trimEnd', 'move', 'untracked'])(
  'never overwrites a later local %s with a merged result', async kind => {
    await merging();
    store.getState().moveClip('c', 14);
    const second = kind === 'move' ? { start: 26 } : {};
    send.mockResolvedValueOnce(merged({ start: 14, duration: 5 }, second, 4));
    const saving = saveProject(signal());
    if (kind === 'trimStart') store.getState().updateClip('c', { start: 15, offset: 2.25, duration: 5 });
    if (kind === 'trimEnd') store.getState().updateClip('c', { duration: 4 });
    if (kind === 'move') store.getState().moveClip('other', 27);
    if (kind === 'untracked') store.getState().updateClip('c', { label: 'Keep me' });
    const state = store.getState();
    await expect(saving).rejects.toThrow();
    expect(store.getState()).toBe(state);
  });

it('waits for a local gesture before installing a merged receipt', async () => {
  await merging();
  store.getState().moveClip('c', 14);
  const gesture = Symbol();
  store.setState({ gesture });
  send.mockResolvedValueOnce(merged({ start: 14, duration: 5 }));
  const saving = saveProject(signal());
  void saving.catch(() => {});
  await new Promise<void>(resolve => setTimeout(resolve, 10));
  const held = store.getState();
  store.setState({ gesture: undefined });
  await saving;
  expect(held.project.clips[0].duration).toBe(6);
  expect(store.getState().project.clips[0].duration).toBe(5);
});

const gestures = {
  move: { start: 14 },
  trimStart: { start: 10.5, offset: 1.75, duration: 5.5 },
  trimEnd: { duration: 5 },
  gain: { gain: .6 },
  fadeIn: { fadeIn: .4 },
  fadeOut: { fadeOut: .3 },
};

it.each(Object.entries(gestures))('checks the merged snapshot for every partner of a local %s', async (kind, patch) => {
  for (const [peer, change] of Object.entries(gestures)) {
    for (const same of [true, false]) {
      store.setState(store.getInitialState(), true);
      await merging();
      store.getState().updateClip('c', patch);
      const before = store.getState();
      const unrelated = peer === 'trimStart' ? { ...change, start: 25.5 } : change;
      const timing = ['move', 'trimStart', 'trimEnd'];
      const conflict = same && (kind === peer || (kind === 'trimStart' && timing.includes(peer)) ||
        (peer === 'trimStart' && timing.includes(kind)));
      const delta: Fields = { ...change };
      // A competing change must differ from our requested value.
      if (same && kind === peer) {
        if ('start' in delta) delta.start! += 1;
        else if ('duration' in delta) delta.duration! -= .5;
        else if ('gain' in delta) delta.gain! += .1;
        else if ('fadeIn' in delta) delta.fadeIn! += .1;
        else delta.fadeOut! += .1;
      }
      const local = same ? { ...patch, ...delta } : patch;
      send.mockResolvedValueOnce(merged(local, same ? {} : unrelated));
      if (conflict) {
        await expect(saveProject(signal())).rejects.toThrow();
        expect(store.getState()).toBe(before);
      } else {
        await saveProject(signal());
        const state = store.getState();
        expect(state.project.clips[0]).toMatchObject({ ...firstClip, ...local });
        expect(state.project.clips[1]).toMatchObject(same ? otherClip : { ...otherClip, ...unrelated });
        expect(state.project).toBe(state.server?.clean);
      }
    }
  }
});

it('abandons a merged reply if a new visit replaces the story during a held gesture', async () => {
  await merging();
  store.getState().moveClip('c', 14);
  store.setState({ gesture: Symbol() });
  send.mockResolvedValueOnce(merged({ start: 14, duration: 5 }));
  const saving = saveProject(signal());
  await new Promise<void>(resolve => setTimeout(resolve, 5));
  const next = { ...store.getState().server!, liveVisit: Symbol() };
  store.setState({ server: next, gesture: Symbol() });
  const finished = await Promise.race([
    saving.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100)),
  ]);
  store.setState({ gesture: undefined });
  await saving;
  expect(finished).toBe(true);
  expect(store.getState().server).toBe(next);
  expect(store.getState().pendingEdits).toHaveLength(1);
});

it('aborts a late merged reply at sign out without applying another user’s changes', async () => {
  await merging();
  store.getState().moveClip('c', 14);
  store.setState({ gesture: Symbol() });
  send.mockResolvedValueOnce(merged({ start: 14, duration: 5 }));
  const saving = saveProject(signal());
  await new Promise<void>(resolve => setTimeout(resolve, 5));
  resetAccountScope();
  const cancelled = await Promise.race([
    saving.then(() => false, () => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100)),
  ]);
  store.setState({ gesture: undefined });
  expect(cancelled).toBe(true);
  expect(store.getState().project.clips[0].duration).toBe(6);
  expect(store.getState().pendingEdits).toHaveLength(1);
});

it('rejects an unsolicited merge when the gateway advertised strict edits only', async () => {
  await openEdits();
  store.getState().moveClip('c', 14);
  const state = store.getState();
  send.mockResolvedValueOnce(receipt(state.pendingEdits[0].editId, { start: 14, duration: .6 }, 3));
  await expect(saveProject(signal())).rejects.toThrow();
  const headers = new Headers(send.mock.calls[1][1]?.headers);
  expect(headers.has('X-Story-Base')).toBe(false);
  expect(headers.get('If-Match')).toBe(tag(1));
  expect(store.getState()).toBe(state);
});

function conflict(start = 14, revision = 3, clip: Fields = {}, other: Fields = {}) {
  const reply = merged({ duration: 5, start, ...clip }, other, revision);
  reply.headers.delete('X-Story-Edit-Revision');
  reply.headers.set('X-Story-Conflict', 'move');
  return new Response(reply.body, { status: 412, headers: reply.headers });
}

function settingConflict(clip: Fields, revision = 2, other: Fields = {}) {
  const reply = conflict(firstClip.start, revision, { duration: firstClip.duration, ...clip }, other);
  reply.headers.set('X-Story-Conflict', 'setting');
  return reply;
}

it.each(['gain', 'fadeIn', 'fadeOut'] as const)('requests a fresh decision when a peer returns %s to its original value', async setting => {
  for (const action of ['saved', 'mine'] as const) {
    store.setState(store.getInitialState(), true);
    send.mockClear();
    await merging();
    store.getState().updateClip('c', { [setting]: .7 });
    store.getState().moveClip('other', 28);
    const [, move] = store.getState().pendingEdits;
    send.mockResolvedValueOnce(settingConflict({ [setting]: .5 }));
    await saveProject(signal());
    const first = store.getState().server!.position!;
    expect(first).toMatchObject({ setting, saved: .5 });
    send.mockResolvedValueOnce(mergedStory(3, {}));
    await choosePosition(first, action);
    expect(store.getState().pendingEdits).toHaveLength(2);
    const returned = settingConflict({}, 3);
    returned.headers.set('X-Story-Conflict', 'setting-return');
    send.mockResolvedValueOnce(returned);
    await saveProject(signal());
    const next = store.getState().server!.position!;
    expect(next).toMatchObject({ setting, revision: 3, saved: firstClip[setting], mine: .7 });
    send.mockResolvedValueOnce(mergedStory(3, {}));
    await choosePosition(next, action);
    const resolved = { [setting]: action === 'mine' ? .7 : firstClip[setting] };
    if (action === 'mine') {
      send.mockResolvedValueOnce(merged(resolved, {}, 4));
      await saveProject(signal());
    }
    expect(store.getState().pendingEdits).toEqual([move]);
    const receipt = merged(resolved, { start: 28 }, action === 'mine' ? 5 : 4);
    // Choosing my own value does not approve any intervening Bed changes.
    receipt.headers.set('X-Story-Base', tag(1));
    send.mockResolvedValueOnce(receipt);
    await saveProject(signal());
    expect(checkSubmission(send.mock.calls.length - 1, 1)).toEqual(move);
    expect(store.getState().pendingEdits).toEqual([]);
    expect(store.getState().project.clips[1].start).toBe(28);
    expect(store.getState().project.clips[0]).toMatchObject(resolved);
  }
});

it.each([2, 3])('rejects an unproved round trip marker at revision %i', async revision => {
  await merging();
  store.getState().updateClip('c', { gain: .7 });
  const reply = settingConflict(revision === 2 ? {} : { gain: .8 }, revision);
  reply.headers.set('X-Story-Conflict', 'setting-return');
  send.mockResolvedValueOnce(reply);
  await expect(saveProject(signal())).rejects.toThrow();
  expect(store.getState().pendingEdits).toHaveLength(1);
  expect(store.getState().server?.position).toBeUndefined();
});

it.each(['gain', 'fadeIn', 'fadeOut'] as const)('resumes the queued move after competing %s edits', async setting => {
  for (const action of ['equal', 'saved', 'mine'] as const) {
    store.setState(store.getInitialState(), true);
    send.mockClear();
    await merging();
    const { updateClip, moveClip } = store.getState();
    updateClip('c', { [setting]: .8 });
    const saved = { [setting]: action === 'equal' ? .6 : .5 };
    send.mockResolvedValueOnce(settingConflict(saved));
    const pending = saveProject(signal());
    moveClip('other', 28);
    updateClip('c', { [setting]: .6 });
    const [first, move, last] = store.getState().pendingEdits;
    await pending;
    expect(checkSubmission(1, 1)).toEqual(first);
    if (action !== 'equal') {
      const choice = store.getState().server!.position!;
      expect(choice).toMatchObject({ setting, label: 'Call', saved: .5, mine: .6, revision: 2 });
      expect(store.getState().pendingEdits).toEqual([first, move, last]);
      send.mockResolvedValueOnce(mergedStory(2, saved));
      await choosePosition(choice, action);
      expect(send.mock.calls[2][1]?.method).toBe('GET');
      await choosePosition(choice, action);
    }
    const state = store.getState();
    expect(state.server?.position).toBeUndefined();
    expect(state.server?.clean.clips[0]).toMatchObject(saved);
    expect(state.project.clips[1].start).toBe(28);
    expect(state.pendingEdits.at(-1)).toBe(move);
    const resolved = { [setting]: action === 'saved' ? .5 : .6 };
    if (action === 'mine') {
      const replacement = state.pendingEdits[0];
      expect(replacement).toMatchObject({ kind: setting, baseRevision: 2, before: .5, after: .6 });
      expect([first.editId, last.editId]).not.toContain(replacement.editId);
      send.mockResolvedValueOnce(merged(resolved));
      await saveProject(signal());
      expect(checkSubmission(3, 2)).toEqual(replacement);
    }
    expect(store.getState().pendingEdits).toEqual([move]);
    const reply = merged(resolved, { start: 28 }, action === 'mine' ? 4 : 3);
    reply.headers.set('X-Story-Base', tag(1));
    send.mockResolvedValueOnce(reply);
    await saveProject(signal());
    const index = action === 'equal' ? 2 : action === 'mine' ? 4 : 3;
    expect(checkSubmission(index, 1)).toEqual(move);
    expect(send).toHaveBeenCalledTimes(index + 1);
    expect(store.getState().pendingEdits).toEqual([]);
    expect(store.getState().project).toBe(store.getState().server?.clean);
  }
});

it('keeps other settings and timing on the disputed clip as well as the same control elsewhere', async () => {
  await merging();
  const { updateClip } = store.getState();
  updateClip('c', { gain: .6, fadeOut: .2 });
  updateClip('c', { start: 12 });
  updateClip('other', { gain: .3 });
  const rest = store.getState().pendingEdits.slice(1);
  send.mockResolvedValueOnce(settingConflict({ gain: .6, fadeIn: 0 }, 3));
  await saveProject(signal());
  expect(store.getState().pendingEdits).toEqual(rest);
  expect(store.getState().project.clips[0]).toMatchObject({ gain: .6, fadeOut: .2, fadeIn: 0, start: 12 });
  expect(store.getState().project.clips[1].gain).toBe(.3);
});

it.each(['base', 'id', 'receipt', 'role', 'stale', 'audio', 'unchanged', 'timing', 'untracked', 'overlap', 'partial'])(
  'rejects an unverified setting comparison for %s', async fault => {
    await merging();
    if (fault === 'timing') store.getState().moveClip('c', 12);
    else store.getState().updateClip('c', { gain: .6 });
    if (fault === 'untracked') store.getState().updateClip('c', { label: 'Unsaved' });
    store.getState().moveClip('other', 28);
    const reply = settingConflict(fault === 'unchanged' ? { fadeIn: .25 } :
      fault === 'audio' ? { gain: .6, audioId: 'different' } : { gain: .6 },
      fault === 'stale' ? 1 : 3, fault === 'overlap' ? { start: 31 } : {});
    if (fault === 'role') reply.headers.set('X-Story-Role', 'viewer');
    if (fault === 'base') reply.headers.set('X-Story-Base', tag(2));
    if (fault === 'id') reply.headers.delete('X-Story-Edit-Id');
    if (fault === 'receipt') reply.headers.set('X-Story-Edit-Revision', '3');
    if (fault === 'partial') reply.headers.set('Content-Range', 'bytes 1-9/10');
    send.mockResolvedValueOnce(reply);
    const state = store.getState();
    await expect(saveProject(signal())).rejects.toThrow();
    expect(store.getState()).toBe(state);
  });

it.each(['revoked', 'role', 'older', 'different', 'newer', 'partial'])(
  'does not apply a stale setting choice on %s', async fault => {
    await merging();
    store.getState().updateClip('c', { fadeIn: .6 });
    send.mockResolvedValueOnce(settingConflict({ fadeIn: .5 }));
    await saveProject(signal());
    const { server, project, pendingEdits } = store.getState();
    const read = mergedStory(fault === 'older' ? 1 : fault === 'newer' ? 3 : 2,
      { fadeIn: fault === 'different' ? .7 : .5 });
    if (fault === 'role') read.headers.set('X-Story-Role', 'viewer');
    if (fault === 'partial') read.headers.set('Content-Range', 'bytes 1-9/10');
    send.mockResolvedValueOnce(fault === 'revoked' ? new Response('', { status: 403 }) : read);
    await choosePosition(server!.position!, 'mine');
    expect(store.getState().project).toBe(project);
    expect(store.getState().pendingEdits).toBe(pendingEdits);
    if (fault === 'newer') expect(store.getState().server?.position).toBeUndefined();
    else expect(store.getState().server?.position?.error).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(3);
  });

it.each(['gain', 'fadeIn', 'fadeOut'] as const)(
  'drains a merged move before comparing a queued %s, including a lost reply', async setting => {
    for (const action of ['equal', 'saved', 'mine'] as const) {
      for (const retry of [false, true]) {
        store.setState(store.getInitialState(), true);
        send.mockClear();
        await merging();
        const { moveClip, updateClip } = store.getState();
        moveClip('other', 28);
        const sent = store.getState().project;
        const remote = { [setting]: action === 'equal' ? .7 : .5 };
        const other = { start: 28 };
        if (retry) send.mockRejectedValueOnce(new Error('lost'));
        else send.mockResolvedValueOnce(merged(remote, other));
        const pending = saveProject(signal());
        updateClip('c', { [setting]: .7 });
        updateClip('c', { duration: 5 });
        const [move, change, trim] = store.getState().pendingEdits;
        if (retry) {
          await expect(pending).rejects.toThrow();
          send.mockResolvedValueOnce(merged(remote, other));
          await saveProject(signal(), { sent });
          expect(checkSubmission(2, 1)).toEqual(move);
        } else await pending;
        expect(checkSubmission(1, 1)).toEqual(move);
        expect(store.getState().pendingEdits).toEqual([change, trim]);
        expect(store.getState().project.clips[0]).toMatchObject({ [setting]: .7, duration: 5 });
        expect(store.getState().server?.clean.clips[0]).toMatchObject(remote);
        const index = send.mock.calls.length;
        send.mockResolvedValueOnce(settingConflict(remote, 3, other));
        await saveProject(signal());
        expect(checkSubmission(index, 3)).toEqual(change);
        if (action !== 'equal') {
          const choice = store.getState().server!.position!;
          expect(choice).toMatchObject({ setting, mine: .7, saved: .5, revision: 3 });
          send.mockResolvedValueOnce(mergedStory(3, remote, other));
          await choosePosition(choice, action);
        }
        const saved = { [setting]: action === 'saved' ? .5 : .7 };
        if (action === 'mine') {
          send.mockResolvedValueOnce(merged(saved, other, 4));
          await saveProject(signal());
          const replacement = checkSubmission(send.mock.calls.length - 1, 3);
          expect(replacement).toMatchObject({ kind: setting, baseRevision: 3, before: .5, after: .7 });
          expect(replacement.editId).not.toBe(change.editId);
        }
        expect(store.getState().pendingEdits).toEqual([trim]);
        const base = action === 'mine' ? 4 : 3;
        const receipt = merged({ ...saved, duration: 5 }, other, base + 1);
        receipt.headers.set('X-Story-Base', tag(3));
        send.mockResolvedValueOnce(receipt);
        await saveProject(signal());
        expect(checkSubmission(send.mock.calls.length - 1, 3)).toEqual(trim);
        expect(store.getState().pendingEdits).toEqual([]);
        expect(store.getState().project).toBe(store.getState().server?.clean);
      }
    }
  });

it.each(['digest', 'content', 'role', 'actualReceipt'])(
  'rejects a contradictory same-revision response for a queued setting (%s)', async fault => {
    await merging();
    store.getState().moveClip('other', 28);
    store.getState().updateClip('c', { gain: .7 });
    send.mockResolvedValueOnce(merged({ gain: .5 }, { start: 28 }));
    await saveProject(signal());
    const before = store.getState();
    const reply = fault === 'actualReceipt' ? merged({ gain: .7 }, { start: 28 }) :
      settingConflict({ gain: fault === 'content' ? .3 : .5 }, 3, { start: 28 });
    if (fault === 'digest') reply.headers.set('ETag', '"3-' + 'b'.repeat(64) + '"');
    if (fault === 'role') reply.headers.set('X-Story-Role', 'editor');
    send.mockResolvedValueOnce(reply);
    await expect(saveProject(signal())).rejects.toThrow();
    expect(store.getState()).toBe(before);
  });

it('compares a setting a second time after a newer competing save, preserving the next move', async () => {
  await merging();
  store.getState().updateClip('c', { gain: .7 });
  store.getState().moveClip('other', 28);
  const [original, move] = store.getState().pendingEdits;
  send.mockResolvedValueOnce(settingConflict({ gain: .5 }));
  await saveProject(signal());
  const first = store.getState().server!.position!;
  send.mockResolvedValueOnce(mergedStory(2, { gain: .5 }));
  await choosePosition(first, 'mine');
  send.mockResolvedValueOnce(settingConflict({ gain: .3 }, 3));
  await saveProject(signal());
  const replacement = checkSubmission(3, 2);
  expect(replacement.editId).not.toBe(original.editId);
  expect(replacement).toMatchObject({ before: .5, after: .7, baseRevision: 2 });
  const second = store.getState().server!.position!;
  expect(second).toMatchObject({ setting: 'gain', mine: .7, saved: .3, revision: 3 });
  await choosePosition(first, 'mine');
  expect(store.getState().server?.position).toBe(second);
  send.mockResolvedValueOnce(mergedStory(3, { gain: .3 }));
  await choosePosition(second, 'saved');
  const ack = merged({ gain: .3 }, { start: 28 }, 4);
  ack.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(ack);
  await saveProject(signal());
  expect(checkSubmission(5, 1)).toEqual(move);
  expect(store.getState().pendingEdits).toEqual([]);
  expect(store.getState().project).toBe(store.getState().server?.clean);
});

it.each(['gain', 'move'] as const)('handles two conflicts with %s first and an unrelated later edit', async kind => {
  await merging();
  const { updateClip, moveClip } = store.getState();
  if (kind === 'gain') updateClip('c', { gain: .7 });
  moveClip('other', 28);
  if (kind === 'move') updateClip('c', { gain: .7 });
  updateClip('c', { fadeOut: .2 });
  const [, second, last] = store.getState().pendingEdits;
  const firstRemote = { gain: .5 };
  const other = { start: 30 };
  const reply = settingConflict(firstRemote, 3, other);
  if (kind === 'move') reply.headers.set('X-Story-Conflict', 'move');
  send.mockResolvedValueOnce(reply).mockResolvedValueOnce(mergedStory(3, firstRemote, other));
  await saveProject(signal());
  const firstChoice = store.getState().server!.position!;
  expect(firstChoice.clipId).toBe(kind === 'gain' ? 'c' : 'other');
  send.mockResolvedValueOnce(mergedStory(3, firstRemote, other));
  await choosePosition(firstChoice, 'saved');
  expect(store.getState().pendingEdits).toEqual([second, last]);
  const next = settingConflict(firstRemote, 3, other);
  next.headers.set('X-Story-Base', tag(1));
  if (kind === 'gain') next.headers.set('X-Story-Conflict', 'move');
  send.mockResolvedValueOnce(next);
  await saveProject(signal());
  expect(checkSubmission(4, 1)).toEqual(second);
  const secondChoice = store.getState().server!.position!;
  expect(secondChoice.clipId).toBe(second.clipId);
  send.mockResolvedValueOnce(mergedStory(3, firstRemote, other));
  await choosePosition(secondChoice, 'mine');
  const result = kind === 'gain' ? { gain: .5 } : { gain: .7 };
  const resultOther = { start: kind === 'gain' ? 28 : 30 };
  send.mockResolvedValueOnce(merged(result, resultOther, 4));
  await saveProject(signal());
  expect(checkSubmission(6, 3)).toMatchObject({ kind: second.kind, after: second.after, baseRevision: 3 });
  expect(store.getState().pendingEdits).toEqual([last]);
  const receipt = merged({ ...result, fadeOut: .2 }, resultOther, 5);
  receipt.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(receipt);
  await saveProject(signal());
  expect(checkSubmission(7, 1)).toEqual(last);
  expect(store.getState().pendingEdits).toEqual([]);
  expect(store.getState().project).toBe(store.getState().server?.clean);
});

it.each(['gain', 'fadeIn', 'fadeOut'] as const)(
  'keeps a second contested %s based on the acknowledged move after choosing my own first setting', async setting => {
    await merging();
    store.getState().moveClip('other', 28);
    const first = setting === 'gain' ? 'fadeOut' : 'gain';
    store.getState().updateClip('c', { [first]: .7 });
    store.getState().updateClip('c', { [setting]: .6 });
    const [, firstEdit, second] = store.getState().pendingEdits;
    const saved = { [first]: .3, [setting]: .5 };
    const other = { start: 28 };
    send.mockResolvedValueOnce(merged(saved, other, 4));
    await saveProject(signal());
    send.mockResolvedValueOnce(settingConflict(saved, 4, other));
    await saveProject(signal());
    expect(checkSubmission(2, 4)).toEqual(firstEdit);
    send.mockResolvedValueOnce(mergedStory(4, saved, other));
    await choosePosition(store.getState().server!.position!, 'mine');
    const chosen = { ...saved, [first]: .7 };
    send.mockResolvedValueOnce(merged(chosen, other, 5));
    await saveProject(signal());
    expect(checkSubmission(4, 4)).toMatchObject({ kind: first, baseRevision: 4, before: .3, after: .7 });
    expect(store.getState().pendingEdits).toEqual([second]);
    const next = settingConflict(chosen, 5, other);
    next.headers.set('X-Story-Base', tag(4));
    send.mockResolvedValueOnce(next);
    await saveProject(signal());
    expect(checkSubmission(5, 4)).toEqual(second);
    const choice = store.getState().server!.position!;
    expect(choice).toMatchObject({ setting, saved: .5, mine: .6, revision: 5 });
    send.mockResolvedValueOnce(mergedStory(5, chosen, other));
    await choosePosition(choice, 'saved');
    expect(store.getState().pendingEdits).toEqual([]);
    expect(store.getState().project).toBe(store.getState().server?.clean);
    expect(store.getState().project.clips[0]).toMatchObject(chosen);
  });

it.each(['wrong gain', 'changed recording', 'same-tag different body', 'stale read', 'late edit'])(
  'refuses to advance a queued move on a mismatched setting receipt or verification (%s)', async fault => {
    await merging();
    const { updateClip, moveClip } = store.getState();
    updateClip('c', { gain: .7 });
    moveClip('other', 28);
    const before = store.getState();
    const remote = { gain: fault === 'wrong gain' ? .2 : .7 };
    const other = { start: 30, ...(fault === 'changed recording' ? { audioId: 'wrong' } : {}) };
    const read = mergedStory(fault === 'stale read' ? 2 : 3,
      fault === 'same-tag different body' ? { gain: .6 } : remote, other);
    send.mockResolvedValueOnce(merged(remote, other)).mockImplementationOnce(async () => {
      if (fault === 'late edit') updateClip('other', { fadeIn: .1 });
      return read;
    });
    await expect(saveProject(signal())).rejects.toThrow();
    if (fault === 'late edit') expect(store.getState().pendingEdits).toHaveLength(3);
    else expect(store.getState()).toBe(before);
  });

it('retries a merged move with a later receipt and keeps its queued setting based on the actual commit', async () => {
  const retry = await loseMove();
  store.getState().updateClip('c', { gain: .6 });
  const change = store.getState().pendingEdits[1];
  const saved = { gain: .5, start: 18 };
  const other = { start: 30 };
  send.mockResolvedValueOnce(recovered(saved, 3)).mockResolvedValueOnce(mergedStory(5, saved, other));
  await saveProject(signal(), retry);
  expect(store.getState().pendingEdits).toEqual([change]);
  const next = settingConflict(saved, 5, other);
  next.headers.set('X-Story-Base', tag(3));
  send.mockResolvedValueOnce(next);
  await saveProject(signal());
  expect(checkSubmission(4, 3)).toEqual(change);
  const choice = store.getState().server!.position!;
  expect(choice).toMatchObject({ setting: 'gain', saved: .5, mine: .6 });
  send.mockResolvedValueOnce(mergedStory(5, saved, other));
  await choosePosition(choice, 'saved');
  expect(store.getState().project.clips[0]).toMatchObject(saved);
  expect(store.getState().pendingEdits).toEqual([]);
});

it.each(['mine', 'saved'] as const)('preserves the original tag after choosing mine then %s on another setting', async action => {
  await merging();
  const { updateClip, moveClip } = store.getState();
  updateClip('c', { gain: .7, fadeOut: .6 });
  moveClip('other', 28);
  const [, fade, move] = store.getState().pendingEdits;
  const saved = { gain: .5, fadeOut: .3 };
  send.mockResolvedValueOnce(settingConflict(saved, 3)).mockResolvedValueOnce(mergedStory(3, saved));
  await saveProject(signal());
  const first = store.getState().server!.position!;
  expect(first).toMatchObject({ setting: 'gain', mine: .7, saved: .5 });
  await expect(renameProject(row, 'New name', signal())).rejects.toThrow(/setting/);
  send.mockResolvedValueOnce(mergedStory(3, saved));
  await choosePosition(first, 'mine');
  const chosen = { ...saved, gain: .7 };
  send.mockResolvedValueOnce(merged(chosen, {}, 4));
  await saveProject(signal());
  expect(checkSubmission(4, 3)).toMatchObject({ kind: 'gain', before: .5, after: .7, baseRevision: 3 });
  const comparison = settingConflict(chosen, 4);
  comparison.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(comparison);
  await saveProject(signal());
  expect(checkSubmission(5, 1)).toEqual(fade);
  const second = store.getState().server!.position!;
  expect(second).toMatchObject({ setting: 'fadeOut', mine: .6, saved: .3, revision: 4 });
  send.mockResolvedValueOnce(mergedStory(4, chosen));
  await choosePosition(second, action);
  const resolved = { ...chosen, fadeOut: action === 'mine' ? .6 : .3 };
  if (action === 'mine') {
    send.mockResolvedValueOnce(merged(resolved, {}, 5));
    await saveProject(signal());
    expect(checkSubmission(7, 4)).toMatchObject({ kind: 'fadeOut', before: .3, after: .6, baseRevision: 4 });
  }
  expect(store.getState().pendingEdits).toEqual([move]);
  const ack = merged(resolved, { start: 28 }, action === 'mine' ? 6 : 5);
  ack.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(ack);
  await saveProject(signal());
  expect(checkSubmission(send.mock.calls.length - 1, 1)).toEqual(move);
  expect(store.getState().pendingEdits).toEqual([]);
  expect(store.getState().project).toBe(store.getState().server?.clean);
});

async function compete() {
  await merging();
  store.getState().moveClip('c', 18);
  store.setState({ playing: true, selectedClipId: 'c' });
}

it.each(['mine', 'saved'] as const)('chooses the %s position and preserves unrelated queued work', async choice => {
  await compete();
  store.getState().updateClip('other', { gain: .6 });
  const [original, gain] = store.getState().pendingEdits;
  const second = { start: 28 };
  send.mockResolvedValueOnce(conflict(14, 3, {}, second));
  await saveProject(signal());
  const state = store.getState();
  const comparison = state.server!.position!;
  expect(comparison).toMatchObject({ saved: 14, mine: 18, label: 'Call' });
  expect(state.playing).toBe(false);
  expect(state.pendingEdits).toEqual([original, gain]);
  state.moveClip('c', 51);
  state.updateClip('c', { gain: .1 });
  expect(store.getState()).toBe(state);
  send.mockResolvedValueOnce(mergedStory(3, { start: 14, duration: 5 }, second));
  await choosePosition(comparison, choice);
  expect(send.mock.calls[2][1]?.method).toBe('GET');
  const next = store.getState();
  expect(next.server?.position).toBeUndefined();
  expect(next.selectedClipId).toBe('c');
  expect(next.server?.clean.clips[0].start).toBe(14);
  const start = choice === 'mine' ? 18 : 14;
  expect(next.project.clips[0]).toMatchObject({ start, duration: 5, offset: 1.25 });
  expect(next.project.clips[1]).toMatchObject({ gain: .6, ...second });
  expect(next.pendingEdits.at(-1)).toBe(gain);
  if (choice === 'mine') {
    expect(next.pendingEdits[0]).toMatchObject({ before: 14, after: 18, baseRevision: 3 });
    expect(next.pendingEdits[0].editId).not.toBe(original.editId);
    send.mockResolvedValueOnce(merged({ start: 18, duration: 5 }, second, 4));
    await saveProject(signal());
    expect(checkSubmission(3, 3)).toEqual(next.pendingEdits[0]);
  }
  expect(store.getState().pendingEdits).toHaveLength(1);
  const accepted = merged({ start, duration: 5 }, { ...second, gain: .6 }, choice === 'mine' ? 5 : 4);
  accepted.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(accepted);
  await saveProject(signal());
  expect(checkSubmission(choice === 'mine' ? 4 : 3, 1)).toEqual(gain);
  expect(store.getState().project).toBe(store.getState().server?.clean);
  expect(store.getState().pendingEdits).toEqual([]);
  await choosePosition(comparison, choice);
  expect(send).toHaveBeenCalledTimes(choice === 'mine' ? 5 : 4);
});

it('adopts an identical competing position without asking or writing twice', async () => {
  await compete();
  send.mockResolvedValueOnce(conflict(18));
  await saveProject(signal());
  const state = store.getState();
  expect(state.server?.position).toBeUndefined();
  expect(state.project.clips[0]).toMatchObject({ start: 18, duration: 5 });
  expect(state.project).toBe(state.server?.clean);
  expect(state.pendingEdits).toHaveLength(0);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(['base', 'id', 'receipt', 'marker', 'role', 'revision', 'offset', 'audio', 'origin', 'left', 'gain', 'other', 'untracked'])(
  'refuses an unsafe position comparison for %s', async fault => {
    await compete();
    if (fault === 'left') store.getState().updateClip('c', { offset: 2 });
    if (fault === 'gain') store.getState().updateClip('c', { gain: .6 });
    if (fault === 'other') store.getState().moveClip('other', 54);
    if (fault === 'untracked') store.getState().addClip('t', 'b', 5);
    const reply = conflict(fault === 'origin' ? 10 : 14, fault === 'revision' ? 1 : 3,
      fault === 'offset' ? { offset: 2 } : fault === 'audio' ? { audioId: 'different' } :
      fault === 'gain' ? { gain: .25 } : fault === 'left' ? { duration: 6, offset: 1.5 } : {},
      fault === 'other' ? { start: 31 } : {});
    if (fault === 'role') reply.headers.set('X-Story-Role', 'viewer');
    if (fault === 'base') reply.headers.set('X-Story-Base', tag(2));
    if (fault === 'id') reply.headers.delete('X-Story-Edit-Id');
    if (fault === 'marker') reply.headers.delete('X-Story-Conflict');
    if (fault === 'receipt') reply.headers.set('X-Story-Edit-Revision', '3');
    send.mockResolvedValueOnce(reply);
    const state = store.getState();
    await expect(saveProject(signal())).rejects.toThrow();
    expect(store.getState()).toBe(state);
  });

it('compares the latest local position after a gesture and keeps a queued gain', async () => {
  await compete();
  store.setState({ gesture: Symbol() });
  send.mockResolvedValueOnce(conflict());
  const pending = saveProject(signal()).then(() => true, () => false);
  await new Promise<void>(resolve => setTimeout(resolve, 5));
  expect(store.getState().server?.position).toBeUndefined();
  store.getState().moveClip('c', 22);
  store.getState().updateClip('c', { gain: .5 });
  store.setState({ gesture: undefined });
  expect(await pending).toBe(true);
  const comparison = store.getState().server!.position!;
  expect(comparison).toMatchObject({ mine: 22, saved: 14 });
  send.mockResolvedValueOnce(mergedStory(3, { start: 14, duration: 5 }));
  await choosePosition(comparison, 'saved');
  expect(store.getState().pendingEdits.map(e => e.kind)).toEqual(['gain']);
  expect(store.getState().project.clips[0]).toMatchObject({ gain: .5, start: 14, duration: 5 });
});

it.each(['revoked', 'role', 'changed bytes', 'older', 'digest', 'reopen', 'logout'])(
  'protects a pending position choice on %s', async fault => {
    await compete();
    send.mockResolvedValueOnce(conflict());
    await saveProject(signal());
    const { project, pendingEdits, server } = store.getState();
    const reply = mergedStory(fault === 'older' ? 2 : fault === 'reopen' ? 4 : 3,
      { start: fault === 'changed bytes' ? 17 : 14, duration: 5 });
    if (fault === 'digest') reply.headers.set('ETag', tag(3).replaceAll('a', 'b'));
    if (fault === 'role') reply.headers.set('X-Story-Role', 'viewer');
    send.mockResolvedValueOnce(fault === 'revoked' ? new Response('', { status: 403 }) : reply);
    const pending = choosePosition(server!.position!, 'mine');
    if (fault === 'reopen') store.setState({ server: { ...server!, position: undefined } });
    if (fault === 'logout') resetAccountScope();
    const moved = store.getState();
    await pending;
    if (fault === 'reopen' || fault === 'logout') expect(store.getState()).toBe(moved);
    else expect(store.getState().server?.position?.error).toBeTruthy();
    expect(store.getState().pendingEdits).toBe(pendingEdits);
    expect(store.getState().project).toBe(project);
    expect(send).toHaveBeenCalledTimes(3);
  });

it('retains the first queued edit’s history on a lost reply after adopting a saved position', async () => {
  await compete();
  store.getState().updateClip('c', { gain: .7 });
  const gain = store.getState().pendingEdits[1];
  send.mockResolvedValueOnce(conflict());
  await saveProject(signal());
  send.mockResolvedValueOnce(mergedStory(3, { start: 14, duration: 5 }));
  await choosePosition(store.getState().server!.position!, 'saved');
  const state = store.getState();
  send.mockRejectedValueOnce(new Error('lost'));
  await expect(saveProject(signal())).rejects.toThrow();
  expect(checkSubmission(3, 1)).toEqual(gain);
  // A stale acknowledgement cannot substitute the newer comparison tag.
  send.mockResolvedValueOnce(merged({ start: 14, duration: 5, gain: .7 }, {}, 4));
  await expect(saveProject(signal(), { sent: state.project })).rejects.toThrow();
  expect(checkSubmission(4, 1)).toEqual(gain);
  expect(store.getState()).toBe(state);
});

it('keeps the position comparison while a rename or an extra save is attempted', async () => {
  await compete();
  send.mockResolvedValueOnce(conflict(14, 2, { duration: 6 }));
  await saveProject(signal());
  const state = store.getState();
  expect(state.server?.position).toMatchObject({ saved: 14, mine: 18 });
  await expect(renameProject(row, 'Different', signal())).rejects.toThrow(/position/);
  await saveProject(signal());
  expect(store.getState()).toBe(state);
  expect(send).toHaveBeenCalledTimes(2);
});

it('rejects a position comparison for a different kind of edit', async () => {
  await merging();
  store.getState().updateClip('c', { gain: .8 });
  const state = store.getState();
  send.mockResolvedValueOnce(conflict());
  await expect(saveProject(signal())).rejects.toThrow();
  expect(store.getState()).toBe(state);
});

const uncut = { start: 10, offset: 1.25, duration: 6 };
const left = (delta: number) => ({ start: 10 + delta, offset: 1.25 + delta, duration: 6 - delta });
const right = (duration: number) => ({ ...uncut, duration });
const moved = { ...uncut, start: 14 };

it.each([
  ['move', moved, { ...uncut, start: 12 }, 'move-return'],
  ['left trim', left(.5), left(1), 'timing-return'],
  ['right trim', right(5), right(3), 'timing-return'],
  ['move against a left trim', moved, left(1), 'timing-return'],
] as const)('keeps the later move after a peer reverses a %s before confirmation', async (_, mine, peer, marker) => {
  for (const use of ['saved', 'mine'] as const) {
    store.setState(store.getInitialState(), true);
    send.mockClear();
    await merging();
    store.getState().updateClip('c', mine);
    store.getState().moveClip('other', 28);
    const [, bed] = store.getState().pendingEdits;
    const first = conflict(peer.start, 2, peer);
    first.headers.set('X-Story-Conflict', marker === 'move-return' ? 'move' : 'timing');
    send.mockResolvedValueOnce(first);
    await saveProject(signal());
    const previous = store.getState().server!.position!;
    expect(previous).toBeDefined();
    send.mockResolvedValueOnce(mergedStory(3, {}));
    await choosePosition(previous, use === 'mine' ? 'saved' : 'mine');
    expect(store.getState().pendingEdits).toHaveLength(2);
    const reset = conflict(uncut.start, 3, uncut);
    reset.headers.set('X-Story-Conflict', marker);
    send.mockResolvedValueOnce(reset);
    await saveProject(signal());
    const choice = store.getState().server!.position!;
    expect(choice).toMatchObject({ revision: 3, saved: mine === moved ? uncut.start : uncut,
      mine: mine === moved ? mine.start : mine });
    send.mockResolvedValueOnce(mergedStory(3, {}));
    await choosePosition(choice, use);
    const resolved = use === 'mine' ? mine : uncut;
    if (use === 'mine') {
      send.mockResolvedValueOnce(merged(mine, {}, 4));
      await saveProject(signal());
    }
    expect(store.getState().pendingEdits).toEqual([bed]);
    const reply = merged(resolved, { start: 28 }, use === 'mine' ? 5 : 4);
    reply.headers.set('X-Story-Base', tag(1));
    send.mockResolvedValueOnce(reply);
    await saveProject(signal());
    expect(store.getState().pendingEdits).toEqual([]);
    expect(store.getState().project.clips[1].start).toBe(28);
    expect(store.getState().project.clips[0]).toMatchObject(resolved);
  }
});

it.each(['move-return', 'timing-return'])('checks revision distance and geometry on %s', async marker => {
  for (const bad of ['too soon', 'still changed']) {
    store.setState(store.getInitialState(), true);
    await merging();
    store.getState().moveClip('c', 14);
    const reply = conflict(uncut.start, bad === 'too soon' ? 2 : 3,
      bad === 'too soon' ? uncut : { ...uncut, start: 12 });
    reply.headers.set('X-Story-Conflict', marker);
    send.mockResolvedValueOnce(reply);
    await expect(saveProject(signal())).rejects.toThrow();
    expect(store.getState().pendingEdits).toHaveLength(1);
    expect(store.getState().server?.position).toBeUndefined();
  }
});

function timingReply(kind: string, timing: Fields, revision = 3, second: Fields = {}) {
  const reply = conflict(timing.start, revision, { ...timing, gain: .7 }, second);
  reply.headers.set('X-Story-Conflict', kind);
  return reply;
}

const collisions = [
  ['left against move', left(1), moved, 'timing'],
  ['move against left', moved, left(1), 'timing'],
  ['two left cuts', left(1), left(2), 'timing'],
  ['two right cuts', right(4), right(3), 'timing'],
  ['crossing from left', left(4), right(3), 'edges'],
  ['crossing from right', right(3), left(4), 'edges'],
  ['touching handles', left(3), right(3), 'edges'],
  ['less than the minimum', right(3.05), left(3), 'edges'],
  ['ambiguous history', left(1), right(5), 'timing'],
] as const;

it.each(collisions)('compares both complete timing choices for %s', async (_, mine, saved, marker) => {
  for (const use of ['saved', 'mine'] as const) {
    store.setState(store.getInitialState(), true);
    await merging();
    store.getState().updateClip('c', mine);
    store.getState().updateClip('other', { gain: .5 });
    const [original, later] = store.getState().pendingEdits;
    const remote = { ...saved, gain: .7 };
    send.mockResolvedValueOnce(timingReply(marker, saved));
    await saveProject(signal());
    const choice = store.getState().server!.position!;
    expect(choice).toMatchObject({ timing: true, label: 'Call', mine, saved });
    expect(store.getState().pendingEdits).toEqual([original, later]);
    expect(store.getState().project.clips[0]).toMatchObject(mine);
    send.mockResolvedValueOnce(mergedStory(3, remote));
    await choosePosition(choice, use);
    const state = store.getState();
    expect(state.server?.position).toBeUndefined();
    expect(state.server?.clean.clips[0]).toMatchObject(remote);
    expect(state.project.clips[0]).toMatchObject({ ...firstClip, gain: .7, ...(use === 'mine' ? mine : saved) });
    expect(state.pendingEdits.at(-1)).toBe(later);
    if (use === 'saved') {
      expect(state.pendingEdits).toHaveLength(1);
    } else {
      const chosen = state.pendingEdits[0];
      const replacement = original.kind === 'trimEnd' && mine.offset === saved.offset
        ? { kind: 'trimEnd', before: saved.duration, after: mine.duration }
        : { kind: 'timing', before: saved, after: mine };
      expect(chosen).toEqual({ ...original, editId: expect.any(String), baseRevision: 3, ...replacement });
      expect(chosen.editId).not.toBe(original.editId);
      send.mockResolvedValueOnce(merged({ ...mine, gain: .7 }, {}, 4));
      await saveProject(signal());
      expect(checkSubmission(send.mock.calls.length - 1, 3)).toEqual(chosen);
      expect(store.getState().pendingEdits).toEqual([later]);
    }
  }
});

it.each([
  ['shorten both', left(1), right(5), 4],
  ['shorten in reverse', right(5), left(1), 4],
  ['extend both', left(-1), right(7), 8],
  ['extend in reverse', right(7), left(-1), 8],
  ['minimum', left(3), right(3.1), 3.1 - 3],
] as const)('automatically keeps both timing boundaries to %s', async (_, mine, saved, duration) => {
  await merging();
  store.getState().updateClip('c', mine);
  const [first] = store.getState().pendingEdits;
  send.mockResolvedValueOnce(timingReply('edges', saved));
  await saveProject(signal());
  const state = store.getState();
  const joint = { ...(mine.offset === uncut.offset ? saved : mine), duration };
  expect(state.server?.position).toBeUndefined();
  expect(state.server?.clean.clips[0]).toMatchObject(saved);
  expect(state.project.clips[0]).toMatchObject({ ...joint, gain: .7 });
  expect(state.pendingEdits).toEqual([{ ...first, kind: 'timing', baseRevision: 3,
    before: saved, after: joint, editId: expect.any(String) }]);
  expect(state.pendingEdits[0].editId).not.toBe(first.editId);
  send.mockRejectedValueOnce(new Error('lost reply'));
  await expect(saveProject(signal())).rejects.toThrow();
  send.mockResolvedValueOnce(merged({ ...joint, gain: .7 }, {}, 4));
  await saveProject(signal(), { sent: state.project });
  expect(checkSubmission(2, 3)).toEqual(checkSubmission(3, 3));
  expect(store.getState().project).toBe(store.getState().server?.clean);
});

it.each([left(1), right(3)])('adopts matching timing targets without a duplicate edit', async timing => {
  await merging();
  store.getState().updateClip('c', timing);
  send.mockResolvedValueOnce(timingReply('timing', timing));
  await saveProject(signal());
  const state = store.getState();
  expect(state.server?.position).toBeUndefined();
  expect(state.project).toBe(state.server?.clean);
  expect(state.pendingEdits).toEqual([]);
  expect(state.project.clips[0]).toMatchObject({ ...timing, gain: .7 });
});

it.each(['same edge', 'moved', 'wrong left', 'gain', 'unchanged', 'audio', 'other', 'id', 'echo', 'digest', 'role'])(
  'refuses an unverified timing comparison for %s', async fault => {
    await merging();
    store.getState().updateClip('c', fault === 'gain' ? { gain: .25 } :
      fault === 'wrong left' ? right(4) : left(1));
    const saved = fault === 'same edge' ? left(2) : fault === 'moved' ? { ...moved, duration: 5 } :
      fault === 'wrong left' ? { ...left(1), start: 13 } : fault === 'unchanged' ? uncut :
      fault === 'audio' ? { ...right(5), audioId: 'replacement' } : right(5);
    const reply = timingReply(fault === 'unchanged' ? 'timing' : 'edges', saved, 2,
      fault === 'other' ? { label: 'Replaced' } : {});
    if (fault === 'id') reply.headers.set('X-Story-Edit-Id', 'unused');
    if (fault === 'echo') reply.headers.delete('X-Story-Base');
    if (fault === 'digest') reply.headers.set('ETag', 'bad');
    if (fault === 'role') reply.headers.set('X-Story-Role', 'viewer');
    const state = store.getState();
    send.mockResolvedValueOnce(reply);
    await expect(saveProject(signal())).rejects.toThrow();
    expect(store.getState()).toBe(state);
  });

it('combines a later local move and the opposing right trim without losing either', async () => {
  await merging();
  store.getState().updateClip('c', left(1));
  store.getState().moveClip('c', 23);
  send.mockResolvedValueOnce(timingReply('edges', right(5)));
  await saveProject(signal());
  const joint = { ...left(1), duration: 4, start: 23 };
  expect(store.getState().server?.position).toBeUndefined();
  expect(store.getState().pendingEdits).toMatchObject([{ kind: 'timing', before: right(5), after: joint }]);
  expect(store.getState().project.clips[0]).toMatchObject(joint);
});

it('keeps an independent move when resolving timing after two right cuts', async () => {
  await merging();
  store.getState().updateClip('c', right(3));
  const saved = { ...right(4), start: 14 };
  send.mockResolvedValueOnce(timingReply('timing', saved));
  await saveProject(signal());
  const choice = store.getState().server!.position!;
  const mine = { ...right(3), start: 14 };
  expect(choice).toMatchObject({ timing: true, saved, mine });
  send.mockResolvedValueOnce(mergedStory(3, { ...saved, gain: .7 }));
  await choosePosition(choice, 'mine');
  expect(store.getState().pendingEdits).toMatchObject([{ kind: 'trimEnd', before: 4, after: 3 }]);
  send.mockResolvedValueOnce(merged({ ...mine, start: 18, gain: .7 }, {}, 5));
  await saveProject(signal());
  expect(store.getState().server?.clean.clips[0]).toMatchObject({ start: 18, duration: 3 });
});

it('checks a new timing conflict before replacing an unconfirmed combination', async () => {
  await merging();
  store.getState().updateClip('c', left(1));
  send.mockResolvedValueOnce(timingReply('edges', right(5)));
  await saveProject(signal());
  const joint = { ...left(1), duration: 4 };
  const next = { ...right(5), start: 15 };
  send.mockResolvedValueOnce(timingReply('timing', next, 4));
  await saveProject(signal());
  const choice = store.getState().server!.position!;
  expect(choice).toMatchObject({ mine: joint, saved: next, timing: true });
  send.mockResolvedValueOnce(mergedStory(4, { ...next, gain: .7 }));
  await choosePosition(choice, 'saved');
  expect(store.getState().project.clips[0]).toMatchObject(next);
  expect(store.getState().pendingEdits).toHaveLength(0);
});

it('keeps a gain changed while the combined timing was being submitted', async () => {
  await merging();
  store.getState().updateClip('c', left(1));
  send.mockResolvedValueOnce(timingReply('edges', right(5)));
  await saveProject(signal());
  const joint = { ...left(1), duration: 4, gain: .3 };
  send.mockResolvedValueOnce(merged(joint, {}, 5));
  await saveProject(signal());
  expect(store.getState().project.clips[0]).toMatchObject(joint);
  expect(store.getState().project).toBe(store.getState().server?.clean);
});

function appendStory() {
  return { schemaVersion: 1, project: { ...doc.project,
    tracks: [...doc.project.tracks, { id: 'u', name: 'Surf', type: 'sfx' }, { id: 'v', name: 'Wind', type: 'music' }],
    clips: [
      { ...takeClip, id: 'wave', audioId: 'w', start: 9 },
      { ...takeClip, id: 'bell', audioId: 'b', start: 8 },
      { ...takeClip, id: 'other', audioId: 'o', start: 18, trackId: 'v' },
    ],
  } };
}

async function openAppend(revision = 1) {
  const doc = appendStory();
  if (!revision) doc.project.clips = [];
  const opened = response(doc, 'editor', revision);
  opened.headers.set('X-Story-Append', '1');
  send.mockResolvedValueOnce(opened);
  await openProject({ ...row, role: 'editor', revision }, signal());
  send.mockClear();
  return store.getState().project;
}

function appended(mineFirst = false) {
  const body = appendStory();
  const peer = { ...takeClip, audioId: 'peer', id: 'peer', start: mineFirst ? 15 : 12 };
  const mine = { ...takeClip, start: mineFirst ? 12 : 15 };
  body.project.clips.push(...(mineFirst ? [mine, peer] : [peer, mine]));
  return body;
}

function appendReply(body = appended(), revision = 3, role = 'editor', base = 1) {
  const reply = response(body, role, revision);
  reply.headers.set('X-Story-Base', tag(base));
  reply.headers.set('X-Story-Clip-Id', takeClip.id);
  return reply;
}

it.each([true, false])('installs both appends in commit order with the earlier overlap intact, retry %s', async retry => {
  const original = await openAppend();
  if (retry) {
    send.mockRejectedValueOnce(new Error('lost'));
    await place();
  }
  send.mockResolvedValueOnce(appendReply(appended(retry)));
  await place(signal(), retry);
  expect(send).toHaveBeenCalledTimes(retry ? 2 : 1);
  for (const [, options] of send.mock.calls) {
    const headers = new Headers(options?.headers);
    expect(headers.get('X-Story-Base')).toBe(tag(1));
    expect(headers.has('If-Match')).toBe(false);
  }
  const { project, server } = store.getState();
  expect(server).toMatchObject({ revision: 3, etag: tag(3), placement: { phase: 'done' } });
  expect(server?.clean).toBe(project);
  expect(project.tracks).toBe(original.tracks);
  expect(project.clips[0]).toBe(original.clips[0]);
  expect(project.clips.map(c => c.start)).toEqual([9, 8, 18, 12, 15]);
  expect(project.clips.slice(3).map(c => c.audioId)).toEqual(retry ? [take.audioId, 'peer'] : ['peer', take.audioId]);
});

it('checks append tails separately for each track from a title-only story', async () => {
  await openAppend(0);
  const body = appendStory();
  body.project.clips = [{ ...takeClip, id: 'wind', audioId: 'wind', trackId: 'v', start: 0 }, { ...takeClip, start: 0 }];
  send.mockResolvedValueOnce(appendReply(body, 2, 'editor', 0));
  await place();
  expect(store.getState().server?.placement?.phase).toBe('done');
  expect(store.getState().project.clips.map(c => c.trackId)).toEqual(['v', 't']);
});

it.each(['base', 'missing base', 'clip', 'missing clip', 'revision', 'access', 'title', 'prefix', 'peer overlap',
  'gap', 'wrong track', 'second track', 'duplicate', 'old audio', 'offset', 'length', 'gain', 'fade in', 'fade out',
  'wrong take', 'wrong length', 'out of order'] as const)('rejects an inconsistent append receipt for %s', async issue => {
  const original = await openAppend();
  const body = appended(issue === 'out of order');
  const [old, , , peer, mine] = body.project.clips;
  if (issue === 'title') Object.assign(body.project, { name: 'Elsewhere' });
  if (issue === 'prefix') old.gain = .5;
  if (issue === 'peer overlap') peer.start = 11;
  if (issue === 'gap') mine.start = 16;
  if (issue === 'wrong track') Object.assign(mine, { trackId: 'v', start: 21 });
  if (issue === 'second track') { Object.assign(peer, { trackId: 'u', start: 0 }); mine.start = 12; }
  if (issue === 'duplicate') peer.audioId = take.audioId;
  if (issue === 'old audio') peer.audioId = old.audioId;
  if (issue === 'offset') peer.offset = 1e-10;
  if (issue === 'length') peer.sourceDuration = 4;
  if (issue === 'gain') peer.gain = .9;
  if (issue === 'fade in') peer.fadeIn = .1;
  if (issue === 'fade out') peer.fadeOut = .1;
  if (issue === 'wrong take') mine.audioId = 'other';
  if (issue === 'wrong length') Object.assign(mine, { duration: 2, sourceDuration: 2 });
  const reply = appendReply(body, issue === 'revision' ? 4 : 3, issue === 'access' ? 'owner' : 'editor');
  if (issue === 'base') reply.headers.set('X-Story-Base', tag(2));
  if (issue === 'missing base') reply.headers.delete('X-Story-Base');
  if (issue === 'clip') reply.headers.set('X-Story-Clip-Id', peer.id);
  if (issue === 'missing clip') reply.headers.delete('X-Story-Clip-Id');
  send.mockResolvedValueOnce(reply);
  await place();
  expect(store.getState().project).toBe(original);
  expect(store.getState().server).toMatchObject({ revision: 1, placement: { phase: 'changed' } });
});

it('keeps single placement strict until the server advertises concurrent appends', async () => {
  send.mockResolvedValueOnce(response(appendStory(), 'editor'));
  await openProject({ ...row, role: 'editor' }, signal());
  send.mockResolvedValueOnce(appendReply());
  await place();
  const headers = new Headers(send.mock.calls[1][1]?.headers);
  expect(headers.get('If-Match')).toBe(tag(1));
  expect(headers.has('X-Story-Base')).toBe(false);
  expect(store.getState().server?.placement?.phase).toBe('changed');
});

it('refuses a placement whose end rounds back to its start', async () => {
  const body = appendStory();
  body.project.clips[0].start = 1e20;
  const opened = response(body, 'editor');
  opened.headers.set('X-Story-Append', '1');
  send.mockResolvedValueOnce(opened);
  await openProject({ ...row, role: 'editor' }, signal());
  body.project.clips.push({ ...takeClip, start: 1e20 });
  send.mockResolvedValueOnce(appendReply(body, 2));
  await place();
  expect(store.getState().server?.placement?.phase).toBe('changed');
});

it('rejects the same peer take twice in an otherwise consistent append chain', async () => {
  await openAppend();
  const body = appended();
  body.project.clips[4].start = 18;
  body.project.clips.splice(4, 0, { ...body.project.clips[3], id: 'again', start: 15 });
  send.mockResolvedValueOnce(appendReply(body, 4));
  await place();
  expect(store.getState().server?.placement?.phase).toBe('changed');
});

async function loseMove() {
  await merging();
  store.getState().moveClip('c', 14);
  const sent = store.getState().project;
  send.mockRejectedValueOnce(new Error('reply lost'));
  await expect(saveProject(signal())).rejects.toThrow();
  return { sent };
}

async function renamedReply(reply: Response, proof = true) {
  const body = await reply.json();
  body.project.name = 'Evening';
  if (proof) reply.headers.set('X-Story-Title-ETag', reply.headers.get('ETag')!);
  return Response.json(body, { headers: reply.headers, status: reply.status });
}

it.each(['failed dispatch', 'lost reply'])('retries a %s across a verified rename and keeps a queued cut', async loss => {
  const retry = await loseMove();
  store.getState().updateClip('c', { duration: 5 });
  const [move, cut] = store.getState().pendingEdits;
  const reply = merged(moved);
  const parent = loss === 'lost reply' ? 2 : 3;
  if (loss === 'lost reply') {
    reply.headers.set('X-Story-Edit-Revision', '2');
    reply.headers.set('X-Story-Committed-ETag', tag(2));
  }
  send.mockResolvedValueOnce(await renamedReply(reply));
  await saveProject(signal(), retry);
  expect(checkSubmission(1, 1)).toEqual(move);
  expect(checkSubmission(2, 1)).toEqual(move);
  expect(store.getState().pendingEdits).toEqual([cut]);
  expect(store.getState().server?.clean.name).toBe('Evening');
  expect(store.getState().project.name).toBe('Evening');
  const receipt = merged({ start: 14, duration: 5 }, {}, 4);
  receipt.headers.set('X-Story-Base', tag(parent));
  send.mockResolvedValueOnce(await renamedReply(receipt, parent === 2));
  await saveProject(signal());
  expect(checkSubmission(3, parent)).toEqual(cut);
  expect(store.getState().pendingEdits).toEqual([]);
  expect(store.getState().project).toBe(store.getState().server?.clean);
});

it('confirms a competing move and a verified rename against the same saved snapshot', async () => {
  const retry = await loseMove();
  const peer = { ...uncut, start: 12 };
  send.mockResolvedValueOnce(await renamedReply(conflict(12, 3, peer)));
  await saveProject(signal(), retry);
  const choice = store.getState().server!.position!;
  expect(choice).toMatchObject({ saved: 12, mine: 14, snapshot: { name: 'Evening' } });
  send.mockResolvedValueOnce(mergedStory(3, peer));
  await choosePosition(choice, 'saved');
  expect(store.getState().server?.position?.error).toBeTruthy();
  send.mockResolvedValueOnce(await renamedReply(mergedStory(3, peer), false));
  await choosePosition(store.getState().server!.position!, 'saved');
  expect(store.getState().pendingEdits).toEqual([]);
  expect(store.getState().project.name).toBe('Evening');
  expect(store.getState().project.clips[0].start).toBe(12);
});

it('keeps the original title on a recovered parent until the queued move confirms the rename', async () => {
  const retry = await loseMove();
  store.getState().moveClip('c', 22);
  const later = store.getState().pendingEdits[1];
  const peer = { ...uncut, start: 18 };
  const receipt = merged(peer, {}, 4);
  receipt.headers.set('X-Story-Edit-Revision', '2');
  receipt.headers.set('X-Story-Committed-ETag', tag(2));
  send.mockResolvedValueOnce(await renamedReply(receipt));
  await saveProject(signal(), retry);
  expect(store.getState().server).toMatchObject({ revision: 2, clean: { name: 'Harbor' } });
  expect(store.getState().pendingEdits).toEqual([later]);
  send.mockResolvedValueOnce(await renamedReply(conflict(18, 4, peer)));
  await saveProject(signal());
  expect(checkSubmission(3, 2)).toEqual(later);
  const choice = store.getState().server!.position!;
  expect(choice).toMatchObject({ saved: 18, mine: 22, snapshot: { name: 'Evening' } });
  send.mockResolvedValueOnce(await renamedReply(mergedStory(4, peer), false));
  await choosePosition(choice, 'saved');
  expect(store.getState().server).toMatchObject({ revision: 4, clean: { name: 'Evening' } });
  expect(store.getState().pendingEdits).toEqual([]);
});

it.each(['missing', 'wrong tag', 'duplicate', 'audio', 'track', 'one step', 'wrong role', 'unproved conflict'])(
  'keeps the queue when a rename receipt has %s', async fault => {
    const retry = await loseMove();
    const before = store.getState();
    const reply = fault === 'unproved conflict' ? conflict(12, 3, { duration: 6 }) : merged(moved, {}, fault === 'one step' ? 2 : 3);
    const renamed = await renamedReply(reply, fault !== 'missing' && fault !== 'unproved conflict');
    const body = await renamed.json();
    const headers = renamed.headers;
    if (fault === 'wrong tag') headers.set('X-Story-Title-ETag', tag(2));
    if (fault === 'duplicate') headers.append('X-Story-Title-ETag', tag(3));
    if (fault === 'audio') body.project.clips[0].audioId = 'replacement';
    if (fault === 'track') body.project.tracks[0].name = 'Elsewhere';
    if (fault === 'wrong role') headers.set('X-Story-Role', 'viewer');
    send.mockResolvedValueOnce(Response.json(body, { headers, status: renamed.status }));
    await expect(saveProject(signal(), retry)).rejects.toThrow();
    expect(store.getState()).toBe(before);
    expect(send).toHaveBeenCalledTimes(3);
  });

function recovered(clip: Fields = { start: 18, duration: 5 }, committed = 2) {
  const reply = merged(clip, { start: 30 }, 5);
  reply.headers.set('X-Story-Edit-Revision', String(committed));
  reply.headers.set('X-Story-Committed-ETag', tag(committed));
  return reply;
}

it.each([2, 3])('reconnects a lost receipt at %i to the latest version without undoing a newer move', async committed => {
  const retry = await loseMove();
  const [first] = store.getState().pendingEdits;
  send.mockResolvedValueOnce(recovered(undefined, committed));
  await saveProject(signal(), retry);
  expect(checkSubmission(1, 1)).toEqual(first);
  expect(checkSubmission(2, 1)).toEqual(first);
  expect(new Headers(send.mock.calls[1][1]?.headers).has('X-Story-Recover')).toBe(false);
  expect(new Headers(send.mock.calls[2][1]?.headers).get('X-Story-Recover')).toBe('1');
  const { project, server, pendingEdits } = store.getState();
  expect(project.clips[0]).toMatchObject({ start: 18, duration: 5 });
  expect(project.clips[1].start).toBe(30);
  expect(server?.clean).toBe(project);
  expect(server).toMatchObject({ etag: tag(5), revision: 5 });
  expect(pendingEdits).toEqual([]);
  expect(send).toHaveBeenCalledTimes(3);
});

it('reconnects a queued control with the committed base and preserves the next intent through another loss', async () => {
  const retry = await loseMove();
  store.getState().updateClip('c', { gain: .6 });
  const gain = store.getState().pendingEdits[1];
  send.mockResolvedValueOnce(recovered());
  const checking = saveProject(signal(), retry);
  store.getState().updateClip('other', { fadeIn: .75 });
  const fade = store.getState().pendingEdits[2];
  await checking;
  const { server, project, pendingEdits } = store.getState();
  expect(server?.clean.clips[0].gain).toBe(.4);
  expect(project.clips[0]).toMatchObject({ start: 18, duration: 5, gain: .6 });
  expect(project.clips[1]).toMatchObject({ start: 30, fadeIn: .75 });
  expect(pendingEdits).toEqual([gain, fade]);
  send.mockRejectedValueOnce(new Error('lost again'));
  await expect(saveProject(signal())).rejects.toThrow();
  const next = merged({ start: 18, duration: 5, gain: .6 }, { start: 30, fadeOut: .25 }, 7);
  next.headers.set('X-Story-Base', tag(2));
  next.headers.set('X-Story-Edit-Revision', '6');
  next.headers.set('X-Story-Committed-ETag', tag(6));
  send.mockResolvedValueOnce(next);
  await saveProject(signal(), { sent: project });
  expect(checkSubmission(3, 2)).toEqual(gain);
  expect(checkSubmission(4, 2)).toEqual(gain);
  expect(store.getState().pendingEdits).toEqual([fade]);
  const last = merged({ start: 18, duration: 5, gain: .6 }, { start: 30, fadeOut: .25, fadeIn: .75 }, 8);
  last.headers.set('X-Story-Base', tag(6));
  send.mockResolvedValueOnce(last);
  await saveProject(signal());
  expect(checkSubmission(5, 6)).toEqual(fade);
  expect(store.getState().pendingEdits).toEqual([]);
  expect(store.getState().server?.clean).toBe(store.getState().project);
});

it('rechecks a conflicting unsent move after reconnect from a proven single-step commit', async () => {
  const retry = await loseMove();
  store.getState().moveClip('c', 22);
  const before = store.getState();
  send.mockResolvedValueOnce(recovered());
  await saveProject(signal(), retry);
  expect(store.getState().server?.clean).toEqual(retry.sent);
  expect(store.getState().server?.etag).toBe(tag(2));
  expect(store.getState().project).toBe(before.project);
  expect(store.getState().pendingEdits).toEqual(before.pendingEdits.slice(1));
  const reply = merged({ start: 18, duration: 5 }, { start: 30 }, 5);
  reply.headers.delete('X-Story-Edit-Revision');
  reply.headers.set('X-Story-Conflict', 'move');
  send.mockResolvedValueOnce(new Response(reply.body, { headers: reply.headers, status: 412 }));
  await saveProject(signal());
  expect(checkSubmission(3, 2)).toEqual(before.pendingEdits[1]);
  expect(store.getState().server?.position).toMatchObject({ saved: 18, mine: 22 });
});

it.each(['missing', 'wrong tag', 'bad digest', 'duplicate tag', 'future', 'base', 'fractional', 'leading zero',
  'not retry', 'different id', 'parent', 'role', 'changed audio', 'title', 'extra', 'local change', 'pending conflict',
  'current', 'conflict'] as const)('keeps the reconnect queue intact for %s', async issue => {
  const retry = await loseMove();
  if (issue === 'pending conflict') store.getState().updateClip('c', { gain: .8 });
  const reply = recovered(issue === 'pending conflict' ? { start: 18, gain: .2 } : undefined, 3);
  const headers = reply.headers;
  const body = await reply.json();
  if (issue === 'missing') headers.delete('X-Story-Committed-ETag');
  if (issue === 'wrong tag') headers.set('X-Story-Committed-ETag', tag(2));
  if (issue === 'bad digest') headers.set('X-Story-Committed-ETag', '"3-short"');
  if (issue === 'duplicate tag') headers.append('X-Story-Committed-ETag', tag(3));
  if (issue === 'different id') headers.set('X-Story-Edit-Id', 'other');
  if (issue === 'parent') headers.set('X-Story-Base', tag(2));
  if (issue === 'role') headers.set('X-Story-Role', 'viewer');
  if (issue === 'changed audio') body.project.clips[1].audioId = 'another';
  if (issue === 'title') body.project.name = 'Other';
  if (issue === 'extra') body.project.clips.push({ ...otherClip, id: 'extra' });
  if (issue === 'local change') store.getState().addClip('t', 'local', 4);
  if (issue === 'current' || issue === 'future' || issue === 'base') {
    const n = issue === 'current' ? 5 : issue === 'base' ? 1 : 6;
    headers.set('X-Story-Edit-Revision', String(n));
    headers.set('X-Story-Committed-ETag', tag(n));
    body.project.clips[0].start = 14;
  }
  if (issue === 'fractional') headers.set('X-Story-Edit-Revision', '3.0');
  if (issue === 'leading zero') headers.set('X-Story-Edit-Revision', '03');
  if (issue === 'conflict') {
    headers.set('X-Story-Conflict', 'move');
    headers.delete('X-Story-Edit-Revision');
  }
  const before = store.getState();
  send.mockResolvedValueOnce(Response.json(body, { headers, status: issue === 'conflict' ? 412 : 200 }));
  await expect(saveProject(signal(), issue === 'not retry' ? undefined : retry)).rejects.toThrow();
  expect(store.getState()).toBe(before);
});

it.each(['metadata', 'late peer conflict', 'contradictory response', 'retired visit'])(
  'protects unsent work during reconnect with %s', async issue => {
    const retry = await loseMove();
    store.getState().moveClip('c', 22);
    const before = store.getState();
    const reply = recovered(undefined, issue === 'late peer conflict' ? 3 : 2);
    if (issue === 'contradictory response') reply.headers.set('X-Story-Conflict', 'move');
    const body = await reply.json();
    if (issue === 'metadata') body.project.clips[0].label = 'Changed';
    const received = Response.json(body, { headers: reply.headers });
    if (issue === 'retired visit') received.json = async () => {
      store.setState({ server: { ...before.server!, liveVisit: Symbol() } });
      return body;
    };
    send.mockResolvedValueOnce(received);
    if (issue === 'retired visit') await saveProject(signal(), retry);
    else await expect(saveProject(signal(), retry)).rejects.toThrow();
    expect(store.getState().project).toBe(before.project);
    expect(store.getState().pendingEdits).toBe(before.pendingEdits);
    expect(store.getState().server?.revision).toBe(1);
  });

it('holds a reconnect receipt until a local gesture becomes an unsent edit', async () => {
  const retry = await loseMove();
  const gesture = Symbol();
  store.setState({ gesture });
  send.mockResolvedValueOnce(recovered());
  const saving = saveProject(signal(), retry);
  await new Promise<void>(resolve => setTimeout(resolve, 10));
  const held = store.getState();
  store.getState().updateClip('other', { fadeOut: .25 });
  const edit = store.getState().pendingEdits.at(-1);
  store.setState({ gesture: undefined });
  await saving;
  expect(held.project).toBe(retry.sent);
  expect(store.getState().server?.revision).toBe(5);
  expect(store.getState().pendingEdits).toEqual([edit]);
  expect(store.getState().project.clips[1]).toMatchObject({ start: 30, fadeOut: .25 });
});

it.each(Object.entries(gestures))('respects a newer saved %s on reconnect after losing its receipt', async (kind, patch) => {
  await merging();
  store.getState().updateClip('c', patch);
  const sent = store.getState().project;
  send.mockRejectedValueOnce(new Error('lost'));
  await expect(saveProject(signal())).rejects.toThrow();
  // A newer gesture can restore a previous value. The receipt still
  // acknowledges exactly one edit and must never reinstate our old value.
  send.mockResolvedValueOnce(recovered({}));
  await saveProject(signal(), { sent });
  expect(checkSubmission(2, 1).kind).toBe(kind);
  expect(store.getState().server?.revision).toBe(5);
  expect(store.getState().project.clips[0]).toMatchObject(firstClip);
  expect(store.getState().pendingEdits).toEqual([]);
});

it('rejects a malformed offline grant in a refreshed library', async () => {
  send.mockResolvedValueOnce(Response.json({ projects: [{ ...writer, canDownload: 'yes' }] }));
  await expect(listProjects(signal())).rejects.toThrow();
});

it('blocks stale placement retries, saves and playback after the access watch stops the visit', async () => {
  const clean = await prepareTake('editor');
  store.setState(state => ({ server: { ...state.server!, liveStopped: 'denied',
    placement: { phase: 'retry', take } } }));
  await place(signal(), true);
  expect(send).not.toHaveBeenCalled();
  await expect(projectAudio(row.id, 'a')).rejects.toMatchObject({ reason: 'access' });
  store.setState({ project: { ...clean } });
  await expect(saveProject(signal())).rejects.toThrow(/editing access/);
  expect(send).not.toHaveBeenCalled();
});

it.each(['denied', 'reopened'])('rejects delayed audio when the access watch visit is %s', async change => {
  const first = response();
  first.headers.set('X-Story-Live', '1');
  send.mockResolvedValueOnce(first);
  await openProject(row, signal());
  let resume!: (value: Response) => void;
  send.mockReturnValueOnce(new Promise(resolve => { resume = resolve; }));
  const audio = projectAudio(row.id, 'a');
  if (change === 'reopened') await prepareTake();
  else store.setState(state => ({ server: { ...state.server!, liveStopped: 'denied' } }));
  resume(new Response('bytes', { headers: { 'content-type': 'audio/wav' } }));
  await expect(audio).rejects.toMatchObject({ reason: 'access' });
});

it.each(['left', 'right', 'same', 'second', 'crossed'] as const)(
  'checks a queued %s cut against its original geometry after a merged gain', async kind => {
    await merging();
    const mine = kind === 'right' ? right(5) : kind === 'crossed' ? left(5.5) : left(.5);
    const peer = kind === 'right' ? left(.5) : kind === 'same' ? left(1) : right(5);
    const ack = { ...peer, gain: .7 };
    const { updateClip, moveClip } = store.getState();
    updateClip('c', { gain: .7 });
    updateClip('c', mine);
    moveClip('other', 28);
    const [gain, cut, bed] = store.getState().pendingEdits;
    send.mockResolvedValueOnce(merged(ack)).mockResolvedValueOnce(mergedStory(3, ack));
    await saveProject(signal());
    expect(checkSubmission(1, 1)).toEqual(gain);
    expect(send.mock.calls[2][1]?.method).toBe('GET');
    expect(store.getState().server?.clean.clips[0]).toMatchObject(ack);
    expect(store.getState().project.clips[0]).toMatchObject({ ...mine, gain: .7 });
    expect(store.getState().pendingEdits).toEqual([cut, bed]);
    const saved = kind === 'second' ? right(4) : peer;
    const revision = kind === 'second' ? 4 : 3;
    const automatic = kind === 'right' || kind === 'left';
    const reply = timingReply(kind === 'same' || kind === 'second' ? 'timing' : 'edges', saved, revision);
    reply.headers.set('X-Story-Base', tag(1));
    send.mockResolvedValueOnce(reply);
    await saveProject(signal());
    expect(checkSubmission(3, 1)).toEqual(cut);
    if (!automatic) {
      const choice = store.getState().server!.position!;
      expect(choice).toMatchObject({ timing: true, mine, saved });
      send.mockResolvedValueOnce(mergedStory(revision, { ...saved, gain: .7 }));
      await choosePosition(choice, 'mine');
    }
    const after = automatic ? { ...left(.5), duration: 4.5 } : mine;
    const [replacement, remaining] = store.getState().pendingEdits;
    expect(remaining).toBe(bed);
    expect(replacement).toMatchObject({ kind: 'timing', before: saved, after, baseRevision: revision });
    expect(replacement.editId).not.toBe(cut.editId);
    const final = { ...after, gain: .7 };
    send.mockResolvedValueOnce(merged(final, {}, revision + 1));
    await saveProject(signal());
    expect(checkSubmission(send.mock.calls.length - 1, revision)).toEqual(replacement);
    const receipt = merged(final, { start: 28 }, revision + 2);
    receipt.headers.set('X-Story-Base', tag(1));
    send.mockResolvedValueOnce(receipt);
    await saveProject(signal());
    expect(checkSubmission(send.mock.calls.length - 1, 1)).toEqual(bed);
    expect(store.getState().pendingEdits).toHaveLength(0);
    expect(store.getState().project).toBe(store.getState().server?.clean);
  });

it.each(['mine', 'saved'] as const)('compares a move with a later left trim as one timing choice and keeps %s', async use => {
  await merging();
  const mine = { ...left(.5), start: 14.5 };
  const saved = { ...uncut, start: 12 };
  const { moveClip, updateClip } = store.getState();
  moveClip('c', 14);
  updateClip('c', mine);
  moveClip('other', 28);
  const original = store.getState().pendingEdits;
  send.mockResolvedValueOnce(conflict(12, 2, saved));
  await saveProject(signal());
  expect(checkSubmission(1, 1)).toEqual(original[0]);
  const choice = store.getState().server!.position!;
  expect(choice).toMatchObject({ timing: true, mine, saved });
  expect(store.getState().pendingEdits).toBe(original);
  send.mockResolvedValueOnce(mergedStory(2, saved));
  await choosePosition(choice, use);
  if (use === 'mine') {
    expect(store.getState().pendingEdits[0]).toMatchObject({ kind: 'timing', before: saved, after: mine });
    const newer = right(5);
    const second = conflict(10, 3, newer);
    second.headers.set('X-Story-Conflict', 'timing');
    send.mockResolvedValueOnce(second);
    await saveProject(signal());
    const again = store.getState().server!.position!;
    expect(again).toMatchObject({ timing: true, mine, saved: newer });
    send.mockResolvedValueOnce(mergedStory(3, newer));
    await choosePosition(again, 'mine');
    send.mockResolvedValueOnce(merged(mine, {}, 4));
    await saveProject(signal());
    expect(checkSubmission(send.mock.calls.length - 1, 3)).toMatchObject({ kind: 'timing', before: newer, after: mine });
  }
  expect(store.getState().pendingEdits).toEqual([original[2]]);
  const final = use === 'mine' ? mine : saved;
  const receipt = merged(final, { start: 28 }, use === 'mine' ? 5 : 3);
  receipt.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(receipt);
  await saveProject(signal());
  expect(checkSubmission(send.mock.calls.length - 1, 1)).toEqual(original[2]);
  expect(store.getState().pendingEdits).toHaveLength(0);
  expect(store.getState().project.clips[0]).toMatchObject(final);
});

it.each(['mine', 'saved'] as const)('rechecks a second gain after a lost merged gain and keeps %s', async use => {
  await merging();
  store.getState().updateClip('c', { gain: .6 });
  const sent = store.getState().project;
  send.mockRejectedValueOnce(new Error('lost merged reply'));
  await expect(saveProject(signal())).rejects.toThrow();
  store.getState().updateClip('c', { gain: .7 });
  const [first, second] = store.getState().pendingEdits;
  const current = { start: 14, gain: .5 };
  const reply = merged(current, {}, 4);
  reply.headers.set('X-Story-Edit-Revision', '3');
  reply.headers.set('X-Story-Committed-ETag', tag(3));
  send.mockResolvedValueOnce(reply).mockResolvedValueOnce(mergedStory(4, current));
  await saveProject(signal(), { sent });
  expect(checkSubmission(2, 1)).toEqual(first);
  expect(store.getState().pendingEdits).toEqual([second]);
  expect(store.getState().project.clips[0]).toMatchObject({ start: 14, gain: .7 });
  const comparison = settingConflict(current, 4);
  comparison.headers.set('X-Story-Base', tag(3));
  send.mockResolvedValueOnce(comparison);
  await saveProject(signal());
  expect(checkSubmission(4, 3)).toEqual(second);
  const choice = store.getState().server!.position!;
  expect(choice).toMatchObject({ setting: 'gain', mine: .7, saved: .5 });
  send.mockResolvedValueOnce(mergedStory(4, current));
  await choosePosition(choice, use);
  if (use === 'mine') {
    send.mockResolvedValueOnce(merged({ start: 14, gain: .7 }, {}, 5));
    await saveProject(signal());
    expect(checkSubmission(6, 4)).toMatchObject({ kind: 'gain', before: .5, after: .7 });
  }
  expect(store.getState().pendingEdits).toEqual([]);
  expect(store.getState().project.clips[0]).toMatchObject({ start: 14, gain: use === 'mine' ? .7 : .5 });
});

it.each(['left', 'right'] as const)('combines a repeated %s trim with an opposing edge and retains a later move', async kind => {
  await merging();
  const { updateClip, moveClip } = store.getState();
  updateClip('c', kind === 'left' ? left(.5) : right(5.5));
  updateClip('c', kind === 'left' ? left(.75) : right(5));
  moveClip('other', 28);
  const bed = store.getState().pendingEdits[2];
  const saved = kind === 'left' ? right(5) : left(.75);
  send.mockResolvedValueOnce(timingReply('edges', saved));
  await saveProject(signal());
  expect(store.getState().server?.position).toBeUndefined();
  expect(store.getState().pendingEdits).toEqual([
    expect.objectContaining({ kind: 'timing', before: saved, after: { ...left(.75), duration: 4.25 } }), bed,
  ]);
});

it.each([
  ['trimEnd', 'trimEnd'], ['move', 'trimEnd'], ['move', 'move'], ['trimEnd', 'move'],
] as const)('keeps the independent edit with %s first and a competing %s', async (first, disputed) => {
  for (const use of ['saved', 'mine'] as const) {
    store.setState(store.getInitialState(), true);
    send.mockClear();
    await merging();
    const { updateClip, moveClip } = store.getState();
    if (first === 'move') moveClip('c', 14);
    updateClip('c', { duration: 5 });
    if (first === 'trimEnd') moveClip('c', 14);
    const [original, later] = store.getState().pendingEdits;
    const cut = disputed === 'trimEnd';
    const peer = cut ? right(4) : { ...uncut, start: 12 };
    const saved = first === disputed ? peer : { ...peer, ...(cut ? { start: 14 } : { duration: 5 }) };
    const revision = first === disputed ? 2 : 3;
    if (first !== disputed) {
      send.mockResolvedValueOnce(merged(saved)).mockResolvedValueOnce(mergedStory(3, saved));
      await saveProject(signal());
      expect(checkSubmission(1, 1)).toEqual(original);
      expect(store.getState().pendingEdits).toEqual([later]);
    }
    const reply = conflict(saved.start, revision, saved);
    if (cut) reply.headers.set('X-Story-Conflict', 'timing');
    send.mockResolvedValueOnce(reply);
    await saveProject(signal());
    expect(checkSubmission(send.mock.calls.length - 1, first === disputed ? 1 : 3))
      .toEqual(first === disputed ? original : later);
    const choice = store.getState().server!.position!;
    send.mockResolvedValueOnce(mergedStory(revision, saved));
    await choosePosition(choice, use);
    const final = { ...uncut, start: !cut && use === 'saved' ? 12 : 14, duration: cut && use === 'saved' ? 4 : 5 };
    expect(store.getState().project.clips[0]).toMatchObject(final);
    if (use === 'mine') {
      const resolved = cut ? { ...saved, duration: 5 } : { ...saved, start: 14 };
      send.mockResolvedValueOnce(merged(resolved, {}, revision + 1));
      await saveProject(signal());
      expect(checkSubmission(send.mock.calls.length - 1, revision)).toMatchObject({
        kind: disputed, baseRevision: revision, before: cut ? 4 : 12, after: cut ? 5 : 14,
      });
    }
    if (first === disputed) {
      expect(store.getState().pendingEdits).toEqual([later]);
      const receipt = merged(final, {}, use === 'mine' ? 4 : 3);
      receipt.headers.set('X-Story-Base', tag(1));
      send.mockResolvedValueOnce(receipt);
      await saveProject(signal());
      expect(checkSubmission(send.mock.calls.length - 1, 1)).toEqual(later);
    }
    expect(store.getState().pendingEdits).toEqual([]);
    expect(store.getState().server?.clean.clips[0]).toMatchObject(final);
  }
});

it('retains the original move when a replacement right cut races another cut', async () => {
  await merging();
  store.getState().updateClip('c', right(5));
  store.getState().moveClip('c', 14);
  const [cut, move] = store.getState().pendingEdits;
  send.mockResolvedValueOnce(timingReply('timing', right(4)));
  await saveProject(signal());
  send.mockResolvedValueOnce(mergedStory(3, { ...right(4), gain: .7 }));
  await choosePosition(store.getState().server!.position!, 'mine');
  const replacement = store.getState().pendingEdits[0];
  expect(replacement.editId).not.toBe(cut.editId);
  send.mockResolvedValueOnce(timingReply('timing', right(3), 4));
  await saveProject(signal());
  expect(checkSubmission(3, 3)).toEqual(replacement);
  const choice = store.getState().server!.position!;
  expect(choice).toMatchObject({ timing: true, durationOnly: true, mine: right(5), saved: right(3) });
  send.mockResolvedValueOnce(mergedStory(4, { ...right(3), gain: .7 }));
  await choosePosition(choice, 'saved');
  expect(store.getState().pendingEdits).toEqual([move]);
  const receipt = merged({ ...moved, duration: 3, gain: .7 }, {}, 5);
  receipt.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(receipt);
  await saveProject(signal());
  expect(checkSubmission(5, 1)).toEqual(move);
  expect(store.getState().server?.clean.clips[0]).toMatchObject({ start: 14, duration: 3 });
});

it('settles an equal right trim without discarding a pending move on the same clip', async () => {
  await merging();
  store.getState().updateClip('c', right(5));
  store.getState().moveClip('c', 14);
  const move = store.getState().pendingEdits[1];
  send.mockResolvedValueOnce(timingReply('timing', right(5)));
  await saveProject(signal());
  expect(store.getState().server?.position).toBeUndefined();
  expect(store.getState().pendingEdits).toEqual([move]);
  const receipt = merged({ ...right(5), gain: .7, start: 14 }, {}, 4);
  receipt.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(receipt);
  await saveProject(signal());
  expect(checkSubmission(2, 1)).toEqual(move);
  expect(store.getState().project.clips[0]).toMatchObject({ start: 14, duration: 5 });
});

it('keeps the original parent for a setting that returned to its original value during another dispute', async () => {
  await merging();
  const { updateClip, moveClip } = store.getState();
  updateClip('c', { gain: .7 });
  updateClip('c', { fadeOut: .2 });
  moveClip('other', 28);
  const [, fade, bed] = store.getState().pendingEdits;
  const remote = { gain: .6, fadeOut: 0 };
  send.mockResolvedValueOnce(settingConflict(remote, 4));
  await saveProject(signal());
  send.mockResolvedValueOnce(mergedStory(4, remote));
  await choosePosition(store.getState().server!.position!, 'mine');
  send.mockResolvedValueOnce(merged({ gain: .7 }, {}, 5));
  await saveProject(signal());
  send.mockResolvedValueOnce(new Response(null, { status: 412 }));
  await expect(saveProject(signal())).rejects.toThrow();
  expect(checkSubmission(4, 1)).toEqual(fade);
  expect(store.getState().pendingEdits).toEqual([fade, bed]);
});

it.each(['next', 'advanced', 'interleaved', 'recovered', 'crossed'] as const)(
  'keeps a queued trim’s original bounds through the %s move receipt after a merged gain', async path => {
    await merging();
    const { updateClip, moveClip } = store.getState();
    updateClip('c', { gain: .7 });
    const peer = { ...right(5), gain: .7 };
    send.mockResolvedValueOnce(merged(peer)).mockResolvedValueOnce(mergedStory(3, peer));
    const gain = saveProject(signal());
    moveClip('c', 14);
    if (path === 'interleaved') {
      updateClip('other', { gain: .55 });
      moveClip('c', 16);
    }
    const start = path === 'interleaved' ? 16 : 14;
    const delta = path === 'crossed' ? 5.5 : .5;
    const mine = { ...left(delta), start: start + delta };
    updateClip('c', mine);
    const trim = store.getState().pendingEdits.at(-1)!;
    await gain;

    const saved = { ...right(5), start };
    const advanced = path === 'advanced';
    const recovered = path === 'recovered';
    const second = advanced || path === 'interleaved' ? { gain: .55 } : {};
    const ack = merged({ ...peer, start: 14, duration: recovered ? 4 : 5 },
      advanced ? second : {}, advanced || recovered ? 5 : 4);
    ack.headers.set('X-Story-Base', tag(1));
    if (recovered) {
      ack.headers.set('X-Story-Committed-ETag', tag(4));
      ack.headers.set('X-Story-Edit-Revision', '4');
    }
    send.mockResolvedValueOnce(ack);
    await saveProject(signal(), recovered ? { sent: store.getState().project } : undefined);
    expect(checkSubmission(3, 1).kind).toBe('move');
    if (path === 'interleaved') {
      send.mockResolvedValueOnce(merged({ ...peer, start: 14 }, second, 5));
      await saveProject(signal());
      send.mockResolvedValueOnce(merged({ ...peer, start }, second, 6));
      await saveProject(signal());
    }
    const parent = advanced ? 5 : path === 'interleaved' ? 6 : 4;
    expect(store.getState().server?.clean.clips[0]).toMatchObject(saved);
    expect(store.getState().project.clips[0]).toMatchObject(mine);
    expect(store.getState().pendingEdits).toEqual([trim]);
    const current = recovered ? { ...saved, duration: 4 } : saved;
    send.mockResolvedValueOnce(timingReply(recovered ? 'timing' : 'edges', current, recovered ? 5 : parent, second));
    await saveProject(signal());
    expect(checkSubmission(send.mock.calls.length - 1, parent)).toEqual(trim);
    if (recovered || path === 'crossed') {
      expect(store.getState().server?.position).toMatchObject({ timing: true, saved: current, mine });
      expect(store.getState().pendingEdits).toEqual([trim]);
      return;
    }
    const joint = { ...mine, duration: 4.5 };
    expect(store.getState().server?.position).toBeUndefined();
    expect(store.getState().pendingEdits).toMatchObject([{
      kind: 'timing', before: saved, after: joint, baseRevision: parent,
    }]);
    send.mockResolvedValueOnce(merged({ ...joint, gain: .7 }, second, parent + 1));
    await saveProject(signal());
    expect(store.getState().pendingEdits).toEqual([]);
    expect(store.getState().server?.clean.clips[0]).toMatchObject(joint);
  });

it('compares two right cuts after a gain and move without merging the same edge', async () => {
  await merging();
  const { updateClip, moveClip } = store.getState();
  updateClip('c', { gain: .7 });
  moveClip('c', 14);
  updateClip('c', { duration: 4 });
  const peer = { ...right(5), gain: .7 };
  send.mockResolvedValueOnce(merged(peer)).mockResolvedValueOnce(mergedStory(3, peer));
  await saveProject(signal());
  const saved = { ...moved, duration: 5 };
  send.mockImplementationOnce(async (_, init) => {
    const ack = merged({ ...saved, gain: .7 }, {}, 4);
    ack.headers.set('X-Story-Base', new Headers(init?.headers).get('X-Story-Base')!);
    return ack;
  });
  await saveProject(signal());
  send.mockResolvedValueOnce(timingReply('timing', saved, 4));
  await saveProject(signal());
  expect(checkSubmission(4, 4)).toMatchObject({ kind: 'trimEnd', before: 6, after: 4 });
  expect(store.getState().server?.position).toMatchObject({
    timing: true, durationOnly: true, saved, mine: { ...moved, duration: 4 },
  });
});

it('uses the accepted same-clip move as the parent of a queued left trim crossing a peer right cut', async () => {
  await merging();
  const { moveClip, updateClip } = store.getState();
  moveClip('c', 14);
  updateClip('c', { start: 14.5, offset: 1.75, duration: 5.5 });
  const trim = store.getState().pendingEdits[1];
  const remote = { ...right(5), start: 14 };
  send.mockResolvedValueOnce(merged(remote)).mockResolvedValueOnce(mergedStory(3, remote));
  await saveProject(signal());
  const reply = conflict(14, 3, remote);
  reply.headers.set('X-Story-Conflict', 'edges');
  send.mockResolvedValueOnce(reply);
  await saveProject(signal());
  expect(checkSubmission(3, 3)).toEqual(trim);
  expect(store.getState().server?.position).toBeUndefined();
  expect(store.getState().pendingEdits).toMatchObject([{
    kind: 'timing', before: remote, after: { start: 14.5, offset: 1.75, duration: 4.5 },
  }]);
});

it('ties a new adjustment during replacement to its own receipt across an older queued parent', async () => {
  await merging();
  const { updateClip, moveClip } = store.getState();
  updateClip('c', { gain: .7 });
  moveClip('other', 28);
  send.mockResolvedValueOnce(settingConflict({ gain: .5 }));
  await saveProject(signal());
  send.mockResolvedValueOnce(mergedStory(2, { gain: .5 }));
  await choosePosition(store.getState().server!.position!, 'mine');
  send.mockResolvedValueOnce(merged({ gain: .7 }));
  const saving = saveProject(signal());
  updateClip('c', { gain: .8 });
  const [, bed, adjust] = store.getState().pendingEdits;
  await saving;
  const moved = merged({ gain: .7 }, { start: 28 }, 4);
  moved.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(moved);
  await saveProject(signal());
  expect(checkSubmission(4, 1)).toEqual(bed);
  const reply = merged({ gain: .8 }, { start: 28 }, 5);
  reply.headers.set('X-Story-Base', tag(3));
  send.mockResolvedValueOnce(reply);
  await saveProject(signal());
  expect(checkSubmission(5, 3)).toEqual(adjust);
  expect(adjust).toMatchObject({ baseRevision: 2, before: .7, after: .8 });
  expect(store.getState().pendingEdits).toEqual([]);
});

it.each([
  ['move', moved, { ...uncut, start: 12 }, 'trimStart', { ...left(.5), start: 14.5 }, 3],
  ['trimEnd', right(5), right(4), 'trimStart', { ...left(.5), duration: 4.5 }, 3],
  ['timing', left(1), left(2), 'move', { ...left(1), start: 14 }, 3],
  ['timing', left(1), left(2), 'trimEnd', { ...left(1), duration: 4 }, 3],
  ['move', moved, { ...uncut, start: 12 }, 'trimEnd', { ...moved, duration: 5 }, 4],
  ['trimEnd', right(5), right(4), 'move', { ...right(5), start: 14 }, 4],
] as const)('tracks a %s replacement across an older gain when a new gesture starts in flight (%#)',
  async (kind, mine, saved, later, final, parent) => {
    await merging();
    const { updateClip } = store.getState();
    updateClip('c', mine);
    updateClip('other', { gain: .7 });
    const dispute = conflict(saved.start, 2, saved);
    if (kind !== 'move') dispute.headers.set('X-Story-Conflict', 'timing');
    send.mockResolvedValueOnce(dispute).mockResolvedValueOnce(mergedStory(2, saved));
    await saveProject(signal());
    await choosePosition(store.getState().server!.position!, 'mine');
    send.mockResolvedValueOnce(merged(mine));
    const saving = saveProject(signal());
    updateClip('c', final);
    const [replacement, gain, gesture] = store.getState().pendingEdits;
    await saving;
    expect(checkSubmission(3, 2)).toEqual(replacement);
    expect(replacement.kind).toBe(kind);
    expect(gesture).toMatchObject({ kind: later, baseRevision: 2 });

    const adjusted = merged(mine, { gain: .7 }, 4);
    adjusted.headers.set('X-Story-Base', tag(1));
    send.mockResolvedValueOnce(adjusted);
    await saveProject(signal());
    expect(checkSubmission(4, 1)).toEqual(gain);

    const reply = merged(final, { gain: .7 }, 5);
    reply.headers.set('X-Story-Base', tag(parent));
    send.mockResolvedValueOnce(reply);
    await saveProject(signal());
    expect(checkSubmission(5, parent)).toEqual(gesture);
    expect(store.getState().pendingEdits).toEqual([]);
    expect(store.getState().server?.clean.clips[0]).toMatchObject(final);
  });

it.each(['older receipt', 'older comparison', 'wrong tag', 'different clip'] as const)(
  'keeps the reopened journal after an inconsistent replay (%s)', async fault => {
    await merging();
    store.getState().moveClip('c', 14);
    const { server, project, pendingEdits } = store.getState();
    const flush = vi.fn<OnlineJournal['flush']>().mockResolvedValue(undefined);
    const journal = { recovered: pendingEdits[0], flush, close: vi.fn(), discard: vi.fn(), write: vi.fn() };
    vi.mocked(resumeEdits).mockResolvedValueOnce({ journal, restored: {
      clean: server!.clean, project, pendingEdits: [...pendingEdits], etag: tag(1), revision: 1,
    } });

    // Our move committed at 2. Another writer moved the clip again before
    // the fresh read at 3. Only the receipt may describe an older revision.
    const latest = { start: 18 };
    const fresh = mergedStory(3, latest);
    for (const flag of ['Live', 'Edits', 'Merge']) fresh.headers.set('X-Story-' + flag, '1');
    function receipt(revision: number, second: Fields = {}) {
      const reply = merged(latest, second, revision);
      reply.headers.set('X-Story-Edit-Revision', '2');
      reply.headers.set('X-Story-Committed-ETag', tag(2));
      return reply;
    }
    const stale = fault === 'older receipt' ? merged(moved, {}, 2) :
      fault === 'older comparison' ? conflict(12, 2, { duration: 6 }) :
      receipt(3, fault === 'different clip' ? { start: 30 } : {});
    if (fault === 'wrong tag') stale.headers.set('ETag', tag(3).replaceAll('a', 'b'));
    send.mockClear().mockResolvedValueOnce(fresh).mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(receipt(fault === 'older receipt' ? 4 : 3));
    store.setState(store.getInitialState(), true);
    const stop = startAutosave();
    try {
      expect(await openProject(row, signal())).toBe(true);
      await vi.waitFor(() => expect(store.getState().saving).toBe(false));
      const state = store.getState();
      expect(state.pendingEdits).toEqual(pendingEdits);
      expect(state.server?.clean).not.toBe(state.project);
      expect(state.server?.position).toBeUndefined();
      expect(state.saveError).toBeDefined();
      expect(flush.mock.calls.every(([s]) => s.pendingEdits.length === 1)).toBe(true);
      expect(journal.discard).not.toHaveBeenCalled();
      expect(checkSubmission(1, 1)).toEqual(pendingEdits[0]);
      state.saveError!.retry();
      await vi.waitFor(() => expect(store.getState().pendingEdits).toEqual([]));
      expect(checkSubmission(2, 1)).toEqual(pendingEdits[0]);
      expect(store.getState().project.clips[0].start).toBe(18);
      expect(store.getState().server?.clean).toBe(store.getState().project);
    } finally { stop(); }
  });

const both = { ...moved, duration: 5 };
const adjustedCut = { start: 14.5, offset: 1.75, duration: 4.5 };

async function interposedEdit(first: 'move' | 'trimEnd' = 'move', gain = false) {
  await merging();
  const { moveClip, updateClip } = store.getState();
  const moving = first === 'move';
  if (moving) moveClip('c', 14);
  updateClip('c', { duration: 5 });
  if (!moving) moveClip('c', 14);
  const original = store.getState().pendingEdits[1];
  if (gain) updateClip('other', { gain: .7 });
  const control = store.getState().pendingEdits[2];
  const peer = moving ? { ...uncut, start: 12 } : right(4);
  const dispute = conflict(peer.start, 2, peer);
  if (!moving) dispute.headers.set('X-Story-Conflict', 'timing');
  send.mockResolvedValueOnce(dispute).mockResolvedValueOnce(mergedStory(2, peer));
  await saveProject(signal());
  await choosePosition(store.getState().server!.position!, 'mine');
  send.mockResolvedValueOnce(merged(moving ? moved : right(5)));
  const saving = saveProject(signal());
  updateClip('c', adjustedCut);
  const leftCut = store.getState().pendingEdits.at(-1)!;
  await saving;
  expect(checkSubmission(3, 2)).toMatchObject({ kind: first, before: moving ? 12 : 4, after: moving ? 14 : 5 });
  expect(store.getState().pendingEdits).toEqual(gain ? [original, control, leftCut] : [original, leftCut]);
  return { original, control, leftCut };
}

it.each(['move', 'trimEnd'] as const)('joins the interposed local timing after a %s replacement', async first => {
  const { original, leftCut } = await interposedEdit(first);
  const ack = merged(both, {}, 4);
  ack.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(ack);
  await saveProject(signal());
  expect(checkSubmission(4, 1)).toEqual(original);

  send.mockImplementationOnce(async (_, init) => {
    if (new Headers(init?.headers).get('X-Story-Base') === tag(3)) {
      const comparison = conflict(14, 4, both);
      comparison.headers.set('X-Story-Base', tag(3));
      comparison.headers.set('X-Story-Conflict', first === 'move' ? 'edges' : 'timing');
      return comparison;
    }
    throw new Error('Lost reply');
  });
  const sent = store.getState().project;
  await expect(saveProject(signal())).rejects.toThrow(/reach Projects/);
  const combined = checkSubmission(5, 4);
  expect(combined).toMatchObject({ kind: 'timing', before: both, after: adjustedCut, baseRevision: 4 });
  expect(combined.editId).not.toBe(leftCut.editId);
  expect(store.getState().pendingEdits).toEqual([combined]);
  send.mockResolvedValueOnce(merged(adjustedCut, {}, 5));
  await saveProject(signal(), { sent });
  expect(checkSubmission(6, 4)).toEqual(combined);
  expect(store.getState().pendingEdits).toEqual([]);
  expect(store.getState().server?.clean.clips[0]).toMatchObject(adjustedCut);
});

it('does not rebase across a peer move before the interposed right cut commits', async () => {
  const { leftCut } = await interposedEdit();
  const latest = { ...both, start: 18 };
  const ack = merged(latest, {}, 5);
  ack.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(ack).mockResolvedValueOnce(mergedStory(5, latest));
  await saveProject(signal());
  expect(store.getState().pendingEdits).toEqual([leftCut]);
  const comparison = conflict(18, 5, latest);
  comparison.headers.set('X-Story-Base', tag(3));
  comparison.headers.set('X-Story-Conflict', 'timing');
  send.mockResolvedValueOnce(comparison);
  await saveProject(signal());
  expect(checkSubmission(6, 3)).toEqual(leftCut);
  expect(store.getState().server?.position).toMatchObject({ timing: true, saved: latest, mine: adjustedCut });
});

it('keeps the original left gesture if its restored parent differs from the interposed right cut baseline', async () => {
  const { original: rightCut, leftCut } = await interposedEdit();
  const { server, project, pendingEdits } = store.getState();
  vi.mocked(resumeEdits).mockImplementationOnce(async (_, __, parents) => {
    parents.set(rightCut, tag(1));
    parents.set(leftCut, tag(3).replaceAll('a', 'b'));
    return {
      journal: { recovered: rightCut, flush: vi.fn(), close: vi.fn(), discard: vi.fn(), write: vi.fn() },
      restored: { clean: server!.clean, project, pendingEdits: [...pendingEdits], etag: tag(3), revision: 3 },
    };
  });
  const fresh = mergedStory(4, both);
  for (const flag of ['Live', 'Edits', 'Merge']) fresh.headers.set('X-Story-' + flag, '1');
  const ack = merged(both, {}, 4);
  ack.headers.set('X-Story-Base', tag(1));
  send.mockResolvedValueOnce(fresh).mockResolvedValueOnce(ack);
  store.setState(store.getInitialState(), true);
  expect(await openProject(row, signal())).toBe(true);
  await saveProject(signal());
  expect(store.getState().pendingEdits).toEqual([leftCut]);
});

it.each([
  ['move', 'rename'], ['trimEnd', 'rename'], ['move', 'gain'], ['trimEnd', 'gain'],
] as const)('pins the joined cut after a %s replacement across a %s', async (first, action) => {
  const rename = action === 'rename';
  const { original, control, leftCut } = await interposedEdit(first, !rename);
  const ack = merged(both, {}, rename ? 5 : 4);
  ack.headers.set('X-Story-Base', tag(1));
  if (rename) {
    const sent = store.getState().project;
    send.mockRejectedValueOnce(new Error('Lost reply'));
    await expect(saveProject(signal())).rejects.toThrow();
    ack.headers.set('X-Story-Edit-Revision', '4');
    ack.headers.set('X-Story-Committed-ETag', tag(4));
    send.mockResolvedValueOnce(await renamedReply(ack));
    await saveProject(signal(), { sent });
    expect(checkSubmission(5, 1)).toEqual(original);
    expect(store.getState().project.name).toBe('Evening');
  } else {
    send.mockResolvedValueOnce(ack);
    await saveProject(signal());
    expect(store.getState().pendingEdits[0]).toEqual(control);
    send.mockResolvedValueOnce(merged(both, { gain: .7 }, 5));
    await saveProject(signal());
    expect(checkSubmission(5, 4)).toEqual(control);
  }
  expect(checkSubmission(4, 1)).toEqual(original);
  const reply = merged(adjustedCut, rename ? {} : { gain: .7 }, 6);
  reply.headers.set('X-Story-Base', tag(4));
  send.mockResolvedValueOnce(rename ? await renamedReply(reply) : reply);
  await saveProject(signal());
  const joined = checkSubmission(6, 4);
  expect(joined).toMatchObject({ kind: 'timing', before: both, after: adjustedCut, baseRevision: 4 });
  expect(joined.editId).not.toBe(leftCut.editId);
  const { project, server, pendingEdits } = store.getState();
  expect(pendingEdits).toEqual([]);
  expect(server?.clean).toBe(project);
  expect(project.clips[0]).toMatchObject(adjustedCut);
  if (rename) expect(project.name).toBe('Evening');
  else expect(project.clips[1].gain).toBe(.7);
});

it.each(['move', 'trimEnd'] as const)('rechecks a peer cut after a recovered %s replacement sequence', async first => {
  await interposedEdit(first);
  const sent = store.getState().project;
  send.mockRejectedValueOnce(new Error('Lost reply'));
  await expect(saveProject(signal())).rejects.toThrow();
  const peer = { ...both, duration: 4 };
  const retry = merged(peer, {}, 5);
  retry.headers.set('X-Story-Base', tag(1));
  retry.headers.set('X-Story-Edit-Revision', '4');
  retry.headers.set('X-Story-Committed-ETag', tag(4));
  send.mockResolvedValueOnce(retry);
  await saveProject(signal(), { sent });
  const comparison = conflict(peer.start, 5, peer);
  comparison.headers.set('X-Story-Conflict', 'timing');
  comparison.headers.set('X-Story-Base', tag(4));
  send.mockResolvedValueOnce(comparison);
  await saveProject(signal());
  expect(checkSubmission(6, 4)).toMatchObject({ kind: 'timing', before: both, after: adjustedCut, baseRevision: 4 });
  expect(store.getState().server?.position).toMatchObject({ timing: true, saved: peer, mine: adjustedCut });
});

it.each([
  ['mine', true, 'none'], ['saved', true, 'none'], ['identical', true, 'none'],
  ['mine', false, 'none'], ['saved', false, 'none'], ['identical', false, 'none'],
  ['mine', true, 'duration'], ['saved', true, 'both'], ['identical', true, 'wrong start'],
] as const)('keeps a competing right cut after resolving the move as %s, merged gain=%s, reset=%s',
  async (action, gain, reset) => {
    await merging();
    const { updateClip, moveClip } = store.getState();
    if (gain) updateClip('c', { gain: .7 });
    moveClip('c', action === 'identical' ? 14 : 18);
    updateClip('c', { duration: 4 });
    const [move, trim] = store.getState().pendingEdits.slice(-2);
    const peer = { ...right(5), gain: gain ? .7 : firstClip.gain, start: 14 };
    const step = gain ? 4 : 3;
    if (gain) {
      send.mockResolvedValueOnce(merged(peer, {}, step)).mockResolvedValueOnce(mergedStory(step, peer));
      await saveProject(signal());
    }
    const moving = conflict(14, step, peer);
    moving.headers.set('X-Story-Base', tag(1));
    send.mockResolvedValueOnce(moving);
    if (!gain) send.mockResolvedValueOnce(mergedStory(step, peer));
    await saveProject(signal());
    expect(checkSubmission(gain ? 3 : 1, 1)).toEqual(move);
    if (action !== 'identical') {
      const choice = store.getState().server!.position!;
      expect(choice).toMatchObject({ mine: 18, saved: 14 });
      send.mockResolvedValueOnce(mergedStory(step, peer));
      await choosePosition(choice, action);
    }
    const start = action === 'mine' ? 18 : 14;
    const saved = { ...peer, start };
    const revision = action === 'mine' ? step + 1 : step;
    if (action === 'mine') {
      send.mockResolvedValueOnce(merged(saved, {}, revision));
      await saveProject(signal());
    }
    expect(store.getState().pendingEdits).toEqual([trim]);
    expect(store.getState().project.clips[0]).toMatchObject({ ...saved, duration: 4 });
    const latest = reset === 'none' ? saved :
      { ...saved, start: reset === 'both' ? uncut.start : start, duration: uncut.duration };
    const current = revision + (reset === 'none' ? 0 : reset === 'duration' ? 1 : 2);
    const comparison = conflict(latest.start, current, latest);
    comparison.headers.set('X-Story-Conflict', reset === 'both' || reset === 'wrong start' ? 'timing-return' : 'timing');
    comparison.headers.set('X-Story-Base', tag(1));
    send.mockResolvedValueOnce(comparison);
    if (reset === 'wrong start') {
      await expect(saveProject(signal())).rejects.toThrow();
      expect(store.getState().pendingEdits).toEqual([trim]);
      expect(store.getState().server?.position).toBeUndefined();
      return;
    }
    await saveProject(signal());
    expect(checkSubmission(send.mock.calls.length - 1, 1)).toEqual(trim);
    const cut = store.getState().server!.position!;
    expect(cut).toMatchObject({
      timing: true, durationOnly: true, mine: { start: latest.start, duration: 4 },
      saved: { start: latest.start, duration: latest.duration },
    });
    send.mockResolvedValueOnce(mergedStory(current, latest));
    await choosePosition(cut, 'saved');
    expect(store.getState().pendingEdits).toEqual([]);
    expect(store.getState().project.clips[0]).toMatchObject(latest);
  });

it('retires an outstanding position check before reading the confirmed replacement project', async () => {
  await compete();
  send.mockResolvedValueOnce(conflict());
  await saveProject(signal());
  const { server, pendingEdits } = store.getState();
  let compare!: (r: Response) => void;
  let replace!: (r: Response) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { compare = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { replace = resolve; }));
  const checking = choosePosition(server!.position!, 'mine');
  const item = { ...row, id: 'other' };
  const switching = openProject(item, signal());
  compare(mergedStory(3, { start: 14, duration: 5 }));
  await checking;
  expect(store.getState().pendingEdits).toBe(pendingEdits);
  expect(store.getState().server?.position).toMatchObject({ mine: 18, saved: 14 });
  expect(store.getState().server?.position?.checking).toBeFalsy();
  replace(response({ ...doc, project: { ...doc.project, id: item.id } }));
  expect(await switching).toBe(true);
  expect(store.getState().server?.id).toBe(item.id);
});
