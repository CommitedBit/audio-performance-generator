import { accountSignal, lockDownloads, resetAccountScope } from './accountScope';

export type Session = 'disabled' | 'signed out' | {
  id: string; name: string; kind: 'full' | 'guest'; admin: boolean;
};
export type Project = { id: string; title: string; role: 'owner' | 'editor' | 'viewer' | 'listener' };
type ProjectPath = `projects/${string}/${'access' | 'tracks' | 'members' | 'permissions'}`;
type Method = 'GET' | 'POST' | 'DELETE';
type LibraryPath = 'projects?view=library' | `projects/${string}` | `audio/${string}` | 'jobs' | `jobs/${string}`;

// The production entry point waits for the session probe before mounting.
// Once a session endpoint responds, never fall back to a key on this page.
export let currentSession: Session = 'disabled';
export let mediaApiBase: string = import.meta.env.VITE_API_BASE ?? '/api';

export class InvalidLogin extends Error {}

export function expireAccount() {
  if (typeof currentSession === 'object') {
    currentSession = 'signed out';
    resetAccountScope();
  }
}

export async function accountRequest(
  path: 'session' | 'projects' | 'voice-permissions' | ProjectPath | 'invitations' | 'invitations/accept' | LibraryPath,
  method: Method | 'PUT', body?: string, signal?: AbortSignal, accountId?: string,
  options?: { ifMatch?: string; projectId?: string; requestId?: string; since?: string; editBase?: string;
    recoverEdit?: boolean; restoreVersion?: string; watchRole?: string; downloadTag?: string;
    mix?: { preview: string; sha256: string } },
) {
  // A complete recording can be hundreds of MB. Keep interactive requests
  // on their shorter deadline while the server checks a download's files.
  const download = options?.downloadTag || /^projects\/[\w-]+\/download$/.test(path);
  const render = method === 'POST' && (path.endsWith('/mix/preview') || /\/versions\/\d+\/play$/.test(path));
  const listen = method === 'GET' && path === `projects/${options?.projectId}/mix/listen`;
  const deadline = AbortSignal.timeout(download || render || listen ? 600_000 : 15_000);
  const headers = new Headers();
  if (body) headers.set('Content-Type', 'application/json');
  // Reject a mutation if another tab has switched the session cookie.
  if (accountId) headers.set('X-Story-Account', accountId);
  if (options?.ifMatch) headers.set('If-Match', options.ifMatch);
  if (options?.restoreVersion) headers.set('X-Story-Version', options.restoreVersion);
  if (options?.mix) {
    headers.set('X-Story-Mix-Preview', options.mix.preview);
    headers.set('X-Story-Mix-SHA256', options.mix.sha256);
  }
  if (options?.editBase) {
    headers.set('X-Story-Base', options.editBase);
    // Cached clients cannot verify a renamed story after the gateway accepts an edit.
    if (method === 'POST' && options.projectId && path === `projects/${options.projectId}/edits`) {
      headers.set('X-Story-Title-Merge', '1');
    }
  }
  if (options?.recoverEdit) headers.set('X-Story-Recover', '1');
  if (options?.since) headers.set('X-Story-Since', options.since);
  if (options?.watchRole) headers.set('X-Story-Watch', options.watchRole);
  if (options?.downloadTag) headers.set('X-Story-Download', options.downloadTag);
  if (options?.projectId) headers.set('X-Story-Project', options.projectId);
  if (options?.requestId) headers.set('X-Story-Request', options.requestId);
  const scope = accountSignal();
  const signals = signal ? [signal, deadline] : [deadline];
  if (path !== 'session') signals.push(scope);
  // A legacy editor can target another host and attach the shared key.
  // Passwords and the browser-managed session must stay on this origin.
  const response = await fetch('/api/v1/' + path, {
    method, body, signal: AbortSignal.any(signals),
    headers,
    // WebKit can reject both a final heartbeat and the pagehide leave
    // during navigation. Reserve keepalive for these small presence updates.
    keepalive: method === 'POST' && !!options?.projectId && path === `projects/${options.projectId}/activity`,
    credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (path !== 'session') {
    scope.throwIfAborted();
    if (response.status === 401) expireAccount();
    // A project write can be the first response to reveal a lost role.
    // A separate approval grant can be absent even with full editing and download rights.
    const mixCheck = method === 'GET' && path === `projects/${options?.projectId}/mix/approval`;
    if (response.status === 403 && !mixCheck && (
      (method === 'GET' && (options?.projectId || path.startsWith('projects/') || path === 'projects?view=library')) ||
      /^projects\/[\w-]+\/(edits|drafts\/(voice|music|sfx))$/.test(path))) {
      lockDownloads();
    }
  }
  return response;
}

export async function requestSession(method: Method, body?: string, signal?: AbortSignal): Promise<Session> {
  const scope = accountSignal();
  const response = await accountRequest('session', method, body, signal);
  signal?.throwIfAborted();
  if (method === 'GET') scope.throwIfAborted();
  if (response.status === 404) {
    // A later outage cannot turn an account tab back into a shared-key client.
    lockDownloads();
    expireAccount();
    return 'disabled';
  }
  if (method === 'POST' && response.status === 401) throw new InvalidLogin();
  let next: Session;
  if ((method === 'GET' && response.status === 401) || (method === 'DELETE' && response.status === 204)) {
    next = 'signed out';
  } else if (method !== 'DELETE' && response.status === 200) {
    // Headers can already have changed the session cookie, even when
    // reading the new identity fails partway through the response.
    if (method === 'POST') lockDownloads();
    const account = await response.json().catch(() => { throw new Error('Invalid session'); });
    if (typeof account?.id !== 'string' || !account.id || typeof account.name !== 'string' ||
      (account.kind !== 'full' && account.kind !== 'guest') || typeof account.admin !== 'boolean') {
      throw new Error('Invalid session');
    }
    next = account;
  } else {
    throw new Error('Session request failed');
  }
  signal?.throwIfAborted();
  if (method === 'GET') scope.throwIfAborted();
  const previous = currentSession;
  mediaApiBase = '/api';
  currentSession = next;
  const changed = typeof previous === 'object' && typeof next === 'object'
    ? previous.id !== next.id || previous.kind !== next.kind || previous.admin !== next.admin
    : previous !== next;
  if (changed || method !== 'GET') resetAccountScope(method !== 'GET');
  return next;
}

export function projectLabels(projects: Project[]) {
  // Titles can repeat. Use the same identifying text in the list and picker.
  const titles = new Map<string, number>();
  const prefixes = new Map<string, number>();
  for (const { title, id } of projects) {
    titles.set(title, (titles.get(title) ?? 0) + 1);
    const prefix = id.slice(0, 8);
    prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1);
  }
  return ({ title, id }: Project) => {
    if (titles.get(title) === 1) return title;
    const prefix = id.slice(0, 8);
    return (prefixes.get(prefix) === 1 ? prefix : id) + ' · ' + title;
  };
}
