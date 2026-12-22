// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from '../api/accounts';
import { resetAccountScope } from '../api/accountScope';
import projects from '../store/useProjectStore';
import PrivateDrafts from './PrivateDrafts';

const start = vi.fn();
const cancel = vi.fn();
vi.mock('../api/projectJobs', () => ({
  startTake: (...args: unknown[]) => start(...args),
  cancelTake: (...args: unknown[]) => cancel(...args),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const account = { id: 'guest', kind: 'guest', name: 'Editor', admin: false };
const queued = { status: 'queued', id: 'models:one' };
const running = { ...queued, status: 'running' };
const done = { ...queued, status: 'done', audio_id: 'wave' };
const id = 'a'.repeat(32);
const clone = 'clone:' + id;
const permissions = vi.fn();
const drafts = vi.fn();
const allowed = (voices = [id]) => Response.json({ id: 'story', role: 'editor', effective: { voices } });
let settings: { model: string; voice: string; seconds: number | null };
let text: string;
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let resolve: (job: typeof queued) => void;
const generate = 'Generate private take';
const stop = 'Cancel generation';
const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label);
const click = (label: string) => act(async () => button(label)!.click());
const mount = () => act(async () => root.render(<PrivateDrafts />));
const active = () => start.mock.calls[0][4] as AbortSignal;
const update = (job: typeof queued) => act(() => { start.mock.calls[0][5](job); });

function open(role: 'editor' | 'viewer' | 'owner' = 'editor') {
  const project = { ...projects.getInitialState().project, id: 'story', tracks: [] };
  projects.setState({ project, server: { id: 'story', accountId: 'guest', role, clean: project, revision: 2, etag: 'e' } });
}

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  settings = { model: '', voice: '', seconds: null };
  text = '  Rain  ';
  start.mockReset().mockImplementation(() => new Promise(res => { resolve = res; }));
  cancel.mockReset();
  permissions.mockReset().mockImplementation(() => allowed());
  drafts.mockReset().mockImplementation(() => Response.json({ drafts: [{ id: 'one', revision: 1, text, settings }] }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/story/permissions')) return permissions();
    if (url.endsWith('/session')) return Response.json(account);
    if (url.endsWith('/takes')) return Response.json({ takes: [], next: null });
    if (url.endsWith('/models')) {
      const audio = { id: 'local', name: 'Studio', capability: 'voice', available: true, remote: false,
        voices: [{ id: 'standard', name: 'Alto', cloned: false }, { id: 'copy', name: 'Clone', cloned: true }],
        params: [] };
      return Response.json({
        providers: [
          { ...audio, id: 'cloud', remote: true }, { ...audio, id: 'down', available: false }, audio,
          { ...audio, id: 'chatterbox', name: 'Chatterbox', voices: [] },
          { ...audio, id: 'sound', capability: 'sfx', params: [{ name: 'seconds', minimum: 1, maximum: 30 }] },
          { ...audio, id: 'song', capability: 'music' },
        ],
        defaults: { voice: 'cloud', sfx: 'sound', music: 'song' },
      });
    }
    if (url.includes('/drafts/')) return drafts();
    throw new Error('Unexpected fetch');
  }));
  await requestSession('POST');
  open();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  projects.setState(projects.getInitialState(), true);
  resetAccountScope();
  vi.unstubAllGlobals();
});

it('generates once from the saved draft using a local model and cancels a queued job only once', async () => {
  settings = { model: 'Studio', voice: 'Alto', seconds: null };
  await mount();
  expect(start).not.toHaveBeenCalled();
  await act(async () => { button(generate)!.click(); button(generate)!.click(); });
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith('story', 'guest', 'voice', {
    prompt: text, provider: 'local', voiceId: 'standard',
  }, active(), expect.any(Function));
  expect(button(stop)?.disabled ?? true).toBe(true);
  update(queued);
  expect(host.textContent).toContain('Queued');
  cancel.mockResolvedValue('cancelled');
  await act(async () => { button(stop)!.click(); button(stop)!.click(); });
  expect(cancel).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledWith('story', 'guest', queued, active());
  expect(active().aborted).toBe(true);
  expect(host.textContent).toContain('Queued generation cancelled.');
  expect(button(generate)?.disabled).toBe(false);
  await act(async () => resolve(done));
  expect(host.textContent).not.toContain('Private take ready');
});

function newerDraft() {
  return Response.json({ drafts: [
    { id: 'other', revision: 3, text: 'Other variant', settings },
    { id: 'one', revision: 2, text: 'Newer line', settings: { ...settings, model: 'Studio' } },
  ] });
}

it('shows the newer revision from another device before the next private take', async () => {
  await mount();
  await click(generate);
  update(running);
  drafts.mockImplementationOnce(newerDraft);
  await act(async () => resolve(done));
  expect(host.textContent).toContain('Private take ready.');
  expect(start).toHaveBeenCalledOnce();
  await click(generate);
  expect(start.mock.calls.map(call => call[3].prompt)).toEqual([text, 'Newer line']);
  expect(host.querySelector('textarea')!.value).toBe('Newer line');
  expect(host.querySelector('input')!.value).toBe('Studio');
  const reads = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/drafts/voice'));
  expect(reads.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
  expect(new Headers(reads[1][1]?.headers).get('X-Story-Account')).toBe(account.id);
  expect(projects.getState().project.clips).toEqual([]);
});

it.each(['before completion', 'during the check', 'after the check'])(
  'keeps a manual refresh returning the old revision %s from reviving the submitted prompt', async order => {
    await mount();
    await click(generate);
    let refresh!: (response: Response) => void;
    drafts.mockReturnValueOnce(new Promise<Response>(resolve => { refresh = resolve; }));
    await click('Refresh drafts');
    const old = Response.json({ drafts: [{ id: 'one', revision: 1, text, settings }] });
    if (order === 'before completion') await act(async () => refresh(old));
    let check!: (response: Response) => void;
    drafts.mockReturnValueOnce(new Promise<Response>(resolve => { check = resolve; }));
    await act(async () => resolve(done));
    if (order === 'during the check') await act(async () => refresh(old));
    await act(async () => check(newerDraft()));
    if (order === 'after the check') await act(async () => refresh(old));
    await click(generate);
    expect(start.mock.calls.map(call => call[3].prompt)).toEqual([text, 'Newer line']);
    expect(host.querySelector('textarea')!.value).toBe('Newer line');
  });

it.each([[2, 3], [3, 2]])('keeps the latest draft when refresh returns R%i then the take check returns R%i',
  async (first, second) => {
    await mount();
    await click(generate);
    let refresh!: (response: Response) => void;
    let check!: (response: Response) => void;
    drafts.mockReturnValueOnce(new Promise<Response>(resolve => { refresh = resolve; }));
    await click('Refresh drafts');
    drafts.mockReturnValueOnce(new Promise<Response>(resolve => { check = resolve; }));
    await act(async () => resolve(done));
    const response = (revision: number) => Response.json({
      drafts: [{ id: 'one', revision, text: `Line ${revision}`, settings }],
    });
    await act(async () => refresh(response(first)));
    await act(async () => check(response(second)));
    expect(host.querySelector('textarea')!.value).toBe('Line 3');
    await click(generate);
    expect(start.mock.calls.map(call => call[3].prompt)).toEqual([text, 'Line 3']);
  });

it.each([503, 403])('handles a superseded manual refresh returning %s after a newer read', async status => {
  await mount();
  await click(generate);
  let refresh!: (response: Response) => void;
  drafts.mockReturnValueOnce(new Promise<Response>(resolve => { refresh = resolve; }));
  await click('Refresh drafts');
  drafts.mockImplementationOnce(newerDraft);
  await act(async () => resolve(done));
  expect(host.querySelector('textarea')!.value).toBe('Newer line');
  await act(async () => refresh(new Response(null, { status })));
  if (status === 403) expect(host.querySelector('textarea')).toBeNull();
  else expect(host.querySelector('textarea')!.value).toBe('Newer line');
});

it('respects a different variant chosen during the post-take check', async () => {
  drafts.mockResolvedValueOnce(Response.json({ drafts: [
    { id: 'one', revision: 1, text, settings },
    { id: 'other', revision: 3, text: 'Other variant', settings },
  ] }));
  await mount();
  await click(generate);
  let check!: (response: Response) => void;
  drafts.mockReturnValueOnce(new Promise<Response>(resolve => { check = resolve; }));
  await act(async () => resolve(done));
  await click('Use draft 2');
  await act(async () => check(newerDraft()));
  expect(host.querySelector('textarea')!.value).toBe('Other variant');
});

it.each(['words', 'duration', 'reopen', 'sign out'])('protects %s during the post-take draft check', async change => {
  await mount();
  if (change === 'duration') await click('Music');
  await click(generate);
  let reply!: (response: Response) => void;
  drafts.mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve; }));
  await act(async () => resolve(done));
  expect(drafts).toHaveBeenCalledTimes(change === 'duration' ? 3 : 2);
  expect(button(generate)?.disabled ?? true).toBe(true);
  const field = change === 'duration' ? host.querySelectorAll('input')[1] : host.querySelector('textarea')!;
  await act(async () => {
    if (change === 'reopen') open();
    else if (change === 'sign out') resetAccountScope();
    else {
      field.focus();
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field,
        change === 'duration' ? '5' : 'Local typing');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await act(async () => reply(newerDraft()));
  expect(host.textContent).not.toContain('Newer line');
  if (change === 'words') expect(host.querySelector('textarea')!.value).toBe('Local typing');
  if (change === 'duration') {
    expect(host.querySelector('textarea')!.value).toBe(text);
    expect(host.querySelectorAll('input')[1].value).toBe('5');
    act(() => field.blur());
    expect(host.textContent).toContain('Saving private draft');
  }
  expect(start).toHaveBeenCalledOnce();
});

it('keeps a late cancellation reply from interrupting the post-take draft check', async () => {
  await mount();
  await click(generate);
  update(queued);
  let cancelled!: (status: string) => void;
  cancel.mockReturnValueOnce(new Promise<string>(resolve => { cancelled = resolve; }));
  await click(stop);
  let reply!: (response: Response) => void;
  drafts.mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve; }));
  await act(async () => resolve(done));
  await act(async () => cancelled('cancelled'));
  await act(async () => reply(newerDraft()));
  expect(host.textContent).toContain('Private take ready.');
  expect(host.querySelector('textarea')!.value).toBe('Newer line');
});

it('hides the draft if the post-take check reveals access loss', async () => {
  await mount();
  await click(generate);
  drafts.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await act(async () => resolve(done));
  expect(host.querySelector('textarea')).toBeNull();
  expect(button(generate)).toBeUndefined();
  expect(host.textContent).toContain('Check your access');
});

it('points back to the submitted draft type if the writer changes tabs before a failed check', async () => {
  await mount();
  await click(generate);
  await click('Music');
  drafts.mockRejectedValueOnce(new Error('private path'));
  await act(async () => resolve(done));
  expect(host.textContent).toContain('Open Dialogue and choose Refresh drafts.');
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/drafts/voice'))).toHaveLength(2);
});

it('keeps the saved draft and take available if the post-take read fails', async () => {
  await mount();
  await click(generate);
  drafts.mockRejectedValueOnce(new Error('private path'));
  await act(async () => resolve(done));
  expect(host.textContent).toContain('Private take ready.');
  expect(host.textContent).toContain('Could not check for newer text. Open Dialogue and choose Refresh drafts.');
  expect(host.textContent).not.toContain('private path');
  expect(host.querySelector('textarea')!.value).toBe(text);
  expect(button(generate)?.disabled).toBe(false);
  expect(start).toHaveBeenCalledOnce();
});

it('keeps following running work and preserves newer text without adding a clip', async () => {
  await mount();
  await click(generate);
  expect(start.mock.calls[0][3].provider).toBe('local');
  update(running);
  cancel.mockResolvedValue('running');
  await click(stop);
  update(running);
  expect(host.textContent).toContain('Already running. This take cannot be stopped.');
  expect(button(stop)?.disabled ?? true).toBe(true);
  expect(active().aborted).toBe(false);
  const field = host.querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'New draft');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => resolve(done));
  expect(host.textContent).toContain('Private take ready.');
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/takes'))).toHaveLength(2);
  expect(drafts).toHaveBeenCalledOnce();
  expect(field.value).toBe('New draft');
  expect(button(generate)?.disabled).toBe(true);
  expect(projects.getState().project.clips).toEqual([]);
});

it('keeps the same active generation when the writer changes draft type', async () => {
  settings.seconds = 3;
  open('owner');
  await mount();
  await click('Sound effects');
  await click(generate);
  expect(start.mock.calls[0].slice(0, 4)).toEqual(['story', 'guest', 'sfx', {
    prompt: text, provider: 'sound', seconds: 3,
  }]);
  update(queued);
  await click('Dialogue');
  expect(active().aborted).toBe(false);
  expect(host.textContent).toContain('Sound effects');
  expect(button(stop)?.disabled).toBe(false);
  await act(async () => resolve(done));
  expect(start).toHaveBeenCalledOnce();
});

it.each(['leave', 'reopen', 'sign out', 'viewer'])('detaches on %s without cancelling or showing stale results', async action => {
  await mount();
  await click('Music');
  await click(generate);
  update(queued);
  await act(async () => {
    if (action === 'leave') root.render(null);
    if (action === 'reopen') open();
    if (action === 'sign out') resetAccountScope();
    if (action === 'viewer') open('viewer');
  });
  expect(active().aborted).toBe(true);
  if (action === 'leave') await mount();
  update(running);
  await act(async () => resolve(done));
  expect(cancel).not.toHaveBeenCalled();
  expect(start).toHaveBeenCalledOnce();
  expect(host.textContent).not.toMatch(/Private take ready|Queued|Generating/);
  expect(projects.getState().project.clips).toEqual([]);
});

it('reports a lost cancellation response without cancelling twice or showing private details', async () => {
  await mount();
  await click(generate);
  update(queued);
  cancel.mockRejectedValue(new Error('private prompt'));
  await click(stop);
  update(running);
  expect(button(stop)?.disabled ?? true).toBe(true);
  expect(host.textContent).toContain('Cancellation unconfirmed');
  expect(host.textContent).not.toContain('private prompt');
  await act(async () => resolve(done));
  expect(host.textContent).toContain('Private take ready.');
});

it.each(['cancelled', 'running'])('cannot overwrite a new attempt with a late %s reply', async status => {
  let reply!: (status: string) => void;
  cancel.mockReturnValue(new Promise(res => { reply = res; }));
  await mount();
  await click(generate);
  update(queued);
  await click(stop);
  await act(async () => resolve(done));
  expect(host.textContent).toContain('Private take ready.');
  await click(generate);
  act(() => start.mock.calls[1][5](running));
  await act(async () => reply(status));
  expect(host.textContent).toContain('Generating');
  expect(host.textContent).not.toContain('Queued generation cancelled.');
});

it.each([
  ['cloud', '', null, 'Dialogue'], ['down', '', null, 'Dialogue'], ['unknown', '', null, 'Dialogue'],
  ['', 'Clone', null, 'Dialogue'], ['', 'unknown', null, 'Dialogue'], ['', '', 50, 'Sound effects'],
  ['', '', 4, 'Music'],
] as const)('blocks an unsupported preference %s %s %s %s', async (model, voice, seconds, kind) => {
  settings = { model, voice, seconds };
  await mount();
  await click(kind);
  expect(button(generate)?.disabled).toBe(true);
  expect(start).not.toHaveBeenCalled();
});

it.each(['cancelled', 'error'])('reports a terminal %s from polling, even during cancellation', async status => {
  await mount();
  await click(generate);
  update(queued);
  cancel.mockReturnValue(new Promise(() => {}));
  await click(stop);
  await act(async () => resolve({ ...queued, status }));
  expect(host.textContent).toContain(status === 'cancelled' ? 'Queued generation cancelled.' : 'Generation failed.');
  expect(host.textContent).not.toContain('Private take ready.');
  expect(button(generate)?.disabled).toBe(false);
});

it('shows an uncertain outcome without silently retrying after a lost response', async () => {
  start.mockRejectedValue(new Error('private path'));
  await mount();
  await click(generate);
  expect(start).toHaveBeenCalledOnce();
  expect(host.textContent).toContain('Generation unconfirmed');
  expect(host.textContent).not.toContain('private path');
  expect(cancel).not.toHaveBeenCalled();
});

const chooser = () => host.querySelector<HTMLSelectElement>('select[aria-label="Approved voice"]');

it('requests the current story grants on demand and autosaves the selected reference with the local model', async () => {
  await mount();
  expect(permissions).not.toHaveBeenCalled();
  await click('Load approved voices');
  const list = chooser()!;
  expect([...list.options].map(o => o.value)).toEqual(['', clone]);
  act(() => {
    list.value = clone;
    list.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect([...host.querySelectorAll('input')].map(i => i.value)).toEqual(['chatterbox', clone]);
  expect(host.querySelector('textarea')?.value).toBe(text);
  expect(button(generate)?.disabled).toBe(true);
  expect(host.textContent).toContain('Saving private draft');
  expect(start).not.toHaveBeenCalled();
});

it('rechecks a saved clone and sends its exact catalog token', async () => {
  settings = { model: 'chatterbox', voice: clone, seconds: null };
  await mount();
  expect(chooser()?.value).toBe(clone);
  await click(generate);
  expect(start.mock.calls[0].slice(0, 4)).toEqual(['story', 'guest', 'voice',
    { prompt: text, provider: 'chatterbox', voiceId: clone }]);
});

it('drops old approvals while refreshing and blocks generation without changing the draft on withdrawal', async () => {
  settings = { model: 'chatterbox', voice: clone, seconds: null };
  await mount();
  let finish!: (v: Response) => void;
  permissions.mockReturnValueOnce(new Promise<Response>(res => { finish = res; }));
  await click('Refresh approved voices');
  expect(button(generate)?.disabled).toBe(true);
  await act(async () => finish(allowed([])));
  expect(host.textContent).toContain('This voice is no longer approved for this story.');
  await click(generate);
  expect(start).not.toHaveBeenCalled();
  expect(host.querySelector('textarea')?.value).toBe(text);
  expect(host.querySelectorAll('input')[1].value).toBe(clone);
});

it.each([{ id: 'other' }, { role: 'viewer' }, { effective: { voices: [id, id] } },
  { effective: { voices: [id, 'private/path'] } }])('ignores an invalid approval response %o', async change => {
  settings = { model: 'chatterbox', voice: clone, seconds: null };
  permissions.mockResolvedValueOnce(Response.json({ id: 'story', role: 'editor', effective: { voices: [id] }, ...change }));
  await mount();
  expect(host.textContent).toContain('Could not check approved voices.');
  expect(host.textContent).not.toContain('private/path');
  expect(button(generate)?.disabled).toBe(true);
  expect(chooser()).toBeNull();
});

it('discards a late approval from an earlier visit to the same story', async () => {
  settings = { model: 'chatterbox', voice: clone, seconds: null };
  let finish!: (v: Response) => void;
  permissions.mockReturnValueOnce(new Promise<Response>(res => { finish = res; })).mockResolvedValueOnce(allowed([]));
  await mount();
  await act(async () => open());
  await act(async () => finish(allowed()));
  expect(permissions).toHaveBeenCalledTimes(2);
  expect(button(generate)?.disabled).toBe(true);
  expect(host.textContent).toContain('This voice is no longer approved for this story.');
});

it('never sends an approved clone to another provider', async () => {
  settings = { model: 'local', voice: clone, seconds: null };
  await mount();
  expect(chooser()?.value).toBe(clone);
  await click(generate);
  expect(button(generate)?.disabled).toBe(true);
  expect(start).not.toHaveBeenCalled();
});

it('checks approvals again after a denied clone request without resubmitting', async () => {
  settings = { model: 'chatterbox', voice: clone, seconds: null };
  start.mockRejectedValue(new Error('Check your access to this project.'));
  await mount();
  permissions.mockResolvedValueOnce(allowed([]));
  await click(generate);
  expect(permissions).toHaveBeenCalledTimes(2);
  expect(start).toHaveBeenCalledOnce();
  expect(button(generate)?.disabled).toBe(true);
  expect(host.textContent).toContain('This voice is no longer approved for this story.');
});

it('reports a restart without automatically resubmitting or changing the timeline or draft', async () => {
  await mount();
  await click(generate);
  update(running);
  const value = host.querySelector('textarea')!.value;
  const interrupted = { ...queued, status: 'error', error: 'Generation interrupted by a service restart.' };
  await act(async () => resolve(interrupted));
  expect(host.textContent).toContain('Generation interrupted by a service restart. Your draft is unchanged.');
  expect(start).toHaveBeenCalledTimes(1);
  expect(cancel).not.toHaveBeenCalled();
  expect(button(generate)?.disabled).toBe(false);
  expect(host.querySelector('textarea')!.value).toBe(value);
  expect(projects.getState().project.clips).toEqual([]);
});

it('shows the requester’s current wait count and only known generation phases', async () => {
  await mount();
  await click(generate);
  const position = (n: number) => ({ ...queued, queue_position: n });
  const phase = (message: string) => ({ ...running, message, queue_position: 0 });
  update(position(2));
  expect(host.textContent).toContain('Queued · Dialogue · 2 of your requests ahead');
  update(position(1));
  expect(host.textContent).toContain('Queued · Dialogue · 1 of your requests ahead');
  update(position(0));
  expect(host.textContent).toContain('Queued · Dialogue');
  expect(host.textContent).not.toContain('of your requests ahead');
  for (const [message, label] of [
    ['waiting for the GPU', 'Waiting for the GPU'], ['loading model', 'Loading model'],
    ['generating', 'Generating'], ['private path', 'Generating'], ['saving', 'Saving'],
  ]) {
    update(phase(message));
    expect(host.textContent).toContain(label + ' · Dialogue');
    expect(host.textContent).not.toContain('private path');
    expect(host.textContent).not.toContain('of your requests ahead');
  }
  await act(async () => resolve(done));
  expect(host.textContent).toContain('Private take ready.');
  expect(start).toHaveBeenCalledOnce();
  expect(cancel).not.toHaveBeenCalled();
});
