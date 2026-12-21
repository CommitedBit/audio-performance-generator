// @vitest-environment jsdom
//
// The panel has to be rendered and unmounted, so this file has a DOM. The
// client behaviour it relies on is tested in plain Node in client.test.ts.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { set } from 'idb-keyval';
import { resetAccountScope } from '../api/accountScope';
import * as api from '../api/client';
import type { JobInfo, ModelsResponse } from '../api/client';
import useProjectStore from '../store/useProjectStore';
import GenerationPanel from './GenerationPanel';

// jsdom has no IndexedDB. Where the audio is cached is not under test here,
// only what the panel does when caching it fails.
vi.mock('idb-keyval', () => ({ get: vi.fn(), set: vi.fn(async () => {}) }));

// Tells React it is under test, so it flushes work inside act() and does not
// warn about updates made there.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MODELS: ModelsResponse = {
  device: 'cuda',
  providers: [
    {
      id: 'ace-step',
      name: 'ACE-Step',
      capability: 'music',
      license: 'Apache-2.0',
      requires_gpu: true,
      remote: false,
      description: '',
      available: true,
      unavailable_reason: '',
      loaded: true,
      voices: [],
      params: [],
    },
  ],
  defaults: { voice: null, music: 'ace-step', sfx: null },
};

const QUEUED: JobInfo = {
  id: 'music:j1',
  kind: 'music',
  status: 'queued',
  progress: 0,
  message: '',
  audio_id: null,
  audio_url: null,
  error: null,
  queue_position: 1,
  meta: {},
};

const JOB_URL = '/api/v1/jobs/music:j1';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
}

/** A server whose music job stays pending; records each request as "METHOD url". */
function queuedServer(
  status: 'queued' | 'running' = 'queued',
  cancel: () => Response | Promise<Response> = () => json({ ...QUEUED, status: 'cancelled' }),
): string[] {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    // A real fetch never sends a request whose signal has already aborted.
    if (init.signal?.aborted) throw init.signal.reason;
    const call = `${init.method ?? 'GET'} ${String(input)}`;
    calls.push(call);
    if (call === 'GET /api/v1/models') return json(MODELS);
    if (init.method === 'DELETE') return cancel();
    return json({ ...QUEUED, status }); // the POST, and every poll
  });
  return calls;
}

/** A server whose music job is done as soon as it is submitted. */
function doneServer(audio?: Response, duration = 12.5) {
  const done: JobInfo = {
    ...QUEUED,
    status: 'done',
    progress: 1,
    queue_position: null,
    audio_id: 'a1',
    audio_url: '/v1/audio/a1',
    meta: { duration },
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = `${init.method ?? 'GET'} ${String(input)}`;
    if (call === 'GET /api/v1/models') return json(MODELS);
    // A string body, not a Blob: Node's Response reads a Blob through .stream(),
    // which jsdom 30's Blob lacks. Browsers' Blobs have it, and the app only
    // ever receives Blobs from fetch, so this is a fixture concern alone.
    if (call === 'GET /api/v1/audio/a1') return audio ?? new Response('RIFF');
    return json(done);
  });
}

function byText<T extends HTMLElement>(host: HTMLElement, selector: string, text: string): T {
  const el = [...host.querySelectorAll<T>(selector)].find(e => e.textContent?.trim() === text);
  if (!el) throw new Error(`no ${selector} reading "${text}"`);
  return el;
}

/** Type into a React-controlled field: React only sees a value set through the prototype's setter. */
function typeInto(field: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Render the panel, wait for its model list, and ask for music. */
async function generateMusic(prompt: string, twice = false) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  await act(async () => root.render(<GenerationPanel />));
  await act(() => vi.advanceTimersByTimeAsync(0)); // the model list arrives

  await act(async () => byText<HTMLButtonElement>(host, 'button', 'Music').click());
  await act(async () => typeInto(host.querySelector('textarea')!, prompt));
  const generate = byText<HTMLButtonElement>(host, 'button', 'Generate Music');
  await act(async () => {
    generate.click();
    if (twice) generate.click();
  });
  return { host, root };
}

const initialStore = useProjectStore.getState();

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(set).mockReset();
  document.body.innerHTML = '';
  useProjectStore.setState(initialStore, true);
});

describe('GenerationPanel', () => {
  it('detaches from a queued job on unmount without cancelling it', async () => {
    vi.useFakeTimers();
    const calls = queuedServer();
    const { host, root } = await generateMusic('rain on a tin roof');
    await act(() => vi.advanceTimersByTimeAsync(600)); // submitted, one poll done
    expect(calls).toContain('POST /api/v1/audio/music');
    expect(host.textContent).toContain('queued behind 1');

    expect(calls.at(-1)).toBe(`GET ${JOB_URL}`);
    const before = [...calls];
    act(() => root.unmount());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toEqual(before);
  });

  it.each([
    ['queued', 'confirmed', 'Queued generation cancelled.'],
    ['queued', 'running', 'Cannot cancel. Generation is already running or finished.'],
    ['running', 'conflict', 'Cannot cancel. Generation is already running or finished.'],
    ['queued', 'unavailable', 'Cancellation unconfirmed. Generation may continue.'],
    ['queued', 'mismatch', 'Cancellation unconfirmed. Generation may continue.'],
  ] as const)('sends one explicit DELETE for %s work and reports %s', async (state, outcome, message) => {
    vi.useFakeTimers();
    const calls = queuedServer(state, () => {
      if (outcome === 'running') return json({ ...QUEUED, status: 'running' });
      if (outcome === 'conflict') return new Response('private detail', { status: 409 });
      if (outcome === 'unavailable') throw new Error('private detail');
      return json({ ...QUEUED, id: outcome === 'mismatch' ? 'other' : QUEUED.id, status: 'cancelled' });
    });
    const { host, root } = await generateMusic('my prompt');
    await act(() => vi.advanceTimersByTimeAsync(600));
    const button = byText<HTMLButtonElement>(host, 'button', 'Cancel');
    await act(async () => { button.click(); button.click(); });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(calls.filter(c => c.endsWith(JOB_URL))).toEqual([`GET ${JOB_URL}`, `DELETE ${JOB_URL}`]);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(message);
    expect(host.textContent).not.toContain('private detail');
    expect(host.querySelector('textarea')!.value).toBe('my prompt');
    expect(byText<HTMLButtonElement>(host, 'button', 'Generate Music').disabled).toBe(false);
    expect(useProjectStore.getState().project.clips).toEqual([]);
    act(() => root.unmount());
  });

  it('keeps one cancellable request through a repeated Generate click', async () => {
    vi.useFakeTimers();
    const calls = queuedServer();
    const { host, root } = await generateMusic('one request', true);
    await act(async () => byText<HTMLButtonElement>(host, 'button', 'Cancel').click());
    await act(() => vi.advanceTimersByTimeAsync(2000));
    act(() => root.unmount());
    expect(calls.filter(c => c.startsWith('POST '))).toEqual(['POST /api/v1/audio/music']);
    expect(calls.filter(c => c.endsWith(JOB_URL))).toEqual([`DELETE ${JOB_URL}`]);
  });

  it.each(['account', 'reopened project'])('ignores a stale Cancel click on a changed %s', async change => {
    vi.useFakeTimers();
    const calls = queuedServer();
    const { host, root } = await generateMusic('my prompt');
    const button = byText<HTMLButtonElement>(host, 'button', 'Cancel');
    act(() => {
      if (change === 'account') resetAccountScope();
      else useProjectStore.setState(({ project }) => ({ project: { ...project, tracks: [...project.tracks] } }));
      button.click();
    });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(calls.filter(c => c.endsWith(JOB_URL))).toEqual([]);
    expect(host.textContent).not.toContain('cancelled');
    act(() => root.unmount());
  });

  it('ignores late generation and DELETE replies after Cancel and a fresh submission', async () => {
    vi.useFakeTimers();
    let release!: (r: Response) => void;
    const calls = queuedServer('queued', () => new Promise(resolve => { release = resolve; }));
    let finish!: () => void;
    const generate = vi.spyOn(api, 'generateAudio').mockImplementationOnce((_kind, _opts, _signal, update) => {
      update?.(QUEUED);
      return new Promise(resolve => {
        finish = () => resolve({ job: { ...QUEUED, status: 'done', audio_id: 'old', meta: { duration: 3 } }, blob: new Blob() });
      });
    });
    const { host, root } = await generateMusic('first');
    await act(async () => byText<HTMLButtonElement>(host, 'button', 'Cancel').click());
    expect(generate.mock.calls[0][2]?.aborted).toBe(true);
    expect(calls.filter(c => c.endsWith(JOB_URL))).toEqual([`DELETE ${JOB_URL}`]);
    await act(async () => typeInto(host.querySelector('textarea')!, 'fresh'));
    await act(async () => byText<HTMLButtonElement>(host, 'button', 'Generate Music').click());
    await act(async () => {
      finish();
      release(json({ ...QUEUED, status: 'cancelled' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(set).not.toHaveBeenCalled();
    expect(useProjectStore.getState().project.clips).toEqual([]);
    expect(host.textContent).toContain('queued behind 1');
    expect(host.textContent).not.toContain('cancelled');
    expect(host.querySelector('textarea')!.value).toBe('fresh');
    expect(host.querySelector('textarea')!.disabled).toBe(true);
    act(() => root.unmount());
    expect(generate.mock.calls[1][2]?.aborted).toBe(true);
  });

  // A finished job can still be in flight when the editor is left. Its
  // completion must not append a clip to the next visit's shared project.
  it.each(['download', 'cache', 'read', 'decode'])('abandons a late %s after unmount', async stage => {
    vi.useFakeTimers();
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const steps: string[] = [];
    const step = async (name: string) => {
      steps.push(name);
      if (stage === name) await held;
    };
    const audio = new Response('RIFF');
    vi.spyOn(audio, 'blob').mockImplementation(async () => {
      await step('download');
      return Object.assign(new Blob(), {
        arrayBuffer: async () => {
          await step('read');
          return new ArrayBuffer(8);
        },
      });
    });
    vi.mocked(set).mockImplementationOnce(() => step('cache'));
    const close = vi.fn();
    vi.stubGlobal('AudioContext', class {
      close = close;
      async decodeAudioData() {
        await step('decode');
        return { duration: 4 };
      }
    });
    doneServer(audio, 0); // no measured duration, so the panel must decode it
    const old = await generateMusic('old prompt');
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(steps.at(-1)).toBe(stage);
    act(() => old.root.unmount());

    doneServer();
    const fresh = await generateMusic('fresh prompt');
    await act(() => vi.advanceTimersByTimeAsync(0));
    const before = useProjectStore.getState().project.clips;
    expect(before).toMatchObject([{ label: 'fresh prompt', duration: 12.5 }]);
    const writes = vi.mocked(set).mock.calls.length;
    const started = [...steps];
    release();
    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => fresh.root.unmount());

    expect(set).toHaveBeenCalledTimes(writes);
    expect(steps).toEqual(started);
    expect(useProjectStore.getState().project.clips).toBe(before);
    if (stage === 'decode') expect(close).toHaveBeenCalledOnce();
  });

  it('stops polling the old project and clears its job status on replacement', async () => {
    vi.useFakeTimers();
    const calls = queuedServer();
    const { host, root } = await generateMusic('pending music');
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(host.textContent).toContain('queued');

    act(() => useProjectStore.setState(({ project }) => ({
      project: { ...project, tracks: project.tracks.map(t => ({ ...t })) },
    })));
    await act(() => vi.advanceTimersByTimeAsync(1000));

    expect(calls.filter(c => c.endsWith(JOB_URL))).toEqual([]);
    expect(host.textContent).not.toContain('queued');
    expect(host.querySelector('textarea')!.disabled).toBe(false);
    act(() => root.unmount());
  });

  it.each(['success', 'failure'])('abandons a settled API %s before the panel resumes', async outcome => {
    vi.useFakeTimers();
    doneServer();
    let settle!: () => void;
    const pending = new Promise<Awaited<ReturnType<typeof api.generateAudio>>>((resolve, reject) => {
      settle = () => outcome === 'success'
        ? resolve({ job: { ...QUEUED, status: 'done', audio_id: 'a1', meta: { duration: 2 } }, blob: new Blob() })
        : reject(new Error('old request failed'));
    });
    const generate = vi.spyOn(api, 'generateAudio').mockReturnValueOnce(pending);
    const { root, host } = await generateMusic('old prompt');
    generate.mockRestore();
    const { project } = useProjectStore.getState();
    const next = { ...project, tracks: project.tracks.map(t => ({ ...t })) };
    // Resume the panel after the store changes but before React commits.
    await act(async () => {
      settle();
      useProjectStore.setState({ project: next });
      await Promise.resolve();
    });
    const error = host.querySelector('.error')?.textContent;
    act(() => root.unmount());
    expect(error).toBeUndefined();
    expect(set).not.toHaveBeenCalled();
    expect(useProjectStore.getState().project).toBe(next);
  });

  // Edits keep the original tracks. Opening another copy can reuse every
  // id, including the project id, while replacing the tracks themselves.
  it.each(['edit', 'different project', 'reopened project'])('handles a pending clip during a project change (%s)', async change => {
    vi.useFakeTimers();
    doneServer();
    let release!: () => void;
    vi.mocked(set).mockImplementationOnce(() => new Promise<void>(resolve => (release = resolve)));
    const { root } = await generateMusic('under the rain');
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(set).toHaveBeenCalledOnce();

    act(() => {
      const store = useProjectStore.getState();
      const { project } = store;
      if (change === 'edit') {
        store.addClip('track-music', 'first', 3);
        store.moveClip(useProjectStore.getState().project.clips[0].id, 2);
      } else {
        const next = change === 'different project'
          ? { ...project, id: 'second' }
          : { ...project, tracks: project.tracks.map(t => ({ ...t })) };
        useProjectStore.setState({ project: next });
      }
    });
    const before = useProjectStore.getState().project;
    release();
    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => root.unmount());

    const current = useProjectStore.getState().project;
    if (change === 'edit') {
      expect(current.clips).toMatchObject([{ start: 2 }, { start: 5, label: 'under the rain' }]);
    } else {
      expect(current).toBe(before);
    }
  });

  // The clip used to carry only its IndexedDB key. Once the browser evicted
  // that, nothing said where else the audio was, and the clip could never
  // play again although the server still had it.
  it('adds the audio as a clip that knows its server id, its prompt and its full length', async () => {
    vi.useFakeTimers();
    doneServer();

    const { root } = await generateMusic('  rain on a tin roof ');
    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => root.unmount());

    const { clips } = useProjectStore.getState().project;
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({
      trackId: 'track-music',
      audioId: 'a1',
      label: 'rain on a tin roof',
      offset: 0,
      duration: 12.5,
      sourceDuration: 12.5,
    });
  });

  it('never puts a late cache result in the next account’s editor', async () => {
    vi.useFakeTimers();
    doneServer();
    let finish!: () => void;
    vi.mocked(set).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const { root } = await generateMusic('private prompt');
    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => root.unmount());

    useProjectStore.setState(initialStore, true);
    finish();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(useProjectStore.getState().project.clips).toHaveLength(0);
  });

  // IndexedDB full, or not there at all: the panel showed the error and made
  // no clip, throwing away the GPU's work although the server had kept the
  // audio and the clip could be played from there.
  it('still adds the clip when caching its audio in this browser fails', async () => {
    vi.useFakeTimers();
    doneServer();
    vi.mocked(set).mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'));

    const { host, root } = await generateMusic('rain on a tin roof');
    await act(() => vi.advanceTimersByTimeAsync(0));
    const error = host.querySelector('.error')?.textContent;
    act(() => root.unmount());

    expect(error).toBeUndefined();
    const { clips } = useProjectStore.getState().project;
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({ audioId: 'a1', duration: 12.5 });
  });
});
