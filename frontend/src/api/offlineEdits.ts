import { accountRequest, currentSession } from './accounts';
import { accountSignal } from './accountScope';
import { documentFor, parseVersion, timeline, version } from './library';
import type { Decision, EdgeDecision, MoveDecision, SettingDecision, TimingDecision, WorkBase } from './offlineWork';
import { isSetting, settingGroup } from './offlineSettings';
import { combineTiming, coversLater, finalTiming, laterTiming, rightTrimGroup } from './offlineTiming';
import { applyEdit, compatibleChanges, sameTiming, timingOf, type ClipTiming, type TimelineEdit } from '../store/timelineEdits';
import { newId } from '../lib/id';
import type { Project } from '../types/timeline';

type Move = Omit<MoveDecision, 'requestId' | 'use'> & { label: string };
type Timing = Omit<TimingDecision, 'requestId' | 'use'> & { label: string };
type Control = Omit<SettingDecision, 'requestId' | 'use'> & { label: string };

export class OfflineConflict extends Error {
  readonly move?: Move;
  readonly edges?: { decision: EdgeDecision | ((TimingDecision | MoveDecision) & { matched: true }); snapshot: Project };
  readonly timing?: { comparison: Timing; snapshot: Project };
  readonly setting?: { comparison: Control; snapshot: Project };

  constructor(comparison?: Move | OfflineConflict['edges'] | OfflineConflict['timing'] | OfflineConflict['setting']) {
    super('The timeline changed. Your offline edits are still on this device.');
    if (comparison && 'decision' in comparison) this.edges = comparison;
    else if (comparison && 'comparison' in comparison) {
      const { comparison: values, snapshot } = comparison;
      if ('setting' in values) this.setting = { comparison: values, snapshot };
      else this.timing = { comparison: values, snapshot };
    } else this.move = comparison;
  }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Could not confirm the timeline changes. Keep the download and retry sync.');
}

function apply(project: Project, edit: TimelineEdit) {
  return { ...project, clips: project.clips.map(c => c.id === edit.clipId ? applyEdit(c, edit) : c) };
}

// The end comparison can include a peer left handle. Keep those bounds
// for the next move without claiming its independently queued start.
function applyBounds(project: Project, edit: TimelineEdit, bounds: ClipTiming) {
  const clip = project.clips.find(c => c.id === edit.clipId)!;
  return apply(project, { ...edit, kind: 'timing', before: timingOf(clip), after: { ...bounds, start: clip.start } });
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
  base: WorkBase, edits: readonly TimelineEdit[], signal: AbortSignal, decisions: readonly Decision[] = [],
  checked?: { revision: number; etag: string; project: Project },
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
  let floor = Math.max(ref.revision, checked?.revision ?? 0);
  const chosen = new Map(decisions.map(d => [d.editId, d]));
  const covered = new Set<string>();
  const selectedEnds = new Map<string, ClipTiming>();
  const selectedStarts = new Map<string, number>();
  // One position comparison resolves every remaining drag on the clip.
  // A later end comparison must not claim any of those moves again.
  function settlePosition(original: TimelineEdit, start: number) {
    selectedStarts.set(original.clipId, start);
    for (const e of laterTiming(edits, original)) if (e.kind === 'move') covered.add(e.editId);
  }
  for (const original of edits) {
    const { editId, clipId } = original;
    if (covered.has(editId)) continue;
    const choice = chosen.get(editId);
    const priorRight = choice && 'kind' in choice && choice.kind === 'timing' && choice.rightOnly ? choice : undefined;
    let pendingTiming: readonly TimelineEdit[] | undefined;
    let edit = original;
    let submitted = parent;
    if (choice && 'setting' in choice) {
      check(isSetting(original) && original.kind === choice.setting);
      const group = settingGroup(edits, original);
      submitted = parseVersion(choice.etag);
      check(choice.clipId === clipId && choice.mine === group.mine && choice.revision === submitted.revision &&
        submitted.revision >= parent.revision && submitted.revision > ref.revision &&
        coversLater(choice.covered, group.later) && group.later.every(e => !chosen.has(e.editId)));
      for (const e of group.later) covered.add(e.editId);
      floor = Math.max(floor, choice.revision);
      if (choice.use === 'saved') continue;
      edit = { ...original, editId: choice.requestId, before: choice.saved, after: choice.mine, baseRevision: choice.revision };
    } else if (choice && 'kind' in choice) {
      submitted = parseVersion(choice.etag);
      check(choice.clipId === clipId && choice.revision === submitted.revision &&
        submitted.revision >= parent.revision && submitted.revision > ref.revision);
      const later = laterTiming(edits, original).filter(e => !covered.has(e.editId));
      pendingTiming = later;
      const source = local.clips.find(c => c.id === clipId)!;
      const group = priorRight ? rightTrimGroup(original, later, source, priorRight.saved, priorRight.initial) : undefined;
      if (priorRight) {
        check(group && sameTiming(group.mine, priorRight.mine));
        selectedEnds.set(clipId, timingOf(source));
      }
      const editsCovered = group?.cuts ?? later;
      check(coversLater(choice.covered, editsCovered) && editsCovered.every(e => !chosen.has(e.editId)));
      for (const e of editsCovered) covered.add(e.editId);
      floor = Math.max(floor, submitted.revision);
      // A new choice supersedes only a proven 412. Reuse its exact
      // request after a lost reply, even if another cut has landed.
      if (choice.kind === 'timing' && choice.use === 'saved') {
        if (priorRight) local = applyBounds(local, original, choice.saved);
        continue;
      }
      const key = { editId: choice.kind === 'edges' ? editId : choice.requestId, projectId: ref.id, clipId,
        baseRevision: choice.revision };
      edit = priorRight ? { ...key, kind: 'trimEnd', before: priorRight.saved.duration, after: priorRight.mine.duration }
        : { ...key, kind: 'timing', before: choice.saved, after: choice.kind === 'edges' ? choice.combined : choice.mine };
    } else if (choice) {
      submitted = parseVersion(choice.etag);
      check(choice.clipId === clipId && choice.mine === finalPosition(edits, original) &&
        choice.revision === submitted.revision && submitted.revision > ref.revision);
      if (choice.matched) check(choice.use === 'saved' && choice.saved === choice.mine);
      floor = Math.max(floor, choice.revision);
      if (choice.use === 'saved') {
        settlePosition(original, choice.saved);
        continue;
      }
      edit = { editId: choice.requestId, projectId: ref.id, clipId, kind: 'move',
        before: choice.saved, after: choice.mine, baseRevision: choice.revision };
    }

    const response = await accountRequest(`projects/${ref.id}/edits`, 'POST', JSON.stringify(edit), scope, accountId,
      { projectId: ref.id, editBase: submitted.etag, recoverEdit: true });
    scope.throwIfAborted();
    const headers = response.headers;
    const conflict = response.status === 412;
    const marker = headers.get('X-Story-Conflict');
    const edges = marker === 'edges' && (edit.kind === 'trimStart' || edit.kind === 'trimEnd');
    // A later left trim also moves the clip. The choice must cover its
    // placement even when the server disputed only the first move.
    const coupled = conflict && original.kind === 'move' &&
      laterTiming(edits, original).some(e => e.kind === 'trimStart');
    const timing = (marker === 'timing' || marker === 'timing-return') &&
      (edit.kind === 'trimStart' || edit.kind === 'trimEnd' || edit.kind === 'timing' || edit.kind === 'move');
    const move = edit.kind === 'move' && (marker === 'move' || marker === 'move-return');
    const setting = (marker === 'setting' || marker === 'setting-return') && isSetting(edit);
    if (response.status === 409 || (conflict && !edges && !timing && !setting && !move)) {
      throw new OfflineConflict();
    }
    const latest = version(response, conflict ? 412 : 200);
    check(latest.role === ref.role && !headers.has('Content-Range') && latest.revision >= Math.max(seen.revision, floor) &&
      headers.get('X-Story-Base') === submitted.etag && headers.get('X-Story-Edit-Id') === edit.editId);
    const received = timeline(await response.json(), ref.id);
    scope.throwIfAborted();
    if (latest.revision === seen.revision) check(latest.etag === seen.etag && same(received, previous));
    // A matching value can retire an edit without a choice. It must
    // agree with the fresh access check just like a disputed value.
    if (latest.revision === checked?.revision) check(latest.etag === checked.etag && same(received, checked.project));

    // A replacement starts at the chosen revision. Its title may predate
    // this response, so a lost reply must still match that verified name.
    const titleProof = headers.get('X-Story-Title-ETag');
    if (titleProof !== null) check(titleProof === latest.etag && latest.revision > submitted.revision + (conflict ? 0 : 1));
    else check(received.name === (choice ? choice.savedTitle ?? project.name : local.name));
    local = { ...local, name: received.name };
    const proof = headers.get('X-Story-Committed-ETag');
    if (conflict) {
      check(headers.get('X-Story-Edits') === '1' && proof === null && !headers.has('X-Story-Edit-Revision') &&
        latest.revision > edit.baseRevision && latest.revision >= submitted.revision);
      const title = received.name === project.name ? {} : { savedTitle: received.name };
      const saved = received.clips.find(c => c.id === clipId);
      const source = local.clips.find(c => c.id === clipId);
      check(saved && source && same(received, { ...local, clips: compatibleChanges(local.clips, received.clips, []) }));
      if (setting) {
        check(isSetting(original) && isSetting(edit) && source[original.kind] === original.before &&
          headers.get('Cache-Control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store'));
        const value = saved[original.kind];
        const { later, mine } = settingGroup(edits, original);
        const returned = marker === 'setting-return';
        check(value !== undefined && (value === edit.before) === returned &&
          (!returned || latest.revision >= edit.baseRevision + 2) &&
          (original.kind === 'gain' || Number.isFinite(mine + saved[original.kind === 'fadeIn' ? 'fadeOut' : 'fadeIn']!)));
        if (mine !== value) {
          throw new OfflineConflict({ comparison: {
            ...title, setting: original.kind, editId, clipId, revision: latest.revision, etag: latest.etag,
            label: source.label || 'Untitled clip', saved: value, mine,
            ...(later.length && { covered: later.map(e => e.editId) }),
          }, snapshot: received });
        }
        // The gateway proves the saved value even when it declined to
        // write. Never re-send a later gesture already covered by it.
        for (const e of later) covered.add(e.editId);
        local = apply(local, { ...original, after: mine });
        seen = latest;
        previous = received;
        continue;
      }
      const returned = marker === 'move-return' || marker === 'timing-return';
      if (returned) check(latest.revision >= edit.baseRevision + 2 &&
        headers.get('Cache-Control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store'));
      if (move) check((saved.start === edit.before) === returned && saved.offset === source.offset);
      // A move replacement uses the placement at the selected revision.
      // An independent right cut can have changed its duration.
      const originalBounds = !choice && edit.kind === 'move' ? selectedEnds.get(clipId) : undefined;
      const before = originalBounds ?? (choice && 'kind' in choice ? choice.saved : edit.kind === 'timing' ? edit.before : edit.kind === 'move'
        ? { start: edit.before, offset: source.offset, duration:
          choice && 'savedDuration' in choice ? choice.savedDuration! : source.duration }
        : source);
      if (timing) check(sameTiming(saved, before) === returned);
      // A reversed peer trim no longer changes the source boundaries.
      // When the pending gesture only moves, compare just the start.
      const selected = originalBounds && saved.offset === source.offset && saved.duration === source.duration;
      if (edges || coupled || (timing && !selected && !(returned && edit.kind === 'move'))) {
        check(headers.get('Cache-Control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store'));
        if (original.kind !== 'trimStart' && original.kind !== 'trimEnd' && original.kind !== 'move') throw new OfflineConflict();
        // A peer left trim may have raced the original move or a later
        // position choice. A start change alone cannot authorize a cut.
        const peerCut = original.kind === 'move' && !coupled;
        if (peerCut && edit.kind === 'move') check(saved.offset !== source.offset || saved.duration !== source.duration);
        const later = pendingTiming ?? laterTiming(edits, original).filter(e => !covered.has(e.editId));
        // A new left handle can race a chosen right cut. Validate it
        // against the actual request, then compare the compatible cut
        // under a fresh ID. The independent move stays in the queue.
        const combined = edges ? combineTiming({ ...source, ...before }, edit, priorRight ? [] : later, saved) : undefined;
        const opposing = priorRight && combined ? (saved.offset === source.offset ? null : timingOf(saved)) : priorRight?.initial;
        const right = rightTrimGroup(priorRight ? original : edit, later, source, saved, opposing);
        const scope = right?.cuts ?? later;
        const details = { ...title, editId, clipId, revision: latest.revision, etag: latest.etag, saved: timingOf(saved),
          ...(scope.length && { covered: scope.map(e => e.editId) }) };
        if (!choice && combined && !sameTiming(combined, saved)) {
          throw new OfflineConflict({ decision: { ...details, kind: 'edges', combined }, snapshot: received });
        }
        // Crossed edges require a full comparison. Keep the start the
        // user already chose unless an explicit local move supplies it.
        const selectedCut = priorRight && !right && later.every(e => e.kind === 'trimEnd') ? priorRight.mine : undefined;
        // Keeping a position creates no receipt on the original parent.
        // Use it for the local alternative, never to verify a return.
        const start = selectedStarts.get(clipId) ?? source.start;
        const mine = right?.mine ?? selectedCut ?? (!choice ? combined : undefined) ??
          (edit.kind === 'timing' ? edit.after : finalTiming({ ...source, start }, original, later));
        if (!sameTiming(saved, mine)) {
          // A timing conflict can include both edges. Applying the old
          // combined timing automatically could erase the peer's new cut.
          const initial = priorRight ? (right ? opposing ?? null : selectedCut ?? null) : choice && 'kind' in choice
            ? choice.kind === 'edges' ? choice.saved : choice.initial
            : peerCut ? details.saved : null;
          throw new OfflineConflict({ comparison: { ...details, kind: 'timing', initial, mine, ...(right && { rightOnly: true }),
            label: source.label || 'Untitled clip' }, snapshot: received });
        }
        // Save the matching end before an independent move can commit.
        // Otherwise a later left trim can turn this retry into a full
        // timing choice that claims the move a second time.
        if (right && later.some(e => e.kind === 'move')) {
          throw new OfflineConflict({ decision: { ...details, kind: 'timing', rightOnly: true, matched: true,
            initial: opposing ?? null, mine, use: 'saved', requestId: newId() }, snapshot: received });
        }
        seen = latest;
        previous = received;
        for (const e of scope) covered.add(e.editId);
        local = right ? applyBounds(local, edit, mine)
          : apply(local, { ...edit, kind: 'timing', before: timingOf(source), after: mine });
        continue;
      }
      const mine = finalPosition(edits, original);
      const position = { ...title, editId, clipId, mine, saved: saved.start, revision: latest.revision, etag: latest.etag };
      if (saved.start !== mine) {
        throw new OfflineConflict({ ...position, label: source.label || 'Untitled clip',
          ...(saved.duration !== source.duration && { savedDuration: saved.duration }) });
      }
      // A later peer left trim must not reopen this move and claim
      // the separate end whose committed response may have been lost.
      if (laterTiming(edits, original).some(e => e.kind === 'trimEnd' && !covered.has(e.editId))) {
        throw new OfflineConflict({ decision: { ...position, savedDuration: saved.duration, matched: true,
          use: 'saved', requestId: newId() }, snapshot: received });
      }
      settlePosition(original, mine);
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
    local = priorRight ? applyBounds(local, edit, priorRight.mine) : apply(local, edit);
    const allowed = compatibleChanges(local.clips, received.clips, proof === null ? [edit] : []);
    check(same(received, { ...local, clips: allowed }));
    if (proof === null && latest.revision === seen.revision + 1) check(same(received, apply(previous, edit)));
    // Until this receipt is verified, a 412 on the replacement itself
    // still needs all later drags for the full timing comparison.
    if (choice && edit.kind === 'move') settlePosition(original, edit.after);
    previous = received;
    seen = latest;
    // Only the disputed edit was rebased on a later story. That tag
    // must never approve intervening changes for unrelated queued edits.
    if (!choice) parent = commit;
  }
  return Math.max(seen.revision, floor);
}
