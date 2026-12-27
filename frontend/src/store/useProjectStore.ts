import { create } from 'zustand';
import { newId } from '../lib/id';
import type { Take } from '../api/privateTakes';
import type { OnlineJournal } from '../api/onlineJournal';
import type { Project, Clip, TrackType } from '../types/timeline';
import { applyEdit, describeEdits, type ClipTiming, type TimelineEdit } from './timelineEdits';

/** What a new clip knows of where its audio came from. */
export type ClipSource = Pick<Clip, 'audioId' | 'label'>;

export type Placement = {
  take: Take;
  phase: 'pending' | 'retry' | 'done' | 'changed' | 'denied' | 'failed';
};

export type PositionChoice = {
  clipId: string;
  label: string;
  snapshot: Project;
  etag: string;
  revision: number;
  checking?: boolean;
  error?: string;
} & ({ timing?: false; setting?: 'gain' | 'fadeIn' | 'fadeOut'; saved: number; mine: number } |
     { timing: true; durationOnly: boolean; saved: ClipTiming; mine: ClipTiming });

export function timelineLocked(server: ProjectState['server']) {
  const phase = server?.placement?.phase;
  return server?.role === 'viewer' || server?.journalIssue === 'unavailable' ||
    !!server?.liveStopped || !!server?.restoring ||
    phase === 'pending' || phase === 'retry' ||
    phase === 'changed' || phase === 'denied' || !!server?.position;
}

export interface ProjectState {
  project: Project;
  gesture?: symbol;
  pendingEdits: readonly TimelineEdit[];
  // Keep the last acknowledged object, so a late save cannot mark a newer edit clean.
  server?: {
    accountId: string;
    id: string;
    role: 'owner' | 'editor' | 'viewer';
    revision: number;
    etag: string;
    clean: Project;
    editReceipts?: boolean;
    journal?: OnlineJournal;
    journalIssue?: 'unavailable' | 'unmatched' | 'additional';
    mergeEdits?: boolean;
    appendTakes?: boolean;
    liveVisit?: symbol;
    restoring?: symbol;
    watchRole?: boolean;
    activity?: boolean;
    liveStopped?: 'denied' | 'diverged';
    placement?: Placement;
    position?: PositionChoice;
  };
  saving?: boolean;
  saveError?: { message: string; retry: () => void };
  deviceError?: { retry: () => void };
  cleaningDevice?: boolean;
  // Navigation can remount the editor while its deletion is still pending.
  discard?: { journal: OnlineJournal; edits: readonly TimelineEdit[]; failed?: boolean };
  selectedClipId?: string;
  playing: boolean;
  addClip: (trackId: string, blobId: string, duration: number, source?: ClipSource) => void;
  moveClip: (clipId: string, start: number) => void;
  /** update an existing clip with a partial set of fields */
  updateClip: (id: string, partial: Partial<Clip>, baseRevision?: number) => void;
  setPlaying: (playing: boolean) => void;
}

const useProjectStore = create<ProjectState>((set, get) => ({
  pendingEdits: [],
  project: {
    id: 'project1',
    name: 'New Project',
    // One track per generated type. The 'sfx' and 'music' TrackType variants
    // existed but were unreachable: nothing could ever create a track for them.
    tracks: [
      { id: 'track-voice', type: 'voice', name: 'Voice' },
      { id: 'track-sfx', type: 'sfx', name: 'SFX' },
      { id: 'track-music', type: 'music', name: 'Music' },
    ],
    clips: [],
  },
  selectedClipId: undefined,
  playing: false,
  addClip: (trackId, blobId, duration, source = {}) =>
    set(state => {
      if (timelineLocked(state.server)) return state;
      const clipsForTrack = state.project.clips.filter(c => c.trackId === trackId);
      const start = clipsForTrack.reduce((acc, c) => Math.max(acc, c.start + c.duration), 0);
      const clip: Clip = {
        id: newId(),
        trackId,
        blobId,
        audioId: source.audioId,
        label: source.label ?? (state.server ? '' : undefined),
        projectId: state.server?.id,
        start,
        offset: 0,
        duration,
        // A new clip is the whole of its source. Recorded so a trim can be
        // undone by dragging the handle back out, as far as this and no further.
        sourceDuration: duration,
        gain: 1,
        fadeIn: 0,
        fadeOut: 0,
      };
      return {
        project: { ...state.project, clips: [...state.project.clips, clip] },
      };
    }),
  moveClip: (id, start) => get().updateClip(id, { start }),
  updateClip: (id, partial, baseRevision) =>
    set(state => {
      const { project, server } = state;
      const clip = project.clips.find(c => c.id === id);
      // A clamped trim or a drag back to its origin must not create a revision.
      if (timelineLocked(server) || !clip ||
        Object.entries(partial).every(([key, value]) => clip[key as keyof Clip] === value)) return state;
      const next = { ...clip, ...partial };
      const edits = server ? describeEdits(project.id, baseRevision ?? server.revision, clip, next) : [];
      const updated = server?.editReceipts && edits[0]?.kind === 'trimStart'
        ? edits.reduce(applyEdit, clip) : next;
      return {
        project: { ...project, clips: project.clips.map(c => c === clip ? updated : c) },
        pendingEdits: edits.length ? [...state.pendingEdits, ...edits] : state.pendingEdits,
      };
    }),
  setPlaying: playing => set({ playing }),
}));

export default useProjectStore;

// A preview or half-typed number hasn't made the project dirty yet.
// Don't replace it with an incoming snapshot. Old cleanups can't release
// a gesture from a later visit to the same story.
export function holdUpdates() {
  if (!useProjectStore.getState().server?.liveVisit) return;
  const gesture = Symbol();
  useProjectStore.setState({ gesture });
  return () => {
    if (useProjectStore.getState().gesture === gesture) useProjectStore.setState({ gesture: undefined });
  };
}

// Pure helper: returns clips ordered by start time.
// NOTE: do NOT pass this to useProjectStore() as a selector. It allocates a new
// array per call, and zustand v5 compares snapshots with Object.is, so an
// unstable selector re-renders forever. Call it inside a useMemo instead.
export const orderedClips = (clips: Clip[]) =>
  [...clips].sort((a, b) => a.start - b.start);

/** The track that generated audio of a given type belongs on. */
export const trackIdForType = (project: Project, type: TrackType): string | undefined =>
  project.tracks.find(t => t.type === type)?.id;
