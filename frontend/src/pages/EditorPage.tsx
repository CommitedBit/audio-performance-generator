import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { currentSession } from '../api/accounts';
import { pausePlayback } from '../api/accountScope';
import { saveProject } from '../api/library';
import useProjectStore from '../store/useProjectStore';
import GenerationPanel from '../components/GenerationPanel';
import Timeline from '../components/Timeline';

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
  const project = useProjectStore(s => s.project);
  const server = useProjectStore(s => s.server)!;
  const pending = useRef<AbortController>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const dirty = server.clean !== project;
  const viewer = server.role === 'viewer';
  const role = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer' }[server.role];
  useEffect(() => () => pending.current?.abort(), []);

  async function save() {
    if (saving || !dirty || viewer) return;
    const controller = pending.current = new AbortController();
    setSaving(true);
    setError('');
    try {
      await saveProject(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Could not save changes.');
    } finally {
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  function close() {
    if (dirty && !window.confirm('Discard unsaved timeline changes and close this project?')) return;
    pausePlayback();
    useProjectStore.setState(useProjectStore.getInitialState(), true);
  }

  return (
    <>
      <div className="story-heading">
        <div className="spacer">
          <h1>{project.name}</h1>
          <span className="small muted" role="status">
            {role} · {saving ? 'Saving…' : dirty ? 'Unsaved edits' : 'Synced to server'}
          </span>
        </div>
        {!viewer && <button disabled={saving || !dirty} onClick={save}>Save changes</button>}
        <button disabled={saving} onClick={close}>Close project</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <Timeline />
    </>
  );
}
