// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from '../api/accounts';
import App from '../App';
import store from '../store/useProjectStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const actor = { id: 'ada', name: 'Ada', kind: 'full', admin: false };
const project = { ...store.getInitialState().project, id: 'river', name: 'River',
  clips: [{ id: 'c', blobId: 'k', trackId: 'track-voice', start: 0, offset: 0, duration: 1, label: 'Wave' }] };
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
const request = vi.fn<typeof fetch>();
beforeEach(async () => {
  window.history.replaceState(null, '', '/');
  store.setState(store.getInitialState(), true);
  document.body.appendChild(host);
  root = createRoot(host);
  vi.stubGlobal('fetch', request.mockReset().mockResolvedValueOnce(Response.json(actor)));
  await requestSession('GET');
  request.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function select(role: 'editor' | 'viewer') {
  store.setState({ project, server: { id: project.id, accountId: actor.id, role,
    clean: project, revision: 1, etag: '"1-old"' } });
}

it('places Projects in the account navigation and leaves Viewer playback read-only', async () => {
  select('viewer');
  await act(async () => root.render(<App />));
  expect(host.querySelector('a[href="/projects"]')).toBeTruthy();
  expect(host.querySelector('h1')?.textContent).toBe('River');
  expect(host.querySelector('textarea, .left-handle, .right-handle')).toBeNull();
  expect(host.textContent).toMatch(/Viewer/);
  expect(host.textContent).not.toContain('Save changes');
  expect(host.querySelector('.clip')?.textContent).toBe('Wave');
  expect(host.textContent).toContain('Play');
  expect(request).not.toHaveBeenCalled();
});

it('preserves a dirty editor on save failure and cancelled close', async () => {
  select('editor');
  await act(async () => root.render(<App />));
  function button(name: string) {
    return [...host.querySelectorAll('button')].find(b => b.textContent === name)!;
  }
  expect(button('Save changes').disabled).toBe(true);
  act(() => store.getState().moveClip('c', 2));
  expect(host.textContent).toContain('Unsaved edits');
  request.mockResolvedValueOnce(new Response(null, { status: 412 }));
  await act(async () => button('Save changes').click());
  expect(host.querySelector('[role=alert]')?.textContent).toMatch(/changed/);
  expect(button('Save changes').disabled).toBe(false);
  vi.stubGlobal('confirm', vi.fn(() => false));
  await act(async () => button('Close project').click());
  expect(store.getState().project.clips[0].start).toBe(2);
  expect(store.getState().server?.revision).toBe(1);
});
