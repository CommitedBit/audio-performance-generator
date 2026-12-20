// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/projects"}
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '../api/accounts';
import { createProject, listProjects, openProject, renameProject, type LibraryProject } from '../api/library';
import useProjectStore from '../store/useProjectStore';
import ProjectsPage from './ProjectsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const auth = vi.hoisted(() => ({ session: 'signed out' as Session }));
vi.mock('../api/accounts', async importOriginal => ({
  ...await importOriginal<typeof import('../api/accounts')>(),
  get currentSession() { return auth.session; },
}));
vi.mock('../api/library', () => ({
  createProject: vi.fn(), listProjects: vi.fn(), openProject: vi.fn(), renameProject: vi.fn(),
}));

const account = { id: 'ada', name: 'Ada', kind: 'full', admin: false } as const;
const harbor: LibraryProject = {
  id: '11111111a', title: 'Harbor', role: 'owner', updatedAt: 1797710400000, revision: 3,
};
const beacon = { ...harbor, id: '22222222b', title: 'Beacon', updatedAt: harbor.updatedAt! - 5000 };
const viewer: LibraryProject = { ...harbor, id: 'v', title: 'Dawn', role: 'viewer' };
const editor: LibraryProject = { ...harbor, id: 'e', title: 'Noon', role: 'editor' };
const listener: LibraryProject = { ...harbor, id: 'l', title: 'Dusk', role: 'listener' };
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.resetAllMocks();
  auth.session = account;
  useProjectStore.setState(useProjectStore.getInitialState(), true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function mount(rows: LibraryProject[], downloaded?: ReadonlySet<string>) {
  vi.mocked(listProjects).mockResolvedValue(rows);
  await act(async () => root.render(
    <MemoryRouter initialEntries={['/projects']}>
      <Routes>
        <Route path="/projects" element={<ProjectsPage downloaded={downloaded} />} />
        <Route path="/" element={<div>Editor opened</div>} />
      </Routes>
    </MemoryRouter>
  ));
}

function button(name: string) {
  return [...host.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === name);
}
async function click(name: string) {
  await act(async () => button(name)!.click());
}
const titles = () => [...host.querySelectorAll('li h2')].map(n => n.textContent);
async function search(value: string) {
  const input = host.querySelector<HTMLInputElement>('input[type=search]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })));
}

it('sorts actual edit dates newest first with unknown last, searches by title and supports keyboard tabs', async () => {
  await mount([{ ...beacon, id: 'x', title: 'Ashore', updatedAt: null }, beacon, harbor, viewer]);
  expect(titles()).toEqual(['Harbor', 'Beacon', 'Ashore']);
  expect(host.querySelector('time')!.dateTime).toBe(new Date(harbor.updatedAt!).toISOString());
  expect(host.querySelectorAll('time')).toHaveLength(2);
  const select = host.querySelector('select')!;
  select.value = 'title';
  await act(async () => select.dispatchEvent(new Event('change', { bubbles: true })));
  expect(titles()).toEqual(['Ashore', 'Beacon', 'Harbor']);
  await search('  BEa ');
  expect(titles()).toEqual(['Beacon']);
  await search('missing');
  expect(host.textContent).toContain('No matching projects');
  await search('');
  await act(async () => button('Owned')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
  expect(document.activeElement).toBe(button('Shared'));
  expect(button('Shared')!.getAttribute('aria-selected')).toBe('true');
  expect(titles()).toEqual(['Dawn']);
});

it('shows only verified downloads that still belong to the account and clears them on refresh', async () => {
  await mount([harbor, viewer, listener], new Set([viewer.id, listener.id, 'another-account']));
  await click('Downloaded');
  expect(titles()).toEqual(['Dawn']);
  vi.mocked(listProjects).mockResolvedValueOnce([harbor]);
  await click('Refresh projects');
  expect(titles()).toEqual([]);
  expect(host.textContent).toContain('No downloaded projects');
});

it('starts guests on Shared and keeps Listener activity, rename controls and timelines private', async () => {
  auth.session = { ...account, kind: 'guest' };
  await mount([listener, editor, viewer]);
  expect(button('Shared')!.getAttribute('aria-selected')).toBe('true');
  expect(button('New project')).toBeUndefined();
  expect(button('Rename Dawn')).toBeUndefined();
  expect(button('Rename Noon')).toBeUndefined();
  expect(button('Open Dawn')).toBeDefined();
  expect(button('Open Noon')).toBeDefined();
  expect(button('Open Dusk')).toBeUndefined();
  const row = [...host.querySelectorAll('li')].find(li => li.textContent.includes('Dusk'))!;
  expect(row.textContent).toContain('Listener');
  expect(row.textContent).not.toContain('On server');
  expect(row.querySelector('time')).toBeNull();
});

it('creates a trimmed private project once and returns to unfiltered Owned', async () => {
  await mount([viewer]);
  await click('Shared');
  await search('dawn');
  await click('New project');
  const field = host.querySelector<HTMLInputElement>('form input')!;
  expect(field.maxLength).toBe(160);
  field.value = '   ';
  await click('Create project');
  expect(createProject).not.toHaveBeenCalled();
  field.value = '  Harbor  ';
  vi.mocked(createProject).mockResolvedValueOnce(harbor);
  vi.mocked(listProjects).mockResolvedValueOnce([harbor, viewer]);
  await click('Create project');
  expect(createProject).toHaveBeenCalledTimes(1);
  expect(createProject).toHaveBeenCalledWith('Harbor', expect.any(AbortSignal));
  expect(button('Owned')!.getAttribute('aria-selected')).toBe('true');
  expect(titles()).toEqual(['Harbor']);
  expect(openProject).not.toHaveBeenCalled();
});

it('renames the selected duplicate with its original revision and never replays a failed write', async () => {
  const duplicate = { ...beacon, title: harbor.title };
  await mount([harbor, duplicate]);
  await click('Rename 22222222 · Harbor');
  expect(host.querySelector('form')?.textContent).toContain('22222222 · Harbor');
  const field = host.querySelector<HTMLInputElement>('form input')!;
  expect(field.value).toBe('Harbor');
  field.value = '  Beacon ';
  vi.mocked(renameProject).mockResolvedValueOnce(beacon);
  await click('Save title');
  expect(renameProject).toHaveBeenCalledTimes(1);
  expect(renameProject).toHaveBeenCalledWith(duplicate, 'Beacon', expect.any(AbortSignal));
  expect(titles()).toEqual(['Harbor', 'Beacon']);
  await click('Rename Harbor');
  host.querySelector<HTMLInputElement>('form input')!.value = 'Changed';
  vi.mocked(renameProject).mockRejectedValueOnce(new Error('The project has changed.'));
  await click('Save title');
  expect(host.querySelector('[role=alert]')?.textContent).toContain('The project has changed.');
  await click('Refresh projects');
  expect(renameProject).toHaveBeenCalledTimes(2);
});

it('distinguishes a synced timeline, local edits, a newer revision and another account', async () => {
  const clean = { ...useProjectStore.getState().project, id: harbor.id };
  const server = { accountId: account.id, id: harbor.id, role: 'owner' as const, revision: 3, etag: 'tag', clean };
  useProjectStore.setState({ project: clean, server });
  await mount([harbor, beacon]);
  expect(host.textContent).toContain('Synced to server');
  expect(host.textContent).toContain('On server');
  act(() => useProjectStore.setState({ project: { ...clean } }));
  expect(host.textContent).toContain('Unsaved edits');
  vi.mocked(listProjects).mockResolvedValueOnce([{ ...harbor, revision: 4 }]);
  await click('Refresh projects');
  expect(host.textContent).toContain('Unsaved edits');
  expect(host.textContent).toContain('Newer version on server');
  act(() => useProjectStore.setState({ server: { ...server, accountId: 'other' } }));
  expect(host.textContent).not.toContain('Unsaved edits');
  expect(host.textContent).not.toContain('Newer version on server');
});

it('opens only on confirmed success and releases the request scope after navigation', async () => {
  await mount([harbor]);
  vi.mocked(openProject).mockResolvedValueOnce(false);
  await click('Open Harbor');
  expect(titles()).toEqual(['Harbor']);
  vi.mocked(openProject).mockResolvedValueOnce(true);
  await click('Open Harbor');
  expect(openProject).toHaveBeenCalledWith(harbor, expect.any(AbortSignal));
  expect(host.textContent).toBe('Editor opened');
  expect(vi.mocked(openProject).mock.calls[1][1].aborted).toBe(true);
});

it('blocks duplicate requests and never reloads a library after leaving during creation', async () => {
  await mount([]);
  await click('New project');
  host.querySelector<HTMLInputElement>('form input')!.value = 'New';
  let finish!: (created: LibraryProject) => void;
  vi.mocked(createProject).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await click('Create project');
  await click('Create project');
  expect(createProject).toHaveBeenCalledTimes(1);
  act(() => root.render(null));
  expect(vi.mocked(createProject).mock.calls[0][1].aborted).toBe(true);
  await act(async () => finish(harbor));
  expect(listProjects).toHaveBeenCalledTimes(1);
});

it('drops stale results on a failed refresh and allows a clean retry', async () => {
  await mount([harbor]);
  vi.mocked(listProjects).mockRejectedValueOnce(new Error('Server unavailable'));
  await click('Refresh projects');
  expect(titles()).toEqual([]);
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Server unavailable');
  await click('Refresh projects');
  expect(titles()).toEqual(['Harbor']);
});

it.each(['signed out', 'disabled'] as const)('makes no library request when %s', async state => {
  auth.session = state;
  await mount([]);
  expect(listProjects).not.toHaveBeenCalled();
  expect(host.querySelector('a')?.getAttribute('href') ?? null).toBe(state === 'signed out' ? '/account' : null);
});
