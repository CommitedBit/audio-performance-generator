import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { requestSession } from './api/accounts';

const root = createRoot(document.getElementById('root')!);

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
  root.render(<StrictMode><App /></StrictMode>);
}

void start();
