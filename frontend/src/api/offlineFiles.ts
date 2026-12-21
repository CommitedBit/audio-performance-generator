import type { LoadAudio } from '../engine/AudioEngine';
import { ClipAudioError, OfflineFileError } from '../engine/ClipAudioError';
import type { Clip, Project } from '../types/timeline';
import { timeline } from './library';
import { RecordingIntegrityError, recoveryPackage, sealPackage, verifyPackage } from './packageIntegrity';
import { packageState } from './packageStore';
import { permissionTime } from './offlineRenewal';

type Source = { audioId: string; label: string };
export type OfflineRef = {
  id: string; title: string; role: 'owner' | 'editor'; revision: number; integrity: string;
  checkedAt?: number; sources?: Source[];
};

export { OfflineFileError };

const repair = 'Reconnect and choose Retry download.';
const week = 7 * 86400000;

function checkTime(role: OfflineRef['role'], checkedAt: number) {
  const age = Date.now() - checkedAt;
  if (!Number.isFinite(age) || age < 0 || (role === 'editor' && age >= week)) {
    throw new OfflineFileError('Offline access needs a new permission check. Reconnect to continue.');
  }
}

function problem(source: Source, reason: 'damaged' | 'unavailable', clips?: Clip[]): never {
  const clip = clips?.find(c => c.audioId === source.audioId);
  if (clip) throw new ClipAudioError(clip, reason);
  const label = [...source.label.trim()];
  const name = label.length > 60 ? label.slice(0, 60).join('') + '…' : label.join('');
  throw new OfflineFileError('Recording “' + (name || source.audioId) + '” is ' + reason + '. ' + repair);
}

async function stored(account: string, ref: OfflineRef, signal: AbortSignal) {
  const { attempt, current } = await packageState(account, ref.id, signal);
  signal.throwIfAborted();
  if (attempt !== undefined || !current || current.accountId !== account || current.projectId !== ref.id ||
      current.role !== ref.role || current.revision !== ref.revision || current.document?.project?.name !== ref.title ||
      current.integrity !== ref.integrity) {
    throw new OfflineFileError('Download missing or changed. ' + repair);
  }
  const checkedAt = ref.checkedAt ?? current.checkedAt;
  if (checkedAt !== current.checkedAt && (ref.role !== 'editor' || checkedAt < current.checkedAt ||
      await permissionTime(current, undefined, signal) !== checkedAt)) {
    throw new OfflineFileError('Offline access needs a new permission check. Reconnect to continue.');
  }
  checkTime(ref.role, checkedAt);
  return current;
}

async function read(account: string, ref: OfflineRef, signal: AbortSignal, clips?: Clip[]) {
  signal.throwIfAborted();
  try {
    const current = await stored(account, ref, signal);
    // Missing files break the package shape before its seal can be checked.
    // Only use names from the independent index or the already verified open.
    const files = new Map(current.audio.map(file => [file?.audioId, file]));
    for (const source of ref.sources ?? []) {
      const file = files.get(source.audioId);
      if (!(file?.blob instanceof Blob)) problem(source, 'unavailable', clips);
      if (file.blob.size !== file.bytes) problem(source, 'damaged', clips);
    }
    const snapshot = await verifyPackage(current, account, ref.id, signal);
    // Hashing runs outside the transaction. A different tab can start a
    // replacement or remove this package before the last recording finishes.
    const { integrity, ...latest } = await stored(account, ref, signal);
    if ((await sealPackage(latest, signal)).integrity !== integrity) {
      throw new OfflineFileError('Download changed during verification. ' + repair);
    }
    return snapshot;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof RecordingIntegrityError) problem(error, 'damaged', clips);
    if (error instanceof OfflineFileError || error instanceof ClipAudioError) throw error;
    throw new OfflineFileError('Download incomplete or damaged. ' + repair);
  }
}

function loader(account: string, ref: OfflineRef, signal: AbortSignal, project: Project, checkedAt: number) {
  const clips = project.clips.map(c => ({ ...c }));
  const byId = new Map(clips.map(c => [c.id, c]));
  const sources = clips.map(c => ({ audioId: c.audioId!, label: c.label ?? '' }));
  const expected = { ...ref, sources, checkedAt };
  let batch: { play?: AbortSignal; result: Promise<Map<string, Blob>> } | undefined;
  return async (clip: Clip, play?: AbortSignal) => {
    signal.throwIfAborted();
    play?.throwIfAborted();
    const original = byId.get(clip.id);
    if (!original || clip.projectId !== ref.id || clip.blobId !== original.blobId ||
        clip.audioId !== original.audioId || clip.sourceDuration !== original.sourceDuration) {
      throw new OfflineFileError('Recording does not match this project. ' + repair);
    }
    // AudioEngine requests all sources synchronously. Share this read only
    // for that group, never across Stop and Play or a later retry.
    if (!batch || batch.play !== play) {
      const scope = play ? AbortSignal.any([signal, play]) : signal;
      const result = read(account, expected, scope, clips)
        .then(snapshot => new Map(snapshot.audio.map(file => [file.audioId, file.blob])));
      batch = { play, result };
      queueMicrotask(() => { batch = undefined; });
    }
    const files = await batch.result;
    signal.throwIfAborted();
    play?.throwIfAborted();
    checkTime(ref.role, checkedAt);
    const blob = files.get(original.audioId!);
    if (!blob) throw new ClipAudioError(original, 'unavailable');
    return blob;
  };
}

export async function openOffline(accountId: string, ref: OfflineRef, signal: AbortSignal) {
  const expected = { ...ref, sources: ref.sources?.map(s => ({ ...s })) };
  const saved = await read(accountId, expected, signal);
  signal.throwIfAborted();
  const checkedAt = expected.checkedAt ?? saved.checkedAt;
  checkTime(saved.role, checkedAt);
  const project = timeline(saved.document, expected.id);
  const load = loader(accountId, expected, signal, project, checkedAt) satisfies LoadAudio;
  return { project, load, checkedAt, etag: saved.etag, drafts: saved.drafts, recovery: recoveryPackage(saved) };
}
