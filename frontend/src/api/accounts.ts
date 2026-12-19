export type Session = 'disabled' | 'signed out' | {
  id: string; name: string; kind: 'full' | 'guest'; admin: boolean;
};
export type Project = { id: string; title: string; role: 'owner' | 'editor' | 'viewer' | 'listener' };
type ProjectPath = `projects/${string}/${'access' | 'tracks' | 'members' | 'permissions'}`;
type Method = 'GET' | 'POST' | 'DELETE';

// The production entry point waits for the session probe before mounting.
// Once a session endpoint responds, never fall back to a key on this page.
export let currentSession: Session = 'disabled';
export let mediaApiBase: string = import.meta.env.VITE_API_BASE ?? '/api';

export class InvalidLogin extends Error {}

export function accountRequest(
  path: 'session' | 'projects' | 'voice-permissions' | ProjectPath | 'invitations' | 'invitations/accept',
  method: Method, body?: string, signal?: AbortSignal, accountId?: string,
) {
  // A legacy editor can target another host and attach the shared key.
  // Passwords and the browser-managed session must stay on this origin.
  const deadline = AbortSignal.timeout(15_000);
  const headers = new Headers();
  if (body) headers.set('Content-Type', 'application/json');
  // Reject a mutation if another tab has switched the session cookie.
  if (accountId) headers.set('X-Story-Account', accountId);
  return fetch('/api/v1/' + path, {
    method, body, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers,
    credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
  });
}

export async function requestSession(method: Method, body?: string, signal?: AbortSignal): Promise<Session> {
  const response = await accountRequest('session', method, body, signal);
  if (response.status === 404) return 'disabled';
  if (method === 'POST' && response.status === 401) throw new InvalidLogin();
  let next: Session;
  if ((method === 'GET' && response.status === 401) || (method === 'DELETE' && response.status === 204)) {
    next = 'signed out';
  } else if (method !== 'DELETE' && response.status === 200) {
    const account = await response.json();
    if (typeof account?.id !== 'string' || !account.id || typeof account.name !== 'string' ||
      (account.kind !== 'full' && account.kind !== 'guest') || typeof account.admin !== 'boolean') {
      throw new Error('Invalid session');
    }
    next = account;
  } else {
    throw new Error('Session request failed');
  }
  signal?.throwIfAborted();
  mediaApiBase = '/api';
  currentSession = next;
  return next;
}
