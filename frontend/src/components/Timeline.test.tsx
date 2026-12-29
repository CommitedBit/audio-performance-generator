// @vitest-environment jsdom
//
// The wiring between the Timeline and the engine and trim math, which have
// their own tests in plain Node: what Play, Stop, leaving the editor and a
// drag on a trim handle actually do.
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'idb-keyval';
import useProjectStore from '../store/useProjectStore';
import type { Clip } from '../types/timeline';
import { accountSignal, pausePlayback, resetAccountScope } from '../api/accountScope';
import { AudioEngine } from '../engine/AudioEngine';
import Timeline from './Timeline';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no IndexedDB. Each test says what the cache holds.
vi.mock('idb-keyval', () => ({ get: vi.fn(), set: vi.fn(async () => {}) }));

// -- a fake Web Audio graph, just enough to play through -------------------------

/** Every source made in the current test, oldest first. */
let sources: FakeSource[] = [];
/** Every context made in this file. Not reset: the engine is the page's. */
let contextsMade = 0;
/** Every resume() of any context in this file. Not reset either, for the same reason. */
let resumes = 0;

class FakeNode {
  connect<T>(node: T): T {
    return node;
  }
  disconnect() {}
}

class FakeSource extends FakeNode {
  buffer: unknown = null;
  onended: (() => void) | null = null;
  started = false;
  stopped = false;
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
    queueMicrotask(() => this.onended?.());
  }
}

class FakeContext {
  currentTime = 0;
  sampleRate = 48000;
  destination = new FakeNode();
  constructor() {
    contextsMade += 1;
  }
  async resume() {
    resumes += 1;
  }
  async decodeAudioData() {
    return { duration: 10 };
  }
  createBufferSource() {
    const s = new FakeSource();
    sources.push(s);
    return s;
  }
  createGain() {
    const param = { setValueAtTime() {}, linearRampToValueAtTime() {} };
    return Object.assign(new FakeNode(), { gain: param });
  }
}

/** Cached audio. jsdom's Blob has no arrayBuffer(), which is all the engine asks of it. */
const AUDIO = { arrayBuffer: async () => new ArrayBuffer(8) } as unknown as Blob;

// -----------------------------------------------------------------------------

const initialStore = useProjectStore.getState();

function clip(extra: Partial<Clip> = {}): Clip {
  return {
    id: 'c1',
    trackId: 'track-voice',
    blobId: 'b1',
    label: 'Who goes there?',
    start: 2,
    offset: 0,
    duration: 4,
    sourceDuration: 4,
    ...extra,
  };
}

function withClips(...clips: Clip[]) {
  useProjectStore.setState(s => ({ project: { ...s.project, clips } }));
}

const storedClip = () => useProjectStore.getState().project.clips[0];

// The engine is the page's, shared by every test here, so each Timeline is
// unmounted afterwards: that stops anything a test left playing.
let roots: Root[] = [];

async function renderTimeline() {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(<Timeline />));
  return { host, root };
}

function button(host: HTMLElement, text: string): HTMLButtonElement {
  const el = [...host.querySelectorAll('button')].find(b => b.textContent === text);
  if (!el) throw new Error(`no "${text}" button`);
  return el;
}

/** Click a button, then let the engine get as far as it can: loading, decoding, scheduling. */
async function click(host: HTMLElement, text: string) {
  await act(async () => {
    button(host, text).click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

function pointer(type: string, clientX: number, pointerId = 1, target: EventTarget = document) {
  act(() => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId, isPrimary: true }));
  });
}

/** Drag sideways from x=500, stopping short of letting go. */
function dragBy(handle: Element, dx: number) {
  pointer('pointerdown', 500, 1, handle);
  pointer('pointermove', 500 + dx);
}

beforeEach(() => {
  sources = [];
  vi.stubGlobal('AudioContext', FakeContext);
  vi.mocked(get).mockResolvedValue(AUDIO);
});

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  roots = [];
  vi.unstubAllGlobals();
  vi.mocked(get).mockReset();
  document.body.innerHTML = '';
  useProjectStore.setState(initialStore, true);
});

describe('Timeline playback', () => {
  it('identifies a missing server clip and retries the whole mix after repair', async () => {
    const voice = clip({ blobId: 'cached-voice' });
    const music = clip({
      id: 'c2', trackId: 'track-music', start: 3.25, label: 'Midnight piano',
      blobId: 'missing-music', audioId: 'piano',
    });
    withClips(voice, music);
    vi.mocked(get).mockResolvedValueOnce(AUDIO).mockResolvedValue(undefined);
    let repaired = false;
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requests.push(url);
      return repaired ? { ok: true, blob: async () => AUDIO } : { ok: false, status: 404, statusText: 'Not Found' };
    });
    const { host } = await renderTimeline();

    await click(host, 'Play');
    expect(sources).toHaveLength(0);
    expect(button(host, 'Play').disabled).toBe(false);
    const message = host.querySelector('.error')?.textContent;
    expect(message).toContain('HTTP 404');
    expect(message).toContain('Midnight piano');
    expect(message).toContain('Music at 3.25s');
    expect(message).not.toContain('Who goes there?');
    expect(message).toMatch(/restore/i);
    expect(message).toContain('Play');
    expect(useProjectStore.getState().project.clips).toEqual([voice, music]);

    repaired = true;
    await click(host, 'Play');
    expect(requests).toEqual(['/api/v1/audio/piano', '/api/v1/audio/piano']);
    expect(host.querySelector('.error')).toBeNull();
    expect(sources.map(s => s.started)).toEqual([true, true]);
  });

  it('locates unlabeled missing audio without suggesting a nonexistent server copy', async () => {
    withClips(clip({ label: undefined, blobId: 'missing-local-only', start: 0.1 + 0.2 }));
    vi.mocked(get).mockResolvedValue(undefined);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { host } = await renderTimeline();

    await click(host, 'Play');
    const message = host.querySelector('.error')?.textContent;
    expect(message).toContain('audio missing');
    expect(message).toContain('Voice at 0.3s');
    expect(message).not.toMatch(/restore[^.]*server|server[^.]*restore/i);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the Server page guidance for unauthorized audio without claiming it needs restoring', async () => {
    withClips(clip({ blobId: 'unauthorized-voice', audioId: 'private' }));
    vi.mocked(get).mockResolvedValue(undefined);
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 401, statusText: 'Unauthorized' }));
    const { host } = await renderTimeline();

    await click(host, 'Play');
    const message = host.querySelector('.error')?.textContent;
    expect(message).toContain('HTTP 401');
    expect(message).toContain('Server page');
    expect(message).toContain('Voice at 2s');
    expect(message).not.toMatch(/404|restore/i);
  });

  it('keeps a long prompt from burying the recovery advice in the alert', async () => {
    const label = 'Rain ' + 'over water '.repeat(100);
    withClips(clip({ label, blobId: 'long-label', audioId: 'storm' }));
    vi.mocked(get).mockResolvedValue(undefined);
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 404, statusText: 'Not Found' }));
    const { host } = await renderTimeline();

    await click(host, 'Play');
    const message = host.querySelector('[role="alert"]')?.textContent;
    expect(message).toContain('Rain over water');
    expect(message).toContain('…');
    expect(message).toContain('Play');
    expect(message!.length).toBeLessThan(250);
  });

  // The playing flag was cleared by a timer armed after play() returned, so
  // when play() threw it stayed set: Play disabled until a reload, and the
  // error nowhere on screen.
  it('gives Play back and shows why when a clip cannot be played', async () => {
    vi.mocked(get).mockResolvedValue(undefined); // evicted, and no server copy
    // A blobId no other test plays. The engine is the page's and keeps what
    // it has decoded, so after any test that played b1 it would never look
    // in the emptied cache, and this passed or failed by test order.
    withClips(clip({ blobId: 'never-played' }));
    const { host } = await renderTimeline();

    await click(host, 'Play');

    expect(button(host, 'Play').disabled).toBe(false);
    expect(host.querySelector('.error')?.textContent).toContain('audio missing');
  });

  it('Stop aborts a stalled server fetch and Play immediately retries the clip', async () => {
    withClips(clip({ blobId: 'stalled', audioId: 'a1' }));
    vi.mocked(get).mockResolvedValue(undefined);
    const requests: RequestInit[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      requests.push(init);
      if (requests.length === 1) {
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      }
      return { ok: true, blob: async () => AUDIO };
    });
    const { host } = await renderTimeline();

    await click(host, 'Play');
    expect(requests).toHaveLength(1);
    await click(host, 'Stop');
    expect(requests[0].signal?.aborted).toBe(true);
    expect(button(host, 'Play').disabled).toBe(false);
    expect(host.querySelector('.error')).toBeNull();

    await click(host, 'Play');
    expect(requests).toHaveLength(2);
    expect(requests[1].signal?.aborted).toBe(false);
    expect(sources.map(s => s.started)).toEqual([true]);
    expect(host.querySelector('.error')).toBeNull();
  });

  // The sources were never kept, so nothing could stop them once started.
  it('Stop silences what Play started and gives Play back', async () => {
    withClips(clip(), clip({ id: 'c2', blobId: 'b2', start: 7 }));
    const { host } = await renderTimeline();

    await click(host, 'Play');
    expect(sources).toHaveLength(2);
    expect(sources.every(s => s.started)).toBe(true);
    expect(button(host, 'Play').disabled).toBe(true);

    await click(host, 'Stop');
    expect(sources.every(s => s.stopped)).toBe(true);
    expect(button(host, 'Play').disabled).toBe(false);
  });

  // The engine, and its AudioContext, used to be made per Timeline mount, so
  // every visit to the editor opened another context and none was closed.
  it('plays every visit to the editor through one AudioContext', async () => {
    withClips(clip());
    for (let visit = 0; visit < 3; visit++) {
      const { host, root } = await renderTimeline();
      await click(host, 'Play');
      act(() => root.unmount());
    }
    expect(contextsMade).toBe(1);
    expect(sources).toHaveLength(3);
  });

  it('stops playing when the editor is left', async () => {
    withClips(clip());
    const { host, root } = await renderTimeline();
    await click(host, 'Play');

    act(() => root.unmount());
    expect(sources.map(s => s.stopped)).toEqual([true]);
  });

  // Browsers only let a page resume audio during a user gesture, which ends
  // at the first await. Deferred past it, Play could be silent with no error.
  // Every Play, not just the first: a browser can suspend the context again
  // later (iOS Safari does on an interruption), and only a click resumes it.
  it('resumes the AudioContext inside every Play click itself', async () => {
    withClips(clip());
    const { host } = await renderTimeline();

    for (let press = 0; press < 2; press++) {
      // Counted from before the click: the context is the page's, and earlier
      // tests have resumed it already.
      const before = resumes;
      let resumedInClick = false;
      await act(async () => {
        button(host, 'Play').click();
        resumedInClick = resumes > before; // nothing awaited since the click
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(resumedInClick).toBe(true);
      await click(host, 'Stop');
    }
  });

  // The cache fallback was only tested inside loadClipAudio. The Timeline is
  // where it has to be wired in: with a loader that reads IndexedDB alone,
  // an evicted clip was "audio missing" for good.
  it('plays a clip whose cached copy is gone from the server copy', async () => {
    vi.mocked(get).mockResolvedValue(undefined);
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      return { ok: true, status: 200, statusText: 'OK', blob: async () => AUDIO } as unknown as Response;
    });
    // A blobId no other test plays, so the engine has not decoded it already.
    withClips(clip({ blobId: 'evicted', audioId: 'a1' }));
    const { host } = await renderTimeline();

    await click(host, 'Play');

    expect(asked).toEqual(['/api/v1/audio/a1']);
    expect(sources).toHaveLength(1);
    expect(sources[0].started).toBe(true);
    expect(host.querySelector('.error')).toBeNull();
  });
});

describe('Timeline gestures', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const frame = () => act(() => { vi.advanceTimersToNextFrame(); });
  const bounds = (el: HTMLElement) => [el.style.left, el.style.width];

  it.each([
    ['.clip', 100, '300px', '400px'],
    ['.left-handle', 100, '300px', '300px'],
    ['.right-handle', -100, '200px', '300px'],
  ] as const)('restores %s on pointercancel and ignores later releases', async (selector, dx, left, width) => {
    withClips(clip());
    const { host } = await renderTimeline();
    const el = host.querySelector<HTMLElement>('.clip')!;
    dragBy(host.querySelector(selector)!, dx);
    frame();
    expect(bounds(el)).toEqual([left, width]);
    pointer('pointercancel', 500 + dx);
    expect(bounds(el)).toEqual(['200px', '400px']);

    // The browser can reuse a cancelled pointer's id for the next gesture.
    for (const id of [2, 1]) {
      pointer('pointermove', 350, id);
      pointer('pointerup', 350, id);
    }
    frame();
    expect(bounds(el)).toEqual(['200px', '400px']);
    expect(storedClip()).toEqual(clip());
  });

  it('a pending preview cannot redraw a move after cancellation', async () => {
    withClips(clip());
    const { host } = await renderTimeline();
    const el = host.querySelector<HTMLElement>('.clip')!;
    dragBy(el, 100);
    pointer('pointercancel', 600);
    frame();
    expect(bounds(el)).toEqual(['200px', '400px']);
    expect(storedClip()).toEqual(clip());
  });

  it('only the initiating pointer can preview and commit a move', async () => {
    const second = clip({ id: 'c2', start: 8 });
    withClips(clip(), second);
    const { host } = await renderTimeline();
    const [el, other] = host.querySelectorAll<HTMLElement>('.clip');
    dragBy(el, 100);
    pointer('pointerdown', 500, 2, other.querySelector('.left-handle')!);
    pointer('pointermove', 700, 2);
    frame();
    expect(bounds(el)).toEqual(['300px', '400px']);
    expect(bounds(other)).toEqual(['800px', '400px']);
    pointer('pointerup', 700, 2);
    pointer('pointercancel', 700, 3);
    expect(storedClip()).toEqual(clip());

    pointer('pointermove', 650);
    pointer('pointerup', 650);
    frame();
    expect(bounds(el)).toEqual(['350px', '400px']);
    expect(useProjectStore.getState().project.clips).toEqual([clip({ start: 3.5 }), second]);
  });

  it('a new press with a reused pointer id abandons a missed release', async () => {
    withClips(clip());
    const { host } = await renderTimeline();
    dragBy(host.querySelector('.left-handle')!, 100);
    // Simulate the previous mouse-up happening outside the window.
    pointer('pointerdown', 800, 1, document.body);
    pointer('pointerup', 800);
    expect(storedClip()).toEqual(clip());
  });

  it('commits the release position even if the final move was coalesced', async () => {
    withClips(clip());
    const { host } = await renderTimeline();
    dragBy(host.querySelector('.clip')!, 100);
    pointer('pointerup', 625);
    expect(storedClip().start).toBe(3.25);
  });

  it.each(['blur', 'pagehide'])('window %s abandons a trim', async event => {
    withClips(clip());
    const { host } = await renderTimeline();
    const el = host.querySelector<HTMLElement>('.clip')!;
    dragBy(el.querySelector('.left-handle')!, 100);
    frame();
    act(() => { window.dispatchEvent(new Event(event)); });
    pointer('pointerup', 600);
    frame();
    expect(bounds(el)).toEqual(['200px', '400px']);
    expect(storedClip()).toEqual(clip());
  });

  it('losing pointer capture cancels without blocking the next edit', async () => {
    withClips(clip());
    const { host } = await renderTimeline();
    const el = host.querySelector<HTMLElement>('.clip')!;
    dragBy(el, 100);
    pointer('lostpointercapture', 600, 1, el);
    pointer('pointerup', 600);
    expect(storedClip()).toEqual(clip());

    dragBy(el, -500);
    pointer('pointerup', 0);
    expect(storedClip().start).toBe(0);
  });

  it('a pending gesture cannot overwrite a replacement clip with the same id', async () => {
    withClips(clip());
    const { host } = await renderTimeline();
    dragBy(host.querySelector('.left-handle')!, 100);
    const replacement = clip({ start: 8 });
    act(() => withClips(replacement));
    pointer('pointerup', 600);
    expect(storedClip()).toBe(replacement);
  });

  it('leaving the editor abandons the drag before the next pointerup', async () => {
    withClips(clip());
    const { host, root } = await renderTimeline();
    dragBy(host.querySelector('.clip')!, 100);
    act(() => root.unmount());
    pointer('pointerup', 600);
    frame();
    expect(storedClip()).toEqual(clip());
  });

  // 100 px is 1 s. The left edge used to stay put while offset moved, so the
  // clip's audio slid 1 s earlier in time instead of losing its first second.
  it('a left trim moves the start with the offset', async () => {
    withClips(clip({ start: 2, offset: 0, duration: 4 }));
    const { host } = await renderTimeline();
    const el = host.querySelector<HTMLElement>('.clip')!;

    dragBy(host.querySelector('.left-handle')!, 100);
    frame();
    // The edge follows the pointer during the drag, not just once it lands.
    expect([el.style.left, el.style.width]).toEqual(['300px', '300px']);

    pointer('pointerup', 600);
    expect(storedClip()).toMatchObject({ start: 3, offset: 1, duration: 3 });
  });

  it('does not round a fractional trim into a new edit on return to the original edge', async () => {
    const original = clip({ start: 0, offset: 0.1, duration: 0.2, sourceDuration: 0.3 });
    withClips(original);
    const { host } = await renderTimeline();
    dragBy(host.querySelector('.right-handle')!, -10);
    pointer('pointerup', 500);
    expect(storedClip()).toBe(original);
  });

  // The handles could only ever shrink a clip: a trim could not be undone.
  it('a right trim extends back out as far as the source goes', async () => {
    withClips(clip({ start: 0, offset: 0, duration: 2, sourceDuration: 5 }));
    const { host } = await renderTimeline();

    dragBy(host.querySelector('.right-handle')!, 1000);
    pointer('pointerup', 1500);

    expect(storedClip()).toMatchObject({ start: 0, offset: 0, duration: 5 });
  });

  it("shows the clip's label", async () => {
    withClips(clip());
    const { host } = await renderTimeline();
    expect(host.querySelector('.clip')?.textContent).toBe('Who goes there?');
  });
});

it('checks the server again before replaying even a previously decoded private clip', async () => {
  const accounts = await import('../api/accounts');
  const mode = vi.spyOn(accounts, 'currentSession', 'get')
    .mockReturnValue({ id: 'a', name: 'Ada', kind: 'full', admin: false });
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce({ ok: true, status: 200, blob: async () => AUDIO } as Response)
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', request);
  try {
    withClips(clip({ blobId: 'personal-cache', audioId: 'private' }));
    const { host } = await renderTimeline();
    await click(host, 'Play');
    expect(sources).toHaveLength(1);
    await click(host, 'Stop');
    await click(host, 'Play');
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/audio/private', '/api/v1/audio/private',
    ]);
    expect(sources).toHaveLength(1);
    expect(host.querySelector('.error')?.textContent).toContain('403');
  } finally {
    mode.mockRestore();
  }
});

describe('private playback while access changes', () => {
  beforeEach(async () => {
    const accounts = await import('../api/accounts');
    vi.spyOn(accounts, 'currentSession', 'get')
      .mockReturnValue({ id: 'a', name: 'Ada', kind: 'full', admin: false });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, blob: async () => AUDIO })));
    withClips(clip({ blobId: 'boundary', audioId: 'private' }));
  });

  afterEach(() => vi.restoreAllMocks());

  it('pauses for an access check without losing the draft or forcing a new sign-in', async () => {
    const { host } = await renderTimeline();
    const draft = useProjectStore.getState().project;
    const scope = accountSignal();
    await click(host, 'Play');
    const clear = vi.spyOn(AudioEngine.prototype, 'clearDecodedAudio');
    await act(async () => {
      pausePlayback();
      expect(sources[0].stopped).toBe(true);
    });
    expect(clear).toHaveBeenCalledOnce();
    expect(useProjectStore.getState().playing).toBe(false);
    expect(useProjectStore.getState().project).toBe(draft);
    expect(accountSignal()).toBe(scope);
    expect(scope.aborted).toBe(false);
    await click(host, 'Play');
    expect(sources[1].started).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('prevents a pending decode from starting while access is paused', async () => {
    let finish!: (audio: { duration: number }) => void;
    const decode = vi.spyOn(FakeContext.prototype, 'decodeAudioData')
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { host } = await renderTimeline();
    await click(host, 'Play');
    expect(decode).toHaveBeenCalledOnce();
    await act(async () => pausePlayback());
    expect(useProjectStore.getState().playing).toBe(false);
    await act(async () => finish({ duration: 10 }));
    expect(sources).toHaveLength(0);
    expect(host.querySelector('.error')).toBeNull();
  });

  it('silences scheduled sources immediately and leaves the new playing flag alone', async () => {
    const { host } = await renderTimeline();
    await click(host, 'Play');
    expect(sources[0].started).toBe(true);
    await act(async () => {
      resetAccountScope();
      expect(sources[0].stopped).toBe(true);
      // A new editor can start before the old play promise settles.
      useProjectStore.getState().setPlaying(true);
    });
    expect(useProjectStore.getState().playing).toBe(true);
  });

  it('keeps late failures out of the old editor while it is being replaced', async () => {
    vi.spyOn(AudioEngine.prototype, 'play').mockImplementationOnce(async () => {
      resetAccountScope();
      throw new Error('private clip');
    });
    const { host } = await renderTimeline();
    await click(host, 'Play');
    expect(host.querySelector('.error')).toBeNull();
  });

  it('cannot stop a new playback from a stale editor or its cleanup', async () => {
    const { host, root } = await renderTimeline();
    await act(async () => {
      resetAccountScope();
      useProjectStore.getState().setPlaying(true);
    });
    const stop = vi.spyOn(AudioEngine.prototype, 'stop');
    await click(host, 'Stop');
    act(() => root.unmount());
    expect(stop).not.toHaveBeenCalled();
  });

  it('evicts decoded audio even if the editor has already been left', async () => {
    const { host, root } = await renderTimeline();
    await click(host, 'Play');
    expect(sources).toHaveLength(1);
    await act(async () => root.unmount());
    const clear = vi.spyOn(AudioEngine.prototype, 'clearDecodedAudio');
    resetAccountScope();
    expect(clear).toHaveBeenCalledOnce();
  });

  it('discards a delayed decode and blocks Play on the old editor before remount', async () => {
    let finish!: (audio: { duration: number }) => void;
    const decode = vi.spyOn(FakeContext.prototype, 'decodeAudioData')
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { host } = await renderTimeline();
    await click(host, 'Play');
    expect(decode).toHaveBeenCalledOnce();
    await act(async () => {
      resetAccountScope();
      useProjectStore.getState().setPlaying(false);
      finish({ duration: 10 });
    });
    expect(sources).toHaveLength(0);
    await click(host, 'Play');
    expect(fetch).toHaveBeenCalledOnce();
    expect(host.querySelector('.error')).toBeNull();
  });
});

describe('project recording recovery', () => {
  const voice = clip({ projectId: 'story', audioId: 'line', blobId: 'story:line', sourceDuration: 10 });
  const music = clip({
    projectId: 'story', id: 'cue', audioId: 'piano', blobId: 'story:piano', sourceDuration: 10,
    trackId: 'track-music', label: 'Midnight piano', start: 3.25,
  });
  const reprise = { ...music, id: 'again', label: 'Reprise', start: 8 };
  const placements = [voice, music, reprise];

  function openStory(role: 'viewer' | 'editor' = 'viewer') {
    const tracks = initialStore.project.tracks.map(t => t.type === 'music' ? { ...t, name: 'Score' } : t);
    const project = { ...initialStore.project, id: 'story', tracks, clips: placements };
    const server = { accountId: 'a', id: project.id, revision: 1, etag: 'tag', role, clean: project };
    useProjectStore.setState({ project, server, playing: false });
    return project;
  }

  let status: number;
  const alert = (host: HTMLElement) => host.querySelector('[role="alert"]')?.textContent ?? '';
  const marked = (host: HTMLElement) => [...host.querySelectorAll('.clip[data-audio-error]')];

  beforeEach(async () => {
    const accounts = await import('../api/accounts');
    vi.spyOn(accounts, 'currentSession', 'get')
      .mockReturnValue({ id: 'a', name: 'Ada', kind: 'full', admin: false });
    status = 404;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const code = url.endsWith('/piano') ? status : 200;
      return {
        status: code, ok: code === 200, statusText: 'private backend details',
        headers: new Headers({ 'Content-Type': 'audio/wav' }),
        blob: async () => ({ ...AUDIO, type: 'audio/wav', size: 8 }),
      };
    }));
  });

  afterEach(() => vi.restoreAllMocks());

  it.each([
    [404, 'unavailable'],
    [422, 'damaged'],
  ] as const)('locates every placement after HTTP %i and retries without reopening', async (code, reason) => {
    status = code;
    const original = openStory();
    const { host } = await renderTimeline();
    await click(host, 'Play');

    expect(alert(host)).toContain('Score at 3.25s “Midnight piano”');
    expect(alert(host)).toContain(reason);
    expect(alert(host)).toMatch(/restore.*Play/i);
    expect(alert(host)).not.toMatch(/private backend|Who goes there/);
    const failed = marked(host);
    expect(failed.map(el => el.getAttribute('title'))).toEqual(['Midnight piano', 'Reprise']);
    expect(failed.map(el => el.getAttribute('data-audio-error'))).toEqual([reason, reason]);
    expect(failed[1].querySelector('.clip-warning')?.textContent).toContain(reason);
    expect(failed[1].getAttribute('role')).toBe('group');
    expect(failed[1].getAttribute('aria-label')).toContain('Score at 8s “Reprise”');
    expect(failed[1].getAttribute('aria-label')).toContain(reason);
    expect(host.querySelector('.left-handle, .right-handle')).toBeNull();
    expect(useProjectStore.getState().project).toBe(original);
    expect(sources).toHaveLength(0);
    expect(button(host, 'Play').disabled).toBe(false);

    status = 200;
    await click(host, 'Play');
    expect(sources.map(s => s.started)).toEqual([true, true, true]);
    expect(marked(host)).toHaveLength(0);
    expect(alert(host)).toBe('');
  });

  it('distinguishes lost access from damage and clears the marker on sign-out', async () => {
    status = 403;
    openStory();
    const { host } = await renderTimeline();
    await click(host, 'Play');
    expect(alert(host)).toMatch(/Score at 3.25s.*access.*Play/i);
    expect(alert(host)).not.toMatch(/private backend|restore|damaged/i);
    expect(marked(host)[0].getAttribute('data-audio-error')).toBe('access');
    act(() => resetAccountScope());
    expect(alert(host)).toBe('');
    expect(marked(host)).toHaveLength(0);
  });

  it('tracks edits, keeps the warning when retry is stopped and retires it on a fresh open', async () => {
    openStory('editor');
    const { host } = await renderTimeline();
    await click(host, 'Play');
    act(() => useProjectStore.getState().moveClip('cue', 9));
    expect(alert(host)).toContain('Score at 9s “Midnight piano”');
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    await click(host, 'Play');
    await click(host, 'Stop');
    expect(alert(host)).toContain('Score at 9s “Midnight piano”');
    expect(marked(host)).toHaveLength(2);
    act(() => { openStory(); });
    expect(alert(host)).toBe('');
    expect(marked(host)).toHaveLength(0);
  });

  it('does not show raw errors when project playback fails outside a clip load', async () => {
    openStory('editor');
    vi.spyOn(AudioEngine.prototype, 'play').mockRejectedValueOnce(new Error('private backend details'));
    const { host } = await renderTimeline();
    await click(host, 'Play');
    expect(alert(host)).toMatch(/Play again/);
    expect(host.textContent).not.toContain('private backend');
    expect(marked(host)).toHaveLength(0);
  });

  it('suppresses a late failure after reopening the same story with the same IDs', async () => {
    openStory();
    const { host } = await renderTimeline();
    vi.spyOn(AudioEngine.prototype, 'play').mockImplementationOnce(async () => {
      openStory();
      useProjectStore.getState().setPlaying(true);
      throw new Error('old project');
    });
    await click(host, 'Play');
    expect(host.querySelector('.error')).toBeNull();
    expect(useProjectStore.getState().playing).toBe(true);
  });
});
