// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';
import { setApiKey } from '../api/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const account = { id: 'actor', name: 'Ada', kind: 'full', admin: false };
const first = { id: 'p1', title: 'First', role: 'owner' };
const second = { id: 'p2', title: 'Second', role: 'listener' };
const voice = { id: 'track-voice', type: 'voice', name: 'Dialogue' };
const ben = { id: 'b', login: 'ben', role: 'editor' };
const listener = { ...first, role: 'listener', actions: ['listen'], mix: null };
const viewer = { ...listener, role: 'viewer', actions: [...listener.actions, 'readTimeline'], tracks: [voice] };
const editor = { ...viewer, role: 'editor', actions: [...viewer.actions, 'editTimeline', 'generate'] };
const owner = { ...editor, role: 'owner', actions: [...editor.actions, 'manageMembers'], members: [ben] };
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function reply(body: unknown, status = 200) {
  request.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
}

async function mount(role: string) {
  reply(account);
  reply({ projects: [{ ...first, role }, second] });
  await act(async () => root.render(<App />));
}

async function click(name: string) {
  const button = [...host.querySelectorAll('button')]
    .find(b => (b.getAttribute('aria-label') ?? b.textContent) === name);
  if (!button) throw new Error('Missing button ' + name);
  await act(async () => button.click());
}

const panel = () => host.querySelector<HTMLElement>('[role=region]')!;
const post = () => request.mock.calls.filter(([, init]) => init?.method === 'POST');

async function open(data: typeof listener) {
  await mount(data.role);
  reply(data);
  await click('Project access for First');
  expect(panel()?.getAttribute('aria-label')).toBe('Project details for First');
}

it('lets an Owner change one role and remove only after confirmation using the current role', async () => {
  await open(owner);
  panel().querySelector('select')!.value = 'viewer';
  reply({ ...owner, members: [{ ...ben, role: 'viewer' }] });
  await click('Change role for ben');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  await click('Remove ben');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('ben'));
  expect(post()).toHaveLength(1);
  reply({ ...owner, members: [] });
  await click('Remove ben');
  expect(post().map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
    ['/api/v1/projects/p1/members', { accountId: 'b', previousRole: 'editor', role: 'viewer' }],
    ['/api/v1/projects/p1/members', { accountId: 'b', previousRole: 'viewer', role: 'remove' }],
  ]);
  expect(panel().textContent).not.toContain('ben');
  expect(panel().querySelector('input')?.value).toBe(voice.name);
  for (const [url, init] of request.mock.calls.slice(2)) {
    expect(url).toMatch(/^\/api\/v1\/projects\/p1\/(access|members)$/);
    const headers = new Headers(init?.headers);
    expect(headers.get('X-Story-Account')).toBe(account.id);
    expect(headers.has('X-API-Key')).toBe(false);
    expect(init).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
  }
});

it('lets an Editor rename a track, trimming the new name and checking the previous one', async () => {
  await open(editor);
  expect(panel().querySelector('select')).toBeNull();
  const input = panel().querySelector('input')!;
  expect(input.maxLength).toBe(80);
  for (const invalid of ['   ', 'No\0name']) {
    input.value = invalid;
    await click('Rename Voice track');
    expect(post()).toHaveLength(0);
  }
  input.value = '  Lead  ';
  reply({ ...editor, tracks: [{ ...voice, name: 'Lead' }] });
  await click('Rename Voice track');
  expect(post()[0][0]).toBe('/api/v1/projects/p1/tracks');
  expect(JSON.parse(String(post()[0][1]?.body))).toEqual({
    trackId: voice.id, previousName: voice.name, name: 'Lead',
  });
  expect(new Headers(post()[0][1]?.headers).get('X-Story-Account')).toBe(account.id);
  expect(panel().querySelector('input')?.value).toBe('Lead');
});

it('drops edit and sharing controls on downgrade and shows a Listener only the mix state', async () => {
  await open(owner);
  reply({ ...viewer, members: [ben] });
  await click('Refresh access');
  expect(panel().querySelector('dd')?.textContent).toBe(voice.name);
  expect(panel().querySelector('form')).toBeNull();
  expect(host.textContent).not.toContain('ben');
  expect(host.textContent).not.toContain('Create project invitation');
  expect(host.textContent).toContain('First · viewer');
  reply({ ...listener, tracks: [voice], members: [ben] });
  await click('Refresh access');
  expect(panel().textContent).toContain('No approved mix yet.');
  expect(panel().textContent).not.toContain(voice.name);
  expect(panel().querySelector('form,dd')).toBeNull();
  expect(host.textContent).toContain('First · listener');
});

it('refreshes conflicting edits once, without replay or stale form values', async () => {
  await open(editor);
  panel().querySelector('input')!.value = 'My edit';
  reply({ detail: 'do not display' }, 409);
  reply({ ...editor, tracks: [{ ...voice, name: 'Their edit' }] });
  await click('Rename Voice track');
  expect(post()).toHaveLength(1);
  expect(request.mock.calls.at(-1)?.[0]).toBe('/api/v1/projects/p1/access');
  expect(panel().querySelector('input')?.value).toBe('Their edit');
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  expect(host.textContent).not.toContain('do not display');
});

it.each([401, 403])('clears the open project and checks current access on HTTP %i', async status => {
  await open(owner);
  reply({ detail: 'private' }, status);
  reply({ ...account, id: 'other', name: 'Dee' });
  reply({ projects: [second] });
  await click('Refresh access');
  expect(panel()).toBeNull();
  expect(host.textContent).not.toMatch(/ben|First|private detail/);
  expect(host.textContent).toContain('Signed in as Dee');
});

it('ignores late responses for a different project and closes details on hide', async () => {
  await mount('owner');
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('Project access for First');
  reply({ ...listener, ...second });
  await click('Project access for Second');
  await act(async () => finish(new Response(JSON.stringify(owner))));
  expect(host.querySelectorAll('[role=region]')).toHaveLength(1);
  expect(panel().getAttribute('aria-label')).toBe('Project details for Second');
  expect(panel().textContent).not.toContain('ben');
  expect(panel().textContent).toContain('No approved mix yet.');
  await act(async () => { window.dispatchEvent(new Event('pagehide')); });
  expect(panel()).toBeNull();
});

it('does not display details returned for the wrong project', async () => {
  await mount('listener');
  reply(owner);
  await click('Project access for Second');
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  expect(host.textContent).not.toContain('ben');
  expect(panel().querySelector('input')).toBeNull();
});

it('drops stale inputs after an unsuccessful write and honors the latest action list', async () => {
  await open(owner);
  reply({ detail: 'private server detail' }, 400);
  await click('Change role for ben');
  expect(panel().querySelector('form')).toBeNull();
  expect(panel().textContent).not.toMatch(/ben|private server detail/);
  expect(panel().querySelector('[role=alert]')).toBeTruthy();
  reply({ ...owner, actions: ['listen'] });
  await click('Refresh access');
  expect(panel().textContent).not.toMatch(/ben|Track names/);
  expect(panel().querySelector('form')).toBeNull();
  expect(post()).toHaveLength(1);
});

it('ignores a late write denial for the project that was closed', async () => {
  await open(owner);
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('Change role for ben');
  reply({ ...listener, ...second });
  await click('Project access for Second');
  await act(async () => finish(new Response(null, { status: 403 })));
  expect(panel()?.getAttribute('aria-label')).toBe('Project details for Second');
  expect(panel().textContent).toContain('No approved mix yet.');
  expect(request.mock.calls.at(-1)?.[0]).toBe('/api/v1/projects/p2/access');
});

it('keeps revocation available to the Owner when the story cannot be opened', async () => {
  const unavailable = { ...owner, tracks: undefined, timelineUnavailable: true };
  await open(unavailable);
  expect(panel().textContent).toContain('Timeline unavailable');
  expect(panel().textContent).not.toContain('Track names');
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  reply({ ...unavailable, members: [] });
  await click('Remove ben');
  expect(post()).toHaveLength(1);
  expect(panel().textContent).not.toContain('ben');
});
