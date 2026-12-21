import store from '../store/useProjectStore';
import type { Project } from '../types/timeline';
import { accountSignal } from './accountScope';
import { currentSession } from './accounts';
import { saveProject } from './library';

// A writer belongs to the account visit, so leaving the editor for Projects
// doesn't interrupt a write or drop edits waiting for its ETag.
export function startAutosave() {
  const scope = accountSignal();
  let active: AbortController | undefined;

  function retire() {
    active?.abort();
    active = undefined;
    const { saving, saveError } = store.getState();
    if (saving || saveError) store.setState({ saving: false, saveError: undefined });
  }

  async function drain(retry?: Project) {
    const { server, project, saveError } = store.getState();
    if (active || scope.aborted || !server || server.liveStopped || server.position || server.role === 'viewer' ||
      typeof currentSession !== 'object' || currentSession.id !== server.accountId ||
      project === server.clean || (saveError && !retry)) return;
    const controller = active = new AbortController();
    let sent = retry ?? project;
    store.setState({ saving: true, saveError: undefined });
    try {
      await saveProject(controller.signal, retry && {
        sent, onSubmit: next => { sent = next; },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      active = undefined;
      // A timeout may have committed. Only Retry may check that snapshot
      // against the server before submitting any more work.
      const failure = {
        message: error instanceof Error ? error.message : 'Could not save changes.',
        retry: () => {
          if (store.getState().saveError === failure) void drain(sent);
        },
      };
      store.setState({ saving: false, saveError: failure });
      return;
    }
    if (controller.signal.aborted) return;
    active = undefined;
    const latest = store.getState();
    if (latest.server && !latest.server.position && latest.server.clean !== latest.project) void drain();
    else store.setState({ saving: false });
  }

  const unsubscribe = store.subscribe((next, previous) => {
    if (next.server === previous.server && next.project === previous.project) return;
    if (next.server?.liveStopped) return retire();
    // A save acknowledgment changes only the server baseline. Opens and
    // renames also replace the working project, even on the same story ID.
    if (next.server !== previous.server && (next.project !== previous.project ||
      next.server?.id !== previous.server?.id || next.server?.accountId !== previous.server?.accountId)) {
      retire();
    }
    void drain();
  });
  function stop() {
    unsubscribe();
    scope.removeEventListener('abort', stop);
    retire();
  }
  scope.addEventListener('abort', stop, { once: true });
  return stop;
}
