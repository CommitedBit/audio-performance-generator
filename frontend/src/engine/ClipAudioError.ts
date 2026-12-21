import type { Clip } from '../types/timeline';

type RecordingProblem = 'unavailable' | 'damaged' | 'access';

// Only offline validation supplies these messages. Raw storage and server
// exceptions can contain private paths and must still be filtered.
export class OfflineFileError extends Error {}

export class RecordingError extends Error {
  readonly reason: RecordingProblem;

  constructor(reason: RecordingProblem) {
    super('Could not load the recording.');
    this.reason = reason;
  }
}

export class ClipAudioError extends RecordingError {
  readonly clip: Clip;

  constructor(clip: Clip, reason: RecordingProblem) {
    super(reason);
    this.name = 'ClipAudioError';
    this.clip = clip;
  }
}

export async function decodeClip(
  ctx: AudioContext, clip: Clip, load: () => Promise<Blob>, signal?: AbortSignal
): Promise<AudioBuffer> {
  let reason: RecordingProblem = 'unavailable';
  try {
    const blob = await load();
    signal?.throwIfAborted();
    reason = 'damaged';
    if (clip.projectId && !blob.size) throw new RecordingError(reason);
    const data = await blob.arrayBuffer();
    signal?.throwIfAborted();
    const buffer = await ctx.decodeAudioData(data);
    signal?.throwIfAborted();
    if (clip.projectId) {
      if (!Number.isFinite(buffer.duration)) throw new RecordingError(reason);
      // Some decoders accept truncated WAVs. Allow one frame for resampling.
      // MP3 decoders may also remove encoder padding.
      const tolerance = (buffer.sampleRate > 0 ? 1 / buffer.sampleRate : 0) + 1e-9;
      if (blob.type.split(';')[0] === 'audio/wav' && clip.sourceDuration !== undefined &&
          Math.abs(buffer.duration - clip.sourceDuration) > tolerance) throw new RecordingError(reason);
    }
    return buffer;
  } catch (error) {
    if (!clip.projectId || signal?.aborted) throw error;
    // One package read serves several sources. The first caller to catch
    // the failure need not be the clip whose recording is missing.
    if (error instanceof ClipAudioError || error instanceof OfflineFileError) throw error;
    throw new ClipAudioError(clip, error instanceof RecordingError ? error.reason : reason);
  }
}
