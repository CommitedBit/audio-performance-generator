// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from '../api/accounts';
import * as audio from '../api/client';
import { resetAccountScope } from '../api/accountScope';
import App from '../App';
import store from '../store/useProjectStore';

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
  act(() => {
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
