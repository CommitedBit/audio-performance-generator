// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from '../api/accounts';
import { onAccessPaused, pausePlayback, resetAccountScope } from '../api/accountScope';
import { listTakes, previewTake, TakeError, type TakePage } from '../api/privateTakes';
import projects from '../store/useProjectStore';
import PrivateDrafts from './PrivateDrafts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../api/privateTakes', async original => ({
  ...await original<typeof import('../api/privateTakes')>(),
  listTakes: vi.fn(), previewTake: vi.fn(),
}));
const start = vi.fn();
vi.mock('../api/projectJobs', () => ({ startTake: () => start() }));

const stopNode = vi.fn();
const playNode = vi.fn();
const close = vi.fn(async () => {});
const decode = vi.fn(async () => ({}));
const nodes: { onended: (() => void) | null }[] = [];
class Context {
  resume = async () => {};
  close = close;
  decodeAudioData = decode;
  createBufferSource() {
    const node = { connect: vi.fn(), disconnect: vi.fn(), start: playNode, stop: stopNode, onended: null };
    nodes.push(node);
    return node;
  }
}

let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
const list = vi.mocked(listTakes);
const load = vi.mocked(previewTake);
const editor = { id: 'author', name: 'Editor', kind: 'guest', admin: false };
const song = { audioId: 'song', kind: 'music', duration: 2.35, finishedAt: 1800000000 } as const;
const page: TakePage = { takes: [song, { ...song, audioId: 'line', kind: 'speech' }], next: null };
const area = () => host.querySelector<HTMLElement>('[aria-label="Private takes"]')!;
const buttons = (name: string) => [...area().querySelectorAll('button')].filter(b => b.textContent === name);
const click = (name: string, i = 0) => act(async () => buttons(name)[i].click());
const mount = () => act(async () => root.render(<PrivateDrafts />));
const status = () => area().textContent!;
const blob = () => new Blob(['take'], { type: 'audio/wav' });

function open(id = 'harbor', role: 'editor' | 'owner' | 'viewer' = 'editor') {
  const project = { ...projects.getInitialState().project, id, tracks: [] };
  projects.setState({ project, server: { id, accountId: editor.id, role, clean: project, revision: 1, etag: 'a' } });
}

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  nodes.length = 0;
  vi.clearAllMocks();
  vi.stubGlobal('AudioContext', Context);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/session')) return Response.json(editor);
    if (url.endsWith('/models')) return Response.json({
      providers: [{ id: 'a', capability: 'voice', available: true, remote: false, voices: [], params: [] }],
      defaults: { voice: 'a' },
    });
    return Response.json({ drafts: [{ id: 'one', revision: 3, text: 'New words',
      settings: { model: '', voice: '', seconds: null } }] });
  }));
  list.mockReset().mockResolvedValue(page);
  load.mockReset().mockImplementation(async () => blob());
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

it('reopens the requester’s takes, fetches only on click and keeps newer words and timeline untouched', async () => {
  const original = projects.getState().project;
  await mount();
  expect(list).toHaveBeenCalledOnce();
  expect(list.mock.calls[0].slice(0, 2)).toEqual(['harbor', 'author']);
  expect(status()).toContain('Music');
  expect(status()).toContain('Dialogue');
  expect(status()).toContain('2.35');
  expect(area().querySelector('time')?.dateTime).toBe(new Date(song.finishedAt * 1000).toISOString());
  expect(load).not.toHaveBeenCalled();
  await click('Preview');
  expect(load.mock.calls[0].slice(0, 3)).toEqual(['harbor', 'author', 'song']);
  expect(playNode).toHaveBeenCalledOnce();
  expect(status()).toContain('Playing');
  await click('Stop preview');
  expect(stopNode).toHaveBeenCalledOnce();
  expect(buttons('Preview')).toHaveLength(2);
  await click('Preview');
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => nodes.at(-1)!.onended!());
  expect(buttons('Stop preview')).toHaveLength(0);
  expect(start).not.toHaveBeenCalled();
  expect(projects.getState().project).toBe(original);
  expect(host.querySelector('textarea')?.value).toBe('New words');
});

it('loads older takes with the returned cursor and can return to the latest', async () => {
  list.mockResolvedValueOnce({ takes: [song], next: 'song' });
  await mount();
  await click('Older takes');
  expect(list.mock.calls[1][3]).toBe('song');
  await click('Newer takes');
  expect(list.mock.calls[2][3]).toBeUndefined();
  expect(load).not.toHaveBeenCalled();
});

it('shows an empty state then discovers a late result on refresh without starting work', async () => {
  list.mockResolvedValueOnce({ takes: [], next: null });
  await mount();
  expect(status()).toContain('No private takes');
  await click('Refresh takes');
  expect(buttons('Preview')).toHaveLength(2);
  expect(start).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
});

it('checks for a newly completed take without auto-playing or clearing the draft', async () => {
  list.mockResolvedValueOnce({ takes: [], next: null });
  start.mockResolvedValue({ status: 'done' });
  await mount();
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === 'Generate private take')!.click());
  expect(list).toHaveBeenCalledTimes(2);
  expect(buttons('Preview')).toHaveLength(2);
  expect(load).not.toHaveBeenCalled();
  expect(host.querySelector('textarea')?.value).toBe('New words');
});

it('pauses the timeline before preview and defers discovery of a new take until listening ends', async () => {
  start.mockResolvedValue({ status: 'done' });
  await mount();
  const pause = vi.fn();
  const off = onAccessPaused(pause);
  try {
    await click('Preview');
    expect(pause).toHaveBeenCalledOnce();
    expect(pause.mock.invocationCallOrder[0]).toBeLessThan(playNode.mock.invocationCallOrder[0]);
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === 'Generate private take')!.click());
    expect(list).toHaveBeenCalledOnce();
    expect(stopNode).not.toHaveBeenCalled();
    await click('Stop preview');
    expect(list).toHaveBeenCalledTimes(2);
    expect(playNode).toHaveBeenCalledOnce();
  } finally {
    off();
  }
});

it('never publishes a late page after a refresh in the same visit', async () => {
  let release!: (page: TakePage) => void;
  list.mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce({ takes: [], next: null });
  await mount();
  const signal = list.mock.calls[0][2];
  await click('Refresh takes');
  expect(signal.aborted).toBe(true);
  await act(async () => release(page));
  expect(status()).toContain('No private takes');
  expect(buttons('Preview')).toHaveLength(0);
});

it.each(['switch', 'reopen', 'leave', 'viewer', 'account', 'pause', 'timeline', 'refresh', 'hidden'])(
  'ends preview on %s', async action => {
    open('harbor', 'owner');
    await mount();
    await click('Preview');
    expect(playNode).toHaveBeenCalledOnce();
    await act(async () => {
      if (action === 'switch') open('jetty');
      if (action === 'reopen') open('harbor', 'owner');
      if (action === 'leave') root.render(null);
      if (action === 'viewer') open('harbor', 'viewer');
      if (action === 'account') resetAccountScope();
      if (action === 'pause') pausePlayback();
      if (action === 'timeline') projects.getState().setPlaying(true);
      if (action === 'refresh') buttons('Refresh takes')[0].click();
      if (action === 'hidden') {
        vi.spyOn(document, 'hidden', 'get').mockReturnValueOnce(true);
        document.dispatchEvent(new Event('visibilitychange'));
        vi.restoreAllMocks();
      }
    });
    expect(stopNode).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    if (action === 'viewer') expect(area()).toBeNull();
    if (action === 'switch') expect(list.mock.calls.at(-1)?.[0]).toBe('jetty');
    if (action === 'refresh') expect(list).toHaveBeenCalledTimes(2);
  });

it('ignores a late page from a previous visit to the same story', async () => {
  let release!: (page: TakePage) => void;
  list.mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce({ takes: [], next: null });
  await mount();
  const signal = list.mock.calls[0][2];
  await act(async () => open());
  expect(signal.aborted).toBe(true);
  await act(async () => release(page));
  expect(status()).toContain('No private takes');
  expect(buttons('Preview')).toHaveLength(0);
});

it('cancels a held download on another selection without stopping the replacement', async () => {
  let release!: (value: Blob) => void;
  load.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await mount();
  await click('Preview');
  expect(status()).toContain('Loading');
  await click('Preview');
  expect(load.mock.calls[0][3].aborted).toBe(true);
  expect(load.mock.calls[1][2]).toBe('line');
  await act(async () => release(blob()));
  expect(playNode).toHaveBeenCalledOnce();
  expect(status()).toContain('Playing');
  expect(buttons('Stop preview')).toHaveLength(1);
});

it('hides previously listed items when access ends before a replay', async () => {
  await mount();
  await click('Preview');
  await click('Stop preview');
  load.mockRejectedValueOnce(new TakeError('access'));
  await click('Preview');
  expect(buttons('Preview')).toHaveLength(0);
  expect(status()).toContain('Check your access');
  expect(playNode).toHaveBeenCalledOnce();
});

it('does not show a stale list or server details on a failed refresh', async () => {
  await mount();
  list.mockRejectedValueOnce(new Error('private path'));
  await click('Refresh takes');
  expect(buttons('Preview')).toHaveLength(0);
  expect(status()).not.toContain('private path');
  expect(status()).toContain('unavailable');
  await click('Refresh takes');
  expect(buttons('Preview')).toHaveLength(2);
});

it('reports damaged audio safely and retries with a fresh authorization', async () => {
  await mount();
  load.mockRejectedValueOnce(new TakeError('damaged'));
  await click('Preview');
  expect(status()).toContain('damaged');
  expect(playNode).not.toHaveBeenCalled();
  await click('Preview');
  expect(playNode).toHaveBeenCalledOnce();
  expect(status()).not.toContain('damaged');
});
