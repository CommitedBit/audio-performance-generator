import { newId } from '../lib/id';
import { MIN_CLIP_SECONDS } from '../lib/trim';
import type { Clip } from '../types/timeline';

type Kind = 'move' | 'trimStart' | 'trimEnd' | 'gain' | 'fadeIn' | 'fadeOut';

export type TimelineEdit = Readonly<{
  editId: string;
  projectId: string;
  clipId: string;
  baseRevision: number;
  kind: Kind;
  before: number;
  after: number;
}>;

/** The stored offset survives a round trip. The original pointer delta
 * can differ by a rounding bit, which would poison the next before value. */
export function applyEdit(clip: Clip, edit: TimelineEdit): Clip {
  const { kind, after } = edit;
  if (kind === 'trimStart') {
    const delta = after - clip.offset;
    const minimum = Math.min(MIN_CLIP_SECONDS, clip.duration);
    return { ...clip, offset: after, start: Math.max(0, clip.start + delta),
      duration: Math.max(minimum, clip.duration - delta) };
  }
  const field = kind === 'move' ? 'start' : kind === 'trimEnd' ? 'duration' : kind;
  return { ...clip, [field]: after };
}

/** Capture values after clamping, before the save can start. Keep local
 * audio keys, prompt text and the rest of the clip out of the record. */
export function describeEdits(projectId: string, baseRevision: number, clip: Clip, next: Clip): TimelineEdit[] {
  const edits: TimelineEdit[] = [];
  function record(kind: Kind, before: number, after: number) {
    if (before === after) return;
    edits.push({ editId: newId(), projectId, clipId: clip.id, baseRevision, kind, before, after });
  }

  // A left trim shifts three fields together. A right trim returns a
  // start and offset too, but must never move a collaborator's clip.
  if (clip.offset !== next.offset) {
    record('trimStart', clip.offset, next.offset);
  } else {
    record('move', clip.start, next.start);
    record('trimEnd', clip.duration, next.duration);
  }
  record('gain', clip.gain ?? 1, next.gain ?? 1);
  record('fadeIn', clip.fadeIn ?? 0, next.fadeIn ?? 0);
  record('fadeOut', clip.fadeOut ?? 0, next.fadeOut ?? 0);
  return edits;
}

/** Only copy fields that can commute with every pending local gesture.
 * The caller compares this projection against the full server document.
 * A left handle changes start, offset and duration together. */
export function compatibleChanges(expected: Clip[], received: Clip[], pending: readonly TimelineEdit[]): Clip[] {
  const local = new Map<string, Set<Kind>>();
  for (const { clipId, kind } of pending) {
    const kinds = local.get(clipId) ?? new Set<Kind>();
    kinds.add(kind);
    local.set(clipId, kinds);
  }
  return expected.map((clip, i) => {
    const remote = received[i];
    const kinds = local.get(clip.id);
    if (!remote || kinds?.has('trimStart')) return clip;
    return {
      ...clip,
      start: kinds?.has('move') ? clip.start : remote.start,
      duration: kinds?.has('trimEnd') ? clip.duration : remote.duration,
      offset: kinds ? clip.offset : remote.offset,
      gain: kinds?.has('gain') ? clip.gain : remote.gain,
      fadeIn: kinds?.has('fadeIn') ? clip.fadeIn : remote.fadeIn,
      fadeOut: kinds?.has('fadeOut') ? clip.fadeOut : remote.fadeOut,
    };
  });
}
