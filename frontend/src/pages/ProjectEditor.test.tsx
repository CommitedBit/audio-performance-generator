// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from '../api/accounts';
import { openProject } from '../api/library';
import * as audio from '../api/client';
import { onAccessPaused, resetAccountScope } from '../api/accountScope';
import App from '../App';
import store from '../store/useProjectStore';

// Synchronous protocol assertions below isolate transport and rendering.
// The real asynchronous storage boundary is exercised in onlineJournal.test.
vi.mock('../api/onlineJournal', () => ({ resumeEdits: async () => undefined }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const actor = { id: 'ada', name: 'Ada', kind: 'full', admin: false };
const project = { ...store.getInitialState().project, id: 'river', name: 'River',
  clips: [{ id: 'c', blobId: 'k', trackId: 'track-voice', start: 0, offset: 0, duration: 1, label: 'Wave',
    audioId: 'a', projectId: 'river', gain: 1, sourceDuration: 1, fadeIn: 0, fadeOut: 0 }] };
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
const request = vi.fn<typeof fetch>();
const discover = vi.fn(() => Promise.resolve(Response.json({ providers: [], defaults: {} })));
const takes = vi.fn(() => Promise.resolve(Response.json({ takes: [], next: null })));
beforeEach(async () => {
  window.history.replaceState(null, '', '/');
  store.setState(store.getInitialState(), true);
  document.body.appendChild(host);
  root = createRoot(host);
  // Draft, take and model reads must not consume a response reserved for the
  // next timeline save. All mutations still go through the shared spy.
  request.mockReset().mockResolvedValueOnce(Response.json(actor));
  discover.mockClear();
  takes.mockClear();
  vi.stubGlobal('fetch', (path: string, options?: RequestInit) => {
    if (path === '/api/v1/models' && (options?.method ?? 'GET') === 'GET') return discover();
    if (path === '/api/v1/projects/river/mix/approval' && options?.method === 'GET') {
      return Promise.resolve(new Response(null, { status: 403 }));
    }
    if (path === '/api/v1/projects/river/takes' && options?.method === 'GET') return takes();
    if (path.startsWith('/api/v1/projects/river/drafts/') && options?.method === 'GET') {
      return Promise.resolve(Response.json({ drafts: [] }));
    }
    return request(path, options);
  });
  await requestSession('GET');
  request.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function tag(revision: number) {
  return '"' + revision + '-' + 'b'.repeat(64) + '"';
}

function select(role: 'owner' | 'editor' | 'viewer') {
  store.setState({ project, server: { id: project.id, accountId: actor.id, role,
    clean: project, revision: 1, etag: tag(1) } });
}

function button(name: string) {
  return [...host.querySelectorAll('button')].find(b => b.textContent === name)!;
}

function write(index: number) {
  const [, options] = request.mock.calls[index];
  expect(options?.method).toBe('PUT');
  return JSON.parse(String(options?.body));
}

function saved(index: number, revision: number, role = 'editor') {
  return Response.json(write(index), { headers: { ETag: tag(revision), 'X-Story-Role': role } });
}

function suspend() {
  let resume!: (value: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { resume = resolve; }));
  return resume;
}

it.each(['additional', 'unavailable', 'unmatched'] as const)('explains %s recovery without claiming sync', async issue => {
  select('editor');
  store.setState({ server: { ...store.getState().server!, journalIssue: issue } });
  await act(async () => root.render(<App />));
  expect(host.textContent).not.toContain('Synced to server');
  expect(host.textContent).toContain({
    additional: 'another tab', unavailable: 'browser storage', unmatched: 'different version',
  }[issue]);
});

it('reports device cleanup separately and retries without resending a confirmed save', async () => {
  select('editor');
  store.setState({ cleaningDevice: true });
  await act(async () => root.render(<App />));
  expect(host.textContent).toContain('Saving…');
  expect(button('Close project').disabled).toBe(true);
  const retry = vi.fn();
  act(() => store.setState({ cleaningDevice: false, deviceError: { retry } }));
  expect(host.textContent).toContain('Device save failed');
  expect(host.textContent).toContain('Old edits could return');
  expect(host.textContent).not.toContain('Synced to server');
  act(() => button('Retry device save').click());
  expect(retry).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
});

it('keeps the stopped editor and explains a failed discard before closing', async () => {
  select('editor');
  const discard = vi.fn().mockRejectedValueOnce(new Error('Could not discard.')).mockResolvedValueOnce(undefined);
  const journal = { write: vi.fn(), close: vi.fn(), discard, flush: vi.fn(), recovered: undefined };
  store.getState().moveClip('c', 2);
  store.setState({ server: { ...store.getState().server!, journal, liveStopped: 'denied' } });
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  await act(async () => root.render(<App />));
  await act(async () => button('Close project').click());
  expect(host.textContent).toContain('Could not discard');
  expect(store.getState().server?.liveStopped).toBe('denied');
  await act(async () => button('Close project').click());
  expect(discard).toHaveBeenCalledTimes(2);
  expect(store.getState().server).toBeUndefined();
});

it('blocks both retries while discarding and restores them if the deletion fails', async () => {
  select('editor');
  let fail!: () => void;
  const discard = vi.fn().mockImplementationOnce(() => new Promise<void>((_, reject) => {
    fail = () => reject(new Error('blocked'));
  })).mockResolvedValueOnce(undefined);
  const journal = { write: vi.fn(), close: vi.fn(), discard, flush: vi.fn(), recovered: undefined };
  const retry = vi.fn();
  const retryDevice = vi.fn();
  store.getState().moveClip('c', 2);
  store.setState({ server: { ...store.getState().server!, journal },
    saveError: { message: 'Interrupted', retry }, deviceError: { retry: retryDevice } });
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  await act(async () => root.render(<App />));
  act(() => button('Close project').click());
  for (const name of ['Retry save', 'Retry device save', 'Close project']) {
    expect(button(name).disabled).toBe(true);
    act(() => button(name).click());
  }
  expect(retry).not.toHaveBeenCalled();
  expect(retryDevice).not.toHaveBeenCalled();
  await act(async () => fail());
  expect(host.textContent).toContain('Could not discard');
  expect(store.getState().project.clips[0].start).toBe(2);
  act(() => { button('Retry save').click(); button('Retry device save').click(); });
  expect(retry).toHaveBeenCalledOnce();
  expect(retryDevice).toHaveBeenCalledOnce();
  await act(async () => button('Close project').click());
  expect(discard).toHaveBeenCalledTimes(2);
  expect(store.getState().server).toBeUndefined();
});

it('places Projects in the account navigation and leaves Viewer playback read-only', async () => {
  select('viewer');
  await act(async () => root.render(<App />));
  expect(host.querySelector('a[href="/projects"]')).toBeTruthy();
  expect(host.querySelector('h1')?.textContent).toBe('River');
  expect(host.querySelector('textarea, .left-handle, .right-handle, [aria-label="Clip settings"]')).toBeNull();
  expect(host.textContent).toMatch(/Viewer/);
  expect(discover).not.toHaveBeenCalled();
  expect(takes).not.toHaveBeenCalled();
  expect(host.querySelector('[aria-label="Private takes"]')).toBeNull();
  expect(button('Generate private take')).toBeUndefined();
  expect(host.textContent).not.toContain('Save changes');
  expect(host.querySelector('.clip')?.textContent).toBe('Wave');
  expect(host.textContent).toContain('Play');
  expect(request).not.toHaveBeenCalled();
});

it('keeps project words and clips intact when an earlier personal generation finishes', async () => {
  vi.spyOn(audio, 'fetchModels').mockResolvedValue({
    device: 'local', defaults: { voice: 'voice', music: null, sfx: null },
    providers: [{
      id: 'voice', name: 'Voice', capability: 'voice', license: 'MIT', requires_gpu: false,
      remote: false, available: true, unavailable_reason: '', description: '', loaded: true,
      params: [], voices: [{ id: 'v', name: 'Voice', description: '', cloned: false }],
    }],
  });
  let finish!: (result: Awaited<ReturnType<typeof audio.generateAudio>>) => void;
  const generate = vi.spyOn(audio, 'generateAudio').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(<App />));
  function type(text: string) {
    const input = host.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  act(() => type('Personal rehearsal'));
  act(() => button('Generate Voice').click());
  await act(async () => select('editor'));
  act(() => type('New words for River'));
  await act(async () => finish({
    job: { id: 'job', kind: 'speech', status: 'done', progress: 1, message: '', audio_id: 'take',
      audio_url: '/v1/audio/take', error: null, queue_position: null, meta: { duration: 1 } },
    blob: new Blob(['take']),
  }));
  expect(generate).toHaveBeenCalledOnce();
  expect(host.querySelector('textarea')?.value).toBe('New words for River');
  expect(store.getState().project).toBe(project);
  expect(request).not.toHaveBeenCalled();
});

it('warns on close and leaving the page for a private change alone', async () => {
  select('owner');
  await act(async () => root.render(<App />));
  expect(discover).toHaveBeenCalledOnce();
  expect(takes).toHaveBeenCalledOnce();
  expect(host.querySelector('[aria-label="Private takes"]')).toBeTruthy();
  expect(button('Generate private take').disabled).toBe(true);
  const input = host.querySelector('textarea');
  expect(input).not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Private');
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.textContent).toContain('Synced to server');
  const leaving = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leaving);
  expect(leaving.defaultPrevented).toBe(true);
  const confirm = vi.fn<(message: string) => boolean>(() => false);
  vi.stubGlobal('confirm', confirm);
  act(() => button('Close project').click());
  expect(confirm.mock.calls[0][0]).toMatch(/draft/i);
  expect(host.querySelector('textarea')?.value).toBe('Private');
  expect(request).not.toHaveBeenCalled();
});

it('preserves a dirty editor on save failure and cancelled close', async () => {
  select('editor');
  await act(async () => root.render(<App />));
  expect(button('Save changes')).toBeUndefined();
  request.mockResolvedValueOnce(new Response(null, { status: 412 }));
  await act(async () => store.getState().moveClip('c', 2));
  expect(host.textContent).toContain('Unsaved edits');
  expect(host.querySelector('[role=alert]')?.textContent).toMatch(/changed/);
  expect(button('Retry save').disabled).toBe(false);
  vi.stubGlobal('confirm', vi.fn(() => false));
  await act(async () => button('Close project').click());
  expect(store.getState().project.clips[0].start).toBe(2);
  expect(store.getState().server?.revision).toBe(1);
});

it('protects an unsaved draft at sign-out even when the story has no clips', async () => {
  select('owner');
  const empty = { ...project, clips: [] };
  store.setState(s => ({ project: empty, server: { ...s.server!, clean: empty } }));
  await act(async () => root.render(<App />));
  const input = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Not yet saved');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  request.mockResolvedValueOnce(Response.json(actor));
  await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/account"]')!.click());
  await act(async () => button('Sign out').click());
  expect(confirm).toHaveBeenCalledOnce();
  expect(request.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false);
  await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/"]')!.click());
  expect(host.querySelector('textarea')?.value).toBe('Not yet saved');
});

it('saves only completed pointer changes and ignores cancellations, no-ops and private UI changes', async () => {
  select('owner');
  await act(async () => root.render(<App />));
  const pointer = (type: string, clientX: number, target: EventTarget = document, pointerId = 1) =>
    act(() => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId, isPrimary: true, clientX })); });
  act(() => {
    store.getState().moveClip('c', 0);
    store.getState().updateClip('c', { gain: 1 });
    store.getState().updateClip('missing', { start: 1 });
    store.getState().setPlaying(true);
  });
  const clip = host.querySelector('.clip')!;
  pointer('pointerdown', 100, clip);
  pointer('pointermove', 120);
  pointer('pointercancel', 120);
  pointer('pointerup', 120);
  pointer('pointerdown', 100, clip);
  pointer('pointermove', 50);
  pointer('pointerup', 50);
  expect(store.getState().project).toBe(project);
  expect(request).not.toHaveBeenCalled();
  for (const [i, selector, x, start, offset, duration] of [
    [0, '.clip', 150, 0.5, 0, 1],
    [1, '.left-handle', 125, 0.75, 0.25, 0.75],
    [2, '.right-handle', 75, 0.75, 0.25, 0.5],
  ] as const) {
    const resume = suspend();
    pointer('pointerdown', 100, host.querySelector(selector)!);
    pointer('pointermove', 120);
    pointer('pointerup', 120, document, 2);
    expect(request).toHaveBeenCalledTimes(i);
    pointer('pointerup', x);
    expect(write(i).project.clips[0]).toMatchObject({ start, offset, duration });
    expect(host.textContent).toContain('Saving…');
    await act(async () => resume(saved(i, i + 2, 'owner')));
    expect(host.textContent).toContain('Synced to server');
  }
});

it('serializes writes across navigation and drains just the latest edit using the acknowledged tag', async () => {
  select('owner');
  await act(async () => root.render(<App />));
  const first = suspend();
  act(() => store.getState().moveClip('c', 2));
  expect(button('Close project').disabled).toBe(true);
  act(() => {
    store.getState().updateClip('c', { gain: 0.25 });
    store.getState().updateClip('c', { fadeIn: 0.1, fadeOut: 0.2 });
  });
  expect(request).toHaveBeenCalledTimes(1);
  expect(write(0).project.clips[0]).toMatchObject({ start: 2, gain: 1 });
  request.mockResolvedValueOnce(Response.json({ projects: [
    { id: 'river', title: 'River', role: 'owner', revision: 1, updatedAt: 1 },
  ] }));
  await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/projects"]')!.click());
  expect(host.textContent).toContain('Saving…');
  const second = suspend();
  await act(async () => first(saved(0, 2, 'owner')));
  expect(request).toHaveBeenCalledTimes(3);
  expect(new Headers(request.mock.calls[2][1]?.headers).get('If-Match')).toBe(tag(2));
  expect(write(2).project.clips[0]).toMatchObject({ start: 2, gain: 0.25, fadeIn: 0.1, fadeOut: 0.2 });
  expect(host.textContent).toContain('Saving…');
  expect(store.getState().server?.clean.clips[0].gain).toBe(1);
  await act(async () => second(saved(2, 3, 'owner')));
  expect(host.textContent).toContain('Synced to server');
  expect(store.getState().server?.clean).toBe(store.getState().project);
});

it('keeps a failed write pending until explicit retry, then reconciles a lost reply before draining', async () => {
  select('editor');
  await act(async () => root.render(<App />));
  request.mockResolvedValueOnce(new Response(null, { status: 504 }));
  await act(async () => store.getState().moveClip('c', 2));
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Retry save');
  act(() => store.getState().moveClip('c', 4));
  expect(request).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('Unsaved edits');
  request.mockResolvedValueOnce(saved(0, 2));
  const second = suspend();
  await act(async () => button('Retry save').click());
  expect(request.mock.calls[1][1]?.method).toBe('GET');
  expect(write(2).project.clips[0].start).toBe(4);
  expect(store.getState().server?.clean.clips[0].start).toBe(2);
  expect(host.textContent).toContain('Saving…');
  await act(async () => second(saved(2, 3)));
  expect(store.getState().server?.revision).toBe(3);
  expect(button('Retry save')).toBeUndefined();
});

it('remembers the actual retry submission across another lost reply', async () => {
  select('editor');
  await act(async () => root.render(<App />));
  request.mockRejectedValueOnce(new Error('offline'));
  await act(async () => store.getState().moveClip('c', 1));
  act(() => store.getState().moveClip('c', 2));
  const remote = write(0);
  remote.project.clips[0].start = 0;
  request.mockResolvedValueOnce(Response.json(remote, { headers: { ETag: tag(1), 'X-Story-Role': 'editor' } }))
    .mockRejectedValueOnce(new Error('timeout'));
  await act(async () => button('Retry save').click());
  expect(write(2).project.clips[0].start).toBe(2);
  request.mockResolvedValueOnce(saved(2, 2));
  await act(async () => button('Retry save').click());
  expect(request).toHaveBeenCalledTimes(4);
  expect(host.textContent).toContain('Synced to server');
});

it.each([200, 500])('retires a previous write on a fresh open even for the same id (%s)', async status => {
  select('editor');
  await act(async () => root.render(<App />));
  const first = suspend();
  act(() => store.getState().moveClip('c', 1));
  const fresh = { ...project, name: 'Another visit' };
  act(() => store.setState({ project: fresh, server: { ...store.getState().server!, clean: fresh } }));
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  const second = suspend();
  act(() => store.getState().moveClip('c', 3));
  await act(async () => first(status === 200 ? saved(0, 2) : new Response(null, { status })));
  expect(host.textContent).toContain('Another visit');
  expect(host.textContent).toContain('Saving…');
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(store.getState().project.clips[0].start).toBe(3);
  await act(async () => second(saved(1, 2)));
  expect(host.textContent).toContain('Synced to server');
});

it('saves project additions without local keys and retires the writer on account change', async () => {
  select('editor');
  await act(async () => root.render(<App />));
  const first = suspend();
  act(() => store.getState().addClip('track-music', 'cache', 2, { audioId: 'music' }));
  expect(store.getState().project.clips[1].projectId).toBe('river');
  expect(write(0).project.clips[1]).toMatchObject({ label: '', audioId: 'music', duration: 2 });
  expect(write(0).project.clips[1]).not.toHaveProperty('blobId');
  act(() => resetAccountScope());
  expect(store.getState().saving).toBeFalsy();
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => first(saved(0, 2)));
  act(() => store.getState().moveClip('c', 5));
  expect(request).toHaveBeenCalledTimes(1);
  expect(store.getState().server?.revision).toBe(1);
});

it('drains a dirty rename against the new tag when a rename overtook the first write', async () => {
  select('owner');
  await act(async () => root.render(<App />));
  const first = suspend();
  act(() => store.getState().moveClip('c', 1));
  const second = suspend();
  const clean = { ...project, name: 'Harbor' };
  act(() => store.setState(s => ({ server: { ...s.server!, clean, etag: tag(2), revision: 2 },
    project: { ...s.project, name: clean.name } })));
  expect(new Headers(request.mock.calls[1][1]?.headers).get('If-Match')).toBe(tag(2));
  expect(write(1).project.name).toBe('Harbor');
  await act(async () => first(new Response(null, { status: 412 })));
  await act(async () => second(saved(1, 3, 'owner')));
  expect(host.textContent).toContain('Synced to server');
  expect(store.getState().server?.clean.clips[0].start).toBe(1);
});

it('ignores a stale retry after a deliberate discard and skips other accounts and Viewers', async () => {
  select('editor');
  await act(async () => root.render(<App />));
  request.mockRejectedValueOnce(new Error('offline'));
  await act(async () => store.getState().moveClip('c', 1));
  const failed = store.getState().saveError!;
  act(() => select('viewer'));
  expect(host.textContent).toContain('Synced to server');
  expect(button('Retry save')).toBeUndefined();
  act(() => store.setState({ project: { ...project } }));
  expect(store.getState().saving).toBeFalsy();
  await act(async () => {
    store.setState(s => ({ server: { ...s.server!, accountId: 'other', role: 'owner' } }));
    expect(store.getState().saving).toBeFalsy();
    select('editor');
  });
  act(() => failed.retry());
  expect(request).toHaveBeenCalledTimes(1);
});

it('commits the focused setting before dragging the same clip without losing either edit', async () => {
  select('editor');
  await act(async () => root.render(<App />));
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Gain"]')!;
  const clip = host.querySelector('.clip')!;
  act(() => {
    input.focus();
    input.value = '0.625';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(request).not.toHaveBeenCalled();
  const first = suspend();
  const second = suspend();
  act(() => {
    const event = { bubbles: true, pointerId: 1, isPrimary: true, cancelable: true };
    clip.dispatchEvent(new PointerEvent('pointerdown', { ...event, clientX: 100 }));
    document.dispatchEvent(new PointerEvent('pointermove', { ...event, clientX: 150 }));
    document.dispatchEvent(new PointerEvent('pointerup', { ...event, clientX: 160 }));
  });
  expect(write(0).project.clips[0]).toMatchObject({ gain: 0.625, start: 0 });
  await act(async () => first(saved(0, 2)));
  expect(write(1).project.clips[0]).toMatchObject({ gain: 0.625, start: 0.6 });
  await act(async () => second(saved(1, 3)));
  expect(host.textContent).toContain('Synced to server');
});

const late = { audioId: 'new-line', duration: 3, kind: 'speech', finishedAt: 1800000000 };
async function waitingTake() {
  takes.mockResolvedValueOnce(Response.json({ takes: [late], next: null }));
  select('editor');
  await act(async () => root.render(<App />));
  expect(button('Add to timeline')).toBeDefined();
  expect(request).not.toHaveBeenCalled();
}

function placedLine() {
  const first = { ...project.clips[0], blobId: undefined, projectId: undefined };
  return Response.json({ schemaVersion: 1, project: { ...project, clips: [
    first, { ...first, audioId: late.audioId, id: 'line', start: 1, duration: 3, sourceDuration: 3,
      label: 'The original line' },
  ] } }, { headers: { ETag: tag(2), 'X-Story-Role': 'editor' } });
}

it('locks only timeline edits during placement and never autosaves the server append again', async () => {
  await waitingTake();
  const resume = suspend();
  const add = button('Add to timeline');
  act(() => { add.click(); add.click(); });
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][0]).toBe('/api/v1/projects/river/takes/new-line/place');
  expect(button('Adding…').disabled).toBe(true);
  expect(button('Preview').disabled).toBe(true);
  expect(button('Play').disabled).toBe(true);
  expect(host.querySelector('.timeline')?.getAttribute('data-readonly')).toBe('true');
  expect(host.textContent).toContain('Adding to timeline…');
  expect(button('Close project').disabled).toBe(false);
  expect(host.querySelector('.left-handle, [aria-label="Clip settings"]')).toBeNull();
  expect(host.querySelector('textarea')?.disabled).toBe(false);
  expect(host.querySelectorAll('.clip')).toHaveLength(1);
  await act(async () => resume(placedLine()));
  expect(host.querySelectorAll('.clip')).toHaveLength(2);
  expect(host.textContent).toContain('Added to timeline.');
  expect(host.textContent).not.toContain('No private takes yet');
  expect(host.querySelector<HTMLElement>('.clip')!.style.top).toBe('24px');
  expect(host.querySelector('.story-track .track-label')?.getAttribute('title')).toBe('Voice');
  expect(button('Play').disabled).toBe(false);
  expect(host.textContent).toContain('The original line');
  expect(button('Add to timeline')).toBeUndefined();
  expect(host.querySelector('[aria-label="Clip settings"]')).toBeTruthy();
  expect(store.getState().server?.revision).toBe(2);
  expect(request).toHaveBeenCalledOnce();
});

it('keeps an explicit retry after a lost reply, even when the take disappears on refresh', async () => {
  await waitingTake();
  request.mockRejectedValueOnce(new Error('private path'));
  await act(async () => button('Add to timeline').click());
  expect(host.textContent).toContain('Placement unconfirmed');
  expect(button('Add to timeline').disabled).toBe(true);
  expect(host.querySelector('.timeline')?.getAttribute('data-readonly')).toBe('true');
  expect(host.textContent).not.toContain('private path');
  await act(async () => button('Refresh takes').click());
  expect(host.textContent).not.toContain('No private takes yet');
  expect(request).toHaveBeenCalledOnce();
  expect(host.querySelectorAll('.clip')).toHaveLength(1);
  request.mockResolvedValueOnce(placedLine());
  await act(async () => button('Retry placement').click());
  expect(host.querySelectorAll('.clip')).toHaveLength(2);
  expect(request).toHaveBeenCalledTimes(2);
  expect(button('Retry placement')).toBeUndefined();
});

it.each([[403, 'Check your access'], [412, 'Reopen'], [400, 'Could not add']] as const)(
  'keeps a failed placement out of the timeline after HTTP %i', async (code, message) => {
    await waitingTake();
    request.mockResolvedValueOnce(new Response('private path', { status: code }));
    await act(async () => button('Add to timeline').click());
    expect(host.textContent).toContain(message);
    expect(host.textContent).not.toContain('private path');
    expect(host.querySelectorAll('.clip')).toHaveLength(1);
    if (code === 403) expect(button('Preview')).toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
  });

it('never places a delayed reply in a reopened story', async () => {
  await waitingTake();
  const resume = suspend();
  act(() => button('Add to timeline').click());
  await act(async () => select('editor'));
  await act(async () => resume(placedLine()));
  expect(host.querySelectorAll('.clip')).toHaveLength(1);
  expect(host.textContent).not.toContain('Added to timeline.');
  expect(request).toHaveBeenCalledOnce();
});

it('keeps the pointerdown revision and no move when a save completes mid-trim', async () => {
  select('editor');
  await act(async () => root.render(<App />));
  const first = suspend();
  act(() => store.getState().moveClip('c', 14));
  const pointer = (type: string, x: number, target: EventTarget = document) =>
    act(() => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, clientX: x })); });
  const handle = host.querySelector('.right-handle')!;
  pointer('pointerdown', 100, handle);
  pointer('pointermove', 75);
  expect(store.getState().pendingEdits).toMatchObject([{ kind: 'move', before: 0, after: 14, baseRevision: 1 }]);
  await act(async () => first(saved(0, 2)));
  expect(store.getState().pendingEdits).toEqual([]);
  const second = suspend();
  pointer('pointerup', 50);
  expect(store.getState().pendingEdits).toMatchObject([{ kind: 'trimEnd', before: 1, after: 0.5, baseRevision: 1 }]);
  expect(write(1).project.clips[0]).toMatchObject({ start: 14, offset: 0, duration: 0.5 });
  expect(JSON.stringify(write(1))).not.toMatch(/editId|pendingEdits|baseRevision/);
  await act(async () => second(saved(1, 3)));
  expect(store.getState().pendingEdits).toEqual([]);
});

it('retains only later identities after confirming a lost reply and drains them unchanged', async () => {
  select('editor');
  await act(async () => root.render(<App />));
  const first = suspend();
  act(() => store.getState().moveClip('c', 1));
  const [move] = store.getState().pendingEdits;
  act(() => store.getState().updateClip('c', { gain: 0.75 }));
  const gain = store.getState().pendingEdits[1];
  await act(async () => first(new Response(null, { status: 504 })));
  expect(store.getState().pendingEdits).toEqual([move, gain]);
  const probe = suspend();
  act(() => button('Retry save').click());
  act(() => store.getState().moveClip('c', 5));
  const later = store.getState().pendingEdits[2];
  const second = suspend();
  await act(async () => probe(saved(0, 2)));
  expect(store.getState().pendingEdits).toEqual([gain, later]);
  expect(store.getState().pendingEdits[0]).toBe(gain);
  expect(new Set([move.editId, gain.editId, later.editId]).size).toBe(3);
  expect(write(2).project.clips[0]).toMatchObject({ start: 5, gain: 0.75 });
  await act(async () => second(saved(2, 3)));
  expect(store.getState().pendingEdits).toEqual([]);
});

function liveStory(revision: number, start = 0, role = 'editor', id = project.id) {
  const { trackId, audioId, label, duration, offset, sourceDuration, gain, fadeIn, fadeOut } = project.clips[0];
  return Response.json({ schemaVersion: 1, project: {
    id, name: project.name, tracks: project.tracks.map(t => ({ ...t, name: t.name + revision })),
    clips: [{ id: 'c', trackId, audioId, label, start, duration, offset, sourceDuration, gain, fadeIn, fadeOut }],
  } }, { headers: { ETag: tag(revision), 'X-Story-Role': role, 'X-Story-Live': '1', 'X-Story-Edits': '1' } });
}

async function follow(role: 'editor' | 'viewer' = 'editor') {
  request.mockResolvedValueOnce(liveStory(1, 0, role));
  const resume = suspend();
  const item = { id: project.id, title: project.name, role, revision: 1, updatedAt: 17 };
  await act(async () => {
    expect(await openProject(item, new AbortController().signal)).toBe(true);
    root.render(<App />);
  });
  return resume;
}

function checkCursor(index: number, revision: number) {
  const [path, options] = request.mock.calls[index];
  expect(path).toBe('/api/v1/projects/river/live');
  expect(options).toMatchObject({ credentials: 'same-origin', cache: 'no-store', method: 'GET', redirect: 'error' });
  expect(options?.body).toBeUndefined();
  const headers = new Headers(options?.headers);
  expect(headers.get('X-Story-Account')).toBe(actor.id);
  expect(headers.get('X-Story-Project')).toBe(project.id);
  expect(headers.get('X-Story-Since')).toBe(tag(revision));
  expect(headers.has('X-API-Key')).toBe(false);
  return options!.signal!;
}

it('applies committed live changes without echoing them or resetting a private draft', async () => {
  const first = await follow();
  checkCursor(1, 1);
  const draft = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(draft, 'Only Ada sees this');
    draft.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const later = suspend();
  await act(async () => first(liveStory(3, 14)));
  checkCursor(2, 3);
  expect(store.getState().project.clips[0].start).toBe(14);
  expect(store.getState().server?.clean).toBe(store.getState().project);
  expect(host.querySelector('.track-label')?.textContent).toBe('Voice3');
  expect(host.querySelector('textarea')?.value).toBe('Only Ada sees this');
  expect(takes).toHaveBeenCalledTimes(1);
  suspend();
  await act(async () => later(liveStory(4, 18)));
  const active = checkCursor(3, 4);
  expect(request).toHaveBeenCalledTimes(4);
  expect(store.getState().pendingEdits).toEqual([]);
  vi.stubGlobal('confirm', () => true);
  await act(async () => button('Close project').click());
  expect(active.aborted).toBe(true);
});

it('keeps a Viewer read-only, resumes an idle wait and backs off after a lost live response', async () => {
  vi.useFakeTimers();
  try {
    const first = await follow('viewer');
    checkCursor(1, 1);
    request.mockRejectedValueOnce(new Error('lost connection'));
    await act(async () => first(new Response(null, { status: 204, headers: { 'X-Story-Role': 'viewer' } })));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    checkCursor(2, 1);
    expect(host.textContent).toContain('Reconnecting');
    const retry = suspend();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    checkCursor(3, 1);
    suspend();
    await act(async () => retry(liveStory(2, 6, 'viewer')));
    checkCursor(4, 2);
    expect(host.textContent).not.toContain('Reconnecting');
    expect(host.querySelector('textarea, .right-handle')).toBeNull();
    expect(store.getState().project.clips[0].start).toBe(6);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['stale', 'duplicate', 'wrong story', 'extra data'])('rejects %s on the live timeline', async fault => {
  const receive = await follow();
  checkCursor(1, 1);
  const original = store.getState().project;
  let reply = liveStory(fault === 'stale' ? 0 : fault === 'duplicate' ? 1 : 2, 4,
    'editor', fault === 'wrong story' ? 'other' : project.id);
  if (fault === 'extra data') reply = Response.json({ ...await reply.json(), draft: 'private-secret' }, { headers: reply.headers });
  await act(async () => receive(reply));
  expect(store.getState().project).toBe(original);
  expect(store.getState().server?.etag).toBe(tag(1));
  expect(host.textContent).not.toContain('private-secret');
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(['denied', 'role'])('stops the live editor on %s and hides private data', async fault => {
  const receive = await follow();
  checkCursor(1, 1);
  await act(async () => receive(fault === 'denied' ? new Response(null, { status: 403 })
    : new Response(null, { status: 204, headers: { 'X-Story-Role': 'viewer' } })));
  expect(host.textContent).toContain('Project access changed');
  expect(host.querySelector('textarea, .clip')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it('discards a delayed update during a drag and resumes after pointer cancellation', async () => {
  const receive = await follow();
  const signal = checkCursor(1, 1);
  const dispatch = (type: string, target: EventTarget) => act(() => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, clientX: 100 }));
  });
  dispatch('pointerdown', host.querySelector('.clip')!);
  expect(signal.aborted).toBe(true);
  await act(async () => receive(liveStory(2, 5)));
  expect(store.getState().server?.revision).toBe(1);
  suspend();
  dispatch('pointercancel', document);
  checkCursor(2, 1);
});

it('keeps partial numbers during an incoming edit and resumes with the original tag on Escape', async () => {
  const receive = await follow();
  const signal = checkCursor(1, 1);
  const field = host.querySelector<HTMLInputElement>('[aria-label="Gain"]')!;
  act(() => {
    field.focus();
    field.value = '1.2';
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(signal.aborted).toBe(true);
  await act(async () => receive(liveStory(2, 5)));
  expect(field.value).toBe('1.2');
  suspend();
  act(() => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  checkCursor(2, 1);
});

it('does not apply a live response that finishes parsing after a local save starts', async () => {
  const receive = await follow();
  const read = checkCursor(1, 1);
  const remote = liveStory(2, 5);
  const json = await remote.clone().json();
  let finish!: (body: unknown) => void;
  vi.spyOn(remote, 'json').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => receive(remote));
  suspend();
  act(() => store.getState().moveClip('c', 14));
  expect(read.aborted).toBe(true);
  await act(async () => finish(json));
  expect(store.getState().project.clips[0].start).toBe(14);
  expect(store.getState().pendingEdits).toHaveLength(1);
  expect(store.getState().server?.revision).toBe(1);
  expect(request.mock.calls[2][1]?.method).toBe('POST');
});

it('stops on a restored catalog instead of reconnecting forever with the rejected tag', async () => {
  const receive = await follow();
  checkCursor(1, 1);
  await act(async () => receive(new Response(null, { status: 412 })));
  expect(host.textContent).toContain('Project history changed');
  expect(host.textContent).not.toContain('Reconnecting');
  expect(host.querySelector('.clip')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it('resumes at a new title digest before the first document revision', async () => {
  const empty = (name: string, etag: string) => Response.json({
    schemaVersion: 1, project: { name, id: project.id, tracks: project.tracks, clips: [] },
  }, { headers: { ETag: etag, 'X-Story-Role': 'viewer', 'X-Story-Live': '1', 'X-Story-Edits': '1' } });
  request.mockResolvedValueOnce(empty('River', tag(0)));
  const receive = suspend();
  await openProject({ id: project.id, title: 'River', role: 'viewer', revision: 0, updatedAt: 17 },
    new AbortController().signal);
  await act(async () => root.render(<App />));
  checkCursor(1, 0);
  suspend();
  const changed = tag(0).replaceAll('b', 'a');
  await act(async () => receive(empty('Riverbank', changed)));
  expect(host.querySelector('h1')?.textContent).toBe('Riverbank');
  expect(new Headers(request.mock.calls[2][1]?.headers).get('X-Story-Since')).toBe(changed);
});

it('ignores a response parsed after leaving the same story and opening it again', async () => {
  const receive = await follow('viewer');
  const read = checkCursor(1, 1);
  const remote = liveStory(2, 5, 'viewer');
  const json = await remote.clone().json();
  let finish!: (body: unknown) => void;
  vi.spyOn(remote, 'json').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => receive(remote));
  await act(async () => button('Close project').click());
  expect(read.aborted).toBe(true);
  await follow('viewer');
  const fresh = store.getState().server;
  await act(async () => finish(json));
  expect(store.getState().server).toBe(fresh);
  expect(store.getState().project.clips[0].start).toBe(0);
});

it('holds the confirmed cursor and blocks new requests during uncertain placement', async () => {
  const receive = await follow();
  const signal = checkCursor(1, 1);
  const take = { audioId: 'new', kind: 'speech' as const, duration: 0.25, finishedAt: 12 };
  act(() => store.setState(state => ({ server: { ...state.server!, placement: { phase: 'retry', take } } })));
  expect(signal.aborted).toBe(true);
  await act(async () => receive(liveStory(2, 5)));
  expect(store.getState().server?.revision).toBe(1);
  expect(request).toHaveBeenCalledTimes(2);
});

const activity = vi.fn<typeof fetch>();
const preview = { name: 'River Moss', clipId: 'c', start: 4, duration: 0.5 };

async function together(role: 'editor' | 'owner' | 'viewer' = 'editor') {
  const initial = liveStory(1, 0, role);
  initial.headers.set('X-Story-Activity', '1');
  request.mockResolvedValueOnce(initial);
  const receive = suspend();
  request.mockImplementation(() => new Promise(() => {}));
  activity.mockReset().mockImplementation(async () => Response.json({ peers: [preview, { name: 'Kim' }] }));
  const direct = fetch;
  vi.stubGlobal('fetch', (path: string, options?: RequestInit) =>
    path.endsWith('/activity') ? activity(path, options) : direct(path, options));
  await openProject({ id: project.id, title: 'River', role, revision: 1, updatedAt: 17 }, new AbortController().signal);
  vi.useFakeTimers();
  await act(async () => root.render(<App />));
  return receive;
}

function update(index: number) {
  const [path, options] = activity.mock.calls.at(index)!;
  expect(path).toBe('/api/v1/projects/river/activity');
  expect(options).toMatchObject({ method: 'POST', credentials: 'same-origin', cache: 'no-store' });
  const headers = new Headers(options!.headers);
  expect(headers.get('X-Story-Project')).toBe('river');
  expect(headers.get('X-Story-Account')).toBe('ada');
  expect(headers.has('X-API-Key')).toBe(false);
  return { tag: headers.get('If-Match'), ...JSON.parse(String(options!.body)) };
}

async function tick(ms = 160) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function point(type: string, x: number, target: EventTarget = document) {
  act(() => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true, clientX: x })); });
}

it.each(['editor', 'owner'] as const)('shows temporary peer positions to an %s without moving the saved clip', async role => {
  await together(role);
  const names = host.querySelector('.editing-now');
  expect(names?.textContent).toContain('River Moss');
  expect(names?.textContent).toContain('Kim');
  const ghost = host.querySelector<HTMLElement>('.story-track .peer-preview');
  expect(ghost?.style.left).toBe('400px');
  expect(ghost?.style.width).toBe('50px');
  expect(ghost?.textContent).toContain('River Moss');
  expect(host.querySelector<HTMLElement>('.clip')?.style.left).toBe('0px');
  expect(store.getState().project).toBe(store.getState().server?.clean);
  expect(store.getState().pendingEdits).toHaveLength(0);
  const visit = update(0).visit;
  expect(visit).toMatch(/^[a-f0-9-]{36}$/);
  expect(update(0)).toEqual({ tag: tag(1), state: 'here', visit, seq: '1' });
  activity.mockImplementation(async () => Response.json({ peers: [] }));
  await tick(800);
  expect(host.querySelector('.editing-now, .peer-preview')).toBeNull();
  expect(request.mock.calls.every(([, o]) => o?.method === 'GET')).toBe(true);
});

it('excludes Viewers from the editing roster', async () => {
  await together('viewer');
  await tick(1200);
  expect(activity).not.toHaveBeenCalled();
});

it.each(['pointercancel', 'escape', 'blur'])('coalesces pointer movement and withdraws the last preview on %s', async end => {
  await together();
  const original = store.getState().project;
  const clip = host.querySelector<HTMLElement>('.clip')!;
  point('pointerdown', 100, clip);
  for (let i = 1; i <= 100; i++) point('pointermove', 100 + i);
  await tick();
  expect(activity).toHaveBeenCalledTimes(2);
  const visit = update(0).visit;
  expect(update(1)).toEqual({ tag: tag(1), state: 'preview', clipId: 'c', start: '1',
    duration: '1', seq: '2', visit });
  expect(clip.style.left).toBe('100px');
  point('pointermove', 225);
  await tick();
  expect(update(2)).toMatchObject({ start: '1.25', seq: '3', visit });
  if (end === 'escape') act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  else if (end === 'blur') act(() => { window.dispatchEvent(new Event('blur')); });
  else point('pointercancel', 225);
  point('pointerup', 225);
  await tick();
  expect(update(3)).toEqual({ tag: tag(1), state: 'here', seq: '4', visit });
  expect(clip.style.left).toBe('0px');
  expect(store.getState().project).toBe(original);
  expect(request.mock.calls.every(([, o]) => o?.method === 'GET')).toBe(true);
});

it('shares only trim geometry and leaves before an unmounted gesture can commit', async () => {
  await together();
  point('pointerdown', 100, host.querySelector('.right-handle')!);
  point('pointermove', 75);
  await tick();
  const visit = update(0).visit;
  expect(update(1)).toEqual({ state: 'preview', tag: tag(1), visit, seq: '2',
    clipId: 'c', start: '0', duration: '0.75' });
  act(() => button('Close project').click());
  expect(update(-1)).toEqual({ state: 'leave', tag: tag(1), visit, seq: '3' });
  point('pointerup', 75);
  await tick(1800);
  expect(activity).toHaveBeenCalledTimes(3);
  expect(request.mock.calls.every(([, o]) => o?.method === 'GET')).toBe(true);
});

it('drops peer activity at pagehide and returns with a distinct visit', async () => {
  await together();
  act(() => { window.dispatchEvent(new Event('pagehide')); });
  await tick(1600);
  expect(host.querySelector('.peer-preview')).toBeNull();
  expect(activity).toHaveBeenCalledTimes(2);
  expect(update(1)).toMatchObject({ visit: update(0).visit, state: 'leave', seq: '2' });
  await act(async () => { window.dispatchEvent(new Event('pageshow')); });
  await tick(160);
  expect(update(2).visit).not.toBe(update(0).visit);
  expect(update(2).state).toBe('here');
});

it('cannot install a late activity reply from an older story revision', async () => {
  const receive = await together();
  let delayed!: (r: Response) => void;
  activity.mockReturnValueOnce(new Promise(resolve => { delayed = resolve; }))
    .mockImplementation(async () => Response.json({ peers: [] }));
  await tick(800);
  const pending = activity.mock.calls.at(-1)![1]?.signal;
  const next = liveStory(2, 3);
  next.headers.set('X-Story-Activity', '1');
  await act(async () => receive(next));
  expect(pending?.aborted).toBe(true);
  expect(update(-1)).toMatchObject({ tag: tag(2), state: 'here' });
  await act(async () => delayed(Response.json({ peers: [preview] })));
  expect(host.querySelector('.editing-now, .peer-preview')).toBeNull();
  expect(store.getState().project.clips[0].start).toBe(3);
});

it('clears activity on connection loss and can recover without touching autosave', async () => {
  await together();
  activity.mockRejectedValueOnce(new Error('offline'));
  await tick();
  expect(host.querySelector('.peer-preview')).toBeNull();
  expect(store.getState().saveError).toBeUndefined();
  await tick(640);
  expect(host.querySelector('.peer-preview')).toBeTruthy();
});

it.each([{ ...preview, clipId: 'unknown' }, { ...preview, start: -1 }, { ...preview, duration: 0 },
  { ...preview, text: 'private' }, { name: '   ' }, { name: 'Kai', start: 1 }])(
  'clears a malformed peer response %o', async peer => {
    await together();
    activity.mockImplementation(async () => Response.json({ peers: [peer] }));
    await tick(800);
    expect(host.querySelector('.editing-now, .peer-preview')).toBeNull();
  });

it('samples moving peers more often than idle visitors', async () => {
  await together();
  activity.mockImplementation(async () => Response.json({ peers: [{ ...preview, start: 6 }] }));
  await tick();
  expect(host.querySelector<HTMLElement>('.peer-preview')?.style.left).toBe('600px');
  activity.mockImplementation(async () => Response.json({ peers: [{ name: 'Kim' }] }));
  await tick();
  expect(host.querySelector('.peer-preview')).toBeNull();
  const count = activity.mock.calls.length;
  await tick(480);
  expect(activity).toHaveBeenCalledTimes(count);
  await tick();
  expect(activity).toHaveBeenCalledTimes(count + 1);
});

it('hides peers if the next exchange stops responding', async () => {
  await together();
  activity.mockImplementation(() => new Promise(() => {}));
  await tick(3001);
  expect(host.querySelector('.editing-now, .peer-preview')).toBeNull();
  expect(activity.mock.calls[1][1]?.signal?.aborted).toBe(true);
});

it('aborts a delayed preview on cancel and ignores the late reply', async () => {
  await together();
  let reply!: (r: Response) => void;
  activity.mockReturnValueOnce(new Promise(resolve => { reply = resolve; }))
    .mockImplementation(async () => Response.json({ peers: [] }));
  point('pointerdown', 100, host.querySelector('.clip')!);
  point('pointermove', 200);
  await tick();
  expect(update(1).state).toBe('preview');
  point('pointercancel', 200);
  await tick();
  expect(activity.mock.calls[1][1]?.signal?.aborted).toBe(true);
  expect(update(2).state).toBe('here');
  await act(async () => reply(Response.json({ peers: [preview] })));
  expect(host.querySelector('.editing-now, .peer-preview')).toBeNull();
});

it('does not republish an old drag on a fresh visit with the same clip ID', async () => {
  await together();
  point('pointerdown', 100, host.querySelector('.clip')!);
  point('pointermove', 200);
  await tick();
  expect(update(1).state).toBe('preview');
  const current = store.getState();
  const clean = structuredClone(current.project);
  await act(async () => store.setState({
    project: clean, server: { ...current.server!, clean, liveVisit: Symbol() },
  }));
  expect(update(-1).visit).not.toBe(update(1).visit);
  expect(update(-1).state).toBe('here');
  point('pointerup', 200);
  expect(store.getState().project).toBe(clean);
});

it('drops activity and stops posting on an account switch', async () => {
  await together();
  const count = activity.mock.calls.length;
  act(() => resetAccountScope());
  expect(host.querySelector('.editing-now, .peer-preview')).toBeNull();
  await tick(1600);
  expect(activity.mock.calls).toHaveLength(count);
});

async function openForMerge() {
  const initial = liveStory(1);
  initial.headers.set('X-Story-Merge', '1');
  request.mockResolvedValueOnce(initial);
  const receive = suspend();
  await openProject({ id: project.id, title: project.name, role: 'editor', revision: 1, updatedAt: 17 },
    new AbortController().signal);
  await act(async () => root.render(<App />));
  return receive;
}

async function mergeReceipt(base: number, revision: number, gain = 1) {
  const { editId } = store.getState().pendingEdits[0];
  const response = liveStory(1, 14);
  const doc = await response.json();
  Object.assign(doc.project.clips[0], { gain, duration: .5 });
  return Response.json(doc, { headers: { ETag: tag(revision), 'X-Story-Role': 'editor',
    'X-Story-Edit-Id': editId, 'X-Story-Edit-Revision': String(revision), 'X-Story-Base': tag(base) } });
}

it('installs the merged timeline, keeps the draft and resumes at the receipt without echo', async () => {
  await openForMerge();
  const input = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'My line');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const save = suspend();
  act(() => store.getState().moveClip('c', 14));
  expect(request.mock.calls[2][0]).toMatch(/\/edits$/);
  suspend();
  await act(async () => save(await mergeReceipt(1, 3)));
  expect(host.textContent).toContain('Synced to server');
  expect(host.textContent).not.toContain('Retry save');
  expect(host.querySelector('textarea')?.value).toBe('My line');
  expect(host.querySelector<HTMLElement>('.clip')?.style.left).toBe('1400px');
  expect(host.querySelector<HTMLElement>('.clip')?.style.width).toBe('50px');
  expect(request).toHaveBeenCalledTimes(4);
  checkCursor(3, 3);
});

it('does not drop a half-typed control while a move receives a concurrent trim', async () => {
  await openForMerge();
  const save = suspend();
  act(() => store.getState().moveClip('c', 14));
  const input = host.querySelector<HTMLInputElement>('[aria-label="Gain"]')!;
  act(() => {
    input.focus();
    input.value = '0.625';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => save(await mergeReceipt(1, 3)));
  expect(input.value).toBe('0.625');
  expect(store.getState().server?.revision).toBe(1);
  const second = suspend();
  await act(async () => input.blur());
  expect(request.mock.calls[3][0]).toMatch(/\/edits$/);
  const options = request.mock.calls[3][1]!;
  expect(JSON.parse(String(options.body))).toMatchObject({ kind: 'gain', after: .625, baseRevision: 1 });
  expect(new Headers(options.headers).get('X-Story-Base')).toBe(tag(3));
  expect(store.getState().project.clips[0]).toMatchObject({ start: 14, duration: .5, gain: .625 });
  suspend();
  await act(async () => second(await mergeReceipt(3, 4, .625)));
  expect(store.getState().pendingEdits).toEqual([]);
  expect(host.textContent).toContain('Synced to server');
  expect(request).toHaveBeenCalledTimes(5);
  checkCursor(4, 4);
});

it('keeps the merge capability after receiving another live revision', async () => {
  const receive = await openForMerge();
  const next = liveStory(2, 10);
  next.headers.set('X-Story-Merge', '1');
  suspend();
  await act(async () => receive(next));
  suspend();
  act(() => store.getState().updateClip('c', { start: 10, offset: 0, duration: .5 }));
  const options = request.mock.calls[3][1]!;
  expect(JSON.parse(String(options.body))).toMatchObject({ kind: 'trimEnd', baseRevision: 2 });
  expect(new Headers(options.headers).get('X-Story-Base')).toBe(tag(2));
});

async function positionReply(start: number, revision: number, type: 'conflict' | 'read' | 'save') {
  const doc = await liveStory(1, start).json();
  doc.project.clips[0].gain = .5;
  const headers = new Headers({ ETag: tag(revision), 'X-Story-Role': 'editor' });
  if (type !== 'read') {
    headers.set('X-Story-Edit-Id', store.getState().pendingEdits[0].editId);
    headers.set('X-Story-Base', store.getState().server!.etag);
    if (type === 'conflict') headers.set('X-Story-Conflict', 'move');
    else headers.set('X-Story-Edit-Revision', String(revision));
  }
  return Response.json(doc, { status: type === 'conflict' ? 412 : 200, headers });
}

it.each([
  ['gain', 'gain', ''], ['fadeIn', 'fade in', ' s'], ['fadeOut', 'fade out', ' s'],
] as const)('labels both competing %s values and resumes live updates after keeping the saved value',
  async (setting, label, unit) => {
    await openForMerge();
    const reject = suspend();
    act(() => store.getState().updateClip('c', { [setting]: .50000001 }));
    const doc = await liveStory(1).json();
    doc.project.clips[0][setting] = .5;
    const headers = { ETag: tag(2), 'X-Story-Role': 'editor' };
    await act(async () => reject(Response.json(doc, { status: 412, headers: {
      ...headers, 'X-Story-Edit-Id': store.getState().pendingEdits[0].editId,
      'X-Story-Base': tag(1), 'X-Story-Conflict': 'setting',
    } })));
    const panel = host.querySelector('[role="group"][aria-label="Choose ' + label + '"]');
    expect(panel?.textContent).toContain('Wave');
    expect(panel?.textContent).toContain(label);
    expect(button('Use mine · 0.50000001' + unit)).toBeTruthy();
    expect(button('Retry save')).toBeUndefined();
    expect(host.querySelector('[aria-label="Clip settings"]')).toBeNull();
    const read = suspend();
    const keep = button('Keep saved · 0.5' + unit);
    act(() => { keep.click(); keep.click(); });
    expect(keep.disabled).toBe(true);
    expect(request.mock.calls[3][1]?.method).toBe('GET');
    suspend();
    await act(async () => read(Response.json(doc, { headers })));
    expect(host.textContent).toContain('Synced to server');
    expect(request).toHaveBeenCalledTimes(5);
    checkCursor(4, 2);
  });

async function conflictPanel() {
  await openForMerge();
  const reject = suspend();
  act(() => store.getState().moveClip('c', 18));
  await act(async () => reject(await positionReply(14, 3, 'conflict')));
  const panel = host.querySelector('[role="group"][aria-label="Choose a clip position"]');
  expect(panel?.textContent).toContain('Wave');
  expect(button('Keep saved · 14 s')).toBeTruthy();
  expect(button('Use mine · 18 s')).toBeTruthy();
  expect(button('Retry save')).toBeUndefined();
  expect(host.querySelector('.left-handle')).toBeNull();
  expect(request).toHaveBeenCalledTimes(3);
  expect(store.getState().saving).toBe(false);
}

function delayedDiscard(beforeClose?: () => void) {
  let finish!: () => void;
  let fail!: () => void;
  const discard = vi.fn(() => new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = () => reject(new Error('blocked'));
  }));
  const journal = { write: vi.fn(), close: vi.fn(), discard, flush: vi.fn(), recovered: undefined };
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  act(() => store.setState(s => ({ server: { ...s.server!, journal } })));
  if (beforeClose) act(beforeClose);
  act(() => button('Close project').click());
  expect(discard).toHaveBeenCalledOnce();
  return { finish, fail, journal };
}

it.each(['before', 'after', 'failed'] as const)('blocks a conflict choice around a confirmed discard (%s)', async order => {
  await conflictPanel();
  const read = suspend();
  const mine = button('Use mine · 18 s');
  const { finish, fail, journal } = delayedDiscard(order !== 'after' ? () => mine.click() : undefined);
  if (order === 'after') act(() => mine.click());
  expect(mine.disabled).toBe(true);
  expect(button('Keep saved · 14 s').disabled).toBe(true);
  await act(async () => read(await positionReply(14, 3, 'read')));
  await act(async () => order === 'failed' ? fail() : finish());
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  expect(journal.write).not.toHaveBeenCalled();
  if (order === 'failed') {
    expect(host.textContent).toContain('Could not discard');
    expect(mine.disabled).toBe(false);
    expect(store.getState().pendingEdits).toHaveLength(1);
  } else expect(store.getState().server).toBeUndefined();
});

it.each([false, true])('keeps discard state across editor navigation, failed=%s', async failed => {
  await conflictPanel();
  const { finish, fail } = delayedDiscard();
  const direct = fetch;
  vi.stubGlobal('fetch', (path: string, options?: RequestInit) =>
    path.endsWith('/live') ? direct(path, options) : new Promise(() => {}));
  await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/settings"]')!.click());
  await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/"]')!.click());
  expect(button('Use mine · 18 s').disabled).toBe(true);
  expect(button('Close project').disabled).toBe(true);
  await act(async () => failed ? fail() : finish());
  if (failed) {
    expect(button('Use mine · 18 s').disabled).toBe(false);
    expect(host.textContent).toContain('Could not discard');
  } else expect(store.getState().server).toBeUndefined();
});

it('pauses both timing choices while discarding a contested trim', async () => {
  await openForMerge();
  const reject = suspend();
  act(() => store.getState().updateClip('c', { start: .75, offset: .75, duration: .25 }));
  await act(async () => reject(await cutReply(0, .5, 'conflict', 3)));
  const { finish } = delayedDiscard();
  expect(button('Keep saved').disabled).toBe(true);
  expect(button('Use mine').disabled).toBe(true);
  await act(async () => finish());
  expect(store.getState().server).toBeUndefined();
});

it('finishes discard when access stops without re-saving the abandoned queue', async () => {
  await watchRole();
  const fail = suspend();
  suspend();
  act(() => store.getState().moveClip('c', 14));
  await act(async () => fail(new Response(null, { status: 503 })));
  const denied = suspend();
  const { finish, journal } = delayedDiscard();
  await act(async () => denied(new Response(null, { status: 403 })));
  expect(store.getState().server?.liveStopped).toBe('denied');
  await act(async () => finish());
  expect(journal.write).not.toHaveBeenCalled();
  expect(store.getState().server).toBeUndefined();
});

it.each(['gesture', 'draft'])('preserves a newer %s that supersedes a delayed close', async kind => {
  await openForMerge();
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await act(async () => store.getState().moveClip('c', 14));
  const { finish, journal } = delayedDiscard();
  const input = host.querySelector('textarea')!;
  act(() => {
    if (kind === 'gesture') store.getState().moveClip('c', 15);
    else {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'New line');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await act(async () => finish());
  expect(store.getState().server?.journal).toBe(journal);
  expect(journal.write).toHaveBeenCalledWith(store.getState());
  if (kind === 'gesture') expect(store.getState().project.clips[0].start).toBe(15);
  else expect(input.value).toBe('New line');
});

it('clears a failed discard warning when Retry save settles the queue', async () => {
  await openForMerge();
  request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await act(async () => store.getState().moveClip('c', 14));
  const { fail } = delayedDiscard();
  await act(async () => fail());
  expect(host.textContent).toContain('Could not discard');
  request.mockResolvedValueOnce(await mergeReceipt(1, 3));
  suspend();
  await act(async () => button('Retry save').click());
  expect(host.textContent).toContain('Synced to server');
  expect(host.textContent).not.toContain('Could not discard');
  suspend();
  act(() => store.getState().moveClip('c', 15));
  expect(host.textContent).not.toContain('Could not discard');
});

it.each(['mine', 'saved'])('rechecks the %s position once and restores live updates after the choice', async choice => {
  await conflictPanel();
  const read = suspend();
  const accept = button(choice === 'mine' ? 'Use mine · 18 s' : 'Keep saved · 14 s');
  act(() => { accept.click(); accept.click(); });
  expect(request).toHaveBeenCalledTimes(4);
  expect(request.mock.calls[3][1]?.method).toBe('GET');
  expect(accept.disabled).toBe(true);
  const finish = suspend();
  await act(async () => read(await positionReply(14, 3, 'read')));
  if (choice === 'mine') {
    const first = JSON.parse(String(request.mock.calls[2][1]?.body));
    const move = JSON.parse(String(request.mock.calls[4][1]?.body));
    expect(move).toMatchObject({ kind: 'move', before: 14, after: 18, baseRevision: 3 });
    expect(move.editId).not.toBe(first.editId);
    suspend();
    await act(async () => finish(await positionReply(18, 4, 'save')));
  }
  expect(host.textContent).toContain('Synced to server');
  expect(host.textContent).not.toContain('Keep saved');
  expect(store.getState().project.clips[0]).toMatchObject({ gain: .5, start: choice === 'mine' ? 18 : 14 });
  expect(request).toHaveBeenCalledTimes(choice === 'mine' ? 6 : 5);
  checkCursor(choice === 'mine' ? 5 : 4, choice === 'mine' ? 4 : 3);
});

it('refreshes the position comparison when a third move arrives during the decision', async () => {
  await conflictPanel();
  const read = suspend();
  act(() => button('Keep saved · 14 s').click());
  const repeat = suspend();
  await act(async () => read(await positionReply(23, 4, 'read')));
  expect(request.mock.calls[4][1]?.body).toBe(request.mock.calls[2][1]?.body);
  await act(async () => repeat(await positionReply(23, 4, 'conflict')));
  expect(button('Keep saved · 23 s')).toBeTruthy();
  expect(button('Use mine · 18 s')).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(5);
});

it('retries a lost position choice receipt with the exact same edit', async () => {
  await conflictPanel();
  request.mockResolvedValueOnce(await positionReply(14, 3, 'read')).mockRejectedValueOnce(new Error('offline'));
  await act(async () => button('Use mine · 18 s').click());
  expect(host.textContent).toContain('Retry save');
  const retry = suspend();
  act(() => button('Retry save').click());
  expect(request.mock.calls[5][1]?.body).toBe(request.mock.calls[4][1]?.body);
  suspend();
  await act(async () => retry(await positionReply(18, 4, 'save')));
  expect(host.textContent).toContain('Synced to server');
  expect(store.getState().project.clips[0].start).toBe(18);
  checkCursor(6, 4);
});

async function cutReply(start: number, duration: number, type: 'read' | 'conflict' | 'saved', revision: number) {
  const doc = await liveStory(1, start).json();
  Object.assign(doc.project.clips[0], { duration, offset: start, gain: .75 });
  const headers = new Headers({ ETag: tag(revision), 'X-Story-Role': 'editor' });
  if (type !== 'read') {
    headers.set('X-Story-Edit-Id', store.getState().pendingEdits[0].editId);
    headers.set('X-Story-Base', store.getState().server!.etag);
    if (type === 'conflict') headers.set('X-Story-Conflict', 'edges');
    else headers.set('X-Story-Edit-Revision', String(revision));
  }
  return Response.json(doc, { status: type === 'conflict' ? 412 : 200, headers });
}

it.each(['Keep saved', 'Use mine'])('offers two complete timing options on crossing cuts and applies %s once', async action => {
  await openForMerge();
  const second = suspend();
  act(() => store.getState().updateClip('c', { start: .75, offset: .75, duration: .25 }));
  await act(async () => second(await cutReply(0, .5, 'conflict', 3)));
  const choices = host.querySelectorAll('[role="group"][aria-label="Choose clip timing"] .timing-option');
  expect(choices.length).toBe(2);
  for (const [index, entry] of [...choices].entries()) {
    expect([...entry.querySelectorAll('dt')].map(e => e.textContent)).toEqual(['Start', 'Source offset', 'Duration']);
    expect([...entry.querySelectorAll('dd')].map(e => e.textContent)).toEqual(
      index ? ['0.75 s', '0.75 s', '0.25 s'] : ['0 s', '0 s', '0.5 s']);
  }
  expect(host.textContent).toContain('Wave');
  expect(button('Retry save')).toBeUndefined();
  expect(store.getState().saving).toBe(false);
  const get = suspend();
  const selected = button(action);
  act(() => { selected.click(); selected.click(); });
  expect(selected.disabled).toBe(true);
  expect(request.mock.calls[3][1]?.method).toBe('GET');
  const next = suspend();
  await act(async () => get(await cutReply(0, .5, 'read', 3)));
  if (action === 'Use mine') {
    const body = JSON.parse(String(request.mock.calls[4][1]?.body));
    expect(body).toMatchObject({ kind: 'timing', baseRevision: 3,
      before: { start: 0, offset: 0, duration: .5 }, after: { start: .75, offset: .75, duration: .25 } });
    suspend();
    await act(async () => next(await cutReply(.75, .25, 'saved', 4)));
    checkCursor(5, 4);
  } else checkCursor(4, 3);
  expect(host.textContent).toContain('Synced to server');
  expect(host.querySelector('.timing-option')).toBeNull();
  expect(store.getState().project.clips[0].gain).toBe(.75);
});

it('submits an unambiguous timing combination automatically without a dialog', async () => {
  await openForMerge();
  const reject = suspend();
  act(() => store.getState().updateClip('c', { duration: .75 }));
  const confirm = suspend();
  await act(async () => reject(await cutReply(.25, .75, 'conflict', 3)));
  expect(host.querySelector('.timing-option')).toBeNull();
  expect(request.mock.calls[3][1]?.method).toBe('POST');
  const body = JSON.parse(String(request.mock.calls[3][1]?.body));
  expect(body).toMatchObject({ kind: 'timing', baseRevision: 3,
    before: { start: .25, offset: .25, duration: .75 }, after: { start: .25, offset: .25, duration: .5 } });
  suspend();
  await act(async () => confirm(await cutReply(.25, .5, 'saved', 4)));
  expect(host.textContent).toContain('Synced to server');
  expect(store.getState().pendingEdits).toHaveLength(0);
  checkCursor(4, 4);
});

it('formats timing values for reading without rounding the decision sent to the server', async () => {
  await openForMerge();
  const reject = suspend();
  act(() => store.getState().updateClip('c', { start: .56, offset: .56, duration: 1 - .56 }));
  await act(async () => reject(await cutReply(0, .25, 'conflict', 3)));
  const values = host.querySelectorAll('.timing-option dd');
  expect(values[5].textContent).toBe('0.44 s');
  request.mockResolvedValueOnce(await cutReply(0, .25, 'read', 3));
  suspend();
  await act(async () => button('Use mine').click());
  const body = JSON.parse(String(request.mock.calls[4][1]?.body));
  expect(body.after.duration).toBe(1 - .56);
});

it.each(['Keep saved', 'Use mine'])('explains the pending move when %s only chooses duration', async action => {
  await openForMerge();
  const reject = suspend();
  act(() => store.getState().updateClip('c', { duration: .75 }));
  act(() => store.getState().moveClip('c', .5));
  const move = store.getState().pendingEdits[1];
  const reply = await cutReply(0, .6, 'conflict', 3);
  reply.headers.set('X-Story-Conflict', 'timing');
  await act(async () => reject(reply));
  const group = host.querySelector('[role="group"][aria-label="Choose clip duration"]');
  expect(group?.textContent).toContain('Your move to 0.5 s stays queued and will be checked separately.');
  expect([...group!.querySelectorAll('dt')].map(e => e.textContent)).toEqual(['Duration', 'Duration']);
  expect([...group!.querySelectorAll('dd')].map(e => e.textContent)).toEqual(['0.6 s', '0.75 s']);
  request.mockResolvedValueOnce(await cutReply(0, .6, 'read', 3));
  suspend();
  await act(async () => button(action).click());
  const mine = action === 'Use mine';
  expect(store.getState().pendingEdits).toEqual(mine
    ? [expect.objectContaining({ kind: 'trimEnd', before: .6, after: .75 }), move] : [move]);
  expect(store.getState().project.clips[0]).toMatchObject({ start: .5, duration: mine ? .75 : .6 });
});

it('keeps distinct durations visible below one microsecond without a pending move', async () => {
  await openForMerge();
  const reject = suspend();
  act(() => store.getState().updateClip('c', { duration: .50000001 }));
  const reply = await cutReply(0, .5, 'conflict', 3);
  reply.headers.set('X-Story-Conflict', 'timing');
  await act(async () => reject(reply));
  const values = host.querySelectorAll('.timing-option dd');
  expect([...values].map(e => e.textContent)).toEqual(['0.5 s', '0.50000001 s']);
  expect(host.textContent).not.toContain('Your move');
});

it('resumes live reads after two appends without sending another edit or losing the draft', async () => {
  takes.mockResolvedValueOnce(Response.json({ takes: [late], next: null }));
  const receive = await follow();
  const upgrade = liveStory(2);
  const doc = await upgrade.clone().json();
  upgrade.headers.set('X-Story-Append', '1');
  suspend();
  await act(async () => receive(upgrade));
  const previous = checkCursor(2, 2);
  const save = suspend();
  act(() => button('Add to timeline').click());
  expect(previous.aborted).toBe(true);
  const input = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'My line');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const first = doc.project.clips[0];
  doc.project.clips.push({ ...first, audioId: 'peer', id: 'peer', start: 1 },
    { ...first, audioId: late.audioId, id: 'line', start: 2, duration: 3, sourceDuration: 3 });
  const next = suspend();
  await act(async () => save(Response.json(doc, { headers: { ETag: tag(4), 'X-Story-Role': 'editor',
    'X-Story-Base': tag(2), 'X-Story-Clip-Id': 'line' } })));
  expect(host.textContent).toContain('Added to timeline');
  expect(host.querySelector('textarea')?.value).toBe('My line');
  expect(request).toHaveBeenCalledTimes(5);
  checkCursor(4, 4);
  expect(store.getState().project.clips.map(c => c.start)).toEqual([0, 1, 2]);
  suspend();
  await act(async () => next(Response.json(doc, { headers: { ETag: tag(5), 'X-Story-Role': 'editor' } })));
  expect(store.getState().server?.appendTakes).toBe(false);
});

it('ignores an exact duplicate event after reconnect and follows the same cursor without disturbing playback', async () => {
  vi.useFakeTimers();
  const first = await follow();
  const duplicate = suspend();
  await act(async () => first(liveStory(6, 14)));
  checkCursor(2, 6);
  act(() => store.setState({ selectedClipId: 'c', playing: true }));
  const original = store.getState();
  const next = suspend();
  await act(async () => duplicate(liveStory(6, 14)));
  expect(host.textContent).not.toContain('Reconnecting');
  expect(store.getState()).toBe(original);
  expect(request).toHaveBeenCalledTimes(3);
  await tick(100);
  checkCursor(3, 6);
  suspend();
  await act(async () => next(liveStory(7, 19)));
  expect(store.getState().project.clips[0].start).toBe(19);
  expect(store.getState().playing).toBe(false);
  checkCursor(4, 7);
});

it('keeps a mismatched duplicate out of the reconnect cursor', async () => {
  const first = await follow();
  const original = store.getState();
  await act(async () => first(liveStory(1, 10)));
  expect(host.textContent).toContain('Reconnecting');
  expect(store.getState()).toBe(original);
});

it('reconnects after a dropped edit reply and drains only the unsent control', async () => {
  const stale = await openForMerge();
  request.mockRejectedValueOnce(new Error('lost'));
  await act(async () => store.getState().moveClip('c', 14));
  const old = checkCursor(1, 1);
  expect(old.aborted).toBe(true);
  act(() => store.getState().updateClip('c', { gain: .625 }));
  const [move, gain] = store.getState().pendingEdits;
  const response = await mergeReceipt(1, 5);
  response.headers.set('X-Story-Edit-Revision', '2');
  response.headers.set('X-Story-Committed-ETag', tag(2));
  request.mockResolvedValueOnce(response);
  const save = suspend();
  await act(async () => button('Retry save').click());
  expect(request).toHaveBeenCalledTimes(5);
  expect(JSON.parse(String(request.mock.calls[3][1]?.body))).toEqual(move);
  expect(JSON.parse(String(request.mock.calls[4][1]?.body))).toEqual(gain);
  expect(new Headers(request.mock.calls[4][1]?.headers).get('X-Story-Base')).toBe(tag(2));
  await act(async () => stale(liveStory(3, 18)));
  expect(store.getState().server?.revision).toBe(5);
  expect(store.getState().pendingEdits).toEqual([gain]);
  suspend();
  await act(async () => save(await mergeReceipt(2, 6, .625)));
  expect(host.textContent).toContain('Synced to server');
  checkCursor(5, 6);
  expect(store.getState().project.clips[0]).toMatchObject({ start: 14, duration: .5, gain: .625 });
});

async function watchRole(role: 'editor' | 'viewer' = 'editor') {
  const first = liveStory(1, 0, role);
  first.headers.set('X-Story-Watch', '1');
  first.headers.set('X-Story-Merge', '1');
  request.mockResolvedValueOnce(first);
  const resume = suspend();
  await openProject({ id: project.id, title: project.name, role, revision: 1, updatedAt: 17 },
    new AbortController().signal);
  await act(async () => root.render(<App />));
  return resume;
}

function checkWatch(index: number, role = 'editor', withTimeline = false) {
  const [path, init] = request.mock.calls[index];
  expect(path).toBe('/api/v1/projects/river/live');
  const headers = new Headers(init?.headers);
  expect(headers.get('X-Story-Watch')).toBe(role);
  expect(headers.get('X-Story-Since')).toBe(withTimeline ? tag(1) : null);
  return init!.signal!;
}

const roleOnly = (role: string) => new Response(null, { status: 204, headers: { 'X-Story-Role': role } });

it('keeps an access watch during a save and freezes later edits on downgrade', async () => {
  const old = await watchRole();
  const finish = suspend();
  const downgrade = suspend();
  act(() => store.getState().moveClip('c', 14));
  const receipt = await mergeReceipt(1, 2);
  act(() => store.getState().moveClip('c', 17));
  const queue = store.getState().pendingEdits;
  expect(queue).toHaveLength(2);
  expect(checkWatch(1, 'editor', true).aborted).toBe(true);
  expect(request.mock.calls[2][1]?.method).toBe('POST');
  checkWatch(3);
  const stop = vi.fn();
  const off = onAccessPaused(stop);
  try {
    await act(async () => downgrade(roleOnly('viewer')));
    expect(stop).toHaveBeenCalled();
  } finally { off(); }
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
  expect(host.textContent).toContain('Project access changed.');
  expect(host.textContent).toContain('Unsaved');
  expect(host.querySelector('textarea, .clip')).toBeNull();
  await act(async () => { finish(receipt); old(liveStory(3, 12)); });
  expect(store.getState().saving).toBe(false);
  expect(store.getState().pendingEdits).toBe(queue);
  expect(store.getState().server?.revision).toBe(1);
  expect(store.getState().project.clips[0].start).toBe(17);
  expect(request).toHaveBeenCalledTimes(4);
});

it('retries an access watch without applying content during a gesture and stops on removal', async () => {
  vi.useFakeTimers();
  await watchRole();
  const first = suspend();
  point('pointerdown', 100, host.querySelector('.clip')!);
  checkWatch(2);
  await act(async () => first(liveStory(2, 12)));
  expect(store.getState().server?.revision).toBe(1);
  const same = suspend();
  await tick(1000);
  checkWatch(3);
  await act(async () => same(roleOnly('editor')));
  const remove = suspend();
  await tick(100);
  checkWatch(4);
  // Other subscribers see the stop before unmount cleans up the drag.
  const stopped = vi.fn();
  const unsubscribe = store.subscribe((next, previous) => {
    if (next.server?.liveStopped && !previous.server?.liveStopped) stopped(next.gesture);
  });
  try {
    await act(async () => remove(new Response(null, { status: 403 })));
    expect(stopped).toHaveBeenCalledWith(undefined);
  } finally { unsubscribe(); }
  expect(store.getState().gesture).toBeUndefined();
  expect(host.textContent).toContain('Project access changed.');
  point('pointerup', 150);
  await tick(10000);
  expect(request).toHaveBeenCalledTimes(5);
});

it('keeps the role watch during a failed save and disables stale retry on removal', async () => {
  await watchRole();
  const fail = suspend();
  const lost = suspend();
  act(() => store.getState().moveClip('c', 14));
  await act(async () => fail(new Response(null, { status: 403 })));
  const retry = store.getState().saveError!.retry;
  checkWatch(3);
  await act(async () => lost(new Response(null, { status: 403 })));
  expect(store.getState().server?.liveStopped).toBe('denied');
  expect(store.getState().saveError).toBeUndefined();
  act(retry);
  expect(request).toHaveBeenCalledTimes(4);
});

it('keeps an access watch off the editor route and discards the old timeline reply', async () => {
  const late = await watchRole('viewer');
  const direct = fetch;
  vi.stubGlobal('fetch', (path: string, options?: RequestInit) =>
    path.endsWith('/live') ? direct(path, options) : new Promise(() => {}));
  const revoke = suspend();
  await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/settings"]')!.click());
  expect(checkWatch(1, 'viewer', true).aborted).toBe(true);
  checkWatch(2, 'viewer');
  await act(async () => revoke(new Response(null, { status: 403 })));
  await act(async () => late(liveStory(2, 7, 'viewer')));
  await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/"]')!.click());
  expect(host.textContent).toContain('Project access changed.');
  expect(store.getState().server?.revision).toBe(1);
  expect(host.querySelector('.clip')).toBeNull();
});

it('retires the access watch after cancelling a gesture and ignores its delayed denial', async () => {
  await watchRole();
  const stale = suspend();
  point('pointerdown', 100, host.querySelector('.clip')!);
  const signal = checkWatch(2);
  suspend();
  point('pointercancel', 100);
  expect(signal.aborted).toBe(true);
  checkWatch(3, 'editor', true);
  await act(async () => stale(new Response(null, { status: 403 })));
  expect(store.getState().server?.liveStopped).toBeUndefined();
  expect(host.querySelector('.clip')).toBeTruthy();
});
