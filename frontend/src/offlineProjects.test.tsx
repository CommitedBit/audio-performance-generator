// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/projects"}
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const read = vi.hoisted(() => vi.fn());
const open = vi.hoisted(() => vi.fn());
const restore = vi.hoisted(() => vi.fn());
const write = vi.hoisted(() => vi.fn());
vi.mock('./api/offlineWork', () => ({
  readWork: restore, writeWork: write, OfflineWorkError: class extends Error {},
}));
vi.mock('./api/offlineLibrary', () => ({
  offlineLibrary: read, watchOfflineAccess: vi.fn(), lockDownloads: vi.fn(), editorWindow: 7 * 86400000,
}));
vi.mock('./api/offlineFiles', () => ({ openOffline: open }));
vi.mock('./api/sessionWatch', () => ({ watchSession: vi.fn() }));
const worker = { scriptURL: 'https://story.test/story-worker.js' };
const entry = { id: 'a', title: 'Empty Harbor', revision: 2, role: 'owner', checkedAt: 100, sources: [] };
const valid = vi.fn();
const files = { accountId: 'user', current: valid, projects: [entry] };
const settings = { model: 'soft', voice: 'calm', seconds: null };
const story = { recovery: { integrity: 'seal' }, drafts: { voice: [{ id: 'one', revision: 4, text: 'Original', settings },
  { id: 'two', revision: 1, text: 'Alternate', settings }], music: [], sfx: [] }, etag: 'tag',
  project: { id: 'a', name: entry.title, tracks: [{ id: 't', type: 'voice', name: 'Narrator' }],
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
  vi.stubGlobal('navigator', { userAgent: 'test', serviceWorker: { controller: worker },
    locks: { request: (_key: string, _options: unknown, acquire: (lock: object) => Promise<void>) => acquire({}) } });
  vi.stubGlobal('fetch', request.mockReset().mockRejectedValue(new TypeError('network')));
  valid.mockReset().mockReturnValue(true);
  read.mockReset().mockResolvedValue(files);
  open.mockReset().mockResolvedValue(story);
  restore.mockReset().mockResolvedValue({ project: story.project, work: { edits: [], drafts: {} } });
  write.mockReset().mockResolvedValue('next');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('keeps the pending position choice intact until Projects completes its sync', async () => {
  restore.mockResolvedValue({ project: story.project, work: { edits: [], drafts: {} }, decisions: [{ use: 'saved' }] });
  await launch();
  await click('Open offline Empty Harbor');
  expect(host().textContent).toContain('Reconnect and open Projects to finish syncing your position choice.');
  expect(host().textContent).not.toContain('The waves');
  expect(write).not.toHaveBeenCalled();
  expect(open.mock.calls[0][2].aborted).toBe(true);
});

it('opens only the explicitly selected offline story and clears its timeline on close', async () => {
  await launch();
  expect(host().textContent).toContain('Empty Harbor');
  expect(open).not.toHaveBeenCalled();
  await click('Open offline Empty Harbor');
  expect(open).toHaveBeenCalledWith('user', entry, expect.any(AbortSignal));
  expect(host().querySelector('.timeline')?.getAttribute('data-readonly')).toBe('false');
  const state = (await import('./store/useProjectStore')).default.getState();
  expect(state.server?.role).toBe('owner');
  expect(state.server?.editReceipts).toBe(true);
  expect(host().querySelector('[aria-label="Clip settings"]')).toBeTruthy();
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

const editor = () => host().querySelector('textarea')!;
const input = async (value: string) => {
  const el = editor();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const guarded = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
const visit = async () => {
  await launch();
  await click('Open offline Empty Harbor');
};

it('serializes timeline and draft changes across delayed saves and guards the last keystroke', async () => {
  await visit();
  expect(host().textContent).not.toContain('Waiting to sync');
  const store = (await import('./store/useProjectStore')).default;
  let first!: () => void;
  let second!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { first = () => resolve('g1'); }))
    .mockImplementationOnce(() => new Promise(resolve => { second = () => resolve('g2'); }));
  await act(async () => { store.getState().moveClip('c', 1); });
  expect(write).toHaveBeenCalledTimes(1);
  const base = { accountId: 'user', ref: entry, project: story.project, drafts: story.drafts, etag: story.etag, recovery: story.recovery };
  expect(restore).toHaveBeenCalledWith(base, open.mock.calls[0][2]);
  expect(write.mock.calls[0][0]).toEqual(base);
  expect(write.mock.calls[0][2]).toBeUndefined();
  expect(write.mock.calls[0][3].aborted).toBe(false);
  const edits = write.mock.calls[0][1].edits;
  expect(edits).toEqual([{ editId: expect.any(String), projectId: 'a', clipId: 'c', kind: 'move',
    before: 0, after: 1, baseRevision: 2 }]);
  await input('first');
  await input('final');
  expect(write).toHaveBeenCalledTimes(1);
  expect(host().textContent).toContain('Saving on this device');
  expect(host().textContent).not.toContain('Saved on this device');
  expect(guarded()).toBe(true);
  for (const label of ['Close project', 'Retry', 'Lock downloads']) expect(button(label)?.disabled).toBe(true);
  await act(async () => first());
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1][2]).toBe('g1');
  expect(write.mock.calls[1][1]).toEqual({ edits, drafts: { voice: [{
    id: 'one', revision: 4, requestId: expect.any(String), value: { text: 'final', settings },
  }] } });
  expect(host().textContent).not.toContain('Saved on this device');
  await act(async () => second());
  expect(guarded()).toBe(false);
  expect(host().textContent).toContain('Saved on this device');
  expect(host().textContent).toContain('Waiting to sync with server');
  expect(host().textContent).not.toContain('Synced to server');
  expect(host().textContent).toContain('Timeline saved locally');
  expect(host().textContent).toContain('Private draft saved locally');
  await click('Close project');
  expect(editor()).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

it('restores the work generation, original edit IDs, independent variants and a new draft', async () => {
  const project = { ...story.project, clips: [{ ...story.project.clips[0], duration: 1 }] };
  const edits = [{ editId: 'abc', projectId: 'a', clipId: 'c', kind: 'trimEnd', before: 2, after: 1, baseRevision: 2 }];
  const original = { requestId: 'd', id: 'one', revision: 4, value: { text: 'Recovered', settings } };
  restore.mockResolvedValueOnce({ work: { edits, drafts: { voice: [original] } }, generation: 'old', project });
  await visit();
  const state = (await import('./store/useProjectStore')).default.getState();
  expect(state.project).toEqual(project);
  expect(state.server?.clean).toEqual(story.project);
  expect(state.pendingEdits).toEqual(edits);
  expect(write).not.toHaveBeenCalled();
  expect(host().textContent).toContain('Waiting to sync with server');
  expect(editor().value).toBe('Recovered');
  await click('Version 2');
  expect(editor().value).toBe('Alternate');
  await input('Edited alternate');
  expect(write.mock.calls[0][2]).toBe('old');
  await click('Version 1');
  expect(editor().value).toBe('Recovered');
  await click('Music');
  expect(editor().value).toBe('');
  await input('Quiet waves');
  await click('Sound effects');
  await input('Gull');
  const final = write.mock.calls.at(-1)![1];
  expect(final.edits).toEqual(edits);
  expect(final.drafts).toEqual({
    voice: [original, { id: 'two', revision: 1, requestId: expect.any(String), value: { text: 'Edited alternate', settings } }],
    music: [{ id: null, revision: 0, requestId: expect.any(String),
      value: { text: 'Quiet waves', settings: { model: '', voice: '', seconds: null } } }],
    sfx: [{ id: null, revision: 0, requestId: expect.any(String),
      value: { text: 'Gull', settings: { model: '', voice: '', seconds: null } } }],
  });
  await click('Music');
  expect(editor().value).toBe('Quiet waves');
  await input('🦊'.repeat(10001));
  expect(editor().value).toBe('Quiet waves');
  expect(host().textContent).toContain('10000');
  expect(write).toHaveBeenCalledTimes(3);
  await click('Close project');
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps the text and same receipt for retry after a failure and never echoes raw storage errors', async () => {
  write.mockRejectedValueOnce(new Error('secret path'));
  await visit();
  await input('Only on this account');
  expect(editor().value).toBe('Only on this account');
  expect(host().textContent).not.toContain('secret path');
  expect(host().textContent).toContain('Keep this window open');
  expect(host().textContent).not.toContain('Saved on this device');
  expect(guarded()).toBe(true);
  await click('Retry save');
  expect(write.mock.calls[1]).toEqual(write.mock.calls[0]);
  expect(host().textContent).toContain('Saved on this device');
  expect(guarded()).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  await click('Close project');
});

it.each(['story.session.changed', 'story.offline.library'])(
  'hides immediately on %s while finishing only the accepted private changes', async key => {
  let finish!: () => void;
  let last!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve('late'); }))
    .mockImplementationOnce(() => new Promise(resolve => { last = () => resolve('last'); }));
  await visit();
  await input('Private change');
  await input('Later change');
  valid.mockReturnValue(false);
  await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key })); });
  expect(guarded()).toBe(true);
  expect(open.mock.calls[0][2].aborted).toBe(true);
  expect(write.mock.calls[0][3].aborted).toBe(false);
  expect(editor()).toBeNull();
  await act(async () => finish());
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1][0].accountId).toBe('user');
  expect(write.mock.calls[1][1].drafts.voice[0].value.text).toBe('Later change');
  expect(write.mock.calls[1][2]).toBe('late');
  expect(write.mock.calls[1][3].aborted).toBe(false);
  expect(guarded()).toBe(true);
  await act(async () => last());
  expect(guarded()).toBe(false);
  expect(write.mock.calls[1][3].aborted).toBe(true);
  expect(request).toHaveBeenCalledTimes(1);
  expect(host().textContent).not.toContain('Saved on this device');
  expect(host().textContent).not.toContain('Empty Harbor');
});

it('keeps the project closed on recovery failure instead of displaying an unedited copy', async () => {
  restore.mockRejectedValueOnce(new Error('secret path'));
  await visit();
  expect(host().textContent).not.toContain('secret path');
  expect(host().textContent).not.toContain('The waves');
  expect(editor()).toBeNull();
  expect(button('Open offline Empty Harbor')?.disabled).toBe(false);
});

it('rechecks scope after a delayed recovery before displaying private content', async () => {
  let finish!: () => void;
  restore.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ project: story.project, work: { edits: [], drafts: {} } });
  }));
  await visit();
  valid.mockReturnValue(false);
  await act(async () => finish());
  expect(editor()).toBeNull();
  expect(host().textContent).not.toContain('Empty Harbor');
});

it('blocks another editing window until the previous visit closes', async () => {
  const lock = vi.fn().mockImplementationOnce((_key, _options, run) => run(null))
    .mockImplementationOnce((_key, _options, run) => run({}));
  vi.stubGlobal('navigator', { ...navigator, locks: { request: lock } });
  await visit();
  expect(open).not.toHaveBeenCalled();
  expect(host().textContent).toContain('another window');
  await click('Open offline Empty Harbor');
  expect(editor().value).toBe('Original');
  await click('Close project');
  await lock.mock.results[1].value;
  expect(lock).toHaveBeenCalledWith('story-download/user/a', { mode: 'exclusive', ifAvailable: true }, expect.any(Function));
});

it('keeps playback available without Web Locks but never enables offline editing there', async () => {
  vi.stubGlobal('navigator', { ...navigator, locks: undefined });
  await visit();
  expect(button('Play')?.disabled).toBe(false);
  expect(host().querySelector('.timeline')?.getAttribute('data-readonly')).toBe('true');
  expect(host().textContent).toContain('Web Locks');
  expect(editor()).toBeNull();
  expect(host().querySelector('[aria-label="Clip settings"]')).toBeNull();
  await click('Close project');
});

it('offers a confirmed way to lock the device if storage never recovers', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  write.mockRejectedValueOnce(new Error('failed'));
  await visit();
  await input('Uncommitted ending');
  await click('Lock downloads');
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('unsaved changes'));
  expect(editor().value).toBe('Uncommitted ending');
  await click('Lock downloads');
  expect(guarded()).toBe(false);
  expect(editor()).toBeNull();
  expect(host().textContent).not.toContain('Empty Harbor');
  expect(request).toHaveBeenCalledTimes(1);
});

const week = 7 * 86400000;
const checkedAt = Date.UTC(2026, 11, 1);
const end = checkedAt + week;
const shared = { ...entry, role: 'editor', checkedAt };
const clock = (now: number) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(now);
  read.mockResolvedValue({ ...files, projects: [shared] });
};

it('lists only current stories on restart and keeps renewal advice alongside an unaffected Owner story', async () => {
  clock(end);
  read.mockResolvedValue({ ...files, projects: [entry, { ...shared, id: 'b', title: 'Borrowed' }] });
  await launch();
  expect(host().textContent).not.toContain('Borrowed');
  expect(button('Open offline Empty Harbor')).toBeDefined();
  expect(host().querySelector('time')).toBeNull();
  expect(host().querySelector('[role=alert]')?.textContent).toMatch(/paused.*open Projects to renew.*saved on this device/i);
  await click('Open offline Empty Harbor');
  expect(host().textContent).not.toMatch(/paused|Offline access until/);
  await click('Close project');
  expect(host().textContent).toContain('Offline access paused');
});

it('pauses active audio at exactly seven days and lets the accepted edits finish privately', async () => {
  clock(end - 2);
  const stop = vi.fn();
  vi.stubGlobal('AudioContext', class {
    currentTime = 0;
    sampleRate = 24000;
    resume() {}
    decodeAudioData() { return Promise.resolve({ duration: 2, sampleRate: 24000 }); }
    createBufferSource() { return { start() {}, stop, connect: (node: unknown) => node }; }
    createGain() { return { connect() {}, disconnect() {}, gain: { setValueAtTime() {} } }; }
  });
  story.load.mockResolvedValue({ size: 8, type: 'audio/wav', arrayBuffer: async () => new ArrayBuffer(8) });
  let release!: () => void;
  write.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve('first'); }));
  await launch();
  expect(host().querySelector('.offline-deadline.warn time')?.getAttribute('datetime')).toBe(new Date(end).toISOString());
  await click('Open offline Empty Harbor');
  expect(host().querySelector('.offline-deadline.warn time')?.getAttribute('datetime')).toBe(new Date(end).toISOString());
  const store = (await import('./store/useProjectStore')).default;
  act(() => store.getState().moveClip('c', 2));
  await input('Kept privately');
  await click('Play');
  act(() => { vi.advanceTimersByTime(1); });
  expect(editor().value).toBe('Kept privately');
  expect(store.getState().playing).toBe(true);
  expect(stop).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(1); });
  expect(stop).toHaveBeenCalledOnce();
  expect(open.mock.calls[0][2].aborted).toBe(true);
  expect(store.getState().playing).toBe(false);
  expect(store.getState().project.clips).toEqual([]);
  expect(editor()).toBeNull();
  expect(host().textContent).not.toMatch(/Empty Harbor|The waves|Kept privately/);
  expect(host().textContent).toContain('Offline access paused');
  expect(write.mock.calls[0][3].aborted).toBe(false);
  expect(guarded()).toBe(true);
  await act(async () => release());
  expect(guarded()).toBe(false);
  expect(write.mock.calls[1][1].drafts.voice[0].value.text).toBe('Kept privately');
  expect(write.mock.calls[1][1].edits).toEqual(write.mock.calls[0][1].edits);
  expect(write.mock.calls[1][3].aborted).toBe(true);
  expect(host().textContent).not.toContain('Kept privately');
  expect(request).toHaveBeenCalledTimes(1);
});

it('releases the unload guard after a retired write fails without revealing its contents', async () => {
  clock(end - 1);
  let fail!: () => void;
  write.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('Private path')); }));
  await visit();
  await input('Private change');
  act(() => { vi.advanceTimersByTime(1); });
  expect(guarded()).toBe(true);
  expect(editor()).toBeNull();
  await act(async () => fail());
  expect(guarded()).toBe(false);
  expect(write.mock.calls[0][3].aborted).toBe(true);
  expect(host().textContent).not.toMatch(/Private path|Private change|Saved on this device/);
});

it.each(['visibilitychange', 'pageshow', 'forward', 'backward'])('retires an open story after a clock change on %s', async event => {
  clock(checkedAt + 100);
  await visit();
  vi.setSystemTime(event === 'backward' ? checkedAt - 60000 : end);
  act(() => {
    if (event === 'pageshow') window.dispatchEvent(new Event(event));
    else if (event === 'visibilitychange') document.dispatchEvent(new Event(event));
    else vi.advanceTimersByTime(1000);
  });
  expect(open.mock.calls[0][2].aborted).toBe(true);
  expect(host().textContent).not.toMatch(/Empty Harbor|The waves/);
  expect(host().textContent).toContain('Offline access paused');
});

it('clears recording details in an earlier open error when the grant expires', async () => {
  clock(end - 1);
  const { OfflineFileError } = await import('./engine/ClipAudioError');
  open.mockRejectedValueOnce(new OfflineFileError('Recording “Private line” is damaged.'));
  await visit();
  expect(host().textContent).toContain('Private line');
  act(() => { vi.advanceTimersByTime(1); });
  expect(host().textContent).not.toContain('Private line');
  expect(host().textContent).toContain('Offline access paused');
});

it('rejects a new edit at the exact deadline even while the timer is suspended', async () => {
  clock(end - 1);
  await visit();
  vi.setSystemTime(end);
  await input('Too late');
  expect(write).not.toHaveBeenCalled();
  expect(open.mock.calls[0][2].aborted).toBe(true);
  expect(host().textContent).not.toContain('Empty Harbor');
  expect(host().textContent).toContain('Offline access paused');
});

it('explains a pending trim without asking for a position choice', async () => {
  restore.mockResolvedValue({ project: story.project, work: { edits: [], drafts: {} }, decisions: [{ kind: 'edges' }] });
  await launch();
  await click('Open offline Empty Harbor');
  expect(host().textContent).toContain('Reconnect and open Projects to finish syncing your trims.');
  expect(host().textContent).not.toContain('The waves');
  expect(write).not.toHaveBeenCalled();
});

it('identifies an unfinished setting choice when opening a download', async () => {
  restore.mockResolvedValue({ project: story.project, work: { edits: [], drafts: {} }, decisions: [{ setting: 'gain' }] });
  await launch();
  await click('Open offline Empty Harbor');
  expect(host().textContent).toContain('Reconnect and open Projects to finish syncing your clip settings.');
  expect(host().textContent).not.toContain('The waves');
  expect(write).not.toHaveBeenCalled();
});
