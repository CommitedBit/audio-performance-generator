import type { Package } from './downloads';
import { validVariants, type Variant } from './drafts';
import { documentFor, timeline } from './library';

export type SealedPackage = Package & { integrity: string };

export type RecoveryPackage = Omit<SealedPackage, 'audio'> & {
  audio: (Omit<Package['audio'][number], 'blob'> & { type: string })[];
};

// Only identify a recording after the seal has verified its clip metadata.
export class RecordingIntegrityError extends Error {
  readonly audioId: string;
  readonly label: string;

  constructor(audioId: string, label: string, cause?: unknown) {
    super('Could not verify the recording.', { cause });
    this.name = 'RecordingIntegrityError';
    this.audioId = audioId;
    this.label = label;
  }
}

function invalid(): never {
  throw new Error('Could not verify the downloaded project.');
}

function record(value: unknown, fields: number): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === fields;
}

// Unlike JSON, IndexedDB accepts sparse arrays and extra properties on them.
function list(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === value.length && keys.every((key, i) => key === String(i));
}

function text(value: string) {
  return !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value);
}

function drafts(value: unknown): Variant[] {
  if (!list(value) || !validVariants(value)) invalid();
  return value.map(item => {
    if (!record(item, 4) || !record(item.settings, 3)) invalid();
    const { id, revision, text: words, settings: { model, voice, seconds } } = item;
    if (!text(words) || !text(model) || !text(voice)) invalid();
    return { id, revision, text: words, settings: { model, voice, seconds } };
  });
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function sha(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

// Rebuild each object in a fixed order. A browser can reconstruct its keys in
// a different order, but the order of clips and draft variants matters.
function normalize<T>(value: unknown, source: (item: Record<string, unknown>, bytes: number) => T):
  Omit<Package, 'audio'> & { audio: (Omit<Package['audio'][number], 'blob'> & T)[] } {
  if (!record(value, 10)) invalid();
  const { format, accountId, projectId, role, checkedAt, revision, etag, document, drafts: variants } = value;
  if (format !== 1 || !id(accountId) || !id(projectId) || (role !== 'owner' && role !== 'editor') ||
      typeof checkedAt !== 'number' || !Number.isSafeInteger(checkedAt) || checkedAt <= 0 || checkedAt > 8640000000000000 ||
      typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
      typeof etag !== 'string' || !/^"\d+-[a-f0-9]{64}"$/.test(etag) || !etag.startsWith('"' + revision + '-') ||
      !record(variants, 3) || !list(value.audio) || !record(document, 2) || !record(document.project, 4) ||
      !list(document.project.tracks) || !list(document.project.clips)) invalid();

  const project = timeline(document, projectId);
  if (!text(project.name) || project.tracks.some(t => !text(t.name) || [...t.name].length > 80) ||
      project.clips.some(c => !text(c.label!)) || (revision === 0 && project.clips.length)) invalid();
  const required = new Map(project.clips.map(c => [c.audioId, c.sourceDuration]));
  const audio = value.audio.map(item => {
    if (!record(item, 5)) invalid();
    const { audioId, bytes, duration, sha256 } = item;
    if (!id(audioId) || typeof duration !== 'number' || required.get(audioId) !== duration ||
        typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0 || !sha(sha256)) invalid();
    required.delete(audioId);
    return { audioId, bytes, duration, sha256, ...source(item, bytes) };
  });
  if (required.size) invalid();
  return { format, accountId, projectId, role, checkedAt, revision, etag, document: documentFor(project),
    drafts: { voice: drafts(variants.voice), music: drafts(variants.music), sfx: drafts(variants.sfx) }, audio };
}

async function hash(data: ArrayBuffer, signal: AbortSignal) {
  signal.throwIfAborted();
  const digest = await crypto.subtle.digest('SHA-256', data);
  signal.throwIfAborted();
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

function mediaType(type: unknown): string {
  if (typeof type !== 'string' || !['audio/wav', 'audio/mpeg'].includes(type.split(';')[0])) invalid();
  return type;
}

function describe(snapshot: Package) {
  return { ...snapshot, audio: snapshot.audio.map(({ blob, ...file }) => ({ ...file, type: blob.type })) };
}

// Keep the original snapshot in the same transaction as the pending work.
// This copy has no files and cannot be opened as an offline download.
export function normalizeRecovery(value: unknown): RecoveryPackage {
  if (!record(value, 11) || !sha(value.integrity)) invalid();
  const { integrity, ...data } = value;
  return { ...normalize(data, item => ({ type: mediaType(item.type) })), integrity };
}

export function recoveryPackage(snapshot: SealedPackage) {
  return normalizeRecovery(describe(snapshot));
}

export async function verifyRecovery(
  value: unknown, accountId: string, projectId: string, signal: AbortSignal,
): Promise<RecoveryPackage> {
  signal.throwIfAborted();
  const snapshot = normalizeRecovery(value);
  const { integrity, ...data } = snapshot;
  if (data.accountId !== accountId || data.projectId !== projectId ||
      await hash(new TextEncoder().encode(JSON.stringify(data)).buffer, signal) !== integrity) invalid();
  return snapshot;
}

export async function verifyRecording(file: Package['audio'][number], signal: AbortSignal) {
  signal.throwIfAborted();
  const bytes = await file.blob.arrayBuffer();
  if (bytes.byteLength !== file.bytes || await hash(bytes, signal) !== file.sha256) invalid();
  return bytes;
}

// Transfer already verified each full source. Bind those digests and lengths
// to the complete snapshot without copying all the recordings into memory.
export async function sealPackage(value: Package, signal: AbortSignal): Promise<SealedPackage> {
  signal.throwIfAborted();
  const snapshot = normalize(value, ({ blob }, bytes) => {
    if (!(blob instanceof Blob) || blob.size !== bytes) invalid();
    mediaType(blob.type);
    return { blob };
  });
  const metadata = JSON.stringify(describe(snapshot));
  const integrity = await hash(new TextEncoder().encode(metadata).buffer, signal);
  signal.throwIfAborted();
  return { ...snapshot, integrity };
}

export async function verifyPackage(
  value: unknown, accountId: string, projectId: string, signal: AbortSignal,
): Promise<SealedPackage> {
  signal.throwIfAborted();
  if (!record(value, 11) || value.accountId !== accountId || value.projectId !== projectId ||
      !sha(value.integrity)) invalid();
  const { integrity, ...data } = value;
  const snapshot = await sealPackage(data as Package, signal);
  if (snapshot.integrity !== integrity) invalid();
  for (const file of snapshot.audio) {
    signal.throwIfAborted();
    try {
      await verifyRecording(file, signal);
    } catch (cause) {
      signal.throwIfAborted();
      const clip = snapshot.document.project.clips.find(c => c.audioId === file.audioId);
      throw new RecordingIntegrityError(file.audioId, clip?.label ?? '', cause);
    }
  }
  signal.throwIfAborted();
  return snapshot;
}
