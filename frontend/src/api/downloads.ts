import { newId } from '../lib/id';
import {
  RecordingIntegrityError, sealPackage, verifyPackage, verifyRecording, type RecoveryPackage, type SealedPackage,
} from './packageIntegrity';
import { packageState, type Attempt } from './packageStore';
import { holdDownload } from './downloadLock';
import { hasWork } from './offlineWork';
import { accountSignal, inspectionSignal } from './accountScope';
import { accountRequest, currentSession } from './accounts';
import { validVariants, type DraftKind, type Variant } from './drafts';
import { prepareEditor } from './editorShell';
import { editorWindow, rememberDownloads, type Entry } from './offlineLibrary';
import { documentFor, downloadListing, offlineCheck, timeline, version, type LibraryProject } from './library';
import { permissionTime } from './offlineRenewal';

type Recording = { audioId: string; bytes: number; duration: number; sha256: string };
type Manifest = {
  accountId: string; role: 'owner' | 'editor'; checkedAt: number; revision: number; etag: string;
  document: ReturnType<typeof documentFor>; drafts: Record<DraftKind, Variant[]>; audio: Recording[];
};
export type Package = Omit<Manifest, 'audio'> & {
  format: 1; projectId: string; audio: (Recording & { blob: Blob })[];
};

export class DownloadError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable = true) {
    super(message);
    this.retryable = retryable;
  }
}
const changed = 'The project changed. Refresh Projects and download it again.';
const denied = 'Check your permission to download this project.';
const invalid = 'Could not verify the project files. Refresh Projects and try again.';

function record(value: unknown, size: number): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === size;
}

function privateDrafts(value: unknown): value is Manifest['drafts'] {
  if (!record(value, 3)) return false;
  return ['voice', 'music', 'sfx'].every(kind => {
    const drafts = value[kind];
    return validVariants(drafts) && drafts.every(d => record(d, 4) && record(d.settings, 3));
  });
}

function check(response: Response) {
  if (response.status === 401 || response.status === 403) throw new DownloadError(denied, false);
  if (response.status === 412 || response.status === 409) throw new DownloadError(changed, false);
  if (response.status !== 200 || response.headers.has('Content-Range') ||
      !response.headers.get('Cache-Control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store')) {
    throw new DownloadError(invalid);
  }
}

async function manifest(
  item: LibraryProject, accountId: string, signal: AbortSignal, syncedThrough?: number,
): Promise<Manifest> {
  signal.throwIfAborted();
  const response = await accountRequest(`projects/${item.id}/download`, 'GET', undefined, signal,
    accountId, { projectId: item.id });
  check(response);
  const { etag, revision, role } = version(response);
  const data: unknown = await response.json();
  signal.throwIfAborted();
  if (role !== item.role || role === 'viewer') throw new DownloadError(denied, false);
  if (syncedThrough === undefined ? revision !== item.revision : revision < syncedThrough) {
    throw new DownloadError(changed, false);
  }
  if (!record(data, 8) || data.accountId !== accountId || data.etag !== etag || data.revision !== revision ||
      data.role !== role || typeof data.checkedAt !== 'number' || !Number.isSafeInteger(data.checkedAt) ||
      data.checkedAt <= 0 || data.checkedAt > 8640000000000000 ||
      !privateDrafts(data.drafts) || !Array.isArray(data.audio)) throw new DownloadError(invalid);

  const project = timeline(data.document, item.id);
  if (project.name !== item.title) throw new DownloadError(changed, false);
  // Several trims may share one recording. Only accept the distinct full
  // sources referenced by this timeline, never an unrelated private take.
  const required = new Map(project.clips.map(c => [c.audioId, c.sourceDuration]));
  const audio = data.audio.map((a: unknown) => {
    if (!record(a, 4) || typeof a.audioId !== 'string' || typeof a.duration !== 'number' ||
        required.get(a.audioId) !== a.duration || typeof a.bytes !== 'number' ||
        !Number.isSafeInteger(a.bytes) || a.bytes < 1 ||
        typeof a.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(a.sha256)) throw new DownloadError(invalid);
    required.delete(a.audioId);
    return { audioId: a.audioId, bytes: a.bytes, duration: a.duration, sha256: a.sha256 };
  });
  if (required.size) throw new DownloadError(invalid);
  return { accountId, etag, revision, role, checkedAt: data.checkedAt,
    document: documentFor(project), audio, drafts: data.drafts };
}

async function recording(source: Recording, projectId: string, snapshot: Manifest, signal: AbortSignal) {
  signal.throwIfAborted();
  const response = await accountRequest(`audio/${source.audioId}`, 'GET', undefined, signal,
    snapshot.accountId, { projectId, downloadTag: snapshot.etag });
  check(response);
  const blob = await response.blob();
  signal.throwIfAborted();
  if (blob.size !== source.bytes || !['audio/wav', 'audio/mpeg'].includes(blob.type.split(';')[0]) ||
      response.headers.get('X-Story-Audio-SHA256') !== source.sha256) throw new DownloadError(invalid);
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  if (hex !== source.sha256) throw new DownloadError(invalid);
  return { ...source, blob };
}

const interrupted = 'Another download started. Refresh Projects and check your downloads.';
const storage = 'Could not save the download. Check available space and browser storage, then retry.';

// Older sync markers have only a token. A new one must survive every
// retry until the verified replacement is published in the same transaction.
function requireRevision(revision: number | null, minimum?: number) {
  if (minimum !== undefined && (!Number.isSafeInteger(minimum) || minimum < 0 || revision === null || revision < minimum)) {
    throw new DownloadError(changed, false);
  }
}

async function save(value: Package, token: string, signal: AbortSignal) {
  const { accountId, projectId } = value;
  const candidate = await sealPackage(value, signal);
  await packageState(accountId, projectId, signal, ({ attempt }) => {
    if (attempt?.token !== token) throw new DownloadError(interrupted);
    requireRevision(value.revision, attempt.minimumRevision);
    return { attempt: { ...attempt, candidate } };
  });

  // Check the bytes the browser kept after commit, before touching the
  // previous package. The server comparison alone checks only the transfer.
  const { attempt, current } = await packageState(accountId, projectId, signal);
  if (attempt?.token !== token) throw new DownloadError(interrupted);
  const verified = await verifyPackage(attempt.candidate, accountId, projectId, signal);
  if (verified.integrity !== candidate.integrity) throw new DownloadError(invalid);
  // A damaged timestamp or revision must not prevent a repair forever.
  // Only a verified newer package can veto the current server snapshot.
  if (current && (current.revision > value.revision || current.checkedAt > value.checkedAt)) {
    const newer = await verifyPackage(current, accountId, projectId, signal).catch(() => null);
    signal.throwIfAborted();
    if (newer) throw new DownloadError(changed, false);
  }
  if (await prepareEditor() !== 'ready') throw new DownloadError('Check the offline editor setup and try again.');
  await packageState(accountId, projectId, signal, state => {
    if (state.attempt?.token !== token || state.attempt.candidate?.integrity !== candidate.integrity) {
      throw new DownloadError(interrupted);
    }
    // The readback proves the staged contents. Publish the matching
    // in-memory files so removing the temporary row cannot unlink them.
    return { publish: candidate };
  });
}

function eligible(item: LibraryProject) {
  return item.state !== 'trash' && /^[A-Za-z0-9_-]{1,64}$/.test(item.id) &&
    (item.role === 'owner' || (item.role === 'editor' && item.canDownload === true));
}

function requireSameManifest(first: Manifest, last: Manifest) {
  if (last.etag !== first.etag || last.checkedAt < first.checkedAt ||
      JSON.stringify(first.document) !== JSON.stringify(last.document) ||
      JSON.stringify(first.audio) !== JSON.stringify(last.audio)) throw new DownloadError(changed, false);
}

// WebKit may unlink files when a package or its staging row is
// replaced. Detach the checked bytes before writing either key.
async function detached(file: Package['audio'][number], signal: AbortSignal) {
  return new Blob([await verifyRecording(file, signal)], { type: file.blob.type });
}

// Repair only the old, sealed base. Adopting the new document here would
// reinterpret pending edits against a timeline their author never saw.
export async function repairDownload(
  item: LibraryProject, accountId: string, original: SealedPackage | RecoveryPackage, signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!eligible(item) || !offlineCheck(item, accountId) || typeof currentSession !== 'object' ||
      currentSession.id !== accountId || original.accountId !== accountId || original.projectId !== item.id ||
      original.role !== item.role || original.format !== 1 || item.revision === null ||
      original.revision > item.revision || !/^[a-f0-9]{64}$/.test(original.integrity)) {
    throw new DownloadError(denied, false);
  }
  const project = timeline(original.document, item.id);
  // Original manifests list each take once, in first-clip order, even
  // when a recording has multiple trims or the server has since reordered it.
  const required = new Set(project.clips.map(c => c.audioId!));
  const files = new Map(original.audio.map(file => [file.audioId, file] as const));
  if (files.size !== original.audio.length || original.audio.some(file => !required.has(file.audioId))) {
    throw new DownloadError(invalid);
  }
  const first = await manifest(item, accountId, signal);
  const available = new Map(first.audio.map(source => [source.audioId, source]));
  const audio: Package['audio'] = [];
  for (const id of required) {
    signal.throwIfAborted();
    const source = available.get(id);
    const file = files.get(id);
    if (!source || (file && (file.sha256 !== source.sha256 || file.bytes !== source.bytes ||
        file.duration !== source.duration))) throw new DownloadError(changed, false);
    if (file && 'blob' in file && file.blob instanceof Blob && file.blob.size === source.bytes &&
        ['audio/wav', 'audio/mpeg'].includes(file.blob.type.split(';')[0])) {
      try {
        audio.push({ ...source, blob: await detached(file, signal) });
        continue;
      } catch {
        signal.throwIfAborted();
      }
    }
    audio.push(await recording(source, item.id, first, signal));
  }
  const restored = await verifyPackage({ ...original, audio }, accountId, item.id, signal);
  requireSameManifest(first, await manifest(item, accountId, signal));
  if (!offlineCheck(item, accountId)) throw new DownloadError(denied, false);
  return restored;
}

// Refresh the timeline and private drafts without silently downloading new
// media. Only reuse full recordings still in the authorized manifest.
async function rebuild(
  item: LibraryProject, original: Package, signal: AbortSignal, syncedThrough?: number,
): Promise<Package> {
  if (!eligible(item) || original.role !== item.role || original.projectId !== item.id ||
      typeof currentSession !== 'object' || currentSession.id !== original.accountId) {
    throw new DownloadError(denied, false);
  }
  const latest = await manifest(item, original.accountId, signal, syncedThrough);
  const files = new Map(original.audio.map(file => [file.audioId, file]));
  const audio: Package['audio'] = [];
  for (const source of latest.audio) {
    const file = files.get(source.audioId);
    if (!file || file.bytes !== source.bytes || file.sha256 !== source.sha256 ||
        file.duration !== source.duration) throw new DownloadError(changed, false);
    audio.push({ ...source, blob: await detached(file, signal) });
  }
  return { ...latest, audio, format: 1, projectId: item.id };
}

export async function refreshSyncedDownload(
  item: LibraryProject, original: Package, revision: number, token: string, signal: AbortSignal,
) {
  await save(await rebuild(item, original, signal, revision), token, signal);
}

// A peer can advance the story after our last sync. A sync marker may
// also survive a successful upload when offline permission was withdrawn.
// Never replace the sealed base while edits or drafts still depend on it.
async function refreshIdle(
  item: LibraryProject, saved: SealedPackage, prior: string | undefined, signal: AbortSignal,
) {
  const { accountId, projectId } = saved;
  const confirmed = offlineCheck(item, accountId);
  if (!confirmed || item.revision === null || saved.revision > item.revision) return null;
  const lock = new AbortController();
  try {
    if (await holdDownload(accountId, projectId, 'exclusive', AbortSignal.any([signal, lock.signal])) !== 'held' ||
        await hasWork(accountId, projectId, signal)) return null;
    const next = await rebuild(item, saved, signal);
    if (next.checkedAt < confirmed || next.checkedAt > Date.now() || !offlineCheck(item, accountId)) return null;
    const token = 'sync/' + newId();
    // The lock did not cover the original inspection. Claim only the
    // exact package and marker it read, then use the normal staged write.
    await packageState(accountId, projectId, signal, ({ current, attempt }) => {
      if (current?.integrity !== saved.integrity || attempt?.token !== prior) throw new DownloadError(interrupted);
      requireRevision(next.revision, attempt?.minimumRevision);
      return { attempt: { token, minimumRevision: next.revision } };
    });
    await save(next, token, signal);
    const disk = await packageState(accountId, projectId, signal);
    if (disk.attempt) return null;
    return await readPublished(disk.current, accountId, projectId, signal);
  } finally {
    lock.abort();
  }
}

export function sameMarker(actual?: Attempt, expected?: Attempt) {
  if (expected === undefined) return actual === undefined;
  return actual?.token === expected.token && actual.minimumRevision === expected.minimumRevision &&
    actual.nextGeneration === expected.nextGeneration;
}

export async function readPublished(
  current: SealedPackage | undefined, accountId: string, projectId: string, signal: AbortSignal,
  purpose: 'inspection' | 'repair' = 'inspection', marker?: Attempt,
) {
  return verifyPackage(current, accountId, projectId, signal).catch(async error => {
    // WebKit can expose a newly published row before its Blob files
    // open. Retry once from disk and verify every byte of the same seal.
    // Immediate repair readback can also return the wrong bytes at the
    // right length. Never use those bytes, even when a later read succeeds.
    if (!(error instanceof RecordingIntegrityError)) return null;
    if (purpose !== 'repair' && (!(error.cause instanceof DOMException) || error.cause.name !== 'NotFoundError')) return null;
    signal.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 1500));
    signal.throwIfAborted();
    const retry = await packageState(accountId, projectId, signal).catch(() => null);
    if (!retry?.current || !sameMarker(retry.attempt, marker) || retry.current.integrity !== current?.integrity) return null;
    return verifyPackage(retry.current, accountId, projectId, signal).catch(() => null);
  });
}

// Verified Editor downloads also carry their next permission deadline.
type Status = 'verified' | 'incomplete' | 'unavailable' | 'paused' | { checkedAt: number };

export async function inspectDownloads(items: LibraryProject[], cancel: AbortSignal) {
  const results = new Map<string, Status>();
  const projects: Entry[] = [];
  if (typeof currentSession !== 'object') return results;
  const accountId = currentSession.id;
  cancel.throwIfAborted();
  const listing = downloadListing(items, accountId);
  // The directory is a full replacement. Even publishing its valid
  // subset could discard newer grants from a superseding visit.
  if (!listing) {
    for (const item of items) if (eligible(item)) results.set(item.id, 'unavailable');
    return results;
  }
  const signal = AbortSignal.any([cancel, accountSignal(), inspectionSignal(), listing]);
  let editor: Awaited<ReturnType<typeof prepareEditor>> | undefined;
  let unavailable = false;
  // A receipt flag can outlive its files. Rebuild readiness from this
  // account's eligible rows, processing one project's recordings at a time.
  for (const item of items) {
    if (!eligible(item)) continue;
    signal.throwIfAborted();
    const state = unavailable ? null : await packageState(accountId, item.id, signal).catch(() => null);
    if (!state) {
      // All rows use one store. Avoid waiting for a blocked connection
      // once per project before the user can see the failure and retry.
      unavailable = true;
      results.set(item.id, 'unavailable');
      continue;
    }
    if (!state.attempt && state.current === undefined) continue;
    results.set(item.id, 'incomplete');
    if (state.attempt && (typeof state.attempt.token !== 'string' || !state.attempt.token.startsWith('sync/'))) continue;
    let saved = await readPublished(state.current, accountId, item.id, signal);
    if (saved?.role === item.role && (state.attempt || saved.revision !== item.revision)) {
      saved = await refreshIdle(item, saved, state.attempt?.token, signal).catch(() => null);
      signal.throwIfAborted();
    }
    if (!saved || saved.role !== item.role || saved.revision !== item.revision ||
        saved.document.project.name !== item.title) continue;
    editor ??= await prepareEditor();
    if (editor !== 'ready') {
      results.set(item.id, 'unavailable');
      continue;
    }
    const checkedAt = saved.role === 'editor'
      ? await permissionTime(saved, offlineCheck(item, accountId), signal) : saved.checkedAt;
    signal.throwIfAborted();
    // Another tab may have started a replacement during hashing or renewal.
    const latest = await packageState(accountId, item.id, signal).catch(() => null);
    if (!latest) {
      unavailable = true;
      results.set(item.id, 'unavailable');
    } else if (!latest.attempt && latest.current?.integrity === saved.integrity) {
      if (saved.role === 'editor' && (checkedAt > Date.now() || Date.now() >= checkedAt + editorWindow)) {
        results.set(item.id, 'paused');
        continue;
      }
      const sources = new Map<string, string>();
      for (const clip of saved.document.project.clips) {
        if (clip.audioId && !sources.has(clip.audioId)) sources.set(clip.audioId, clip.label ?? '');
      }
      projects.push({ id: item.id, title: item.title, role: saved.role, revision: saved.revision,
        integrity: saved.integrity, checkedAt,
        sources: Array.from(sources, ([audioId, label]) => ({ audioId, label })) });
      results.set(item.id, saved.role === 'editor' ? { checkedAt } : 'verified');
    }
  }
  signal.throwIfAborted();
  try {
    await rememberDownloads(accountId, projects, signal);
  } catch {
    signal.throwIfAborted();
    for (const item of projects) results.set(item.id, 'unavailable');
  }
  return results;
}

export async function downloadProject(item: LibraryProject, cancel: AbortSignal) {
  if (typeof currentSession !== 'object' || !eligible(item)) throw new DownloadError(denied, false);
  const accountId = currentSession.id;
  const signal = AbortSignal.any([cancel, accountSignal()]);
  const token = newId();
  const lock = new AbortController();
  let staging = false;
  try {
    signal.throwIfAborted();
    if (await prepareEditor() !== 'ready') throw new DownloadError('Prepare the offline editor before downloading.');
    const access = await holdDownload(accountId, item.id, 'shared', AbortSignal.any([signal, lock.signal]));
    if (access === 'unavailable') throw new DownloadError('Downloads need a browser with Web Locks.', false);
    if (access === 'busy') {
      throw new DownloadError('This download is open in another window. Close it and retry.');
    }
    if (await hasWork(accountId, item.id, signal)) {
      throw new DownloadError('Sync your local changes before replacing this download.', false);
    }
    // Claim the attempt before the network wait. Otherwise a delayed
    // first response could hide a newer tab's already verified download.
    await packageState(accountId, item.id, signal, ({ attempt }) => {
      requireRevision(item.revision, attempt?.minimumRevision);
      return { attempt: { token, minimumRevision: attempt?.minimumRevision } };
    });
    const first = await manifest(item, accountId, signal);
    const audio = [];
    // Hash one complete recording at a time to limit peak memory.
    for (const source of first.audio) audio.push(await recording(source, item.id, first, signal));

    // Even an empty project needs a fresh grant. Drafts can change without
    // a timeline revision, so take them from the last authorized response.
    const last = await manifest(item, accountId, signal);
    requireSameManifest(first, last);
    staging = true;
    await save({ ...last, format: 1, projectId: item.id, audio }, token, signal);
    signal.throwIfAborted();
    return { revision: last.revision, recordings: audio.length };
  } catch (error) {
    if (signal.aborted) throw new DownloadError('Download stopped.', false);
    // Release a failed candidate, but leave the retry marker. A newer
    // attempt or an account change must never be disturbed by cleanup.
    if (staging) await packageState(accountId, item.id, signal, ({ attempt }) => {
      if (attempt?.token !== token) throw new DownloadError(interrupted);
      return { attempt: { token, minimumRevision: attempt.minimumRevision } };
    }).catch(() => {});
    if (error instanceof DOMException && error.name === 'QuotaExceededError') {
      throw new DownloadError('Not enough browser storage. Free space and retry the download.');
    }
    if (error instanceof DownloadError) throw error;
    throw new DownloadError(staging ? storage : 'Download failed. Check your connection and browser storage, then try again.');
  } finally {
    lock.abort();
  }
}
