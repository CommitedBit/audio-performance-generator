import { newId } from '../lib/id';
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
