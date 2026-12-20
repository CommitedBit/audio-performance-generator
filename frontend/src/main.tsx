import { StrictMode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { currentSession, requestSession } from './api/accounts';
import { watchSession } from './api/sessionWatch';
import { offlineLaunch, prepareEditor } from './api/editorShell';
import OfflineProjects from './pages/OfflineProjects';
import { watchOfflineAccess } from './api/offlineLibrary';
import useProjectStore from './store/useProjectStore';

const host = document.getElementById('root')!;
const root = createRoot(host);
let visit = 0;
watchOfflineAccess();

function mount() {
  root.render(<StrictMode><App key={visit} /></StrictMode>);
}

async function start() {
  // Mounting the editor or settings starts media requests. Only a confirmed
  // 404 permits those requests to use this browser's legacy key and host.
  root.render(<main role="status">Checking server access…</main>);
  try {
    await requestSession('GET');
  } catch (error) {
    // An HTTP refusal or malformed session is never permission to use
    // the previous identity. Only a transport outage can open local data.
    if (offlineLaunch()) {
      const local = error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError');
      root.render(<OfflineProjects retry={start} local={local} />);
      return;
    }
    root.render(
      <main>
        <p role="alert">Could not check server access. Check the connection and try again.</p>
        <button onClick={start}>Retry</button>
      </main>
    );
    return;
  }
  if (location.pathname === '/index.html') history.replaceState(history.state, '', '/' + location.search + location.hash);
  if (currentSession !== 'disabled') {
    // Projects shows progress and owns retries. Other entry points can
    // prepare the public editor in the background after the same check.
    if (location.pathname !== '/projects') void prepareEditor();
    watchSession(host, () => {
      // A new React tree also drops component-local prompts, file inputs,
      // pending invites and provider choices from the previous identity.
      visit++;
      flushSync(() => {
        useProjectStore.setState(useProjectStore.getInitialState(), true);
        mount();
      });
    });
  }
  mount();
}

void start();
