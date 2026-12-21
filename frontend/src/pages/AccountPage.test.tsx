// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';
import { getApiKey, setApiKey } from '../api/client';
import useProjectStore from '../store/useProjectStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const alice = { id: 'a', name: 'Alice', kind: 'full', admin: true };
const bob = { id: 'b', name: 'Bob', kind: 'full', admin: false };
const request = vi.fn<typeof fetch>();
let root: Root;
let host: HTMLElement;

function reply(status: number, data?: unknown) {
  request.mockResolvedValueOnce(new Response(JSON.stringify(data), { status }));
}

beforeEach(() => {
  window.history.replaceState(null, '', '/account');
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.stubGlobal('fetch', request.mockReset());
  setApiKey('shared-key');
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.history.replaceState(null, '', '/');
  useProjectStore.setState(useProjectStore.getInitialState(), true);
  setApiKey('');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openPage() {
  await act(async () => root.render(<App />));
  expect(host.querySelector('h1')?.textContent).toBe('Account');
}

async function click(name: string) {
  const button = [...host.querySelectorAll('button')].find(el => el.textContent === name);
  if (!button) throw new Error('Missing button ' + name);
  await act(async () => button.click());
}

async function submit(action: string) {
  const password = host.querySelector<HTMLInputElement>('input[type=password]')!;
  host.querySelector<HTMLInputElement>('input[name=login]')!.value = 'bob';
  password.value = ' test secret ';
  await click(action);
  expect(password.value).toBe('');
}

it('checks the session, signs in and signs out without sending the editor key', async () => {
  reply(401);
  await openPage();
  expect(host.textContent).toContain('Signed out');
  reply(200, bob);
  await submit('Sign in');
  expect(host.textContent).toContain('Signed in as Bob');
  reply(204);
  await click('Sign out');
  expect(host.textContent).toContain('Signed out');
  expect(getApiKey()).toBe('shared-key');
  expect(request.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['GET', 'POST', 'DELETE']);
  for (const [url, init] of request.mock.calls) {
    expect(url).toBe('/api/v1/session');
    expect(init).toMatchObject({
      mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    });
    expect(new Headers(init?.headers).has('X-API-Key')).toBe(false);
    if (init?.method === 'POST') {
      expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
      expect(JSON.parse(String(init.body))).toEqual({ login: 'bob', password: ' test secret ' });
    } else expect(init?.body).toBeUndefined();
  }
});

it('keeps the current editor through cancelled or refused switches and resets it on success', async () => {
  useProjectStore.getState().addClip('track-music', 'private', 2);
  useProjectStore.setState({ selectedClipId: 'selected', playing: true });
  const project = useProjectStore.getState().project;
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  reply(200, alice);
  await openPage();
  await submit('Switch account');
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/unsaved/i));
  expect(request).toHaveBeenCalledTimes(1);
  expect(useProjectStore.getState().project).toBe(project);

  reply(401, { detail: ' test secret ' });
  await submit('Switch account');
  expect(host.textContent).toContain('Signed in as Alice');
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  expect(host.textContent).not.toContain('test secret');
  expect(useProjectStore.getState().project).toBe(project);

  reply(200, bob);
  await submit('Switch account');
  expect(host.textContent).toContain('Signed in as Bob');
  expect(useProjectStore.getState()).toEqual(useProjectStore.getInitialState());
  expect(getApiKey()).toBe('shared-key');
});

it('warns before closing an unsaved timeline on sign-in and sign-out', async () => {
  reply(401);
  await openPage();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  useProjectStore.getState().addClip('track-sfx', 'first', 1);
  reply(200, alice);
  await submit('Sign in');
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(useProjectStore.getState().project.clips).toHaveLength(0);
  useProjectStore.getState().addClip('track-voice', 'second', 1);
  reply(503);
  await click('Sign out');
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  expect(useProjectStore.getState().project.clips).toHaveLength(1);
  reply(204);
  await click('Sign out');
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(useProjectStore.getState().project.clips).toHaveLength(0);
});

it('clears unfinished passwords on refresh and sign-out', async () => {
  reply(200, alice);
  await openPage();
  for (const action of ['Check session', 'Sign out']) {
    const field = host.querySelector<HTMLInputElement>('input[type=password]')!;
    field.value = 'unfinished';
    if (action === 'Check session') reply(200, alice);
    else reply(204);
    await click(action);
    expect(host.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('');
  }
});

it('rechecks an expired session and offers no sign-in when accounts are disabled', async () => {
  request.mockRejectedValueOnce(new Error('private network details'));
  await openPage();
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  expect(host.textContent).not.toContain('private network details');
  reply(200, alice);
  await click('Check session');
  expect(host.textContent).toContain('Signed in as Alice');
  reply(401);
  await click('Check session');
  expect(host.textContent).toContain('Signed out');
  expect(host.textContent).not.toContain('Alice');
  reply(404);
  await click('Check session');
  expect(host.textContent).toContain('Accounts are not enabled');
  expect(host.querySelector('form')).toBeNull();
});

it.each(['Switch account', 'Sign out'])('waits for %s before opening a new timeline', async action => {
  reply(200, alice);
  await openPage();
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  if (action === 'Sign out') await click(action);
  else await submit(action);
  reply(200, { providers: [], defaults: {} });
  await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/"]')!.click());
  expect(host.querySelector('textarea')).toBeNull();
  expect(host.querySelector('[role=status]')).toBeTruthy();

  await act(async () => finish(action === 'Sign out'
    ? new Response(null, { status: 204 })
    : new Response(JSON.stringify(bob))));
  if (action === 'Sign out') expect(host.textContent).toContain('Sign in');
  else expect(host.querySelector('textarea')).toBeTruthy();
  expect(host.textContent).toContain('0 clips');
});
