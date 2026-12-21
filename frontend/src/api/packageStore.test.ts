import { afterEach, expect, it, vi } from 'vitest';
import { createStore, promisifyRequest } from 'idb-keyval';
import { packageState } from './packageStore';

vi.mock('idb-keyval', () => ({ createStore: vi.fn(), promisifyRequest: vi.fn() }));

afterEach(() => vi.useRealTimers());

it('lets a retry reopen storage after a blocked open and ignores a late success', async () => {
  vi.useFakeTimers();
  const first = vi.fn();
  const second = vi.fn().mockResolvedValue({ current: 'fresh' });
  let reply!: () => void;
  const late = vi.fn();
  first.mockImplementation((_mode, callback) => new Promise((resolve, reject) => {
    reply = () => Promise.resolve(callback({ get: late })).then(resolve, reject);
  }));
  vi.mocked(createStore).mockReturnValueOnce(first).mockReturnValueOnce(second);
  const operation = packageState('owner', 'story', new AbortController().signal, () => ({ attempt: { token: '1' } }));
  const result = expect(operation).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(30_001);
  await result;
  const retry = packageState('owner', 'story', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(1);
  expect(await Promise.race([retry, 'blocked'])).toEqual({ current: 'fresh' });
  reply();
  await vi.advanceTimersByTimeAsync(0);
  expect(late).not.toHaveBeenCalled();
  expect(promisifyRequest).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
