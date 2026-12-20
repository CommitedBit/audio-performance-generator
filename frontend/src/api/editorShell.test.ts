// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareEditor } from './editorShell';

const register = vi.fn();
const send = vi.fn();
const closed = vi.fn();
const worker = { scriptURL: 'https://story.test/story-worker.js', state: 'activated', postMessage: send };
const installed = { active: worker, scope: 'https://story.test/' };
const getRegistration = vi.fn();
const reply = (ready: boolean) => ({ type: 'story-shell-status', ready });
const message = (data: unknown) => (_: unknown, [port]: { deliver: (data: unknown) => void }[]) => port.deliver(data);

beforeEach(() => {
  vi.stubEnv('PROD', true);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', { serviceWorker: { register, getRegistration, controller: worker } });
  vi.stubGlobal('MessageChannel', class {
    port1 = { onmessage: null as null | ((e: { data: unknown }) => void), close: closed };
    port2 = { deliver: (data: unknown) => this.port1.onmessage?.({ data }), close: vi.fn() };
  });
  closed.mockReset();
  register.mockReset().mockResolvedValue(installed);
  getRegistration.mockReset().mockResolvedValue(installed);
  send.mockReset().mockImplementation(message(reply(true)));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(['dev', 'insecure', 'missing', 'denied'])('does not install when %s', async reason => {
  if (reason === 'dev') vi.stubEnv('PROD', false);
  if (reason === 'insecure') vi.stubGlobal('isSecureContext', false);
  if (reason === 'missing') vi.stubGlobal('navigator', {});
  if (reason === 'denied') vi.stubGlobal('navigator', { get serviceWorker() { throw new Error('blocked'); } });
  expect(await prepareEditor()).not.toBe('ready');
  expect(register).not.toHaveBeenCalled();
});

it('does not replace an unrelated root worker', async () => {
  getRegistration.mockResolvedValueOnce({ ...installed, active: { ...worker, scriptURL: 'https://story.test/other.js' } });
  expect(await prepareEditor()).not.toBe('ready');
  expect(register).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each(['scope', 'missing', 'other script', 'redundant', 'stalled'])(
  'does not probe an unusable registration (%s)', async reason => {
    vi.useFakeTimers();
    const bad = Object.assign(new EventTarget(), worker);
    if (reason === 'other script') bad.scriptURL = 'https://story.test/other.js';
    if (reason === 'redundant') bad.state = 'redundant';
    if (reason === 'stalled') bad.state = 'installing';
    register.mockResolvedValueOnce({
      active: reason === 'missing' ? null : bad,
      scope: reason === 'scope' ? installed.scope + 'unrelated/' : installed.scope,
    });
    const result = prepareEditor();
    await vi.advanceTimersByTimeAsync(30000);
    expect(await result).toBe('failed');
    expect(send).not.toHaveBeenCalled();
  });

it('shares an in-progress setup but verifies again after the initial success', async () => {
  const checks = await Promise.all([prepareEditor(), prepareEditor()]);
  expect(checks).toEqual(['ready', 'ready']);
  expect(send).toHaveBeenCalledTimes(1);
  expect(register).toHaveBeenCalledTimes(1);
  expect(await prepareEditor()).toBe('ready');
  expect(send).toHaveBeenCalledTimes(2);
});

it('waits for the first install to activate', async () => {
  const installing = Object.assign(new EventTarget(), { ...worker, state: 'installing' });
  const reg = { ...installed, active: null as typeof worker | null, installing };
  register.mockResolvedValueOnce(reg);
  const pending = prepareEditor();
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1));
  expect(send).not.toHaveBeenCalled();
  reg.active = installing;
  installing.state = 'activated';
  installing.dispatchEvent(new Event('statechange'));
  expect(await pending).toBe('ready');
});

it.each([true, false])('only advertises after a confirmed repair, restored %s', async restored => {
  send.mockImplementationOnce(message(reply(false))).mockImplementationOnce(message(reply(restored)));
  expect(await prepareEditor()).toBe(restored ? 'ready' : 'failed');
  expect(send.mock.calls.map(([data]) => data)).toEqual([{ type: 'story-shell-status' }, { type: 'story-shell-repair' }]);
  expect(closed).toHaveBeenCalledTimes(2);
});

it.each([{}, null, { type: 'unexpected', ready: true }, { type: 'story-shell-status', ready: 'true' }])(
  'rejects malformed readiness replies %j', async bad => {
    send.mockImplementationOnce(message(bad));
    expect(await prepareEditor()).toBe('failed');
    expect(send).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledTimes(1);
  });

it.each(['lookup', 'registration'])('lets the user retry after a stalled %s', async stage => {
  vi.useFakeTimers();
  let resume!: (value: unknown) => void;
  const stuck = new Promise(resolve => { resume = resolve; });
  (stage === 'lookup' ? getRegistration : register).mockReturnValueOnce(stuck);
  const result = prepareEditor();
  await vi.advanceTimersByTimeAsync(30000);
  const outcome = await Promise.race([result, 'still waiting']);
  if (outcome === 'still waiting') {
    resume(installed);
    await result;
  }
  expect(outcome).toBe('failed');
  expect(await prepareEditor()).toBe('ready');
  resume(installed);
  await vi.advanceTimersByTimeAsync(0);
  expect(register).toHaveBeenCalledTimes(stage === 'lookup' ? 1 : 2);
  expect(send).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('bounds an unresponsive check and allows another attempt', async () => {
  vi.useFakeTimers();
  send.mockImplementationOnce(() => {});
  const result = prepareEditor();
  await vi.advanceTimersByTimeAsync(30000);
  expect(await result).toBe('failed');
  expect(closed).toHaveBeenCalledTimes(1);
  expect(await prepareEditor()).toBe('ready');
});

it('does not accept a reply from a displaced worker', async () => {
  const reg = { ...installed };
  register.mockResolvedValueOnce(reg);
  send.mockImplementationOnce((data, ports) => {
    reg.active = { ...worker };
    message(reply(true))(data, ports);
  });
  expect(await prepareEditor()).toBe('failed');
});
