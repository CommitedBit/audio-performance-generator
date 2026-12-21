// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/settings"}
import { act } from 'react';
import { expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('blocks requests and hides legacy keys until the installation mode is known', async () => {
  document.body.innerHTML = '<div id="root"></div>';
  localStorage.setItem('apg.apiKey', 'forgotten');
  let available = false;
  const request = vi.fn<typeof fetch>(async url => {
    if (url === '/api/v1/session') return new Response(null, { status: available ? 401 : 503 });
    if (url === '/api/health') return new Response('{}');
    return new Response(null, { status: 401 });
  });
  vi.stubGlobal('fetch', request);
  try {
    await act(async () => { await import('./main'); });
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/v1/session']);
    expect(document.querySelector('input[aria-label="API key"]')).toBeNull();
    available = true;
    const retry = [...document.querySelectorAll('button')].find(b => b.textContent === 'Retry');
    await act(async () => retry!.click());
    expect(document.querySelector('a[href="/account"]')).toBeTruthy();
    expect(document.body.textContent).toMatch(/sign in/i);
    expect(document.body.textContent).not.toMatch(/API.key|access key/i);
    expect(document.querySelector('input[aria-label="API key"]')).toBeNull();
    expect(localStorage.getItem('apg.apiKey')).toBe('forgotten');
    for (const [, init] of request.mock.calls) {
      expect(new Headers(init?.headers).has('X-API-Key')).toBe(false);
    }
  } finally {
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
