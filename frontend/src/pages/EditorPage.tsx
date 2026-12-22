import { useState } from 'react';
import { Link } from 'react-router-dom';
import { currentSession } from '../api/accounts';
import { pausePlayback } from '../api/accountScope';
import { choosePosition } from '../api/library';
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
  const server = useProjectStore(s => s.server)!;
  const saving = useProjectStore(s => s.saving);
  const failure = useProjectStore(s => s.saveError);
  const deviceError = useProjectStore(s => s.deviceError);
  const cleaning = useProjectStore(s => s.cleaningDevice);
  const [closeError, setCloseError] = useState('');
  const [closing, setClosing] = useState(false);
  const dirty = server.clean !== project;
  const viewer = server.role === 'viewer';
  const phase = server.placement?.phase;
  const choice = server.position;
  const setting = choice && !choice.timing && choice.setting;
  const label = setting && { gain: 'gain', fadeIn: 'fade in', fadeOut: 'fade out' }[setting];
  const prompt = label ? 'Choose ' + label : 'Choose a clip position';
  const unit = setting === 'gain' ? '' : ' s';
  const sync = server.restoring ? 'Restoring version…' :
    phase === 'pending' ? 'Adding to timeline…' : phase === 'retry' ? 'Placement unconfirmed' :
    phase === 'changed' || phase === 'denied' ? 'Reopen project' :
    choice ? (choice.checking ? 'Checking saved clip…' : choice.timing ? 'Choose clip timing' : prompt) :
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
      setClosing(true);
      try { await server.journal.discard(); }
      catch {
        setCloseError('Could not discard changes on this device. Keep this tab open and try again.');
        return;
      } finally { setClosing(false); }
      const current = useProjectStore.getState();
      if (current.server !== server || current.project !== project || draftEditNumber() !== drafts) {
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
        {!viewer && failure && <button onClick={failure.retry}>Retry save</button>}
        <button disabled={saving || cleaning || closing} onClick={close}>Close project</button>
      </div>
      {closeError && <p role="alert">{closeError}</p>}
      {deviceError && <div role="alert">
        {dirty ? 'The latest edits are not safe on this device.' : 'Old edits could return on this device.'}
        {' '}Keep this tab open. <button onClick={deviceError.retry}>Retry device save</button>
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
        <div className="panel position-choice" role="group" aria-label="Choose clip timing">
          <div className="spacer">
            <strong>{choice.label}</strong>
            <div className="muted">These edits overlap. Choose which timing everyone will hear.</div>
          </div>
          {(['saved', 'mine'] as const).map(side => {
            const cut = choice[side];
            const other = side === 'saved' ? choice.mine : choice.saved;
            return (
              <div className="timing-option" key={side}>
                <strong>{side === 'saved' ? 'Saved timing' : 'Your timing'}</strong>
                <dl>
                  <dt>Start</dt><dd>{seconds(cut.start, other.start)}</dd>
                  <dt>Source offset</dt><dd>{seconds(cut.offset, other.offset)}</dd>
                  <dt>Duration</dt><dd>{seconds(cut.duration, other.duration)}</dd>
                </dl>
                <button disabled={choice.checking} onClick={() => void choosePosition(choice, side)}>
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
            <button disabled={choice.checking} onClick={() => void choosePosition(choice, 'saved')}>
              Keep saved · {choice.saved}{unit}
            </button>
            <button disabled={choice.checking} onClick={() => void choosePosition(choice, 'mine')}>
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
