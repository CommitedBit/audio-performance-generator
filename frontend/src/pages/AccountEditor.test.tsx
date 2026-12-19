// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/settings"}
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import App from '../App';
import { requestSession } from '../api/accounts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each(['guest', 'full'])('shows only personal media controls permitted to a %s account', async kind => {
  window.history.replaceState(null, '', '/settings');
  localStorage.setItem('apg.apiKey', 'forgotten');
  const read = vi.spyOn(Storage.prototype, 'getItem');
  const request = vi.fn<typeof fetch>(async url => {
    if (url === '/api/v1/session') return Response.json({ id: kind, name: 'Ada', kind, admin: false });
    if (url === '/api/v1/models') return Response.json({ providers: [], defaults: {} });
    if (url === '/api/v1/voices') return Response.json({ voices: [{ id: 'v', name: 'Narrator', bytes: 256 }] });
    return Response.json({});
  });
  vi.stubGlobal('fetch', request);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await requestSession('GET');
    await act(async () => root.render(<App />));
    expect(host.querySelector('[aria-label="API key"]')).toBeNull();
    expect(read).not.toHaveBeenCalledWith('apg.apiKey');
    expect(Boolean(host.querySelector('input[type=file]'))).toBe(kind === 'full');
    expect(host.textContent).toContain('Narrator');
    expect(host.querySelector('.voices button')).toBeNull();
    await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/"]')!.click());
    expect(Boolean(host.querySelector('textarea'))).toBe(kind === 'full');
    expect(host.querySelector('a[href="/account"]')).toBeTruthy();
  } finally {
    act(() => root.unmount());
    host.remove();
    read.mockRestore();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
