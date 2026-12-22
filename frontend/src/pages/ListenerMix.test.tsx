// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { createHash } from 'node:crypto';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { expireAccount, requestSession } from '../api/accounts';
import { offlineMarker, onAccessPaused, pausePlayback, resetAccountScope } from '../api/accountScope';
import store from '../store/useProjectStore';
import EditorPage from './EditorPage';

vi.mock('../components/Timeline', () => ({ default: () => null }));
vi.mock('../components/PrivateDrafts', () => ({ default: () => null }));
vi.mock('../components/GenerationPanel', () => ({ default: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tag = (n: number) => '"' + n + '-' + 'b'.repeat(64) + '"';
const sha256 = '7bfa61783fe6e47b0aa5b99434644c4b9d258587b7ff170b2e3b32504ebff37b';
const token = 'f'.repeat(32);
const bytes = new Uint8Array([82, 73, 70, 70, 40, 0, 0, 0, 87, 65, 86, 69, 102, 109, 116, 32, 16, 0, 0,
  0, 1, 0, 2, 0, 68, 172, 0, 0, 16, 177, 2, 0, 4, 0, 16, 0, 100, 97, 116, 97, 4, 0, 0, 0, 16, 8, 4, 2]);
const mix = '/api/v1/projects/river/mix/';
const request = vi.fn<typeof fetch>();
const make = vi.fn(() => 'blob:preview');
const revoke = vi.fn();
const pause = vi.fn();
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
const section = () => host.querySelector('[aria-label="Listener mix"]');
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name)!;
const audio = () => host.querySelector('audio')!;
const click = (name: string) => act(async () => button(name).click());
const check = () => act(async () => { window.dispatchEvent(new Event('focus')); });
const publication = (digit = 'a') => '"mix-' + digit.repeat(64) + '"';
const approvalHeader = 'X-Story-Approval-Tag';
function approved(n: number | null, current: string | null = n === null ? null : publication()) {
  return Response.json({ approved: n === null ? null : { version: tag(n), sha256 } },
    { headers: current === null ? {} : { [approvalHeader]: current } });
}
const baseline = (n: number, current = publication()) => ({
  'X-Story-Approved-Version': tag(n), [approvalHeader]: current,
});
const denied = (status: number) => new Response('sensitive server text', { status });
function wav(headers: Record<string, string> = {}, body = bytes, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'audio/wav', 'X-Story-Version': tag(1),
    'X-Story-Mix-Preview': token, 'X-Story-Mix-SHA256': sha256, ...headers } });
}
function open(role: 'owner' | 'editor' | 'viewer' = 'editor', id = 'river') {
  const project = { ...store.getInitialState().project, id, clips: [
    { id: 'line', trackId: 'track-voice', blobId: id + ':a', audioId: 'a', projectId: id,
      start: 0, duration: 1, offset: 0, sourceDuration: 1 },
  ] };
  store.setState({ project, server: { id, role, accountId: 'author', clean: project,
    etag: tag(1), revision: 1, liveVisit: Symbol() } });
}
const mount = () => act(async () => root.render(<MemoryRouter><EditorPage reconnecting={false} /></MemoryRouter>));
async function preview() {
  request.mockResolvedValueOnce(approved(null)).mockResolvedValueOnce(wav());
  await mount();
  await click('Preview version 1');
  expect(audio().src).toBe('blob:preview');
}
function later() {
  let resume!: (v: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { resume = resolve; }));
  return resume;
}

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.clearAllMocks();
  vi.stubGlobal('URL', class extends URL { static createObjectURL = make; static revokeObjectURL = revoke; });
  vi.stubGlobal('crypto', { subtle: { digest: async (algorithm: string, data: ArrayBuffer) => {
    expect(algorithm).toBe('SHA-256');
    return Uint8Array.from(createHash('sha256').update(new Uint8Array(data)).digest()).buffer;
  } } });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(pause);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.stubGlobal('fetch', request.mockReset().mockResolvedValueOnce(
    Response.json({ id: 'author', name: 'Ada', kind: 'guest', admin: false })));
  await requestSession('POST');
  request.mockClear();
  open();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  store.setState(store.getInitialState(), true);
  resetAccountScope();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['owner', 'editor'] as const)('lets an authorized %s approve only the previewed version after a live edit', async role => {
  open(role);
  await preview();
  expect(section()?.textContent).toContain('No version approved.');
  expect(audio().controls).toBe(true);
  expect(audio().autoplay).toBe(false);
  expect(audio().getAttribute('aria-label')).toBe('Preview of version 1');
  const first = audio();
  act(() => store.setState(s => {
    const project = { ...s.project, clips: [] };
    return { project, server: { ...s.server!, clean: project, revision: 2, etag: tag(2) } };
  }));
  expect(audio()).toBe(first);
  expect(section()?.textContent).toContain('The timeline is now version 2.');
  expect(button('Approve version 2 for Listeners')).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce(approved(1));
  await click('Approve version 1 for Listeners');
  expect(section()?.textContent).toContain('Version 1 approved for Listeners.');
  expect(button('Approve version 1 for Listeners')).toBeUndefined();
  expect(revoke).toHaveBeenCalledWith('blob:preview');
  expect(store.getState().server?.revision).toBe(2);
  expect(request.mock.calls.map(([path]) => path)).toEqual([mix + 'approval', mix + 'preview', mix + 'approve']);
  request.mock.calls.forEach(([, options], i) => {
    expect(options).toMatchObject({ method: i ? 'POST' : 'GET', mode: 'same-origin', credentials: 'same-origin',
      cache: 'no-store', redirect: 'error' });
    expect(options?.body).toBeUndefined();
    const headers = new Headers(options?.headers);
    expect(headers.get('X-Story-Project')).toBe('river');
    expect(headers.get('X-Story-Account')).toBe('author');
    expect(headers.get('If-Match')).toBe(i ? tag(1) : null);
    expect(headers.get('X-Story-Mix-Preview')).toBe(i === 2 ? token : null);
    expect(headers.get('X-Story-Mix-SHA256')).toBe(i === 2 ? sha256 : null);
    expect(headers.has('X-API-Key')).toBe(false);
  });
});

it('does not lock unrelated downloads when the Editor lacks the separate mix grant', async () => {
  localStorage.setItem(offlineMarker, 'existing');
  request.mockResolvedValueOnce(denied(403));
  await mount();
  expect(request).toHaveBeenCalledOnce();
  expect(section()).toBeNull();
  expect(localStorage.getItem(offlineMarker)).toBe('existing');
  request.mockResolvedValueOnce(approved(1));
  await check();
  expect(section()?.textContent).toContain('Version 1 approved for Listeners.');
});

it('never requests approval for viewers or personal work', async () => {
  open('viewer');
  await mount();
  act(() => store.setState({ server: undefined }));
  expect(section()).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it.each([401, 403])('removes the loaded mix on a %i access check', async status => {
  await preview();
  const element = audio();
  request.mockResolvedValueOnce(denied(status));
  await check();
  expect(section()).toBeNull();
  expect(pause).toHaveBeenCalled();
  expect(element.hasAttribute('src')).toBe(false);
  expect(revoke).toHaveBeenCalledOnce();
});

it.each(['logout', 'close', 'replace', 'reopen', 'access'] as const)('releases the media on %s', async change => {
  await preview();
  const element = audio();
  // The old preview must disappear before a new approval check finishes.
  const refresh = change === 'reopen' ? later() : undefined;
  act(() => {
    if (change === 'logout') expireAccount();
    if (change === 'close') button('Close project').click();
    if (change === 'replace') open('editor', 'elsewhere');
    if (change === 'reopen') open();
    if (change === 'access') store.setState(s => ({ server: { ...s.server!, liveStopped: 'denied' } }));
  });
  expect(audio()).toBeNull();
  expect(element.hasAttribute('src')).toBe(false);
  expect(pause).toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledWith('blob:preview');
  if (refresh) {
    await act(async () => refresh(approved(null)));
    expect(section()?.textContent).toContain('No version approved.');
    expect(audio()).toBeNull();
  }
});

it('pauses other playback on listening and pauses this preview without losing it', async () => {
  await preview();
  const stop = vi.fn();
  const off = onAccessPaused(stop);
  act(() => audio().dispatchEvent(new Event('play')));
  off();
  expect(stop).toHaveBeenCalled();
  expect(pause).not.toHaveBeenCalled();
  act(pausePlayback);
  expect(pause).toHaveBeenCalled();
  expect(audio().src).toBe('blob:preview');
});

it('ignores a late preview even when the same project is reopened', async () => {
  request.mockResolvedValueOnce(approved(null));
  await mount();
  const finish = later();
  await click('Preview version 1');
  const signal = request.mock.calls[1][1]?.signal;
  request.mockResolvedValueOnce(approved(null));
  await act(async () => open());
  expect(signal?.aborted).toBe(true);
  await act(async () => finish(wav()));
  expect(audio()).toBeNull();
  expect(make).not.toHaveBeenCalled();
});

it.each([
  wav({ 'X-Story-Version': tag(2) }), wav({ 'Content-Type': 'text/plain' }),
  wav({ 'X-Story-Mix-SHA256': 'd'.repeat(64) }), wav({ 'X-Story-Mix-Preview': 'z'.repeat(32) }),
  wav({}, bytes.slice(0, 44)), wav({}, bytes, 206), denied(412),
])('blocks a damaged or stale preview %# without disturbing current approval', async reply => {
  request.mockResolvedValueOnce(approved(1)).mockResolvedValueOnce(reply);
  await mount();
  await click('Preview version 1');
  expect(section()?.textContent).toContain('Version 1 approved for Listeners.');
  expect(section()?.querySelector('[role=alert]')).toBeTruthy();
  expect(section()?.textContent).not.toContain('sensitive server text');
  expect(make).not.toHaveBeenCalled();
  expect(button('Approve version 1 for Listeners')).toBeUndefined();
});

it('does not send duplicate approvals and refreshes the winning approval on conflict', async () => {
  await preview();
  const finish = later();
  const approve = button('Approve version 1 for Listeners');
  act(() => { approve.click(); approve.click(); });
  expect(request).toHaveBeenCalledTimes(3);
  request.mockResolvedValueOnce(approved(2));
  await act(async () => finish(denied(409)));
  expect(request).toHaveBeenCalledTimes(4);
  expect(section()?.textContent).toContain('Version 2 approved for Listeners.');
  expect(section()?.textContent).toContain('This preview has expired.');
  expect(audio()).toBeNull();
});

it('never confirms a receipt for a different version', async () => {
  await preview();
  request.mockResolvedValueOnce(approved(2)).mockResolvedValueOnce(approved(null));
  await click('Approve version 1 for Listeners');
  expect(section()?.textContent).not.toContain('Version 2 approved for Listeners.');
  expect(section()?.querySelector('[role=alert]')).toBeTruthy();
});

it('keeps an uncertain approval visible without reporting the old status if the recheck fails', async () => {
  request.mockResolvedValueOnce(approved(3))
    .mockResolvedValueOnce(wav(baseline(3)))
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce(denied(503));
  await mount();
  await click('Preview version 1');
  expect(section()?.textContent).toContain('Version 3 approved for Listeners.');
  await click('Approve version 1 for Listeners');
  expect(section()?.textContent).toContain('Approval unconfirmed.');
  expect(section()?.textContent).not.toContain('approved for Listeners.');
  expect(section()?.textContent).not.toContain('No version approved.');
  expect(section()?.textContent).not.toContain('sensitive');
  expect(audio()).toBeNull();
  expect(button('Approve version 1 for Listeners')).toBeUndefined();
  request.mockResolvedValueOnce(approved(1));
  await click('Refresh approval');
  expect(section()?.textContent).toContain('Version 1 approved for Listeners.');
  expect(request.mock.calls.filter(([, o]) => o?.method === 'POST')).toHaveLength(2);
});

it('rejects a late digest after closing the project', async () => {
  request.mockResolvedValueOnce(approved(null)).mockResolvedValueOnce(wav());
  let finish!: () => void;
  const digest = crypto.subtle.digest;
  vi.stubGlobal('crypto', { subtle: { digest: async (...args: Parameters<typeof digest>) => {
    await new Promise<void>(resolve => { finish = resolve; });
    return digest(...args);
  } } });
  await mount();
  await click('Preview version 1');
  await click('Close project');
  await act(async () => finish());
  expect(audio()).toBeNull();
  expect(make).not.toHaveBeenCalled();
});

it('rejects a late approval after leaving and reopening the same project', async () => {
  await preview();
  const finish = later();
  await click('Approve version 1 for Listeners');
  request.mockResolvedValueOnce(approved(null));
  await act(async () => open());
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(approved(1)));
  expect(section()?.textContent).toContain('No version approved.');
  expect(section()?.textContent).not.toContain('Version 1 approved');
});

it('never turns a mismatched digest into an approval receipt', async () => {
  await preview();
  request.mockResolvedValueOnce(Response.json({ approved: { version: tag(1), sha256: 'b'.repeat(64) } },
    { headers: { [approvalHeader]: publication() } }))
    .mockResolvedValueOnce(approved(null));
  await click('Approve version 1 for Listeners');
  expect(section()?.textContent).toContain('Approval unconfirmed.');
  expect(section()?.textContent).not.toContain('Version 1 approved');
});

it.each([401, 403])('hides the player and status after a %i approval response', async status => {
  await preview();
  request.mockResolvedValueOnce(denied(status));
  await click('Approve version 1 for Listeners');
  expect(section()).toBeNull();
  expect(revoke).toHaveBeenCalledOnce();
  expect(pause).toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(3);
});

it('uses the approval baseline returned with audio and retires it when another person approves', async () => {
  request.mockResolvedValueOnce(approved(null))
    .mockResolvedValueOnce(wav(baseline(1)))
    .mockResolvedValueOnce(approved(2));
  await mount();
  await click('Preview version 1');
  expect(section()?.textContent).toContain('Version 1 approved for Listeners.');
  await check();
  expect(section()?.textContent).toContain('Version 2 approved for Listeners.');
  expect(section()?.textContent).toContain('This preview has expired.');
  expect(audio()).toBeNull();
  expect(revoke).toHaveBeenCalledOnce();
});

it('does not let an older status result override a successful approval', async () => {
  await preview();
  const finish = later();
  await check();
  request.mockResolvedValueOnce(approved(1));
  await click('Approve version 1 for Listeners');
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(approved(null)));
  expect(section()?.textContent).toContain('Version 1 approved for Listeners.');
});

it('periodically rechecks an Editor grant and stops showing the preview on loss', async () => {
  vi.useFakeTimers();
  try {
    await preview();
    request.mockResolvedValueOnce(denied(403));
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(request).toHaveBeenCalledTimes(3);
    expect(audio()).toBeNull();
    expect(section()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

const withdraw = (n: number) => 'Withdraw version ' + n + ' from Listeners';
async function shared() {
  request.mockResolvedValueOnce(approved(3));
  await mount();
}
async function replacement() {
  await shared();
  request.mockResolvedValueOnce(wav(baseline(3)));
  await click('Preview version 1');
}

it.each(['owner', 'editor'] as const)('lets an authorized %s withdraw the exact shared mix on an empty timeline', async role => {
  open(role);
  store.setState(s => ({ project: { ...s.project, clips: [] } }));
  await shared();
  expect(button('Preview version 1').disabled).toBe(true);
  expect(button(withdraw(3)).disabled).toBe(false);
  request.mockResolvedValueOnce(approved(null));
  await click(withdraw(3));
  expect(request.mock.calls.map(([path]) => path)).toEqual([mix + 'approval', mix + 'withdraw']);
  const init = request.mock.calls[1][1]!;
  expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', mode: 'same-origin',
    redirect: 'error', cache: 'no-store' });
  expect(init.body).toBeUndefined();
  expect([...new Headers(init.headers)]).toEqual([['if-match', publication()],
    ['x-story-account', 'author'], ['x-story-project', 'river']]);
  expect(section()?.textContent).toContain('No version approved.');
  expect(section()?.textContent).toContain('Version 3 withdrawn from Listeners.');
  expect(button(withdraw(3))).toBeUndefined();
  expect(section()?.textContent).not.toContain(publication());
  request.mockResolvedValueOnce(approved(4, publication('c')));
  await check();
  expect(section()?.textContent).not.toContain('withdrawn');
  expect(button(withdraw(4))).toBeDefined();
});

it('uses the new approval tag after replacing an older mix', async () => {
  await replacement();
  expect(section()?.textContent).toContain('Approval will replace version 3 for Listeners.');
  expect(button(withdraw(3))).toBeDefined();
  request.mockResolvedValueOnce(approved(1, publication('c')));
  await click('Approve version 1 for Listeners');
  expect(section()?.textContent).toContain('Version 1 approved for Listeners.');
  expect(button(withdraw(3))).toBeUndefined();
  request.mockResolvedValueOnce(approved(null));
  await click(withdraw(1));
  expect(new Headers(request.mock.calls[3][1]?.headers).get('If-Match')).toBe(publication('c'));
});

it('can withdraw after a failed replacement render', async () => {
  await shared();
  request.mockResolvedValueOnce(denied(422));
  await click('Preview version 1');
  expect(section()?.textContent).toContain('Preview unavailable.');
  expect(section()?.textContent).toContain('Version 3 approved for Listeners.');
  expect(button(withdraw(3)).disabled).toBe(false);
  expect(request.mock.calls.map(([path]) => path)).toEqual([mix + 'approval', mix + 'preview']);
});

it('keeps the shared mix and withdraw action when a replacement write fails', async () => {
  await replacement();
  request.mockResolvedValueOnce(denied(503)).mockResolvedValueOnce(approved(3));
  await click('Approve version 1 for Listeners');
  expect(section()?.textContent).toContain('Approval unconfirmed.');
  expect(section()?.textContent).toContain('Version 3 approved for Listeners.');
  expect(audio()).toBeNull();
  expect(button(withdraw(3)).disabled).toBe(false);
});

it('withdraws during a slow render and discards its late response', async () => {
  await shared();
  const finish = later();
  await click('Preview version 1');
  expect(section()?.textContent).toContain('Preparing preview…');
  expect(button(withdraw(3)).disabled).toBe(false);
  request.mockResolvedValueOnce(approved(null));
  await click(withdraw(3));
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(wav(baseline(3))));
  expect(request.mock.calls.map(([path]) => path)).toEqual([mix + 'approval', mix + 'preview', mix + 'withdraw']);
  expect(section()?.textContent).toContain('No version approved.');
  expect(make).not.toHaveBeenCalled();
  expect(button('Approve version 1 for Listeners')).toBeUndefined();
});

it('drops a loaded preview before withdrawal and blocks competing writes and refreshes', async () => {
  await replacement();
  const finish = later();
  const remove = button(withdraw(3));
  act(() => { remove.click(); remove.click(); });
  expect(audio()).toBeNull();
  expect(revoke).toHaveBeenCalledOnce();
  expect(pause).toHaveBeenCalled();
  expect(button('Approve version 1 for Listeners')).toBeUndefined();
  expect(button('Preview version 1').disabled).toBe(true);
  expect(section()?.textContent).toContain('Withdrawing mix…');
  await check();
  expect(request).toHaveBeenCalledTimes(3);
  await act(async () => finish(approved(null)));
  expect(section()?.textContent).toContain('Version 3 withdrawn from Listeners.');
});

it('prevents withdrawal while a replacement is committing', async () => {
  await replacement();
  const finish = later();
  await click('Approve version 1 for Listeners');
  expect(button(withdraw(3)).disabled).toBe(true);
  await click(withdraw(3));
  expect(request).toHaveBeenCalledTimes(3);
  await act(async () => finish(approved(1, publication('d'))));
  expect(button(withdraw(1)).disabled).toBe(false);
});

it('withdraws the approval returned with the preview even after a same-version change', async () => {
  await shared();
  request.mockResolvedValueOnce(wav(baseline(3, publication('b')))).mockResolvedValueOnce(approved(null));
  await click('Preview version 1');
  await click(withdraw(3));
  expect(new Headers(request.mock.calls[2][1]?.headers).get('If-Match')).toBe(publication('b'));
});

it('expires a preview on a new approval of the same bytes and version', async () => {
  await replacement();
  request.mockResolvedValueOnce(approved(3, publication('b')));
  await check();
  expect(audio()).toBeNull();
  expect(revoke).toHaveBeenCalledOnce();
  expect(section()?.textContent).toContain('This preview has expired.');
  expect(button(withdraw(3))).toBeDefined();
});

it('refreshes a contested withdrawal without repeating it on a new publication', async () => {
  await shared();
  request.mockResolvedValueOnce(denied(409)).mockResolvedValueOnce(approved(3, publication('b')));
  await click(withdraw(3));
  expect(section()?.textContent).toContain('The approved mix changed. Check the current version before withdrawing.');
  expect(section()?.textContent).not.toContain('withdrawn');
  expect(request.mock.calls.map(([path]) => path)).toEqual([mix + 'approval', mix + 'withdraw', mix + 'approval']);
  request.mockResolvedValueOnce(approved(null));
  await click(withdraw(3));
  expect(new Headers(request.mock.calls[3][1]?.headers).get('If-Match')).toBe(publication('b'));
});

it('never retries an unanswered withdrawal and shows the uncertain outcome through an outage', async () => {
  await shared();
  request.mockRejectedValueOnce(new Error('sensitive')).mockResolvedValueOnce(denied(503));
  await click(withdraw(3));
  expect(section()?.textContent).toContain('Withdrawal unconfirmed.');
  expect(section()?.textContent).not.toMatch(/withdrawn|approved for Listeners|No version approved|sensitive/);
  expect(button(withdraw(3))).toBeUndefined();
  request.mockResolvedValueOnce(approved(null));
  await click('Refresh approval');
  expect(section()?.textContent).toContain('No version approved.');
  expect(request.mock.calls.filter(([, o]) => o?.method === 'POST')).toHaveLength(1);
});

it.each([approved(3), approved(null, publication()), denied(500)])(
  'never confirms withdrawal on an invalid receipt %#', async response => {
    await shared();
    request.mockResolvedValueOnce(response).mockResolvedValueOnce(approved(3));
    await click(withdraw(3));
    expect(section()?.textContent).toContain('Withdrawal unconfirmed.');
    expect(section()?.textContent).not.toContain('withdrawn');
    expect(request).toHaveBeenCalledTimes(3);
  });

it.each([401, 403])('hides the panel on %i during withdrawal', async status => {
  await replacement();
  request.mockResolvedValueOnce(denied(status));
  await click(withdraw(3));
  expect(section()).toBeNull();
  expect(revoke).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(3);
});

it('never restores an old approval after withdrawal', async () => {
  await shared();
  const finish = later();
  await check();
  request.mockResolvedValueOnce(approved(null));
  await click(withdraw(3));
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(approved(3)));
  expect(button(withdraw(3))).toBeUndefined();
  expect(section()?.textContent).toContain('No version approved.');
});

it('ignores a late withdrawal after reopening', async () => {
  await shared();
  const finish = later();
  await click(withdraw(3));
  request.mockResolvedValueOnce(approved(4));
  await act(async () => open());
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(approved(null)));
  expect(button(withdraw(4))).toBeDefined();
  expect(section()?.textContent).not.toContain('withdrawn');
});

it.each([null, 'W/' + publication(), publication('B'), publication('z'), tag(1), '"mix-123"'])(
  'blocks an approval without a strong publication tag %#', async current => {
    await shared();
    request.mockResolvedValueOnce(approved(3, current));
    await check();
    expect(section()?.textContent).toContain('Approval status unavailable.');
    expect(button(withdraw(3))).toBeUndefined();
  });

it.each<Record<string, string>>([{ 'X-Story-Approved-Version': tag(3) }, { [approvalHeader]: publication() }, baseline(3, tag(3))])(
  'rejects an inconsistent preview baseline %#', async headers => {
    await shared();
    request.mockResolvedValueOnce(wav(headers));
    await click('Preview version 1');
    expect(audio()).toBeNull();
    expect(section()?.textContent).toContain('Preview unavailable.');
  });

it('does not confirm approval with an absent publication tag', async () => {
  await preview();
  request.mockResolvedValueOnce(approved(1, null)).mockResolvedValueOnce(approved(null));
  await click('Approve version 1 for Listeners');
  expect(section()?.textContent).toContain('Approval unconfirmed.');
  expect(section()?.textContent).not.toContain('Version 1 approved');
});

it('refreshes immediately when another approver withdraws while rendering', async () => {
  await shared();
  request.mockResolvedValueOnce(denied(409)).mockResolvedValueOnce(approved(null));
  await click('Preview version 1');
  expect(request.mock.calls.map(([path]) => path)).toEqual([mix + 'approval', mix + 'preview', mix + 'approval']);
  expect(section()?.textContent).toContain('No version approved.');
  expect(section()?.textContent).toContain('This preview has expired.');
  expect(button(withdraw(3))).toBeUndefined();
  expect(audio()).toBeNull();
});

it('clears a ready preview when another approver withdraws', async () => {
  await replacement();
  request.mockResolvedValueOnce(approved(null));
  await check();
  expect(section()?.textContent).toContain('No version approved.');
  expect(button('Approve version 1 for Listeners')).toBeUndefined();
  expect(revoke).toHaveBeenCalledOnce();
});
