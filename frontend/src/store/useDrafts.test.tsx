// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from '../api/accounts';
import { resetAccountScope } from '../api/accountScope';
import { hasLocalEdits, openProject } from '../api/library';
import projectStore from './useProjectStore';
import useDrafts, { type DraftKind, type DraftValue } from './useDrafts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const actor = { id: 'a', name: 'Writer', kind: 'guest', admin: false };
const request = vi.fn<typeof fetch>();
const confirm = vi.fn<(message: string) => boolean>(() => false);
let root: ReturnType<typeof createRoot>;
let draft: ReturnType<typeof useDrafts>;
function Probe({ kind }: { kind: DraftKind }) {
  const current = useDrafts(kind);
  return <div ref={() => { draft = current; }}>{current.value.text}</div>;
}
function mount(kind: DraftKind = 'voice') {
  return act(async () => root.render(<StrictMode><Probe kind={kind} /></StrictMode>));
}
function visit(id = 'sea', role: 'editor' | 'viewer' | 'owner' = 'editor', accountId = 'a') {
  const project = { ...projectStore.getInitialState().project, id, tracks: [] };
  projectStore.setState({ project, server: { id, accountId, role, clean: project, revision: 2, etag: 'unrelated' } });
}
function words(text: string): DraftValue {
  return { text, settings: { model: 'A', voice: 'Calm', seconds: null } };
}
const first = { ...words('First'), id: 'one', revision: 2 };
const other = { ...words('Other'), id: 'two', revision: 1 };
const get = (drafts = [first]) => Response.json({ drafts });
const saved = (item = first, savedRevision = item.revision, more: typeof first[] = []) =>
  Response.json({ drafts: [item, ...more], savedId: item.id, savedRevision });
const put = (i: number) => JSON.parse(String(request.mock.calls[i][1]?.body));
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(550); });
function hold() {
  let resume!: (value: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { resume = resolve; }));
  return resume;
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('confirm', confirm.mockClear());
  vi.stubGlobal('fetch', request.mockReset().mockResolvedValueOnce(Response.json(actor)));
  await requestSession('GET');
  request.mockClear();
  visit();
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  projectStore.setState(projectStore.getInitialState(), true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reopens private variants without submitting or editing the story', async () => {
  const initial = projectStore.getState();
  request.mockResolvedValueOnce(get([other, first]));
  await mount();
  expect(draft.selectedId).toBe('two');
  expect(draft.value).toEqual(words('Other'));
  expect(draft.status).toBe('saved');
  act(() => draft.select('one'));
  expect(draft.value).toEqual(words('First'));
  await tick();
  expect(request).toHaveBeenCalledOnce();
  const [url, options] = request.mock.calls[0];
  expect(url).toBe('/api/v1/projects/sea/drafts/voice');
  expect(options).toMatchObject({ method: 'GET', cache: 'no-store', credentials: 'same-origin' });
  expect(new Headers(options?.headers).get('X-Story-Account')).toBe('a');
  expect(hasLocalEdits()).toBe(false);
  expect(projectStore.getState()).toBe(initial);
  expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
});

it('coalesces keystrokes, waits for the fork and sends newer words to its returned branch', async () => {
  request.mockResolvedValueOnce(get());
  await mount();
  const reply = hold();
  act(() => { draft.update(words('T')); draft.update(words('Two')); });
  expect(request).toHaveBeenCalledTimes(1);
  expect(draft.status).toBe('saving');
  expect(hasLocalEdits()).toBe(true);
  await tick();
  expect(put(1)).toEqual({ ...words('Two'), requestId: expect.stringMatching(/^[a-f0-9-]{36}$/), id: 'one', revision: 2 });
  expect(request.mock.calls[1][1]?.method).toBe('PUT');
  const newer = words('Three\n  ');
  act(() => draft.update(newer));
  await tick();
  expect(request).toHaveBeenCalledTimes(2);
  const second = hold();
  await act(async () => reply(saved({ ...other, ...words('Two') }, 1, [first])));
  await tick();
  expect(draft.value).toEqual(newer);
  expect(draft.status).toBe('saving');
  expect(put(2)).toMatchObject({ ...newer, id: 'two', revision: 1 });
  expect(put(2).requestId).not.toBe(put(1).requestId);
  await act(async () => second(saved({ ...other, ...newer, revision: 2 }, 2, [first])));
  expect(draft.status).toBe('saved');
  expect(draft.variants).toHaveLength(2);
  expect(hasLocalEdits()).toBe(false);
  expect(projectStore.getState().server?.revision).toBe(2);
});

it('keeps the failed request for retry and forks from the original receipt after another device advanced', async () => {
  request.mockResolvedValueOnce(get([])).mockRejectedValueOnce(new Error('lost response'));
  await mount();
  expect(draft.status).toBe('empty');
  act(() => draft.update(words('Initial')));
  await tick();
  expect(put(1)).toMatchObject({ id: null, revision: 0 });
  expect(draft.status).toBe('save-error');
  act(() => { draft.update(words('My newer edit')); draft.refresh(); draft.select('two'); });
  await tick();
  expect(request).toHaveBeenCalledTimes(2);
  expect(draft.value.text).toBe('My newer edit');
  request.mockResolvedValueOnce(saved(first, 1)).mockResolvedValueOnce(
    saved({ ...other, ...words('My newer edit') }, 1, [first]));
  await act(async () => draft.retry());
  await tick();
  expect(put(2)).toEqual(put(1));
  expect(put(3)).toMatchObject({ id: 'one', revision: 1, text: 'My newer edit' });
  expect(draft.selectedId).toBe('two');
  expect(draft.variants.map(v => v.text)).toEqual(['My newer edit', 'First']);
});

it('keeps all three kinds independent across navigation and timeline acknowledgement', async () => {
  request.mockResolvedValueOnce(get([])).mockResolvedValueOnce(get([])).mockResolvedValueOnce(get([]));
  await mount('music');
  const song = { text: 'Rain 🌧', settings: { model: 'instrumental', voice: '', seconds: 15 } };
  act(() => draft.update(song));
  await mount('sfx');
  expect(draft.value.text).toBe('');
  act(() => draft.update(words('Steps')));
  await mount();
  expect(draft.value.text).toBe('');
  act(() => projectStore.setState(s => ({ server: { ...s.server!, revision: 3 } })));
  await act(async () => root.render(null));
  request.mockResolvedValueOnce(saved({ ...first, ...song, revision: 1 }))
    .mockResolvedValueOnce(saved({ ...other, ...words('Steps') }));
  await tick();
  expect(request.mock.calls.slice(3).map(([path]) => path)).toEqual([
    '/api/v1/projects/sea/drafts/music', '/api/v1/projects/sea/drafts/sfx',
  ]);
  expect(put(3)).toMatchObject(song);
  expect(put(4).text).toBe('Steps');
  await mount('music');
  expect(draft.value).toEqual(song);
  expect(draft.status).toBe('saved');
  expect(request).toHaveBeenCalledTimes(5);
});

it.each(['account', 'project', 'same id', 'viewer'])('retires a delayed writer on %s change', async change => {
  request.mockResolvedValueOnce(get());
  await mount();
  const resume = hold();
  act(() => draft.update(words('Private')));
  await tick();
  const stale = draft;
  act(() => draft.update(words('Later')));
  request.mockResolvedValueOnce(get([]));
  await act(async () => {
    if (change === 'account') resetAccountScope();
    if (change === 'viewer') visit('sea', 'viewer');
    if (change === 'project') visit('forest');
    if (change === 'same id') visit();
  });
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => resume(saved({ ...first, revision: 3, ...words('Private') })));
  act(() => stale.update(words('Wrong account')));
  await tick();
  expect(draft.value.text).toBe('');
  expect(draft.variants).toHaveLength(0);
  if (change === 'viewer') {
    expect(draft.status).toBe('denied');
    expect(request).toHaveBeenCalledTimes(2);
  }
  expect(request.mock.calls.filter(([, o]) => o?.method === 'PUT')).toHaveLength(1);
  expect(hasLocalEdits()).toBe(false);
});

it('does not send a debounced edit after account switch or accept another account’s server', async () => {
  request.mockResolvedValueOnce(get([]));
  await mount();
  act(() => draft.update(words('Unsaved')));
  act(() => visit('sea', 'owner', 'someone-else'));
  await tick();
  expect(request).toHaveBeenCalledOnce();
  expect(draft.status).toBe('denied');
  expect(draft.value.text).toBe('');
});

it('preserves the writer on cancelled project open and rejects a switch overtaken by a draft edit', async () => {
  request.mockResolvedValueOnce(get());
  await mount();
  const row = { id: 'forest', role: 'owner', title: 'Forest', revision: 1, updatedAt: 0 } as const;
  const signal = new AbortController().signal;
  const resume = hold();
  const opening = openProject(row, signal);
  act(() => draft.update(words('Do not lose me')));
  expect(await openProject(row, signal)).toBe(false);
  expect(confirm.mock.calls[0]?.[0]).toMatch(/draft/i);
  resume(Response.json({ schemaVersion: 1, project: { id: row.id, name: row.title, clips: [],
    tracks: [{ id: 't', name: 'T', type: 'music' }] } }, {
    headers: { ETag: '"1-' + 'a'.repeat(64) + '"', 'X-Story-Role': 'owner' },
  }));
  expect(await opening).toBe(false);
  expect(draft.value.text).toBe('Do not lose me');
});

it.each([null, {}, { drafts: [first, first] }, { drafts: [{ ...first, revision: 0 }] },
  { drafts: [{ ...first, settings: null }] }, { drafts: [{ ...first, text: 34 }] },
  { drafts: [{ ...first, settings: { ...first.settings, seconds: -1 } }] }])(
  'fails closed on malformed reads %# and retries only a GET', async body => {
    request.mockResolvedValueOnce(Response.json(body)).mockResolvedValueOnce(get());
    await mount();
    expect(draft.status).toBe('load-error');
    act(() => draft.update(words('Before load')));
    await act(async () => draft.retry());
    expect(draft.status).toBe('saved');
    expect(draft.value.text).toBe('First');
    expect(request.mock.calls.map(([, options]) => options?.method)).toEqual(['GET', 'GET']);
  });

it.each([{}, { drafts: [first], savedId: 'absent', savedRevision: 1 },
  { drafts: [first], savedId: 'one', savedRevision: 3 },
  { drafts: [{ ...first, revision: 3 }], savedId: 'one', savedRevision: 3 },
  { drafts: [{ ...first, revision: 2, ...words('Keep me') }], savedId: 'one', savedRevision: 2 },
  { drafts: [first], savedId: 'one', savedRevision: 2 }])('keeps text on an invalid save acknowledgement %#', async body => {
  request.mockResolvedValueOnce(get()).mockResolvedValueOnce(Response.json(body));
  await mount();
  act(() => draft.update(words('Keep me')));
  await tick();
  expect(draft.status).toBe('save-error');
  expect(draft.value.text).toBe('Keep me');
  expect(hasLocalEdits()).toBe(true);
});

it('refreshes conflicts without posting and prevents selection or refresh over a dirty draft', async () => {
  request.mockResolvedValueOnce(get()).mockResolvedValueOnce(get([other, first]));
  await mount();
  await act(async () => draft.refresh());
  expect(draft.variants).toHaveLength(2);
  expect(draft.selectedId).toBe('one');
  act(() => draft.update(words('Keep')));
  act(() => { draft.select('two'); draft.refresh(); });
  expect(draft.value.text).toBe('Keep');
  expect(request).toHaveBeenCalledTimes(2);
});

it('hides private data on loss of access, retaining the unsent edit for an explicit retry after recheck', async () => {
  request.mockResolvedValueOnce(get()).mockResolvedValueOnce(new Response(null, { status: 403 }));
  await mount();
  act(() => draft.update(words('Withheld')));
  await tick();
  expect(draft.status).toBe('denied');
  expect(draft.value.text).toBe('');
  expect(draft.variants).toEqual([]);
  request.mockResolvedValueOnce(get());
  await act(async () => draft.refresh());
  expect(draft.status).toBe('save-error');
  expect(draft.value.text).toBe('Withheld');
  expect(request).toHaveBeenCalledTimes(3);
});

it('reports private errors even while writing another kind', async () => {
  request.mockResolvedValueOnce(get([])).mockResolvedValueOnce(get([])).mockRejectedValueOnce(new Error());
  await mount('music');
  act(() => draft.update(words('Unsent')));
  await mount('sfx');
  expect(draft.pendingKinds).toEqual([{ kind: 'music', failed: false }]);
  await tick();
  expect(draft.pendingKinds).toEqual([{ kind: 'music', failed: true }]);
  await mount('music');
  expect(draft.value.text).toBe('Unsent');
  request.mockResolvedValueOnce(saved({ ...other, ...words('Unsent') }));
  await act(async () => draft.retry());
  expect(draft.pendingKinds).toEqual([]);
});

it('ignores a delayed private read on the next visit to the same story', async () => {
  const resume = hold();
  await mount();
  request.mockResolvedValueOnce(get([other]));
  await act(async () => visit());
  await act(async () => resume(get()));
  expect(draft.value).toEqual(words('Other'));
  expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
});

it('blocks late responses and unsubmitted edits for every kind on access denial', async () => {
  request.mockResolvedValueOnce(get([other]));
  await mount('sfx');
  const deny = hold();
  act(() => draft.update(words('Tick')));
  await tick();
  request.mockResolvedValueOnce(get([first]));
  await mount();
  act(() => draft.update(words('Unsent speech')));
  await act(async () => deny(new Response(null, { status: 403 })));
  await tick();
  expect(draft.status).toBe('denied');
  expect(draft.value.text).toBe('');
  expect(request).toHaveBeenCalledTimes(3);
  request.mockResolvedValueOnce(get([first]));
  await act(async () => draft.refresh());
  expect(draft.status).toBe('save-error');
  expect(draft.value.text).toBe('Unsent speech');
  request.mockResolvedValueOnce(saved({ ...first, revision: 3, ...words('Unsent speech') }));
  await act(async () => draft.retry());
  expect(put(4)).toMatchObject({ id: 'one', revision: 2, text: 'Unsent speech' });
  expect(draft.status).toBe('saved');
});

it('keeps newer text when a failed write returns after another keystroke', async () => {
  request.mockResolvedValueOnce(get([first]));
  await mount();
  const fail = hold();
  act(() => draft.update(words('Old')));
  await tick();
  act(() => draft.update(words('New')));
  await act(async () => fail(new Response(null, { status: 503 })));
  expect(draft.status).toBe('save-error');
  expect(draft.value.text).toBe('New');
});

it('ignores an unchanged value, including settings, and handles a settings-only change', async () => {
  request.mockResolvedValueOnce(get());
  await mount();
  act(() => draft.update(words('First')));
  await tick();
  expect(request).toHaveBeenCalledTimes(1);
  const change = words('First');
  change.settings.voice = 'Brisk';
  request.mockResolvedValueOnce(saved({ ...first, ...change, revision: 3 }));
  act(() => draft.update(change));
  await tick();
  expect(put(1).settings.voice).toBe('Brisk');
  expect(draft.status).toBe('saved');
});
