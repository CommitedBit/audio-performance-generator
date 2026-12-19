import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const alice = { id: 'a', name: 'Alice', kind: 'full', admin: true };
const bob = { ...alice, id: 'b', name: 'Bob', admin: false };
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('fetch', request.mockReset());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function start() {
  const identity = await import('./accounts');
  request.mockResolvedValueOnce(Response.json(alice));
  await identity.requestSession('GET');
  return identity;
}

function pending() {
  let respond!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(resolve => { respond = resolve; }));
  return respond;
}

it('ignores a late session check that started before a switch', async () => {
  const identity = await start();
  const finish = pending();
  const old = identity.requestSession('GET');
  request.mockResolvedValueOnce(Response.json(bob));
  await identity.requestSession('POST', '{}');
  finish(Response.json(alice));
  await old.catch(() => {});
  expect(identity.currentSession).toEqual(bob);
});

it.each(['catalogue', 'voice', 'audio', 'permissions'])('drops a late %s reply after switching away and back', async kind => {
  const identity = await start();
  const client = await import('./client');
  const finish = pending();
  const response = kind === 'catalogue' ? client.fetchModels() :
    kind === 'voice' ? client.listVoiceReferences() : kind === 'audio' ? client.fetchAudioById('a') :
      identity.accountRequest('voice-permissions', 'GET', undefined, undefined, alice.id);
  const result = response.catch((e: Error) => e.name);
  const signal = request.mock.calls[1][1]?.signal;
  for (const account of [bob, alice]) {
    request.mockResolvedValueOnce(Response.json(account));
    await identity.requestSession('POST', '{}');
  }
  finish(Response.json({ voices: ['unrelated private voice'] }));
  expect(await result).toBe('AbortError');
  expect(signal?.aborted).toBe(true);
});

it('rejects a response body still decoding when the identity changes', async () => {
  const identity = await start();
  const client = await import('./client');
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const data = Response.json({});
  const read = vi.spyOn(data, 'json').mockImplementation(async () => {
    await ready;
    return { voices: ['late voice'] };
  });
  request.mockResolvedValueOnce(data);
  const result = client.listVoiceReferences().catch((e: Error) => e.name);
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  request.mockResolvedValueOnce(Response.json(bob));
  await identity.requestSession('POST', '{}');
  release();
  expect(await result).toBe('AbortError');
});

it('never polls or cancels the previous requester’s job with the replacement cookie', async () => {
  const identity = await start();
  const { waitForJob } = await import('./client');
  vi.useFakeTimers();
  const job = { id: 'old', status: 'queued' } as import('./client').JobInfo;
  const result = waitForJob(job, undefined, undefined, { cancelOnAbort: true }).catch((e: Error) => e.name);
  request.mockResolvedValueOnce(Response.json(bob));
  await identity.requestSession('POST', '{}');
  request.mockResolvedValue(Response.json({ ...job, status: 'done' }));
  await vi.advanceTimersByTimeAsync(1000);
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/v1/session', '/api/v1/session']);
  expect(await result).toBe('AbortError');
});

it('expires only the current identity on a media 401 and keeps account mode', async () => {
  const identity = await start();
  const { fetchModels, fetchAudioById } = await import('./client');
  request.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(fetchAudioById('file')).rejects.toMatchObject({ status: 403 });
  expect(identity.currentSession).toEqual(alice);
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(fetchModels()).rejects.toMatchObject({ status: 401 });
  expect(identity.currentSession).toBe('signed out');
  request.mockResolvedValueOnce(new Response(null, { status: 200 }));
  await expect(fetchAudioById('file')).rejects.toMatchObject({ status: 401 });
  expect(request).toHaveBeenCalledTimes(3);
});

it('never accepts an old 401 as proof the new account has expired', async () => {
  const identity = await start();
  const { fetchAudioById } = await import('./client');
  const finish = pending();
  const result = fetchAudioById('file').catch((e: Error) => e.name);
  request.mockResolvedValueOnce(Response.json(bob));
  await identity.requestSession('POST', '{}');
  finish(new Response(null, { status: 401 }));
  expect(await result).toBe('AbortError');
  expect(identity.currentSession).toEqual(bob);
});
