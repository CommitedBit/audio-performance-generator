import { onAccountChange, pausePlayback } from './accountScope';
import { expireAccount, requestSession } from './accounts';

const changed = 'story.session.changed';

// One watcher per document. Other tabs only signal invalidation. No account
// details, session tokens, prompts or media identifiers enter shared storage.
export function watchSession(host: HTMLElement, closeEditor: () => void) {
  let channel: BroadcastChannel | undefined;
  try {
    channel = new BroadcastChannel(changed);
    channel.onmessage = event => { if (event.data === changed) invalidate(); };
  } catch {
    // WebKit may skip storage events until this document opens storage.
    // Access the count only. Private windows can also prohibit storage.
    try { void localStorage.length; } catch { /* Recheck the cookie on focus. */ }
  }
  function notify() {
    try {
      if (channel) channel.postMessage(changed);
      else {
        localStorage.setItem(changed, 'changed');
        localStorage.removeItem(changed);
      }
    } catch { /* Denied storage cannot undo a successful session change. */ }
  }

  let pending: AbortController | undefined;
  const status = document.createElement('main');
  status.setAttribute('role', 'status');
  host.after(status);

  function cover() {
    host.hidden = true;
    status.textContent = 'Checking server access…';
  }

  function reveal() {
    if (!document.hidden) {
      status.textContent = '';
      host.hidden = false;
    }
  }

  async function check() {
    pending?.abort();
    const controller = pending = new AbortController();
    try {
      await requestSession('GET', undefined, controller.signal);
      if (!controller.signal.aborted) reveal();
    } catch {
      if (controller.signal.aborted) return;
      // Keep the same writer's unsaved draft behind the cover during an
      // outage. Reveal it only after checking the cookie again.
      pausePlayback();
      host.hidden = true;
      status.textContent = 'Could not check your account. ';
      const retry = document.createElement('button');
      retry.textContent = 'Retry';
      retry.onclick = () => { cover(); void check(); };
      status.append(retry);
    } finally {
      if (pending === controller) pending = undefined;
    }
  }

  function invalidate() {
    cover();
    expireAccount();
    void check();
  }

  onAccountChange(local => {
    pending?.abort();
    closeEditor();
    if (local) notify();
    reveal();
  });

  window.addEventListener('storage', event => {
    if (event.key === changed && event.newValue !== null) invalidate();
  });
  window.addEventListener('pagehide', () => { pending?.abort(); cover(); pausePlayback(); });
  window.addEventListener('pageshow', event => {
    if (event.persisted) { cover(); void check(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cover();
    else { pausePlayback(); void check(); }
  });
  window.addEventListener('focus', () => {
    if (document.hidden) return;
    // A second window can replace the cookie without hiding this one.
    // Never reveal the old editor while a slow check is outstanding.
    cover();
    if (!channel) pausePlayback();
    void check();
  });
  window.setInterval(() => { if (!host.hidden && !pending) void check(); }, 60_000);
}
