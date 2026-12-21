import { accountSignal } from './accountScope';
import { accountRequest, currentSession } from './accounts';

export type Take = {
  audioId: string;
  kind: 'speech' | 'music' | 'sfx';
  duration: number;
  finishedAt: number;
};
export type TakePage = { takes: Take[]; next: string | null };

export class TakeError extends Error {
  readonly reason: 'access' | 'damaged' | 'unavailable';

  constructor(reason: TakeError['reason']) {
    super(reason);
    this.reason = reason;
  }
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

async function fetchTake(project: string, account: string, signal: AbortSignal, suffix: string) {
  signal.throwIfAborted();
  if (!id(project) || typeof currentSession !== 'object' || currentSession.id !== account || !account) {
    throw new TakeError('access');
  }
  const response = await accountRequest(`projects/${project}/takes${suffix}`, 'GET',
    undefined, signal, account, { projectId: project });
  signal.throwIfAborted();
  if (response.status === 401 || response.status === 403) throw new TakeError('access');
  if (response.status === 422 || response.status === 206) throw new TakeError('damaged');
  if (response.status !== 200) throw new TakeError('unavailable');
  return response;
}

function record(data: unknown): data is Record<string, unknown> {
  return !!data && typeof data === 'object' && !Array.isArray(data);
}

function take(data: unknown): Take {
  if (!record(data)) throw new TakeError('unavailable');
  const { audioId, kind, duration, finishedAt } = data;
  if (!id(audioId) || (kind !== 'speech' && kind !== 'music' && kind !== 'sfx') ||
      typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 ||
      typeof finishedAt !== 'number' || !(finishedAt > 0 && finishedAt <= 8.64e12)) {
    throw new TakeError('unavailable');
  }
  return { audioId, kind, duration, finishedAt };
}

export async function listTakes(
  project: string, account: string, signal: AbortSignal, before?: string,
): Promise<TakePage> {
  if (before !== undefined && !id(before)) throw new TakeError('unavailable');
  signal = AbortSignal.any([signal, accountSignal()]);
  const response = await fetchTake(project, account, signal, before ? '?before=' + before : '');
  const result: unknown = await response.json();
  signal.throwIfAborted();
  if (!record(result) || !Array.isArray(result.takes) || result.takes.length > 20) {
    throw new TakeError('unavailable');
  }
  const takes = result.takes.map(take);
  const { next } = result;
  const ids = new Set(takes.map(item => item.audioId));
  if (ids.size !== takes.length || (before && ids.has(before)) ||
      (next !== null && (takes.length !== 20 || next !== takes[19].audioId))) {
    throw new TakeError('unavailable');
  }
  return { takes, next };
}

export async function previewTake(project: string, account: string, audio: string, signal: AbortSignal) {
  if (!id(audio)) throw new TakeError('unavailable');
  signal = AbortSignal.any([signal, accountSignal()]);
  const response = await fetchTake(project, account, signal, '/' + audio);
  // The preview ETag identifies this verified snapshot. Refuse partial or
  // substituted bytes even if the browser's decoder could play a prefix.
  const expected = response.headers.get('ETag');
  if (!expected || !/^"[a-f0-9]{64}"$/.test(expected)) throw new TakeError('damaged');
  const blob = await response.blob();
  signal.throwIfAborted();
  if (!blob.size || !['audio/wav', 'audio/mpeg'].includes(blob.type.split(';')[0])) throw new TakeError('damaged');
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  signal.throwIfAborted();
  const hex = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  if (expected !== '"' + hex + '"') throw new TakeError('damaged');
  return blob;
}
