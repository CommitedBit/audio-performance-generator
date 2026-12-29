// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as accounts from '../api/accounts';
import { timeline } from '../api/library';
import { AudioEngine, type LoadAudio } from '../engine/AudioEngine';
import { ClipAudioError, OfflineFileError } from '../engine/ClipAudioError';
import { loadClipAudio } from '../hooks/useIndexedAudio';
import store from '../store/useProjectStore';
import Timeline from './Timeline';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../hooks/useIndexedAudio', () => ({ loadClipAudio: vi.fn() }));

const line = { id: 'line', trackId: 'v', audioId: 'line', label: 'Speak', start: 0, offset: 0.25,
  duration: 1.5, sourceDuration: 2, gain: 0.75, fadeIn: 0.25, fadeOut: 0.5 };
const score = { ...line, id: 'score', trackId: 'm', audioId: 'score', start: 0.5, offset: 0,
  duration: 2, label: 'Piano' };
const project = timeline({ schemaVersion: 1, project: { id: 'p', name: 'Harbor', tracks: [
  { id: 'v', name: 'Dialogue', type: 'voice' }, { id: 'm', name: 'Music', type: 'music' },
], clips: [score, line, { ...score, id: 'echo', start: 2.5, offset: 1, duration: 1, label: 'Echo' }] } }, 'p');

const wav = { type: 'audio/wav', size: 8, arrayBuffer: async () => new ArrayBuffer(8) } as Blob;
const decoded = { duration: 2, sampleRate: 24000 };
const decode = vi.fn(async () => decoded);
const load = vi.fn<LoadAudio>();
class Source {
  start = vi.fn();
  stop = vi.fn();
  onended?: () => void;
  connect(node: unknown) { return node; }
}
let sources: Source[];
let gains: [string, number, number][];
class Context {
  currentTime = 0.9;
  sampleRate = 24000;
  resume() {}
  decodeAudioData = decode;
  createBufferSource() {
    const source = new Source();
    sources.push(source);
    return source;
  }
  createGain() {
    return { connect() {}, disconnect() {}, gain: {
      setValueAtTime: (v: number, t: number) => gains.push(['set', v, t]),
      linearRampToValueAtTime: (v: number, t: number) => gains.push(['ramp', v, t]),
    } };
  }
}

let root: Root;
let host: HTMLElement;
let visit: AbortController;
const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
const click = (label: string) => act(async () => button(label).click());
const alert = () => host.querySelector('[role=alert]')?.textContent;
const mount = () => act(async () => root.render(<Timeline offline={{ load, signal: visit.signal }} />));

beforeEach(() => {
  sources = [];
  gains = [];
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  visit = new AbortController();
  vi.stubGlobal('AudioContext', Context);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 403 })));
  vi.mocked(loadClipAudio).mockResolvedValue(wav);
  load.mockResolvedValue(wav);
  store.setState({ project, server: { id: 'p', accountId: 'ada', clean: project, role: 'viewer',
    revision: 1, etag: 'tag' }, playing: false });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  store.setState(store.getInitialState(), true);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('loads only the two local recordings and schedules every overlapping trim, level and fade', async () => {
  await mount();
  await click('Play');
  expect(load.mock.calls.map(([clip]) => clip.audioId)).toEqual(['line', 'score']);
  expect(loadClipAudio).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(sources.map(s => s.start.mock.calls[0])).toEqual([[1, 0.25, 1.5], [1.5, 0, 2], [3.5, 1, 1]]);
  expect(gains.slice(0, 4)).toEqual([['set', 0, 1], ['ramp', 0.75, 1.25], ['set', 0.75, 2], ['ramp', 0, 2.5]]);
  const clear = vi.spyOn(AudioEngine.prototype, 'clearDecodedAudio');
  await click('Stop');
  expect(clear).toHaveBeenCalledOnce();
  for (const source of sources) expect(source.stop).toHaveBeenCalledOnce();
  expect(button('Play').disabled).toBe(false);
  await click('Play');
  expect(load).toHaveBeenCalledTimes(4);
  await act(async () => sources.slice(3).forEach(source => source.onended?.()));
  expect(store.getState().playing).toBe(false);
});

it('stays read-only and sends no presence even with stale online flags', async () => {
  vi.spyOn(accounts, 'currentSession', 'get').mockReturnValue({ id: 'ada', name: 'Ada', kind: 'full', admin: false });
  store.setState({ server: { ...store.getState().server!, role: 'owner', liveVisit: Symbol(), activity: true } });
  await mount();
  expect(host.querySelector('.timeline')?.getAttribute('data-readonly')).toBe('true');
  expect(host.querySelector('.left-handle, .right-handle')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['unavailable', 'damaged'])('stops the entire mix for a local source marked %s and identifies both uses', async reason => {
  await mount();
  await click('Play');
  await click('Stop');
  load.mockImplementation(async clip => {
    if (clip.audioId !== 'score') return wav;
    if (reason === 'unavailable') throw new Error('private path');
    return new Blob([], { type: 'audio/wav' });
  });
  await click('Play');
  expect(sources).toHaveLength(3);
  expect(loadClipAudio).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(alert()).toContain('Music at 0.5s “Piano”');
  expect(alert()).toContain(reason);
  expect(alert()).toMatch(/Reconnect.*Retry download.*Play/);
  expect(alert()).not.toContain('private path');
  expect([...host.querySelectorAll<HTMLElement>('.clip[data-audio-error]')].map(el => el.title)).toEqual(['Piano', 'Echo']);
  expect(button('Play').disabled).toBe(false);
  load.mockResolvedValue(wav);
  await click('Play');
  expect(sources).toHaveLength(6);
  expect(alert()).toBeUndefined();
});

it.each(['abort', 'unmount'])('stops immediately and clears private audio on %s', async event => {
  await mount();
  await click('Play');
  expect(sources).toHaveLength(3);
  const clear = vi.spyOn(AudioEngine.prototype, 'clearDecodedAudio');
  await act(async () => {
    if (event === 'abort') visit.abort();
    else root.render(null);
  });
  for (const source of sources) expect(source.stop).toHaveBeenCalledOnce();
  expect(clear).toHaveBeenCalled();
  expect(store.getState().playing).toBe(false);
  if (event === 'abort') {
    expect(button('Play').disabled).toBe(true);
    await click('Play');
    expect(sources).toHaveLength(3);
  }
});

it('rejects a visit already closed before the timeline mounts', async () => {
  visit.abort();
  await mount();
  await click('Play');
  expect(load).not.toHaveBeenCalled();
  expect(loadClipAudio).not.toHaveBeenCalled();
  expect(sources).toHaveLength(0);
});

it('detaches the old abort listener before a subsequent visit to the same project', async () => {
  await mount();
  const previous = visit;
  await act(async () => root.render(null));
  visit = new AbortController();
  await mount();
  await click('Play');
  await act(async () => previous.abort());
  expect(sources).toHaveLength(3);
  for (const source of sources) expect(source.stop).not.toHaveBeenCalled();
  expect(store.getState().playing).toBe(true);
});

it('fences a late decode across visits to the same story and recording IDs', async () => {
  let release!: (buffer: typeof decoded) => void;
  decode.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await mount();
  await click('Play');
  expect(sources).toHaveLength(0);
  await act(async () => visit.abort());
  expect(store.getState().playing).toBe(false);
  await act(async () => root.render(null));
  visit = new AbortController();
  await mount();
  await click('Play');
  await act(async () => release(decoded));
  expect(sources).toHaveLength(3);
  expect(store.getState().playing).toBe(true);
  expect(alert()).toBeUndefined();
});

it('identifies the actual failed track when every clip shares a package check', async () => {
  await mount();
  load.mockRejectedValue(new ClipAudioError(project.clips[0], 'damaged'));
  await click('Play');
  expect(sources).toHaveLength(0);
  expect(alert()).toContain('Music at 0.5s “Piano”');
  expect(alert()).not.toContain('Dialogue');
  expect(host.querySelectorAll('.clip[data-audio-error="damaged"]')).toHaveLength(2);
});

it('offers the offline permission check without blaming a recording', async () => {
  const message = 'Offline access needs a new permission check. Reconnect to continue.';
  load.mockRejectedValue(new OfflineFileError(message));
  await mount();
  await click('Play');
  expect(sources).toHaveLength(0);
  expect(alert()).toBe(message);
  expect(host.querySelector('.clip[data-audio-error]')).toBeNull();
  expect(button('Play').disabled).toBe(false);
  expect(loadClipAudio).not.toHaveBeenCalled();
});

it('keeps offline diagnostics out of online project playback', async () => {
  vi.spyOn(AudioEngine.prototype, 'play').mockRejectedValueOnce(new OfflineFileError('Private diagnostic.'));
  await act(async () => root.render(<Timeline />));
  await click('Play');
  expect(alert()).toBe('Playback failed. Press Play again.');
});

const renderEditable = (editable: boolean) => act(async () => {
  root.render(<Timeline offline={{ load, signal: visit.signal, editable }} />);
});
const spoken = () => host.querySelector<HTMLElement>('.clip[title="Speak"]')!;
const pointer = (type: string, x: number, target: EventTarget = document) => act(() => {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, isPrimary: true, clientX: x }));
});

function begin(delta: number, handle?: 'left' | 'right') {
  const target = handle ? spoken().querySelector('.' + handle + '-handle') : spoken();
  expect(target).not.toBeNull();
  pointer('pointerdown', 100, target!);
  pointer('pointermove', 100 + delta);
}

function permit(role: 'editor' | 'owner' = 'editor') {
  store.setState({ server: { ...store.getState().server!, role, revision: 8, editReceipts: true } });
}

it.each(['editor', 'owner'] as const)('records one stable edit per offline %s gesture and plays the result', async role => {
  permit(role);
  await renderEditable(true);
  expect(host.querySelector('.timeline')?.getAttribute('data-readonly')).toBe('false');
  begin(50);
  expect(spoken().style.left).toBe('50px');
  expect(store.getState().pendingEdits).toEqual([]);
  pointer('pointerup', 150);
  const first = store.getState().pendingEdits[0];
  begin(25, 'left');
  pointer('pointerup', 125);
  begin(-25, 'right');
  pointer('pointerup', 75);
  const { pendingEdits, project: edited, server } = store.getState();
  const ref = { projectId: 'p', clipId: 'line', baseRevision: 8,
    editId: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/) };
  expect(pendingEdits).toEqual([
    { ...ref, kind: 'move', before: 0, after: 0.5 },
    { ...ref, kind: 'trimStart', before: 0.25, after: 0.5 },
    { ...ref, kind: 'trimEnd', before: 1.25, after: 1 },
  ]);
  expect(new Set(pendingEdits.map(edit => edit.editId)).size).toBe(3);
  expect(pendingEdits[0].editId).toBe(first.editId);
  expect(edited.clips[1]).toMatchObject({ start: 0.75, offset: 0.5, duration: 1 });
  expect(server?.clean).toBe(project);
  expect(project.clips[1]).toMatchObject(line);
  await click('Play');
  expect(sources.map(s => s.start.mock.calls[0])).toEqual([[1.5, 0, 2], [1.75, 0.5, 1], [3.5, 1, 1]]);
  await click('Stop');
  expect(store.getState().pendingEdits).toBe(pendingEdits);
  expect(loadClipAudio).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('never advertises offline movement even with stale live flags', async () => {
  vi.spyOn(accounts, 'currentSession', 'get').mockReturnValue({ id: 'ada', name: 'Ada', kind: 'full', admin: false });
  permit();
  store.setState({ server: { ...store.getState().server!, liveVisit: Symbol(), activity: true } });
  await renderEditable(true);
  begin(80);
  expect(spoken().style.left).toBe('80px');
  expect(store.getState().gesture).toBeUndefined();
  pointer('pointercancel', 180);
  expect(spoken().style.left).toBe('0px');
  expect(store.getState().pendingEdits).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['abort', 'lock'])('discards the held offline move on %s before the pointer releases', async cause => {
  permit();
  await renderEditable(true);
  begin(70);
  expect(spoken().style.left).toBe('70px');
  if (cause === 'abort') {
    act(() => {
      visit.abort();
      document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, clientX: 170 }));
    });
  } else {
    await renderEditable(false);
  }
  expect(spoken().style.left).toBe('0px');
  expect(host.querySelector('.left-handle')).toBeNull();
  pointer('pointerup', 170);
  expect(store.getState().project).toBe(project);
  expect(store.getState().pendingEdits).toEqual([]);
});

it('requires explicit consent, a matching editable story and edit receipts before offline changes', async () => {
  permit();
  await mount();
  expect(host.querySelector('.left-handle')).toBeNull();
  const editor = store.getState().server!;
  for (const server of [undefined, { ...editor, role: 'viewer' as const }, { ...editor, id: 'other' },
    { ...editor, liveStopped: 'denied' as const }, { ...editor, editReceipts: false }]) {
    await act(async () => store.setState({ server }));
    await renderEditable(true);
    expect(host.querySelector('.left-handle')).toBeNull();
    pointer('pointerdown', 100, spoken());
    pointer('pointermove', 130);
    pointer('pointerup', 130);
    expect(store.getState().project).toBe(project);
  }
});

it('refuses new offline pointer events between abort and rendering the lock', async () => {
  permit();
  await renderEditable(true);
  act(() => {
    visit.abort();
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      spoken().dispatchEvent(new PointerEvent(type, {
        bubbles: true, isPrimary: true, pointerId: 1, clientX: type === 'pointerdown' ? 100 : 180,
      }));
    }
  });
  expect(store.getState().pendingEdits).toEqual([]);
});
