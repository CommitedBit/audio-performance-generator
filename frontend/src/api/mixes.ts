import { accountRequest, currentSession } from './accounts';
import { parseVersion } from './library';

export type MixScope = { accountId: string; id: string; signal: AbortSignal };
type Version = ReturnType<typeof parseVersion>;
export type Preview = Version & { preview: string; sha256: string; blob: Blob };
export class MixError extends Error {}

const digest = /^[a-f0-9]{64}$/;

async function request(
  { accountId, id, signal }: MixScope, action: 'approval' | 'preview' | 'approve',
  ifMatch?: string, mix?: Preview,
) {
  signal.throwIfAborted();
  if (!/^[\w-]{1,64}$/.test(id) || typeof currentSession !== 'object' || currentSession.id !== accountId) {
    throw new MixError('access');
  }
  const response = await accountRequest(`projects/${id}/mix/${action}`, action === 'approval' ? 'GET' : 'POST',
    undefined, signal, accountId, { projectId: id, ifMatch, mix });
  signal.throwIfAborted();
  if ([401, 403, 404].includes(response.status)) throw new MixError('access');
  if (response.status === 409) throw new MixError('expired');
  if (response.status === 412) throw new MixError('changed');
  if (response.status !== 200) throw new MixError('unavailable');
  return response;
}

async function receipt(response: Response, signal: AbortSignal) {
  const { approved } = await response.json();
  signal.throwIfAborted();
  if (approved === null) return null;
  if (typeof approved?.version !== 'string' || typeof approved.sha256 !== 'string' || !digest.test(approved.sha256)) {
    throw new MixError('unavailable');
  }
  return { ...parseVersion(approved.version), sha256: approved.sha256 as string };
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
  return { approved: shared === null ? null : parseVersion(shared), audio: { ...version, preview, sha256, blob } };
}

export async function approveMix(scope: MixScope, preview: Preview) {
  // Only the verified preview carries this tuple. The live timeline can be a newer revision.
  const response = await request(scope, 'approve', preview.etag, preview);
  const approved = await receipt(response, scope.signal);
  if (approved?.etag !== preview.etag || approved.sha256 !== preview.sha256) throw new MixError('unavailable');
  return approved;
}
