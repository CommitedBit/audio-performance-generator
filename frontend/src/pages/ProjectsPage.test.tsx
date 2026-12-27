// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/projects"}
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '../api/accounts';
import { invalidateInspection } from '../api/accountScope';
import { syncOffline, type OfflineChoice } from '../api/offlineSync';
import { DownloadError, downloadProject, inspectDownloads } from '../api/downloads';
import { hasPendingDrafts } from '../store/useDrafts';
import { CopyUnconfirmed, copyProject, createProject, listProjects, openProject, renameProject, type LibraryProject } from '../api/library';
import useProjectStore from '../store/useProjectStore';
import ProjectsPage from './ProjectsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const auth = vi.hoisted(() => ({ session: 'signed out' as Session }));
vi.mock('../api/accounts', async importOriginal => ({
  ...await importOriginal<typeof import('../api/accounts')>(),
  get currentSession() { return auth.session; },
}));
vi.mock('../api/downloads', () => ({
  downloadProject: vi.fn(), inspectDownloads: vi.fn(),
  DownloadError: class extends Error {
    readonly retryable: boolean;
    constructor(message: string, retryable = true) { super(message); this.retryable = retryable; }
  },
}));
vi.mock('../store/useDrafts', () => ({ hasPendingDrafts: vi.fn() }));
vi.mock('../api/offlineSync', () => ({ syncOffline: vi.fn() }));
vi.mock('../api/library', () => ({
  CopyUnconfirmed: class extends Error {
    constructor() { super('Copy unconfirmed. Refresh projects and check Owned before trying again.'); }
  },
  copyProject: vi.fn(), createProject: vi.fn(), listProjects: vi.fn(), openProject: vi.fn(), renameProject: vi.fn(),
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
  vi.mocked(inspectDownloads).mockResolvedValue(new Map());
  vi.mocked(syncOffline).mockResolvedValue(new Map());
  auth.session = account;
  useProjectStore.setState(useProjectStore.getInitialState(), true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function verified(...ids: string[]) {
  return new Map(ids.map(id => [id, 'verified' as const]));
}
async function mount(rows: LibraryProject[]) {
  vi.mocked(listProjects).mockResolvedValue(rows);
  await act(async () => root.render(
    <MemoryRouter initialEntries={['/projects']}>
      <Routes>
        <Route path="/projects" element={<ProjectsPage />} />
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

const initialChoice: OfflineChoice = {
  editId: 'offline', clipId: 'voice', mine: 18, saved: 14, label: 'Footsteps', revision: 3, etag: 'v3',
  accountId: account.id, projectId: harbor.id, generation: 'original',
};

function positions(choice = initialChoice) {
  return new Map([[harbor.id, { state: 'conflict' as const, timeline: false, drafts: true, choice }]]);
}

it.each(['mine', 'saved'] as const)('compares both starts and checks a single %s click against a fresh library', async use => {
  vi.mocked(syncOffline).mockResolvedValueOnce(positions());
  await mount([harbor]);
  const group = host.querySelector('fieldset');
  expect(group?.querySelector('legend')?.textContent).toContain('Timeline conflict');
  expect(group?.textContent).toContain('Footsteps');
  expect(button('Rename Harbor')?.disabled).toBe(true);
  expect(group?.textContent).toMatch(/Your offline position\s*18 s/);
  expect(group?.textContent).toMatch(/Saved position\s*14 s/);
  expect(host.textContent).toContain('Private drafts synced to server.');
  expect(host.textContent).not.toContain('Timeline synced to server.');
  const fresh = { ...harbor, updatedAt: 200 };
  vi.mocked(listProjects).mockResolvedValueOnce([fresh]).mockResolvedValueOnce([{ ...fresh, revision: 4 }]);
  vi.mocked(syncOffline).mockResolvedValueOnce(new Map([[harbor.id, {
    state: 'synced', timeline: true, drafts: true,
  }]]));
  const buttonToClick = button(use === 'mine' ? 'Use my position' : 'Keep saved position')!;
  await act(async () => { buttonToClick.click(); buttonToClick.click(); });
  expect(syncOffline).toHaveBeenCalledTimes(2);
  expect(syncOffline).toHaveBeenLastCalledWith([fresh], account.id, expect.any(AbortSignal),
    expect.any(Function), expect.any(Function), { ...initialChoice, use });
  expect(host.querySelector('fieldset')).toBeNull();
  expect(host.textContent).toContain('Timeline synced to server.');
});

it('shows a third position and keeps an unrelated choice when a stale click is refused', async () => {
  const second = { ...initialChoice, projectId: beacon.id, label: 'Water' };
  vi.mocked(syncOffline).mockResolvedValueOnce(positions().set(beacon.id,
    { state: 'conflict', timeline: false, drafts: true, choice: second }));
  await mount([harbor, beacon]);
  const latest = { ...initialChoice, revision: 5, etag: 'v5', saved: 16 };
  vi.mocked(syncOffline).mockResolvedValueOnce(positions(latest));
  vi.mocked(listProjects).mockResolvedValue([{ ...harbor, revision: 5 }, beacon]);
  await click('Use my position');
  expect(host.textContent).toContain('Review both positions again');
  expect(host.textContent).toContain('16 s');
  expect(host.textContent).toContain('18 s');
  expect(host.textContent).toContain('Water');
  const first = host.querySelector('fieldset')!;
  expect(first.textContent).not.toContain('14 s');
  await click('Keep saved position');
  expect(vi.mocked(syncOffline).mock.calls[2][5]).toEqual({ ...latest, use: 'saved' });
});

it.each(['denied', 'newer', 'other-account', 'other-project'])(
  'hides stale position actions after a %s refresh', async fault => {
    const row = fault === 'newer' ? { ...harbor, revision: 4 } : fault === 'denied' ?
      { ...harbor, role: 'viewer' as const } : harbor;
    const choice = { ...initialChoice, accountId: fault === 'other-account' ? 'other' : account.id,
      projectId: fault === 'other-project' ? 'other' : harbor.id };
    vi.mocked(syncOffline).mockResolvedValueOnce(positions(choice));
    vi.mocked(listProjects).mockResolvedValueOnce([harbor]).mockResolvedValueOnce([row]);
    await mount([row]);
    if (fault === 'denied') await click('Shared');
    expect(titles()).toEqual(['Harbor']);
    expect(host.textContent).not.toContain('Footsteps');
    expect(button('Use my position')).toBeUndefined();
    expect(button('Keep saved position')).toBeUndefined();
    if (fault === 'newer') expect(host.textContent).toContain('Refresh to compare');
  });

it.each(['synced', 'refresh', 'pending', 'busy', 'unavailable'] as const)(
  'reports %s for an online-only Editor without offering a download or a copy', async state => {
    const confirmed = state === 'synced' || state === 'refresh';
    vi.mocked(syncOffline).mockResolvedValueOnce(new Map([[editor.id, {
      state, timeline: confirmed, drafts: confirmed,
    }]]));
    auth.session = { ...account, kind: 'guest' };
    await mount([editor]);
    if (state !== 'unavailable') expect(host.textContent).toContain('Offline access ended.');
    expect(host.textContent?.includes('Timeline synced to server.')).toBe(confirmed);
    expect(host.textContent?.includes('Private drafts synced to server.')).toBe(confirmed);
    expect(host.textContent).not.toContain('Download again');
    expect(host.textContent).not.toContain('Download verified');
    expect(button('Download project Noon')).toBeUndefined();
    expect(button('Copy project Noon')).toBeUndefined();
    expect(button('Open Noon')).toBeDefined();
    expect(inspectDownloads).toHaveBeenLastCalledWith([], expect.any(AbortSignal));
    expect(copyProject).not.toHaveBeenCalled();
    expect(downloadProject).not.toHaveBeenCalled();
    if (state === 'pending') expect(host.textContent).toContain('Refresh to retry sync');
    if (state === 'busy') expect(host.textContent).toContain('Close other editors');
    if (state === 'unavailable') expect(host.textContent).toContain('check for offline changes');
  });

it.each([viewer, listener])('shows only a held-work message after downgrade to $role', async row => {
  vi.mocked(syncOffline).mockResolvedValueOnce(new Map([[row.id, { state: 'held', timeline: false, drafts: false }]]));
  await mount([row]);
  await click('Shared');
  expect(host.textContent).toContain('Editing access ended.');
  expect(host.textContent).not.toContain('synced to server');
  expect(host.textContent).not.toContain('Footsteps');
  expect(button('Use my position')).toBeUndefined();
  expect(listProjects).toHaveBeenCalledOnce();
  expect(copyProject).not.toHaveBeenCalled();
});

it('rechecks a competing position online after the download grant ends and hides it after downgrade', async () => {
  const row = { ...harbor, role: 'editor' as const };
  auth.session = { ...account, kind: 'guest' };
  vi.mocked(syncOffline).mockResolvedValueOnce(positions()).mockResolvedValueOnce(positions());
  await mount([row]);
  expect(host.textContent).toContain('Footsteps');
  expect(host.textContent).toContain('Offline access ended.');
  expect(button('Download project Harbor')).toBeUndefined();
  vi.mocked(listProjects).mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...row, role: 'viewer' }]);
  await click('Use my position');
  expect(vi.mocked(syncOffline).mock.calls[1][5]).toEqual({ ...initialChoice, use: 'mine' });
  expect(host.textContent).not.toContain('Footsteps');
  expect(host.textContent).not.toContain('Review both positions again');
  expect(host.textContent).toContain('Editing access ended.');
  expect(host.textContent).not.toContain('Private drafts synced');
  expect(button('Use my position')).toBeUndefined();
  expect(copyProject).not.toHaveBeenCalled();
});

it.each(['repair', 'missing'] as const)('keeps unresolved work protected during %s', async state => {
  vi.mocked(syncOffline).mockResolvedValueOnce(new Map([[harbor.id, { state, timeline: false, drafts: false }]]));
  await mount([harbor]);
  expect(host.textContent).toContain('Changes kept on this device.');
  expect(host.textContent).toContain(state === 'repair' ? 'Refresh to retry repair.' : 'Keep this browser’s data.');
  expect(button('Rename Harbor')?.disabled).toBe(true);
  expect(button('Download project Harbor')).toBeUndefined();
});

it.each(['pending', 'busy', 'unavailable', 'synced', 'refresh'] as const)(
  'uses the latest role to hide %s details when a second list downgrades the Editor', async state => {
    const changed = { ...editor, role: 'viewer' as const };
    vi.mocked(syncOffline).mockResolvedValueOnce(new Map([
      [editor.id, { state, timeline: false, drafts: true }],
      [harbor.id, { state: 'synced' as const, timeline: true, drafts: false }],
    ]));
    vi.mocked(listProjects).mockResolvedValueOnce([editor, harbor]).mockResolvedValueOnce([changed, harbor]);
    await mount([changed, harbor]);
    await click('Shared');
    expect(host.textContent?.includes('Editing access ended.')).toBe(state === 'pending' || state === 'busy');
    expect(host.textContent).not.toContain('Private drafts synced');
    expect(host.textContent).not.toContain('Offline access ended.');
    expect(host.textContent).not.toContain('Download again');
  });

it('suggests a fresh sync when editing returns after the first permission check', async () => {
  const wasViewer = { ...editor, role: 'viewer' as const };
  vi.mocked(syncOffline).mockResolvedValueOnce(new Map([
    [editor.id, { state: 'held' as const, timeline: false, drafts: false }],
    [harbor.id, { state: 'synced' as const, timeline: true, drafts: false }],
  ]));
  vi.mocked(listProjects).mockResolvedValueOnce([wasViewer, harbor]).mockResolvedValueOnce([editor, harbor]);
  await mount([editor, harbor]);
  await click('Shared');
  expect(host.textContent).not.toContain('Editing access ended.');
  expect(host.textContent).toContain('Refresh to retry sync');
});

it.each(['held', 'pending', 'busy', 'conflict', 'unavailable'] as const)(
  'distinguishes a clean open document from %s work on this device', async state => {
    const role = state === 'held' ? 'viewer' as const : 'editor' as const;
    const clean = { ...useProjectStore.getState().project, id: editor.id };
    const server = { accountId: account.id, id: editor.id, role, revision: 3, etag: 'tag', clean };
    useProjectStore.setState({ project: clean, server });
    vi.mocked(syncOffline).mockResolvedValueOnce(new Map([[editor.id, { state, timeline: false, drafts: false }]]));
    await mount([{ ...editor, role }]);
    await click('Shared');
    if (state === 'unavailable') {
      expect(host.textContent).toContain('Online edits · Synced to server');
      expect(host.textContent).toContain('Could not check for offline changes');
    } else {
      expect(host.textContent).not.toContain('Synced to server');
      expect(host.textContent).toContain('On server');
    }
  });

it('does not suggest offline work exists to an Editor who never downloaded the story', async () => {
  await mount([editor]);
  await click('Shared');
  expect(host.textContent).not.toContain('Offline access ended.');
  expect(host.textContent).not.toContain('Editing access ended.');
});

it('syncs before showing Projects, refreshes the changed story and keeps local checks read only', async () => {
  const after = { ...harbor, revision: 8 };
  const report = new Map([[harbor.id, { state: 'synced' as const, timeline: true, drafts: true }]]);
  let finish!: (result: typeof report) => void;
  vi.mocked(syncOffline).mockImplementationOnce((_rows, _actor, _signal, _busy, start) => {
    start();
    return new Promise(resolve => { finish = resolve; });
  });
  vi.mocked(listProjects).mockResolvedValueOnce([harbor]).mockResolvedValueOnce([after]);
  vi.mocked(inspectDownloads).mockResolvedValue(verified(harbor.id));
  await mount([after]);
  expect(host.textContent).toContain('Syncing offline changes');
  expect(button('Refresh projects')!.disabled).toBe(true);
  expect(titles()).toEqual([]);
  expect(inspectDownloads).not.toHaveBeenCalled();
  await act(async () => finish(report));
  expect(syncOffline).toHaveBeenCalledWith([harbor], account.id, expect.any(AbortSignal),
    expect.any(Function), expect.any(Function));
  expect(inspectDownloads).toHaveBeenCalledWith([after], expect.any(AbortSignal));
  expect(host.textContent).toContain('Timeline synced to server.');
  expect(host.textContent).toContain('Private drafts synced to server.');
  await click('Downloaded');
  expect(syncOffline).toHaveBeenCalledTimes(1);
  await click('Refresh projects');
  expect(syncOffline).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain('Private drafts synced');
});

it.each(['busy', 'pending', 'conflict', 'refresh', 'unavailable'] as const)(
  'gives a specific recovery action for %s and never claims unconfirmed work was synced', async state => {
    vi.mocked(syncOffline).mockResolvedValueOnce(new Map([[harbor.id,
      { state, timeline: false, drafts: state === 'conflict' }]]));
    await mount([harbor]);
    const advice = { busy: 'Close other editors', pending: 'Refresh to retry sync', conflict: 'Timeline conflict',
      refresh: 'Download again', unavailable: 'check for offline changes' };
    expect(host.textContent).toContain(advice[state]);
    expect(host.textContent).not.toContain('Timeline synced to server.');
    expect(host.textContent?.includes('Private drafts synced to server.')).toBe(state === 'conflict');
  });

it.each(['conflict', 'pending', 'busy'] as const)(
  'does not offer a replacement for a stale download while sync is %s', async state => {
    vi.mocked(syncOffline).mockResolvedValueOnce(new Map([[harbor.id, { state, timeline: false, drafts: false }]]));
    vi.mocked(inspectDownloads).mockResolvedValue(new Map([[harbor.id, 'incomplete']]));
    await mount([harbor]);
    expect(button('Open Harbor')).toBeDefined();
    expect(button('Retry download Harbor')).toBeUndefined();
    expect(button('Download project Harbor')).toBeUndefined();
    expect(host.textContent).not.toContain('Download incomplete');
    await click('Downloaded');
    expect(host.textContent).not.toContain('choose Retry download');
  });

it('keeps a late sync report out of a subsequent visit', async () => {
  let finish!: (value: Awaited<ReturnType<typeof syncOffline>>) => void;
  vi.mocked(syncOffline).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mount([harbor]);
  const signal = vi.mocked(syncOffline).mock.calls[0][2];
  await act(async () => root.render(<p>Signed out</p>));
  expect(signal.aborted).toBe(true);
  await act(async () => finish(new Map([[harbor.id, { state: 'synced', timeline: true, drafts: true }]])));
  expect(listProjects).toHaveBeenCalledTimes(1);
  expect(inspectDownloads).not.toHaveBeenCalled();
  expect(host.textContent).toBe('Signed out');
});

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

it('limits verified downloads to the current role and offline grant on every refresh', async () => {
  vi.mocked(inspectDownloads).mockResolvedValue(verified(viewer.id, listener.id, editor.id, 'another-account'));
  const allowed = { ...editor, canDownload: true };
  await mount([harbor, viewer, listener, allowed]);
  expect(inspectDownloads).toHaveBeenCalledExactlyOnceWith([harbor, allowed], expect.any(AbortSignal));
  await click('Downloaded');
  expect(titles()).toEqual(['Noon']);
  vi.mocked(listProjects).mockResolvedValueOnce([harbor, editor, { ...viewer, canDownload: true }]);
  await click('Refresh projects');
  expect(titles()).toEqual([]);
  expect(host.textContent).toContain('No downloaded projects');
});

it('cannot republish a cached Editor grant after a different window withdraws offline access', async () => {
  const allowed = { ...editor, canDownload: true };
  vi.mocked(inspectDownloads).mockResolvedValue(verified(allowed.id));
  await mount([allowed]);
  invalidateInspection();
  await click('Downloaded');
  expect(inspectDownloads).toHaveBeenCalledTimes(1);
  expect(titles()).toEqual([]);
  expect(host.textContent).toContain('Refresh');
  vi.mocked(listProjects).mockResolvedValueOnce([allowed]);
  await click('Refresh projects');
  expect(titles()).toEqual(['Noon']);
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

it('withholds sync status while device cleanup or recovery is unresolved', async () => {
  const clean = { ...useProjectStore.getState().project, id: harbor.id };
  const server = { accountId: account.id, id: harbor.id, role: 'owner' as const, revision: 3, etag: 'tag', clean };
  useProjectStore.setState({ project: clean, server, cleaningDevice: true });
  await mount([harbor]);
  expect(host.textContent).toContain('Saving…');
  act(() => useProjectStore.setState({ cleaningDevice: false, deviceError: { retry: vi.fn() } }));
  expect(host.textContent).toContain('Device save failed');
  expect(host.textContent).not.toContain('Synced to server');
  act(() => useProjectStore.setState({ deviceError: undefined, server: { ...server, journalIssue: 'additional' } }));
  expect(host.textContent).toContain('Pending edits on device');
  act(() => useProjectStore.setState({ server: { ...server, journalIssue: 'unavailable' } }));
  expect(host.textContent).toContain('Editing paused');
  expect(host.textContent).not.toContain('Synced to server');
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
  expect(inspectDownloads).not.toHaveBeenCalled();
  expect(host.querySelector('a')?.getAttribute('href') ?? null).toBe(state === 'signed out' ? '/account' : null);
});

const granted = { ...editor, canCopy: true };
const copied = { ...harbor, id: 'copy', title: 'My version', updatedAt: harbor.updatedAt! + 12000 };
const titleField = () => host.querySelector<HTMLInputElement>('form input')!;

it('offers copies to full Owners and only individually authorized Editors', async () => {
  await mount([
    { ...harbor, canCopy: false }, granted, { ...editor, id: 'late', title: 'Late', canCopy: false },
    { ...editor, id: 'early', title: 'Early' }, { ...viewer, canCopy: true }, { ...listener, canCopy: true },
  ]);
  expect(button('Copy project Harbor')).toBeDefined();
  await click('Shared');
  expect(button('Copy project Noon')).toBeDefined();
  for (const title of ['Late', 'Early', 'Dawn', 'Dusk']) expect(button('Copy project ' + title)).toBeUndefined();
});

it('never offers guests a copy even with a stale grant or a downloaded project', async () => {
  auth.session = { ...account, kind: 'guest' };
  vi.mocked(inspectDownloads).mockResolvedValue(verified(harbor.id, granted.id));
  await mount([harbor, { ...granted, canDownload: true }]);
  await click('Downloaded');
  expect(titles()).toHaveLength(2);
  expect(button('Copy project Noon')).toBeUndefined();
  expect(button('Copy project Harbor')).toBeUndefined();
});

it('copies the exact selected story, explains the boundary and shows a confirmed private row', async () => {
  const source = { ...granted, title: 'Harbor', id: '99999999e' };
  await mount([harbor, source]);
  const editorState = useProjectStore.getState();
  await click('Shared');
  await search('Harbor');
  await click('Copy project 99999999 · Harbor');
  const form = host.querySelector('form')!;
  expect(form.textContent).toContain('99999999 · Harbor');
  expect(form.textContent).toMatch(/independent.*private/i);
  expect(form.textContent).toMatch(/latest saved timeline.*dialogue.*full recordings/i);
  expect(form.textContent).toMatch(/members.*voice permissions.*drafts.*approved mix.*unplaced takes/i);
  expect(form.querySelector('label')?.textContent).toContain('Copy title');
  expect(document.activeElement).toBe(titleField());
  titleField().value = '  My version  ';
  vi.mocked(copyProject).mockResolvedValueOnce(copied);
  await click('Create copy');
  expect(copyProject).toHaveBeenCalledExactlyOnceWith(source, copied.title, expect.any(AbortSignal));
  expect(button('Owned')?.getAttribute('aria-selected')).toBe('true');
  expect(titles()).toEqual(['My version', '11111111 · Harbor']);
  expect(host.querySelector('time')?.dateTime).toBe(new Date(copied.updatedAt).toISOString());
  expect(host.querySelector('[role=status]')?.textContent).toBe('Private copy created.');
  expect(button('Open My version')).toBeDefined();
  expect(listProjects).toHaveBeenCalledOnce();
  expect(openProject).not.toHaveBeenCalled();
  expect(useProjectStore.getState()).toBe(editorState);
});

it('blocks only the open source while timeline edits remain unconfirmed, even mid-form', async () => {
  const clean = { ...useProjectStore.getState().project, id: harbor.id };
  const server = { accountId: account.id, id: harbor.id, role: 'owner' as const, revision: 3, etag: 'tag', clean };
  useProjectStore.setState({ project: { ...clean }, server });
  await mount([harbor, beacon]);
  expect(button('Copy project Harbor')?.disabled).toBe(true);
  expect(host.textContent).toMatch(/save.*timeline.*before copying/i);
  expect(button('Copy project Beacon')?.disabled).toBe(false);
  act(() => useProjectStore.setState({ project: clean }));
  await click('Copy project Harbor');
  titleField().value = copied.title;
  act(() => useProjectStore.setState({ saving: true }));
  expect(button('Create copy')?.disabled).toBe(true);
  await act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true })));
  expect(copyProject).not.toHaveBeenCalled();
  act(() => useProjectStore.setState({ saving: false }));
  vi.mocked(copyProject).mockResolvedValueOnce(copied);
  await click('Create copy');
  expect(copyProject).toHaveBeenCalledExactlyOnceWith(harbor, copied.title, expect.any(AbortSignal));
});

it('requires a legal title and lets the writer cancel without copying', async () => {
  await mount([harbor]);
  await click('Copy project Harbor');
  for (const invalid of ['    ', 'a\0b', '🎵'.repeat(161)]) {
    titleField().value = invalid;
    await click('Create copy');
    expect(host.querySelector('[role=alert]')?.textContent).toContain('160');
  }
  await click('Cancel');
  expect(host.querySelector('form')).toBeNull();
  expect(copyProject).not.toHaveBeenCalled();
});

it('sends one copy request for duplicate submits and retires a late reply on account switch', async () => {
  await mount([harbor]);
  await click('Copy project Harbor');
  titleField().value = '🎵'.repeat(160);
  let done!: (row: LibraryProject) => void;
  vi.mocked(copyProject).mockReturnValue(new Promise(resolve => { done = resolve; }));
  await act(async () => {
    const form = host.querySelector('form')!;
    for (let n = 0; n < 2; n++) form.dispatchEvent(new Event('submit', { bubbles: true }));
  });
  expect(copyProject).toHaveBeenCalledExactlyOnceWith(harbor, '🎵'.repeat(160), expect.any(AbortSignal));
  expect(button('Create copy')?.disabled).toBe(true);
  expect(titles()).toEqual(['Harbor']);
  auth.session = { ...account, id: 'someone-else' };
  await mount([beacon]);
  expect(vi.mocked(copyProject).mock.calls[0][2].aborted).toBe(true);
  await act(async () => done(copied));
  expect(titles()).toEqual(['Beacon']);
  expect(host.textContent).not.toContain('Private copy created');
});

it('drops revoked copy controls after a failed attempt and refreshes without replay', async () => {
  await mount([granted]);
  await click('Shared');
  await click('Copy project Noon');
  titleField().value = copied.title;
  vi.mocked(copyProject).mockRejectedValueOnce(new Error('Check your access to this project.'));
  await click('Create copy');
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Check your access');
  expect(host.textContent).not.toContain('Private copy created');
  expect(titles()).toEqual([]);
  vi.mocked(listProjects).mockResolvedValueOnce([editor]);
  await click('Refresh projects');
  await click('Shared');
  expect(titles()).toEqual(['Noon']);
  expect(button('Copy project Noon')).toBeUndefined();
  expect(copyProject).toHaveBeenCalledOnce();
  expect(openProject).not.toHaveBeenCalled();
});

it('directs a lost reply to unfiltered Owned without assuming success or creating a duplicate', async () => {
  await mount([granted]);
  await click('Shared');
  await search('Noon');
  await click('Copy project Noon');
  titleField().value = copied.title;
  vi.mocked(copyProject).mockRejectedValueOnce(new CopyUnconfirmed());
  await click('Create copy');
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Refresh projects and check Owned');
  expect(host.textContent).not.toContain('Private copy created');
  expect(titles()).toEqual([]);
  expect(button('Create copy')).toBeUndefined();
  vi.mocked(listProjects).mockResolvedValueOnce([copied, granted]);
  await click('Refresh projects');
  expect(button('Owned')?.getAttribute('aria-selected')).toBe('true');
  expect(titles()).toEqual([copied.title]);
  expect(copyProject).toHaveBeenCalledOnce();
  expect(openProject).not.toHaveBeenCalled();
});

it('retires an open copy form when the same account loses full access', async () => {
  await mount([granted]);
  await click('Shared');
  await click('Copy project Noon');
  titleField().value = 'Private';
  auth.session = { ...account, kind: 'guest' };
  await click('Create copy');
  expect(copyProject).not.toHaveBeenCalled();
  await mount([granted]);
  expect(button('Copy project Noon')).toBeUndefined();
  expect(host.querySelector('form')).toBeNull();
});

it('blocks an unconfirmed timeline save without affecting another account’s project', async () => {
  const clean = { ...useProjectStore.getState().project, id: harbor.id };
  const server = { accountId: account.id, id: harbor.id, role: 'owner' as const, revision: 3, etag: 'tag', clean };
  useProjectStore.setState({ project: clean, server, saveError: { message: 'Unconfirmed', retry: vi.fn() } });
  await mount([harbor]);
  expect(button('Copy project Harbor')?.disabled).toBe(true);
  act(() => useProjectStore.setState({ server: { ...server, accountId: 'not-ada' } }));
  expect(button('Copy project Harbor')?.disabled).toBe(false);
});

it.each(['full', 'guest'] as const)('requires an individual download grant for a %s Editor', async kind => {
  auth.session = { ...account, kind };
  const allowed = { ...editor, canDownload: true };
  await mount([allowed, { ...editor, id: 'late', title: 'Late', canCopy: true },
    { ...viewer, canDownload: true }, { ...listener, canDownload: true }]);
  if (kind === 'full') await click('Shared');
  for (const title of ['Late', 'Dawn', 'Dusk']) expect(button('Download project ' + title)).toBeUndefined();
  expect(button('Download project Noon')).toBeDefined();
  vi.mocked(inspectDownloads).mockResolvedValue(verified(allowed.id));
  vi.mocked(downloadProject).mockResolvedValueOnce({ revision: 5, recordings: 1 });
  await click('Download project Noon');
  expect(downloadProject).toHaveBeenCalledExactlyOnceWith(allowed, expect.any(AbortSignal));
  expect(host.textContent).toContain('Download verified. Revision 5 and 1 recording on this device.');
  vi.mocked(listProjects).mockResolvedValueOnce([editor]);
  await click('Refresh projects');
  expect(button('Download project Noon')).toBeUndefined();
});

it('reports verification only after one completed download and a fresh inspection, without replacing the editor', async () => {
  await mount([harbor, { ...beacon, title: 'Harbor' }]);
  const before = useProjectStore.getState();
  let finish!: (receipt: { revision: number; recordings: number }) => void;
  vi.mocked(downloadProject).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const action = 'Download project 11111111 · Harbor';
  expect(button(action)).toBeDefined();
  await click(action);
  await click(action);
  expect(downloadProject).toHaveBeenCalledExactlyOnceWith(harbor, expect.any(AbortSignal));
  expect(button(action)?.disabled).toBe(true);
  expect(host.querySelector('[role=status]')?.textContent).toContain('Downloading 11111111 · Harbor');
  expect(host.textContent).not.toContain('Download verified');
  let confirm!: (result: ReturnType<typeof verified>) => void;
  vi.mocked(inspectDownloads).mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
  await act(async () => finish({ revision: 7, recordings: 2 }));
  expect(inspectDownloads).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain('Download verified');
  expect(button('Open 11111111 · Harbor')?.disabled).toBe(false);
  await act(async () => confirm(verified(harbor.id)));
  expect(host.querySelector('[role=status]')?.textContent)
    .toBe('Download verified. Revision 7 and 2 recordings on this device.');
  expect(host.querySelector('li')?.textContent).toContain('Download verified');
  expect(button(action)?.disabled).toBe(false);
  await click('Downloaded');
  expect(host.textContent).toContain('No downloaded projects');
  expect(useProjectStore.getState()).toBe(before);
  expect(openProject).not.toHaveBeenCalled();
});

it('waits for the selected timeline and private drafts without blocking downloads of other stories', async () => {
  const clean = { ...useProjectStore.getState().project, id: harbor.id };
  const server = { accountId: account.id, id: harbor.id, role: 'owner' as const, revision: 3, etag: 'tag', clean };
  useProjectStore.setState({ project: { ...clean }, server });
  vi.mocked(downloadProject).mockResolvedValue({ revision: 3, recordings: 0 });
  await mount([harbor, beacon]);
  expect(button('Download project Harbor')).toBeDefined();
  await click('Download project Harbor');
  expect(downloadProject).not.toHaveBeenCalled();
  act(() => useProjectStore.setState({ project: clean, saving: true }));
  await click('Download project Harbor');
  expect(downloadProject).not.toHaveBeenCalled();
  act(() => useProjectStore.setState({ saving: false }));
  vi.mocked(hasPendingDrafts).mockReturnValue(true);
  await click('Download project Harbor');
  expect(downloadProject).not.toHaveBeenCalled();
  expect(host.textContent).toMatch(/save.*private drafts.*before downloading/i);
  await click('Download project Beacon');
  expect(downloadProject).toHaveBeenCalledExactlyOnceWith(beacon, expect.any(AbortSignal));
  vi.mocked(hasPendingDrafts).mockReturnValue(false);
  vi.mocked(inspectDownloads).mockResolvedValue(verified(harbor.id));
  await click('Download project Harbor');
  expect(downloadProject).toHaveBeenLastCalledWith(harbor, expect.any(AbortSignal));
  expect(host.textContent).toContain('0 recordings');
  act(() => useProjectStore.setState({ server: { ...server, liveStopped: 'denied' } }));
  expect(button('Download project Harbor')).toBeUndefined();
  expect(host.textContent).not.toContain('Download verified');
});

it('reports a refused download without success or a stale grant', async () => {
  await mount([{ ...editor, canDownload: true }]);
  await click('Shared');
  expect(button('Download project Noon')).toBeDefined();
  vi.mocked(downloadProject).mockRejectedValueOnce(new DownloadError('Offline permission ended.', false));
  await click('Download project Noon');
  expect(host.querySelector('[role=alert]')?.textContent).toBe('Offline permission ended.');
  expect(host.textContent).not.toContain('Download verified');
  expect(button('Retry download Noon')).toBeUndefined();
  expect(button('Download project Noon')).toBeUndefined();
  vi.mocked(listProjects).mockResolvedValueOnce([editor]);
  await click('Refresh projects');
  expect(button('Download project Noon')).toBeUndefined();
  expect(downloadProject).toHaveBeenCalledTimes(1);
});

it('never starts a download for a different account and retires a late receipt on switch', async () => {
  await mount([harbor]);
  expect(button('Download project Harbor')).toBeDefined();
  const other = { ...account, id: 'other', name: 'Other' };
  auth.session = other;
  await click('Download project Harbor');
  expect(downloadProject).not.toHaveBeenCalled();
  auth.session = account;
  let finish!: () => void;
  vi.mocked(downloadProject).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ revision: 7, recordings: 2 });
  }));
  await click('Download project Harbor');
  auth.session = other;
  await mount([beacon]);
  expect(vi.mocked(downloadProject).mock.calls[0][1].aborted).toBe(true);
  await act(async () => finish());
  expect(titles()).toEqual(['Beacon']);
  expect(host.textContent).not.toContain('Download verified');
});

it('lists only verified downloads and rechecks storage on entry and refresh', async () => {
  vi.mocked(inspectDownloads).mockResolvedValueOnce(new Map([
    [harbor.id, 'verified'], [beacon.id, 'incomplete'], ['other', 'unavailable'],
  ]));
  await mount([harbor, beacon, { ...beacon, id: 'other', title: 'Other' }]);
  expect(host.querySelector('li')?.textContent).toContain('Download verified');
  expect(button('Retry download Beacon')?.closest('li')?.textContent).toContain('Download incomplete');
  expect(button('Download project Other')?.closest('li')?.textContent).toContain('Download check unavailable');
  vi.mocked(inspectDownloads).mockResolvedValueOnce(verified(beacon.id));
  await click('Downloaded');
  expect(titles()).toEqual(['Beacon']);
  vi.mocked(inspectDownloads).mockRejectedValueOnce(new Error('internal error'));
  await click('Refresh projects');
  expect(inspectDownloads).toHaveBeenCalledTimes(3);
  expect(titles()).toEqual([]);
  expect(host.textContent).toContain('Download check unavailable');
  expect(host.textContent).not.toContain('No downloaded projects');
  expect(host.textContent).not.toContain('internal error');
  await click('Owned');
  expect(button('Open Harbor')?.disabled).toBe(false);
});

it('offers retry on a failed replacement and keeps the previous package separate from the failure', async () => {
  vi.mocked(inspectDownloads).mockResolvedValue(verified(harbor.id));
  await mount([harbor]);
  await click('Downloaded');
  expect(titles()).toEqual(['Harbor']);
  vi.mocked(downloadProject).mockRejectedValueOnce(new DownloadError('Not enough browser storage.'));
  await click('Download project Harbor');
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Not enough browser storage.');
  expect(button('Owned')?.getAttribute('aria-selected')).toBe('true');
  expect(button('Retry download Harbor')?.closest('li')?.textContent).toContain('Download incomplete');
  expect(host.textContent).not.toContain('Download verified');
  expect(downloadProject).toHaveBeenCalledTimes(1);
  vi.mocked(hasPendingDrafts).mockReturnValue(true);
  const clean = { ...useProjectStore.getState().project, id: harbor.id };
  const server = { accountId: account.id, id: harbor.id, role: 'owner' as const, revision: 3, etag: 'tag', clean };
  act(() => useProjectStore.setState({ project: clean, server }));
  await click('Retry download Harbor');
  expect(downloadProject).toHaveBeenCalledTimes(1);
  vi.mocked(hasPendingDrafts).mockReturnValue(false);
  vi.mocked(downloadProject).mockResolvedValueOnce({ revision: 3, recordings: 2 });
  await click('Retry download Harbor');
  expect(downloadProject).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(button('Retry download Harbor')).toBeUndefined();
  expect(host.textContent).toContain('Download verified. Revision 3 and 2 recordings');
});

it('withholds success if the package disappears before the receipt and offers repair', async () => {
  await mount([harbor]);
  vi.mocked(downloadProject).mockResolvedValueOnce({ revision: 3, recordings: 2 });
  await click('Download project Harbor');
  expect(host.textContent).not.toContain('Download verified');
  expect(button('Retry download Harbor')?.closest('li')?.textContent).toContain('Download incomplete');
  await click('Downloaded');
  expect(titles()).toEqual([]);
});

it('ignores an older inspection after an interrupted guest download', async () => {
  auth.session = { ...account, kind: 'guest' };
  let finish!: (result: ReturnType<typeof verified>) => void;
  vi.mocked(inspectDownloads).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await mount([{ ...editor, canDownload: true }]);
  expect(button('Open Noon')?.disabled).toBe(false);
  vi.mocked(downloadProject).mockRejectedValueOnce(new DownloadError('Interrupted.'));
  await click('Download project Noon');
  expect(button('Retry download Noon')).toBeDefined();
  await act(async () => finish(verified(editor.id)));
  expect(button('Retry download Noon')).toBeDefined();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Interrupted.');
  expect(host.textContent).not.toContain('Download verified');
});

it('retires stale inspections on refresh and account switch even for the same project id', async () => {
  const checks = vi.mocked(inspectDownloads);
  let first!: (result: ReturnType<typeof verified>) => void;
  let second!: (result: ReturnType<typeof verified>) => void;
  checks.mockReturnValueOnce(new Promise(resolve => { first = resolve; }))
    .mockReturnValueOnce(new Promise(resolve => { second = resolve; }));
  await mount([harbor]);
  expect(button('Refresh projects')?.disabled).toBe(false);
  await click('Refresh projects');
  expect(checks).toHaveBeenCalledTimes(2);
  expect(checks.mock.calls[0][1].aborted).toBe(true);
  await act(async () => first(verified(harbor.id)));
  expect(host.textContent).not.toContain('Download verified');
  auth.session = { ...account, id: 'other' };
  await mount([harbor]);
  expect(checks.mock.calls[1][1].aborted).toBe(true);
  await act(async () => second(verified(harbor.id)));
  expect(host.textContent).not.toContain('Download verified');
});

it('returns a guest to Shared for repair if the stored replacement fails its final check', async () => {
  auth.session = { ...account, kind: 'guest' };
  vi.mocked(inspectDownloads).mockResolvedValue(verified(editor.id));
  await mount([{ ...editor, canDownload: true }]);
  await click('Downloaded');
  vi.mocked(downloadProject).mockResolvedValueOnce({ revision: 3, recordings: 2 });
  vi.mocked(inspectDownloads).mockResolvedValueOnce(new Map([[editor.id, 'unavailable']]));
  await click('Download project Noon');
  expect(button('Shared')?.getAttribute('aria-selected')).toBe('true');
  expect(button('Retry download Noon')).toBeDefined();
  expect(host.querySelector('[role=alert]')?.textContent).toMatch(/verify/i);
  expect(host.textContent).not.toContain('Download verified');
});

it('shows the confirmed offline date, pauses at the deadline and renews on refresh', async () => {
  const week = 7 * 86400000;
  const checkedAt = 1797710400000;
  vi.useFakeTimers();
  try {
    vi.setSystemTime(checkedAt + week - 1);
    auth.session = { ...account, kind: 'guest' };
    vi.mocked(inspectDownloads).mockResolvedValue(new Map([[editor.id, { checkedAt }]]));
    await mount([{ ...editor, canDownload: true }]);
    const deadline = () => host.querySelector<HTMLTimeElement>('.offline-deadline time')?.dateTime;
    expect(deadline()).toBe(new Date(checkedAt + week).toISOString());
    expect(host.textContent).toContain('Download verified');
    await click('Downloaded');
    expect(titles()).toEqual(['Noon']);
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(titles()).toEqual([]);
    expect(host.textContent).toContain('Offline access paused');
    expect(host.textContent).not.toContain('Download verified');
    await click('Shared');
    expect(button('Retry download Noon')).toBeUndefined();
    vi.mocked(inspectDownloads).mockResolvedValue(new Map([[editor.id, { checkedAt: Date.now() }]]));
    await click('Refresh projects');
    expect(deadline()).toBe(new Date(checkedAt + 2 * week).toISOString());
    expect(host.textContent).not.toContain('Offline access paused');
    expect(downloadProject).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('refreshes a suspended Editor deadline on focus without changing Owner access', async () => {
  const checkedAt = Date.now();
  const time = vi.spyOn(Date, 'now').mockReturnValue(checkedAt);
  try {
    vi.mocked(inspectDownloads).mockResolvedValue(new Map<string, 'verified' | { checkedAt: number }>([
      [harbor.id, 'verified'], [editor.id, { checkedAt }],
    ]));
    await mount([harbor, { ...editor, canDownload: true }]);
    await click('Downloaded');
    expect(titles()).toContain('Noon');
    expect(host.querySelectorAll('.offline-deadline')).toHaveLength(1);
    time.mockReturnValue(checkedAt - 1);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(titles()).toEqual(['Harbor']);
    expect(host.textContent).toContain('Offline access paused');
  } finally {
    time.mockRestore();
  }
});

it('rechecks a renamed project before showing verification for its new revision', async () => {
  vi.mocked(inspectDownloads).mockResolvedValueOnce(verified(harbor.id));
  await mount([harbor]);
  expect(host.textContent).toContain('Download verified');
  const updated = { ...harbor, title: 'Pier', revision: 4 };
  vi.mocked(renameProject).mockResolvedValueOnce(updated);
  await click('Rename Harbor');
  titleField().value = updated.title;
  await click('Save title');
  expect(inspectDownloads).toHaveBeenLastCalledWith([updated], expect.any(AbortSignal));
  expect(host.textContent).not.toContain('Download verified');
});

it('offers a route to repair incomplete packages without listing them in Downloaded', async () => {
  vi.mocked(inspectDownloads).mockResolvedValue(new Map([[harbor.id, 'incomplete']]));
  await mount([harbor]);
  await click('Downloaded');
  expect(titles()).toEqual([]);
  expect(host.textContent).toContain('Retry download in Owned or Shared');
});

it('retires the previous download inspection on entry to Downloaded', async () => {
  let late!: (result: ReturnType<typeof verified>) => void;
  vi.mocked(inspectDownloads).mockReturnValueOnce(new Promise(resolve => { late = resolve; }));
  await mount([harbor]);
  await click('Downloaded');
  expect(titles()).toEqual([]);
  await act(async () => late(verified(harbor.id)));
  expect(titles()).toEqual([]);
  expect(vi.mocked(inspectDownloads).mock.calls[0][1].aborted).toBe(true);
});

it.each(['mine', 'saved'] as const)('shows both complete trims and submits the %s timing choice', async use => {
  const choice: OfflineChoice = { ...initialChoice, kind: 'timing', initial: { start: 3, offset: 1, duration: 5 },
    mine: { start: 4, offset: 2, duration: 4 }, saved: { start: 3, offset: 1, duration: 3 } };
  vi.mocked(syncOffline).mockResolvedValueOnce(positions(choice));
  await mount([harbor]);
  expect(host.textContent).toContain('Start 4 s · Offset 2 s · Duration 4 s');
  expect(host.textContent).toContain('Start 3 s · Offset 1 s · Duration 3 s');
  vi.mocked(syncOffline).mockResolvedValueOnce(new Map());
  await click(use === 'mine' ? 'Use my timing' : 'Keep saved timing');
  expect(syncOffline).toHaveBeenLastCalledWith([harbor], account.id, expect.any(AbortSignal),
    expect.any(Function), expect.any(Function), { ...choice, use });
});

it.each([
  ['gain', 'gain', '', 'mine'], ['fadeIn', 'fade in', ' s', 'saved'], ['fadeOut', 'fade out', ' s', 'mine'],
] as const)('compares the offline and saved %s in the proper units', async (setting, label, unit, use) => {
  const choice: OfflineChoice = { ...initialChoice, setting, mine: .6, saved: .3 };
  vi.mocked(syncOffline).mockResolvedValueOnce(positions(choice));
  await mount([harbor]);
  expect(host.textContent).toContain('Your offline ' + label + ' 0.6' + unit);
  expect(host.textContent).toContain('Saved ' + label + ' 0.3' + unit);
  if (!unit) expect(host.textContent).not.toContain('0.6 s');
  vi.mocked(syncOffline).mockResolvedValueOnce(positions({ ...choice, saved: .5 }));
  await click((use === 'mine' ? 'Use my ' : 'Keep saved ') + label);
  expect(syncOffline).toHaveBeenLastCalledWith([harbor], account.id, expect.any(AbortSignal),
    expect.any(Function), expect.any(Function), { ...choice, use });
  expect(host.textContent).toContain('Review both values again.');
  expect(host.textContent).toContain('Saved ' + label + ' 0.5' + unit);
});

it('explains that a right-only comparison keeps queued moves separate', async () => {
  const saved = { start: 14, offset: 1, duration: 4 };
  const choice: OfflineChoice = { ...initialChoice, kind: 'timing', rightOnly: true, initial: null,
    saved, mine: { ...saved, duration: 5 } };
  vi.mocked(syncOffline).mockResolvedValueOnce(positions(choice));
  await mount([harbor]);
  expect(host.textContent).toContain('Only the duration changes. Queued moves and other edits stay separate.');
  expect(host.textContent).not.toContain('Choose the full timing');
  vi.mocked(syncOffline).mockResolvedValueOnce(new Map());
  await click('Keep saved timing');
  expect(syncOffline).toHaveBeenLastCalledWith([harbor], account.id, expect.any(AbortSignal),
    expect.any(Function), expect.any(Function), { ...choice, use: 'saved' });
});
