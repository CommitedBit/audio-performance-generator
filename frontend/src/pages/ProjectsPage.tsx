import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { currentSession, projectLabels, type Session } from '../api/accounts';
import { downloadProject } from '../api/downloads';
import { hasPendingDrafts } from '../store/useDrafts';
import EditorAvailability from '../components/EditorAvailability';
import {
  CopyUnconfirmed, copyProject, createProject, listProjects, openProject, renameProject, type LibraryProject,
} from '../api/library';
import useProjectStore, { type ProjectState } from '../store/useProjectStore';
import './ProjectsPage.css';

type Account = Exclude<Session, string>;
type Downloads = { downloaded?: ReadonlySet<string> };
type Editing = { action: 'create' } | { action: 'rename' | 'copy'; row: LibraryProject };
const tabs = ['Owned', 'Shared', 'Downloaded'] as const;
type Tab = typeof tabs[number];
const roles = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer', listener: 'Listener' };
const controls = {
  create: { label: 'Project title', submit: 'Create project', description: undefined },
  rename: { label: 'New title', submit: 'Save title', description: 'project-target' },
  copy: { label: 'Copy title', submit: 'Create copy', description: 'project-target copy-terms' },
};
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function ProjectsPage({ downloaded }: Downloads) {
  if (typeof currentSession === 'string') {
    return (
      <section className="panel projects">
        <h1>Projects</h1>
        {currentSession === 'disabled'
          ? <p>Server projects require accounts on this server.</p>
          : <p><Link to="/account">Sign in</Link> to see your projects.</p>}
        {currentSession !== 'disabled' && <EditorAvailability />}
      </section>
    );
  }
  return <Library key={currentSession.id + '/' + currentSession.kind} account={currentSession} downloaded={downloaded} />;
}

function edited(row: LibraryProject) {
  // Listener access to a mix should reveal nothing about work on the draft.
  return row.role === 'listener' ? null : row.updatedAt;
}

function canCopy(account: Account, row: LibraryProject) {
  return account.kind === 'full' && (row.role === 'owner' || (row.role === 'editor' && row.canCopy === true));
}

// Only timeline edits affect the saved copy. Private drafts stay with the original.
function pendingTimeline({ server, project, saving, saveError }: ProjectState, accountId: string) {
  return server?.accountId === accountId && (saving || saveError || server.clean !== project) ? server.id : undefined;
}

function Library({ account, downloaded }: Downloads & { account: Account }) {
  const navigate = useNavigate();
  const server = useProjectStore(s => s.server);
  const saving = useProjectStore(s => s.saving);
  const project = useProjectStore(s => s.project);
  const pending = useProjectStore(s => pendingTimeline(s, account.id));
  const [rows, setRows] = useState<LibraryProject[]>();
  const [tab, setTab] = useState<Tab>(account.kind === 'full' ? 'Owned' : 'Shared');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('recent');
  const [editing, setEditing] = useState<Editing>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [progress, setProgress] = useState('Checking projects…');
  const busy = !!progress;
  const scope = useRef<AbortController>(null);
  const running = useRef(false);

  function failure(reason: unknown) {
    // A failed read or write can indicate that project access has changed.
    setRows(undefined);
    setEditing(undefined);
    // A lost reply can hide a committed copy. Refresh must show the writer
    // all owned projects, even if the source was in a filtered Shared list.
    if (reason instanceof CopyUnconfirmed) {
      setTab('Owned');
      setSearch('');
    }
    setError(reason instanceof Error ? reason.message : 'Could not check projects. Please refresh.');
  }

  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    const { signal } = controller;
    listProjects(signal)
      .then(result => { if (!signal.aborted) setRows(result); })
      .catch(reason => { if (!signal.aborted) failure(reason); })
      .finally(() => { if (!signal.aborted) setProgress(''); });
    return () => controller.abort();
  }, []);

  async function run(action: (signal: AbortSignal) => Promise<void>, message = 'Checking projects…') {
    const signal = scope.current?.signal;
    // Two submits can arrive before React disables the button.
    if (busy || running.current || !signal || signal.aborted) return;
    running.current = true;
    setProgress(message);
    setNotice('');
    setError('');
    try {
      await action(signal);
    } catch (reason) {
      if (!signal.aborted) failure(reason);
    } finally {
      running.current = false;
      if (!signal.aborted) setProgress('');
    }
  }

  async function refresh(signal: AbortSignal) {
    setEditing(undefined);
    setRows(undefined);
    const result = await listProjects(signal);
    if (!signal.aborted) setRows(result);
  }

  function canDownload(row: LibraryProject) {
    if (server?.id === row.id && server.liveStopped) return false;
    return row.role === 'owner' || (row.role === 'editor' && row.canDownload === true);
  }

  function download(row: LibraryProject) {
    if (typeof currentSession === 'string' || currentSession.id !== account.id || !canDownload(row)) return;
    // Drafts can finish saving while Projects is open. Check at the click
    // so a completed save doesn't leave the download blocked until reload.
    const state = useProjectStore.getState();
    const open = state.server;
    if (open?.accountId === account.id && open.id === row.id &&
        (pendingTimeline(state, account.id) || hasPendingDrafts() || open.liveStopped ||
         open.placement?.phase === 'pending' || open.placement?.phase === 'retry')) {
      setNotice('');
      setError('Save the timeline and private drafts in Editor before downloading this project.');
      return;
    }
    void run(async signal => {
      const { revision, recordings } = await downloadProject(row, signal);
      if (signal.aborted || typeof currentSession === 'string' || currentSession.id !== account.id) return;
      const count = recordings === 1 ? '1 recording' : recordings + ' recordings';
      setNotice(`Stored revision ${revision} and ${count} on this device. Offline verification pending.`);
    }, 'Downloading ' + label(row) + '…');
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing) return;
    if (editing.action === 'copy') {
      if (typeof currentSession === 'string' || currentSession.id !== account.id || !canCopy(currentSession, editing.row)) return;
      if (pendingTimeline(useProjectStore.getState(), account.id) === editing.row.id) return;
    }
    const title = String(new FormData(event.currentTarget).get('title') ?? '').trim();
    if (!title || title.includes('\0') || [...title].length > 160) {
      setError('Enter a project title of up to 160 characters.');
      return;
    }
    void run(async signal => {
      if (editing.action === 'create') {
        await createProject(title, signal);
        if (signal.aborted) return;
        setTab('Owned');
        setSearch('');
        setNotice('Private project created.');
        await refresh(signal);
      } else if (editing.action === 'copy') {
        const created = await copyProject(editing.row, title, signal);
        if (signal.aborted) return;
        setRows(prev => prev && [created, ...prev]);
        setTab('Owned');
        setSearch('');
        setEditing(undefined);
        setNotice('Private copy created.');
      } else {
        const updated = await renameProject(editing.row, title, signal);
        if (signal.aborted) return;
        setRows(prev => prev?.map(p => p.id === updated.id ? updated : p));
        setEditing(undefined);
        setNotice('Project renamed.');
      }
    });
  }

  function edit(next?: typeof editing) {
    setEditing(next);
    setError('');
    setNotice('');
  }

  function selectTab(next: Tab) {
    setTab(next);
    edit();
  }

  function tabsKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const index = tabs.indexOf(tab);
    const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectTab(tabs[next]);
    document.getElementById('projects-' + tabs[next])?.focus();
  }

  function sync(row: LibraryProject) {
    if (server?.accountId !== account.id || server.id !== row.id) return 'On server';
    const dirty = server.clean !== project;
    const newer = row.revision !== null && row.revision > server.revision;
    if (newer) return dirty ? 'Unsaved edits · Newer version on server' : 'Newer version on server';
    if (dirty) return saving ? 'Saving…' : 'Unsaved edits';
    return row.revision === null ? 'Sync unknown' : 'Synced to server';
  }

  const label = projectLabels(rows ?? []);
  const query = search.trim().toLocaleLowerCase();
  const visible = (rows ?? []).filter(row => {
    if (tab === 'Downloaded') {
      return downloaded?.has(row.id) && canDownload(row);
    }
    return tab === 'Owned' ? row.role === 'owner' : row.role !== 'owner';
  }).filter(row => row.title.toLocaleLowerCase().includes(query)).sort((a, b) => {
    const recent = sort === 'recent' ? (edited(b) ?? -1) - (edited(a) ?? -1) : 0;
    return recent || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
  });

  return (
    <section className="projects">
      <header className="projects-header">
        <div>
          <h1>Projects</h1>
          <span className="muted">Signed in as {account.name}</span>
        </div>
        <div className="projects-actions">
          <button disabled={busy} aria-label="Refresh projects" onClick={() => run(refresh)}>Refresh</button>
          {account.kind === 'full' && rows && (
            <button className="projects-primary" disabled={busy} onClick={() => edit({ action: 'create' })}>New project</button>
          )}
        </div>
      </header>
      <EditorAvailability />
      {editing && (
        <form className="panel" onSubmit={submit} key={editing.action === 'create' ? 'new' : editing.action + editing.row.id}>
          {editing.action !== 'create' && <strong id="project-target">
            {editing.action === 'copy' ? 'Copy' : 'Rename'} {label(editing.row)}
          </strong>}
          {editing.action === 'copy' && (
            <p className="copy-terms muted" id="copy-terms">
              Your independent, private copy includes the latest saved timeline, dialogue and full recordings.
              It excludes other members, voice permissions, private drafts, the approved mix and unplaced takes.
            </p>
          )}
          <label>
            {controls[editing.action].label}
            <input name="title" maxLength={editing.action === 'copy' ? undefined : 160} required autoFocus disabled={busy}
              aria-describedby={controls[editing.action].description}
              autoComplete="off" defaultValue={editing.action === 'rename' ? editing.row.title : ''} />
          </label>
          <div className="projects-actions">
            <button type="submit" className="projects-primary"
              disabled={busy || (editing.action === 'copy' && editing.row.id === pending)}>
              {controls[editing.action].submit}
            </button>
            <button type="button" disabled={busy} onClick={() => edit()}>Cancel</button>
          </div>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <div role="status">{progress || notice}</div>
      {rows && (
        <div className="panel projects-library">
          <div role="tablist" aria-label="Project categories">
            {tabs.map(name => (
              <button key={name} role="tab" aria-selected={tab === name} tabIndex={tab === name ? 0 : -1}
                id={'projects-' + name} aria-controls="projects-results" disabled={busy}
                onClick={() => selectTab(name)} onKeyDown={tabsKeyDown}>{name}</button>
            ))}
          </div>
          <div role="tabpanel" id="projects-results" aria-labelledby={'projects-' + tab}>
            <div className="projects-filter">
              <input type="search" aria-label="Search by title" placeholder="Search by title"
                value={search} onChange={event => setSearch(event.target.value)} />
              <select aria-label="Sort projects" value={sort} onChange={event => setSort(event.target.value)}>
                <option value="recent">Recently edited</option>
                <option value="title">Title</option>
              </select>
            </div>
            {visible.length === 0 ? (
              <div className="projects-empty" aria-live="polite">
                {query ? 'No matching projects' : tab === 'Downloaded' ? 'No downloaded projects'
                  : tab === 'Shared' ? 'No projects shared with you' : 'No projects of your own'}
                {tab === 'Downloaded' && !query && (
                  <p className="muted">Only complete downloads for this account appear here. Opening a project still requires a connection.</p>
                )}
              </div>
            ) : (
              <ul>
                {visible.map(row => {
                  const name = label(row);
                  const timestamp = edited(row);
                  const copyable = canCopy(account, row);
                  const blocked = copyable && pending === row.id;
                  return (
                    <li key={row.id}>
                      <div>
                        <h2>{name}</h2>
                        <div className="projects-meta">
                          <span className="projects-role">{roles[row.role]}</span>
                          {row.role === 'listener' ? <span>Approved mix only</span> : (
                            <>
                              {timestamp === null ? <span>Edit date unknown</span> : (
                                <time dateTime={new Date(timestamp).toISOString()}>Edited {date.format(timestamp)}</time>
                              )}
                              <span>{sync(row)}</span>
                            </>
                          )}
                        </div>
                        {blocked && <span id="copy-blocked" className="small warn">
                          Save the timeline in Editor before copying.
                        </span>}
                      </div>
                      {row.role !== 'listener' && (
                        <div className="projects-actions">
                          {row.role === 'owner' && (
                            <button disabled={busy} aria-label={'Rename ' + name}
                              onClick={() => edit({ action: 'rename', row })}>Rename</button>
                          )}
                          {copyable && (
                            <button disabled={busy || blocked} aria-label={'Copy project ' + name}
                              aria-describedby={blocked ? 'copy-blocked' : undefined}
                              onClick={() => edit({ action: 'copy', row })}>Copy project</button>
                          )}
                          {canDownload(row) && (
                            <button disabled={busy} aria-label={'Download project ' + name}
                              onClick={() => download(row)}>Download</button>
                          )}
                          <button disabled={busy} aria-label={'Open ' + name} onClick={() => run(async signal => {
                            if (await openProject(row, signal) && !signal.aborted) navigate('/');
                          })}>Open</button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
