import { createStore, promisifyRequest } from 'idb-keyval';
import { accountSignal } from './accountScope';
import { accountRequest, currentSession } from './accounts';
import { validVariants, type DraftKind, type Variant } from './drafts';
import { prepareEditor } from './editorShell';
import { documentFor, timeline, version, type LibraryProject } from './library';

type Recording = { audioId: string; bytes: number; duration: number; sha256: string };
type Manifest = {
  accountId: string; role: 'owner' | 'editor'; checkedAt: number; revision: number; etag: string;
  document: ReturnType<typeof documentFor>; drafts: Record<DraftKind, Variant[]>; audio: Recording[];
};
type Package = Omit<Manifest, 'audio'> & {
  format: 1; projectId: string; audio: (Recording & { blob: Blob })[];
};

class DownloadError extends Error {}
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
  if (response.status === 401 || response.status === 403) throw new DownloadError(denied);
  if (response.status === 412 || response.status === 409) throw new DownloadError(changed);
  if (response.status !== 200 || response.headers.has('Content-Range') ||
      !response.headers.get('Cache-Control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store')) {
    throw new DownloadError(invalid);
  }
}

async function manifest(item: LibraryProject, accountId: string, signal: AbortSignal): Promise<Manifest> {
  signal.throwIfAborted();
  const response = await accountRequest(`projects/${item.id}/download`, 'GET', undefined, signal,
    accountId, { projectId: item.id });
  check(response);
  const { etag, revision, role } = version(response);
  const data: unknown = await response.json();
  signal.throwIfAborted();
  if (role !== item.role || role === 'viewer') throw new DownloadError(denied);
  if (revision !== item.revision) throw new DownloadError(changed);
  if (!record(data, 8) || data.accountId !== accountId || data.etag !== etag || data.revision !== revision ||
      data.role !== role || typeof data.checkedAt !== 'number' || !Number.isSafeInteger(data.checkedAt) ||
      data.checkedAt <= 0 || data.checkedAt > 8640000000000000 ||
      !privateDrafts(data.drafts) || !Array.isArray(data.audio)) throw new DownloadError(invalid);

  const project = timeline(data.document, item.id);
  if (project.name !== item.title) throw new DownloadError(changed);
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

let packages: ReturnType<typeof createStore> | undefined;
async function save(value: Package, signal: AbortSignal) {
  // A single transaction replaces this account's snapshot only after the
  // final permission check. Keep the previous package if any write fails.
  packages ??= createStore('story-offline-projects', 'packages');
  await packages('readwrite', async store => {
    signal.throwIfAborted();
    const key = [value.accountId, value.projectId];
    const transaction = store.transaction;
    const committed = promisifyRequest(transaction);
    const abort = () => {
      try { transaction.abort(); } catch { /* Already committed or aborted. */ }
    };
    signal.addEventListener('abort', abort, { once: true });
    let superseded = false;
    try {
      const read = store.get(key);
      read.onsuccess = () => {
        if (signal.aborted) return;
        const previous: Package | undefined = read.result;
        if (previous && (previous.revision > value.revision || previous.checkedAt > value.checkedAt)) {
          superseded = true;
          abort();
          return;
        }
        try { store.put(value, key); } catch { abort(); }
      };
      await committed;
    } catch {
      if (superseded) throw new DownloadError(changed);
      throw new DownloadError('Could not store this project. Check browser storage and try again.');
    } finally {
      signal.removeEventListener('abort', abort);
    }
  });
}

export async function downloadProject(item: LibraryProject, cancel: AbortSignal) {
  if (typeof currentSession !== 'object' || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id) ||
      !(item.role === 'owner' || (item.role === 'editor' && item.canDownload === true))) {
    throw new DownloadError(denied);
  }
  const accountId = currentSession.id;
  const signal = AbortSignal.any([cancel, accountSignal()]);
  try {
    signal.throwIfAborted();
    if (await prepareEditor() !== 'ready') throw new DownloadError('Prepare the offline editor before downloading.');
    const first = await manifest(item, accountId, signal);
    const audio = [];
    // Hash one complete recording at a time to limit peak memory.
    for (const source of first.audio) audio.push(await recording(source, item.id, first, signal));

    // Even an empty project needs a fresh grant. Drafts can change without
    // a timeline revision, so take them from the last authorized response.
    const last = await manifest(item, accountId, signal);
    if (last.etag !== first.etag || last.checkedAt < first.checkedAt ||
        JSON.stringify(first.document) !== JSON.stringify(last.document) ||
        JSON.stringify(first.audio) !== JSON.stringify(last.audio)) throw new DownloadError(changed);
    await save({ ...last, format: 1, projectId: item.id, audio }, signal);
    signal.throwIfAborted();
    return { revision: last.revision, recordings: audio.length };
  } catch (error) {
    if (signal.aborted) throw new DownloadError('Download stopped.');
    if (error instanceof DownloadError) throw error;
    throw new DownloadError('Download failed. Check your connection and browser storage, then try again.');
  }
}
