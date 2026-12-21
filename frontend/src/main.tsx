import { StrictMode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { currentSession, requestSession } from './api/accounts';
import { watchSession } from './api/sessionWatch';
import { offlineLaunch, prepareEditor } from './api/editorShell';
import Timeline from './components/Timeline';
import useProjectStore from './store/useProjectStore';

const host = document.getElementById('root')!;
const root = createRoot(host);
let visit = 0;

function mount() {
  root.render(<StrictMode><App key={visit} /></StrictMode>);
}

async function start() {
  // Mounting the editor or settings starts media requests. Only a confirmed
  // 404 permits those requests to use this browser's legacy key and host.
  root.render(<main role="status">Checking server access…</main>);
  try {
    await requestSession('GET');
  } catch {
    if (offlineLaunch()) {
      root.render(<>
        <header className="appbar"><strong>Audio Performance Generator</strong></header>
        <main>
          <section className="story-heading">
            <div className="spacer">
              <h1>Offline editor</h1>
              <span className="muted" role="status">Server unavailable. Reconnect to open a project.</span>
            </div>
            <button onClick={start}>Retry</button>
          </section>
          <Timeline />
        </main>
      </>);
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
