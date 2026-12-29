// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetAccountScope } from '../api/accountScope';
import * as api from '../api/client';
import SettingsPage from './SettingsPage';

vi.mock('../api/accounts', () => ({
  currentSession: { id: 'writer', name: 'Writer', kind: 'full', admin: false },
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const voice = { id: 'sample', name: 'Private voice', bytes: 1000, created_at: 1 };
const models: api.ModelsResponse = {
  device: 'local', defaults: { voice: 'chatterbox', music: null, sfx: null },
  providers: [{
    id: 'chatterbox', name: 'Chatterbox', capability: 'voice', license: 'MIT', requires_gpu: true,
    available: true, unavailable_reason: '', description: '', loaded: true, remote: false, params: [], voices: [],
  }],
};
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.spyOn(api, 'fetchModels').mockResolvedValue(models);
  vi.spyOn(api, 'listVoiceReferences').mockResolvedValue({ voices: [voice] });
  vi.spyOn(api, 'uploadVoiceReference').mockResolvedValue(voice);
  vi.spyOn(api, 'fetchHealth').mockResolvedValue({
    version: '1', status: 'ok', providers_available: 1, providers_total: 1,
    device: 'local', capabilities: {}, gpu: null,
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function mount(key = 'first') {
  await act(async () => root.render(<MemoryRouter><SettingsPage key={key} /></MemoryRouter>));
  const input = host.querySelector('input[type=file]')!;
  Object.defineProperty(input, 'files', { value: [new File(['voice'], 'private.wav')] });
  return [...host.querySelectorAll('button')].find(b => b.textContent === 'Upload reference')!;
}

it('retires selected files and existing voice names before a new panel can mount', async () => {
  const upload = await mount();
  expect(host.textContent).toContain(voice.name);
  act(() => {
    resetAccountScope();
    upload.click();
  });
  expect(api.uploadVoiceReference).not.toHaveBeenCalled();
  expect(host.querySelector('input[type=file]')).toBeNull();
  expect(host.textContent).not.toContain(voice.name);
});

it('a late upload cannot request the next account’s voice list or refresh its model list', async () => {
  let finish!: (value: api.VoiceReference) => void;
  vi.mocked(api.uploadVoiceReference).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const upload = await mount();
  await act(async () => upload.click());
  expect(api.uploadVoiceReference).toHaveBeenCalledOnce();
  act(resetAccountScope);
  vi.mocked(api.listVoiceReferences).mockResolvedValue({ voices: [] });
  await mount('second');
  await act(async () => finish(voice));
  expect(api.listVoiceReferences).toHaveBeenCalledTimes(2);
  expect(api.fetchModels).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain(voice.name);
});

it('waits for model discovery and ignores a reply that outlives the account', async () => {
  let finishModels!: (value: api.ModelsResponse) => void;
  vi.mocked(api.fetchModels).mockReturnValueOnce(new Promise(resolve => { finishModels = resolve; }));
  await act(async () => root.render(<MemoryRouter><SettingsPage /></MemoryRouter>));
  expect(api.listVoiceReferences).not.toHaveBeenCalled();
  expect(host.querySelector('input[type=file]')).toBeNull();
  await act(async () => {
    resetAccountScope();
    finishModels(models);
  });
  expect(vi.mocked(api.fetchModels).mock.calls[0][0]?.aborted).toBe(true);
  expect(vi.mocked(api.fetchHealth).mock.calls[0][0]?.aborted).toBe(true);
  expect(api.fetchHealth).toHaveBeenCalledOnce();
  expect(api.listVoiceReferences).not.toHaveBeenCalled();
  expect(host.textContent).toBe('');
});

it('ignores voice results that outlive the account even before unmount', async () => {
  let finishVoices!: (value: { voices: api.VoiceReference[] }) => void;
  vi.mocked(api.listVoiceReferences).mockReturnValueOnce(new Promise(resolve => { finishVoices = resolve; }));
  await mount();
  expect(api.listVoiceReferences).toHaveBeenCalledOnce();
  await act(async () => {
    resetAccountScope();
    finishVoices({ voices: [voice] });
  });
  expect(host.textContent).toBe('');
});

it('refreshes once per upload and ignores the superseded discovery', async () => {
  let finish!: (value: api.ModelsResponse) => void;
  const upload = await mount();
  vi.mocked(api.fetchModels).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ ...models, device: 'new' });
  await act(async () => upload.click());
  expect(api.listVoiceReferences).toHaveBeenCalledTimes(2);
  expect(api.fetchModels).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain('Added reference');
  await act(async () => upload.click());
  expect(vi.mocked(api.fetchModels).mock.calls[1][0]?.aborted).toBe(true);
  expect(api.listVoiceReferences).toHaveBeenCalledTimes(3);
  expect(api.fetchModels).toHaveBeenCalledTimes(3);
  await act(async () => finish({ ...models, device: 'old' }));
  expect(api.fetchHealth).toHaveBeenCalledTimes(3);
});
