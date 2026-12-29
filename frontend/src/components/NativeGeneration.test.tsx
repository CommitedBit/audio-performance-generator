// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from '../api/accounts';
import { resetAccountScope } from '../api/accountScope';
import SettingsPage from '../pages/SettingsPage';
import projects from '../store/useProjectStore';
import GenerationPanel from './GenerationPanel';
import PrivateDrafts from './PrivateDrafts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const native = {
  available: true, remote: false, native_apple: true, supports_voice_cloning: false,
  max_prompt_chars: 800, voices: [], params: [],
};
const models = {
  device: 'multi-service',
  defaults: { voice: 'chatterbox', music: 'acestep', sfx: 'moss-sfx-mlx' },
  providers: [
    { ...native, id: 'chatterbox', name: 'Chatterbox', capability: 'voice', max_prompt_chars: 350,
      voices: [{ id: 'default', name: 'Default', cloned: false }, { id: 'copy', name: 'Copy', cloned: true }] },
    { ...native, id: 'acestep', name: 'ACE-Step', capability: 'music',
      params: [{ name: 'seconds', minimum: 5, maximum: 30, default: 10 }] },
    { ...native, id: 'moss-sfx-mlx', name: 'MOSS', capability: 'sfx',
      params: [{ name: 'seconds', minimum: 0.1, maximum: 30, default: 3 }] },
  ],
};
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let draft: { text: string; settings: { model: string; voice: string; seconds: number | null } };
const submit = vi.fn();
const references = vi.fn();
let discovery: typeof models;
const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
const click = (label: string) => act(async () => button(label).click());
const generate = 'Generate private take';

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  draft = { text: 'A line', settings: { model: '', voice: '', seconds: null } };
  discovery = models;
  submit.mockReset();
  references.mockReset();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/session')) return Response.json({ id: 'writer', kind: 'full', name: 'Writer', admin: false });
    if (url.endsWith('/models')) return Response.json(discovery);
    if (url.endsWith('/health')) return Response.json({ status: 'ok', device: models.device });
    if (url.endsWith('/takes')) return Response.json({ takes: [], next: null });
    if (url.includes('/drafts/') && init.method === 'GET') {
      return Response.json({ drafts: [{ id: 'first', revision: 1, ...draft }] });
    }
    if (url.includes('/audio/')) submit(JSON.parse(String(init.body)));
    if (url.endsWith('/permissions') || url.endsWith('/voices')) references();
    return new Response(null, { status: 403 });
  }));
  await requestSession('POST');
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  projects.setState(projects.getInitialState(), true);
  resetAccountScope();
  vi.unstubAllGlobals();
});

async function openDraft(kind = 'Dialogue') {
  const project = { ...projects.getInitialState().project, id: 'story', tracks: [] };
  projects.setState({ project, server: { id: 'story', accountId: 'writer', role: 'owner', clean: project,
    revision: 1, etag: 'e' } });
  await act(async () => root.render(<PrivateDrafts />));
  if (kind !== 'Dialogue') await click(kind);
}

it('keeps a saved clone preference intact without requesting grants or substituting a voice', async () => {
  draft.settings.voice = 'clone:' + 'a'.repeat(32);
  await openDraft();
  expect(references).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain('approved voices');
  expect(host.textContent).toContain('Clear Voice preference');
  expect(host.querySelectorAll('input')[1].value).toBe(draft.settings.voice);
  expect(button(generate).disabled).toBe(true);
  await click(generate);
  expect(submit).not.toHaveBeenCalled();
  expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
});

it.each([
  ['Dialogue', 'chatterbox', 350, 'Built-in English voice only'],
  ['Music', 'acestep', 800, '5–30 seconds'],
  ['Sound effects', 'moss-sfx-mlx', 800, '1–30 seconds'],
] as const)('explains draft limits and accepts the exact %s character budget', async (kind, provider, count, hint) => {
  draft.text = '🎵'.repeat(count);
  await openDraft(kind);
  expect(host.textContent).toContain('Apple Silicon');
  expect(host.textContent).toContain(' · ' + hint);
  expect(host.textContent).toContain(`${count} of ${count} characters`);
  expect(host.textContent).not.toContain('approved voices');
  await click(generate);
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    provider, prompt: draft.text, ...(kind === 'Dialogue' && { voice_id: 'default' }),
  }));
});

it.each([['Dialogue', 350], ['Music', 800], ['Sound effects', 800]] as const)(
  'keeps the full %s draft when the untrimmed request exceeds its limit', async (kind, count) => {
    draft.text = '🎵'.repeat(count) + ' ';
    await openDraft(kind);
    expect(button(generate).disabled).toBe(true);
    expect(host.textContent).toContain(`${count + 1} of ${count} characters`);
    expect(host.querySelector('textarea')!.value).toBe(draft.text);
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Shorten');
    await click(generate);
    expect(submit).not.toHaveBeenCalled();
  }
);

it('keeps a longer saved duration and offers the Mac model range and default', async () => {
  draft.settings.seconds = 120;
  await openDraft('Music');
  expect(host.querySelectorAll('input')[1].value).toBe('120');
  expect(host.textContent).toContain('5–30 seconds');
  expect(host.textContent).toContain('10 seconds if blank');
  expect(button(generate).disabled).toBe(true);
});

it('explains a saved model mismatch without silently choosing the local default', async () => {
  draft.settings.model = 'another-model';
  await openDraft('Music');
  expect(host.querySelector('input')!.value).toBe(draft.settings.model);
  expect(host.querySelector('[role=alert]')?.textContent).toContain('clear Model preference');
  expect(host.textContent).toContain('ACE-Step');
  expect(button(generate).disabled).toBe(true);
  await click(generate);
  expect(submit).not.toHaveBeenCalled();
});

it('keeps partial native lengths editable and only sends an in-range personal value', async () => {
  await act(async () => root.render(<GenerationPanel />));
  await click('Music');
  const text = host.querySelector('textarea')!;
  const length = host.querySelector('input[type=number]') as HTMLInputElement;
  const change = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(length, value);
    length.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(text, 'Rain');
    text.dispatchEvent(new Event('input', { bubbles: true }));
  });
  for (const invalid of ['4', '31']) {
    change(invalid);
    expect(length.value).toBe(invalid);
    expect(length.getAttribute('aria-invalid')).toBe('true');
    expect(button('Generate Music').disabled).toBe(true);
    await click('Generate Music');
  }
  expect(submit).not.toHaveBeenCalled();
  change('8.5');
  await click('Generate Music');
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ provider: 'acestep', prompt: 'Rain', seconds: 8.5 }));
});

it('counts the personal prompt as submitted and never offers a clone on this Mac', async () => {
  await act(async () => root.render(<GenerationPanel />));
  const text = host.querySelector('textarea')!;
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(text, value);
    text.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.textContent).toContain('Apple Silicon');
  expect(host.textContent).not.toContain('Copy');
  const prompt = '🎵'.repeat(350);
  type(prompt + 'x');
  expect(text.getAttribute('aria-invalid')).toBe('true');
  expect(document.getElementById(text.getAttribute('aria-describedby')!)?.textContent).toContain('351 of 350');
  expect(button('Generate Voice').disabled).toBe(true);
  await click('Generate Voice');
  expect(submit).not.toHaveBeenCalled();
  type('  ' + prompt + ' ');
  await click('Generate Voice');
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ provider: 'chatterbox', prompt, voice_id: 'default' }));
});

it('skips voice reference discovery and uploads in native Settings', async () => {
  await act(async () => root.render(<MemoryRouter><SettingsPage /></MemoryRouter>));
  expect(references).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Apple Silicon');
  expect(host.textContent).toContain('Built-in English voice only');
  expect(host.querySelector('input[type=file]')).toBeNull();
  expect(host.textContent).not.toContain('Upload reference');
});

it.each(['music only', 'no providers'])('does not offer voice uploads with %s', async scope => {
  discovery = { ...models, device: 'apple-silicon', providers: models.providers.filter(p => scope === 'music only' && p.capability === 'music') };
  await act(async () => root.render(<MemoryRouter><SettingsPage /></MemoryRouter>));
  expect(references).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Voice cloning and sample uploads are unavailable on this Mac');
  expect(host.textContent).not.toContain('Built-in English voice only');
  expect(host.querySelector('input[type=file]')).toBeNull();
});
