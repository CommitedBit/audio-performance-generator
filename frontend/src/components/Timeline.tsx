import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import useProjectStore, { holdUpdates, orderedClips, timelineLocked } from '../store/useProjectStore';
import type { Clip, Track, TrackType } from '../types/timeline';
import { accountSignal, onAccessPaused, onAccountChange } from '../api/accountScope';
import { currentSession } from '../api/accounts';
import { loadClipAudio as loadOnlineAudio } from '../hooks/useIndexedAudio';
import { useProjectActivity } from '../hooks/useProjectActivity';
import { AudioEngine, runPlayback, type LoadAudio } from '../engine/AudioEngine';
import { ClipAudioError, OfflineFileError } from '../engine/ClipAudioError';
import { type TrimSide, trimClip } from '../lib/trim';
import './Timeline.css';

const PIXELS_PER_SEC = 100;

type Offline = { load: LoadAudio; signal: AbortSignal; editable?: boolean };
const localSource = Symbol();
type PlaybackClip = Clip & { [localSource]?: Offline };

// Keep the loader on playback copies, never on the saved timeline or in a
// mutable page-wide setting that another visit could accidentally inherit.
const loadClipAudio: LoadAudio = (clip: PlaybackClip, ...options) => {
  const local = clip[localSource];
  return local ? local.load(clip, ...options) : loadOnlineAudio(clip, ...options);
};

const colors: Record<TrackType, string> = {
  voice: '#3b82f6', // blue-500
  sfx: '#f59e0b',   // amber-500
  music: '#10b981', // emerald-500
};

const reasons = {
  unavailable: 'Recording unavailable.',
  damaged: 'Recording damaged.',
  access: 'Check your access to this recording.',
};

function clipLocation(clip: Clip, tracks: Track[]): string {
  const track = tracks.find(t => t.id === clip.trackId);
  const seconds = clip.projectId ? clip.start : Number(clip.start.toFixed(3));
  const where = `${track?.name ?? clip.trackId} at ${seconds}s`;
  // The label can be an entire speech. Leave room for the recovery steps.
  const label = Array.from(clip.label?.trim() ?? '');
  if (!label.length) return where;
  const title = label.length > 60 ? label.slice(0, 60).join('') + '…' : label.join('');
  return `${where} “${title}”`;
}

type OpenStory = { id: string; tracks: Track[]; accountId?: string };

// Each open constructs fresh tracks, even when reopening the same IDs. Clip
// edits and autosave acknowledgements retain them and cannot repair a file.
function sameStory(a: OpenStory, b: OpenStory) {
  return a.tracks === b.tracks && a.id === b.id && a.accountId === b.accountId;
}

// One engine, and so one AudioContext, for the page. Made per Timeline mount,
// each visit to the editor opened another context and none was ever closed.
const engine = new AudioEngine(async (clip, ...options) => {
  if (clip.projectId) return loadClipAudio(clip, ...options);
  try {
    return await loadClipAudio(clip, ...options);
  } catch (err) {
    // Once the parallel loads reject, the player no longer knows which clip failed.
    if (!(err instanceof Error) || err.name === 'AbortError') throw err;
    const where = clipLocation(clip, useProjectStore.getState().project.tracks);
    if (err instanceof ApiError) {
      const reason = err.status === 404
        ? 'Audio missing on the server. Restore the audio file and press Play again.'
        : err.message;
      throw new ApiError(err.status, `${where} — ${reason}`);
    }
    throw new Error(`${where} — ${err.message}`, { cause: err });
  }
});

// Decoded audio can remain in the page's engine even after leaving the editor.
function stopPrivateAudio() {
  engine.stop();
  engine.clearDecodedAudio();
}
onAccountChange(stopPrivateAudio);
onAccessPaused(stopPrivateAudio);

export default function Timeline({ offline }: { offline?: Offline }) {
  const server = useProjectStore(s => s.server);
  const project = useProjectStore(s => s.project);
  const local = offline?.signal;
  const [retired, setRetired] = useState<AbortSignal>();
  const closed = !!local && (local.aborted || retired === local);
  // Offline changes need a matching base and durable, individually replayable edits.
  const readOnly = timelineLocked(server) || (!!offline && (offline.editable !== true ||
    closed || !server?.editReceipts || server.id !== project.id));
  const rawClips = useProjectStore(s => s.project.clips);
  const clips = useMemo(() => orderedClips(rawClips), [rawClips]);
  const updateClip = useProjectStore(s => s.updateClip);
  const playing = useProjectStore(s => s.playing);
  const setPlaying = useProjectStore(s => s.setPlaying);
  const story = { id: project.id, tracks: project.tracks, accountId: server?.accountId };
  const [failure, setFailure] = useState<{ story: OpenStory; error: string | ClipAudioError }>();
  const error = failure && sameStory(failure.story, story) ? failure.error : undefined;
  const issue = error instanceof ClipAudioError ? error : undefined;
  const placements = issue ? clips.filter(c => c.audioId === issue.clip.audioId) : [];
  const affected = placements.find(c => c.id === issue?.clip.id) ?? placements[0];
  let message = typeof error === 'string' ? error : '';
  if (issue && affected) {
    const action = offline ? 'Reconnect and choose Retry download in Projects, then press Play.'
      : issue.reason === 'access' ? 'Then press Play again.'
      : 'Restore the original recording on the server and press Play again.';
    message = `${clipLocation(affected, project.tracks)} — ${reasons[issue.reason]} ${action}`;
  }

  const activeEdit = useRef<() => void>(null);
  const [preview, setPreview] = useState<{ clip: Clip; patch: Partial<Clip> } | null>(null);
  const peers = useProjectActivity(!offline && !readOnly && project === server?.clean ? server : undefined, preview);

  // Retire a held gesture when the visit ends or permission changes.
  useLayoutEffect(() => () => activeEdit.current?.(), [local, readOnly]);

  // The engine outlives this component; leaving the editor stops what it plays.
  // Bind to the mount so a late cleanup or completion cannot stop the next account.
  const [account] = useState(() => currentSession === 'disabled' ? undefined : accountSignal());
  const scope = local ?? account;
  const visit = useRef<AbortSignal>(null);
  const stop = useCallback(() => {
    if (scope?.aborted) return;
    if (local) stopPrivateAudio();
    else engine.stop();
  }, [scope, local]);
  useEffect(() => local ? undefined : stop, [local, stop]);
  useLayoutEffect(() => {
    if (!local || local.aborted) return;
    visit.current = local;
    const close = () => {
      visit.current = null;
      stopPrivateAudio();
      const current = useProjectStore.getState();
      if (current.project === project && current.playing) setPlaying(false);
    };
    const abort = () => {
      // The pointer may release before React has rendered the lock.
      activeEdit.current?.();
      close();
      setRetired(local);
    };
    local.addEventListener('abort', abort, { once: true });
    return () => {
      local.removeEventListener('abort', abort);
      if (!local.aborted) close();
    };
  }, [local, project, setPlaying]);
  useEffect(() => onAccountChange(() => setFailure(undefined)), []);

  const play = () => {
    if (playing || closed || scope?.aborted) return;
    const active = () => {
      const current = useProjectStore.getState();
      return !scope?.aborted && (!local || visit.current === local) && sameStory(story, {
        id: current.project.id, tracks: current.project.tracks, accountId: current.server?.accountId,
      });
    };
    // A retry stopped during loading has not verified a repair.
    if (!server && !offline) setFailure(undefined);
    const ready = () => { if (active()) setFailure(undefined); };
    // A previous decode cannot authorize another play after server revocation.
    if (scope) engine.clearDecodedAudio();
    // Nothing is awaited before engine.play, so it runs inside this click
    // and can resume the AudioContext.
    const playback = offline ? clips.map(clip => ({ ...clip, [localSource]: offline })) : clips;
    runPlayback(() => engine.play(playback, ready), value => {
      if (active()) setPlaying(value);
    }).catch((err: unknown) => {
      if (!active()) return;
      if (offline && err instanceof OfflineFileError) {
        setFailure({ story, error: err.message });
      } else if (server || offline) {
        // Server and decoder diagnostics can contain private paths.
        setFailure({ story, error: err instanceof ClipAudioError ? err : 'Playback failed. Press Play again.' });
      } else {
        setFailure({ story, error: err instanceof ApiError ? `${err.message} (HTTP ${err.status})` : String(err) });
      }
    });
  };

  const beginEdit = (e: React.PointerEvent<HTMLDivElement>, target: Clip, side?: TrimSide) => {
    e.stopPropagation();
    if (local?.aborted || activeEdit.current || e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    const before = useProjectStore.getState();
    if (before.project !== project || readOnly) return;
    // preventDefault also suppresses blur. Finish a typed setting now so
    // the drag starts from its updated clip and cannot erase that change.
    const input = document.activeElement;
    if (input instanceof HTMLInputElement && input.closest('.clip-settings')) input.blur();
    const { project: editing, server } = useProjectStore.getState();
    const clip = editing.clips.find(c => c.id === target.id);
    if (!clip || server !== before.server) return;
    const { pointerId, clientX } = e;
    const controller = new window.AbortController();
    const resume = offline ? undefined : holdUpdates();
    if (resume) controller.signal.addEventListener('abort', resume, { once: true });
    const options = { signal: controller.signal };
    let moved = false;
    const patchAt = (x: number) => {
      const delta = (x - clientX) / PIXELS_PER_SEC;
      return side ? trimClip(clip, side, delta) : { start: Math.max(0, clip.start + delta) };
    };

    // Keep the preview out of the project until the initiating pointer releases.
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      moved = true;
      setPreview({ clip, patch: patchAt(ev.clientX) });
    };
    const cancel = () => {
      controller.abort();
      activeEdit.current = null;
      setPreview(null);
    };
    activeEdit.current = cancel;
    const finish = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      cancel();
      // A fresh open can reuse clip IDs. Even a zero-distance trim can
      // introduce a rounding difference when subtracting the offset.
      if (ev.type === 'pointerup' && moved && ev.clientX !== clientX &&
          useProjectStore.getState().project === editing) {
        // An earlier save may have advanced the revision during the drag.
        updateClip(clip.id, patchAt(ev.clientX), server?.revision);
      }
    };

    // A mouse release outside the window may be missed. Retire that edit
    // before a new press with the same pointer id reaches a clip.
    document.addEventListener('pointerdown', finish, { ...options, capture: true });
    document.addEventListener('pointermove', move, options);
    document.addEventListener('pointerup', finish, options);
    document.addEventListener('pointercancel', finish, options);
    document.addEventListener('lostpointercapture', finish, options);
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') cancel();
    }, options);
    window.addEventListener('blur', cancel, options);
    window.addEventListener('pagehide', cancel, options);
  };

  return (
    <div className="panel">
      <div className="row">
        <button onClick={play} disabled={playing || closed || clips.length === 0 || server?.placement?.phase === 'pending'}>
          Play
        </button>
        <button onClick={stop} disabled={!playing}>Stop</button>
        <span className="muted small">
          {clips.length} clip{clips.length === 1 ? '' : 's'}
        </span>
        {peers.length > 0 && (
          <span className="editing-now small" role="status">
            Editing now · {peers.map(p => p.name).join(', ')}
          </span>
        )}
      </div>
      {message && <p className="error playback-error" role="alert">{message}</p>}
      <div className="timeline" data-readonly={readOnly}>
        {project.tracks.map(track => (
          <div key={track.id} className={server ? 'track story-track' : 'track'}>
            <span className="track-label" title={track.name}>{track.name}</span>
            {project.clips.filter(c => c.trackId === track.id).map(c => {
              const reason = issue && c.audioId === issue.clip.audioId ? issue.reason : undefined;
              const patch = preview?.clip === c ? preview.patch : undefined;
              const left = (patch?.start ?? c.start) * PIXELS_PER_SEC;
              const width = (patch?.duration ?? c.duration) * PIXELS_PER_SEC;
              return (
                <div
                  key={c.id}
                  className="clip"
                  data-audio-error={reason}
                  role={reason && 'group'}
                  aria-label={reason && `${clipLocation(c, project.tracks)} — ${reasons[reason]}`}
                  title={c.label}
                  style={{
                    position: 'absolute',
                    left,
                    width,
                    top: server ? 24 : 8,
                    height: 48,
                    background: colors[track.type],
                  }}
                  onPointerDown={readOnly ? undefined : e => beginEdit(e, c)}
                >
                  {c.label && <span className="clip-label">{c.label}</span>}
                  {reason && <span className="clip-warning" aria-hidden="true">
                    ! {reason === 'access' ? 'Check access' : reason}
                  </span>}
                  {!readOnly && <>
                  <div
                    className="left-handle"
                    style={{
                      position: 'absolute',
                      left: 0,
                      top: 0,
                      width: 6,
                      height: '100%',
                      cursor: 'ew-resize',
                      background: '#fff',
                    }}
                    onPointerDown={e => beginEdit(e, c, 'left')}
                  />
                  <div
                    className="right-handle"
                    style={{
                      position: 'absolute',
                      right: 0,
                      top: 0,
                      width: 6,
                      height: '100%',
                      cursor: 'ew-resize',
                      background: '#fff',
                    }}
                    onPointerDown={e => beginEdit(e, c, 'right')}
                  />
                  </>}
                </div>
              );
            })}
            {peers.map((peer, i) => {
              if (!('clipId' in peer) || !project.clips.some(c =>
                c.id === peer.clipId && c.trackId === track.id)) return null;
              return (
                <div key={i} className="peer-preview"
                  style={{ left: peer.start * PIXELS_PER_SEC, width: peer.duration * PIXELS_PER_SEC }}>
                  <span>{peer.name} · preview</span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
