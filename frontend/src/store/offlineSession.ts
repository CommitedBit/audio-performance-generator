import { OfflineWorkError, writeWork, type OfflineWork, type WorkBase, type readWork } from '../api/offlineWork';
import type { DraftKind, Submission } from '../api/drafts';
import store from './useProjectStore';

export type LocalSave = { work: OfflineWork; saved: OfflineWork; error?: string };

export function offlineSession(
  base: WorkBase, restored: Awaited<ReturnType<typeof readWork>>, signal: AbortSignal,
  current: () => boolean, render: (state: LocalSave) => void,
  lock?: AbortController,
) {
  const { accountId, ref, etag } = base;
  let { work, generation } = restored;
  render({ work, saved: work });
  if (!lock) {
    store.setState({ project: restored.project, server: { accountId, id: ref.id, clean: base.project,
      role: 'viewer', revision: ref.revision, etag } });
    return;
  }
  const file = lock;
  const server = { accountId, id: ref.id, clean: base.project, role: ref.role,
    revision: ref.revision, etag, editReceipts: true };
  let saved = work;
  let writing = false;

  function warn(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = true;
  }

  // A completed transaction acknowledges only the snapshot it captured.
  // Coalesce typing behind it without losing intervening timeline edits.
  async function save() {
    if (signal.aborted || !current() || saved === work) return;
    window.addEventListener('beforeunload', warn);
    render({ work, saved });
    if (writing) return;
    writing = true;
    try {
      while (saved !== work) {
        const pending = work;
        generation = await writeWork(base, pending, generation, file.signal);
        saved = pending;
      }
      window.removeEventListener('beforeunload', warn);
      if (!signal.aborted && current()) render({ work, saved });
    } catch (cause) {
      if (signal.aborted || !current()) return;
      const error = cause instanceof OfflineWorkError ? cause.message : 'Could not save on this device.';
      render({ work, saved, error });
    } finally {
      writing = false;
      if (signal.aborted) file.abort();
    }
  }

  store.setState({ project: restored.project, pendingEdits: work.edits, server });
  const stop = store.subscribe(({ server: active, pendingEdits }) => {
    if (server !== active || pendingEdits === work.edits || !current()) return;
    work = { ...work, edits: pendingEdits };
    void save();
  });
  signal.addEventListener('abort', () => {
    stop();
    window.removeEventListener('beforeunload', warn);
    // A new directory can arrive during a write. Retire the view now,
    // but finish accepted bytes under the original account and base.
    if (!writing) file.abort();
  }, { once: true });
  return {
    retry: save,
    edit(kind: DraftKind, next: Submission) {
      if (signal.aborted || !current()) return;
      const others = (work.drafts[kind] ?? []).filter(d => d.id !== next.id);
      work = { ...work, drafts: { ...work.drafts, [kind]: [...others, next] } };
      void save();
    },
  };
}
