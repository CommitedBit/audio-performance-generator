import { useEffect, useState } from 'react';
import { prepareEditor } from '../api/editorShell';

export default function EditorAvailability() {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof prepareEditor>>>();
  useEffect(() => {
    if (status || !import.meta.env.PROD) return;
    let current = true;
    void prepareEditor().then(result => { if (current) setStatus(result); });
    return () => { current = false; };
  }, [status]);

  if (!import.meta.env.PROD) return null;
  return (
    <div className="row small muted" role="status">
      {!status && 'Preparing the editor for offline use…'}
      {status === 'ready' && <>
        <strong>Editor available offline</strong>
        <span>Opening a project still requires a connection.</span>
      </>}
      {status === 'unsupported' && 'Offline setup needs a supported browser and a secure connection.'}
      {status === 'failed' && <>
        <span>Could not store the editor. Check your connection and browser storage.</span>
        <button onClick={() => setStatus(undefined)}>Retry offline setup</button>
      </>}
    </div>
  );
}
