import { Link } from 'react-router-dom';
import { currentSession } from '../api/accounts';
import { pausePlayback } from '../api/accountScope';
import { choosePosition } from '../api/library';
import ClipSettings from '../components/ClipSettings';
import useProjectStore, { timelineLocked } from '../store/useProjectStore';
import GenerationPanel from '../components/GenerationPanel';
import Timeline from '../components/Timeline';
import PrivateDrafts from '../components/PrivateDrafts';
import { hasPendingDrafts } from '../store/useDrafts';
import { useLiveProject } from '../hooks/useLiveProject';

export default function EditorPage() {
  const server = useProjectStore(s => s.server);
  if (server && typeof currentSession === 'object' && server.accountId === currentSession.id) {
    return <StoryEditor />;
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

function StoryEditor() {
  const reconnecting = useLiveProject();
  const project = useProjectStore(s => s.project);
  const server = useProjectStore(s => s.server)!;
  const saving = useProjectStore(s => s.saving);
  const failure = useProjectStore(s => s.saveError);
  const dirty = server.clean !== project;
  const viewer = server.role === 'viewer';
  const phase = server.placement?.phase;
  const choice = server.position;
  const sync = phase === 'pending' ? 'Adding to timeline…' : phase === 'retry' ? 'Placement unconfirmed' :
    phase === 'changed' || phase === 'denied' ? 'Reopen project' :
    choice ? (choice.checking ? 'Checking saved position…' : 'Choose a clip position') :
    saving ? 'Saving…' : dirty ? 'Unsaved edits' : 'Synced to server';
  const role = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer' }[server.role];

  function close() {
    const privateEdits = hasPendingDrafts();
    if ((privateEdits || dirty) && !window.confirm(privateEdits
      ? 'A save may still finish. Discard unsaved private drafts and timeline changes and close this project?'
      : 'Discard unsaved timeline changes and close this project?')) return;
    pausePlayback();
    useProjectStore.setState(useProjectStore.getInitialState(), true);
  }

  if (server.liveStopped) {
    const reason = server.liveStopped === 'denied' ? 'Project access changed.' : 'Project history changed.';
    return <>
      <p role="alert">{reason} Check <Link to="/projects">Projects</Link> before reopening.</p>
      <button onClick={close}>Close project</button>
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
        <button disabled={saving} onClick={close}>Close project</button>
      </div>
      {failure && <p className="error" role="alert">{failure.message}</p>}
      {choice && (
        <div className="panel position-choice" role="group" aria-label="Choose a clip position">
          <div className="spacer">
            <strong>{choice.label}</strong>
            <div className="muted">This clip moved twice. Choose where it should start for everyone.</div>
          </div>
          <div className="row">
            <button disabled={choice.checking} onClick={() => void choosePosition(choice, 'saved')}>
              Keep saved · {choice.saved} s
            </button>
            <button disabled={choice.checking} onClick={() => void choosePosition(choice, 'mine')}>
              Use mine · {choice.mine} s
            </button>
          </div>
          {choice.error && <div className="error" role="alert">{choice.error}</div>}
        </div>
      )}
      <Timeline />
      {!timelineLocked(server) && <ClipSettings />}
      {!viewer && <PrivateDrafts key={server.id} />}
    </>
  );
}
