// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import store from '../store/useProjectStore';
import type { Clip } from '../types/timeline';
import ClipSettings from './ClipSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const first: Clip = {
  id: 'one', label: 'Line', blobId: 'take', trackId: 'track-voice',
  start: 0, offset: 0, duration: 1, sourceDuration: 1, gain: 0.875, fadeIn: 0.05, fadeOut: 0.125,
};
const second: Clip = { ...first, id: 'two', gain: 0, fadeIn: 2, fadeOut: 3 };
const story = { ...store.getInitialState().project, clips: [first, second] };
const server = { accountId: 'author', id: story.id, role: 'editor' as const, revision: 1, etag: 'tag', clean: story };
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  store.setState({ ...store.getInitialState(), project: story, server }, true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root.render(<ClipSettings />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  store.setState(store.getInitialState(), true);
});

const field = (name: string) => [...host.querySelectorAll('label')]
  .find(label => label.textContent?.startsWith(name))!.querySelector('input')!;
const current = () => store.getState().project;
function type(input: HTMLInputElement, value: string) {
  act(() => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function press(input: HTMLInputElement, key: string) {
  act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
}

it('selects clips by keyboard, distinguishes duplicate labels and falls back without changing the story', () => {
  const select = host.querySelector('select')!;
  expect(select.value).toBe(first.id);
  expect(select.options[0].text).toContain('Line');
  expect(select.options[0].text).not.toBe(select.options[1].text);
  act(() => {
    select.value = second.id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(store.getState().selectedClipId).toBe(second.id);
  expect(field('Gain').value).toBe('0');
  expect(field('Fade in (seconds)').value).toBe('2');
  expect(field('Fade out (seconds)').value).toBe('3');
  act(() => store.setState({ selectedClipId: 'absent' }));
  expect(select.value).toBe(first.id);
  expect(field('Gain').value).toBe('0.875');
  expect(current()).toBe(story);
});

it('accepts fractional server values without native validation errors', () => {
  expect(field('Gain').checkValidity()).toBe(true);
  expect(field('Fade out').checkValidity()).toBe(true);
  const gain = field('Gain');
  type(gain, '0.4321');
  act(() => gain.blur());
  expect(gain.checkValidity()).toBe(true);
});

it('commits just the selected field once at blur, Enter or a native stepper change', () => {
  const gain = field('Gain');
  type(gain, '0.4');
  type(gain, '0.4321');
  expect(current()).toBe(story);
  act(() => gain.blur());
  expect(current().clips).toEqual([{ ...first, gain: 0.4321 }, second]);

  const fadeIn = field('Fade in');
  type(fadeIn, '9.125');
  press(fadeIn, 'Enter');
  const entered = current();
  expect(entered.clips[0]).toMatchObject({ fadeIn: 9.125, fadeOut: 0.125, gain: 0.4321 });
  act(() => fadeIn.blur());
  expect(current()).toBe(entered);

  act(() => store.setState({ selectedClipId: second.id }));
  const fadeOut = field('Fade out');
  type(fadeOut, '3.01');
  expect(current()).toBe(entered);
  act(() => { fadeOut.dispatchEvent(new Event('change', { bubbles: true })); });
  const stepped = current();
  expect(stepped.clips).toEqual([entered.clips[0], { ...second, fadeOut: 3.01 }]);
  act(() => fadeOut.blur());
  expect(current()).toBe(stepped);
});

it('restores on Escape, invalid values and a no-op without dirtying a project', () => {
  const gain = field('Gain');
  type(gain, '7');
  press(gain, 'Escape');
  act(() => gain.blur());
  expect(gain.value).toBe('0.875');
  for (const invalid of ['-1', '', '1e999']) {
    type(gain, invalid);
    act(() => gain.blur());
    expect(gain.value).toBe('0.875');
    expect(host.querySelector('[role=alert]')).not.toBeNull();
  }
  type(gain, '0.8750');
  press(gain, 'Enter');
  expect(current()).toBe(story);
  expect(host.querySelector('[role=alert]')).toBeNull();
});

it('does not submit two finite fades whose sum would overflow the saved format', () => {
  const project = { ...story, clips: [{ ...first, fadeOut: 1e308 }] };
  act(() => store.setState({ project }));
  const input = field('Fade in');
  type(input, '1e308');
  act(() => input.blur());
  expect(current()).toBe(project);
  expect(input.value).toBe('0.05');
});

it('drops unfinished edits when selection or the open copy changes, even before React repaints', () => {
  const gain = field('Gain');
  type(gain, '0.25');
  act(() => {
    store.setState({ selectedClipId: second.id });
    gain.blur();
  });
  expect(current()).toBe(story);
  const next = field('Gain');
  type(next, '0.125');
  const replacement = { ...story, clips: [{ ...second, gain: 0.375 }] };
  act(() => {
    store.setState({ project: replacement, server: { ...server, clean: replacement } });
    next.dispatchEvent(new Event('change', { bubbles: true }));
  });
  act(() => next.blur());
  expect(current()).toBe(replacement);
  expect(field('Gain').value).toBe('0.375');
});

it('keeps an unfinished edit through a save acknowledgement for an earlier field', () => {
  const gain = field('Gain');
  type(gain, '0.25');
  act(() => store.setState({ server: { ...server, revision: 2 } }));
  expect(current()).toBe(story);
  expect(gain.value).toBe('0.25');
  act(() => gain.blur());
  expect(current().clips[0].gain).toBe(0.25);
});

it('hides controls on Viewer, local and empty timelines', () => {
  act(() => store.setState({ server: { ...server, role: 'viewer' } }));
  expect(host.querySelector('input,select')).toBeNull();
  act(() => store.setState({ server: undefined }));
  expect(host.querySelector('input,select')).toBeNull();
  act(() => store.setState({ server: { ...server, role: 'owner' }, project: { ...story, clips: [] } }));
  expect(host.querySelector('input,select')).toBeNull();
});

it('keeps the revision of the first keystroke when a previous save finishes during typing', () => {
  const gain = field('Gain');
  act(() => store.setState({ server: { ...server, revision: 2 } }));
  type(gain, '0.4');
  act(() => store.setState({ server: { ...server, revision: 3 } }));
  type(gain, '0.42');
  expect(store.getState().pendingEdits).toEqual([]);
  act(() => gain.blur());
  expect(store.getState().pendingEdits).toMatchObject([
    { kind: 'gain', before: 0.875, after: 0.42, baseRevision: 2 },
  ]);
});

it('does not reuse the starting revision of an abandoned field edit', () => {
  const gain = field('Gain');
  type(gain, '0.4');
  press(gain, 'Escape');
  act(() => store.setState({ server: { ...server, revision: 2 } }));
  type(gain, '0.25');
  press(gain, 'Enter');
  expect(store.getState().pendingEdits).toMatchObject([{ kind: 'gain', baseRevision: 2, after: 0.25 }]);
});
