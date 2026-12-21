export type Session = 'disabled' | 'signed out' | {
  id: string; name: string; kind: 'full' | 'guest'; admin: boolean;
};
export type Project = { id: string; title: string; role: 'owner' | 'editor' | 'viewer' | 'listener' };
type ProjectPath = `projects/${string}/${'access' | 'tracks' | 'members' | 'permissions'}`;
type Method = 'GET' | 'POST' | 'DELETE';

export class InvalidLogin extends Error {}

export function accountRequest(
  path: 'session' | 'projects' | 'voice-permissions' | ProjectPath | 'invitations' | 'invitations/accept',
  method: Method, body?: string, signal?: AbortSignal, accountId?: string,
) {
  // The editor client can target another host and attaches the shared key.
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
  if (method === 'GET' && response.status === 401) return 'signed out';
  if (method === 'POST' && response.status === 401) throw new InvalidLogin();
  if (method === 'DELETE' && response.status === 204) return 'signed out';
  if (method !== 'DELETE' && response.status === 200) {
    const account = await response.json();
    if (typeof account?.id === 'string' && account.id && typeof account.name === 'string' &&
      (account.kind === 'full' || account.kind === 'guest') && typeof account.admin === 'boolean') {
      return account;
    }
  }
  throw new Error('Session request failed');
}
