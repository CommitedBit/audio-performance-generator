// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { onAccessPaused } from './api/accountScope';
import useProjectStore from './store/useProjectStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('checks a shared cookie before revealing a restored tab and closes the previous editor', async () => {
  document.body.innerHTML = '<div id="root"></div>';
  const host = document.getElementById('root')!;
  const first = { id: 'one', name: 'Alice', kind: 'full', admin: true };
  const second = { ...first, id: 'two', name: 'Bob', admin: false };
  let response = () => Promise.resolve(Response.json(first));
  const request = vi.fn<typeof fetch>(async (url, init) => {
    if (url === '/api/v1/session') return response();
    if (url === '/api/v1/models') {
      const id = new Headers(init?.headers).get('X-Story-Account');
      return Response.json({
        providers: [{ id, capability: 'voice', available: true, name: id + ' model',
          voices: [{ id, name: id + ' voice' }], params: [] }],
        defaults: { voice: id },
      });
    }
    throw new Error('unexpected request');
  });
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('BroadcastChannel', undefined);
  const storage = vi.spyOn(Storage.prototype, 'length', 'get');
  const pause = vi.fn();
  const unsubscribe = onAccessPaused(pause);
  try {
    await act(async () => { await import('./main'); });
    const prompt = host.querySelector('textarea')!;
    expect(prompt).toBeTruthy();
    expect(host.textContent).toContain('one voice');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, 'a secret draft');
      prompt.dispatchEvent(new Event('input', { bubbles: true }));
      useProjectStore.getState().addClip('track-voice', 'private', 1, { label: 'private line' });
      useProjectStore.setState({ selectedClipId: 'private', playing: true });
    });
    const focus = () => window.dispatchEvent(new Event('focus'));
    await act(async () => {
      focus();
      expect(host.hidden).toBe(true);
    });
    expect(host.hidden).toBe(false);
    expect(storage).toHaveBeenCalled();
    expect(host.querySelector('textarea')?.value).toBe('a secret draft');
    expect(useProjectStore.getState().project.clips).toHaveLength(1);
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(host.hidden).toBe(true);

    response = async () => { throw new Error('unavailable'); };
    await act(async () => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
    expect(host.hidden).toBe(true);
    expect(pause).toHaveBeenCalledTimes(3);
    const retry = [...document.querySelectorAll('button')].find(button => button.textContent === 'Retry');
    expect(retry).toBeTruthy();
    response = async () => Response.json(second);
    await act(async () => { retry!.click(); });
    expect(host.hidden).toBe(false);
    expect(host.querySelector('textarea')?.value).toBe('');
    expect(host.textContent).not.toMatch(/one voice|private line|secret draft/);
    expect(host.textContent).toContain('two voice');
    expect(useProjectStore.getState()).toEqual(useProjectStore.getInitialState());

    response = async () => new Response(null, { status: 401 });
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'story.session.changed', newValue: 'changed' }));
    });
    expect(host.querySelector('textarea')).toBeNull();
    expect(host.textContent).not.toContain('two voice');
    expect(host.textContent).toMatch(/sign in/i);
    expect(localStorage.length + sessionStorage.length).toBe(0);
  } finally {
    unsubscribe();
    storage.mockRestore();
    vi.unstubAllGlobals();
  }
});
