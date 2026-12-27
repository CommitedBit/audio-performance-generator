import { Link } from 'react-router-dom';
import { currentSession } from '../api/accounts';
import { pausePlayback } from '../api/accountScope';
import { cancelPositionCheck, choosePosition } from '../api/library';
import VersionHistory from '../components/VersionHistory';
import ListenerMix from '../components/ListenerMix';
import ClipSettings from '../components/ClipSettings';
import useProjectStore, { timelineLocked } from '../store/useProjectStore';
import GenerationPanel from '../components/GenerationPanel';
import Timeline from '../components/Timeline';
import PrivateDrafts from '../components/PrivateDrafts';
import { draftEditNumber, hasPendingDrafts } from '../store/useDrafts';

export default function EditorPage({ reconnecting }: { reconnecting: boolean }) {
  const server = useProjectStore(s => s.server);
  if (server && typeof currentSession === 'object' && server.accountId === currentSession.id) {
    return <StoryEditor reconnecting={reconnecting} />;
  }
  return (
    <div>
      {currentSession === 'signed out' ? (
        <p><Link to="/account">Sign in</Link> to access your recordings.</p>
      ) : currentSession !== 'disabled' && currentSession.kind === 'guest' ? (
        <p>Personal generation requires a full account. Open Account to check your invitations.</p>
      ) : <GenerationPanel />}
      <Timeline />
    </div>
  );
}

// Hide floating point noise without making two distinct cuts look identical.
function seconds(value: number, other: number) {
  const short = Number(value.toFixed(6));
  return (value !== other && short === Number(other.toFixed(6)) ? value : short) + ' s';
}

function StoryEditor({ reconnecting }: { reconnecting: boolean }) {
  const project = useProjectStore(s => s.project);
  const pending = useProjectStore(s => s.pendingEdits);
  const server = useProjectStore(s => s.server)!;
  const saving = useProjectStore(s => s.saving);
  const failure = useProjectStore(s => s.saveError);
  const deviceError = useProjectStore(s => s.deviceError);
  const cleaning = useProjectStore(s => s.cleaningDevice);
  const discard = useProjectStore(s => s.discard);
  const closing = !!discard && discard.journal === server.journal && !discard.failed;
  const dirty = server.clean !== project;
  const closeError = discard?.failed && discard.journal === server.journal && discard.edits === pending &&
    (dirty || deviceError || cleaning) &&
    'Could not discard changes on this device. Keep this tab open and try again.';
  const viewer = server.role === 'viewer';
  const phase = server.placement?.phase;
  const choice = server.position;
  const durationOnly = choice?.timing && choice.durationOnly;
  const moved = durationOnly && pending.some(e => e.clipId === choice.clipId && e.kind === 'move')
    ? project.clips.find(c => c.id === choice.clipId) : undefined;
  const setting = choice && !choice.timing && choice.setting;
  const label = setting && { gain: 'gain', fadeIn: 'fade in', fadeOut: 'fade out' }[setting];
  const prompt = choice?.timing ? (durationOnly ? 'Choose clip duration' : 'Choose clip timing') :
    label ? 'Choose ' + label : 'Choose a clip position';
  const unit = setting === 'gain' ? '' : ' s';
  const sync = server.restoring ? 'Restoring version…' :
    phase === 'pending' ? 'Adding to timeline…' : phase === 'retry' ? 'Placement unconfirmed' :
    phase === 'changed' || phase === 'denied' ? 'Reopen project' :
    choice ? (choice.checking ? 'Checking saved clip…' : prompt) :
    deviceError ? 'Device save failed' : saving || cleaning ? 'Saving…' :
    dirty ? 'Unsaved edits' : server.journalIssue ? 'Saved version' : 'Synced to server';
  const role = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer' }[server.role];

  async function close() {
    const privateEdits = hasPendingDrafts();
    if ((privateEdits || dirty || deviceError) && !window.confirm(privateEdits
      ? 'A save may still finish. Discard unsaved private drafts and timeline changes and close this project?'
      : 'Discard unsaved timeline changes and close this project?')) return;
    if ((dirty || deviceError || cleaning) && server.journal) {
      const drafts = draftEditNumber();
      const closingServer = cancelPositionCheck(server);
      const attempt = { journal: server.journal, edits: pending };
      useProjectStore.setState({ discard: attempt });
      try { await server.journal.discard(); }
      catch {
        if (useProjectStore.getState().discard === attempt) {
          useProjectStore.setState({ discard: { ...attempt, failed: true } });
        }
        return;
      }
      if (useProjectStore.getState().discard === attempt) useProjectStore.setState({ discard: undefined });
      const current = useProjectStore.getState();
      // The access watch can stop this visit during deletion. Its metadata
      // change alone must never restore an abandoned queue.
      const stopped = current.server?.liveStopped && current.server.journal === server.journal &&
        current.server.liveVisit === server.liveVisit && current.pendingEdits === pending;
      if ((current.server !== closingServer && !stopped) || current.project !== project || draftEditNumber() !== drafts) {
        if (current.server?.journal === server.journal) server.journal.write(current);
        return;
      }
    }
    pausePlayback();
    useProjectStore.setState(useProjectStore.getInitialState(), true);
  }

  if (server.liveStopped) {
    const reason = server.liveStopped === 'denied' ? 'Project access changed.' : 'Project history changed.';
    return <>
      <p role="alert">{reason} Check <Link to="/projects">Projects</Link> before reopening.</p>
      {(dirty || hasPendingDrafts()) && <p>Unsaved changes are hidden in this tab. Closing or reopening discards them.</p>}
      {closeError && <p role="alert">{closeError}</p>}
      <button disabled={closing} onClick={close}>Close project</button>
    </>;
  }
  return (
    <>
      <div className="story-heading">
        <div className="spacer">
          <h1>{project.name}</h1>
          <span className="small muted" role="status">
            {role} · {reconnecting ? 'Reconnecting to live updates…' : sync}
          </span>
        </div>
        {!viewer && failure && <button disabled={closing} onClick={failure.retry}>Retry save</button>}
        <button disabled={saving || cleaning || closing} onClick={close}>Close project</button>
      </div>
      {closeError && <p role="alert">{closeError}</p>}
      {deviceError && <div role="alert">
        {dirty ? 'The latest edits are not safe on this device.' : 'Old edits could return on this device.'}
        {' '}Keep this tab open. <button disabled={closing} onClick={deviceError.retry}>Retry device save</button>
      </div>}
      {server.journalIssue && <p role="alert">
        {server.journalIssue === 'unavailable'
          ? 'Timeline editing is paused. Enable browser storage and reopen this project in a supported browser.'
          : server.journalIssue === 'additional'
          ? 'Edits from another tab are still on this device. Finish this save, then reopen the project to recover them.'
          : 'Edits for a different version remain on this device. They could not be applied. Check version history before restoring.'}
      </p>}
      {failure && <p className="error" role="alert">{failure.message}</p>}
      {choice?.timing ? (
        <div className="panel position-choice" role="group" aria-label={prompt}>
          <div className="spacer">
            <strong>{choice.label}</strong>
            <div className="muted">{durationOnly
              ? 'Choose the duration only.'
              : 'These edits overlap. Choose which timing everyone will hear.'}
              {moved && <> Your move to {seconds(moved.start, choice.saved.start)} stays queued and will be checked separately.</>}
            </div>
          </div>
          {(['saved', 'mine'] as const).map(side => {
            const cut = choice[side];
            const other = side === 'saved' ? choice.mine : choice.saved;
            return (
              <div className="timing-option" key={side}>
                <strong>{side === 'saved' ? 'Saved' : 'Your'} {durationOnly ? 'duration' : 'timing'}</strong>
                <dl>
                  {!durationOnly && <>
                    <dt>Start</dt><dd>{seconds(cut.start, other.start)}</dd>
                    <dt>Source offset</dt><dd>{seconds(cut.offset, other.offset)}</dd>
                  </>}
                  <dt>Duration</dt><dd>{seconds(cut.duration, other.duration)}</dd>
                </dl>
                <button disabled={closing || choice.checking} onClick={() => void choosePosition(choice, side)}>
                  {side === 'saved' ? 'Keep saved' : 'Use mine'}
                </button>
              </div>
            );
          })}
          {choice.error && <div className="error" role="alert">{choice.error}</div>}
        </div>
      ) : choice && (
        <div className="panel position-choice" role="group" aria-label={prompt}>
          <div className="spacer">
            <strong>{choice.label}</strong>
            <div className="muted">{label
              ? `You both changed the ${label}. Choose which value everyone will hear.`
              : 'This clip moved twice. Choose where it should start for everyone.'}</div>
          </div>
          <div className="row">
            <button disabled={closing || choice.checking} onClick={() => void choosePosition(choice, 'saved')}>
              Keep saved · {choice.saved}{unit}
            </button>
            <button disabled={closing || choice.checking} onClick={() => void choosePosition(choice, 'mine')}>
              Use mine · {choice.mine}{unit}
            </button>
          </div>
          {choice.error && <div className="error" role="alert">{choice.error}</div>}
        </div>
      )}
      <Timeline />
      {!timelineLocked(server) && <ClipSettings />}
      {!viewer && <ListenerMix key={server.accountId + ':' + server.id + ':' + server.role} server={server}
        canPreview={!saving && !dirty && !failure && !timelineLocked(server) && project.clips.length > 0} />}
      {server.role === 'owner' && <VersionHistory server={server} reconnecting={reconnecting} dirty={dirty || saving === true} />}
      {!viewer && <PrivateDrafts key={server.id} />}
    </>
  );
}
