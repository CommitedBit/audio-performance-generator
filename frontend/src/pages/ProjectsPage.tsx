import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { currentSession, projectLabels, type Session } from '../api/accounts';
import { accountSignal, inspectionSignal } from '../api/accountScope';
import { syncOffline, type OfflineChoice, type Selection, type SyncResult } from '../api/offlineSync';
import { DownloadError, downloadProject, inspectDownloads } from '../api/downloads';
import { hasPendingDrafts } from '../store/useDrafts';
import ApprovedMix from '../components/ApprovedMix';
import EditorAvailability from '../components/EditorAvailability';
import OfflineDeadline from '../components/OfflineDeadline';
import { editorWindow } from '../api/offlineLibrary';
import {
  changeLifecycle, checkPurge, purgeProject, type LifecycleAction, type ProjectList,
  CopyUnconfirmed, copyProject, createProject, listProjects, openProject, renameProject, type LibraryProject,
} from '../api/library';
import useProjectStore, { type ProjectState } from '../store/useProjectStore';
import './ProjectsPage.css';

type Account = Exclude<Session, string>;
type Checks = Awaited<ReturnType<typeof inspectDownloads>>;
const downloadStatus = {
  verified: 'Download verified', incomplete: 'Download incomplete', unavailable: 'Download check unavailable',
  paused: 'Offline access paused',
};

function statusOf(check: ReturnType<Checks['get']>) {
  return typeof check === 'object' ? 'verified' : check;
}
type Editing = { action: 'create' } | { action: 'rename' | 'copy'; row: LibraryProject };
type Tab = 'Owned' | 'Shared' | 'Downloaded' | 'Archived' | 'Trash';
const changes = {
  archive: 'Project archived.', unarchive: 'Project returned to Owned.',
  trash: 'Project moved to Trash.', restore: 'Project restored to Owned.',
};
const roles = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer', listener: 'Listener' };
const controls = {
  create: { label: 'Project title', submit: 'Create project', description: undefined },
  rename: { label: 'New title', submit: 'Save title', description: 'project-target' },
  copy: { label: 'Copy title', submit: 'Create copy', description: 'project-target copy-terms' },
};
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function ProjectsPage() {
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
  return <Library key={currentSession.id + '/' + currentSession.kind} account={currentSession} />;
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

function sourceTab(row: LibraryProject) {
  if (row.state === 'trash') return 'Trash';
  if (row.state === 'archived') return 'Archived';
  return row.role === 'owner' ? 'Owned' : 'Shared';
}

function eligible(row: LibraryProject, stopped?: string) {
  return row.state !== 'trash' && row.id !== stopped && (row.role === 'owner' || (row.role === 'editor' && row.canDownload === true));
}

function OfflineComparison({ choice, busy, select }: {
  choice: OfflineChoice; busy: boolean; select: (click: Selection) => void;
}) {
  const id = 'move-' + choice.projectId;
  if ('kind' in choice) {
    return (
      <fieldset className="projects-comparison" disabled={busy}>
        <legend>Timeline conflict · {choice.label}</legend>
        <div className="projects-positions">
          {(['mine', 'saved'] as const).map(use => {
            const { start, offset, duration } = choice[use];
            return <div key={use}>
              <div id={id + '-' + use}>Start {start} s · Offset {offset} s · Duration {duration} s</div>
              <button aria-describedby={id + '-' + use} onClick={() => select({ ...choice, use })}>
                {use === 'mine' ? 'Use my timing' : 'Keep saved timing'}
              </button>
            </div>;
          })}
        </div>
        <div className="small muted">{choice.rightOnly
          ? 'Only the duration changes. Queued moves and other edits stay separate.'
          : 'Choose the full timing for this clip. Other edits stay in the queue.'}</div>
      </fieldset>
    );
  }
  const setting = 'setting' in choice ? choice.setting : undefined;
  const label = setting ? { gain: 'gain', fadeIn: 'fade in', fadeOut: 'fade out' }[setting] : 'position';
  const unit = setting === 'gain' ? '' : ' s';
  return (
    <fieldset className="projects-comparison" disabled={busy}>
      <legend>Timeline conflict · {choice.label}</legend>
      <div className="projects-positions">
        <div>
          <div id={id + '-mine'}>Your offline {label} <strong>{choice.mine}{unit}</strong></div>
          <button aria-describedby={id + '-mine'} onClick={() => select({ ...choice, use: 'mine' })}>
            Use my {label}
          </button>
        </div>
        <div>
          <div id={id + '-saved'}>Saved {label} <strong>{choice.saved}{unit}</strong></div>
          <button aria-describedby={id + '-saved'} onClick={() => select({ ...choice, use: 'saved' })}>
            Keep saved {label}
          </button>
        </div>
      </div>
      <div className="small muted">Only this clip’s {setting ? label : 'start'} changes. You can close Projects and choose later.</div>
    </fieldset>
  );
}

// A second library read can change the role after the sync attempt.
// Keep the queue's status without exposing details from the earlier role.
function visibleSync(row: LibraryProject, result?: SyncResult): SyncResult | undefined {
  if (!result) return;
  if (row.role === 'viewer' || row.role === 'listener') {
    if (result.state === 'synced' || result.state === 'refresh' || result.state === 'unavailable') return;
    return { state: 'held', timeline: false, drafts: false };
  }
  return result.state === 'held' ? { state: 'pending', timeline: false, drafts: false } : result;
}

function SyncNotice({ result, onlineOnly }: { result?: SyncResult; onlineOnly: boolean }) {
  if (!result) return null;
  const advice = {
    busy: 'Close other editors for this project and refresh to sync.',
    pending: 'Offline changes kept. Refresh to retry sync.',
    repair: 'Could not restore the recordings. Changes kept on this device. Refresh to retry repair.',
    missing: 'The original download is missing or incompatible. Changes kept on this device. Keep this browser’s data.',
    conflict: result.choice ? '' : 'Timeline conflict. Your changes are still on this device.',
    held: 'Editing access ended. Changes are kept on this device until you can edit again.',
    refresh: onlineOnly ? '' : 'Download again to update the offline copy.',
    unavailable: 'Could not check for offline changes. Allow browser storage and refresh.',
    synced: '',
  };
  return <div role="status" className="small">
    {onlineOnly && result.state !== 'unavailable' && <div>Offline access ended.</div>}
    {result.timeline && <div>Timeline synced to server.</div>}
    {result.drafts && <div>Private drafts synced to server.</div>}
    {advice[result.state] && <div className="warn">{advice[result.state]}</div>}
  </div>;
}

function editorBusy(accountId: string, id: string) {
  const state = useProjectStore.getState();
  const open = state.server;
  return open?.accountId === accountId && open.id === id &&
    !!(pendingTimeline(state, accountId) || hasPendingDrafts() || open.liveStopped ||
      open.placement?.phase === 'pending' || open.placement?.phase === 'retry');
}

function Library({ account }: { account: Account }) {
  const navigate = useNavigate();
  const server = useProjectStore(s => s.server);
  const saving = useProjectStore(s => s.saving);
  const deviceError = useProjectStore(s => s.deviceError);
  const cleaningDevice = useProjectStore(s => s.cleaningDevice);
  const project = useProjectStore(s => s.project);
  const pending = useProjectStore(s => pendingTimeline(s, account.id));
  const [rows, setRows] = useState<ProjectList>();
  const [deletion, allowDeletion] = useState<AbortController>();
  // Going offline invalidates even a dialog that was already open.
  // Only a fresh Projects response can offer the action again.
  useEffect(() => {
    if (!deletion) return;
    const stop = () => { deletion.abort(); allowDeletion(undefined); };
    window.addEventListener('offline', stop);
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('offline', stop);
      window.removeEventListener('pagehide', stop);
    };
  }, [deletion]);
  const tabs: Tab[] = ['Owned', 'Shared', 'Downloaded'];
  if (rows?.lifecycle !== undefined) {
    tabs.push('Archived');
    if (account.kind === 'full') tabs.push('Trash');
  }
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
  const inspection = useRef<AbortController>(null);
  const authorization = useRef<AbortSignal>(null);
  const [downloads, setDownloads] = useState<Checks>();
  const [reports, setReports] = useState<Map<string, SyncResult>>();
  const [receipt, setReceipt] = useState<{ id: string; message: string }>();
  const stopped = server?.liveStopped ? server.id : undefined;

  // Verification can outlast a refresh or a new download. It must never
  // republish an old result, or prevent someone opening an online project.
  const checkDownloads = useCallback((items: LibraryProject[], completed?: LibraryProject) => {
    inspection.current?.abort();
    const controller = new AbortController();
    inspection.current = controller;
    setDownloads(undefined);
    const open = useProjectStore.getState().server;
    const allowed = items.filter(row => eligible(row, open?.liveStopped ? open.id : undefined));
    // Another window can learn about a withdrawn grant after this list
    // arrived. Selecting Downloaded again must not restore that access.
    if (authorization.current?.aborted) {
      setDownloads(new Map(allowed.map(row => [row.id, 'unavailable'])));
      return;
    }
    void inspectDownloads(allowed, controller.signal)
      .catch((): Checks => new Map(allowed.map(row => [row.id, 'unavailable'])))
      .then(results => {
        if (controller.signal.aborted || typeof currentSession !== 'object' || currentSession.id !== account.id) return;
        if (completed && statusOf(results.get(completed.id)) !== 'verified') {
          setDownloads(new Map(results).set(completed.id, 'incomplete'));
          setTab(current => current === 'Downloaded' ? sourceTab(completed) : current);
        } else {
          setDownloads(results);
        }
      });
  }, [account.id]);

  function failure(reason: unknown) {
    // A failed read or write can indicate that project access has changed.
    inspection.current?.abort();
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

  const load = useCallback(async (items: ProjectList, signal: AbortSignal, click?: Selection) => {
    if (signal.aborted) return;
    const available = items.filter(row => row.state !== 'trash');
    const results = await syncOffline(available, account.id, signal, id => editorBusy(account.id, id),
      () => { if (!signal.aborted) setProgress('Syncing offline changes…'); }, ...click ? [click] as const : []);
    if (signal.aborted) return;
    // Even a lost response may have changed the revision or our access.
    // Never re-publish the pre-sync library after an attempted write.
    if ([...results.values()].some(r => r.state !== 'busy' && r.state !== 'unavailable' && r.state !== 'held')) {
      authorization.current = inspectionSignal();
      items = await listProjects(signal);
      if (signal.aborted) return;
    }
    if (click && results.get(click.projectId)?.choice &&
        items.some(row => row.state !== 'trash' && row.id === click.projectId && (row.role === 'owner' || row.role === 'editor'))) {
      setNotice('setting' in click ? 'The project changed. Review both values again.' :
        'kind' in click ? 'The project changed. Review both timings again.' :
        'The project changed. Review both positions again.');
    }
    setReports(previous => {
      if (!click) return results;
      // A choice rechecks just this story. Other comparisons remain
      // available only while their role and revision still match.
      const next = new Map(previous);
      next.delete(click.projectId);
      for (const [id, report] of results) next.set(id, report);
      return next;
    });
    if (items.lifecycle === undefined) setTab(current => current === 'Archived' || current === 'Trash' ?
      (account.kind === 'full' ? 'Owned' : 'Shared') : current);
    allowDeletion(items.purge && navigator.onLine ? new AbortController() : undefined);
    setRows(items);
    checkDownloads(items);
    return items;
  }, [account.id, account.kind, checkDownloads]);

  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    const session = accountSignal();
    const end = () => { controller.abort(); inspection.current?.abort(); setRows(undefined); setEditing(undefined); };
    session.addEventListener('abort', end);
    const { signal } = controller;
    authorization.current = inspectionSignal();
    listProjects(signal)
      .then(items => load(items, signal))
      .catch(reason => { if (!signal.aborted) failure(reason); })
      .finally(() => { if (!signal.aborted) setProgress(''); });
    return () => {
      session.removeEventListener('abort', end);
      controller.abort();
      inspection.current?.abort();
    };
  }, [load]);

  // A tab can remain open for a week, or return from sleep with the
  // Downloaded list still visible. Only a new library check can renew.
  useEffect(() => {
    if (!downloads) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      clearTimeout(timer);
      const now = Date.now();
      let delay = Infinity;
      let next: Checks | undefined;
      for (const [id, result] of downloads) {
        if (typeof result !== 'object') continue;
        const left = result.checkedAt + editorWindow - now;
        if (left <= 0 || result.checkedAt > now) {
          next ??= new Map(downloads);
          next.set(id, 'paused');
        } else delay = Math.min(delay, left);
      }
      if (next) setDownloads(value => value === downloads ? next : value);
      else if (Number.isFinite(delay)) timer = setTimeout(check, Math.min(delay, 60_000));
    };
    check();
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [downloads]);

  async function run(action: (signal: AbortSignal) => Promise<void>, message = 'Checking projects…') {
    const signal = scope.current?.signal;
    // Two submits can arrive before React disables the button.
    if (busy || running.current || !signal || signal.aborted) return;
    running.current = true;
    setProgress(message);
    setReceipt(undefined);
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
    inspection.current?.abort();
    setRows(undefined);
    authorization.current = inspectionSignal();
    return load(await listProjects(signal), signal);
  }

  function removePermanently(row: LibraryProject) {
    if (!deletion || deletion.signal.aborted || !rows?.purge) return;
    void run(async visit => {
      const signal = AbortSignal.any([visit, deletion.signal]);
      try {
        checkPurge(row);
      } catch (error) {
        setError(error instanceof Error ? error.message : 'Refresh Projects before trying again.');
        return;
      }
      if (!window.confirm('Permanently delete ' + label(row) + '? This cannot be undone. ' +
        'The project, named versions, private drafts and takes will be deleted. ' +
        'Independent copies stay unchanged. Offline changes will no longer sync.')) return;
      if (signal.aborted) return;
      await purgeProject(row, signal);
      if (signal.aborted) return;
      // Leave the row disabled until the library confirms its absence.
      inspection.current?.abort();
      authorization.current = inspectionSignal();
      try {
        const latest = await load(await listProjects(signal), signal);
        if (!signal.aborted && latest) setNotice('Project permanently deleted.');
      } catch {
        throw new Error('Deletion confirmed. Refresh Projects to check the latest listing.');
      }
    }, 'Deleting project…');
  }

  function change(row: LibraryProject, action: LifecycleAction) {
    if (running.current || !rows?.lifecycle || row.role !== 'owner' || account.kind !== 'full') return;
    if (action === 'trash') {
      const blocked = () => {
        if (!editorBusy(account.id, row.id)) return false;
        setNotice('');
        setError('Finish or close pending edits in Editor before moving this project to Trash.');
        return true;
      };
      if (blocked() || !window.confirm('Move ' + label(row) + ' to Trash? This suspends shared access. ' +
        'Recordings and named versions are kept. Trash never empties automatically.') || blocked()) return;
    }
    void run(async signal => {
      inspection.current?.abort();
      const changed = await changeLifecycle(row, action, signal);
      if (signal.aborted) return;
      const latest = await refresh(signal);
      if (signal.aborted || !latest) return;
      const found = latest.find(item => item.id === row.id && item.role === 'owner');
      if (!found || found.stateVersion !== changed.stateVersion || found.state !== changed.state) {
        setNotice('Project changed again. Check the latest listing.');
        return;
      }
      setSearch('');
      setTab(sourceTab(found));
      setNotice(changes[action]);
    }, 'Updating project…');
  }

  function selectPosition(click: Selection) {
    void run(async signal => {
      inspection.current?.abort();
      setEditing(undefined);
      authorization.current = inspectionSignal();
      await load(await listProjects(signal), signal, click);
    }, 'Checking the saved position…');
  }

  function download(row: LibraryProject) {
    if (typeof currentSession === 'string' || currentSession.id !== account.id || !rows || !eligible(row, stopped)) return;
    // Drafts can finish saving while Projects is open. Check at the click
    // so a completed save doesn't leave the download blocked until reload.
    if (editorBusy(account.id, row.id)) {
      setReceipt(undefined);
      setNotice('');
      setError('Save the timeline and private drafts in Editor before downloading this project.');
      return;
    }
    void run(async signal => {
      inspection.current?.abort();
      setDownloads(previous => {
        const next = new Map(previous);
        next.delete(row.id);
        return next;
      });
      try {
        const { revision, recordings } = await downloadProject(row, signal);
        if (signal.aborted || typeof currentSession === 'string' || currentSession.id !== account.id) return;
        setReports(previous => {
          const next = new Map(previous);
          next.delete(row.id);
          return next;
        });
        const count = recordings === 1 ? '1 recording' : recordings + ' recordings';
        setReceipt({ id: row.id, message: `Download verified. Revision ${revision} and ${count} on this device.` });
        checkDownloads(rows, row);
      } catch (reason) {
        if (signal.aborted || typeof currentSession === 'string' || currentSession.id !== account.id) return;
        if (!(reason instanceof DownloadError && reason.retryable)) throw reason;
        setDownloads(previous => new Map(previous).set(row.id, 'incomplete'));
        setError(reason.message);
        if (tab === 'Downloaded') setTab(sourceTab(row));
      }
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
        if (rows?.lifecycle !== undefined) await refresh(signal);
        else setRows(prev => prev && [created, ...prev]);
        if (signal.aborted) return;
        setTab('Owned');
        setSearch('');
        setEditing(undefined);
        setNotice('Private copy created.');
      } else {
        const updated = await renameProject(editing.row, title, signal);
        if (signal.aborted || !rows) return;
        if (rows.lifecycle !== undefined) await refresh(signal);
        else {
          const next = rows.map(p => p.id === updated.id ? updated : p);
          setRows(next);
          checkDownloads(next);
        }
        if (signal.aborted) return;
        setEditing(undefined);
        setNotice('Project renamed.');
      }
    });
  }

  function edit(next?: typeof editing) {
    setEditing(next);
    setError('');
    setReceipt(undefined);
    setNotice('');
  }

  function selectTab(next: Tab) {
    setTab(next);
    edit();
    if (next === 'Downloaded' && rows) checkDownloads(rows);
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
    if (deviceError) return 'Device save failed';
    if (cleaningDevice) return 'Saving…';
    const dirty = server.clean !== project;
    const newer = row.revision !== null && row.revision > server.revision;
    if (newer) return dirty ? 'Unsaved edits · Newer version on server' : 'Newer version on server';
    if (dirty) return saving ? 'Saving…' : 'Unsaved edits';
    if (server.journalIssue === 'unavailable') return 'Editing paused';
    if (server.journalIssue) return 'Pending edits on device';
    if (reports?.get(row.id)?.state === 'unavailable') return 'Online edits · Synced to server';
    if (!canReplace(row)) return 'On server';
    return row.revision === null ? 'Sync unknown' : 'Synced to server';
  }

  const outcome = receipt && receipt.id !== stopped ? statusOf(downloads?.get(receipt.id)) : undefined;
  const alert = error || (outcome === 'incomplete' ? 'Could not verify the stored files. Retry the download.' : '');
  function canReplace(row: LibraryProject) {
    const report = reports?.get(row.id);
    return !report || report.state === 'synced' || report.state === 'refresh';
  }
  const hasStatus = (status: keyof typeof downloadStatus) =>
    rows?.some(row => eligible(row, stopped) && downloads?.get(row.id) === status &&
      (status !== 'incomplete' || canReplace(row)));
  const unavailable = hasStatus('unavailable');
  const label = projectLabels(rows ?? []);
  const query = search.trim().toLocaleLowerCase();
  const visible = (rows ?? []).filter(row => {
    if (tab === 'Downloaded') {
      return eligible(row, stopped) && statusOf(downloads?.get(row.id)) === 'verified';
    }
    return tab === sourceTab(row);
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
          <button disabled={busy} aria-label="Refresh projects" onClick={() => run(async signal => { await refresh(signal); })}>Refresh</button>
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
      {alert && <p className="error" role="alert">{alert}</p>}
      <div role="status">
        {progress || notice || (outcome === 'verified' ? receipt?.message : rows && !downloads ? 'Checking downloads…' : '')}
      </div>
      {unavailable && <p className="small warn" role="status">
        Download check unavailable. Check browser storage and the offline editor, then refresh.
      </p>}
      {hasStatus('paused') && <p className="small warn" role="status">
        Offline access paused. Refresh Projects to check permission. Local changes are kept.
      </p>}
      {tab === 'Downloaded' && hasStatus('incomplete') && (
        <p className="small warn" role="status">For incomplete downloads, choose Retry download in Owned or Shared.</p>
      )}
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
            {tab === 'Archived' && <p className="projects-info muted">Sharing and approved playback continue while archived.</p>}
            {tab === 'Trash' && <p className="projects-info muted">
              Trash keeps recordings and named versions. It never empties automatically.
            </p>}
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
                {tab === 'Downloaded' && (!downloads || unavailable) ? null
                  : query ? 'No matching projects' : tab === 'Downloaded' ? 'No downloaded projects'
                  : tab === 'Trash' ? 'Trash is empty' : tab === 'Archived' ? 'No archived projects'
                  : tab === 'Shared' ? 'No projects shared with you' : 'No projects of your own'}
                {tab === 'Downloaded' && !query && (
                  <p className="muted">Only complete downloads for this account appear here. Stay signed in to reopen them offline on this device.</p>
                )}
              </div>
            ) : (
              <ul>
                {visible.map(row => {
                  const name = label(row);
                  const manage = rows.lifecycle && account.kind === 'full' && row.role === 'owner';
                  if (row.state === 'trash') return (
                    <li key={row.id}>
                      <div>
                        <h2>{name}</h2>
                        <div className="projects-meta"><span className="projects-role">Owner</span>Shared access suspended</div>
                      </div>
                      {manage ? <div className="projects-actions">
                        <button disabled={busy} aria-label={'Restore ' + name}
                          onClick={() => change(row, 'restore')}>Restore</button>
                        {rows.purge && deletion && <button className="warn" disabled={busy}
                          aria-label={'Delete permanently ' + name}
                          onClick={() => removePermanently(row)}>Delete permanently</button>}
                      </div> : <span className="muted">Restore unavailable on this server.</span>}
                    </li>
                  );
                  const timestamp = edited(row);
                  const copyable = canCopy(account, row);
                  const blocked = copyable && pending === row.id;
                  const allowed = eligible(row, stopped);
                  const result = allowed ? downloads?.get(row.id) : undefined;
                  const onlineOnly = row.role === 'editor' && !allowed && row.id !== stopped;
                  const report = row.id === stopped && (row.role === 'editor' || row.role === 'owner')
                    ? undefined : visibleSync(row, reports?.get(row.id));
                  const choice = report?.state === 'conflict' ? report.choice : undefined;
                  const status = result === 'incomplete' && !canReplace(row) ? undefined : statusOf(result);
                  const retry = status === 'incomplete';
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
                              {status && <span className={status === 'verified' ? '' : 'warn'}>{downloadStatus[status]}</span>}
                              {typeof result === 'object' && <OfflineDeadline checkedAt={result.checkedAt} />}
                            </>
                          )}
                        </div>
                        <SyncNotice result={report} onlineOnly={onlineOnly} />
                        {choice && (choice.accountId === account.id && choice.projectId === row.id &&
                          choice.revision === row.revision
                          ? <OfflineComparison choice={choice} busy={busy} select={selectPosition} />
                          : <div className="warn" role="status">Refresh to compare the latest positions.</div>)}
                        {blocked && <span id="copy-blocked" className="small warn">
                          Save the timeline in Editor before copying.
                        </span>}
                      </div>
                      {row.role === 'listener' ? (
                        <ApprovedMix accountId={account.id} id={row.id} label={name} />
                      ) : (
                        <div className="projects-actions">
                          {row.role === 'owner' && (
                            <button disabled={busy || !canReplace(row)} aria-label={'Rename ' + name}
                              onClick={() => edit({ action: 'rename', row })}>Rename</button>
                          )}
                          {manage && <>
                            {row.state === 'archived'
                              ? <button disabled={busy} aria-label={'Unarchive ' + name}
                                onClick={() => change(row, 'unarchive')}>Unarchive</button>
                              : <button disabled={busy} aria-label={'Archive ' + name}
                                onClick={() => change(row, 'archive')}>Archive</button>}
                            <button disabled={busy} aria-label={'Move to Trash ' + name}
                              onClick={() => change(row, 'trash')}>Move to Trash</button>
                          </>}
                          {copyable && (
                            <button disabled={busy || blocked} aria-label={'Copy project ' + name}
                              aria-describedby={blocked ? 'copy-blocked' : undefined}
                              onClick={() => edit({ action: 'copy', row })}>Copy project</button>
                          )}
                          {allowed && canReplace(row) && (
                            <button disabled={busy} aria-label={(retry ? 'Retry download ' : 'Download project ') + name}
                              onClick={() => download(row)}>{retry ? 'Retry download' : 'Download'}</button>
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
