import { accountRequest, currentSession, type Project } from './accounts';
import { accountSignal, beginLibraryCheck, currentLibraryCheck, inspectionSignal, lockDownloads, pausePlayback } from './accountScope';
import { retireWithdrawn } from './offlineLibrary';
import { newId } from '../lib/id';
import { resumeEdits, type OnlineJournal, type TimingOrigin } from './onlineJournal';
import { combineTiming, laterTiming, rightTrimGroup } from './offlineTiming';
import { RecordingError } from '../engine/ClipAudioError';
import store, { timelineLocked, type Placement, type PositionChoice, type ProjectState } from '../store/useProjectStore';
import {
  applyEdit, changesTiming, compatibleChanges, sameTiming, timingOf, type TimelineEdit,
} from '../store/timelineEdits';
import type { Take } from './privateTakes';
import { draftEditNumber, hasPendingDrafts } from '../store/useDrafts';
import type { Project as Timeline, Track, Clip } from '../types/timeline';

type State = 'active' | 'archived' | 'trash';
export type LifecycleAction = 'archive' | 'unarchive' | 'trash' | 'restore';
export type ProjectList = LibraryProject[] & { lifecycle?: boolean; purge?: boolean };
export type LibraryProject = Project & {
  state?: State; stateVersion?: number;
  updatedAt: number | null; revision: number | null; canCopy?: boolean; canDownload?: boolean;
};
type RecordValue = Record<string, unknown>;

function record(value: unknown): value is RecordValue {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function title(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0') && [...value].length <= 160;
}

function project(value: unknown): value is Project {
  return record(value) && id(value.id) && title(value.title) &&
    (value.role === 'owner' || value.role === 'editor' || value.role === 'viewer' || value.role === 'listener');
}

function row(value: unknown): value is LibraryProject {
  if (!record(value) || (value.canCopy !== undefined && typeof value.canCopy !== 'boolean')) return false;
  if (value.canDownload !== undefined && typeof value.canDownload !== 'boolean') return false;
  const { revision, updatedAt, state, stateVersion } = value;
  if (state !== undefined || stateVersion !== undefined) {
    if ((state !== 'active' && state !== 'archived' && state !== 'trash') ||
      (state === 'trash' && value.role !== 'owner') || !Number.isSafeInteger(stateVersion) ||
      Number(stateVersion) < 1) return false;
  }
  if (!project(value)) return false;
  if (value.role === 'listener') return revision === null && updatedAt === null;
  return Number.isSafeInteger(revision) && Number(revision) >= 0 &&
    (updatedAt === null || (Number.isSafeInteger(updatedAt) && Number(updatedAt) >= 0 &&
      Number(updatedAt) <= 8640000000000000));
}

function account() {
  if (typeof currentSession !== 'object') throw new Error('Sign in to open Projects.');
  return currentSession;
}

function invalid(): never {
  throw new Error('The server returned an incomplete project. Refresh Projects and try again.');
}

function changed(): never {
  throw new Error('This project changed. Refresh Projects before trying again.');
}

async function request(
  path: Parameters<typeof accountRequest>[0], method: 'GET' | 'POST' | 'PUT',
  signal: AbortSignal, body?: unknown, ifMatch?: string, projectId?: string, editBase?: string, recoverEdit?: boolean,
) {
  const actor = account();
  const scope = accountSignal();
  signal.throwIfAborted();
  const response = await accountRequest(path, method, body ? JSON.stringify(body) : undefined,
    signal, actor.id, { ifMatch, projectId, editBase, recoverEdit })
    .catch(() => { throw new Error('Could not reach Projects. Try again.'); });
  const marker = response.headers.get('X-Story-Conflict');
  const comparison = response.status === 412 && !!editBase &&
    (marker === 'move' || marker === 'timing' || marker === 'move-return' ||
      marker === 'timing-return' || marker === 'edges' ||
      marker === 'setting' || marker === 'setting-return');
  if (response.status === 409 || (response.status === 412 && !comparison)) changed();
  if (response.status === 401 || response.status === 403) throw new Error('Check your access to this project.');
  if (!response.ok && method === 'PUT') throw new Error('Save unconfirmed. Use Retry save to check the server and try again.');
  if (!response.ok && !comparison) throw new Error('Could not complete this request. Refresh Projects and try again.');
  const data: unknown = await response.json().catch(invalid);
  // Reading a streamed response may finish after sign-out or navigation.
  scope.throwIfAborted();
  signal.throwIfAborted();
  return { data, response, actor, scope };
}

// An Editor may finish uploading after losing download permission.
// Only a separate grant on the same checked row may extend offline use.
type Confirmation = {
  state?: State; stateVersion?: number; lifecycle: boolean; purge: boolean; title: string;
  accountId: string; projectId: string; revision: number | null; checkedAt: number | undefined; scope: AbortSignal;
  role: LibraryProject['role']; canDownload?: boolean; shared: boolean;
};
let confirmations = new WeakMap<LibraryProject, Confirmation>();
let listing = new AbortController();
let checkOwner = false;
// The server keeps the durable deletion record. Within the account visit,
// reject even a delayed listing before it can authorize offline work.
const deleted = new WeakMap<AbortSignal, Set<string>>();

function currentRow(item: LibraryProject, accountId: string) {
  const proof = confirmations.get(item);
  if (proof && !proof.scope.aborted && proof.accountId === accountId && proof.canDownload === item.canDownload &&
      proof.state === item.state && proof.stateVersion === item.stateVersion &&
      proof.role === item.role && proof.projectId === item.id && proof.revision === item.revision &&
      (!proof.shared || currentLibraryCheck())) return proof;
}

// A previously verified receipt can keep its original deadline. Only
// the latest library can put an Editor's story back in the directory.
export function downloadListing(items: LibraryProject[], accountId: string) {
  // Once the catalog tracks Trash, even an Owner's stale inspection
  // could put a suspended project back into the offline directory.
  for (const item of items) {
    if (item.state === 'trash') return;
    const proofRequired = item.role === 'owner' ? checkOwner : item.role === 'editor' && item.canDownload;
    if (proofRequired && !currentRow(item, accountId)) return;
  }
  return listing.signal;
}

export function editCheck(item: LibraryProject, accountId: string) {
  if (item.state !== 'trash') return currentRow(item, accountId)?.checkedAt;
}

export function offlineCheck(item: LibraryProject, accountId: string) {
  if (item.role === 'owner' || item.canDownload === true) return editCheck(item, accountId);
}

export async function listProjects(signal: AbortSignal): Promise<ProjectList> {
  signal.throwIfAborted();
  const access = inspectionSignal();
  // Cancel even an inspection already waiting for IndexedDB to commit.
  // Same-page writes do not deliver a storage event to this window.
  const previous = listing;
  listing = new AbortController();
  const visit = confirmations = new WeakMap<LibraryProject, Confirmation>();
  previous.abort();
  const shared = beginLibraryCheck(newId());
  const { data, response, actor, scope } = await request('projects?view=library', 'GET', signal);
  const headers = response.headers;
  const accountId = headers.get('X-Story-Account');
  if (response.status !== 200 || headers.has('Content-Range') || (accountId !== null && accountId !== actor.id) ||
    !record(data) || !Array.isArray(data.projects) || !data.projects.every(row) ||
    new Set(data.projects.map(item => item.id)).size !== data.projects.length) invalid();
  if (data.projects.some(item => deleted.get(scope)?.has(item.id))) changed();
  const mode = headers.get('X-Story-Lifecycle');
  const purge = mode === '1' && headers.get('X-Story-Purge') === '1';
  if (mode !== null && mode !== '0' && mode !== '1') invalid();
  if (mode === null && data.projects.some(item => item.state !== undefined)) invalid();
  if (mode !== null) {
    if (accountId !== actor.id || !headers.get('Cache-Control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store')) {
      invalid();
    }
    checkOwner = true;
  }
  const lifetime = AbortSignal.any([scope, access]);
  const raw = headers.get('X-Story-Checked-At') ?? '';
  const checkedAt = accountId === actor.id && /^[1-9]\d{0,15}$/.test(raw) && Number(raw) <= Date.now() &&
    headers.get('Cache-Control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store') ? Number(raw) : undefined;
  for (const item of data.projects) {
    if (item.role === 'owner' || item.role === 'editor') {
      visit.set(item, { title: item.title, purge, state: item.state, stateVersion: item.stateVersion, lifecycle: mode === '1',
        accountId: actor.id, projectId: item.id, revision: item.revision, role: item.role,
        canDownload: item.canDownload, shared, checkedAt, scope: lifetime });
    }
  }
  // A newer check may fail. Even a superseded response can tell this
  // account to retire an existing download, but it cannot restore one.
  await retireWithdrawn(actor.id, data.projects.filter(item => item.state !== 'trash'), scope);
  scope.throwIfAborted();
  signal.throwIfAborted();
  if (visit !== confirmations || (shared && !currentLibraryCheck())) changed();
  const projects: ProjectList = data.projects;
  for (const item of projects) if (item.state === 'trash') stopTrashedProject(actor.id, item.id);
  if (mode !== null) projects.lifecycle = mode === '1';
  if (purge) projects.purge = true;
  return projects;
}

export async function createProject(name: string, signal: AbortSignal): Promise<Project> {
  if (account().kind !== 'full' || !title(name)) throw new Error('A full account and project title are required.');
  const { data } = await request('projects', 'POST', signal, { title: name.trim() });
  if (!project(data) || data.role !== 'owner') invalid();
  return data;
}

export function parseVersion(etag: string | null) {
  const match = etag && /^"(0|[1-9]\d*)-[a-f0-9]{64}"$/.exec(etag);
  if (!match || !Number.isSafeInteger(Number(match[1]))) invalid();
  return { etag, revision: Number(match[1]) };
}

export function version(response: Response, status = 200) {
  const role = response.headers.get('X-Story-Role');
  if (response.status !== status || (role !== 'owner' && role !== 'editor' && role !== 'viewer')) invalid();
  return { role, ...parseVersion(response.headers.get('ETag')) } as const;
}

export function timeline(data: unknown, expected: string): Timeline {
  if (!record(data) || Object.keys(data).length !== 2 || data.schemaVersion !== 1 || !record(data.project)) invalid();
  const p = data.project;
  if (Object.keys(p).length !== 4 || p.id !== expected || !title(p.name) || !Array.isArray(p.tracks) || !p.tracks.length ||
    !Array.isArray(p.clips)) invalid();
  const tracks = new Set<string>();
  const clips = new Set<string>();
  const lengths = new Map<string, number>();
  const checkedTracks: Track[] = p.tracks.map((track: unknown) => {
    if (!record(track) || Object.keys(track).length !== 3 || !id(track.id) || tracks.has(track.id) || !title(track.name) ||
      (track.type !== 'sfx' && track.type !== 'voice' && track.type !== 'music')) invalid();
    tracks.add(track.id);
    return { id: track.id, name: track.name, type: track.type };
  });
  const checkedClips: Clip[] = p.clips.map((clip: unknown) => {
    if (!record(clip) || !id(clip.id) || clips.has(clip.id) || !id(clip.trackId) ||
      !tracks.has(clip.trackId) || !id(clip.audioId) || typeof clip.label !== 'string' ||
      Object.keys(clip).length !== 11) invalid();
    const timing = ['start', 'offset', 'duration', 'sourceDuration', 'gain', 'fadeIn', 'fadeOut'].map(key => {
      const value = clip[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) invalid();
      return value;
    });
    const [start, offset, duration, sourceDuration, gain, fadeIn, fadeOut] = timing;
    if (duration <= 0 || offset >= sourceDuration || offset + duration - sourceDuration > 1e-9 ||
      !Number.isFinite(start + duration) || !Number.isFinite(fadeIn + fadeOut) ||
      (lengths.has(clip.audioId) && lengths.get(clip.audioId) !== sourceDuration)) invalid();
    lengths.set(clip.audioId, sourceDuration);
    clips.add(clip.id);
    return { id: clip.id, trackId: clip.trackId, label: clip.label, audioId: clip.audioId,
      start, offset, duration, sourceDuration, gain, fadeIn, fadeOut,
      projectId: expected, blobId: expected + ':' + clip.audioId };
  });
  return { id: expected, name: p.name, tracks: checkedTracks, clips: checkedClips };
}

export function hasLocalEdits() {
  const { project, server, deviceError, cleaningDevice } = store.getState();
  return !!(deviceError || cleaningDevice) || hasPendingDrafts() ||
    (server ? project !== server.clean : project.clips.length > 0);
}

// The journal restores the original parent for retries. A replay may
// prove an older commit but must never roll back the story we just read.
const reopened = new WeakMap<OnlineJournal, { revision: number; etag: string; project: Timeline }>();

// Once discard is confirmed, a late comparison GET must not create
// a replacement edit. Leave the choice usable if deletion fails.
export function cancelPositionCheck(server: NonNullable<ProjectState['server']>) {
  if (!server.position?.checking || store.getState().server !== server) return server;
  const current = { ...server, position: { ...server.position, checking: undefined } };
  store.setState({ server: current });
  return current;
}

export async function openProject(item: LibraryProject, signal: AbortSignal): Promise<boolean> {
  if (!id(item.id) || item.state === 'trash' || item.role === 'listener') throw new Error('Timeline access is required.');
  const opening = store.getState();
  if (opening.saving && opening.server?.id === item.id) {
    throw new Error('Wait for the save to finish before reopening this project.');
  }
  const draftEdits = draftEditNumber();
  const warning = hasPendingDrafts()
    ? 'A save may still finish. Discard unsaved private drafts and timeline changes and open this project?'
    : opening.saving
    ? 'The current save may still finish. Discard other unsaved changes and open this project?'
    : 'Discard unsaved timeline changes and open this project?';
  if ((opening.saving || hasLocalEdits()) && !window.confirm(warning)) return false;
  if (opening.server) cancelPositionCheck(opening.server);
  const previous = store.getState();
  const { data, response, actor, scope } = await request(`projects/${item.id}`, 'GET', signal);
  const project = timeline(data, item.id);
  const server: NonNullable<ProjectState['server']> = { accountId: actor.id, id: item.id, clean: project, ...version(response),
    liveVisit: response.headers.get('X-Story-Live') === '1' ? Symbol() : undefined,
    watchRole: response.headers.get('X-Story-Watch') === '1',
    activity: response.headers.get('X-Story-Activity') === '1',
    mergeEdits: response.headers.get('X-Story-Merge') === '1',
    appendTakes: response.headers.get('X-Story-Append') === '1',
    editReceipts: response.headers.get('X-Story-Edits') === '1' };
  scope.throwIfAborted();
  signal.throwIfAborted();
  // A confirmed switch can outlast the outgoing save. A new local edit or
  // another open still supersedes this request, even for the same story ID.
  const current = store.getState();
  if (draftEditNumber() !== draftEdits || current.project !== previous.project ||
    (current.saving && current.server?.id === item.id)) return false;
  if (current.server !== previous.server && (!current.server || !previous.server ||
    item.id === previous.server.id || current.server.id !== previous.server.id ||
    current.server.accountId !== previous.server.accountId || current.server.role !== previous.server.role ||
    current.server.revision <= previous.server.revision)) return false;
  const local = await resumeEdits(server, scope, queuedBases, queuedTiming);
  const changed = () => scope.aborted || signal.aborted || store.getState().server !== current.server ||
    store.getState().project !== current.project || draftEditNumber() !== draftEdits;
  try {
    if (!changed() && current.server?.journal && (current.pendingEdits.length || current.deviceError || current.cleaningDevice)) {
      await current.server.journal.discard();
    }
  } catch (error) {
    local?.journal?.close();
    throw error;
  }
  if (changed()) {
    local?.journal?.close();
    // A newer action superseded the switch. Its current queue still owns
    // this tab, including any gestures made while IndexedDB was busy.
    const latest = store.getState();
    // A lost role can retire the visit during deletion. It creates
    // no new work and must not resurrect the discarded queue.
    if (latest.server?.journal === current.server?.journal && !scope.aborted &&
      (!latest.server?.liveStopped || latest.pendingEdits !== current.pendingEdits)) latest.server?.journal?.write(latest);
    scope.throwIfAborted();
    signal.throwIfAborted();
    return false;
  }
  server.journal = local?.journal;
  server.journalIssue = local?.issue;
  const restored = local?.restored;
  if (restored) {
    if (server.journal) reopened.set(server.journal, { revision: server.revision, etag: server.etag, project });
    server.clean = restored.clean;
    server.etag = restored.etag;
    server.revision = restored.revision;
  }
  pausePlayback();
  store.setState({ project: restored?.project ?? project, server, gesture: undefined, discard: undefined,
    pendingEdits: restored?.pendingEdits ?? [], playing: false, selectedClipId: undefined });
  return true;
}

export async function waitForProject(
  server: NonNullable<ProjectState['server']>, signal: AbortSignal, accessOnly = false,
) {
  const response = await accountRequest(`projects/${server.id}/live`, 'GET', undefined, signal,
    server.accountId, { projectId: server.id, since: accessOnly ? undefined : server.etag,
      watchRole: server.watchRole ? server.role : undefined });
  if (response.status === 403) return 'denied';
  if (accessOnly && response.status !== 204) invalid();
  if (response.status === 412) return 'diverged';
  if (response.status !== 200 && response.status !== 204) invalid();
  const role = response.headers.get('X-Story-Role');
  if (role !== server.role) return 'denied';
  if (response.status === 204) return 'idle';
  const next = version(response);
  // A duplicate event is harmless only if it still describes the exact
  // confirmed document. Leave playback and the live cursor alone.
  if (next.etag === server.etag) {
    if (!sameTimeline(server.clean, timeline(await response.json(), server.id))) invalid();
    return 'idle';
  }
  // A title-only story can be renamed before the first clip creates
  // revision one. Its digest changes while the revision stays at zero.
  if (next.revision < server.revision || (next.revision === server.revision && server.revision !== 0)) invalid();
  const project = timeline(await response.json(), server.id);
  return { project, server: { ...server, ...next, clean: project,
    watchRole: server.watchRole || response.headers.get('X-Story-Watch') === '1',
    mergeEdits: response.headers.get('X-Story-Merge') === '1',
    appendTakes: response.headers.get('X-Story-Append') === '1',
    activity: response.headers.get('X-Story-Activity') === '1' } };
}

export async function renameProject(item: LibraryProject, name: string, signal: AbortSignal) {
  if (!id(item.id) || item.state === 'trash' || item.role !== 'owner' || !title(name) || item.revision === null) {
    throw new Error('An Owner and title are required.');
  }
  const { server: opened, saving, saveError } = store.getState();
  if (opened?.id === item.id) {
    if (opened.position) {
      const what = opened.position.timing ? 'timing' : opened.position.setting ? 'setting' : 'position';
      throw new Error(`Choose a clip ${what} in Editor before renaming this project.`);
    }
    if (opened.placement && timelineLocked(opened)) {
      throw new Error('Resolve the placement or reopen this project before renaming it.');
    }
    if (saving) throw new Error('Wait for the save to finish before renaming this project.');
    // A refreshed library might already show a save whose reply was lost.
    // Renaming it now would remove the exact snapshot Retry needs to verify.
    if (saveError) throw new Error('Retry the unsaved changes before renaming this project.');
  }
  // A title-only story stays at revision zero even as its track names change.
  // Only carry the resulting ETag into a tab whose old tag the server checked.
  const before = opened?.accountId === account().id && opened.id === item.id &&
    opened.revision === item.revision && opened.clean.name === item.title ? opened : undefined;
  const { data, response, scope, actor } = await request(`projects/${item.id}/title`, 'POST', signal,
    { title: name.trim(), previousTitle: item.title, revision: String(item.revision) }, before?.etag);
  if (!row(data) || data.id !== item.id || data.role !== 'owner' || data.title !== name.trim()) invalid();
  const next = version(response);
  const revision = item.revision && item.title !== data.title ? item.revision + 1 : item.revision;
  if (next.role !== 'owner' || next.revision !== data.revision || next.revision !== revision) invalid();
  scope.throwIfAborted();
  signal.throwIfAborted();
  const { project, server } = store.getState();
  // Renaming the server's latest version cannot acknowledge edits from an
  // older open copy or consume a dirty change in the active editor.
  if (server && server === before && server.accountId === actor.id) {
    const clean = { ...server.clean, name: data.title };
    store.setState({ server: { ...server, ...next, clean },
      project: project === server.clean ? clean : { ...project, name: data.title } });
  }
  return data;
}

export function documentFor(project: Timeline) {
  const tracks = project.tracks.map(({ id, name, type }) => ({ id, name, type }));
  const clips = project.clips.map(({ id, trackId, audioId, label, start, offset, duration, sourceDuration,
    gain, fadeIn, fadeOut }) => ({ id, trackId, audioId, label, start, offset, duration, sourceDuration,
    gain, fadeIn, fadeOut }));
  return { schemaVersion: 1, project: { id: project.id, name: project.name, tracks, clips } };
}

export class CopyUnconfirmed extends Error {
  constructor() {
    super('Copy unconfirmed. Refresh projects and check Owned before trying again.');
  }
}

function checkCopySource(item: LibraryProject, etag?: string) {
  const actor = account();
  if (actor.kind !== 'full' || !row(item) || item.state === 'trash' ||
    (item.role !== 'owner' && !(item.role === 'editor' && item.canCopy === true))) {
    throw new Error('Check your access to this project.');
  }
  const { project, server, saving, saveError } = store.getState();
  if (server?.id !== item.id) return;
  if (actor.id !== server.accountId || server.role !== item.role || (etag && server.etag !== etag)) changed();
  if (saving || saveError || server.clean !== project) throw new Error('Save the timeline in Editor before copying.');
}

export async function copyProject(item: LibraryProject, name: string, signal: AbortSignal): Promise<LibraryProject> {
  if (!title(name.trim())) throw new Error('Enter a title of up to 160 characters.');
  checkCopySource(item);
  const path = `projects/${item.id}` as const;
  const { data, response, actor, scope } = await request(path, 'GET', signal);
  const original = timeline(data, item.id);
  const source = version(response);
  if (source.role !== item.role || source.revision !== item.revision || original.name !== item.title) changed();
  // An edit, save or account change during GET can invalidate the selection.
  scope.throwIfAborted();
  signal.throwIfAborted();
  checkCopySource(item, source.etag);
  const target = { id: newId(), title: name.trim() };
  const reply = await accountRequest(`${path}/copy`, 'POST', JSON.stringify(target), signal, actor.id,
    { ifMatch: source.etag }).catch(() => { throw new CopyUnconfirmed(); });
  if (reply.status === 401 || reply.status === 403) throw new Error('Check your access to this project.');
  if (reply.status === 409 || reply.status === 412) changed();
  if (reply.status === 400) throw new Error('Could not copy this story. Check the title and source recordings.');

  // A lost or incomplete creation receipt can still mean the copy committed.
  // Let the writer check Owned before issuing a fresh destination ID.
  try {
    const created = version(reply, 201);
    const time = reply.headers.get('X-Story-Updated-At');
    if (created.role !== 'owner' || created.revision !== 1 || !time || !/^(0|[1-9]\d*)$/.test(time) ||
      Number(time) > 8640000000000000) invalid();
    const copy = timeline(await reply.json(), target.id);
    const expected = documentFor({ ...original, id: target.id, name: target.title });
    if (JSON.stringify(documentFor(copy)) !== JSON.stringify(expected)) invalid();
    scope.throwIfAborted();
    signal.throwIfAborted();
    return { ...target, role: 'owner', updatedAt: Number(time), revision: 1 };
  } catch {
    throw new CopyUnconfirmed();
  }
}

type Retry = { sent: Timeline; onSubmit?: (sent: Timeline) => void };

// Each submitted snapshot covers a prefix of the edits. Retry already
// retains that snapshot while its outcome is unknown. Don't keep older
// projects alive or change the saved document format to track the boundary.
const submittedThrough = new WeakMap<Timeline, string>();

function sameTimeline(a: Timeline, b: Timeline) {
  return JSON.stringify(documentFor(a)) === JSON.stringify(documentFor(b));
}

// A merged receipt replaces the project object, unlike a normal save.
// Wait for the active drag or number input to commit or cancel first.
function finishGesture(signal: AbortSignal) {
  const { server } = store.getState();
  return new Promise<void>(resolve => {
    function done() {
      unsubscribe();
      signal.removeEventListener('abort', done);
      resolve();
    }
    const unsubscribe = store.subscribe(state => {
      if (!state.gesture || state.server !== server) done();
    });
    signal.addEventListener('abort', done, { once: true });
  });
}

function replay(project: Timeline, edits: readonly TimelineEdit[]): Timeline {
  if (!edits.length) return project;
  const clips = new Map(project.clips.map(clip => [clip.id, clip]));
  for (const edit of edits) {
    const clip = clips.get(edit.clipId);
    if (!clip || edit.projectId !== project.id) changed();
    const origin = queuedTiming.get(edit);
    clips.set(clip.id, applyEdit(origin ? { ...clip, ...timingOf(origin) } : clip, edit));
  }
  return { ...project, clips: [...clips.values()] };
}

// Keeping the saved value creates no receipt of our own. The next
// queued edit still needs its original tag so the writer can check every
// intervening change, including a value that changed and changed back.
const queuedBases = new WeakMap<TimelineEdit, string>();

// A merged prefix can already contain a competing cut. Replaying the
// unsent trim on those new bounds would silently change the local choice.
// Keep only the first affected gesture's original numeric placement and
// parent. The gateway still has to prove any compatible opposite edges.
const queuedTiming = new WeakMap<TimelineEdit, TimingOrigin>();

function retainTiming(
  before: Timeline, snapshot: Timeline, queue: readonly TimelineEdit[], parent: string, acknowledged?: TimelineEdit,
) {
  const pending = new Map<string, TimelineEdit>();
  const cuts = new Set<string>();
  for (const edit of queue) {
    if (!changesTiming(edit)) continue;
    if (!pending.has(edit.clipId)) pending.set(edit.clipId, edit);
    if (edit.kind !== 'move') cuts.add(edit.clipId);
  }
  if (!pending.size) return;
  const allowed = compatibleChanges(before.clips, snapshot.clips, queue);
  for (const [i, clip] of before.clips.entries()) {
    const edit = pending.get(clip.id);
    if (!edit || queuedTiming.has(edit) || sameTiming(allowed[i], snapshot.clips[i])) continue;
    // A standalone move carries its start, but a following cut on
    // either edge still needs the duration before the peer trimmed.
    if (edit.kind === 'move' && !cuts.has(clip.id) && clip.offset === snapshot.clips[i].offset) continue;
    queuedTiming.set(edit, timingOf(clip));
    // A local move has already established the trim's starting point.
    // Its own receipt must be in the parent chain for the comparison.
    if (acknowledged?.clipId === edit.clipId && changesTiming(acknowledged)) continue;
    if (!queuedBases.has(edit) && edit.baseRevision <= parseVersion(parent).revision) queuedBases.set(edit, parent);
  }
}

// A gesture made while a replacement is in flight depends on that
// replacement. An older queued parent between them skips its receipt.
function retainOrderedParent(edit: TimelineEdit, rest: readonly TimelineEdit[], receipt: string) {
  if (!rest.length || !queuedBases.has(rest[0])) return;
  const next = rest.find(e => {
    if (e.clipId !== edit.clipId) return false;
    if (e.kind === edit.kind) return true;
    // As in timeline_edits.independent, only a move and an end trim
    // commute. A left trim or full timing choice depends on both.
    return changesTiming(edit) && changesTiming(e) &&
      (edit.kind === 'trimStart' || edit.kind === 'timing' || e.kind === 'trimStart' || e.kind === 'timing');
  });
  if (next && !queuedBases.has(next)) queuedBases.set(next, receipt);
}

// A move and a right trim can have separate parents after a choice.
// The next left trim depends on both. Only two adjacent local receipts
// prove its starting geometry. A gap still needs the gateway comparison.
function joinLocalCuts(
  server: NonNullable<ProjectState['server']>, edit: TimelineEdit, rest: TimelineEdit[], clean: Timeline,
  receipt: ReturnType<typeof parseVersion>,
) {
  if ((edit.kind !== 'trimEnd' && edit.kind !== 'move') || receipt.revision !== server.revision + 1) return;
  const index = rest.findIndex(e => e.clipId === edit.clipId && changesTiming(e));
  const left = rest[index];
  if (left?.kind !== 'trimStart' || edit.baseRevision >= left.baseRevision || left.baseRevision + 1 !== server.revision ||
    !queuedBases.has(edit) || queuedBases.get(left) !== server.etag || queuedTiming.has(left)) return;
  const clip = clean.clips.find(c => c.id === left.clipId);
  if (!clip || clip.offset !== left.before || (edit.kind === 'move' ? clip.start : clip.duration) !== edit.after) return;
  // The left gesture has never been sent. Journal its complete placement
  // with a fresh ID before the next POST, just like a verified edge merge.
  rest[index] = { ...left, editId: newId(), kind: 'timing', baseRevision: receipt.revision,
    before: timingOf(clip), after: timingOf(applyEdit(clip, left)) };
  // A queued control or a later rename can advance the displayed story
  // without changing the receipt that proved this exact placement.
  queuedBases.set(rest[index], receipt.etag);
}

function applyPosition(server: NonNullable<ProjectState['server']>, choice: PositionChoice, useMine: boolean) {
  const { snapshot, etag, revision, clipId } = choice;
  const { project, pendingEdits } = store.getState();
  // Only the displayed value is resolved, including subsequent edits to it.
  const local = project.clips.find(c => c.id === clipId);
  if (!local) changed();
  const first = pendingEdits[0];
  const endOnly = choice.timing && choice.durationOnly;
  const queue = pendingEdits.filter(e => e.clipId !== clipId ||
    (choice.timing ? !changesTiming(e) || (endOnly && e.kind === 'move') : e.kind !== (choice.setting ?? 'move')));
  const parent = queuedBases.get(first) ?? server.etag;
  retainTiming(server.clean, snapshot, queue, parent);
  // A move choice settles the start alone. A competing right cut
  // can be in this comparison or in an earlier merged receipt.
  if (first.kind === 'move' && !choice.timing) {
    const trim = queue.find(e => e.clipId === clipId && changesTiming(e));
    if (trim?.kind === 'trimEnd' && trim.baseRevision < revision) {
      const origin = queuedTiming.get(first) ?? queuedTiming.get(trim);
      if (origin) {
        queuedTiming.set(trim, { ...origin, start: useMine ? choice.mine : choice.saved,
          comparisonStart: origin.comparisonStart ?? origin.start });
        if (!queuedBases.has(trim) && trim.baseRevision <= parseVersion(parent).revision) queuedBases.set(trim, parent);
      }
    }
  }
  // A replacement starts at the saved version. Its parent can include
  // a different device's edits under the same account. Don't attribute
  // those to this queue, even when a control changed and changed back.
  if (queue.length && queue[0].baseRevision <= parseVersion(parent).revision && !queuedBases.has(queue[0])) {
    queuedBases.set(queue[0], parent);
  }
  if (useMine) {
    const key = { projectId: server.id, clipId, editId: newId(), baseRevision: revision };
    if (choice.timing && endOnly) {
      queue.unshift({ ...key, kind: 'trimEnd', before: choice.saved.duration, after: choice.mine.duration });
    } else {
      queue.unshift(choice.timing
        ? { ...key, kind: 'timing', before: choice.saved, after: choice.mine }
        : { ...key, kind: choice.setting ?? 'move', before: choice.saved, after: choice.mine });
    }
  }
  const working = replay(snapshot, queue);
  pausePlayback();
  if (store.getState().server !== server || store.getState().project !== project) return;
  store.setState({ server: { ...server, position: undefined, clean: snapshot, etag, revision },
    project: working, pendingEdits: queue, playing: false });
}

export async function choosePosition(choice: PositionChoice, use: 'mine' | 'saved') {
  const { server, project } = store.getState();
  if (!server || server.liveStopped || server.role === 'viewer' || server.position !== choice || choice.checking ||
    server.accountId !== account().id) return;
  const scope = accountSignal();
  // Claim before the read. Even a double click can only authorize one change.
  const checking = { ...server, position: { ...choice, checking: true, error: undefined } };
  store.setState({ server: checking });
  const active = () => !scope.aborted && store.getState().server === checking && store.getState().project === project;
  try {
    const { data, response } = await request(`projects/${server.id}`, 'GET', scope);
    if (!active()) return;
    const next = version(response);
    const received = timeline(data, server.id);
    if (response.headers.has('Content-Range') || response.headers.has('X-Story-Conflict') ||
      next.role !== server.role || next.revision < choice.revision) changed();
    if (next.revision > choice.revision) {
      // An old click must never approve an unseen value. Ask the writer
      // to check the original edit against the full intervening history again.
      store.setState({ server: { ...server, position: undefined } });
      return;
    }
    if (next.etag !== choice.etag || !sameTimeline(received, choice.snapshot)) changed();
    applyPosition(checking, choice, use === 'mine');
  } catch {
    if (active()) store.setState({ server: { ...server, position: { ...choice,
      error: 'Could not confirm the saved clip. Check your connection and editing access, then choose again.' } } });
  }
}

// The gateway proves the submitted gesture, not the unsent suffix.
// Confirm unexpected overlapping changes with a separate read before
// replaying local intent. A proven historical receipt may have since
// been superseded even on the same field. A current receipt may not.
async function confirmOverlap(
  state: ProjectState, allowed: Timeline, snapshot: Timeline, next: ReturnType<typeof version>, signal: AbortSignal,
  historical = false,
) {
  const { server, pendingEdits } = state;
  if (!server) changed();
  const clips = compatibleChanges(allowed.clips, snapshot.clips, historical ? [] : [pendingEdits[0]]);
  if (!sameTimeline(snapshot, { ...allowed, clips })) changed();
  const { data, response } = await request(`projects/${server.id}`, 'GET', signal);
  const current = version(response);
  const latest = store.getState();
  if (latest.server !== server || latest.project !== state.project || latest.pendingEdits !== pendingEdits ||
    latest.gesture || response.headers.has('Content-Range') || response.headers.has('X-Story-Conflict') ||
    current.etag !== next.etag || current.role !== next.role || !sameTimeline(snapshot, timeline(data, server.id))) changed();
}

async function comparePosition(
  state: ProjectState, snapshot: Timeline, next: ReturnType<typeof version>, marker: string, signal: AbortSignal,
) {
  const { server, project, pendingEdits } = state;
  const edit = pendingEdits[0];
  if (!server) changed();
  const { clipId } = edit;
  const clean = server.clean;
  const source = clean.clips.find(c => c.id === clipId);
  const local = project.clips.find(c => c.id === clipId);
  const remote = snapshot.clips.find(c => c.id === clipId);
  if (!source || !local || !remote) changed();
  // A position choice does not advance the right trim's parent. Check
  // both legs of a timing reset against the gesture's actual origin.
  const origin = queuedTiming.get(edit);
  const base = origin ? { ...source, ...timingOf(origin), start: origin.comparisonStart ?? origin.start } : source;
  const details = { clipId, label: local.label || 'Untitled clip',
    etag: next.etag, revision: next.revision, snapshot };
  let disputed: Partial<Clip>;
  let choice: PositionChoice;
  if (marker === 'setting' || marker === 'setting-return') {
    const setting = edit.kind;
    if (setting !== 'gain' && setting !== 'fadeIn' && setting !== 'fadeOut') changed();
    const mine = local[setting];
    const saved = remote[setting];
    // A previous merge may have brought in this value after the
    // gesture began. The gateway checks the earlier before value.
    // The original value can also be an intentional later reset. It
    // requires a proved round trip and a fresh comparison, never a write.
    const returned = marker === 'setting-return';
    if (mine === undefined || saved === undefined || returned !== (saved === edit.before) ||
      (returned && next.revision - edit.baseRevision < 2) ||
      (edit.baseRevision === server.revision && base[setting] !== edit.before)) changed();
    disputed = { [setting]: saved };
    choice = { ...details, setting, saved, mine };
  } else {
    const returned = marker === 'move-return' || marker === 'timing-return';
    const position = marker === 'move' || marker === 'move-return' ||
      (marker === 'timing-return' && edit.kind === 'move');
    if (!changesTiming(edit) || (returned && next.revision - edit.baseRevision < 2)) changed();
    if (marker === 'timing-return' && !sameTiming(base, remote)) changed();
    if (!returned && sameTiming(base, remote) &&
      !(marker === 'move' && edit.baseRevision < server.revision)) changed();
    const coupled = pendingEdits.some(e => e.clipId === clipId && e.kind === 'trimStart');
    if (position && (edit.kind !== 'move' || returned !== (remote.start === edit.before) ||
      remote.offset !== base.offset)) changed();
    // A following left trim also moves the start. A position-only
    // replacement would replay the displacement a second time.
    if (position && !coupled) {
      disputed = { start: remote.start };
      choice = { ...details, mine: local.start, saved: remote.start };
    } else {
      // Two end trims can disagree about duration after a separate move.
      // Neither right handle has authority to put the clip back where it was.
      const right = rightTrimGroup(edit, laterTiming(pendingEdits, edit), base, remote);
      const mine = right?.mine ?? timingOf(local);
      choice = { ...details, timing: true, durationOnly: !!right, mine, saved: timingOf(remote) };
      disputed = choice.saved;
    }
  }
  // Validate every field outside the dispute, including the recording.
  const allowed = compatibleChanges(clean.clips, snapshot.clips, pendingEdits)
    .map(c => c.id === clipId ? { ...c, ...disputed } : c);
  if (!sameTimeline(project, replay(clean, pendingEdits))) changed();
  const compared = { ...clean, name: snapshot.name, clips: allowed };
  if (!sameTimeline(snapshot, compared)) {
    await confirmOverlap(state, compared, snapshot, next, signal);
  }
  if (choice.timing && marker === 'edges') {
    // Settle the final cut, including every later drag on that clip.
    const joint = combineTiming(base, edit, laterTiming(pendingEdits, edit), remote);
    if (joint) {
      return applyPosition(server, { ...choice, mine: joint }, !sameTiming(joint, remote));
    }
  }
  if (choice.timing ? sameTiming(choice.mine, choice.saved) : choice.mine === choice.saved) {
    return applyPosition(server, choice, false);
  }
  pausePlayback();
  if (store.getState().server !== server || store.getState().project !== project) return;
  store.setState({ server: { ...server, position: choice }, playing: false });
}

export async function saveProject(signal: AbortSignal, retry?: Retry): Promise<void> {
  const { project, server, pendingEdits } = store.getState();
  if (server?.position) return;
  if (!server || server.liveStopped || server.journalIssue === 'unavailable' ||
    server.accountId !== account().id || server.role === 'viewer' ||
    project.id !== server.id ||
    (retry && retry.sent.id !== server.id)) {
    throw new Error('You need editing access to save.');
  }
  const scope = accountSignal();
  function active() {
    scope.throwIfAborted();
    signal.throwIfAborted();
    return store.getState().server === server;
  }
  const acknowledge = (clean: Timeline, next: ReturnType<typeof version>) => {
    const last = submittedThrough.get(clean);
    store.setState(state => {
      const count = state.pendingEdits.findIndex(edit => edit.editId === last) + 1;
      return {
        server: { ...server, ...next, clean },
        pendingEdits: count ? state.pendingEdits.slice(count) : state.pendingEdits,
      };
    });
  };
  const path = `projects/${server.id}` as const;
  const edit = pendingEdits[0];
  if (server.editReceipts && edit) {
    // Send the oldest intent even on Retry. A lost reply must never turn
    // into a new ID, a blind snapshot overwrite or a later edit's ACK.
    const clip = server.clean.clips.find(c => c.id === edit.clipId);
    if (!clip || edit.projectId !== server.id) changed();
    const clips = server.clean.clips.map(c => c === clip ? applyEdit(c, edit) : c);
    const expected = { ...server.clean, clips };
    // If-Match remains strict. Only a gateway advertising merge support
    // can accept a historical edit base instead of a current precondition.
    const merge = server.mergeEdits;
    const base = queuedBases.get(edit) ?? server.etag;
    const recover = !!merge && (!!retry || edit === server.journal?.recovered);
    const { data, response } = await request(`${path}/edits`, 'POST', signal, edit,
      merge ? undefined : server.etag, server.id, merge ? base : undefined, recover);
    if (!active()) return;
    const conflict = response.status === 412;
    const next = version(response, conflict ? 412 : 200);
    if (response.headers.has('Content-Range') || (!conflict && response.headers.has('X-Story-Conflict'))) invalid();
    if (next.role !== server.role || next.revision < server.revision) changed();
    // On an exact replay the gateway can prove the original commit
    // while returning a newer story. Never infer this from a gap alone.
    const tag = response.headers.get('X-Story-Committed-ETag');
    const committed = tag === null ? undefined : parseVersion(tag);
    if (committed && (!recover || conflict || committed.revision <= server.revision ||
      committed.revision >= next.revision)) invalid();
    if (response.headers.get('X-Story-Edit-Id') !== edit.editId ||
      response.headers.get('X-Story-Edit-Revision') !== (conflict ? null : String(committed?.revision ?? next.revision)) ||
      (merge && response.headers.get('X-Story-Base') !== base)) invalid();
    const received = timeline(data, project.id);
    const opened = server.journal && reopened.get(server.journal);
    if (opened && (next.revision < opened.revision || (next.revision === opened.revision &&
      (next.etag !== opened.etag || !sameTimeline(received, opened.project))))) changed();
    // Only a gateway-verified title history can change the name. Bind
    // that proof to this snapshot, leaving all other metadata checks intact.
    const titleTag = response.headers.get('X-Story-Title-ETag');
    if (titleTag !== null && (!merge || titleTag !== next.etag ||
      next.revision <= parseVersion(base).revision + (conflict ? 0 : 1))) invalid();
    if (received.name !== server.clean.name && titleTag === null) changed();
    // An acknowledged prefix can already contain a peer's setting or
    // position. Only an exact comparison for an older queued intent can
    // reuse the same revision. A write must always advance the revision.
    if (next.revision === server.revision && (!conflict || edit.baseRevision >= server.revision ||
      next.etag !== server.etag || !sameTimeline(received, server.clean))) changed();
    const advanced = next.revision > server.revision + 1;
    if (advanced || conflict) {
      if (!merge) changed();
      const lifetime = AbortSignal.any([signal, scope]);
      while (active() && store.getState().gesture) await finishGesture(lifetime);
      if (!active()) return;
    } else if (!sameTimeline(received, expected)) invalid();
    // Even a move away and back has two distinct receipts. Equality with
    // the final snapshot alone cannot retire a later, unsent gesture.
    const state = store.getState();
    if (state.pendingEdits[0] !== edit) changed();
    if (conflict) return comparePosition(state, received, next, response.headers.get('X-Story-Conflict')!, signal);
    const rest = state.pendingEdits.slice(1);
    // A gain receipt can include a peer's right cut before our move.
    // Validate the receipt against the saved clip, but pass the moved
    // local bounds to the first remaining cut before checkpointing.
    const priorCut = queuedTiming.has(edit);
    const local = priorCut ? replay(server.clean, [edit]) : expected;
    if (advanced && !sameTimeline(replay(local, rest), state.project)) changed();
    if (!priorCut) joinLocalCuts(server, edit, rest, expected, committed ?? next);
    const acceptStep = (receipt: ReturnType<typeof parseVersion>) => {
      retainOrderedParent(edit, rest, receipt.etag);
      if (priorCut) retainTiming(local, expected, rest, base, edit);
      const clean = !rest.length && sameTimeline(state.project, expected) ? state.project : expected;
      store.setState({ server: { ...server, ...receipt, clean }, pendingEdits: rest });
    };
    if (advanced) {
      // The receipt must match the submitted edit. Keep queued settings
      // as independent intents with their original before values, even
      // when a peer already changed them in this merged receipt.
      const protectedEdits = committed ? rest : [edit, ...rest.filter(changesTiming)];
      const allowed = { ...expected, name: received.name,
        clips: compatibleChanges(expected.clips, received.clips, protectedEdits) };
      if (!sameTimeline(received, allowed)) {
        // If the first commit immediately followed our clean snapshot,
        // we know its entire body. Resume there so the next unsent edit
        // can get its own conflict check without losing either intention.
        if (!rest.length) changed();
        if (committed && committed.revision === server.revision + 1) {
          if (!sameTimeline(received, { ...allowed, clips: compatibleChanges(expected.clips, received.clips, []) })) changed();
          return acceptStep(committed);
        }
        await confirmOverlap(state, allowed, received, next, signal, !!committed);
      }
      retainOrderedParent(edit, rest, committed?.etag ?? next.etag);
      retainTiming(local, received, rest, base, edit);
      const working = replay(received, rest);
      pausePlayback();
      if (!active()) return;
      if (store.getState().project !== state.project) changed();
      // Another device on this account can have changed a field and
      // changed it back. Check the next edit from our actual receipt.
      if (committed && rest.length && !queuedBases.has(rest[0])) queuedBases.set(rest[0], committed.etag);
      store.setState({ server: { ...server, ...next, clean: received },
        project: working, pendingEdits: rest, playing: false });
      return;
    }
    return acceptStep(next);
  }
  if (retry) {
    // A lost reply may hide a successful write. Only an explicit retry
    // checks for that snapshot, never a newer edit that happens to be local.
    const { data, response } = await request(path, 'GET', signal);
    if (!active()) return;
    const remote = version(response);
    if (remote.role !== server.role) changed();
    const body = JSON.stringify(documentFor(timeline(data, server.id)));
    if (remote.revision === server.revision + 1 && body === JSON.stringify(documentFor(retry.sent))) {
      acknowledge(retry.sent, remote);
      return;
    }
    if (remote.etag !== server.etag || body !== JSON.stringify(documentFor(server.clean))) changed();
    retry.onSubmit?.(project);
    if (!active()) return;
  }
  const sent = documentFor(project);
  const last = pendingEdits.at(-1);
  if (last) submittedThrough.set(project, last.editId);
  const { response, data } = await request(path, 'PUT', signal, sent, server.etag);
  const next = version(response);
  if (JSON.stringify(documentFor(timeline(data, project.id))) !== JSON.stringify(sent)) invalid();
  if (next.role !== server.role || next.revision !== server.revision + 1) invalid();
  if (active()) acknowledge(project, next);
}

// Appends use the first track of their kind and the furthest audible end.
// Sorting the timeline or pushing existing clips apart would destroy mixes.
function validAppends(project: Timeline, added: Clip[]) {
  const first = new Map<Track['type'], string>();
  for (const track of project.tracks) if (!first.has(track.type)) first.set(track.type, track.id);
  const ends = new Map<string, number>(Array.from(first.values(), id => [id, 0] as const));
  const sources = new Set(project.clips.map(c => c.audioId));
  for (const c of project.clips) {
    const end = ends.get(c.trackId);
    if (end !== undefined) ends.set(c.trackId, Math.max(end, c.start + c.duration));
  }
  for (const c of added) {
    if (sources.has(c.audioId) || c.start !== ends.get(c.trackId) || c.start + c.duration <= c.start ||
      c.offset !== 0 || c.duration !== c.sourceDuration || c.gain !== 1 || c.fadeIn !== 0 || c.fadeOut !== 0) return false;
    sources.add(c.audioId);
    ends.set(c.trackId, c.start + c.duration);
  }
  return true;
}

export async function placeTake(
  projectId: string, author: string, take: Take, visit: AbortSignal, retry = false,
) {
  const { project, server, saving, saveError } = store.getState();
  if (visit.aborted || typeof currentSession !== 'object' || currentSession.id !== author ||
    !server || server.liveStopped || server.accountId !== author || server.id !== projectId || project.id !== projectId ||
    !id(projectId) || !id(take.audioId) || server.role === 'viewer' || saving || saveError ||
    project !== server.clean || project.clips.some(c => c.audioId === take.audioId)) return;
  if (retry) {
    if (server.placement?.phase !== 'retry' || server.placement.take !== take) return;
  } else if (timelineLocked(server)) return;
  const track = project.tracks.find(t => t.type === (take.kind === 'speech' ? 'voice' : take.kind));
  if (!track) return;

  // Claim synchronously, before a second click or a timeline autosave can
  // start another write against the same ETag. Drafts have their own writer.
  const signal = AbortSignal.any([visit, accountSignal()]);
  const pending = { ...server, placement: { take, phase: 'pending' } as const };
  store.setState({ server: pending });
  pausePlayback();
  function report(phase: Placement['phase']) {
    if (store.getState().server === pending) store.setState({ server: { ...pending, placement: { take, phase } } });
  }
  try {
    const condition = server.appendTakes ? { editBase: server.etag } : { ifMatch: server.etag };
    const response = await accountRequest(`projects/${projectId}/takes/${take.audioId}/place`, 'POST', '{}',
      signal, author, { projectId, ...condition });
    if (response.status === 401 || response.status === 403) return report('denied');
    if (response.status === 409 || response.status === 412) return report('changed');
    if (response.status === 400 || response.status === 404) return report('failed');
    if (response.status !== 200) return report('retry');

    const next = version(response);
    const saved = timeline(await response.json(), projectId);
    const current = store.getState();
    if (signal.aborted || current.server !== pending || current.project !== project ||
      next.role !== server.role) return report('changed');
    const added = saved.clips.slice(project.clips.length);
    const mine = added.find(c => c.audioId === take.audioId);
    // Only a lost reply can have later placements after this one. A
    // legacy gateway still has to return a single exact append.
    if (!mine || mine.trackId !== track.id || mine.duration !== take.duration ||
      (!retry && mine !== added.at(-1)) || added.length !== next.revision - server.revision ||
      !sameTimeline(project, { ...saved, clips: saved.clips.slice(0, project.clips.length) }) ||
      !validAppends(project, added)) return report('changed');
    if (server.appendTakes) {
      if (response.headers.get('X-Story-Base') !== server.etag ||
        response.headers.get('X-Story-Clip-Id') !== mine.id) return report('changed');
    } else if (added.length !== 1) return report('changed');
    // Track identity scopes private drafts. Replacing the whole timeline
    // would discard words typed while the placement was in flight.
    const clean = { ...project, clips: [...project.clips, ...added] };
    store.setState({ project: clean, server: { ...server, ...next, clean, placement: { take, phase: 'done' } } });
  } catch {
    report(signal.aborted ? 'changed' : 'retry');
  }
}

export async function projectAudio(projectId: string, audioId: string, signal?: AbortSignal) {
  const scope = accountSignal();
  const server = store.getState().server;
  if (!server || server.liveStopped || server.accountId !== account().id || server.id !== projectId || !id(audioId)) {
    throw new RecordingError('access');
  }
  const response = await accountRequest(`audio/${audioId}`, 'GET', undefined, signal, server.accountId, { projectId });
  if (response.status === 401 || response.status === 403) throw new RecordingError('access');
  if (response.status === 422 || response.status === 206) throw new RecordingError('damaged');
  if (response.status !== 200) throw new RecordingError('unavailable');
  const blob = await response.blob();
  if (!blob.size || !['audio/wav', 'audio/mpeg'].includes(blob.type.split(';')[0])) {
    throw new RecordingError('damaged');
  }
  // Older projects acquire a digest on their next verified save. Check the
  // bytes we actually received before handing them to a permissive decoder.
  const expected = response.headers.get('X-Story-Audio-SHA256');
  if (expected !== null) {
    if (!/^[a-f0-9]{64}$/.test(expected)) throw new RecordingError('damaged');
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    const actual = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    if (actual !== expected) throw new RecordingError('damaged');
  }
  scope.throwIfAborted();
  signal?.throwIfAborted();
  const current = store.getState().server;
  if (!current || current.liveStopped || current.liveVisit !== server.liveVisit ||
    current.id !== projectId || current.role !== server.role || current.accountId !== server.accountId) {
    throw new RecordingError('access');
  }
  return blob;
}

// An open editor can outlive the library visit. Stop it on the confirmed
// transition even if the subsequent refresh never returns.
function stopTrashedProject(accountId: string, id: string) {
  const { server } = store.getState();
  if (server?.accountId !== accountId || server.id !== id || server.liveStopped) return;
  pausePlayback();
  if (store.getState().server === server) {
    store.setState({ server: { ...server, liveStopped: 'denied' }, playing: false, gesture: undefined });
  }
}

export async function changeLifecycle(item: LibraryProject, action: LifecycleAction, signal: AbortSignal) {
  const actor = account();
  const previous = item.stateVersion ?? 0;
  const before = item.state ?? 'active';
  const allowed = action === 'trash' ? before !== 'trash' :
    action === 'restore' ? before === 'trash' : action === 'archive' ? before === 'active' : before === 'archived';
  if (!allowed || actor.kind !== 'full' || item.role !== 'owner' || !currentRow(item, actor.id)?.lifecycle) changed();
  const state: State = action === 'archive' ? 'archived' : action === 'trash' ? 'trash' : 'active';
  const scope = accountSignal();
  signal.throwIfAborted();
  if (action === 'trash') {
    // A lost reply can still mean the change committed. Retire readiness,
    // never the packages or the device's pending edits, before sending.
    beginLibraryCheck(newId());
    lockDownloads();
  }
  const uncertain = () => new Error('Project change unconfirmed. Refresh Projects and check before trying again.');
  const response = await accountRequest(`projects/${item.id}/lifecycle`, 'POST',
    JSON.stringify({ action, stateVersion: String(previous) }), signal, actor.id, { projectId: item.id })
    .catch(() => { throw uncertain(); });
  if (response.status === 409) changed();
  if (response.status === 401 || response.status === 403) throw new Error('Check your access to this project.');
  if (response.status !== 200 || response.headers.get('X-Story-Lifecycle') !== '1' ||
    response.headers.has('Content-Range') ||
    !response.headers.get('Cache-Control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store')) throw uncertain();
  const result: unknown = await response.json().catch(() => { throw uncertain(); });
  scope.throwIfAborted();
  signal.throwIfAborted();
  if (!record(result) || result.id !== item.id || result.state !== state ||
    result.stateVersion !== previous + 1) throw uncertain();
  if (state === 'trash') stopTrashedProject(actor.id, item.id);
  return { state, stateVersion: previous + 1 };
}

// A confirmation is valid for one visit to the exact Trash row. Check
// again after the native dialog, before clearing the one-use proof.
export function checkPurge(item: LibraryProject) {
  const actor = account();
  const proof = currentRow(item, actor.id);
  if (actor.kind !== 'full' || item.role !== 'owner' || item.state !== 'trash' || !item.stateVersion ||
    !proof?.purge || proof.title !== item.title || !navigator.onLine) changed();
  const { server, project, saving, saveError, gesture, pendingEdits } = store.getState();
  if (server?.accountId !== actor.id || server.id !== item.id) return;
  if (server.clean !== project || saving || saveError || gesture || pendingEdits.length || hasPendingDrafts() ||
    server.restoring || server.position || server.placement?.phase === 'pending' || server.placement?.phase === 'retry') {
    throw new Error('This project has unsaved changes. Restore it and check pending edits before permanent deletion.');
  }
}

export async function purgeProject(item: LibraryProject, signal: AbortSignal) {
  signal.throwIfAborted();
  checkPurge(item);
  const actor = account();
  const scope = accountSignal();
  confirmations.delete(item);
  const uncertain = () => new Error('Deletion unconfirmed. Refresh Projects and check Trash before trying again.');
  const response = await accountRequest(`projects/${item.id}/purge`, 'POST', JSON.stringify({
    stateVersion: String(item.stateVersion), confirmation: 'delete-project-and-named-versions',
  }), signal, actor.id, { projectId: item.id }).catch(() => { throw uncertain(); });
  scope.throwIfAborted();
  if (signal.aborted) throw uncertain();
  if (response.status === 409) changed();
  if (response.status === 401 || response.status === 403) throw new Error('Check your access to this project.');
  if (response.status !== 204 || response.headers.has('Content-Range') ||
    response.headers.get('X-Story-Purge') !== '1' || response.headers.get('X-Story-Project') !== item.id ||
    !response.headers.get('Cache-Control')?.split(',').some(s => s.trim().toLowerCase() === 'no-store')) throw uncertain();
  // A 204 may expose either a null body or an empty readable stream.
  const bytes = await response.arrayBuffer().catch(() => { throw uncertain(); });
  scope.throwIfAborted();
  if (signal.aborted || bytes.byteLength !== 0) throw uncertain();
  const ids = deleted.get(scope) ?? new Set<string>();
  ids.add(item.id);
  deleted.set(scope, ids);
}
