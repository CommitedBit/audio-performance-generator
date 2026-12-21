// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';
import { setApiKey } from '../api/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const account = { id: 'a'.repeat(32), name: 'Ada', kind: 'full', admin: false };
const project = { id: 'b'.repeat(32), title: 'North' };
const projectPath = '/api/v1/projects/' + project.id + '/permissions';
const voicePath = '/api/v1/voice-permissions';
const reference = project.id + '.' + account.id;
const flags = { approveMix: false, offline: false, copy: false };
const editor = { id: 'c'.repeat(32), login: 'ben', full: true, ...flags };
const guest = { id: 'd'.repeat(32), login: 'dee', full: false, ...flags };
const effective = { ...flags, voices: [] };
const owner = { id: project.id, role: 'owner', effective, editors: [editor, guest] };
const voice = { id: 'e'.repeat(32), label: 'Narrator', grants: [] };
const grant = { projectId: project.id, accountId: account.id };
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

function reply(body: unknown, status = 200) {
  request.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
}

function button(name: string) {
  return [...host.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === name);
}

async function click(name: string) {
  const target = button(name);
  if (!target) throw new Error('Missing button ' + name);
  await act(async () => target.click());
}

async function open(role?: string) {
  reply(account);
  reply({ projects: role ? [{ ...project, role }] : [] });
  await act(async () => root.render(<App />));
  if (role) {
    reply({ ...project, role, actions: ['listen'], mix: null });
    await click('Project access for North');
    expect(request).toHaveBeenCalledTimes(3);
  }
}

function writes(path: string) {
  return request.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => {
    expect(url).toBe(path);
    return JSON.parse(String(init?.body));
  });
}

function checkRequests(path: string) {
  const calls = request.mock.calls.filter(([url]) => url === path);
  expect(calls[0][1]?.method).toBe('GET');
  for (const [, init] of calls) {
    expect(init).toMatchObject({ mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Story-Account')).toBe(account.id);
    expect(headers.has('X-API-Key')).toBe(false);
  }
}

it.each([
  ['approveMix', 'mix approval'], ['offline', 'offline access'], ['copy', 'independent copy'],
])('grants and revokes just %s for one full Editor and hides guest copying', async (permission, label) => {
  await open('owner');
  reply(owner);
  await click('Project permissions');
  expect(button('Grant independent copy to dee')).toBeUndefined();
  expect(button('Grant offline access to dee')).toBeTruthy();
  expect(button('Grant mix approval to dee')).toBeTruthy();
  reply({ ...owner, editors: [{ ...editor, [permission]: true }, guest] });
  await click('Grant ' + label + ' to ben');
  expect(button('Revoke ' + label + ' from dee')).toBeUndefined();
  reply(owner);
  await click('Revoke ' + label + ' from ben');
  expect(writes(projectPath)).toEqual(['true', 'false'].map(enabled => ({
    accountId: editor.id, permission, enabled,
  })));
  expect(button('Grant ' + label + ' to ben')).toBeTruthy();
  checkRequests(projectPath);
});

it('shows effective permissions and the private Editor reference only until demotion', async () => {
  await open('editor');
  reply({ id: project.id, role: 'editor', effective: { ...effective, offline: true, voices: [voice.id] } });
  await click('Project permissions');
  const field = host.querySelector<HTMLInputElement>('input[aria-label="Editor reference"]')!;
  expect(field.readOnly).toBe(true);
  expect(field.value).toBe(reference);
  expect(host.textContent).toContain('Offline access granted');
  expect(host.textContent).toContain('Mix approval not granted');
  expect(host.textContent).toContain('Independent copy not granted');
  expect(host.textContent).toContain('Voice grants 1');
  expect(host.textContent).toContain(voice.id);
  expect(button('Grant offline access to ben')).toBeUndefined();
  reply({}, 403);
  reply(account);
  reply({ projects: [{ ...project, role: 'viewer' }] });
  await click('Refresh project permissions');
  expect(host.textContent).toContain('North · viewer');
  expect(host.textContent).not.toContain(voice.id);
  expect(host.querySelector('input[aria-label="Editor reference"]')).toBeNull();
  expect(button('Project permissions')).toBeUndefined();
});

it.each(['viewer', 'listener'])('offers no project permissions to a %s', async role => {
  await open(role);
  expect(button('Voice permissions')).toBeTruthy();
  expect(button('Project permissions')).toBeUndefined();
});

it.each([project.id, 'ad4505c9-c24a-45f1-9fbf-610fddbaa747'])(
  'lets a sample owner grant and revoke only the specified reference for %s', async projectId => {
    const grant = { projectId, accountId: account.id };
    const reference = projectId + '.' + account.id;
    await open();
    expect(request).toHaveBeenCalledTimes(2);
    reply({ voices: [voice] });
    await click('Voice permissions');
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Editor reference for Narrator"]')!;
    field.value = 'invalid';
    await click('Grant voice Narrator');
    expect(writes(voicePath)).toHaveLength(0);
    field.value = reference;
    reply({ voices: [{ ...voice, grants: [grant] }] });
    await click('Grant voice Narrator');
    reply({ voices: [voice] });
    await click('Revoke voice Narrator for ' + reference);
    expect(writes(voicePath)).toEqual(['true', 'false'].map(enabled => ({
      ...grant, voiceId: voice.id, enabled,
    })));
    expect(host.textContent).not.toContain(reference);
    expect(host.querySelector('audio,a[download]')).toBeNull();
    expect(location.search).toBe('');
    expect(Object.values(localStorage)).toEqual(['shared-key']);
    checkRequests(voicePath);
  });

it('discards previous grants and never replays an unconfirmed write', async () => {
  await open('owner');
  reply(owner);
  await click('Project permissions');
  reply({ detail: 'server secret' }, 503);
  await click('Grant offline access to ben');
  expect(host.textContent).not.toMatch(/ben|server secret/);
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  reply(owner);
  await click('Refresh project permissions');
  expect(writes(projectPath)).toHaveLength(1);
  expect(button('Grant offline access to ben')).toBeTruthy();
});

it('drops grants on account change and ignores a late response from a hidden page', async () => {
  await open();
  reply({ voices: [{ ...voice, grants: [grant] }] });
  await click('Voice permissions');
  reply({}, 401);
  reply({ ...account, name: 'Different', id: editor.id });
  reply({ projects: [] });
  await click('Refresh voice permissions');
  expect(host.textContent).not.toContain(voice.label);
  expect(host.textContent).toContain('Signed in as Different');
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('Voice permissions');
  await act(async () => { window.dispatchEvent(new Event('pagehide')); });
  await act(async () => finish(new Response(JSON.stringify({ voices: [voice] }))));
  expect(host.textContent).not.toContain(voice.label);
});

it('withholds grant controls after an incomplete response', async () => {
  await open('owner');
  reply({ ...owner, editors: [{ id: editor.id, login: editor.login }] });
  await click('Project permissions');
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  expect(button('Grant offline access to ben')).toBeUndefined();
  reply({ voices: [{ ...voice, id: undefined }] });
  await click('Voice permissions');
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  expect(button('Grant voice Narrator')).toBeUndefined();
});

it('ignores a delayed denial after closing the voice panel and checks a changed project role', async () => {
  await open('owner');
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('Voice permissions');
  reply({ ...project, role: 'owner', actions: ['listen'], mix: null });
  await click('Project access for North');
  await act(async () => finish(new Response(null, { status: 403 })));
  expect(button('Project permissions')).toBeTruthy();
  reply({ ...owner, role: 'editor' });
  reply(account);
  reply({ projects: [{ ...project, role: 'editor' }] });
  await click('Project permissions');
  expect(host.textContent).toContain('North · editor');
  expect(host.textContent).not.toContain('ben');
});
