import { MIN_CLIP_SECONDS } from '../lib/trim';
import { applyEdit, changesTiming, combineEdges, timingOf, type ClipTiming, type TimelineEdit } from '../store/timelineEdits';
import type { Clip } from '../types/timeline';

export function laterTiming(edits: readonly TimelineEdit[], first: TimelineEdit) {
  return edits.slice(edits.indexOf(first) + 1).filter(edit => edit.clipId === first.clipId && changesTiming(edit));
}

// Right drags on an unchanged source offset affect only duration. A
// position change still needs its own receipt, even between two drags.
export function rightTrimGroup(
  first: TimelineEdit, later: readonly TimelineEdit[], source: Clip, saved: ClipTiming, opposing?: ClipTiming | null,
) {
  if (first.kind !== 'trimEnd' || (opposing ?? source).offset !== saved.offset ||
      later.some(e => e.kind !== 'move' && e.kind !== 'trimEnd')) return;
  const cuts = later.filter(e => e.kind === 'trimEnd');
  const last = cuts.at(-1);
  const end = last?.kind === 'trimEnd' ? last.after : first.after;
  // A verified left cut can race a chosen right cut. Keep the original
  // source end while shortening the playable duration by the displacement.
  const delta = saved.offset - source.offset;
  const minimum = Math.min(MIN_CLIP_SECONDS, source.duration);
  if (delta > end - minimum) return;
  return { cuts, mine: { ...timingOf(saved), duration: Math.max(minimum, end - delta) } };
}

// Keep older single-cut decisions readable. New decisions must account
// for every subsequent placement in order, including interleaved drags.
export function coversLater(covered: readonly string[] | undefined, later: readonly TimelineEdit[]) {
  return later.length === 0 ? covered === undefined :
    Array.isArray(covered) && covered.length === later.length && later.every((edit, i) => edit.editId === covered[i]);
}

export function finalTiming(source: Clip, first: TimelineEdit, later: readonly TimelineEdit[]) {
  return timingOf(later.reduce(applyEdit, applyEdit(source, first)));
}

// Validate the gateway's proof against the first gesture, then combine
// the actual final placement. Moves commute with a remote right handle,
// but a remote left handle also changes start. Never clamp a crossed cut.
export function combineTiming(source: Clip, first: TimelineEdit, later: readonly TimelineEdit[], remote: Clip) {
  const initial = combineEdges(source, first, remote);
  if (!later.length) return initial;
  const mine = finalTiming(source, first, later);
  // A later drag can also touch the peer's handle. Only an identical
  // final endpoint is compatible in that case.
  if (later.some(e => e.kind === 'timing')) return;
  if (first.kind === 'trimStart' && later.some(e => e.kind === 'trimEnd')) {
    return mine.duration === remote.duration - (mine.offset - source.offset) ? mine : undefined;
  }
  if (first.kind === 'trimEnd' && later.some(e => e.kind === 'trimStart')) {
    return mine.start === remote.start && mine.offset === remote.offset ? mine : undefined;
  }
  if (first.kind === 'trimEnd' && later.some(e => e.kind === 'move') && mine.start !== remote.start) return;
  const left = first.kind === 'trimStart' ? mine : remote;
  const right = first.kind === 'trimEnd' ? mine : remote;
  const delta = left.offset - source.offset;
  const minimum = Math.min(MIN_CLIP_SECONDS, source.duration);
  if (delta > right.duration - minimum) return;
  return { start: left.start, offset: left.offset, duration: Math.max(minimum, right.duration - delta) };
}
