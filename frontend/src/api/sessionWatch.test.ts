// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { currentSession, requestSession } from './accounts';
import { watchSession } from './sessionWatch';

it('announces only confirmed changes, treats messages as untrusted and rechecks idle tabs', async () => {
  const user = { id: 'private-a', name: 'Ada', admin: true, kind: 'full' };
  const next = { ...user, id: 'private-b', name: 'Ben' };
  const send = vi.fn();
  const channel: { onmessage?: (event: MessageEvent) => void } = {};
  vi.useFakeTimers();
  vi.stubGlobal('BroadcastChannel', class {
    set onmessage(handler: (event: MessageEvent) => void) { channel.onmessage = handler; }
    postMessage = send;
  });
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(user));
  vi.stubGlobal('fetch', request);
  const host = document.body.appendChild(document.createElement('div'));
  const reset = vi.fn();
  try {
    await requestSession('GET');
    watchSession(host, reset);
    request.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(requestSession('POST')).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(Response.json(next));
    await requestSession('POST');
    expect(send.mock.calls).toEqual([['story.session.changed']]);
    expect(reset).toHaveBeenCalledTimes(1);
    channel.onmessage!(new MessageEvent('message', { data: user }));
    expect(currentSession).toEqual(next);
    expect(request).toHaveBeenCalledTimes(3);
    request.mockResolvedValueOnce(Response.json(user));
    channel.onmessage!(new MessageEvent('message', { data: 'story.session.changed' }));
    expect(currentSession).toBe('signed out');
    await vi.advanceTimersByTimeAsync(0);
    expect(currentSession).toEqual(user);
    expect(send).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(currentSession).toBe('signed out');
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
