import { useLayoutEffect, useRef, useState } from 'react';
import { accountSignal, onAccessPaused, pausePlayback } from '../api/accountScope';
import { HistoryError, nameVersion, playVersion, restoreVersion, validName, versions, type SavedVersion } from '../api/versions';
import projects, { timelineLocked, type ProjectState } from '../store/useProjectStore';
import './VersionHistory.css';

type Server = NonNullable<ProjectState['server']>;
type Restored = { from: number; etag: string };
type Action = { item: SavedVersion; kind: 'play' } | { item: SavedVersion; kind: 'name'; name: string }
  | { item: SavedVersion; kind: 'restore'; source: Server };
type Page = {
  cursors: number[];
  rows?: SavedVersion[];
  more?: boolean;
  media?: { blob: Blob; revision: number };
  busy?: 'loading' | 'saving' | 'playing' | 'restoring';
  ahead?: boolean;
  error?: string;
};

function Player({ blob, revision }: { blob: Blob; revision: number }) {
  const element = useRef<HTMLAudioElement>(null);
  const [message, setMessage] = useState('');
  useLayoutEffect(() => {
    const player = element.current!;
    const url = URL.createObjectURL(blob);
    player.src = url;
    let starting = false;
    const off = onAccessPaused(() => { if (!starting) player.pause(); });
    const unsubscribe = projects.subscribe((now, was) => {
      if (now.playing && !was.playing) player.pause();
    });
    function start() {
      setMessage('');
      starting = true;
      try { pausePlayback(); } finally { starting = false; }
    }
    player.addEventListener('play', start);
    // A slow render may outlast the browser's user activation.
    void player.play().catch(() => {
      if (player.hasAttribute('src') && !player.error) setMessage('Use the audio controls to start playback.');
    });
    return () => {
      player.removeEventListener('play', start);
      off();
      unsubscribe();
      player.pause();
      player.removeAttribute('src');
      player.load();
      URL.revokeObjectURL(url);
    };
  }, [blob]);
  return <>
    <audio ref={element} controls aria-label={'Playback of version ' + revision}
      onError={() => setMessage('Could not play this version. Try again.')} />
    {message && <span role="status">{message}</span>}
  </>;
}

function NameForm({ item, cancel, save }: { item: SavedVersion; cancel: () => void; save: (name: string) => void }) {
  const [value, setValue] = useState(item.name ?? '');
  const name = value.trim();
  const valid = validName(name);
  return <form className="row" onSubmit={event => {
    event.preventDefault();
    if (valid && name !== item.name) save(name);
  }}>
    <input aria-label={'Name for version ' + item.revision} value={value} autoFocus autoComplete="off"
      onChange={event => setValue(event.target.value)} placeholder="Version name" />
    <button type="submit" disabled={!valid || name === item.name}>Save name</button>
    <button type="button" onClick={cancel}>Cancel</button>
    {!valid && <span className="muted">Use 1–80 characters without control characters.</span>}
  </form>;
}

function cleanVisit(state: ProjectState, server: Server) {
  return state.server === server && server.role === 'owner' && !!server.liveVisit && state.project === server.clean &&
    state.project.id === server.id && !state.gesture && !state.saving && !state.saveError && !state.pendingEdits.length;
}

// Claim the exact acknowledged snapshot before any asynchronous work.
// Continue role checks, but defer timeline updates until the receipt so
// the live stream cannot install the restore ahead of its confirmation.
async function restore(source: Server, item: SavedVersion, signal: AbortSignal) {
  const restoring = Symbol();
  const pending = { ...source, restoring };
  const release = () => {
    const { server } = projects.getState();
    if (server?.restoring === restoring) projects.setState({ server: { ...server, restoring: undefined } });
  };
  pausePlayback();
  if (signal.aborted || !navigator.onLine || timelineLocked(source) ||
    !cleanVisit(projects.getState(), source)) throw new HistoryError('changed');
  signal.addEventListener('abort', release, { once: true });
  try {
    projects.setState({ server: pending, playing: false });
    const receipt = await restoreVersion({ id: source.id, accountId: source.accountId, signal }, item, source.etag);
    signal.throwIfAborted();
    pausePlayback();
    if (signal.aborted || !navigator.onLine || !cleanVisit(projects.getState(), pending)) throw new HistoryError('changed');
    // One store notification. Autosave must never see the restored project
    // paired with the old baseline, even for a single tick.
    projects.setState({ server: { ...source, ...receipt, placement: undefined }, project: receipt.clean,
      selectedClipId: undefined, playing: false });
    return receipt.etag;
  } finally {
    signal.removeEventListener('abort', release);
    release();
  }
}

function SavedVersions({ server, reconnecting, restored }: {
  server: Server; reconnecting: boolean; restored: (result?: Restored) => void;
}) {
  const { accountId, id, liveVisit, etag, revision } = server;
  const ready = projects(state => cleanVisit(state, server)) && !timelineLocked(server) && !reconnecting;
  const [page, show] = useState<Page>({ cursors: [] });
  const [editing, edit] = useState<number>();
  const send = useRef<(cursors: number[], action?: Action) => void>(null);

  useLayoutEffect(() => {
    let pending: AbortController | undefined;
    let writing = false;
    let rendering = false;
    // Another player can start before the server finishes rendering.
    // A late autoplay must not interrupt the user's newer choice.
    function interrupt() {
      if (rendering) {
        rendering = false;
        pending?.abort();
        show(p => ({ ...p, busy: undefined }));
      }
    }
    const off = onAccessPaused(interrupt);
    const unsubscribe = projects.subscribe((now, was) => {
      if (now.playing && !was.playing) interrupt();
    });
    const session = accountSignal();
    async function run(cursors: number[], action?: Action) {
      // A delayed page or render cannot replace a newer choice. Never
      // submit a second change while its receipt is outstanding.
      if (writing || session.aborted) return;
      writing = action?.kind === 'name' || action?.kind === 'restore';
      rendering = false;
      pending?.abort();
      pending = new AbortController();
      const signal = AbortSignal.any([session, pending.signal]);
      const scope = { accountId, id, signal };
      edit(undefined);
      show(p => action ? { ...p, media: undefined, error: undefined,
        busy: action.kind === 'restore' ? 'restoring' : writing ? 'saving' : 'playing' } : { cursors, busy: 'loading' });
      try {
        if (action?.kind === 'restore') {
          restored();
          const tag = await restore(action.source, action.item, signal);
          restored({ from: action.item.revision, etag: tag });
          return;
        }
        if (action?.kind === 'play') {
          pausePlayback();
          rendering = true;
          const blob = await playVersion(scope, action.item);
          if (!signal.aborted) show(p => ({ ...p, busy: undefined, media: { blob, revision: action.item.revision } }));
          return;
        }
        if (action) await nameVersion(scope, action.item, action.name);
        if (signal.aborted) return;
        const next = await versions(scope, cursors.at(-1));
        if (signal.aborted) return;
        // A response from an older snapshot must not label it current.
        if (!cursors.length && revision && (!next.rows.length || next.rows[0].revision < revision ||
          (next.rows[0].revision === revision && next.rows[0].version !== etag))) throw new HistoryError('changed');
        show({ ...next, cursors, ahead: !cursors.length && next.rows[0]?.revision > revision });
      } catch (error) {
        if (signal.aborted) return;
        const code = error instanceof HistoryError && error.message;
        if (code === 'access') show({ cursors: [], error: 'History access unavailable.' });
        else if (code === 'changed') show({ cursors: [], error: 'Version changed or expired. Refresh history.' });
        else if (action?.kind === 'restore') show({ cursors: [], error: code === 'recording'
          ? 'A recording is unavailable. Check the saved files and refresh history.'
          : 'Restore unconfirmed. Refresh history and check the current version before trying again.' });
        else if (action?.kind === 'play') show(p => ({ ...p, busy: undefined, error: code === 'recording'
          ? 'A recording is unavailable. Check the saved files and try again.' : 'Playback unavailable. Try again.' }));
        else show({ cursors: [], error: action
          ? 'Name change unconfirmed. Refresh history before trying again.' : 'Could not load history. Try again.' });
      } finally {
        if (!signal.aborted) {
          writing = false;
          rendering = false;
        }
      }
    }
    send.current = run;
    void run([]);
    return () => {
      off();
      unsubscribe();
      pending?.abort();
      send.current = null;
    };
  }, [accountId, id, liveVisit, etag, revision, restored]);

  const { rows, more, busy, cursors, media, error, ahead } = page;
  const save = (item: SavedVersion, name: string) => send.current?.(cursors, { kind: 'name', item, name });
  return <>
    <div className="row">
      <p className="muted spacer">Replaced versions stay for 30 days. Named versions stay until you remove the name.</p>
      <button type="button" disabled={busy === 'saving' || busy === 'restoring'} onClick={() => send.current?.([])}>Refresh history</button>
    </div>
    {busy && <p role="status">{busy === 'playing' ? 'Preparing playback…'
      : busy === 'restoring' ? 'Restoring version…' : busy === 'saving' ? 'Saving name…' : 'Loading versions…'}</p>}
    {ahead && <p role="status">Wait for the live timeline to catch up or reopen this project before restoring.</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {rows?.length === 0 && <p role="status">No saved versions on this page.</p>}
    <ol>
      {rows?.map(item => {
        const n = item.revision;
        const date = item.supersededAt === null ? null : new Date(item.supersededAt * 1000);
        return <li key={item.version}>
          <div className="row">
            <div className="spacer">
              <strong>Version {n}</strong>{' '}
              {date ? <span className="muted">Replaced <time dateTime={date.toISOString()}>{date.toLocaleString()}</time></span>
                : <span className="badge">Current</span>}
              {item.name && <div>{item.name}</div>}
            </div>
            <button type="button" disabled={!!busy} aria-label={'Play version ' + n}
              onClick={() => send.current?.(cursors, { kind: 'play', item })}>Play</button>
            {date && <button type="button" aria-label={'Restore version ' + n}
              disabled={!ready || !!busy || ahead || editing !== undefined || n >= revision}
              onClick={() => {
                if (!cleanVisit(projects.getState(), server) || !navigator.onLine) return;
                if (window.confirm('Restore version ' + n + ' as version ' + (revision + 1) +
                  '? This changes the shared timeline. Later edits stay in history under the usual 30-day and naming rules. ' +
                  'Current Editors and Viewers can access these recordings again. ' +
                  'Permissions, the approved Listener mix and private drafts stay unchanged.')) {
                  send.current?.(cursors, { kind: 'restore', item, source: server });
                }
              }}>Restore</button>}
            <button type="button" disabled={!!busy} aria-label={(item.name ? 'Rename' : 'Name') + ' version ' + n}
              onClick={() => edit(n)}>{item.name ? 'Rename' : 'Name'}</button>
            {item.name && <button type="button" disabled={!!busy} aria-label={'Remove name from version ' + n}
              onClick={() => {
                if (window.confirm('Remove “' + item.name + '” from version ' + n +
                  '? Unnamed versions expire 30 days after replacement. Older versions may expire immediately.')) save(item, '');
              }}>Remove name</button>}
          </div>
          {editing === n && <NameForm item={item} cancel={() => edit(undefined)} save={name => save(item, name)} />}
          {media?.revision === n && <div className="row">
            <Player {...media} />
            <button type="button" onClick={() => show({ ...page, media: undefined })}>Close player</button>
          </div>}
        </li>;
      })}
    </ol>
    <div className="row">
      {!!cursors.length && <button type="button" disabled={!!busy}
        onClick={() => send.current?.(cursors.slice(0, -1))}>Newer versions</button>}
      {more && rows && <button type="button" disabled={!!busy || ahead}
        onClick={() => send.current?.([...cursors, rows[rows.length - 1].revision])}>Older versions</button>}
    </div>
  </>;
}

export default function VersionHistory({ server, dirty, reconnecting }: {
  server: Server; dirty: boolean; reconnecting: boolean;
}) {
  const [result, restored] = useState<Restored>();
  const [online, setOnline] = useState(navigator.onLine);
  const [visit, setVisit] = useState<Pick<Server, 'id' | 'accountId' | 'liveVisit'>>();
  const open = visit?.id === server.id && visit.accountId === server.accountId && visit.liveVisit === server.liveVisit;
  useLayoutEffect(() => {
    const session = accountSignal();
    const close = () => { setVisit(undefined); restored(undefined); };
    const offline = () => { close(); setOnline(false); };
    const reconnect = () => setOnline(true);
    session.addEventListener('abort', close);
    window.addEventListener('offline', offline);
    window.addEventListener('online', reconnect);
    window.addEventListener('pagehide', close);
    return () => {
      session.removeEventListener('abort', close);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('pagehide', close);
      close();
    };
  }, [server.id, server.accountId, server.liveVisit]);
  if (!online) return null;
  return <section aria-label="Saved versions" className="panel version-history">
    <button type="button" aria-expanded={open} onClick={() => {
      restored(undefined);
      setVisit(open ? undefined : { id: server.id, accountId: server.accountId, liveVisit: server.liveVisit });
    }}>Version history</button>
    {open && <>
      {dirty && <p className="warn">Unsaved changes are excluded from version history.</p>}
      {result?.etag === server.etag && <p role="status">Restored version {result.from} as version {server.revision}.</p>}
      <SavedVersions key={server.etag} server={server} reconnecting={reconnecting} restored={restored} />
    </>}
  </section>;
}
