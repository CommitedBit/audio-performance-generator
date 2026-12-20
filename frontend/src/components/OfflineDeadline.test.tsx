// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import OfflineDeadline from './OfflineDeadline';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const day = 86400000;
const checkedAt = Date.UTC(2026, 2, 5, 19, 56, 43, 12);
const end = checkedAt + 7 * day;
let host: HTMLElement;
let root: Root;
const show = (time = checkedAt) => act(() => root.render(<OfflineDeadline checkedAt={time} />));
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(end - day - 1);
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it('shows the exact local deadline and announces the warning starting 24 hours before expiry', () => {
  show();
  const date = host.querySelector('time');
  expect(date?.dateTime).toBe(new Date(end).toISOString());
  expect(date?.textContent).toContain('2026');
  expect(host.textContent).toContain('Offline access until');
  expect(host.querySelector('.warn')).toBeNull();
  tick(1);
  expect(host.querySelector('.offline-deadline.warn[role=status]')?.textContent).toContain('24 hours or less left');
  expect(host.textContent).toContain('Reconnect and open Projects to renew');
  tick(day - 60000);
  expect(host.textContent).toContain('1 minute or less left');
  tick(59999);
  expect(host.textContent).not.toContain('paused');
  tick(1);
  expect(host.textContent).toContain('Offline access paused');
  expect(vi.getTimerCount()).toBe(0);
});

it('rechecks a changed clock on wake, replaces the old date after renewal and cleans up', () => {
  show();
  vi.setSystemTime(end - 100);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(host.textContent).toContain('1 minute or less left');
  show(end - 100);
  tick(101);
  expect(host.querySelector('time')?.dateTime).toBe(new Date(end - 100 + 7 * day).toISOString());
  expect(host.textContent).not.toMatch(/paused|left/);
  act(() => root.render(null));
  expect(vi.getTimerCount()).toBe(0);
});

it.each([NaN, 0, 8640000000000000, end])('does not offer access for an invalid or future check %s', time => {
  show(time);
  expect(host.textContent).toContain('Offline access paused');
  expect(host.querySelector('time')).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
