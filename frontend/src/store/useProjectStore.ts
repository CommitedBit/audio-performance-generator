import { create } from 'zustand';
import { newId } from '../lib/id';
import type { Project, Clip, TrackType } from '../types/timeline';

/** What a new clip knows of where its audio came from. */
export type ClipSource = Pick<Clip, 'audioId' | 'label'>;

export interface ProjectState {
  project: Project;
  // Keep the last acknowledged object, so a late save cannot mark a newer edit clean.
  server?: {
    accountId: string;
    id: string;
    role: 'owner' | 'editor' | 'viewer';
    revision: number;
    etag: string;
    clean: Project;
  };
  selectedClipId?: string;
  playing: boolean;
  addClip: (trackId: string, blobId: string, duration: number, source?: ClipSource) => void;
  moveClip: (clipId: string, start: number) => void;
  /** update an existing clip with a partial set of fields */
  updateClip: (id: string, partial: Partial<Clip>) => void;
  setPlaying: (playing: boolean) => void;
}

const useProjectStore = create<ProjectState>(set => ({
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
      if (state.server?.role === 'viewer') return state;
      const clipsForTrack = state.project.clips.filter(c => c.trackId === trackId);
      const start = clipsForTrack.reduce((acc, c) => Math.max(acc, c.start + c.duration), 0);
      const clip: Clip = {
        id: newId(),
        trackId,
        blobId,
        audioId: source.audioId,
        label: source.label,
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
  moveClip: (clipId, start) =>
    set(state => state.server?.role === 'viewer' ? state : ({
      project: {
        ...state.project,
        clips: state.project.clips.map(c =>
          c.id === clipId ? { ...c, start } : c
        ),
      },
    })),
  updateClip: (id, partial) =>
    set(state => state.server?.role === 'viewer' ? state : ({
      project: {
        ...state.project,
        clips: state.project.clips.map(c =>
          c.id === id ? { ...c, ...partial } : c
        ),
      },
    })),
  setPlaying: playing => set({ playing }),
}));

export default useProjectStore;

// Pure helper: returns clips ordered by start time.
// NOTE: do NOT pass this to useProjectStore() as a selector. It allocates a new
// array per call, and zustand v5 compares snapshots with Object.is, so an
// unstable selector re-renders forever. Call it inside a useMemo instead.
export const orderedClips = (clips: Clip[]) =>
  [...clips].sort((a, b) => a.start - b.start);

/** The track that generated audio of a given type belongs on. */
export const trackIdForType = (project: Project, type: TrackType): string | undefined =>
  project.tracks.find(t => t.type === type)?.id;
