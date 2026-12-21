import { StrictMode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { currentSession, requestSession } from './api/accounts';
import { watchSession } from './api/sessionWatch';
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
    root.render(
      <main>
        <p role="alert">Could not check server access. Check the connection and try again.</p>
        <button onClick={start}>Retry</button>
      </main>
    );
    return;
  }
  if (currentSession !== 'disabled') {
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
