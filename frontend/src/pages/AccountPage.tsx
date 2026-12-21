import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { InvalidLogin, requestSession, type Session } from '../api/accounts';
import useProjectStore from '../store/useProjectStore';
import { hasPendingDrafts } from '../store/useDrafts';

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
    requestSession('GET', undefined, ac.signal)
      .then(result => { if (!ac.signal.aborted) setSession(result); })
      .catch(() => { if (!ac.signal.aborted) setError(checkError); })
      .finally(() => { if (!ac.signal.aborted) setBusy(false); });
    return () => ac.abort();
  }, []);

  async function update(method: 'GET' | 'POST' | 'DELETE', body?: string) {
    if (busy) return;
    form.current?.reset();
    if (method !== 'GET' && (useProjectStore.getState().project.clips.length || hasPendingDrafts()) &&
      !window.confirm('This will close unsaved timelines and prompts in other open tabs as well. Existing recordings will remain. Continue?')) {
      return;
    }

    if (method !== 'GET') onChanging(true);
    setBusy(true);
    setError('');
    try {
      const next = await requestSession(method, body);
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
        On servers with accounts, sign in to access your recordings and invitations.
        A full account can generate personal audio. Shared projects have separate permissions.
      </p>
      {signedIn && <p>Switching accounts or signing out closes unsaved timelines and prompts in all tabs of this browser.</p>}
      <p role="status">
        {busy ? 'Checking session…'
          : session === 'disabled' ? 'Accounts are not enabled on this server.'
          : signedIn ? 'Signed in as ' + session.name
          : session === 'signed out' ? 'Signed out' : 'Session unknown'}
      </p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="row">
        <button disabled={busy} onClick={() => update('GET')}>Check session</button>
        {secure && session && session !== 'disabled' && !busy && <Link to="/invitations">Invitations</Link>}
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
