// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/projects"}
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const read = vi.hoisted(() => vi.fn());
const open = vi.hoisted(() => vi.fn());
vi.mock('./api/offlineLibrary', () => ({
  offlineLibrary: read, watchOfflineAccess: vi.fn(), lockDownloads: vi.fn(), editorWindow: 7 * 86400000,
}));
vi.mock('./api/offlineFiles', () => ({ openOffline: open }));
vi.mock('./api/sessionWatch', () => ({ watchSession: vi.fn() }));
const worker = { scriptURL: 'https://story.test/story-worker.js' };
const entry = { id: 'a', title: 'Empty Harbor', revision: 2, role: 'owner', checkedAt: 100, sources: [] };
const valid = vi.fn();
const files = { accountId: 'user', current: valid, projects: [entry] };
const story = { project: { id: 'a', name: entry.title, tracks: [{ id: 't', type: 'voice', name: 'Narrator' }],
  clips: [{ id: 'c', label: 'The waves', trackId: 't', audioId: 's', projectId: 'a', blobId: 's',
    start: 0, duration: 2, offset: 0 }] }, checkedAt: 100, load: vi.fn() };
const request = vi.fn<typeof fetch>();
const host = () => document.getElementById('root')!;
const button = (label: string) => [...host().querySelectorAll('button')]
  .find(b => b.getAttribute('aria-label') === label || b.textContent === label);
const click = async (label: string) => { await act(async () => { button(label)!.click(); }); };
const launch = async () => { await act(async () => { await import('./main'); }); };

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('PROD', true);
  document.body.innerHTML = '<div id="root"></div>';
  history.replaceState(null, '', '/projects');
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', { userAgent: 'test', serviceWorker: { controller: worker } });
  vi.stubGlobal('fetch', request.mockReset().mockRejectedValue(new TypeError('network')));
  valid.mockReset().mockReturnValue(true);
  read.mockReset().mockResolvedValue(files);
  open.mockReset().mockResolvedValue(story);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('opens only the explicitly selected offline story and clears its timeline on close', async () => {
  await launch();
  expect(host().textContent).toContain('Empty Harbor');
  expect(open).not.toHaveBeenCalled();
  await click('Open offline Empty Harbor');
  expect(open).toHaveBeenCalledWith('user', entry, expect.any(AbortSignal));
  expect(host().querySelector('.timeline')?.getAttribute('data-readonly')).toBe('true');
  const state = (await import('./store/useProjectStore')).default.getState();
  expect(state.server?.role).toBe('viewer');
  expect(state.server?.liveVisit).toBeUndefined();
  expect(host().textContent).toContain('The waves');
  expect(button('Play')?.disabled).toBe(false);
  const signal = open.mock.calls[0][2];
  await click('Close project');
  expect(signal.aborted).toBe(true);
  expect(host().textContent).not.toContain('The waves');
  expect((await import('./store/useProjectStore')).default.getState().project.clips).toEqual([]);
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(['pagehide', 'storage', 'focus'])('ends private playback on %s when another session takes over', async event => {
  await launch();
  await click('Open offline Empty Harbor');
  valid.mockReturnValue(false);
  await act(async () => { window.dispatchEvent(event === 'storage'
    ? new StorageEvent(event, { key: 'story.offline.library' }) : new Event(event)); });
  expect(open.mock.calls[0][2].aborted).toBe(true);
  expect(host().textContent).not.toContain('Empty Harbor');
  expect(host().textContent).not.toContain('The waves');
});

it('discards an open that finishes after the device changes accounts', async () => {
  let finish!: () => void;
  open.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(story); }));
  await launch();
  await click('Open offline Empty Harbor');
  valid.mockReturnValue(false);
  await act(async () => finish());
  expect(host().textContent).not.toContain('The waves');
  expect(host().textContent).not.toContain('Empty Harbor');
});

it('keeps an Owner project open when a separate Editor grant reaches its deadline', async () => {
  const now = Date.now();
  const time = vi.spyOn(Date, 'now').mockReturnValue(now);
  const other = { ...entry, id: 'b', title: 'Borrowed', role: 'editor', checkedAt: now - 6 * 86400000 };
  read.mockResolvedValue({ ...files, projects: [entry, other] });
  await launch();
  await click('Open offline Empty Harbor');
  time.mockReturnValue(now + 86400000);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(open.mock.calls[0][2].aborted).toBe(false);
  expect(host().textContent).toContain('The waves');
  await click('Close project');
  expect(host().textContent).not.toContain('Borrowed');
});

it('keeps private files locked when response headers arrive but reading the body fails', async () => {
  const response = Response.json({});
  vi.spyOn(response, 'json').mockRejectedValue(new TypeError('stream lost'));
  request.mockResolvedValueOnce(response);
  await launch();
  expect(read).not.toHaveBeenCalled();
});

it('rechecks a deadline at the click even if the browser suspended its timer', async () => {
  const checkedAt = Date.now();
  const time = vi.spyOn(Date, 'now').mockReturnValue(checkedAt);
  read.mockResolvedValue({ ...files, projects: [{ ...entry, role: 'editor', checkedAt }] });
  await launch();
  time.mockReturnValue(checkedAt + 7 * 86400000);
  await click('Open offline Empty Harbor');
  expect(open).not.toHaveBeenCalled();
  expect(host().textContent).toMatch(/permission/i);
});

it('offers no expired Editor titles', async () => {
  read.mockResolvedValue({ ...files, projects: [{ ...entry, role: 'editor', checkedAt: Date.now() - 7 * 86400000 }] });
  await launch();
  expect(host().textContent).not.toContain('Empty Harbor');
  expect(host().textContent).toMatch(/permission/i);
});

it('shows the verified recording problem and reconnects without replaying private state', async () => {
  const { OfflineFileError } = await import('./engine/ClipAudioError');
  open.mockRejectedValueOnce(new OfflineFileError('Recording “Music” is unavailable. Reconnect and choose Retry download.'));
  await launch();
  await click('Open offline Empty Harbor');
  expect(host().querySelector('[role=alert]')?.textContent).toContain('“Music”');
  expect(host().textContent).not.toContain('The waves');
  request.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await click('Retry');
  expect(host().textContent).not.toContain('Empty Harbor');
  expect(request).toHaveBeenCalledTimes(2);
});

it('keeps browser storage details private', async () => {
  open.mockRejectedValueOnce(new Error('sensitive path'));
  await launch();
  await click('Open offline Empty Harbor');
  expect(host().textContent).not.toContain('sensitive path');
  expect(host().querySelector('[role=alert]')?.textContent).toContain('Reconnect');
});

it.each([403, 500, 502])('does not use offline access for an HTTP %i', async status => {
  request.mockResolvedValueOnce(new Response(null, { status }));
  await launch();
  expect(read).not.toHaveBeenCalled();
  expect(host().textContent).not.toContain('Empty Harbor');
  expect(host().textContent).toContain('0 clips');
});
