// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetAccountScope } from '../api/accountScope';
import * as api from '../api/client';
import * as cache from '../hooks/useIndexedAudio';
import useProjectStore from '../store/useProjectStore';
import GenerationPanel from './GenerationPanel';

vi.mock('../api/accounts', () => ({
  currentSession: { id: 'writer', name: 'Writer', kind: 'full', admin: false },
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const models: api.ModelsResponse = {
  device: 'local',
  providers: [{
    id: 'voice', name: 'Speech', capability: 'voice', license: 'MIT', requires_gpu: false, remote: false,
    available: true, unavailable_reason: '', description: '', loaded: true, params: [],
    voices: [
      { id: 'default', name: 'Default', description: '', cloned: false },
      { id: 'private', name: 'Private narrator', description: '', cloned: true },
    ],
  }],
  defaults: { voice: 'voice', sfx: null, music: null },
};
const done: api.JobInfo = {
  id: 'j1', kind: 'speech', status: 'done', progress: 1, message: '', audio_id: 'a1',
  audio_url: '/v1/audio/a1', error: null, queue_position: null, meta: { duration: 1 },
};
const result = { job: done, blob: new Blob(['take']) };
const initial = useProjectStore.getState();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function prompt(value: string) {
  const text = host.querySelector('textarea')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(text, value);
  text.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.spyOn(api, 'fetchModels').mockResolvedValue(models);
  vi.spyOn(cache, 'saveBlob').mockResolvedValue('blob');
  await act(async () => root.render(<GenerationPanel />));
  const select = host.querySelectorAll('select')[1];
  await act(async () => {
    select.value = 'private';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    prompt('private draft');
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useProjectStore.setState(initial, true);
});

function submit() {
  [...host.querySelectorAll('button')].find(b => b.textContent === 'Generate Voice')!.click();
}

it('rejects a stale click before remount and preserves a failed draft in the same account', async () => {
  const generate = vi.spyOn(api, 'generateAudio').mockRejectedValueOnce(new Error('retry')).mockResolvedValue(result);
  await act(async () => submit());
  expect(host.querySelector('textarea')!.value).toBe('private draft');
  expect(host.textContent).toContain('retry');
  expect(generate.mock.calls[0][1].voiceId).toBe('private');
  act(() => {
    resetAccountScope();
    submit();
  });
  expect(generate).toHaveBeenCalledTimes(1);
  expect(host.querySelector('textarea')).toBeNull();
  expect(host.textContent).not.toContain('Private narrator');
  vi.mocked(api.fetchModels).mockResolvedValueOnce({
    ...models, providers: models.providers.map(p => ({ ...p, voices: p.voices.slice(0, 1) })),
  });
  await act(async () => root.render(<GenerationPanel key="next" />));
  expect(host.querySelector('textarea')!.value).toBe('');
  expect(host.querySelectorAll('select')[1].value).toBe('default');
  expect(host.textContent).not.toContain('Private narrator');
  expect(generate).toHaveBeenCalledTimes(1);
  await act(async () => prompt('new line'));
  await act(async () => submit());
  expect(generate.mock.calls[1][1]).toMatchObject({ prompt: 'new line', voiceId: 'default' });
  expect(useProjectStore.getState().project.clips.map(clip => clip.label)).toEqual(['new line']);
});

it('retires job updates and ignores an already completing download before caching', async () => {
  let finish!: (value: typeof result) => void;
  const generate = vi.spyOn(api, 'generateAudio').mockImplementation((_kind, _opts, _signal, update) => {
    update?.({ ...done, status: 'queued', message: 'private job' });
    return new Promise(resolve => { finish = resolve; });
  });
  await act(async () => submit());
  expect(host.textContent).toContain('private job');
  const [, , signal, update] = generate.mock.calls[0];
  await act(async () => {
    resetAccountScope();
    update?.({ ...done, status: 'running', message: 'late job' });
    finish(result);
  });
  expect(signal?.aborted).toBe(true);
  expect(cache.saveBlob).not.toHaveBeenCalled();
  expect(useProjectStore.getState().project.clips).toHaveLength(0);
  expect(host.textContent).toBe('');
});

it.each(['save', 'bytes', 'decode'])('does not carry a take across accounts during %s', async step => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const read = vi.fn(async () => {
    if (step === 'bytes') await pending;
    return new ArrayBuffer(2);
  });
  const decode = vi.fn(async () => {
    if (step === 'decode') await pending;
    return { duration: 1 };
  });
  const close = vi.fn();
  vi.stubGlobal('AudioContext', class { decodeAudioData = decode; close = close; });
  vi.spyOn(api, 'generateAudio').mockResolvedValue({
    job: { ...done, meta: {} }, blob: Object.assign(new Blob(), { arrayBuffer: read }),
  });
  if (step === 'save') vi.mocked(cache.saveBlob).mockImplementationOnce(() => pending.then(() => 'late'));
  await act(async () => submit());
  expect(cache.saveBlob).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(step === 'save' ? 0 : 1);
  expect(decode).toHaveBeenCalledTimes(step === 'decode' ? 1 : 0);
  await act(async () => {
    resetAccountScope();
    finish();
  });
  expect(read).toHaveBeenCalledTimes(step === 'save' ? 0 : 1);
  expect(decode).toHaveBeenCalledTimes(step === 'decode' ? 1 : 0);
  expect(close).toHaveBeenCalledTimes(step === 'decode' ? 1 : 0);
  expect(useProjectStore.getState().project.clips).toHaveLength(0);
});
