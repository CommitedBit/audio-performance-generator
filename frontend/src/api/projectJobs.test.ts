import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from './accounts';
import { resetAccountScope } from './accountScope';
import { cancelTake, startTake, type ProjectJob } from './projectJobs';

const request = vi.fn<typeof fetch>();
const account = { id: 'writer', name: 'Writer', kind: 'guest', admin: false };
const project = 'studio';
const opts = { prompt: 'Rain', provider: 'stub-sfx', voiceId: 'sample', seconds: 2, seed: 7, params: { n: 1 } };
const id = 'worker-1:' + 'a'.repeat(32);
const url = '/api/v1/jobs/' + id;
let controller: AbortController;
let updates: ProjectJob[];

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

function job(status: ProjectJob['status'], extra: Partial<ProjectJob> = {}): ProjectJob {
  const done = status === 'done';
  return {
    id, kind: 'sfx', status, request_id: new Headers(request.mock.calls[0][1]?.headers).get('X-Story-Request')!,
    progress: done ? 1 : 0, message: '', queue_position: status === 'queued' ? 1 : 0,
    audio_id: done ? 'wave' : null, audio_url: done ? '/v1/audio/wave' : null,
    error: status === 'error' ? 'private error detail' : null,
    meta: { provider: 'stub-sfx', ...done && { duration: 2, sample_rate: 24000, mime: 'audio/wav' } },
    ...extra,
  };
}

function begin() {
  const result = startTake(project, account.id, 'sfx', opts, controller.signal, job => updates.push(job));
  // An early failed assertion still aborts the watcher in afterEach. Keep
  // that rejection from obscuring the original failure.
  void result.catch(() => {});
  return result;
}

function cancel(item = updates[0], story = project, author = account.id) {
  return cancelTake(story, author, item, controller.signal);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', request.mockReset());
  request.mockResolvedValueOnce(json(account));
  await requestSession('POST');
  request.mockClear();
  controller = new AbortController();
  updates = [];
});

afterEach(() => {
  controller.abort();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('binds one UUID per explicit attempt and queues speech without inline waiting', async () => {
  request.mockImplementation(async (path, init) => json(job('done', {
    id: 'f'.repeat(32), kind: String(path).includes('speech') ? 'speech' : 'music',
    request_id: new Headers(init?.headers).get('X-Story-Request')!,
  })));
  for (const kind of ['voice', 'music', 'music'] as const) {
    const done = await startTake(project, account.id, kind, opts, controller.signal, job => updates.push(job));
    expect(done.status).toBe('done');
  }
  expect(request.mock.calls.map(([path]) => path)).toEqual([
    '/api/v1/audio/speech?wait=false', '/api/v1/audio/music', '/api/v1/audio/music',
  ]);
  expect(new Set(updates.map(job => job.request_id)).size).toBe(3);
  for (const [index, [, init]] of request.mock.calls.entries()) {
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Story-Request')).toMatch(/^[a-f0-9-]{36}$/);
    expect(headers.get('X-Story-Request')).toBe(updates[index].request_id);
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(init?.body))).toEqual({
      prompt: 'Rain', provider: 'stub-sfx', voice_id: 'sample', seconds: 2, seed: 7, params: { n: 1 },
    });
  }
});

it('backs off transient polls and keeps job reads on the same project and account', async () => {
  request.mockImplementationOnce(async () => json(job('queued'), 202))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(json({}, 503))
    .mockImplementationOnce(async () => json(job('running')))
    .mockImplementationOnce(async () => json(job('done')));
  const result = begin();
  for (const [index, delay] of [500, 1000, 2000, 2800].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(request).toHaveBeenCalledTimes(index + 1);
    await vi.advanceTimersByTimeAsync(1);
  }
  expect((await result).audio_id).toBe('wave');
  expect(updates.map(job => job.status)).toEqual(['queued', 'running', 'done']);
  expect(request.mock.calls.map(([path]) => path)).toEqual(['/api/v1/audio/sfx', url, url, url, url]);
  for (const [i, [, init]] of request.mock.calls.entries()) {
    expect(init).toMatchObject({
      method: i ? 'GET' : 'POST', credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
    });
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Story-Account')).toBe(account.id);
    expect(headers.get('X-Story-Project')).toBe(project);
    expect(headers.has('X-Story-Request')).toBe(!i);
    expect(headers.has('X-API-Key')).toBe(false);
  }
});

it('detaches after acceptance without polling, downloading or cancelling', async () => {
  request.mockImplementation(async () => json(job('queued')));
  const result = begin();
  await vi.advanceTimersByTimeAsync(0);
  expect(updates).toHaveLength(1);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  await vi.advanceTimersByTimeAsync(60000);
  expect(request).toHaveBeenCalledTimes(1);
});

it('ignores a response body that finishes after a switch away and back to the same account', async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  request.mockImplementation(async () => {
    const response = json({});
    response.json = async () => { await wait; return job('done'); };
    return response;
  });
  const result = begin();
  await vi.advanceTimersByTimeAsync(0);
  resetAccountScope();
  release();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(updates).toEqual([]);
  expect(request).toHaveBeenCalledTimes(1);
});

it('rejects old callbacks even with a fresh caller signal', async () => {
  request.mockImplementation(async () => json(job('queued')));
  const result = begin();
  await vi.advanceTimersByTimeAsync(0);
  resetAccountScope();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  await expect(cancel()).rejects.toThrow();
  await expect(startTake(project, 'former', 'sfx', opts, controller.signal, vi.fn())).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
});

it('submits one explicit cancellation for the exact job across updates', async () => {
  request.mockImplementation(async (_, init) => json(job(init?.method === 'DELETE' ? 'cancelled' : 'queued')));
  const result = begin();
  await vi.advanceTimersByTimeAsync(500);
  await expect(cancel(updates[0], 'other')).rejects.toThrow();
  await expect(cancel(updates[0], project, 'other')).rejects.toThrow();
  await expect(cancel({ ...updates[0], id: 'other' })).rejects.toThrow();
  expect(await Promise.all([cancel(updates[0]), cancel(updates[1])])).toEqual(['cancelled', 'cancelled']);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'DELETE']);
  const [path, init] = request.mock.calls[2];
  expect(path).toBe(url);
  expect(new Headers(init?.headers).get('X-Story-Project')).toBe(project);
  expect(new Headers(init?.headers).get('X-Story-Account')).toBe(account.id);
});

it('confirms a rejected cancellation via a scoped read and continues watching', async () => {
  request.mockImplementationOnce(async () => json(job('running')))
    .mockResolvedValueOnce(json({ detail: 'private error detail' }, 409))
    .mockImplementationOnce(async () => json(job('running')))
    .mockImplementationOnce(async () => json(job('done')));
  const result = begin();
  await vi.advanceTimersByTimeAsync(0);
  expect(await cancel()).toBe('running');
  await vi.advanceTimersByTimeAsync(500);
  expect((await result).status).toBe('done');
  expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'DELETE', 'GET', 'GET']);
});

it.each(['lost', 'different job', 'finished during cancel'])('reports uncertain cancellation once (%s)', async why => {
  request.mockImplementationOnce(async () => json(job('queued')));
  if (why === 'lost') request.mockRejectedValueOnce(new Error('private error detail'));
  if (why === 'different job') request.mockImplementationOnce(async () => json(job('cancelled', { id: 'f'.repeat(32) })));
  if (why === 'finished during cancel') request.mockResolvedValueOnce(json({}, 409));
  request.mockImplementation(async () => json(job('done')));
  const result = begin();
  await vi.advanceTimersByTimeAsync(0);
  await expect(cancel()).rejects.toThrow(/confirm/i);
  await expect(cancel()).rejects.toThrow(/confirm/i);
  expect(request.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(500);
  expect((await result).status).toBe('done');
});

it('never repeats a lost submission or displays a raw provider failure', async () => {
  request.mockRejectedValueOnce(new Error('private error detail'));
  await expect(begin()).rejects.toThrow(/confirm/i);
  await vi.advanceTimersByTimeAsync(90000);
  expect(request).toHaveBeenCalledTimes(1);
  request.mockClear();
  request.mockImplementation(async () => json(job('error', { message: 'private error detail', meta: {
    provider: 'stub-sfx', debug: 'private error detail',
  } })));
  expect((await begin()).status).toBe('error');
  expect(JSON.stringify(updates)).not.toContain('private error detail');
});

it('bounds a poll outage, and treats forbidden responses as final', async () => {
  for (const status of [503, 403]) {
    request.mockReset().mockImplementationOnce(async () => json(job('queued')))
      .mockImplementation(async () => json({ detail: 'private error detail' }, status));
    const result = begin();
    await vi.advanceTimersByTimeAsync(90000);
    await expect(result).rejects.toThrow(/confirm|access/i);
    expect(request.mock.calls.filter(([, init]) => init?.method !== 'GET')).toHaveLength(1);
    if (status === 403) expect(request).toHaveBeenCalledTimes(2);
    else expect(request.mock.calls.length).toBeGreaterThan(3);
  }
});

it.each([
  { request_id: 'wrong' }, { id: '../other' }, { kind: 'music' }, { progress: -1 },
  { queue_position: 1.5 }, { audio_id: null }, { audio_url: 'https://elsewhere.invalid' },
  { meta: { provider: 'stub-sfx', duration: -1 } }, { status: 'unknown' },
])('refuses a malformed receipt before reporting it (%j)', async extra => {
  request.mockImplementation(async () => json({ ...job('done'), ...extra }));
  await expect(begin()).rejects.toThrow();
  expect(updates).toEqual([]);
  expect(request).toHaveBeenCalledTimes(1);
});

it('rejects a poll for a different job even with the same request ID', async () => {
  request.mockImplementationOnce(async () => json(job('queued')))
    .mockImplementationOnce(async () => json(job('done', { id: 'b'.repeat(32) })));
  const result = begin();
  await vi.advanceTimersByTimeAsync(500);
  await expect(result).rejects.toThrow();
  expect(updates.map(job => job.status)).toEqual(['queued']);
});

it('retires earlier snapshots when polling observes cancellation on another device', async () => {
  request.mockImplementationOnce(async () => json(job('queued')))
    .mockImplementation(async () => json(job('cancelled')));
  const result = begin();
  await vi.advanceTimersByTimeAsync(500);
  expect((await result).status).toBe('cancelled');
  await expect(cancel(updates[0])).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});

it('does not start a confirmation read after a late DELETE response in the next session', async () => {
  let reply!: (value: Response) => void;
  request.mockImplementationOnce(async () => json(job('queued')))
    .mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  const result = begin();
  await vi.advanceTimersByTimeAsync(0);
  const cancellation = cancel();
  resetAccountScope();
  reply(json({}, 409));
  await expect(cancellation).rejects.toMatchObject({ name: 'AbortError' });
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(['running', 'queued'] as const)('identifies interrupted %s work without retrying the POST', async status => {
  const error = 'Generation interrupted by a service restart.';
  request.mockImplementationOnce(async () => json(job(status), 202))
    .mockResolvedValueOnce(json({}, 502))
    .mockImplementationOnce(async () => json(job('error', { error })));
  const result = begin();
  await vi.advanceTimersByTimeAsync(1500);
  expect(await result).toMatchObject({ status: 'error', error, audio_id: null, audio_url: null });
  expect(updates.map(item => item.status)).toEqual([status, 'error']);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'GET']);
});

it('never forwards free text that resembles an interruption', async () => {
  request.mockImplementationOnce(async () => json(job('error', {
    error: 'Generation interrupted by a service restart. /private/catalog',
  })));
  expect((await begin()).error).toBe('Generation failed.');
});
