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

const purgeButton = 'Delete permanently Harbor';
const purged = 'Project permanently deleted.';
function supported(rows: unknown[] = [trash], mode = '1') {
  const result = list(rows,mode);
  result.headers.set('X-Story-Purge','1');
  return result;
}
const deleted = (extra = {}, status = 204) => new Response(null,{status,headers:{
  'Cache-Control':'no-store','X-Story-Purge':'1','X-Story-Project':'sea',...extra,
}});
async function inTrash(response = supported()) {
  await mount(response);
  await click('Trash');
  return vi.spyOn(window,'confirm').mockReturnValue(true);
}

it('asks the Owner about every irreversible effect and sends nothing on cancel', async () => {
  const confirm = await inTrash();
  confirm.mockReturnValueOnce(false);
  await click(purgeButton);
  expect(confirm).toHaveBeenCalledOnce();
  const message = confirm.mock.calls[0][0];
  expect(message).toContain('Permanently delete Harbor?');
  expect(message).toMatch(/cannot be undone/i);
  expect(message).toMatch(/named versions/i);
  expect(message).toMatch(/private drafts/i);
  expect(message).toMatch(/takes/i);
  expect(message).toMatch(/independent copies.*(stay|kept|unchanged|unaffected)/i);
  expect(message).toMatch(/offline changes.*sync/i);
  expect(send).toHaveBeenCalledOnce();
  expect(titles()).toEqual(['Harbor']);
  expect(button('Restore Harbor').disabled).toBe(false);
});

it('binds confirmation to the selected project when names coincide', async () => {
  const confirm = await inTrash(supported([{...active,id:'twin'},trash]));
  confirm.mockReturnValue(false);
  await click('Delete permanently sea · Harbor');
  expect(confirm.mock.calls[0][0]).toContain('Permanently delete sea · Harbor?');
  expect(send).toHaveBeenCalledOnce();
});

it('deletes exactly once with scoped preconditions and waits for a fresh library', async () => {
  const confirm = await inTrash(supported([{...trash,stateVersion:17}]));
  const finish = delayed();
  const action = button(purgeButton);
  act(() => { action.click(); action.click(); });
  expect(confirm).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledTimes(2);
  expect(titles()).toEqual(['Harbor']);
  expect(button(purgeButton).disabled).toBe(true);
  expect(button('Restore Harbor').disabled).toBe(true);
  expect(host.textContent).not.toContain(purged);
  const [url,init] = send.mock.calls[1];
  expect(url).toBe('/api/v1/projects/sea/purge');
  expect(init).toMatchObject({ method:'POST',cache:'no-store',redirect:'error',credentials:'same-origin',mode:'same-origin' });
  expect([...new Headers(init?.headers)]).toEqual([['content-type','application/json'],
    ['x-story-account','ada'],['x-story-project','sea']]);
  expect(JSON.parse(String(init?.body))).toEqual({stateVersion:'17',confirmation:'delete-project-and-named-versions'});
  const reload = delayed();
  await act(async () => finish(deleted()));
  expect(titles()).toEqual(['Harbor']);
  expect(host.textContent).not.toContain(purged);
  await act(async () => reload(supported([{...active,id:'twin',title:'Independent'}])));
  expect(send.mock.calls.map(c=>c[0])).toEqual([path,url,path]);
  expect(tab()).toBe('Trash');
  expect(host.textContent).toContain(purged);
  expect(titles()).toEqual([]);
  expect(button(purgeButton)).toBeUndefined();
  expect(vi.mocked(syncOffline).mock.calls.map(([rows])=>rows.map(r=>r.id))).toEqual([[],['twin']]);
  expect(vi.mocked(inspectDownloads).mock.calls.map(([rows])=>rows.map(r=>r.id))).toEqual([[],['twin']]);
  await click('Owned');
  expect(button('Open Independent')).toBeDefined();
});

it('never purges automatically and limits the action to Owner Trash with both capabilities', async () => {
  const confirm = vi.spyOn(window,'confirm').mockReturnValue(true);
  await mount(supported([active,{...archived,id:'one',title:'Hill'},{...trash,id:'two',title:'Sea'}]));
  expect(button('Delete permanently Harbor')).toBeUndefined();
  await click('Archived');
  expect(button('Delete permanently Hill')).toBeUndefined();
  await click('Trash');
  expect(button('Delete permanently Sea')).toBeDefined();
  for (const response of [supported([trash],'0'),list([trash])]) {
    send.mockResolvedValueOnce(response);
    await click('Refresh projects');
    expect(button(purgeButton)).toBeUndefined();
  }
  expect(confirm).not.toHaveBeenCalled();
  expect(send.mock.calls.every(([,init])=>init?.method==='GET')).toBe(true);
});

it('retires an offline deletion choice until a fresh online check', async () => {
  const confirm = await inTrash();
  expect(button(purgeButton)).toBeDefined();
  act(() => { window.dispatchEvent(new Event('offline')); });
  expect(button(purgeButton)).toBeUndefined();
  act(() => { window.dispatchEvent(new Event('online')); });
  expect(button(purgeButton)).toBeUndefined();
  send.mockResolvedValueOnce(supported());
  await click('Refresh projects');
  expect(button(purgeButton)).toBeDefined();
  expect(confirm).not.toHaveBeenCalled();
});

it('does not block a clean editor already stopped by Trash', async () => {
  const clean = {...store.getState().project,id:'sea'};
  store.setState({project:clean,server:{role:'owner',id:'sea',accountId:'ada',revision:3,etag:'x',clean}});
  await inTrash();
  expect(store.getState().server?.liveStopped).toBe('denied');
  send.mockResolvedValueOnce(deleted()).mockResolvedValueOnce(supported([]));
  await click(purgeButton);
  expect(host.textContent).toContain(purged);
  expect(store.getState().server?.liveStopped).toBe('denied');
});

it.each(['timeline','queue','draft','saving','error','placement'])('protects unsaved %s before permanent deletion', async mode => {
  const clean = {...store.getState().project,id:'sea'};
  const confirm = await inTrash();
  const drafts = await import('../store/useDrafts');
  if (mode==='draft') vi.spyOn(drafts,'hasPendingDrafts').mockReturnValue(true);
  act(() => store.setState({project:mode==='timeline'?{...clean,name:'Pending'}:clean,
    server:{role:'owner',id:'sea',accountId:'ada',revision:3,etag:'x',clean,liveStopped:'denied',
      placement:mode==='placement'?{phase:'retry',take:{kind:'speech',audioId:'a',duration:2,finishedAt:100}}:undefined},
    saving:mode==='saving',saveError:mode==='error'?{message:'Error',retry:vi.fn()}:undefined,
    pendingEdits:mode==='queue'?[{projectId:'sea',editId:'x',clipId:'c',baseRevision:3,kind:'gain',before:1,after:2}]:[]}));
  await click(purgeButton);
  expect(confirm).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();
  expect(host.querySelector('[role=alert]')?.textContent).toMatch(/unsaved|pending/i);
});

it.each(['offline','new work','changed listing','account'])('rechecks %s after deletion confirmation', async reason => {
  const confirm = await inTrash();
  confirm.mockImplementation(() => {
    if (reason==='offline') window.dispatchEvent(new Event('offline'));
    if (reason==='changed listing') localStorage.setItem('story.offline.check','another-tab');
    if (reason==='account') expireAccount();
    if (reason==='new work') {
      const clean = {...store.getState().project,id:'sea'};
      store.setState({project:{...clean,name:'New'},server:{role:'owner',id:'sea',accountId:'ada',revision:3,etag:'x',clean}});
    }
    return true;
  });
  await click(purgeButton);
  expect(confirm).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain(purged);
});

it.each([deleted({'X-Story-Project':'other'}),deleted({'X-Story-Purge':'0'}),deleted({'Cache-Control':'public'}),
  deleted({'Content-Range':'bytes 0-0/1'}),deleted({},200),new Response('sensitive detail',{status:503})])(
  'rejects incomplete deletion receipt %# without claiming success or repeating', async response => {
    await inTrash();
    send.mockResolvedValueOnce(response);
    await click(purgeButton);
    expect(host.querySelector('[role=alert]')?.textContent).toMatch(/deletion unconfirmed/i);
    expect(host.textContent).not.toContain('sensitive');
    expect(host.textContent).not.toContain(purged);
    expect(button(purgeButton)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

it.each([409,403])('reports stale or denied deletion %i without a second post', async status => {
  await inTrash();
  send.mockResolvedValueOnce(new Response(null,{status}));
  await click(purgeButton);
  expect(host.querySelector('[role=alert]')?.textContent).toMatch(status===409?/changed/i:/access/i);
  expect(host.textContent).not.toContain(purged);
  send.mockResolvedValueOnce(supported([restored]));
  await click('Refresh projects');
  expect(button(purgeButton)).toBeUndefined();
  expect(send.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1);
});

it('reports a lost deletion reply as unconfirmed and refreshes without retrying', async () => {
  await inTrash();
  send.mockRejectedValueOnce(new Error('sensitive detail'));
  await click(purgeButton);
  expect(host.querySelector('[role=alert]')?.textContent).toMatch(/Deletion unconfirmed.*Refresh Projects.*Trash/);
  expect(host.textContent).not.toContain('sensitive');
  send.mockResolvedValueOnce(supported([]));
  await click('Refresh projects');
  expect(host.textContent).not.toContain(purged);
  expect(send.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1);
});

it.each(['navigation','logout','offline'])('drops late deletion after %s', async mode => {
  await inTrash();
  const finish = delayed();
  await click(purgeButton);
  if (mode==='logout') act(expireAccount);
  if (mode==='navigation') act(() => root.render(null));
  if (mode==='offline') act(() => { window.dispatchEvent(new Event('offline')); });
  expect(send.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await act(async () => finish(deleted()));
  expect(host.textContent).not.toContain(purged);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([active,archived,trash])('never reopens a deleted row in a contradictory refresh %#', async row => {
  await inTrash();
  send.mockResolvedValueOnce(deleted()).mockResolvedValueOnce(supported([row]));
  await click(purgeButton);
  expect(host.textContent).not.toContain(purged);
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  expect(button(purgeButton)).toBeUndefined();
  expect(vi.mocked(syncOffline)).toHaveBeenCalledOnce();
  expect(vi.mocked(inspectDownloads)).toHaveBeenCalledOnce();
  send.mockResolvedValueOnce(supported([row]));
  await click('Refresh projects');
  expect(syncOffline).toHaveBeenCalledOnce();
  expect(inspectDownloads).toHaveBeenCalledOnce();
});

it('distinguishes a failed refresh after a valid deletion receipt', async () => {
  await inTrash();
  send.mockResolvedValueOnce(deleted()).mockRejectedValueOnce(new Error('sensitive'));
  await click(purgeButton);
  expect(host.querySelector('[role=alert]')?.textContent).toMatch(/deletion confirmed.*refresh projects/i);
  expect(host.textContent).not.toContain('sensitive');
  expect(host.textContent).not.toContain(purged);
  expect(button(purgeButton)).toBeUndefined();
  send.mockResolvedValueOnce(supported([]));
  await click('Refresh projects');
  expect(send.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1);
});

it.each(['','unexpected'])('checks the actual 204 body when a browser exposes a stream (%#)', async body => {
  await inTrash();
  const response = new Response(body,{ headers:deleted().headers });
  Object.defineProperty(response,'status',{ value:204 });
  send.mockResolvedValueOnce(response).mockResolvedValueOnce(supported([]));
  await click(purgeButton);
  if (body) expect(host.querySelector('[role=alert]')?.textContent).toMatch(/deletion unconfirmed/i);
  else expect(host.textContent).toContain(purged);
});

it('does not resume a stale list that arrived during a successful purge', async () => {
  await inTrash();
  const finish = delayed();
  await click(purgeButton);
  send.mockResolvedValueOnce(supported([restored]));
  const concurrent = await listProjects(new AbortController().signal);
  const access = downloadListing(concurrent,'ada')!;
  expect(access.aborted).toBe(false);
  send.mockResolvedValueOnce(supported([]));
  await act(async () => finish(deleted()));
  expect(access.aborted).toBe(true);
  expect(offlineCheck(concurrent[0],'ada')).toBeUndefined();
  expect(downloadListing(concurrent,'ada')).toBeUndefined();
  expect(button(purgeButton)).toBeUndefined();
});

it('drops a delayed 204 body after sign-out', async () => {
  await inTrash();
  const response = deleted();
  let finish!: () => void;
  vi.spyOn(response,'arrayBuffer').mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve(new ArrayBuffer(0));
  }));
  send.mockResolvedValueOnce(response);
  await click(purgeButton);
  expect(send).toHaveBeenCalledTimes(2);
  act(expireAccount);
  await act(async () => finish());
  expect(send).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain(purged);
});
