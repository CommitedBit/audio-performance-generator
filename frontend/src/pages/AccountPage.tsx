import { useEffect, useRef, useState } from 'react';
import useProjectStore from '../store/useProjectStore';

type Session = 'disabled' | 'signed out' | { id: string; name: string };
type Method = 'GET' | 'POST' | 'DELETE';

class InvalidLogin extends Error {}

async function request(method: Method, body?: string, signal?: AbortSignal): Promise<Session> {
  // The editor client can target another host and attaches the shared key.
  // Passwords and the browser-managed session must stay on this origin.
  const deadline = AbortSignal.timeout(15_000);
  const response = await fetch('/api/v1/session', {
    method, body, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status === 404) return 'disabled';
  if (method === 'GET' && response.status === 401) return 'signed out';
  if (method === 'POST' && response.status === 401) throw new InvalidLogin();
  if (method === 'DELETE' && response.status === 204) return 'signed out';
  if (method !== 'DELETE' && response.status === 200) {
    const account = await response.json();
    if (typeof account?.id === 'string' && typeof account.name === 'string') {
      return { id: account.id, name: account.name };
    }
  }
  throw new Error('Session request failed');
}

export default function AccountPage({ onChanging }: { onChanging: (busy: boolean) => void }) {
  const [session, setSession] = useState<Session>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const secure = window.location.protocol === 'https:';
  const signedIn = session && typeof session === 'object';
  const checkError = 'Could not check your session. Try again.';

  useEffect(() => {
    const ac = new AbortController();
    request('GET', undefined, ac.signal)
      .then(result => { if (!ac.signal.aborted) setSession(result); })
      .catch(() => { if (!ac.signal.aborted) setError(checkError); })
      .finally(() => { if (!ac.signal.aborted) setBusy(false); });
    return () => ac.abort();
  }, []);

  async function update(method: Method, body?: string) {
    if (busy) return;
    form.current?.reset();
    if (method !== 'GET' && useProjectStore.getState().project.clips.length &&
      !window.confirm('This will discard unsaved timeline changes in this tab. Existing audio will remain. Continue?')) {
      return;
    }

    if (method !== 'GET') onChanging(true);
    setBusy(true);
    setError('');
    try {
      const next = await request(method, body);
      // Opening this page or a failed switch must leave the timeline intact.
      // Only close this tab's in-memory project. Recorded audio stays put.
      if (method !== 'GET' && next !== 'disabled') {
        useProjectStore.setState(useProjectStore.getInitialState(), true);
      }
      setSession(next);
    } catch (cause) {
      // Never display a response body or a network error that may echo credentials.
      if (method === 'GET') {
        setSession(undefined);
        setError(checkError);
      } else if (cause instanceof InvalidLogin) {
        setError('Invalid login or password.');
      } else {
        setError(method === 'POST' ? 'Could not sign in. Try again.' : 'Could not sign out. Try again.');
      }
    } finally {
      if (method !== 'GET') onChanging(false);
      setBusy(false);
    }
  }

  return (
    <div className="panel account">
      <h1>Account</h1>
      <p className="muted">
        Accounts are optional. Signing in does not grant access to the editor or existing media.
        Signing out leaves the shared server key in this browser.
      </p>
      <p role="status">
        {busy ? 'Checking session…'
          : session === 'disabled' ? 'Accounts are not enabled on this server.'
          : signedIn ? 'Signed in as ' + session.name
          : session === 'signed out' ? 'Signed out' : 'Session unknown'}
      </p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row">
        <button disabled={busy} onClick={() => update('GET')}>Check session</button>
        {secure && signedIn && <button disabled={busy} onClick={() => update('DELETE')}>Sign out</button>}
      </div>
      {session && session !== 'disabled' && (secure ? (
        <form ref={form} method="post" onSubmit={event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          void update('POST', JSON.stringify({ login: data.get('login'), password: data.get('password') }));
        }}>
          <label>Login<input name="login" autoComplete="username" required disabled={busy} /></label>
          <label>Password<input name="password" type="password" autoComplete="current-password" required disabled={busy} /></label>
          <button disabled={busy} type="submit">{signedIn ? 'Switch account' : 'Sign in'}</button>
        </form>
      ) : <p>Open this server over HTTPS to sign in or sign out.</p>)}
    </div>
  );
}
