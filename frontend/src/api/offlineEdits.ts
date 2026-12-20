import { accountRequest, currentSession } from './accounts';
import { accountSignal } from './accountScope';
import { documentFor, parseVersion, timeline, version } from './library';
import type { MoveDecision, WorkBase } from './offlineWork';
import { applyEdit, compatibleChanges, type TimelineEdit } from '../store/timelineEdits';
import type { Project } from '../types/timeline';

type Move = Omit<MoveDecision, 'requestId' | 'use'> & { label: string };

export class OfflineConflict extends Error {
  readonly move?: Move;

  constructor(message = 'The timeline changed. Your offline edits are still on this device.', move?: Move) {
    super(message);
    this.move = move;
  }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Could not confirm the timeline changes. Keep the download and retry sync.');
}

function apply(project: Project, edit: TimelineEdit) {
  return { ...project, clips: project.clips.map(c => c.id === edit.clipId ? applyEdit(c, edit) : c) };
}

function same(a: Project, b: Project) {
  return JSON.stringify(documentFor(a)) === JSON.stringify(documentFor(b));
}

// A left handle also changes start. Dropping subsequent moves around a
// left trim could change the cut, so never offer a position-only choice.
function finalPosition(edits: readonly TimelineEdit[], disputed: TimelineEdit) {
  let position: number | undefined;
  for (const edit of edits.slice(edits.indexOf(disputed))) {
    if (edit.clipId !== disputed.clipId) continue;
    if (edit.kind === 'trimStart' || edit.kind === 'timing') throw new OfflineConflict();
    if (edit.kind === 'move') position = edit.after;
  }
  check(disputed.kind === 'move' && position !== undefined);
  return position;
}

// The caller holds the file lock and has verified the complete edit queue.
// A prior sync may have committed any prefix before losing its connection.
export async function syncEdits(
  base: WorkBase, edits: readonly TimelineEdit[], signal: AbortSignal, decisions: readonly MoveDecision[] = [],
): Promise<number> {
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
  let floor = ref.revision;
  const chosen = new Map(decisions.map(d => [d.editId, d]));
  const settled = new Set<string>();
  for (const original of edits) {
    const { editId, clipId } = original;
    if (original.kind === 'move' && settled.has(clipId)) continue;
    const choice = chosen.get(editId);
    let edit = original;
    let submitted = parent;
    if (choice) {
      submitted = parseVersion(choice.etag);
      check(choice.clipId === clipId && choice.mine === finalPosition(edits, original) &&
        choice.revision === submitted.revision && submitted.revision > ref.revision);
      settled.add(clipId);
      floor = Math.max(floor, choice.revision);
      if (choice.use === 'saved') continue;
      edit = { editId: choice.requestId, projectId: ref.id, clipId, kind: 'move',
        before: choice.saved, after: choice.mine, baseRevision: choice.revision };
    }

    const response = await accountRequest(`projects/${ref.id}/edits`, 'POST', JSON.stringify(edit), scope, accountId,
      { projectId: ref.id, editBase: submitted.etag, recoverEdit: true });
    scope.throwIfAborted();
    const headers = response.headers;
    const conflict = response.status === 412;
    if (response.status === 409 || (conflict && (edit.kind !== 'move' || headers.get('X-Story-Conflict') !== 'move'))) {
      throw new OfflineConflict();
    }
    const latest = version(response, conflict ? 412 : 200);
    check(latest.role === ref.role && !headers.has('Content-Range') && latest.revision >= Math.max(seen.revision, floor) &&
      headers.get('X-Story-Base') === submitted.etag && headers.get('X-Story-Edit-Id') === edit.editId);
    const received = timeline(await response.json(), ref.id);
    scope.throwIfAborted();
    if (latest.revision === seen.revision) check(latest.etag === seen.etag && same(received, previous));

    const proof = headers.get('X-Story-Committed-ETag');
    if (conflict) {
      check(headers.get('X-Story-Edits') === '1' && proof === null && !headers.has('X-Story-Edit-Revision') &&
        latest.revision > edit.baseRevision && latest.revision >= submitted.revision);
      const saved = received.clips.find(c => c.id === clipId);
      const source = local.clips.find(c => c.id === clipId);
      check(saved && source && saved.start !== edit.before && saved.offset === source.offset &&
        same(received, { ...local, clips: compatibleChanges(local.clips, received.clips, []) }));
      const mine = finalPosition(edits, original);
      if (saved.start !== mine) {
        throw new OfflineConflict(undefined, { editId, clipId, mine, saved: saved.start,
          revision: latest.revision, etag: latest.etag, label: source.label || 'Untitled clip' });
      }
      settled.add(clipId);
      seen = latest;
      previous = received;
      continue;
    }

    const commit = proof === null ? latest : parseVersion(proof);
    check(!headers.has('X-Story-Conflict') && commit.revision > submitted.revision &&
      headers.get('X-Story-Edit-Revision') === String(commit.revision) &&
      (proof === null || commit.revision < latest.revision));
    if (commit.revision === seen.revision) check(commit.etag === seen.etag);

    // A replay can return later edits, even a subsequent change to this
    // very field. Only a proven older commit permits that substitution.
    local = apply(local, edit);
    const allowed = compatibleChanges(local.clips, received.clips, proof === null ? [edit] : []);
    check(same(received, { ...local, clips: allowed }));
    if (proof === null && latest.revision === seen.revision + 1) check(same(received, apply(previous, edit)));
    previous = received;
    seen = latest;
    // A chosen move was explicitly rebased on a later story. That tag
    // must never approve intervening changes for unrelated queued edits.
    if (!choice) parent = commit;
  }
  return Math.max(seen.revision, floor);
}
