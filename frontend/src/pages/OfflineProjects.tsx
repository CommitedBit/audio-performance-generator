import { useCallback, useEffect, useRef, useState } from 'react';
import { projectLabels } from '../api/accounts';
import { offlineMarker } from '../api/accountScope';
import { openOffline } from '../api/offlineFiles';
import { holdDownload } from '../api/downloadLock';
import { readWork, OfflineWorkError, type WorkBase } from '../api/offlineWork';
import { editorWindow, offlineLibrary, lockDownloads, type Entry, type OfflineLibrary } from '../api/offlineLibrary';
import { OfflineFileError } from '../engine/ClipAudioError';
import Timeline from '../components/Timeline';
import OfflineDeadline from '../components/OfflineDeadline';
import ClipSettings from '../components/ClipSettings';
import OfflineDrafts from '../components/OfflineDrafts';
import { offlineSession, type LocalSave } from '../store/offlineSession';
import store from '../store/useProjectStore';

type Opened = {
  entry: Entry; drafts: WorkBase['drafts']; session: ReturnType<typeof offlineSession>;
  audio: { signal: AbortSignal; load: Awaited<ReturnType<typeof openOffline>>['load']; editable: boolean };
};
const expired = (entry: Entry) => entry.role === 'editor' &&
  (Date.now() < entry.checkedAt || Date.now() >= entry.checkedAt + editorWindow);
const renew = 'Offline access paused. Reconnect and open Projects to renew permission. Changes saved on this device are kept.';

export default function OfflineProjects({ retry, local }: { retry: () => void; local: boolean }) {
  const [library, setLibrary] = useState<OfflineLibrary>();
  const [opened, setOpened] = useState<Opened>();
  const [progress, setProgress] = useState<LocalSave>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; entry?: Entry }>();
  const [paused, setPaused] = useState(false);
  const checkNow = useRef<() => void>(null);
  const visit = useRef<AbortController>(null);
  const selected = useRef<Entry>(null);

  const close = useCallback(() => {
    visit.current?.abort();
    visit.current = null;
    selected.current = null;
    store.setState(store.getInitialState(), true);
    setOpened(undefined);
    setProgress(undefined);
    setBusy(false);
  }, []);

  const hide = useCallback(() => {
    close();
    setLibrary(undefined);
    setError({ message: 'Downloads locked. Reconnect and open Projects to check access.' });
  }, [close]);

  useEffect(() => {
    if (!local) return;
    const scope = new AbortController();
    let directory: OfflineLibrary | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const retire = () => {
      clearTimeout(timer);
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
        // A failed open can leave a private recording label in the alert.
        setError(issue => issue?.entry && !available.includes(issue.entry) ? undefined : issue);
        setPaused(true);
        directory = { ...directory, projects: available };
      }
      setLibrary(directory);
      const editors = available.filter(p => p.role === 'editor');
      if (editors.length) {
        const until = Math.min(...editors.map(p => p.checkedAt + editorWindow));
        // A wall-clock jump does not advance a running timeout. Recheck
        // sooner when an Editor has an active timeline or audio playing.
        const limit = selected.current?.role === 'editor' ? 1000 : 60000;
        timer = setTimeout(check, Math.max(1, Math.min(limit, until - Date.now())));
      }
    };
    checkNow.current = check;
    window.addEventListener('pageshow', check);
    window.addEventListener('storage', changed);
    window.addEventListener('pagehide', retire);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    void offlineLibrary(scope.signal).then(saved => {
      directory = saved;
      check();
    }).catch(() => {
      if (!scope.signal.aborted) setError({ message: 'Could not check downloads. Reconnect and check browser storage.' });
    });
    return () => {
      scope.abort();
      clearTimeout(timer);
      checkNow.current = null;
      window.removeEventListener('pageshow', check);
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
    if (expired(entry)) return checkNow.current?.();
    if (visit.current) return;
    setBusy(true);
    setError(undefined);
    selected.current = entry;
    const controller = visit.current = new AbortController();
    const { signal } = controller;
    const lock = new AbortController();
    const release = () => lock.abort();
    signal.addEventListener('abort', release, { once: true });
    try {
      checkNow.current?.();
      const { accountId } = library;
      const current = () => {
        if (signal.aborted) return false;
        if (!library.current()) hide();
        else if (expired(entry)) checkNow.current?.();
        return !signal.aborted;
      };
      const access = await holdDownload(accountId, entry.id, 'exclusive', lock.signal);
      if (access === 'busy') {
        throw new OfflineFileError('This project is active in another window. Close it and try again.');
      }
      if (!current()) return;
      const { project, load, drafts, etag, recovery } = await openOffline(accountId, entry, signal);
      if (!current()) return;
      const base = { accountId, ref: entry, project, drafts, etag, recovery };
      const restored = await readWork(base, signal);
      if (!current()) return;
      if (restored.decisions?.length) {
        const pending = restored.decisions.some(d => 'setting' in d) ? 'clip settings' :
          restored.decisions.some(d => 'kind' in d) ? 'trims' : 'position choice';
        throw new OfflineWorkError(`Reconnect and open Projects to finish syncing your ${pending}.`);
      }
      const editable = access === 'held';
      const session = offlineSession(base, restored, signal, current, setProgress, editable ? lock : undefined);
      // An editable session releases the file after its last accepted write.
      if (session) signal.removeEventListener('abort', release);
      setOpened({ entry, drafts, session, audio: { signal, load, editable } });
      setBusy(false);
    } catch (reason) {
      if (signal.aborted) return;
      if (!library.current()) return hide();
      if (expired(entry)) return checkNow.current?.();
      close();
      setError({ entry, message: reason instanceof OfflineFileError || reason instanceof OfflineWorkError
        ? reason.message : 'Could not open this download. Reconnect and try again.' });
    }
  }

  const projects = library?.projects ?? [];
  const label = projectLabels(projects);
  const unsaved = progress?.work !== progress?.saved;
  const changed = progress && (progress.work.edits.length > 0 || Object.keys(progress.work.drafts).length > 0);
  return <>
    <header className="appbar"><strong>Audio Performance Generator</strong></header>
    <main className="offline-projects">
      <section className="story-heading">
        <div className="spacer">
          <h1>{opened?.entry.title ?? 'Offline editor'}</h1>
          <span className="muted small" role="status">{opened
            ? 'Offline editor · Revision ' + opened.entry.revision + ' on this device'
            : busy ? 'Checking recordings…' : 'Server unavailable. Retry when connected.'}</span>
          {opened?.entry.role === 'editor' && <OfflineDeadline checkedAt={opened.entry.checkedAt} />}
          {progress && changed && <div className="small" role="status">
            {unsaved ? !progress.error && 'Saving on this device…'
              : <><strong>Saved on this device</strong> · <span>Waiting to sync with server</span></>}
            {progress.work.edits.length > 0 && progress.work.edits === progress.saved.edits &&
              <div className="muted">Timeline saved locally</div>}
          </div>}
        </div>
        {opened && <button disabled={unsaved} onClick={close}>Close project</button>}
        {library && <button disabled={unsaved && !progress?.error} onClick={() => {
          if (unsaved && !window.confirm('Lock downloads and lose unsaved changes in this window?')) return;
          lockDownloads();
          hide();
        }}>Lock downloads</button>}
        <button disabled={unsaved} onClick={() => {
          close();
          if (library) history.replaceState(history.state, '', '/projects');
          retry();
        }}>Retry</button>
      </section>
      {library && paused && !opened && <p className="warn" role="alert">{renew}</p>}
      {error && <p className="error" role="alert">{error.message}</p>}
      {opened && !opened.session && <p role="status">Playback only. Editing needs a browser with Web Locks.</p>}
      {opened?.session && progress?.error && <div className="row">
        <span className="error" role="alert">{progress.error} Keep this window open and retry.</span>
        <button onClick={opened.session.retry}>Retry save</button>
      </div>}
      {!opened && projects.length > 0 && (
        <section className="panel" aria-label="Downloaded projects">
          <h2>Downloaded projects</h2>
          {projects.map(entry => <div className="row" key={entry.id}>
            <div className="spacer">
              <strong>{label(entry)}</strong>
              {entry.role === 'editor' && <OfflineDeadline checkedAt={entry.checkedAt} />}
              <div className="small muted">Revision {entry.revision} · {entry.role === 'owner' ? 'Owner' : 'Editor'}</div>
            </div>
            <button disabled={busy} aria-label={'Open offline ' + label(entry)}
              onClick={() => void open(entry)}>Open offline</button>
          </div>)}
        </section>
      )}
      {(opened || projects.length === 0) && <Timeline key={opened?.entry.id ?? ''} offline={opened?.audio} />}
      {opened?.session && progress && <>
        <ClipSettings />
        <OfflineDrafts originals={opened.drafts} edit={opened.session.edit} progress={progress} />
      </>}
    </main>
  </>;
}
