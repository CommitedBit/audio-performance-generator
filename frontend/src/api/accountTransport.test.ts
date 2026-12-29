import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, set } from 'idb-keyval';

vi.mock('idb-keyval', () => ({ get: vi.fn(), set: vi.fn(async () => {}) }));
const account = { id: 'a', name: 'Ada', kind: 'full', admin: false };
const request = vi.fn<typeof fetch>();
const keyRead = vi.fn(() => 'old-key');

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('VITE_API_BASE', 'https://legacy.example.invalid/api');
  vi.stubGlobal('localStorage', { getItem: keyRead });
  vi.stubGlobal('fetch', request.mockReset());
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function reply(status: number, body?: unknown) {
  request.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
}

it('keeps only project presence POSTs alive across navigation without bypassing cancellation', async () => {
  const { accountRequest, requestSession } = await import('./accounts');
  reply(200, account);
  await requestSession('GET');
  request.mockImplementation(async () => Response.json({ peers: [] }));
  const options = { projectId: 's', ifMatch: '"1"' };
  for (const state of ['here', 'preview', 'leave']) {
    const controller = new AbortController();
    await accountRequest('projects/s/activity', 'POST', JSON.stringify({ state }),
      controller.signal, account.id, options);
    const init = request.mock.calls.at(-1)![1]!;
    expect(init).toMatchObject({ keepalive: true, credentials: 'same-origin', mode: 'same-origin' });
    expect(init.signal?.aborted).toBe(false);
    controller.abort();
    expect(init.signal?.aborted).toBe(true);
  }
  await accountRequest('projects/s/edits', 'POST', '{}', undefined, account.id, options);
  await accountRequest('projects/s/activity', 'GET', undefined, undefined, account.id, options);
  await accountRequest('projects/other/activity', 'POST', '{}', undefined, account.id, options);
  for (const [, init] of request.mock.calls.slice(-3)) expect(init?.keepalive).toBeFalsy();
});

it('sends the project request UUID on submission only and scopes subsequent job calls', async () => {
  const { accountRequest, requestSession } = await import('./accounts');
  reply(200, account);
  await requestSession('GET');
  const requestId = 'af9a281e-8c89-4289-b4ae-2a70754f8d54';
  request.mockImplementation(async () => new Response('{}'));
  await accountRequest('audio/music', 'POST', '{}', undefined, account.id, { projectId: 's', requestId });
  for (const method of ['GET', 'DELETE'] as const) {
    await accountRequest('jobs/models:one', method, undefined, undefined, account.id, { projectId: 's' });
  }
  const headers = request.mock.calls.slice(1).map(([, options]) => new Headers(options?.headers));
  expect(headers.map(h => h.get('X-Story-Request'))).toEqual([requestId, null, null]);
  for (const h of headers) {
    expect(h.get('X-Story-Project')).toBe('s');
    expect(h.get('X-Story-Account')).toBe(account.id);
  }
  expect(keyRead).not.toHaveBeenCalled();
});

it('uses a shared key and configured model host only after the session probe returns 404', async () => {
  const { requestSession } = await import('./accounts');
  const { fetchModels } = await import('./client');
  reply(404);
  reply(200, {});
  await requestSession('GET');
  await fetchModels();
  expect(request.mock.calls[0][0]).toBe('/api/v1/session');
  expect(new Headers(request.mock.calls[0][1]?.headers).has('X-API-Key')).toBe(false);
  expect(request.mock.calls[1][0]).toBe('https://legacy.example.invalid/api/v1/models');
  expect(new Headers(request.mock.calls[1][1]?.headers).get('X-API-Key')).toBe('old-key');
});

it('routes discovery, generation, job polling, cancellation and both audio downloads through the active account', async () => {
  const { requestSession } = await import('./accounts');
  const client = await import('./client');
  reply(200, account);
  await requestSession('GET');
  request.mockImplementation(async () => new Response('{}'));
  await client.fetchModels();
  await client.listVoiceReferences();
  await client.generate('music', { prompt: 'Rain' });
  await client.getJob('music:1');
  await client.cancelJob('music:1');
  await client.fetchAudio({ audio_url: '/v1/audio/result' } as import('./client').JobInfo);
  await client.fetchAudioById('result');
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/session', '/api/v1/models', '/api/v1/voices', '/api/v1/audio/music',
    '/api/v1/jobs/music:1', '/api/v1/jobs/music:1', '/api/v1/audio/result', '/api/v1/audio/result',
  ]);
  for (const [, init] of request.mock.calls.slice(1)) {
    expect(init).toMatchObject({ mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Story-Account')).toBe(account.id);
    expect(headers.has('X-API-Key')).toBe(false);
  }
  expect(new Headers(request.mock.calls[3][1]?.headers).get('Content-Type')).toBe('application/json');
  expect(keyRead).not.toHaveBeenCalled();
});

it('updates the identity on sign-in, switch and sign-out and reports expired sessions without asking for a key', async () => {
  const { requestSession } = await import('./accounts');
  const { fetchModels, fetchAudioById } = await import('./client');
  reply(401);
  await requestSession('GET');
  await expect(fetchModels()).rejects.toThrow(/sign in/i);
  expect(request).toHaveBeenCalledTimes(1);
  for (const id of ['first', 'second']) {
    reply(200, { ...account, id });
    await requestSession('POST', '{}');
    reply(200, {});
    await fetchModels();
    expect(new Headers(request.mock.calls.at(-1)?.[1]?.headers).get('X-Story-Account')).toBe(id);
  }
  reply(204);
  await requestSession('DELETE');
  const count = request.mock.calls.length;
  await expect(fetchAudioById('result')).rejects.toThrow(/sign in/i);
  expect(request).toHaveBeenCalledTimes(count);
  expect(new Headers(request.mock.calls.at(-1)?.[1]?.headers).has('X-Story-Account')).toBe(false);
  expect(keyRead).not.toHaveBeenCalled();
});

it('never reads or persists private media in the legacy cache, even after removal', async () => {
  const { requestSession } = await import('./accounts');
  const { saveBlob, loadClipAudio } = await import('../hooks/useIndexedAudio');
  reply(200, account);
  await requestSession('GET');
  vi.mocked(get).mockResolvedValue(new Blob(['unapproved']));
  const blobId = await saveBlob(new Blob(['private']), 'result');
  reply(403);
  await expect(loadClipAudio({ audioId: 'result', blobId })).rejects.toMatchObject({ status: 403 });
  reply(200, 'approved');
  const result = await loadClipAudio({ audioId: 'result', blobId });
  expect(await result.text()).toContain('approved');
  await expect(loadClipAudio({ blobId })).rejects.toThrow(/audio/i);
  expect(get).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
});

it('opts in to verified renames only when the editor can reconcile the result', async () => {
  const { accountRequest } = await import('./accounts');
  request.mockImplementation(async () => new Response('{}'));
  const merge = { projectId: 's', editBase: '"r1"' };
  const edit = 'projects/s/edits';
  await accountRequest(edit, 'POST', '{}', undefined, account.id, merge);
  await accountRequest(edit, 'POST', '{}', undefined, account.id, { ...merge, recoverEdit: true });
  await accountRequest(edit, 'POST', '{}', undefined, account.id, { projectId: 's', ifMatch: '"r1"' });
  await accountRequest('projects/s/takes/t/place', 'POST', '{}', undefined, account.id, merge);
  const sent = request.mock.calls.map(([, options]) => new Headers(options?.headers));
  expect(sent.map(h => h.get('X-Story-Title-Merge'))).toEqual(['1', '1', null, null]);
  expect(sent.map(h => h.get('X-Story-Base'))).toEqual(['"r1"', '"r1"', null, '"r1"']);
});
