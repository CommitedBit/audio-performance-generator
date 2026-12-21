// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://story.test/projects"}
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { expireAccount, requestSession } from '../api/accounts';
import { offlineMarker, resetAccountScope } from '../api/accountScope';
import { downloadListing, editCheck, listProjects, offlineCheck } from '../api/library';
import { syncOffline } from '../api/offlineSync';
import { inspectDownloads } from '../api/downloads';
import store from '../store/useProjectStore';
import ProjectsPage from './ProjectsPage';

vi.mock('../api/downloads', () => ({ inspectDownloads: vi.fn(), downloadProject: vi.fn() }));
vi.mock('../api/offlineSync', () => ({ syncOffline: vi.fn() }));
vi.mock('idb-keyval', () => ({ createStore: vi.fn(), get: async () => ({ marker:'key', version:1, accountId:'ada',
  projects:[{ id:'sea', title:'Harbor', role:'owner', revision:3, checkedAt:10, integrity:'b'.repeat(64), sources:[] }] }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const account = { id:'ada', name:'Ada', kind:'full', admin:false };
const active = { id:'sea', title:'Harbor', role:'owner', revision:3, updatedAt:20 };
const archived = { ...active, state:'archived', stateVersion:1 };
const trash = { ...active, state:'trash', stateVersion:2 };
const restored = { ...active, state:'active', stateVersion:3 };
const path = '/api/v1/projects?view=library';
const headers = { 'X-Story-Lifecycle':'1', 'Cache-Control':'no-store' };
const list = (projects: unknown[] = [active], capability: string | null = '1') =>
  Response.json({ projects }, { headers:{ 'X-Story-Account':'ada', 'Cache-Control':'no-store',
    'X-Story-Checked-At':'10', ...(capability===null ? {} : {'X-Story-Lifecycle':capability}) } });
const reply = ({ id,state,stateVersion }: typeof archived, extra = {}, code = 200) =>
  Response.json({ id,state,stateVersion }, { headers:{ ...headers,...extra }, status:code });
const send = vi.fn<typeof fetch>();
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const button = (label: string) => [...host.querySelectorAll('button')].find(b =>
  (b.getAttribute('aria-label') ?? b.textContent)===label)!;
const click = (name: string) => act(async () => button(name).click());
const tab = () => host.querySelector('[role=tab][aria-selected=true]')?.textContent;
const titles = () => [...host.querySelectorAll('li h2')].map(n => n.textContent);
async function mount(response = list()) {
  send.mockResolvedValueOnce(response);
  await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
}
async function search(value: string) {
  const input = host.querySelector('input[type=search]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  await act(async () => { input.dispatchEvent(new Event('input', { bubbles:true })); });
}
function delayed() {
  let finish!: (r: Response) => void;
  send.mockReturnValueOnce(new Promise(resolve => { finish=resolve; }));
  return finish;
}
beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  localStorage.clear();
  vi.stubGlobal('fetch',send.mockReset().mockResolvedValueOnce(Response.json(account)));
  await requestSession('POST');
  send.mockClear();
  vi.mocked(syncOffline).mockReset().mockResolvedValue(new Map());
  vi.mocked(inspectDownloads).mockReset().mockResolvedValue(new Map());
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  store.setState(store.getInitialState(),true);
  resetAccountScope();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([
  [active,'Archive','archive',archived,'Archived','Project archived.'],
  [archived,'Unarchive','unarchive',{...restored,stateVersion:2},'Owned','Project returned to Owned.'],
  [archived,'Move to Trash','trash',trash,'Trash','Project moved to Trash.'],
  [trash,'Restore','restore',restored,'Owned','Project restored to Owned.'],
  [restored,'Move to Trash','trash',{...trash,stateVersion:4},'Trash','Project moved to Trash.'],
] as const)('applies one %s %s with the exact previous state and reloads', async (from,label,action,to,dest,message) => {
  vi.spyOn(window,'confirm').mockReturnValue(true);
  await mount(list([from]));
  if ('state' in from && from.state!=='active') await click(from.state==='trash' ? 'Trash' : 'Archived');
  await search('harb');
  const finish = delayed();
  const change = button(label+' Harbor');
  act(() => { change.click(); change.click(); });
  expect(send).toHaveBeenCalledTimes(2);
  expect(button('Refresh projects').disabled).toBe(true);
  const [url,init] = send.mock.calls[1];
  expect(url).toBe('/api/v1/projects/sea/lifecycle');
  expect(init).toMatchObject({ method:'POST',cache:'no-store',redirect:'error',credentials:'same-origin',mode:'same-origin' });
  expect([...new Headers(init?.headers)]).toEqual([['content-type','application/json'],
    ['x-story-account','ada'],['x-story-project','sea']]);
  expect(JSON.parse(String(init?.body))).toEqual({action,stateVersion:'stateVersion' in from ? String(from.stateVersion) : '0'});
  send.mockResolvedValueOnce(list([to]));
  await act(async () => finish(reply(to)));
  expect(send.mock.calls.map(c => c[0])).toEqual([path,url,path]);
  expect(tab()).toBe(dest);
  expect(titles()).toEqual(['Harbor']);
  expect(host.textContent).toContain(message);
  expect(host.querySelector<HTMLInputElement>('input[type=search]')?.value).toBe('');
});

it('confirms Trash consequences before any request and leaves the original listing on cancel', async () => {
  const confirm = vi.spyOn(window,'confirm').mockReturnValue(false);
  await mount();
  await click('Move to Trash Harbor');
  expect(confirm.mock.calls[0][0]).toMatch(/Move Harbor to Trash\?.*shared access.*recordings.*named versions.*automatically/i);
  expect(send).toHaveBeenCalledOnce();
  expect(button('Open Harbor')).toBeDefined();
});

it('searches and navigates separate categories with keyboard focus', async () => {
  await mount(list([archived,{...trash,id:'sun',title:'Light'}]));
  expect(titles()).toEqual([]);
  await act(async () => { button('Owned').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true})); });
  expect(tab()).toBe('Trash');
  expect(document.activeElement).toBe(button('Trash'));
  await search('dark');
  expect(titles()).toEqual([]);
  await search('LIGHT');
  expect(titles()).toEqual(['Light']);
  await search('');
  await act(async () => { button('Trash').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true})); });
  expect(tab()).toBe('Archived');
  expect(titles()).toEqual(['Harbor']);
  expect(button('Open Harbor')).toBeDefined();
  expect(button('Download project Harbor')).toBeDefined();
  expect(button('Unarchive Harbor')).toBeDefined();
  expect(button('Archive Harbor')).toBeUndefined();
});

it('keeps archived projects downloadable and excludes Trash from every other category or action', async () => {
  vi.mocked(inspectDownloads).mockResolvedValue(new Map([['sea','verified'],['gone','verified']]));
  await mount(list([archived,{...trash,id:'gone',title:'Gone'}]));
  expect(vi.mocked(syncOffline).mock.calls[0][0].map(r=>r.id)).toEqual(['sea']);
  expect(vi.mocked(inspectDownloads).mock.calls[0][0].map(r=>r.id)).toEqual(['sea']);
  await click('Downloaded');
  expect(titles()).toEqual(['Harbor']);
  expect(vi.mocked(inspectDownloads).mock.calls[1][0].map(r=>r.id)).toEqual(['sea']);
  await click('Trash');
  expect(titles()).toEqual(['Gone']);
  expect(host.querySelectorAll('li button')).toHaveLength(1);
  expect(button('Restore Gone')).toBeDefined();
  expect(host.querySelector('li')?.textContent).toMatch(/shared access.*suspended/i);
});

it.each(['viewer','editor','listener'])('preserves archived access for a guest %s without owner actions', async role => {
  send.mockResolvedValueOnce(Response.json({...account,kind:'guest'}));
  await requestSession('POST');
  const row = role==='listener' ? {...archived,role,revision:null,updatedAt:null} : {...archived,role};
  await mount(list([row]));
  expect(tab()).toBe('Shared');
  expect(titles()).toEqual([]);
  await click('Archived');
  expect(titles()).toEqual(['Harbor']);
  expect(button('Trash')).toBeUndefined();
  expect(button('Move to Trash Harbor')).toBeUndefined();
  expect(button('Unarchive Harbor')).toBeUndefined();
  if (role==='listener') {
    expect(button('Open Harbor')).toBeUndefined();
    expect(host.querySelector('li')?.textContent).toMatch(/Listen/);
  } else expect(button('Open Harbor')).toBeDefined();
});

it('reads parked state with no management buttons or access to Trash', async () => {
  await mount(list([archived,{...trash,id:'b',title:'Bay'}],'0'));
  expect(titles()).toEqual([]);
  await click('Archived');
  expect(button('Open Harbor')).toBeDefined();
  expect(button('Unarchive Harbor')).toBeUndefined();
  await click('Trash');
  expect(titles()).toEqual(['Bay']);
  expect(host.querySelectorAll('li button')).toHaveLength(0);
});

it('keeps the pre-feature library usable without management controls', async () => {
  await mount(list([active],null));
  expect(button('Open Harbor')).toBeDefined();
  expect(button('Archive Harbor')).toBeUndefined();
  expect(button('Trash')).toBeUndefined();
});

it.each([{state:'trash'},{stateVersion:1},{state:'future',stateVersion:1},{...trash,stateVersion:0},
  {...trash,stateVersion:2.5},{...trash,stateVersion:'2'},{...trash,role:'editor'},{...trash,role:'viewer'},
  {...trash,stateVersion:Number.MAX_SAFE_INTEGER+1}])('rejects malformed lifecycle pairs %# before sync', async bad => {
    await mount(list([{...active,...bad}]));
    expect(host.querySelector('[role=alert]')).toBeTruthy();
    expect(syncOffline).not.toHaveBeenCalled();
    expect(inspectDownloads).not.toHaveBeenCalled();
  });

it.each([reply({...archived,id:'other'}),reply({...archived,state:'trash'}),reply({...archived,stateVersion:4}),
  reply(archived,{'X-Story-Lifecycle':'0'}),reply(archived,{'Cache-Control':'public'}),reply(archived,{},206),
  new Response('sensitive detail',{status:503})])('rejects an incomplete receipt %# and never retries automatically', async result => {
    await mount();
    send.mockResolvedValueOnce(result);
    await click('Archive Harbor');
    expect(host.querySelector('[role=alert]')?.textContent).toMatch(/unconfirmed/i);
    expect(host.textContent).not.toContain('sensitive');
    expect(host.textContent).not.toContain('Project archived.');
    expect(titles()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);
  });

it('does not claim an archive over a newer lifecycle change', async () => {
  await mount();
  send.mockResolvedValueOnce(reply(archived)).mockResolvedValueOnce(list([trash]));
  await click('Archive Harbor');
  expect(host.textContent).not.toContain('Project archived.');
  expect(host.textContent).toMatch(/changed/i);
});

it('refreshes from a stale 409 without replaying the write', async () => {
  await mount();
  send.mockResolvedValueOnce(new Response(null,{status:409}));
  await click('Archive Harbor');
  expect(host.querySelector('[role=alert]')?.textContent).toMatch(/changed/i);
  send.mockResolvedValueOnce(list([trash]));
  await click('Refresh projects');
  await click('Trash');
  expect(button('Restore Harbor')).toBeDefined();
  expect(send.mock.calls.filter(c=>c[1]?.method==='POST')).toHaveLength(1);
});

it.each(['account','navigation'])('drops a delayed receipt after %s', async mode => {
  await mount();
  const finish = delayed();
  await click('Archive Harbor');
  if (mode==='navigation') act(() => root.render(null));
  else act(expireAccount);
  expect(send.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(reply(archived)));
  expect(send).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain('Project archived.');
});

it('protects pending online work before moving to Trash', async () => {
  const clean = {...store.getState().project,id:'sea'};
  store.setState({project:{...clean,name:'Unsaved'},server:{role:'owner',id:'sea',accountId:'ada',revision:3,etag:'x',clean}});
  await mount();
  const confirm = vi.spyOn(window,'confirm').mockReturnValue(true);
  await click('Move to Trash Harbor');
  expect(confirm).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();
  expect(store.getState().project.name).toBe('Unsaved');
});

it('suspends playback and a still-open editor after Trash', async () => {
  const clean = {...store.getState().project,id:'sea'};
  store.setState({project:clean,playing:true,server:{role:'owner',id:'sea',accountId:'ada',revision:3,etag:'x',clean}});
  await mount();
  vi.spyOn(window,'confirm').mockReturnValue(true);
  send.mockResolvedValueOnce(reply({...trash,stateVersion:1})).mockResolvedValueOnce(list([{...trash,stateVersion:1}]));
  await click('Move to Trash Harbor');
  expect(store.getState().playing).toBe(false);
  expect(store.getState().server?.liveStopped).toBe('denied');
  expect(tab()).toBe('Trash');
});

it('retires owner access even when Trash loses its response', async () => {
  localStorage.setItem(offlineMarker,'key');
  await mount();
  expect(localStorage.getItem(offlineMarker)).toBe('key');
  vi.spyOn(window,'confirm').mockReturnValue(true);
  send.mockRejectedValueOnce(new Error('Connection interrupted'));
  await click('Move to Trash Harbor');
  expect(localStorage.getItem(offlineMarker)).toBeNull();
  expect(host.textContent).toMatch(/unconfirmed/i);
  expect(send).toHaveBeenCalledTimes(2);
});

it('retires checked owner rows and never renews Trash or a previous list', async () => {
  localStorage.setItem(offlineMarker,'key');
  send.mockResolvedValueOnce(list([archived])).mockResolvedValueOnce(list([trash]));
  const old = await listProjects(new AbortController().signal);
  expect(offlineCheck(old[0],'ada')).toBe(10);
  expect(downloadListing(old,'ada')).toBeDefined();
  const rows = await listProjects(new AbortController().signal);
  expect(localStorage.getItem(offlineMarker)).toBeNull();
  expect(offlineCheck(rows[0],'ada')).toBeUndefined();
  expect(editCheck(rows[0],'ada')).toBeUndefined();
  expect(downloadListing(old,'ada')).toBeUndefined();
  expect(downloadListing(rows,'ada')).toBeUndefined();
});

it('cannot republish a previous Owner download through a new account visit', async () => {
  send.mockResolvedValueOnce(list());
  const rows = await listProjects(new AbortController().signal);
  expect(downloadListing(rows,'ada')).toBeDefined();
  resetAccountScope();
  expect(downloadListing(rows,'ada')).toBeUndefined();
});

it('stops the editor immediately on a Trash receipt even if the refresh fails', async () => {
  const clean = {...store.getState().project,id:'sea'};
  store.setState({project:clean,playing:true,server:{role:'owner',id:'sea',accountId:'ada',revision:3,etag:'x',clean}});
  await mount();
  vi.spyOn(window,'confirm').mockReturnValue(true);
  send.mockResolvedValueOnce(reply({...trash,stateVersion:1})).mockRejectedValueOnce(new Error('lost'));
  await click('Move to Trash Harbor');
  expect(store.getState().playing).toBe(false);
  expect(store.getState().server?.liveStopped).toBe('denied');
  expect(host.textContent).not.toContain('Project moved to Trash.');
});

it('protects an edit that appeared during Trash confirmation', async () => {
  const clean = {...store.getState().project,id:'sea'};
  store.setState({project:clean,server:{role:'owner',id:'sea',accountId:'ada',revision:3,etag:'x',clean}});
  await mount();
  vi.spyOn(window,'confirm').mockImplementation(() => {
    store.setState({project:{...clean,name:'Pending'}});
    return true;
  });
  await click('Move to Trash Harbor');
  expect(send).toHaveBeenCalledOnce();
  expect(store.getState().project.name).toBe('Pending');
});

it('requires a fresh private library response before offering lifecycle controls', async () => {
  const result = list();
  result.headers.set('Cache-Control','public');
  await mount(result);
  expect(button('Archive Harbor')).toBeUndefined();
  expect(syncOffline).not.toHaveBeenCalled();
});

it('ignores a stale selection after a newer list replaced it in the same window', async () => {
  await mount();
  send.mockResolvedValueOnce(list([trash]));
  await listProjects(new AbortController().signal);
  await click('Archive Harbor');
  expect(send).toHaveBeenCalledTimes(2);
  expect(host.textContent).toMatch(/changed/i);
});
