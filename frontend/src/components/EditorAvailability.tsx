import { useEffect, useState } from 'react';
import { prepareEditor, watchEditorStatus } from '../api/editorShell';

export default function EditorAvailability() {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof prepareEditor>>>();
  useEffect(() => {
    if (!import.meta.env.PROD) return;
    const stop = watchEditorStatus(setStatus);
    void prepareEditor();
    return stop;
  }, []);

  if (!import.meta.env.PROD) return null;
  return (
    <div className="row small muted" role="status">
      {!status && 'Preparing the editor for offline use…'}
      {status === 'ready' && <>
        <strong>Editor available offline</strong>
        <span>Reopen verified downloads here when the server is unreachable.</span>
      </>}
      {status === 'unsupported' && 'Offline setup needs a supported browser and a secure connection.'}
      {status === 'failed' && <>
        <span>Could not store the editor. Check your connection and browser storage.</span>
        <button onClick={() => { setStatus(undefined); void prepareEditor(); }}>Retry offline setup</button>
      </>}
    </div>
  );
}
