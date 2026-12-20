import { useEffect, useState } from 'react';
import { accountSignal, pausePlayback } from '../api/accountScope';
import { currentSession } from '../api/accounts';
import { waitForProject } from '../api/library';
import store, { type ProjectState } from '../store/useProjectStore';

function ready(state: ProjectState) {
  const { server, project, saving, saveError, pendingEdits, gesture } = state;
  const phase = server?.placement?.phase;
  return !!server?.liveVisit && !server.liveStopped && !gesture && !saving && !saveError &&
    !pendingEdits.length && project === server.clean && (!phase || phase === 'done' || phase === 'failed');
}

// Only the mounted editor follows a shared story. A private draft has
// its own writer and may remain dirty while the timeline advances.
export function useLiveProject() {
  const server = store(s => s.server);
  const enabled = store(ready);
  const [retrying, setRetrying] = useState<ProjectState['server']>();

  useEffect(() => {
    if (!enabled || !server || typeof currentSession !== 'object' || server.accountId !== currentSession.id) return;
    const scope = accountSignal();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let backoff = 1000;

    // An aborted fetch may still finish parsing. Recheck the exact
    // acknowledged snapshot and any newer local work before installing it.
    const current = () => !controller.signal.aborted && !scope.aborted &&
      store.getState().server === server && ready(store.getState());
    const follow = async () => {
      if (!current()) return;
      let update: Awaited<ReturnType<typeof waitForProject>>;
      try {
        update = await waitForProject(server, controller.signal);
      } catch {
        if (!current()) return;
        setRetrying(server);
        timer = setTimeout(follow, backoff);
        backoff = Math.min(8000, 2 * backoff);
        return;
      }
      if (!current()) return;
      setRetrying(undefined);
      if (update === 'idle') {
        backoff = 1000;
        // Also bound the request rate if a proxy returns immediately.
        timer = setTimeout(follow, 100);
        return;
      }
      pausePlayback();
      if (!current()) return;
      if (update === 'denied' || update === 'diverged') {
        store.setState({ server: { ...server, liveStopped: update }, playing: false });
        return;
      }
      const selected = store.getState().selectedClipId;
      store.setState({ ...update, playing: false,
        selectedClipId: update.project.clips.some(c => c.id === selected) ? selected : undefined });
    };
    void follow();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [enabled, server]);
  return enabled && retrying === server;
}
