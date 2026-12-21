// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/projects"}
import { createHash } from 'node:crypto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { expireAccount, requestSession } from '../api/accounts';
import { onAccessPaused, resetAccountScope } from '../api/accountScope';
import { listProjects, openProject } from '../api/library';
import ProjectsPage from './ProjectsPage';
import ProjectAccess from './ProjectAccess';

vi.mock('../api/library', () => ({ listProjects: vi.fn(), openProject: vi.fn() }));
vi.mock('../api/downloads', () => ({ inspectDownloads: async () => new Map() }));
vi.mock('../api/offlineSync', () => ({ syncOffline: async () => new Map() }));
vi.mock('../components/EditorAvailability', () => ({ default: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const actor = { id: 'ada', name: 'Ada', kind: 'guest', admin: false };
const river = { title: 'River', role: 'listener', id: 'river', updatedAt: null, revision: null } as const;
const path = '/api/v1/projects/river/mix/listen';
const listen = 'Listen to River';
const close = 'Close player for River';
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const pcm = new Uint8Array([82, 73, 70, 70, 40, 0, 0, 0, 87, 65, 86, 69, 102, 109, 116, 32, 16, 0, 0, 0,
  1, 0, 2, 0, 68, 172, 0, 0, 16, 177, 2, 0, 4, 0, 16, 0, 100, 97, 116, 97, 4, 0, 0, 0, 16, 8, 4, 2]);
const approved = { sha256: sha(pcm) };
const status = (mix: unknown = approved, cache = 'no-store') =>
  Response.json({ mix }, { headers: { 'Cache-Control': cache } });
const failure = (status: number) => new Response('private server detail', { status });
const audioReply = (headers: Record<string, string> = {}, data = pcm, status = 200) =>
  new Response(data, { status, headers: { 'Content-Type': 'audio/wav', 'X-Story-Mix-SHA256': approved.sha256,
    'Cache-Control': 'no-store', ...headers } });
const request = vi.fn<typeof fetch>();
const pause = vi.fn();
const make = vi.fn<(blob: Blob) => string>(() => 'blob:mix');
const revoke = vi.fn();
const audio = () => host.querySelector('audio')!;
const button = (name: string) =>
  [...host.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === name)!;
const click = (name: string) => act(async () => button(name).click());
const mount = () => act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
const check = () => act(async () => { window.dispatchEvent(new Event('focus')); });
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;

function later() {
  let resolve!: (r: Response) => void;
  request.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  return resolve;
}

async function load() {
  request.mockResolvedValueOnce(status()).mockResolvedValueOnce(audioReply()).mockResolvedValueOnce(status());
  await click(listen);
  expect(audio().src).toBe('blob:mix');
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', request.mockReset().mockResolvedValueOnce(Response.json(actor)));
  vi.stubGlobal('URL', class extends URL { static createObjectURL = make; static revokeObjectURL = revoke; });
  vi.stubGlobal('crypto', { subtle: { digest: async (name: string, data: ArrayBuffer) => {
    expect(name).toBe('SHA-256');
    return Uint8Array.from(createHash('sha256').update(new Uint8Array(data)).digest()).buffer;
  } } });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(pause);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  await requestSession('POST');
  request.mockClear();
  vi.mocked(listProjects).mockResolvedValue([river]);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetAccountScope();
  localStorage.clear();
});

it('loads only the approved WAV on request, without timeline, private metadata or legacy credentials', async () => {
  localStorage.setItem('apg.apiKey', 'legacy');
  await mount();
  expect(request).not.toHaveBeenCalled();
  expect(button(listen)).toBeDefined();
  expect(button('Open River')).toBeUndefined();
  expect(button('Download project River')).toBeUndefined();
  expect(host.querySelector('time')).toBeNull();
  const stopped = vi.fn();
  const off = onAccessPaused(stopped);
  try { await load(); } finally { off(); }
  expect(stopped).toHaveBeenCalled();
  expect(request.mock.calls.map(([url]) => url)).toEqual([path + '/status', path, path + '/status']);
  for (const [, init] of request.mock.calls) {
    expect(init).toMatchObject({ method: 'GET', credentials: 'same-origin', redirect: 'error',
      cache: 'no-store', mode: 'same-origin' });
    expect(init?.body).toBeUndefined();
    expect([...new Headers(init?.headers)]).toEqual([['x-story-account', actor.id], ['x-story-project', river.id]]);
  }
  expect(audio().controls).toBe(true);
  expect(audio().autoplay).toBe(false);
  expect(audio().getAttribute('aria-label')).toBe('Approved mix for River');
  expect(host.textContent).not.toContain(approved.sha256);
  expect(openProject).not.toHaveBeenCalled();
  expect(make).toHaveBeenCalledOnce();
  const blob = make.mock.calls[0][0];
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(pcm);
  expect(blob.type).toBe('audio/wav');
});

it('shows no approved mix without requesting any audio, then supports another check', async () => {
  await mount();
  request.mockResolvedValueOnce(status(null));
  await click(listen);
  expect(host.textContent).toContain('No approved mix yet.');
  expect(request).toHaveBeenCalledOnce();
  expect(make).not.toHaveBeenCalled();
  await load();
  expect(host.textContent).not.toContain('No approved mix yet.');
});

it.each(['listener', 'viewer', 'editor', 'owner'])('opens the approved mix from Project access for %s', async role => {
  request.mockResolvedValueOnce(Response.json({ ...river, role, actions: ['listen'], mix: approved,
    tracks: [{ name: 'hidden line' }], members: [{ login: 'hidden name' }] }));
  await act(async () => root.render(<ProjectAccess id="river" label="River" accountId={actor.id}
    onUpdate={vi.fn()} onDenied={vi.fn()} />));
  expect(host.textContent).not.toMatch(/No approved mix|hidden/);
  await load();
  request.mockResolvedValueOnce(Response.json({ ...river, actions: ['listen'], mix: null }));
  await click('Refresh access');
  expect(host.textContent).toContain('No approved mix yet.');
  expect(audio()).toBeNull();
  expect(revoke).toHaveBeenCalledWith('blob:mix');
});

it.each(['close', 'refresh', 'change tab', 'logout', 'switch account', 'pagehide'] as const)(
  'releases the player and its media on %s', async change => {
    await mount();
    await load();
    const element = audio();
    if (change === 'close') await click(close);
    if (change === 'refresh') await click('Refresh projects');
    if (change === 'change tab') await click('Owned');
    if (change === 'logout') act(expireAccount);
    if (change === 'switch account') {
      request.mockResolvedValueOnce(Response.json({ ...actor, id: 'bo' }));
      await act(async () => { await requestSession('POST'); });
    }
    if (change === 'pagehide') act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(audio()).toBeNull();
    expect(element.hasAttribute('src')).toBe(false);
    expect(pause).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith('blob:mix');
  });

it.each([status({ sha256: 'z'.repeat(64) }), status({ ...approved, label: 'private' }),
  status(approved, 'public'), failure(403), failure(500)])('rejects an unsafe publication check %#', async response => {
  await mount();
  request.mockResolvedValueOnce(response);
  await click(listen);
  expect(request).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain('private');
  expect(make).not.toHaveBeenCalled();
  expect(host.querySelector('[role=alert]')).toBeTruthy();
});

it.each([
  audioReply({ 'X-Story-Mix-SHA256': 'b'.repeat(64) }), audioReply({}, pcm.map(x => x ^ 1)),
  audioReply({ 'Content-Type': 'audio/mpeg' }), audioReply({ 'Cache-Control': 'public' }),
  audioReply({ 'Content-Range': 'bytes 0-47/100' }), audioReply({}, pcm, 206), failure(404), failure(403),
])('rejects changed or partial audio without exposing server details %#', async response => {
  await mount();
  request.mockResolvedValueOnce(status()).mockResolvedValueOnce(response).mockResolvedValueOnce(status());
  await click(listen);
  expect(audio()).toBeNull();
  expect(make).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain('private server detail');
  expect(host.textContent).toMatch(/unavailable|ended|No approved mix|changed/i);
});

it('verifies actual bytes, independently of approval metadata and a valid WAV signature', async () => {
  await mount();
  const changed = pcm.slice();
  changed[47]++;
  request.mockResolvedValueOnce(status()).mockResolvedValueOnce(audioReply({}, changed)).mockResolvedValueOnce(status());
  await click(listen);
  expect(make).not.toHaveBeenCalled();
});

it('rejects an extra payload even with a matching delivery checksum', async () => {
  await mount();
  const extra = new Uint8Array([...pcm, 51, 52, 53, 54]);
  const sha256 = sha(extra);
  request.mockResolvedValueOnce(status({ sha256 })).mockResolvedValueOnce(audioReply({ 'X-Story-Mix-SHA256': sha256 }, extra))
    .mockResolvedValueOnce(status({ sha256 }));
  await click(listen);
  expect(make).not.toHaveBeenCalled();
});

it.each([status(null), status({ sha256: 'b'.repeat(64) }), failure(403)])(
  'discards a response superseded during delivery %#', async newer => {
    await mount();
    request.mockResolvedValueOnce(status()).mockResolvedValueOnce(audioReply()).mockResolvedValueOnce(newer);
    await click(listen);
    expect(request).toHaveBeenCalledTimes(3);
    expect(make).not.toHaveBeenCalled();
  });

it.each([failure(401), failure(403), status(null), status({ sha256: 'b'.repeat(64) }), failure(503)])(
  'stops a player when the next status no longer authorizes the same mix %#', async newer => {
    await mount();
    await load();
    request.mockResolvedValueOnce(newer);
    await check();
    expect(audio()).toBeNull();
    expect(pause).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledOnce();
  });

it('rechecks delivery during playback without requesting another WAV', async () => {
  vi.useFakeTimers();
  await mount();
  await load();
  request.mockResolvedValueOnce(status()).mockResolvedValueOnce(failure(403));
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(audio().src).toBe('blob:mix');
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(audio()).toBeNull();
  expect(host.textContent).toContain('Listening access ended.');
  expect(request.mock.calls.slice(3).map(([url]) => url)).toEqual([path + '/status', path + '/status']);
});

it.each(['close', 'logout', 'refresh'])('aborts a pending audio fetch on %s, even if its response arrives later', async mode => {
  await mount();
  request.mockResolvedValueOnce(status());
  const finish = later();
  await click(listen);
  const signal = request.mock.calls[1][1]?.signal;
  if (mode === 'close') await click(close);
  else if (mode === 'refresh') await click('Refresh projects');
  else act(expireAccount);
  expect(signal?.aborted).toBe(true);
  await act(async () => finish(audioReply()));
  expect(make).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(2);
});

it('retires a previous player when opening another story', async () => {
  vi.mocked(listProjects).mockResolvedValue([river, { ...river, id: 'lake', title: 'Lake' }]);
  await mount();
  await load();
  request.mockResolvedValueOnce(status(null));
  await click('Listen to Lake');
  expect(audio()).toBeNull();
  expect(revoke).toHaveBeenCalledOnce();
  expect(request.mock.calls[3][0]).toMatch(/lake\/mix\/listen\/status$/);
});

it('asks for a new Listen action when a publication changes during server verification', async () => {
  await mount();
  request.mockResolvedValueOnce(status()).mockResolvedValueOnce(failure(409));
  await click(listen);
  expect(host.textContent).toContain('The approved mix changed. Choose Listen again.');
  expect(request).toHaveBeenCalledTimes(2);
  expect(make).not.toHaveBeenCalled();
});

it('retires the previous audio while project access is being refreshed, before another digest arrives', async () => {
  const details = { ...river, actions: ['listen'], mix: approved };
  request.mockResolvedValueOnce(Response.json(details));
  await act(async () => root.render(<ProjectAccess id="river" label="River" accountId={actor.id}
    onUpdate={vi.fn()} onDenied={vi.fn()} />));
  await load();
  const finish = later();
  await click('Refresh access');
  expect(audio()).toBeNull();
  expect(revoke).toHaveBeenCalledOnce();
  await act(async () => finish(Response.json({ ...details, mix: { sha256: 'e'.repeat(64) } })));
  expect(audio()).toBeNull();
  expect(button(listen)).toBeDefined();
  expect(make).toHaveBeenCalledOnce();
});

it('does not publish a late authorization after the player closes', async () => {
  await mount();
  request.mockResolvedValueOnce(status()).mockResolvedValueOnce(audioReply());
  const finish = later();
  await click(listen);
  const signal = request.mock.calls[2][1]?.signal;
  await click(close);
  expect(signal?.aborted).toBe(true);
  await act(async () => finish(status()));
  expect(make).not.toHaveBeenCalled();
  expect(audio()).toBeNull();
});

it('rechecks at Play and stops immediately when the response denies access', async () => {
  await mount();
  await load();
  request.mockResolvedValueOnce(failure(403));
  await act(async () => { audio().dispatchEvent(new Event('play')); });
  expect(request.mock.calls[3][0]).toBe(path + '/status');
  expect(audio()).toBeNull();
  expect(pause).toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledOnce();
});
