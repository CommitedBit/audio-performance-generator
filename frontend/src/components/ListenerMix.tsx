import { useLayoutEffect, useRef, useState } from 'react';
import { accountSignal, onAccessPaused, pausePlayback } from '../api/accountScope';
import { approveMix, MixError, mixStatus, previewMix, type Preview } from '../api/mixes';
import projects, { type ProjectState } from '../store/useProjectStore';
import './ListenerMix.css';

type Server = NonNullable<ProjectState['server']>;
type Action = { kind: 'preview'; etag: string } | { kind: 'approve'; audio: Preview };
type Panel = {
  approved?: { etag: string; revision: number } | null;
  audio?: Preview;
  pending?: Action['kind'];
  error?: string;
};
const expired = 'This preview has expired. Preview the saved version again.';

function Player({ audio }: { audio: Preview }) {
  const player = useRef<HTMLAudioElement>(null);
  const starting = useRef(false);
  useLayoutEffect(() => {
    const element = player.current!;
    const url = URL.createObjectURL(audio.blob);
    element.src = url;
    const off = onAccessPaused(() => { if (!starting.current) element.pause(); });
    const unsubscribe = projects.subscribe((current, previous) => {
      if (current.playing && !previous.playing) element.pause();
    });
    return () => {
      off();
      unsubscribe();
      element.pause();
      element.removeAttribute('src');
      element.load();
      URL.revokeObjectURL(url);
    };
  }, [audio]);

  function listen() {
    starting.current = true;
    try { pausePlayback(); } finally { starting.current = false; }
  }

  return <audio controls preload="metadata" aria-label={`Preview of version ${audio.revision}`}
    ref={player} onPlay={listen} />;
}

export default function ListenerMix({ server, canPreview }: { server: Server; canPreview: boolean }) {
  const { id, accountId, liveVisit } = server;
  const [panel, setPanel] = useState<Panel>();
  const send = useRef<(action?: Action) => void>(null);

  // A visit survives live edits. A new visit to the same ID must drop the old
  // audio and every outstanding request, even if the account is unchanged.
  useLayoutEffect(() => {
    const visit = new AbortController();
    const session = accountSignal();
    let pending: AbortController | undefined;
    let writing = false;
    function retire() {
      visit.abort();
      setPanel(undefined);
    }
    async function run(action?: Action) {
      if (writing || visit.signal.aborted) return;
      writing = !!action;
      pending?.abort();
      pending = new AbortController();
      const signal = AbortSignal.any([pending.signal, visit.signal, session]);
      const scope = { id, accountId, signal };
      let refresh = false;
      try {
        if (action) {
          setPanel(p => p && { approved: p.approved, pending: action.kind });
          if (action.kind === 'preview') {
            const next = await previewMix(scope, action.etag);
            if (!signal.aborted) setPanel(next);
          } else {
            const approved = await approveMix(scope, action.audio);
            if (!signal.aborted) setPanel({ approved });
          }
        } else {
          const approved = await mixStatus(scope);
          if (!signal.aborted) setPanel(p => p?.audio && p.approved?.etag !== approved?.etag
            ? { approved, error: expired } : { ...p, approved });
        }
      } catch (e) {
        if (signal.aborted) return;
        const reason = e instanceof MixError ? e.message : '';
        if (reason === 'access') {
          setPanel(undefined);
          return;
        }
        if (!action) {
          // Hide the audio and any stale approval, but keep a lost write
          // visible until this previously authorized visit can recheck it.
          setPanel(p => p && { error: p.error });
          return;
        }
        // Approval is single use. Even a missing reply can mean the server accepted it.
        refresh = action.kind === 'approve';
        const error = reason === 'expired' ? expired : reason === 'changed'
          ? 'The timeline changed. Preview the latest saved version.'
          : refresh ? 'Approval unconfirmed. Check the approved version before trying again.'
          : 'Preview unavailable. Check the saved recordings and try again.';
        setPanel(p => p && { approved: refresh ? undefined : p.approved, error });
      } finally {
        if (!signal.aborted) {
          writing = false;
          if (refresh) void run();
        }
      }
    }
    send.current = run;
    session.addEventListener('abort', retire);
    const check = () => { void run(); };
    check();
    const timer = window.setInterval(check, 15_000);
    window.addEventListener('focus', check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
      session.removeEventListener('abort', retire);
      send.current = null;
      retire();
    };
  }, [id, accountId, liveVisit]);

  if (!panel) return null;
  const { approved, audio, pending, error } = panel;
  return (
    <section className="panel listener-mix" aria-label="Listener mix">
      <div className="row">
        <div className="spacer">
          <h2>Listener mix</h2>
          <div role="status" className="muted">{approved === undefined ? 'Approval status unavailable.' : approved
            ? `Version ${approved.revision} approved for Listeners.` : 'No version approved.'}</div>
        </div>
        {approved === undefined
          ? <button type="button" onClick={() => send.current?.()}>Refresh approval</button>
          : <button type="button" disabled={!canPreview || !!pending}
              onClick={() => send.current?.({ kind: 'preview', etag: server.etag })}>
              Preview version {server.revision}
            </button>}
      </div>
      {pending && <div role="status">{pending === 'preview' ? 'Preparing preview…' : 'Approving mix…'}</div>}
      {audio && <div className="row">
        <div>
          <strong>Preview of version {audio.revision}</strong>
          {audio.etag !== server.etag && <div className="warn">The timeline is now version {server.revision}.</div>}
        </div>
        <Player audio={audio} />
        <button type="button" onClick={() => send.current?.({ kind: 'approve', audio })}>
          Approve version {audio.revision} for Listeners
        </button>
      </div>}
      {error && <div role="alert" className="error">{error}</div>}
    </section>
  );
}
