import { useLayoutEffect, useRef, useState } from 'react';
import { accountSignal, onAccessPaused, pausePlayback } from '../api/accountScope';
import { approveMix, MixError, mixStatus, previewMix, withdrawMix, type Approval, type Preview } from '../api/mixes';
import projects, { type ProjectState } from '../store/useProjectStore';
import './ListenerMix.css';

type Server = NonNullable<ProjectState['server']>;
type Action =
  | { kind: 'preview'; etag: string }
  | { kind: 'approve'; audio: Preview }
  | { kind: 'withdraw'; current: Approval };
type Panel = {
  approved?: Approval | null;
  notice?: string;
  audio?: Preview;
  pending?: Action['kind'];
  error?: string;
};
const expired = 'This preview has expired. Preview the saved version again.';

function failure(action: Action, reason: string) {
  if (action.kind === 'withdraw') {
    return reason === 'expired'
      ? 'The approved mix changed. Check the current version before withdrawing.'
      : 'Withdrawal unconfirmed. Check the approved version before trying again.';
  }
  if (reason === 'expired') return expired;
  if (action.kind === 'approve') return 'Approval unconfirmed. Check the approved version before trying again.';
  return reason === 'changed' ? 'The timeline changed. Preview the latest saved version.'
    : 'Preview unavailable. Check the saved recordings and try again.';
}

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
    let active: Action['kind'] | undefined;
    function retire() {
      visit.abort();
      setPanel(undefined);
    }
    async function run(action?: Action) {
      // A slow render must never hold up withdrawal. Keep actual changes
      // serialized and let only the most recent request update this visit.
      if (visit.signal.aborted || (active && !(active === 'preview' && action?.kind === 'withdraw'))) return;
      active = action?.kind;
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
          } else if (action.kind === 'withdraw') {
            await withdrawMix(scope, action.current);
            if (!signal.aborted) setPanel({ approved: null,
              notice: 'Version ' + action.current.revision + ' withdrawn from Listeners.' });
          } else {
            const approved = await approveMix(scope, action.audio);
            if (!signal.aborted) setPanel({ approved });
          }
        } else {
          const approved = await mixStatus(scope);
          if (!signal.aborted) setPanel(p => {
            if (p?.approved?.tag === approved?.tag && p?.approved?.etag === approved?.etag) {
              return { ...p, approved };
            }
            return { approved, error: p?.audio ? expired : p?.error };
          });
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
        // A conflict can supersede a render in progress. A lost reply can
        // mean a write succeeded. Read back the status without retrying.
        refresh = action.kind !== 'preview' || reason === 'expired';
        setPanel(p => p && { approved: refresh ? undefined : p.approved, error: failure(action, reason) });
      } finally {
        if (!signal.aborted) {
          active = undefined;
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
  const { approved, audio, pending, error, notice } = panel;
  return (
    <section className="panel listener-mix" aria-label="Listener mix">
      <div className="row">
        <div className="spacer">
          <h2>Listener mix</h2>
          <div role="status" className="muted">{approved === undefined ? 'Approval status unavailable.' : approved
            ? `Version ${approved.revision} approved for Listeners.` : 'No version approved.'}</div>
        </div>
        {approved && <button type="button" key={approved.tag} disabled={pending === 'approve' || pending === 'withdraw'}
          onClick={() => send.current?.({ kind: 'withdraw', current: approved })}>
          Withdraw version {approved.revision} from Listeners
        </button>}
        {approved === undefined
          ? <button type="button" onClick={() => send.current?.()}>Refresh approval</button>
          : <button type="button" disabled={!canPreview || !!pending}
              onClick={() => send.current?.({ kind: 'preview', etag: server.etag })}>
              Preview version {server.revision}
            </button>}
      </div>
      {notice && <div role="status">{notice}</div>}
      {pending && <div role="status">{pending === 'preview' ? 'Preparing preview…'
        : pending === 'withdraw' ? 'Withdrawing mix…' : 'Approving mix…'}</div>}
      {audio && <div className="row">
        <div>
          <strong>Preview of version {audio.revision}</strong>
          {approved && <div className="muted">Approval will replace version {approved.revision} for Listeners.</div>}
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
