import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from './accounts';
import { resetAccountScope } from './accountScope';
import { listTakes, previewTake, TakeError } from './privateTakes';

const actor = { id: 'editor', name: 'Editor', admin: false, kind: 'guest' };
const item = { audioId: 'wave', kind: 'music', duration: 2.2, finishedAt: 1800000000.125 };
const page = { takes: [item], next: null };
const items = Array.from({ length: 20 }, (_, i) => ({ ...item, audioId: 'take-' + i }));
const request = vi.fn<typeof fetch>();
let visit: AbortController;
const read = (before?: string) => listTakes('story', actor.id, visit.signal, before);
const preview = () => previewTake('story', actor.id, 'wave', visit.signal);
const bytes = new Uint8Array([1, 2, 3]);
const digest = '"039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81"';
function audio(etag = digest, type = 'audio/wav', status = 200, data = bytes) {
  return new Response(data, { status, headers: { 'Content-Type': type, ETag: etag } });
}

beforeEach(async () => {
  visit = new AbortController();
  vi.stubGlobal('fetch', request.mockReset());
  request.mockResolvedValueOnce(Response.json(actor));
  await requestSession('POST');
  request.mockClear();
});

afterEach(() => {
  visit.abort();
  vi.unstubAllGlobals();
});

it('reads only the signed-in author’s page and preview in the same project', async () => {
  request.mockResolvedValueOnce(Response.json({ takes: items, next: 'take-19' }))
    .mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(audio())
    .mockResolvedValueOnce(audio(digest, 'audio/mpeg'));
  const first = await read();
  expect(first.takes).toEqual(items);
  expect(first.next).toBe('take-19');
  expect(await read(first.next!)).toEqual(page);
  expect(new Uint8Array(await (await preview()).arrayBuffer())).toEqual(bytes);
  expect((await preview()).type).toBe('audio/mpeg');
  const path = '/api/v1/projects/story/takes';
  expect(request.mock.calls.map(([url]) => url)).toEqual([path, path + '?before=take-19', path + '/wave', path + '/wave']);
  for (const [, init] of request.mock.calls) {
    expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin', mode: 'same-origin',
      redirect: 'error', cache: 'no-store' });
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Story-Account')).toBe('editor');
    expect(headers.get('X-Story-Project')).toBe('story');
    expect(headers.has('X-API-Key')).toBe(false);
  }
});

it('refuses other accounts, retired visits and malformed path segments before touching the network', async () => {
  await expect(listTakes('story', 'other', visit.signal)).rejects.toThrow();
  await expect(listTakes('../other', actor.id, visit.signal)).rejects.toThrow();
  await expect(read('')).rejects.toThrow();
  await expect(read('a?b')).rejects.toThrow();
  await expect(previewTake('story', actor.id, '../audio', visit.signal)).rejects.toThrow();
  visit.abort();
  await expect(read()).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).not.toHaveBeenCalled();
});

it.each([
  { takes: [{ ...item, audioId: '/private' }], next: null },
  { takes: [{ ...item, duration: -1 }], next: null },
  { takes: [{ ...item, finishedAt: 1e20 }], next: null },
  { takes: [{ ...item, kind: 'unsupported' }], next: null },
  { takes: [item, item], next: null }, { takes: [...items, item], next: null },
  { takes: [item], next: 'wave' }, { takes: items, next: 'other' }, { takes: null, next: null },
])('rejects inconsistent take metadata and pagination %#', async data => {
  request.mockResolvedValueOnce(Response.json(data));
  await expect(read()).rejects.toThrow(TakeError);
});

it('never turns server text or paths into browser metadata', async () => {
  request.mockResolvedValueOnce(Response.json({
    ...page, requester: 'private', takes: [{ ...item, prompt: 'private', url: 'https://invalid.test' }],
  }));
  expect(await read()).toEqual(page);
  request.mockResolvedValueOnce(new Response('private path', { status: 403 }));
  await expect(preview()).rejects.toMatchObject({ reason: 'access' });
});

it('rejects a cursor repeated across pages and a damaged listing status', async () => {
  request.mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json(page, { status: 206 }));
  await expect(read('wave')).rejects.toThrow(TakeError);
  await expect(read()).rejects.toMatchObject({ reason: 'damaged' });
});

it.each([
  [() => audio(digest, 'audio/wav', 206), 'damaged'],
  [() => audio('"' + 'a'.repeat(64) + '"'), 'damaged'],
  [() => audio('not a digest'), 'damaged'],
  [() => audio(digest, 'text/plain'), 'damaged'],
  [() => audio(digest, 'audio/wav', 200, new Uint8Array()), 'damaged'],
  [() => new Response(null, { status: 404 }), 'unavailable'],
  [() => new Response(null, { status: 422 }), 'damaged'],
  [() => new Response(null, { status: 503 }), 'unavailable'],
] as const)('does not play an incomplete or unavailable response %#', async (response, reason) => {
  request.mockResolvedValueOnce(response());
  await expect(preview()).rejects.toMatchObject({ reason });
  expect(request).toHaveBeenCalledOnce();
});

it('drops late metadata after leaving and aborts even if the server ignores the signal', async () => {
  const response = Response.json(page);
  response.json = async () => { visit.abort(); return page; };
  request.mockResolvedValueOnce(response);
  await expect(read()).rejects.toMatchObject({ name: 'AbortError' });
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
});

it('drops a late recording if the author signs back into the same account during verification', async () => {
  const response = audio();
  response.blob = async () => { resetAccountScope(); return new Blob([bytes], { type: 'audio/wav' }); };
  request.mockResolvedValueOnce(response);
  await expect(preview()).rejects.toMatchObject({ name: 'AbortError' });
});
