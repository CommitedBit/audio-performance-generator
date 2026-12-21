import { useCallback, useEffect, useRef, useState } from 'react';
import { projectLabels } from '../api/accounts';
import { offlineMarker } from '../api/accountScope';
import { openOffline } from '../api/offlineFiles';
import { editorWindow, offlineLibrary, lockDownloads, type Entry, type OfflineLibrary } from '../api/offlineLibrary';
import { OfflineFileError } from '../engine/ClipAudioError';
import Timeline from '../components/Timeline';
import store from '../store/useProjectStore';

type Opened = { entry: Entry; signal: AbortSignal; load: Awaited<ReturnType<typeof openOffline>>['load'] };
const expired = (entry: Entry) => entry.role === 'editor' &&
  (Date.now() < entry.checkedAt || Date.now() >= entry.checkedAt + editorWindow);
const renew = 'Reconnect and download again to check your offline permission.';

export default function OfflineProjects({ retry, local }: { retry: () => void; local: boolean }) {
  const [library, setLibrary] = useState<OfflineLibrary>();
  const [opened, setOpened] = useState<Opened>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const visit = useRef<AbortController>(null);
  const selected = useRef<Entry>(null);

  const close = useCallback(() => {
    visit.current?.abort();
    visit.current = null;
    selected.current = null;
    store.setState(store.getInitialState(), true);
    setOpened(undefined);
    setBusy(false);
  }, []);

  const hide = useCallback(() => {
    close();
    setLibrary(undefined);
    setError('Downloads locked. Reconnect and open Projects to check access.');
  }, [close]);

  useEffect(() => {
    if (!local) return;
    const scope = new AbortController();
    let directory: OfflineLibrary | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const retire = () => {
      scope.abort();
      hide();
    };
    const changed = (event: StorageEvent) => {
      if (!event.key || event.key === offlineMarker || event.key === 'story.session.changed') retire();
    };
    const check = () => {
      if (scope.signal.aborted || !directory) return;
      if (!directory.current()) return retire();
      clearTimeout(timer);
      const available = directory.projects.filter(p => !expired(p));
      if (available.length !== directory.projects.length) {
        // A separate Editor grant expiring must not interrupt an Owner's
        // performance. Only retire the affected story.
        if (selected.current && expired(selected.current)) close();
        if (!selected.current) setError(renew);
        directory = { ...directory, projects: available };
      }
      setLibrary(directory);
      const editors = available.filter(p => p.role === 'editor');
      if (editors.length) {
        const until = Math.min(...editors.map(p => p.checkedAt + editorWindow));
        timer = setTimeout(check, Math.max(1, until - Date.now()));
      }
    };
    window.addEventListener('storage', changed);
    window.addEventListener('pagehide', retire);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    void offlineLibrary(scope.signal).then(saved => {
      directory = saved;
      check();
    }).catch(() => {
      if (!scope.signal.aborted) setError('Could not check downloads. Reconnect and check browser storage.');
    });
    return () => {
      scope.abort();
      clearTimeout(timer);
      window.removeEventListener('storage', changed);
      window.removeEventListener('pagehide', retire);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
      visit.current?.abort();
      store.setState(store.getInitialState(), true);
    };
  }, [close, hide, local]);

  async function open(entry: Entry) {
    if (!library?.current()) return hide();
    if (expired(entry)) return setError(renew);
    if (visit.current) return;
    setBusy(true);
    setError('');
    selected.current = entry;
    const controller = visit.current = new AbortController();
    const { signal } = controller;
    try {
      const { project, load } = await openOffline(library.accountId, entry, signal);
      if (signal.aborted) return;
      if (!library.current()) return hide();
      // Use the normal locked timeline without mounting autosave, generation
      // or a live visit. Playback has its own private local source loader.
      const server = { accountId: library.accountId, id: entry.id, clean: project,
        revision: entry.revision, role: 'viewer' as const, etag: '' };
      store.setState({ project, server });
      setOpened({ entry, signal, load });
      setBusy(false);
    } catch (reason) {
      if (signal.aborted) return;
      if (!library.current()) return hide();
      close();
      setError(reason instanceof OfflineFileError ? reason.message : 'Could not open this download. Reconnect and try again.');
    }
  }

  const projects = library?.projects ?? [];
  const label = projectLabels(projects);
  return <>
    <header className="appbar"><strong>Audio Performance Generator</strong></header>
    <main className="offline-projects">
      <section className="story-heading">
        <div className="spacer">
          <h1>{opened?.entry.title ?? 'Offline editor'}</h1>
          <span className="muted small" role="status">{opened
            ? 'Offline playback · Revision ' + opened.entry.revision + ' on this device'
            : busy ? 'Checking recordings…' : 'Server unavailable. Retry when connected.'}</span>
        </div>
        {opened && <button onClick={close}>Close project</button>}
        {library && <button onClick={() => { lockDownloads(); hide(); }}>Lock downloads</button>}
        <button onClick={() => {
          close();
          if (library) history.replaceState(history.state, '', '/projects');
          retry();
        }}>Retry</button>
      </section>
      {error && <p className="error" role="alert">{error}</p>}
      {!opened && projects.length > 0 && (
        <section className="panel" aria-label="Downloaded projects">
          <h2>Downloaded projects</h2>
          {projects.map(entry => <div className="row" key={entry.id}>
            <div className="spacer">
              <strong>{label(entry)}</strong>
              <div className="small muted">Revision {entry.revision} · {entry.role === 'owner' ? 'Owner' : 'Editor'}</div>
            </div>
            <button disabled={busy} aria-label={'Open offline ' + label(entry)}
              onClick={() => void open(entry)}>Open offline</button>
          </div>)}
        </section>
      )}
      {(opened || projects.length === 0) && <Timeline key={opened?.entry.id ?? ''} offline={opened} />}
    </main>
  </>;
}
