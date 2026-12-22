import store, { type ProjectState } from '../store/useProjectStore';
import type { Project } from '../types/timeline';
import { accountSignal } from './accountScope';
import { currentSession } from './accounts';
import { saveProject } from './library';

// A writer belongs to the account visit, so leaving the editor for Projects
// doesn't interrupt a write or drop edits waiting for its ETag.
export function startAutosave() {
  const scope = accountSignal();
  let active: AbortController | undefined;
  let checkpoint = 0;

  // A second gesture can arrive behind a failed request, and the final
  // deletion happens after an ACK or Keep saved. Neither starts a POST.
  // Report these failures separately so Retry save retains its original ID.
  async function persist(state: ProjectState) {
    const journal = state.server?.journal;
    if (!journal || scope.aborted || state.server?.liveStopped) return;
    const attempt = ++checkpoint;
    const current = () => !scope.aborted && attempt === checkpoint &&
      store.getState().server?.journal === journal && store.getState().pendingEdits === state.pendingEdits;
    if (!state.pendingEdits.length) store.setState({ cleaningDevice: true });
    try {
      await journal.flush(state);
      if (current()) store.setState({ deviceError: undefined, cleaningDevice: false });
    } catch {
      if (current()) store.setState({ cleaningDevice: false, deviceError: {
        retry: () => { if (current()) void persist(store.getState()); },
      } });
    }
  }

  function retire() {
    active?.abort();
    active = undefined;
    const { saving, saveError } = store.getState();
    if (saving || saveError) store.setState({ saving: false, saveError: undefined });
  }

  async function drain(retry?: Project) {
    const { server, project, saveError } = store.getState();
    if (active || scope.aborted || !server || server.liveStopped || server.position || server.role === 'viewer' ||
      server.journalIssue === 'unavailable' || typeof currentSession !== 'object' || currentSession.id !== server.accountId ||
      project === server.clean || (saveError && !retry)) return;
    const controller = active = new AbortController();
    let sent = retry ?? project;
    store.setState({ saving: true, saveError: undefined });
    try {
      if (server.journal) {
        await server.journal.flush(store.getState());
        if (controller.signal.aborted || scope.aborted) return;
      }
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
    const journal = next.server?.journal;
    if (previous.server?.journal && previous.server.journal !== journal) {
      previous.server.journal.close();
      store.setState({ deviceError: undefined, cleaningDevice: false });
    }
    if (journal && next.pendingEdits !== previous.pendingEdits &&
        (next.pendingEdits.length || journal === previous.server?.journal)) void persist(next);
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
