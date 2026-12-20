import { accountRequest, currentSession } from './accounts';
import { accountSignal } from './accountScope';
import { documentFor, parseVersion, timeline, version } from './library';
import type { WorkBase } from './offlineWork';
import { applyEdit, compatibleChanges, type TimelineEdit } from '../store/timelineEdits';
import type { Project } from '../types/timeline';

export class OfflineConflict extends Error {}

function check(ok: boolean) {
  if (!ok) throw new Error('Could not confirm the timeline changes. Keep the download and retry sync.');
}

function apply(project: Project, edit: TimelineEdit) {
  return { ...project, clips: project.clips.map(c => c.id === edit.clipId ? applyEdit(c, edit) : c) };
}

function same(a: Project, b: Project) {
  return JSON.stringify(documentFor(a)) === JSON.stringify(documentFor(b));
}

// The caller holds the file lock and has verified the complete edit queue.
// A prior sync may have committed any prefix before losing its connection.
export async function syncEdits(base: WorkBase, edits: readonly TimelineEdit[], signal: AbortSignal): Promise<number> {
  const scope = AbortSignal.any([signal, accountSignal()]);
  scope.throwIfAborted();
  const { accountId, ref, project } = base;
  let parent = parseVersion(base.etag);
  const clips = new Set(project.clips.map(c => c.id));
  check(typeof currentSession === 'object' && currentSession.id === accountId && project.id === ref.id &&
    parent.revision === ref.revision && new Set(edits.map(e => e.editId)).size === edits.length &&
    edits.every(e => e.projectId === ref.id && e.baseRevision === ref.revision && clips.has(e.clipId)));

  let seen = parent;
  let previous = project;
  let local = project;
  for (const edit of edits) {
    // Keep the original baseRevision. The chain of committed parent tags
    // lets the server distinguish this queue from another tab on our login.
    const response = await accountRequest(`projects/${ref.id}/edits`, 'POST', JSON.stringify(edit), scope, accountId,
      { projectId: ref.id, editBase: parent.etag, recoverEdit: true });
    scope.throwIfAborted();
    if (response.status === 412 || response.status === 409) {
      throw new OfflineConflict('The timeline changed. Your offline edits are still on this device.');
    }
    const latest = version(response);
    const headers = response.headers;
    const proof = headers.get('X-Story-Committed-ETag');
    const commit = proof === null ? latest : parseVersion(proof);
    check(latest.role === ref.role && !headers.has('X-Story-Conflict') && !headers.has('Content-Range') &&
      headers.get('X-Story-Base') === parent.etag && headers.get('X-Story-Edit-Id') === edit.editId &&
      headers.get('X-Story-Edit-Revision') === String(commit.revision) && commit.revision > parent.revision &&
      (proof === null || commit.revision < latest.revision) && latest.revision >= seen.revision);
    const received = timeline(await response.json(), ref.id);
    scope.throwIfAborted();
    if (latest.revision === seen.revision) check(latest.etag === seen.etag && same(received, previous));
    if (commit.revision === seen.revision) check(commit.etag === seen.etag);

    // A replay can return later edits, even a subsequent change to this
    // very field. Only a proven older commit permits that substitution.
    local = apply(local, edit);
    const allowed = compatibleChanges(local.clips, received.clips, proof === null ? [edit] : []);
    check(same(received, { ...local, clips: allowed }));
    if (proof === null && latest.revision === seen.revision + 1) check(same(received, apply(previous, edit)));
    previous = received;
    seen = latest;
    parent = commit;
  }
  return seen.revision;
}
