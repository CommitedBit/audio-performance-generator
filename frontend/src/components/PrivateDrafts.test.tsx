// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DraftKind, DraftValue } from '../store/useDrafts';
import PrivateDrafts from './PrivateDrafts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const value = (text: string, model = '', voice = '', seconds: number | null = null): DraftValue =>
  ({ text, settings: { model, voice, seconds } });

function draft(value: DraftValue) {
  return {
    status: 'saved', value, selectedId: 'one',
    pendingKinds: [] as { kind: DraftKind; failed: boolean }[],
    variants: [{ ...value, id: 'one', revision: 3 }],
    update: vi.fn(), editingDuration: vi.fn(), select: vi.fn(), refresh: vi.fn(), retry: vi.fn(),
  };
}

let drafts: Record<DraftKind, ReturnType<typeof draft>>;
vi.mock('../store/useDrafts', () => ({ default: (kind: DraftKind) => drafts[kind] }));

let root: Root;
let host: HTMLElement;
const render = () => act(() => root.render(<PrivateDrafts />));
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name)!;
const click = (name: string) => act(() => button(name).click());
const status = () => host.querySelector('[role=status]')?.textContent;
const field = (name: string) => [...host.querySelectorAll('label')].find(l => l.textContent?.startsWith(name))
  ?.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea');

function type(name: string, text: string) {
  const element = field(name)!;
  act(() => {
    element.focus();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!.call(element, text);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return element;
}

beforeEach(() => {
  drafts = {
    voice: draft(value('  First line\n第二行  ', 'Studio', 'Alto')),
    music: draft(value('Night', 'Piano', '', 30)),
    sfx: draft(value('Rain')),
  };
  vi.stubGlobal('fetch', vi.fn());
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('reopens the author’s writing with a sharing warning and no side effects', () => {
  render();
  expect(host.querySelector('h2')?.textContent).toBe('Private drafts');
  expect(host.textContent).toMatch(/full prompt.*Owner.*Editors.*Viewers/);
  expect(button('Dialogue').getAttribute('aria-pressed')).toBe('true');
  expect(status()).toBe('Private draft saved');
  expect(field('Draft text')?.value).toBe(drafts.voice.value.text);
  expect(field('Voice preference')?.value).toBe('Alto');
  expect(field('Duration')).toBeUndefined();
  click('Music');
  expect(field('Draft text')?.value).toBe('Night');
  expect(field('Voice preference')).toBeUndefined();
  expect(field('Duration')?.value).toBe('30');
  click('Sound effects');
  expect(field('Draft text')?.value).toBe('Rain');
  expect(field('Duration')?.value).toBe('');
  for (const d of Object.values(drafts)) expect(d.update).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(host.textContent).not.toMatch(/Generate/);
});

it('updates the right kind without trimming text or resetting other settings', () => {
  render();
  type('Draft text', '  Tide\n 🌊  ');
  const line = '  Tide\n 🌊  ';
  drafts.voice.value = drafts.voice.update.mock.calls[0][0];
  render();
  type('Voice preference', 'Tenor');
  expect(drafts.voice.update.mock.calls).toEqual([
    [value('  Tide\n 🌊  ', 'Studio', 'Alto')], [value(line, 'Studio', 'Tenor')],
  ]);
  click('Music');
  type('Model preference', 'Strings');
  expect(drafts.music.update).toHaveBeenCalledWith(value('Night', 'Strings', '', 30));
  click('Sound effects');
  type('Draft text', '');
  expect(drafts.sfx.update).toHaveBeenCalledWith(value(''));
});

it('counts Unicode characters, rejects invalid fields and keeps the last valid input', () => {
  render();
  for (const [name, limit] of [['Draft text', 10000], ['Voice preference', 128], ['Model preference', 128]] as const) {
    const valid = '💬'.repeat(limit);
    const prior = field(name)!.value;
    type(name, valid + '!');
    expect(host.querySelector('[role=alert]')?.textContent).toContain(name);
    expect(field(name)!.value).toBe(prior);
    type(name, 'invalid\0value');
    expect(drafts.voice.update).not.toHaveBeenCalled();
    type(name, valid);
    expect(JSON.stringify(drafts.voice.update.mock.calls[0])).toContain(valid);
    expect(host.querySelector('[role=alert]')).toBeNull();
    drafts.voice.update.mockClear();
  }
});

it('commits only a whole duration or blank and never saves an out-of-range prefix', () => {
  render();
  click('Music');
  const input = type('Duration', '6');
  expect(status()).not.toMatch(/saved/i);
  type('Duration', '65');
  type('Duration', '650');
  act(() => input.blur());
  expect(field('Duration')!.value).toBe('30');
  expect(status()).toBe('Private draft saved');
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Duration');
  for (const invalid of ['0', '-1', '1.5', '1e2']) {
    type('Duration', invalid);
    act(() => input.blur());
  }
  expect(drafts.music.update).not.toHaveBeenCalled();
  type('Duration', '600');
  act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  type('Duration', '');
  act(() => input.blur());
  expect(drafts.music.update.mock.calls).toEqual([
    [value('Night', 'Piano', '', 600)], [value('Night', 'Piano')],
  ]);
});

it('shows both texts and settings and lets the author switch clean versions without writing', () => {
  const d = drafts.voice;
  d.variants.push({ ...value(d.value.text, 'Old studio', 'Soprano'), id: 'other', revision: 1 });
  render();
  expect(host.textContent).toContain('Compare drafts');
  const previews = host.querySelectorAll('article');
  expect(previews).toHaveLength(2);
  expect(previews[0].textContent).toContain(d.value.text);
  expect(previews[1].textContent).toContain(d.value.text);
  expect(previews[1].textContent).toMatch(/Old studio.*Soprano/);
  expect(button('Use draft 1').getAttribute('aria-pressed')).toBe('true');
  click('Use draft 2');
  expect(d.select).toHaveBeenCalledWith('other');
  click('Refresh drafts');
  expect(d.refresh).toHaveBeenCalledOnce();
  expect(d.update).not.toHaveBeenCalled();
});

it.each(['saving', 'save-error'])('keeps editing during %s but blocks replacing the draft', state => {
  const d = drafts.voice;
  d.status = state;
  d.variants.push({ ...value('Other device'), id: 'other', revision: 2 });
  render();
  expect(status()).toMatch(state === 'saving' ? /Saving/ : /not saved/i);
  expect(button('Refresh drafts').disabled).toBe(true);
  expect(button('Use draft 2').disabled).toBe(true);
  type('Draft text', 'new words');
  expect(d.update).toHaveBeenCalledWith(value('new words', 'Studio', 'Alto'));
  if (state === 'save-error') {
    click('Retry draft');
    expect(d.retry).toHaveBeenCalledOnce();
  }
  click('Music');
  expect(field('Draft text')?.value).toBe('Night');
});

it.each(['loading', 'load-error', 'denied'])('hides private fields and versions while %s', state => {
  const d = drafts.voice;
  d.variants.push({ ...value('Other device'), id: 'other', revision: 2 });
  render();
  d.status = state;
  render();
  expect(status()).toBeTruthy();
  expect(host.querySelector('input, textarea, article')).toBeNull();
  expect(host.textContent).not.toMatch(/First line|Other device/);
  if (state === 'load-error') click('Retry draft');
  if (state === 'denied') click('Refresh drafts');
  expect(d.retry).toHaveBeenCalledTimes(state === 'load-error' ? 1 : 0);
  expect(d.refresh).toHaveBeenCalledTimes(state === 'denied' ? 1 : 0);
});

it('starts a blank draft with no automatic write', () => {
  drafts.voice.value = value('');
  drafts.voice.variants = [];
  drafts.voice.status = 'empty';
  render();
  expect(status()).toBe('No private draft yet');
  expect(field('Draft text')?.value).toBe('');
  expect(drafts.voice.update).not.toHaveBeenCalled();
  type('Draft text', 'Hello');
  expect(drafts.voice.update).toHaveBeenCalledWith(value('Hello'));
});

it('keeps other kinds’ pending saves and failures visible without exposing their text', () => {
  drafts.music.pendingKinds = [
    { kind: 'voice', failed: true }, { kind: 'music', failed: false }, { kind: 'sfx', failed: false },
  ];
  drafts.music.status = 'saving';
  render();
  click('Music');
  const notice = host.querySelector('[role=alert]')?.textContent ?? '';
  expect(notice).toMatch(/Dialogue.*not saved.*retry/i);
  expect(notice).toMatch(/Sound effects.*saving/i);
  expect(notice).not.toMatch(/Music|First line|Rain/);
  expect(status()).toBe('Saving private draft…');
  drafts.music.pendingKinds = [{ kind: 'sfx', failed: false }];
  render();
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.textContent).toMatch(/Sound effects draft is saving/);
  drafts.music.pendingKinds = [];
  render();
  expect(host.textContent).not.toMatch(/Sound effects draft is saving/);
});

it('drops duration errors on selection and discards unfinished input on a fresh load', () => {
  const d = drafts.music;
  d.variants.push({ ...value('Second', 'Horns', '', 6), id: 'two', revision: 1 });
  render();
  click('Music');
  const input = type('Duration', '901');
  expect(button('Use draft 2').disabled).toBe(true);
  expect(button('Refresh drafts').disabled).toBe(true);
  act(() => input.blur());
  expect(host.querySelector('[role=alert]')).not.toBeNull();
  click('Use draft 2');
  d.selectedId = 'two';
  d.value = d.variants[1];
  render();
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(field('Duration')?.value).toBe('6');
  type('Duration', '47');
  d.status = 'loading';
  render();
  d.status = 'saved';
  d.value = value('New story', '', '', 3);
  render();
  expect(field('Duration')?.value).toBe('3');
  expect(d.update).not.toHaveBeenCalled();
});
