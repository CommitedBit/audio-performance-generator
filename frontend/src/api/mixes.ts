import { accountRequest, currentSession } from './accounts';
import { parseVersion } from './library';

export type MixScope = { accountId: string; id: string; signal: AbortSignal };
type Version = ReturnType<typeof parseVersion>;
export type Approval = Version & { tag: string };
export type Preview = Version & { preview: string; sha256: string; blob: Blob };
export class MixError extends Error {}

const digest = /^[a-f0-9]{64}$/;

async function request(
  { accountId, id, signal }: MixScope, action: 'approval' | 'preview' | 'approve' | 'withdraw' | 'listen' | 'listen/status',
  ifMatch?: string, mix?: Preview,
) {
  signal.throwIfAborted();
  if (!/^[\w-]{1,64}$/.test(id) || typeof currentSession !== 'object' || currentSession.id !== accountId) {
    throw new MixError('access');
  }
  const method = action === 'preview' || action === 'approve' || action === 'withdraw' ? 'POST' : 'GET';
  const response = await accountRequest(`projects/${id}/mix/${action}`, method,
    undefined, signal, accountId, { projectId: id, ifMatch, mix });
  signal.throwIfAborted();
  if (response.status === 404 && action === 'listen') throw new MixError('missing');
  if ([401, 403, 404].includes(response.status)) throw new MixError('access');
  if (response.status === 409) throw new MixError(action === 'listen' ? 'changed' : 'expired');
  if (response.status === 412) throw new MixError('changed');
  if (response.status !== 200) throw new MixError('unavailable');
  return response;
}

// Even approving the very same WAV a second time creates a new publication.
// A timeline ETag or content digest cannot identify what the user saw.
function approval(response: Response, version: string): Approval {
  const tag = response.headers.get('X-Story-Approval-Tag');
  if (!tag || !/^"mix-[a-f0-9]{64}"$/.test(tag)) throw new MixError('unavailable');
  return { ...parseVersion(version), tag };
}

function unapproved(response: Response) {
  if (response.headers.has('X-Story-Approval-Tag')) throw new MixError('unavailable');
  return null;
}

async function receipt(response: Response, signal: AbortSignal) {
  const { approved } = await response.json();
  signal.throwIfAborted();
  if (approved === null) return unapproved(response);
  if (typeof approved?.version !== 'string' || typeof approved.sha256 !== 'string' || !digest.test(approved.sha256)) {
    throw new MixError('unavailable');
  }
  return { ...approval(response, approved.version), sha256: approved.sha256 as string };
}

export async function mixStatus(scope: MixScope) {
  return receipt(await request(scope, 'approval'), scope.signal);
}

export async function previewMix(scope: MixScope, etag: string) {
  const version = parseVersion(etag);
  const response = await request(scope, 'preview', etag);
  const headers = response.headers;
  const sha256 = headers.get('X-Story-Mix-SHA256');
  const preview = headers.get('X-Story-Mix-Preview');
  const shared = headers.get('X-Story-Approved-Version');
  if (headers.get('X-Story-Version') !== etag || !sha256 || !digest.test(sha256) ||
    !preview || !/^[a-f0-9]{32}$/.test(preview) || headers.has('Content-Range')) {
    throw new MixError('unavailable');
  }
  const blob = await response.blob();
  scope.signal.throwIfAborted();
  if (blob.size <= 44 || blob.type.split(';')[0] !== 'audio/wav') throw new MixError('unavailable');
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  scope.signal.throwIfAborted();
  if (Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('') !== sha256) {
    throw new MixError('unavailable');
  }
  return { approved: shared === null ? unapproved(response) : approval(response, shared),
    audio: { ...version, preview, sha256, blob } };
}

export async function approveMix(scope: MixScope, preview: Preview) {
  // Only the verified preview carries this tuple. The live timeline can be a newer revision.
  const response = await request(scope, 'approve', preview.etag, preview);
  const approved = await receipt(response, scope.signal);
  if (approved?.etag !== preview.etag || approved.sha256 !== preview.sha256) throw new MixError('unavailable');
  return approved;
}

export async function withdrawMix(scope: MixScope, current: Approval) {
  const response = await request(scope, 'withdraw', current.tag);
  if (await receipt(response, scope.signal) !== null) throw new MixError('unavailable');
}

export function isPublishedMix(value: unknown): value is { sha256: string } {
  return !!value && typeof value === 'object' && Object.keys(value).length === 1 && 'sha256' in value &&
    typeof value.sha256 === 'string' && digest.test(value.sha256);
}

export function privateResponse(response: Response) {
  if (!response.headers.get('Cache-Control')?.split(',').some(part => part.trim().toLowerCase() === 'no-store') ||
      response.headers.has('Content-Range')) throw new MixError('unavailable');
}

export async function publishedMix(scope: MixScope) {
  const response = await request(scope, 'listen/status');
  privateResponse(response);
  const data = await response.json();
  scope.signal.throwIfAborted();
  if (!data || Object.keys(data).length !== 1 || (data.mix !== null && !isPublishedMix(data.mix))) {
    throw new MixError('unavailable');
  }
  if (!data.mix) throw new MixError('missing');
  return data.mix.sha256 as string;
}

// A Listener receives the plain stereo PCM file. Extra chunks can contain
// private metadata, and a decoder may silently accept a truncated recording.
function completeWave(data: ArrayBuffer) {
  const view = new DataView(data);
  const size = data.byteLength;
  return size > 44 && size % 4 === 0 && view.getUint32(0) === 0x52494646 && // RIFF
    view.getUint32(4, true) === size - 8 && view.getUint32(8) === 0x57415645 && // WAVE
    view.getUint32(12) === 0x666d7420 && view.getUint32(16, true) === 16 && // fmt
    view.getUint16(20, true) === 1 && view.getUint16(22, true) === 2 &&
    view.getUint32(24, true) === 44100 && view.getUint32(28, true) === 176400 &&
    view.getUint16(32, true) === 4 && view.getUint16(34, true) === 16 &&
    view.getUint32(36) === 0x64617461 && view.getUint32(40, true) === size - 44; // data
}

export async function listenToMix(scope: MixScope, expected: string) {
  return checkedWave(await request(scope, 'listen'), scope.signal, expected);
}

export async function checkedWave(response: Response, signal: AbortSignal, expected: string) {
  privateResponse(response);
  if (response.headers.get('X-Story-Mix-SHA256') !== expected) throw new MixError('changed');
  const blob = await response.blob();
  signal.throwIfAborted();
  if (blob.type.split(';')[0] !== 'audio/wav') throw new MixError('unavailable');
  const data = await blob.arrayBuffer();
  if (!completeWave(data)) throw new MixError('unavailable');
  const hash = await crypto.subtle.digest('SHA-256', data);
  signal.throwIfAborted();
  if (Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('') !== expected) {
    throw new MixError('unavailable');
  }
  return blob;
}
