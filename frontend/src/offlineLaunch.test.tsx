// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/projects"}
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('./api/sessionWatch', () => ({ watchSession: vi.fn() }));
const host = () => document.getElementById('root')!;
const button = (label: string) => [...host().querySelectorAll('button')].find(b => b.textContent === label);
const worker = { scriptURL: 'https://story.test/story-worker.js', state: 'activated', postMessage: vi.fn() };
const registration = { active: worker, scope: 'https://story.test/' };
const register = vi.fn();
const getRegistration = vi.fn();
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('PROD', true);
  document.body.innerHTML = '<div id="root"></div>';
  window.history.replaceState(null, '', '/projects');
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', { userAgent: 'test', serviceWorker: { controller: worker, register, getRegistration } });
  vi.stubGlobal('fetch', request.mockReset().mockRejectedValue(new TypeError('Network unavailable')));
  register.mockReset().mockResolvedValue(registration);
  getRegistration.mockReset().mockResolvedValue(registration);
  worker.postMessage.mockReset().mockImplementation((_, [port]) => {
    port.postMessage({ type: 'story-shell-status', ready: true });
    port.close();
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function launch() {
  await act(async () => { await import('./main'); });
}

it.each(['/', '/projects', '/index.html'])('opens only the empty offline editor at %s and rechecks on Retry', async path => {
  window.history.replaceState(null, '', path);
  localStorage.setItem('apg.apiKey', 'legacy-private');
  localStorage.setItem('apg.apiBase', 'https://other.invalid');
  await launch();
  expect(host().querySelector('h1')?.textContent).toBe('Offline editor');
  expect(host().querySelector('.timeline')).toBeTruthy();
  expect(host().textContent).toContain('0 clips');
  expect(button('Play')?.disabled).toBe(true);
  expect(host().querySelector('input, textarea, .clip, nav')).toBeNull();
  expect(host().textContent).not.toContain('legacy-private');
  expect(register).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => button('Retry')!.click());
  expect(host().querySelector('h1')?.textContent).toBe('Offline editor');
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await act(async () => button('Retry')!.click());
  expect(host().textContent).not.toContain('Offline editor');
  expect(location.pathname).toBe(path === '/index.html' ? '/' : path);
  expect(host().querySelector('a[href="/account"]')).toBeTruthy();
  expect(register).toHaveBeenCalledWith('/story-worker.js', { scope: '/', updateViaCache: 'none' });
  expect(request.mock.calls.map(([url]) => url)).toEqual(Array(3).fill('/api/v1/session'));
  expect(request.mock.calls.every(([, i]) => !new Headers(i?.headers).has('X-API-Key'))).toBe(true);
});

it.each(['uncontrolled', 'other worker', 'query', 'settings', 'dev'])('keeps failed startup closed for %s', async reason => {
  if (reason === 'uncontrolled') vi.stubGlobal('navigator', { userAgent: 'test', serviceWorker: { controller: null } });
  if (reason === 'other worker') vi.stubGlobal('navigator', { userAgent: 'test', serviceWorker: { controller: { ...worker, scriptURL: 'https://story.test/other.js' } } });
  if (reason === 'query') window.history.replaceState(null, '', '/projects?private=1');
  if (reason === 'settings') window.history.replaceState(null, '', '/settings');
  if (reason === 'dev') vi.stubEnv('PROD', false);
  await launch();
  expect(button('Retry')).toBeTruthy();
  expect(host().querySelector('.timeline, input, textarea')).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  expect(register).not.toHaveBeenCalled();
});

it('starts preparation from the online editor on the first visit', async () => {
  window.history.replaceState(null, '', '/');
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await launch();
  expect(register).toHaveBeenCalledTimes(1);
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
});

it('keeps failed account checks separate from setup and legacy access', async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await launch();
  expect(host().querySelector('h1')?.textContent).toBe('Offline editor');
  expect(host().querySelector('input, nav')).toBeNull();
  expect(register).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps shared-key installations out of automatic offline setup', async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await launch();
  expect(host().textContent).toContain('require accounts');
  expect(register).not.toHaveBeenCalled();
});

it('checks the active worker before advertising the editor, separately from project downloads', async () => {
  const actor = { name: 'Alice', kind: 'full', admin: false, id: 'a' };
  request.mockResolvedValueOnce(Response.json(actor))
    .mockImplementation(() => Promise.resolve(Response.json({ projects: [] })));
  let reply!: (data: unknown) => void;
  vi.stubGlobal('MessageChannel', class {
    port1 = { onmessage: null as null | ((e: { data: unknown }) => void), close: vi.fn() };
    port2 = { send: (data: unknown) => this.port1.onmessage?.({ data }), close: vi.fn() };
  });
  worker.postMessage.mockImplementation((data, [port]) => {
    expect(data).toEqual({ type: 'story-shell-status' });
    reply = port.send;
  });
  await launch();
  expect(host().textContent).toContain('Alice');
  expect(register).toHaveBeenCalledTimes(1);
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
  expect(host().textContent).not.toContain('Editor available offline');
  await act(async () => reply({ type: 'story-shell-status', ready: true }));
  expect(host().textContent).toContain('Editor available offline');
  await act(async () => button('Downloaded')!.click());
  expect(host().textContent).toContain('No downloaded projects');
});

it('updates the banner when download checks lose and recover the editor', async () => {
  request.mockResolvedValueOnce(Response.json({ name: 'Alice', kind: 'full', admin: false, id: 'a' }))
    .mockImplementation(() => Promise.resolve(Response.json({ projects: [] })));
  await launch();
  const { prepareEditor } = await import('./api/editorShell');
  await act(async () => { await prepareEditor(); });
  expect(host().textContent).toContain('Editor available offline');
  register.mockRejectedValueOnce(new Error('storage unavailable'));
  await act(async () => { await prepareEditor(); });
  expect(host().textContent).not.toContain('Editor available offline');
  expect(button('Retry offline setup')).toBeTruthy();
  await act(async () => { await prepareEditor(); });
  expect(host().textContent).toContain('Editor available offline');
  expect(button('Retry offline setup')).toBeUndefined();
});

it('lets the online library open and retry when installation fails', async () => {
  register.mockRejectedValueOnce(new Error('cache refused'));
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await launch();
  expect(host().textContent).toContain('Sign in');
  expect(button('Retry offline setup')).toBeTruthy();
  expect(host().textContent).not.toContain('Editor available offline');
  register.mockRejectedValueOnce(new Error('storage unavailable'));
  await act(async () => button('Retry offline setup')!.click());
  expect(register).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
});
