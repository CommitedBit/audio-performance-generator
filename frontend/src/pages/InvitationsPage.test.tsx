// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';
import { setApiKey } from '../api/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const admin = { id: 'a', name: 'Ada', kind: 'full', admin: true };
const guest = { id: 'b', name: 'Ben', kind: 'guest', admin: false };
const owned = { id: 'p1', title: 'Private story', role: 'owner' };
const shared = { id: 'p2', title: 'Shared story', role: 'editor' };
const request = vi.fn<typeof fetch>();
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  window.history.replaceState(null, '', '/invitations');
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.stubGlobal('fetch', request.mockReset());
  setApiKey('shared-key');
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setApiKey('');
  vi.unstubAllGlobals();
});

function reply(status: number, data?: unknown) {
  request.mockResolvedValueOnce(new Response(JSON.stringify(data), { status }));
}

function access(user: typeof admin, projects: typeof owned[]) {
  reply(200, user);
  reply(200, { projects });
}

async function open() {
  await act(async () => root.render(<App />));
  expect(host.querySelector('h1')?.textContent).toBe('Invitations');
}

function button(name: string) {
  return [...host.querySelectorAll('button')].find(el => el.textContent === name);
}

async function submit(action: string, fields: Record<string, string> = {}) {
  const target = button(action);
  if (!target) throw new Error('Missing button ' + action);
  for (const [name, value] of Object.entries(fields)) {
    const field = target.form!.elements.namedItem(name) as HTMLInputElement;
    field.value = value;
  }
  await act(async () => target.click());
}

function sent(path: string) {
  const [, init] = request.mock.calls.find(([url, init]) =>
    url === '/api/v1/' + path && init?.method === 'POST')!;
  return JSON.parse(String(init?.body));
}

it('lets an administrator invite a full account and an Owner share only their own project', async () => {
  access(admin, [shared]);
  await open();
  expect(button('Create project invitation')).toBeUndefined();
  reply(201, owned);
  await submit('Create private project', { title: owned.title });
  expect(sent('projects')).toEqual({ title: owned.title });
  const project = host.querySelector<HTMLSelectElement>('select[name=projectId]')!;
  expect([...project.options].map(o => o.value)).toEqual([owned.id]);
  reply(201, { code: 'project-secret' });
  await submit('Create project invitation', { login: 'ben', projectId: owned.id, role: 'viewer' });
  expect(sent('invitations')).toEqual({ kind: 'project', login: 'ben', projectId: owned.id, role: 'viewer' });
  expect(host.querySelector('code')?.textContent).toBe('project-secret');
  await submit('Hide code');
  expect(host.textContent).not.toContain('project-secret');
  reply(201, { code: 'full-secret' });
  await submit('Create full invitation', { login: 'dee' });
  expect(JSON.parse(String(request.mock.calls.at(-1)![1]?.body))).toEqual({ kind: 'full', login: 'dee' });
  expect(host.querySelector('code')?.textContent).toBe('full-secret');
  expect(window.location.href).toBe('https://story.test/invitations');
  expect(Object.values(localStorage)).toEqual(['shared-key']);
  expect(sessionStorage.length).toBe(0);
  for (const [url, init] of request.mock.calls) {
    expect(init).toMatchObject({ credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store' });
    const headers = new Headers(init?.headers);
    expect(headers.has('X-API-Key')).toBe(false);
    if (url !== '/api/v1/session') expect(headers.get('X-Story-Account')).toBe(admin.id);
  }
});

it('lets a guest join another project and upgrade without issuing an invitation or signing in again', async () => {
  access(guest, [shared]);
  await open();
  expect(button('Create private project')).toBeUndefined();
  expect(button('Create project invitation')).toBeUndefined();
  expect(button('Create full invitation')).toBeUndefined();
  const second = { ...owned, role: 'listener' };
  reply(200, { kind: 'guest', projectId: second.id, role: second.role });
  access(guest, [shared, second]);
  await submit('Accept invitation', { code: 'existing' });
  expect(sent('invitations/accept')).toEqual({ code: 'existing' });
  expect(host.textContent).toContain(shared.title);
  expect(host.textContent).toContain(second.title);
  expect(button('Create private project')).toBeUndefined();
  reply(200, { kind: 'full', projectId: null, role: null });
  access({ ...guest, kind: 'full' }, [shared, second]);
  await submit('Accept invitation', { code: 'upgrade' });
  expect(button('Create private project')).toBeTruthy();
  expect(button('Create full invitation')).toBeUndefined();
  expect(button('Create project invitation')).toBeUndefined();
  const posts = request.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(posts).toHaveLength(2);
  for (const [, init] of posts) expect(new Headers(init?.headers).get('X-Story-Account')).toBe(guest.id);
});

it('enrolls only an invited new login, clears secrets on either result and leaves sign-in separate', async () => {
  reply(401);
  await open();
  const fields = { code: 'new-code', login: 'new', password: ' test password fixture ' };
  reply(403, { detail: fields.password });
  await submit('Create invited account', fields);
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  expect(host.textContent).not.toContain(fields.password);
  expect(host.querySelector<HTMLInputElement>('[name=password]')?.value).toBe('');
  expect(host.querySelector<HTMLInputElement>('[name=code]')?.value).toBe('');
  reply(200, { kind: 'guest', projectId: 'p2', role: 'editor' });
  await submit('Create invited account', fields);
  expect(sent('invitations/accept')).toEqual(fields);
  expect(host.textContent).toContain('Account created. Sign in to continue.');
  expect(host.querySelector('a[href="/account"]')).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(3);
  expect(new Headers(request.mock.calls[2][1]?.headers).has('X-Story-Account')).toBe(false);
});

it('discards visible codes when hidden and rechecks a stale session without replaying the request', async () => {
  access(admin, [owned]);
  await open();
  reply(201, { code: 'secret' });
  await submit('Create full invitation', { login: 'dee' });
  expect(host.querySelector('code')).toBeTruthy();
  await act(async () => { window.dispatchEvent(new Event('pagehide')); });
  expect(host.querySelector('code')).toBeNull();
  access(admin, [owned]);
  await act(async () => { window.dispatchEvent(new Event('pageshow')); });
  expect(host.querySelector('code')).toBeNull();
  reply(401);
  access(guest, [shared]);
  await submit('Create full invitation', { login: 'dee' });
  expect(host.textContent).toContain(guest.name);
  expect(host.textContent).not.toContain(owned.title);
  expect(button('Create full invitation')).toBeUndefined();
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
});

it('offers no invitation form with accounts disabled', async () => {
  reply(404);
  await open();
  expect(host.textContent).toContain('Accounts are not enabled');
  expect(host.querySelector('form')).toBeNull();
});

it('rechecks once if another tab changes the account between reading it and listing projects', async () => {
  reply(200, admin);
  reply(401);
  access(guest, [shared]);
  await open();
  expect(host.textContent).toContain(guest.name);
  expect(host.querySelector('code')).toBeNull();
  expect(button('Create full invitation')).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(4);
});

it('keeps a late invitation response out of a different session after tab switching', async () => {
  access(admin, [owned]);
  await open();
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await submit('Create full invitation', { login: 'dee' });
  const hidden = vi.spyOn(document, 'hidden', 'get');
  try {
    hidden.mockReturnValue(true);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    access(guest, [shared]);
    hidden.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => finish(new Response(JSON.stringify({ code: 'late-secret' }), { status: 201 })));
    expect(host.textContent).toContain(guest.name);
    expect(host.textContent).not.toContain('late-secret');
    expect(button('Create full invitation')).toBeUndefined();
  } finally {
    hidden.mockRestore();
  }
});

it('distinguishes same-title projects for a non-admin Owner in both the list and invitation picker', async () => {
  const first = { ...owned, id: '12345678a' };
  const second = { ...owned, id: '12345678b' };
  access({ ...admin, admin: false }, [first, second, shared]);
  await open();
  expect(button('Create full invitation')).toBeUndefined();
  const list = [...host.querySelectorAll('li')].map(li => li.textContent);
  const choices = [...host.querySelectorAll<HTMLOptionElement>('select[name=projectId] option')]
    .filter(option => option.value).map(option => option.text);
  expect(choices).toHaveLength(2);
  expect(choices[0]).not.toBe(choices[1]);
  expect(list).toEqual([choices[0] + ' · owner', choices[1] + ' · owner', shared.title + ' · editor']);
  reply(201, { code: 'second-secret' });
  await submit('Create project invitation', { login: 'ben', projectId: second.id, role: 'editor' });
  expect(sent('invitations').projectId).toBe(second.id);
});
