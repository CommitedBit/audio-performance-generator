// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/"}
import { createHash } from 'node:crypto';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLiveProject } from '../hooks/useLiveProject';
import { startAutosave } from '../api/autosave';
import { expireAccount, requestSession } from '../api/accounts';
import { onAccessPaused, pausePlayback, resetAccountScope } from '../api/accountScope';
import store, { timelineLocked } from '../store/useProjectStore';
import EditorPage from './EditorPage';

vi.mock('../components/Timeline', () => ({ default: () => null }));
vi.mock('../components/PrivateDrafts', () => ({ default: () => null }));
vi.mock('../components/GenerationPanel', () => ({ default: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const path = '/api/v1/projects/river/versions';
const tag = (n: number) => '"' + n + '-' + 'b'.repeat(64) + '"';
const item = (revision: number, name: string | null = null) => ({ revision, name, version: tag(revision),
  supersededAt: revision === 24 ? null : 1728000000 });
const privateHeaders = { 'Cache-Control': 'no-store' };
const list = (versions: unknown[] = [item(24), item(1, 'Original narrator')], more = false) =>
  Response.json({ versions, more }, { headers: privateHeaders });
const done = () => new Response(null, { status: 204, headers: privateHeaders });
const failure = (status: number) => new Response('sensitive detail', { status, headers: privateHeaders });
const bytes = Uint8Array.of(82,73,70,70,40,0,0,0,87,65,86,69,102,109,116,32,16,0,0,0,1,0,2,0,
  68,172,0,0,16,177,2,0,4,0,16,0,100,97,116,97,4,0,0,0,16,8,4,2);
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const wave = (headers: Record<string, string> = {}, data = bytes, status = 200) =>
  new Response(data, { status, headers: { ...privateHeaders, 'Content-Type': 'audio/wav',
    'X-Story-Version': tag(1), 'X-Story-Mix-SHA256': hash(data), ...headers } });
const fetcher = vi.fn<typeof fetch>();
const make = vi.fn<(b: Blob) => string>(() => 'blob:version');
const revoke = vi.fn();
const play = vi.fn(async () => {});
const pause = vi.fn();
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
const button = (name: string) => [...host.querySelectorAll('button')].find(el =>
  (el.getAttribute('aria-label') || el.textContent) === name)!;
const click = (name: string) => act(async () => button(name).click());
const history = () => host.querySelector('[aria-label="Saved versions"]')!;
const audio = () => history().querySelector('audio')!;
const change = (name: string) => act(() => {
  const input = history().querySelector('input')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, name);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
function visit(role: 'owner' | 'editor' | 'viewer' = 'owner', id = 'river') {
  const project = { ...store.getInitialState().project, id };
  store.setState({ project, server: { id, role, accountId: 'author', clean: project,
    etag: tag(24), revision: 24, liveVisit: Symbol() } });
}
const mount = () => act(async () => root.render(<MemoryRouter><EditorPage reconnecting={false} /></MemoryRouter>));
async function show(reply = list()) {
  fetcher.mockResolvedValueOnce(reply);
  await mount();
  await click('Version history');
}
function delayed() {
  let finish!: (r: Response) => void;
  fetcher.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  return finish;
}

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  vi.clearAllMocks();
  vi.stubGlobal('URL', class extends URL { static createObjectURL = make; static revokeObjectURL = revoke; });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(pause);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.stubGlobal('crypto', { subtle: { digest: async (algorithm: string, data: ArrayBuffer) => {
    expect(algorithm).toBe('SHA-256');
    return Uint8Array.from(createHash('sha256').update(new Uint8Array(data)).digest()).buffer;
  } } });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => url.endsWith('/mix/approval')
    ? Promise.resolve(failure(403)) : fetcher(url, init));
  fetcher.mockReset().mockResolvedValueOnce(Response.json({ id: 'author', name: 'Ada', kind: 'full', admin: false }));
  await requestSession('POST');
  fetcher.mockClear();
  visit();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  store.setState(store.getInitialState(), true);
  resetAccountScope();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['editor', 'viewer', 'personal'] as const)('keeps history out of %s work', async role => {
  if (role === 'personal') store.setState({ server: undefined });
  else visit(role);
  await mount();
  expect(button('Version history')).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
});

it('loads only on request with account, project and private cache scope', async () => {
  await mount();
  expect(fetcher).not.toHaveBeenCalled();
  expect(button('Version history').getAttribute('aria-expanded')).toBe('false');
  fetcher.mockResolvedValueOnce(list());
  await click('Version history');
  expect(button('Version history').getAttribute('aria-expanded')).toBe('true');
  expect(history().textContent).toContain('30 days');
  expect(history().textContent).toContain('until you remove');
  expect(history().textContent).toContain('Original narrator');
  expect(history().textContent).toContain('Current');
  expect(history().querySelector('time')?.dateTime).toBe(new Date(1728000000000).toISOString());
  expect(fetcher.mock.calls[0][0]).toBe(path);
  const init = fetcher.mock.calls[0][1]!;
  expect(init).toMatchObject({method:'GET', cache:'no-store', credentials:'same-origin', mode:'same-origin', redirect:'error'});
  expect([...new Headers(init.headers)]).toEqual([['x-story-account','author'],['x-story-project','river']]);
});

it('uses the exclusive revision cursor and can return to newer saved versions', async () => {
  const page = () => list(Array.from({ length: 20 }, (_, i) => item(24-i)), true);
  await show(page());
  fetcher.mockResolvedValueOnce(list([item(4),item(1)]));
  await click('Older versions');
  expect(button('Name version 1')).toBeDefined();
  expect(button('Name version 24')).toBeUndefined();
  fetcher.mockResolvedValueOnce(page());
  await click('Newer versions');
  expect(fetcher.mock.calls.map(c => c[0])).toEqual([path, path+'?before=5', path]);
  expect(button('Play version 24')).toBeDefined();
});

it.each([24,1])('names or renames saved version %i with both preconditions', async n => {
  await show();
  const previousName = n===1 ? 'Original narrator' : '';
  await click((previousName ? 'Rename' : 'Name')+' version '+n);
  const input = history().querySelector('input')!;
  expect(input.getAttribute('aria-label')).toBe('Name for version '+n);
  expect(input.value).toBe(previousName);
  expect(button('Save name').disabled).toBe(true);
  for (const value of ['    ', 'a'.repeat(81), 'a\u0007b']) {
    change(value);
    expect(button('Save name').disabled).toBe(true);
  }
  const name = 'First & final 🎙';
  change('  '+name+'  ');
  fetcher.mockResolvedValueOnce(done()).mockResolvedValueOnce(list([item(24,n===24?name:null),item(1,n===1?name:null)]));
  await click('Save name');
  expect(fetcher.mock.calls.map(c => c[0])).toEqual([path,path+'/'+n+'/name',path]);
  const init = fetcher.mock.calls[1][1]!;
  expect(init.method).toBe('POST');
  const headers = new Headers(init.headers);
  expect(headers.get('If-Match')).toBe(tag(n));
  expect(headers.get('Content-Type')).toBe('application/json');
  expect(headers.get('X-Story-Account')).toBe('author');
  expect(headers.get('X-Story-Project')).toBe('river');
  expect(JSON.parse(String(init.body))).toEqual({ name, previousName });
  expect(history().textContent).toContain(name);
  expect(history().querySelector('input')).toBeNull();
});

it('only removes an exact previous name after explaining expiry and getting confirmation', async () => {
  await show();
  const confirm = vi.spyOn(window,'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  await click('Remove name from version 1');
  expect(fetcher).toHaveBeenCalledOnce();
  expect(confirm.mock.calls[0][0]).toMatch(/Original narrator.*30 days.*immediately/s);
  fetcher.mockResolvedValueOnce(done()).mockResolvedValueOnce(list([item(24)]));
  await click('Remove name from version 1');
  const [url,init] = fetcher.mock.calls[1];
  expect(url).toBe(path+'/1/name');
  expect(new Headers(init?.headers).get('If-Match')).toBe(tag(1));
  expect(JSON.parse(String(init?.body))).toEqual({ name:'', previousName:'Original narrator' });
  expect(button('Play version 1')).toBeUndefined();
});

it('blocks duplicate saves and leaves a lost reply unconfirmed without replaying it', async () => {
  await show();
  await click('Name version 24');
  change('Opening night');
  const finish = delayed();
  const save = button('Save name');
  act(() => { save.click(); save.click(); });
  expect(fetcher).toHaveBeenCalledTimes(2);
  await act(async () => finish(failure(503)));
  expect(history().textContent).toMatch(/unconfirmed/i);
  expect(history().textContent).not.toContain('sensitive');
  fetcher.mockResolvedValueOnce(list());
  await click('Refresh history');
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
});

it.each([404,409])('requires a fresh list on stale name %i', async code => {
  await show();
  await click('Rename version 1');
  change('New');
  fetcher.mockResolvedValueOnce(failure(code));
  await click('Save name');
  expect(history().textContent).toMatch(/Refresh history/);
  expect(history().querySelector('[role=alert]')).toBeTruthy();
  expect(button('Remove name from version 1')).toBeUndefined();
});

it('plays only the exact retained WAV and pauses competing playback', async () => {
  await show();
  const stopped = vi.fn();
  const off = onAccessPaused(stopped);
  fetcher.mockResolvedValueOnce(wave());
  try { await click('Play version 1'); } finally { off(); }
  const [url,init] = fetcher.mock.calls[1];
  expect(url).toBe(path+'/1/play');
  expect(init?.method).toBe('POST');
  expect(init?.body).toBeUndefined();
  expect([...new Headers(init?.headers)]).toEqual([['if-match',tag(1)],['x-story-account','author'],['x-story-project','river']]);
  expect(audio().getAttribute('aria-label')).toBe('Playback of version 1');
  expect(audio().controls).toBe(true);
  expect(stopped).toHaveBeenCalled();
  expect(play).toHaveBeenCalledOnce();
  expect(new Uint8Array(await make.mock.calls[0][0].arrayBuffer())).toEqual(bytes);
  act(pausePlayback);
  expect(pause).toHaveBeenCalled();
  expect(store.getState().server?.revision).toBe(24);
});

it.each([wave({'X-Story-Version':tag(24)}),wave({'X-Story-Mix-SHA256':'d'.repeat(64)}),
  wave({'Cache-Control':'public'}),wave({'Content-Type':'text/html'}),wave({},bytes,206),wave({},bytes.slice(0,44)),
  failure(422),failure(409),failure(404)])('fails closed on unavailable or malformed media %#', async response => {
  await show();
  fetcher.mockResolvedValueOnce(response);
  await click('Play version 1');
  expect(history().querySelector('[role=alert]')).toBeTruthy();
  expect(history().textContent).not.toContain('sensitive');
  if (response.status===422) expect(history().textContent).toMatch(/recording/i);
  expect(make).not.toHaveBeenCalled();
});

it.each(['close','collapse','refresh','offline','logout','downgrade','reopen','switch'] as const)(
  'disposes the loaded version on %s', async mode => {
    await show();
    fetcher.mockResolvedValueOnce(wave());
    await click('Play version 1');
    const player = audio();
    if (mode==='close') await click('Close player');
    if (mode==='collapse') await click('Version history');
    if (mode==='refresh') {
      fetcher.mockResolvedValueOnce(list());
      await click('Refresh history');
    }
    if (mode==='offline') act(() => { window.dispatchEvent(new Event('offline')); });
    if (mode==='logout') act(expireAccount);
    if (mode==='downgrade') act(() => visit('editor'));
    if (mode==='reopen') await act(async () => visit());
    if (mode==='switch') await act(async () => visit('owner','other'));
    expect(player.hasAttribute('src')).toBe(false);
    expect(pause).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith('blob:version');
    expect(host.querySelector('audio')).toBeNull();
  });

it('drops a late WAV on a closed visit', async () => {
  await show();
  const finish=delayed();
  await click('Play version 1');
  await click('Version history');
  expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(wave()));
  expect(make).not.toHaveBeenCalled();
});

it('cannot show an old version list in a later visit', async () => {
  const finish=delayed();
  await mount();
  await click('Version history');
  await act(async () => visit('owner','elsewhere'));
  expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(list()));
  expect(host.textContent).not.toContain('Original narrator');
});

it.each([list([item(24),item(1),item(1)]),list([{...item(24),version:tag(23)}]),list([item(24),item(0)]),
  list([item(24),item(1,'bad\u0001name')]),list([],true),list([item(24),{...item(1),supersededAt:null}])])(
  'rejects an inconsistent list %#', async response => {
    await show(response);
    expect(history().querySelector('[role=alert]')).toBeTruthy();
    expect(button('Play version 24')).toBeUndefined();
  });

it.each(['timeline', 'other player'])('drops a slow render superseded by %s', async source => {
  await show();
  const finish = delayed();
  await click('Play version 1');
  act(() => {
    if (source === 'timeline') store.setState({ playing: true });
    else pausePlayback();
  });
  expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(wave()));
  expect(play).not.toHaveBeenCalled();
  expect(make).not.toHaveBeenCalled();
  expect(button('Play version 1').disabled).toBe(false);
});

it('opens a different project with history collapsed and no new history request', async () => {
  await show();
  await act(async () => visit('owner','other'));
  expect(button('Version history').getAttribute('aria-expanded')).toBe('false');
  expect(fetcher).toHaveBeenCalledOnce();
});

it('offers history only online and starts fresh on reconnect', async () => {
  await show();
  act(() => { window.dispatchEvent(new Event('offline')); });
  expect(button('Version history')).toBeUndefined();
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(button('Version history').getAttribute('aria-expanded')).toBe('false');
  expect(fetcher).toHaveBeenCalledOnce();
});

it('drops a pending write on a closed visit without reloading the names', async () => {
  await show();
  await click('Rename version 1');
  change('Different narrator');
  const finish = delayed();
  await click('Save name');
  await click('Version history');
  expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(done()));
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain('Different narrator');
});

it('discards a stale list on a live revision and never offers a dirty timeline as a saved version', async () => {
  store.setState(s => ({ project: { ...s.project, name: 'Unsaved' } }));
  const finish = delayed();
  await mount();
  await click('Version history');
  expect(history().textContent).toMatch(/Unsaved changes/);
  fetcher.mockResolvedValueOnce(list([{ ...item(25), supersededAt: null }]));
  await act(async () => store.setState(s => ({ server: { ...s.server!, revision:25, etag:tag(25) } })));
  expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(list()));
  expect(button('Play version 25')).toBeDefined();
  expect(button('Play version 24')).toBeUndefined();
});

it('removes old history after a denied playback request', async () => {
  await show();
  fetcher.mockResolvedValueOnce(failure(403));
  await click('Play version 1');
  expect(history().textContent).not.toContain('Original narrator');
  expect(history().querySelector('[role=alert]')).toBeTruthy();
  expect(make).not.toHaveBeenCalled();
});

it('disables name autofill while leaving undo and typing to the browser', async () => {
  await show();
  await click('Rename version 1');
  const input = history().querySelector('input')!;
  expect(document.activeElement).toBe(input);
  expect(input.autocomplete).toBe('off');
  for (const key of [{ key: 'z', ctrlKey: true }, { key: 'z', metaKey: true }, { key: ' ' }]) {
    const event = new KeyboardEvent('keydown', { ...key, cancelable: true, bubbles: true });
    expect(input.dispatchEvent(event)).toBe(true);
  }
  change('Temporary name');
  await click('Cancel');
  expect(history().textContent).toContain('Original narrator');
  expect(fetcher).toHaveBeenCalledOnce();
});

const restored = JSON.stringify({ schemaVersion: 1, project: { ...store.getInitialState().project,
  id:'river', name:'Earlier performance', clips: [{ id:'a', trackId:'track-voice', audioId:'voice', label:'Earlier',
    start:1, offset:2, duration:3, sourceDuration:5, gain:1, fadeIn:0, fadeOut:0 }] } });
const digest = createHash('sha256').update(restored).digest('hex');
const prior = { ...item(1,'Original narrator'), version: '"1-'+digest+'"' };
const latest = { ...item(25), version: '"25-'+digest+'"', supersededAt:null };
const refreshed = () => list([latest, { ...item(24), supersededAt:1729000000 }, prior]);
const receipt = (headers: Record<string,string> = {}, data = restored) => new Response(data, { headers: {
  ...privateHeaders, 'X-Story-Version': prior.version, 'X-Story-Role':'owner', 'X-Story-Live':'1',
  'Content-Type':'application/json', ETag:latest.version, ...headers } });
const restoreButton = 'Restore version 1';
async function ready() {
  await show(list([item(24),prior]));
  return vi.spyOn(window,'confirm').mockReturnValue(true);
}

it('asks before adding a new version and allows cancellation after preview', async () => {
  const confirm = await ready();
  expect(button('Restore version 24')).toBeUndefined();
  fetcher.mockResolvedValueOnce(wave({'X-Story-Version':prior.version}));
  await click('Play version 1');
  confirm.mockReturnValueOnce(false);
  await click(restoreButton);
  expect(confirm.mock.calls[0][0]).toMatch(/Restore version 1 as version 25\?.*history.*Listener mix.*private drafts/i);
  expect(confirm.mock.calls[0][0]).toContain('Current Editors and Viewers can access these recordings again.');
  expect(audio()).toBeTruthy();
  expect(store.getState().server?.revision).toBe(24);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('restores one exact edit into a clean live visit with no second save', async () => {
  const stop = startAutosave();
  try {
    store.setState(s => ({ server: { ...s.server!, watchRole:true, mergeEdits:true }, selectedClipId:'obsolete' }));
    const before = store.getState().server!;
    const confirm = await ready();
    const finish = delayed();
    const restore = button(restoreButton);
    act(() => { restore.click(); restore.click(); });
    expect(confirm).toHaveBeenCalledOnce();
    expect(button(restoreButton).disabled).toBe(true);
    expect(button('Refresh history').disabled).toBe(true);
    expect(history().textContent).toContain('Restoring');
    expect(timelineLocked(store.getState().server)).toBe(true);
    act(() => store.getState().addClip('track-voice','a',2));
    expect(store.getState().project).toBe(before.clean);
    const [url,init] = fetcher.mock.calls[1];
    expect(url).toBe(path+'/1/restore');
    expect(init).toMatchObject({method:'POST',cache:'no-store',credentials:'same-origin',mode:'same-origin',redirect:'error'});
    expect(init?.body).toBeUndefined();
    expect([...new Headers(init?.headers)]).toEqual([['if-match',tag(24)],['x-story-account','author'],
      ['x-story-project','river'],['x-story-version',prior.version]]);
    fetcher.mockResolvedValueOnce(refreshed());
    await act(async () => finish(receipt()));
    const { project, server, pendingEdits, selectedClipId } = store.getState();
    expect(project.name).toBe('Earlier performance');
    expect(project.clips[0]).toMatchObject({ blobId:'river:voice', projectId:'river', offset:2, start:1 });
    expect(server).toMatchObject({ etag:latest.version, revision:25, liveVisit:before.liveVisit, watchRole:true,
      mergeEdits:true, role:'owner' });
    expect(server?.clean).toBe(project);
    expect(timelineLocked(server)).toBe(false);
    expect(pendingEdits).toEqual([]);
    expect(selectedClipId).toBeUndefined();
    expect(button('Play version 25')).toBeDefined();
    expect(button('Restore version 24')).toBeDefined();
    expect(history().textContent).toContain('Original narrator');
    expect(history().textContent).toContain('Restored version 1 as version 25.');
    expect(fetcher.mock.calls.map(c => c[0])).toEqual([path,path+'/1/restore',path]);
  } finally { stop(); }
});

it.each(['unsaved','gesture','saving','queued','placement','failed','legacy','naming','reconnecting'])(
  'disables restore while %s', async mode => {
    const confirm = await ready();
    if (mode==='naming') await click('Rename version 1');
    if (mode==='reconnecting') await act(async () =>
      root.render(<MemoryRouter><EditorPage reconnecting={true} /></MemoryRouter>));
    act(() => {
      if (mode==='unsaved') store.setState(s => ({ project:{ ...s.project, name:'Newer' } }));
      if (mode==='gesture') store.setState({ gesture:Symbol() });
      if (mode==='saving') store.setState({ saving:true });
      if (mode==='queued') store.setState({ pendingEdits:[{ projectId:'river', editId:'one', clipId:'a',
        baseRevision:24, kind:'move', before:1, after:4 }] });
      if (mode==='placement') store.setState(s => ({ server:{ ...s.server!, placement:{ phase:'retry',
        take:{ kind:'speech', audioId:'a', duration:1, finishedAt:99 } } } }));
      if (mode==='failed') store.setState({ saveError:{ message:'Try again', retry:vi.fn() } });
      if (mode==='legacy') store.setState(s => ({ server:{ ...s.server!, liveVisit:undefined } }));
    });
    if (mode==='legacy') {
      fetcher.mockResolvedValueOnce(list());
      await click('Version history');
    }
    expect(button(restoreButton).disabled).toBe(true);
    await click(restoreButton);
    expect(confirm).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.every(([,init]) => init?.method==='GET')).toBe(true);
  });

it('will not restore against a history page newer than the live cursor', async () => {
  await show(refreshed());
  expect(button(restoreButton).disabled).toBe(true);
  expect(history().textContent).toMatch(/reopen|catch up/i);
});

it('checks again if a gesture starts during confirmation', async () => {
  const confirm = await ready();
  confirm.mockImplementation(() => { store.setState({ gesture:Symbol() }); return true; });
  await click(restoreButton);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(store.getState().gesture).toBeTruthy();
});

it.each([failure(503),receipt({ETag:tag(25)}),receipt({ETag:'"26-'+digest+'"'}),
  receipt({'X-Story-Role':'editor'}),receipt({'X-Story-Version':tag(1)}),receipt({'Cache-Control':'public'}),
  receipt({},restored.replace('Earlier','Different')),receipt({'Content-Type':'text/html'}),receipt({'X-Story-Live':'0'})])(
  'rejects an unconfirmed restore %# and never resends it', async reply => {
    await ready();
    fetcher.mockResolvedValueOnce(reply);
    await click(restoreButton);
    expect(history().querySelector('[role=alert]')?.textContent).toMatch(/restore unconfirmed/i);
    expect(history().textContent).not.toContain('sensitive');
    expect(button(restoreButton)).toBeUndefined();
    expect(store.getState().server?.revision).toBe(24);
    expect(timelineLocked(store.getState().server)).toBe(false);
    fetcher.mockResolvedValueOnce(refreshed());
    await click('Refresh history');
    expect(button(restoreButton).disabled).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

it.each([403,404,409,422])('reports a refused restore %i without replacing the timeline', async status => {
  await ready();
  fetcher.mockResolvedValueOnce(failure(status));
  await click(restoreButton);
  expect(history().querySelector('[role=alert]')?.textContent).toMatch(
    status===403 ? /access/i : status===422 ? /recording/i : /changed|expired/i);
  expect(history().textContent).not.toContain('sensitive');
  expect(store.getState().server?.revision).toBe(24);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each(['closed','offline','logout','stopped','reopened','other','downgraded','newer','dirty'])(
  'drops a late receipt after %s', async mode => {
    await ready();
    const finish = delayed();
    await click(restoreButton);
    if (mode==='closed') await click('Version history');
    if (mode==='offline') act(() => { window.dispatchEvent(new Event('offline')); });
    if (mode==='logout') act(expireAccount);
    if (mode==='stopped') act(() => store.setState(s => ({ server: { ...s.server!, liveStopped:'denied' } })));
    if (mode==='reopened') await act(async () => visit());
    if (mode==='other') await act(async () => visit('owner','other'));
    if (mode==='downgraded') await act(async () => visit('viewer'));
    if (mode==='newer') {
      fetcher.mockResolvedValueOnce(list([{ ...item(26), supersededAt:null }]));
      await act(async () => store.setState(s => ({ server:{ ...s.server!, etag:tag(26), revision:26 } })));
    }
    if (mode==='dirty') act(() => store.setState(s => ({ project:{ ...s.project, name:'Keep me' } })));
    const snapshot = store.getState().project;
    await act(async () => finish(receipt()));
    expect(store.getState().project).toBe(snapshot);
    expect(store.getState().server?.revision).not.toBe(25);
    if (mode==='newer') expect(store.getState().server?.revision).toBe(26);
    if (mode==='closed' || mode==='offline') expect(timelineLocked(store.getState().server)).toBe(false);
    expect(host.textContent).not.toContain('Restored version');
    if (mode!=='dirty') expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true);
  });

it('leaves a dropped response unconfirmed until a fresh live update, never a second restore', async () => {
  await ready();
  fetcher.mockRejectedValueOnce(new Error('Connection lost'));
  await click(restoreButton);
  expect(history().textContent).toMatch(/restore unconfirmed/i);
  expect(button(restoreButton)).toBeUndefined();
  expect(store.getState().server?.revision).toBe(24);
  fetcher.mockResolvedValueOnce(refreshed());
  await act(async () => store.setState(s => ({ server:{ ...s.server!, etag:latest.version, revision:25 } })));
  expect(button('Play version 25')).toBeDefined();
  expect(history().textContent).not.toContain('Restored version');
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1);
});

it('retires a prior success when a later restore is unconfirmed', async () => {
  await ready();
  fetcher.mockResolvedValueOnce(receipt()).mockResolvedValueOnce(refreshed());
  await click(restoreButton);
  expect(history().textContent).toContain('Restored version 1 as version 25.');
  fetcher.mockRejectedValueOnce(new Error('Connection lost'));
  await click('Restore version 24');
  expect(history().textContent).toMatch(/restore unconfirmed/i);
  expect(history().textContent).not.toContain('Restored version 1');
});

it('keeps role checks live during restore and refuses a late reply after role loss', async () => {
  store.setState(s => ({ server:{ ...s.server!, watchRole:true } }));
  function Following() {
    const reconnecting = useLiveProject(true);
    return <EditorPage reconnecting={reconnecting} />;
  }
  vi.spyOn(window,'confirm').mockReturnValue(true);
  const oldFeed = delayed();
  await act(async () => root.render(<MemoryRouter><Following /></MemoryRouter>));
  fetcher.mockResolvedValueOnce(list([item(24),prior]));
  await click('Version history');
  const finish = delayed();
  const watch = delayed();
  await click(restoreButton);
  expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  const [url,init] = fetcher.mock.calls[3];
  expect(url).toBe('/api/v1/projects/river/live');
  expect(new Headers(init?.headers).get('X-Story-Watch')).toBe('owner');
  expect(new Headers(init?.headers).has('X-Story-Since')).toBe(false);
  await act(async () => oldFeed(receipt()));
  expect(store.getState().server?.revision).toBe(24);
  await act(async () => watch(failure(403)));
  expect(store.getState().server?.liveStopped).toBe('denied');
  expect(fetcher.mock.calls[2][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(receipt()));
  expect(store.getState().server?.revision).toBe(24);
  expect(button('Version history')).toBeUndefined();
  expect(host.textContent).not.toContain('Original narrator');
});
