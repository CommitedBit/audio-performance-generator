import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { accountRequest, requestSession, type Project, type Session } from '../api/accounts';
import Permissions from './Permissions';
import ProjectAccess from './ProjectAccess';

type Access = { session: Session; projects: Project[] };

function projectLabels(projects: Project[]) {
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

async function loadAccess(signal: AbortSignal, retry = true): Promise<Access> {
  const session = await requestSession('GET', undefined, signal);
  if (typeof session === 'string') return { session, projects: [] };
  const response = await accountRequest('projects', 'GET', undefined, signal, session.id);
  if (response.status === 401 && retry) return loadAccess(signal, false);
  if (response.status !== 200) throw new Error('Projects unavailable');
  const { projects } = await response.json();
  if (!Array.isArray(projects)) throw new Error('Invalid projects');
  return { session, projects };
}

export default function InvitationsPage() {
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    // Discard codes and unfinished credentials when leaving this tab. A
    // different account may own the cookie when this page becomes visible.
    const hide = () => setVisible(false);
    const check = () => setVisible(!document.hidden);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);

  return (
    <div className="panel account invitations">
      <div className="row"><h1>Invitations</h1><span className="spacer" /><Link to="/account">Account</Link></div>
      {window.location.protocol !== 'https:'
        ? <p>Open this server over HTTPS to use invitations.</p>
        : visible && <InvitationForms />}
    </div>
  );
}

const loginProps = {
  name: 'login', required: true, maxLength: 64, autoCapitalize: 'none', spellCheck: false,
  pattern: '[A-Za-z0-9._\\-]+', title: 'Use letters A–Z, numbers, periods, underscores or hyphens.',
};

function InvitationForms() {
  const [expanded, setExpanded] = useState<string>();
  const [access, setAccess] = useState<Access>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const feedback = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error || notice) feedback.current?.focus();
  }, [error, notice]);

  useEffect(() => {
    const ac = new AbortController();
    loadAccess(ac.signal)
      .then(result => { if (!ac.signal.aborted) setAccess(result); })
      .catch(() => { if (!ac.signal.aborted) setError('Could not check access. Reopen Invitations from Account.'); });
    return () => ac.abort();
  }, [revision]);

  const refresh = useCallback((reason?: string) => {
    setExpanded(undefined);
    setAccess(undefined);
    setRevision(n => n + 1);
    if (reason) {
      setCode('');
      setNotice('');
      setError(reason);
    }
  }, []);

  const updateProject = useCallback((project: Project) => {
    // A fresh access check can remove ownership and its invitation controls.
    setAccess(prev => prev && {
      ...prev, projects: prev.projects.map(p => p.id === project.id ? project : p),
    });
  }, []);

  const account = typeof access?.session === 'object' ? access.session : null;
  const label = projectLabels(access?.projects ?? []);
  const owned = access?.projects.filter(p => p.role === 'owner') ?? [];

  function toggle(key: string) {
    setCode('');
    setNotice('');
    setError('');
    setExpanded(expanded === key ? undefined : key);
  }

  function submit(action: 'create' | 'project' | 'full' | 'accept') {
    return async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (busy || !access || document.hidden) return;
      const form = event.currentTarget;
      const data = Object.fromEntries(new FormData(form));
      form.reset();
      setExpanded(undefined);
      setCode('');
      setNotice('');
      setError('');
      setBusy(true);
      try {
        const path = action === 'create' ? 'projects' : action === 'accept' ? 'invitations/accept' : 'invitations';
        const payload = path === 'invitations' ? { ...data, kind: action } : data;
        const response = await accountRequest(path, 'POST', JSON.stringify(payload), undefined, account?.id);
        if (response.status === 401) {
          setError('Your session changed. Check the account before trying again.');
          refresh();
        } else if (response.status === 403) {
          setError(action === 'accept'
            ? 'Check the invited login and code. The invitation may be expired or already used.'
            : 'You do not have permission to do that.');
        } else if (response.status === 400) {
          setError('Check the details and try again.');
        } else if (action === 'accept' && response.status === 200) {
          setNotice(account ? 'Invitation accepted.' : 'Account created. Sign in to continue.');
          if (account) refresh();
        } else if (action === 'create' && response.status === 201) {
          const project: Project = await response.json();
          setAccess({ ...access, projects: [...access.projects, project] });
          setNotice('Private project created.');
        } else if (path === 'invitations' && response.status === 201) {
          const result = await response.json();
          if (!result?.code || typeof result.code !== 'string') throw new Error('Missing code');
          setCode(result.code);
          setNotice('Invitation created. Share the code privately with ' + data.login + '.');
        } else {
          throw new Error('Request failed');
        }
      } catch {
        // An error body can contain submitted secrets.
        setError('Could not confirm the result. Check your account before trying again.');
      } finally {
        setBusy(false);
      }
    };
  }

  return (
    <>
      <div ref={feedback} tabIndex={-1}>
        {error && <p role="alert" className="error">{error}</p>}
        <p role="status">{busy ? 'Working…' : notice || (!access && !error ? 'Checking access…' : '')}</p>
      </div>
      {code && (
        <div className="row">
          <code>{code}</code>
          <button onClick={() => { setCode(''); setNotice(''); }}>Hide code</button>
        </div>
      )}
      {access?.session === 'disabled' && <p>Accounts are not enabled on this server.</p>}
      {access && access.session !== 'disabled' && (
        <fieldset disabled={busy}>
          {account ? (
            <>
              <p>Signed in as {account.name} · {account.kind === 'full' ? 'Full account' : 'Guest'}</p>
              <button type="button" aria-expanded={expanded === 'voices'} onClick={() => toggle('voices')}>
                Voice permissions
              </button>
              {expanded === 'voices' && <Permissions accountId={account.id} onDenied={refresh} />}
              <h2>Your projects</h2>
              <p className="muted">Choose a project to check sharing and track names. Timeline clips and audio generation remain separate.</p>
              {access.projects.length ? (
                <ul className="project-list">
                  {access.projects.map(p => (
                    <li key={p.id}>
                      <button type="button" aria-expanded={expanded === p.id}
                        aria-label={'Project access for ' + label(p)} onClick={() => toggle(p.id)}>
                        {label(p)} · {p.role}
                      </button>
                      {expanded === p.id && (
                        <ProjectAccess id={p.id} label={label(p)} accountId={account.id}
                          onUpdate={updateProject} onDenied={refresh} />
                      )}
                    </li>
                  ))}
                </ul>
              ) : <p>No projects yet.</p>}
              {account.kind === 'full' ? (
                <form method="post" onSubmit={submit('create')}>
                  <label>Project title<input name="title" required maxLength={160} /></label>
                  <button type="submit">Create private project</button>
                </form>
              ) : <p>Guests can join invited projects. A full account is required to create one.</p>}
            </>
          ) : (
            <p>Already have an account? <Link to="/account">Sign in</Link> before accepting your invitation.</p>
          )}
          <h2>{account ? 'Join with a code' : 'Create an invited account'}</h2>
          <form method="post" autoComplete="off" onSubmit={submit('accept')}>
            <label>Invitation code<input name="code" type="password" autoComplete="one-time-code" required /></label>
            {!account && (
              <>
                <label>New login<input {...loginProps} autoComplete="username" /></label>
                <label>New password<input name="password" type="password" autoComplete="new-password"
                  minLength={15} required /></label>
                <small>Use the invited login and a password of 15–128 characters.</small>
              </>
            )}
            <button type="submit">{account ? 'Accept invitation' : 'Create invited account'}</button>
          </form>
          {(owned.length > 0 || account?.admin) && (
            <>
              <h2>Invite someone</h2>
              <p className="muted">Share each code privately with the invited login. It works once within seven days and disappears when you leave this tab.</p>
              {owned.length > 0 && (
                <form method="post" autoComplete="off" onSubmit={submit('project')}>
                  <label>Project<select key={owned.length} name="projectId" aria-label="Project" required>
                    {owned.length > 1 && <option value="">Choose a project</option>}
                    {owned.map(p => <option key={p.id} value={p.id}>{label(p)}</option>)}
                  </select></label>
                  <label>Role<select name="role" aria-label="Role">
                    <option value="listener">Listener</option>
                    <option value="viewer">Viewer</option>
                    <option value="editor">Editor</option>
                  </select></label>
                  <label>Project invitee login<input {...loginProps} /></label>
                  <button type="submit">Create project invitation</button>
                </form>
              )}
              {account?.admin && (
                <form method="post" autoComplete="off" onSubmit={submit('full')}>
                  <label>Full account login<input {...loginProps} /></label>
                  <button type="submit">Create full invitation</button>
                </form>
              )}
            </>
          )}
        </fieldset>
      )}
    </>
  );
}
