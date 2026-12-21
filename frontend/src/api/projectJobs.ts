/** A saved project's watcher can detach without changing the accepted work. */
import { newId } from '../lib/id';
import { accountSignal } from './accountScope';
import { accountRequest, currentSession } from './accounts';
import type { Capability, GenerateOptions, JobInfo } from './client';

export type ProjectJob = JobInfo & { request_id: string };
type Cancellation = 'cancelled' | 'running';
type Watch = {
  projectId: string; accountId: string; requestId: string; kind: string; provider?: string;
  signal: AbortSignal; id?: string; finished?: boolean; cancellation?: Promise<Cancellation>;
};

// Every snapshot from one submission shares one cancellation attempt. A stale
// view cannot reconstruct authority from an ID after a change of account.
const watches = new WeakMap<ProjectJob, Watch>();
const unconfirmed = 'Could not confirm the take’s status.';
const interrupted = 'Generation interrupted by a service restart.';
class Unavailable extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function receipt(data: unknown, watch: Watch): ProjectJob {
  if (!record(data)) throw new Error(unconfirmed);
  const { id, kind, status, progress, queue_position, meta, audio_id, audio_url } = data;
  if (typeof id !== 'string' || !/^(?:[A-Za-z0-9_.-]{1,128}:)?[a-f0-9]{32}$/.test(id) ||
      (watch.id && id !== watch.id) || data.request_id !== watch.requestId || kind !== watch.kind ||
      (status !== 'queued' && status !== 'running' && status !== 'done' && status !== 'error' && status !== 'cancelled') ||
      typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0 || progress > 1 ||
      (queue_position !== null && (typeof queue_position !== 'number' ||
        !Number.isSafeInteger(queue_position) || queue_position < 0)) ||
      !record(meta) || typeof meta.provider !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(meta.provider) ||
      (watch.provider && meta.provider !== watch.provider)) throw new Error(unconfirmed);

  // A provider message or an unexpected response field can include private
  // paths or text. Keep only known phases and playback data.
  const message = data.message === 'saving' ? 'saving'
    : data.message === 'loading ' + meta.provider ? 'loading model'
    : data.message === 'generating with ' + meta.provider ? 'generating'
    : data.message === 'waiting for the GPU (another service is generating)' ? 'waiting for the GPU' : '';
  const base = {
    id, kind: watch.kind, request_id: watch.requestId, progress, queue_position, message,
    error: status === 'error' ? (data.error === interrupted ? interrupted : 'Generation failed.') : null,
  };
  const { provider, duration, sample_rate, mime } = meta;
  if (status !== 'done') {
    if (audio_id !== null || audio_url !== null) throw new Error(unconfirmed);
    return { ...base, status, audio_id, audio_url, meta: { provider } };
  }
  if (typeof audio_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(audio_id) ||
      audio_url !== '/v1/audio/' + audio_id || progress !== 1 ||
      typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0 ||
      typeof sample_rate !== 'number' || !Number.isSafeInteger(sample_rate) || sample_rate <= 0 ||
      (mime !== 'audio/wav' && mime !== 'audio/mpeg')) throw new Error(unconfirmed);
  return { ...base, status, audio_id, audio_url, meta: { provider, duration, sample_rate, mime } };
}

async function request(
  watch: Watch, signal: AbortSignal, method: 'GET' | 'POST' | 'DELETE', opts?: GenerateOptions,
): Promise<ProjectJob> {
  signal.throwIfAborted();
  const { accountId, projectId, kind } = watch;
  if (typeof currentSession !== 'object' || currentSession.id !== accountId || !accountId ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) throw new Error('Check your access to this project.');
  let response: Response;
  try {
    const body = opts && JSON.stringify({
      prompt: opts.prompt, provider: opts.provider, voice_id: opts.voiceId,
      seconds: opts.seconds, seed: opts.seed, params: opts.params ?? {},
    });
    response = await accountRequest(
      method === 'POST' ? `audio/${kind === 'speech' ? 'speech?wait=false' : kind}` : `jobs/${watch.id}`,
      method, body, signal, accountId, { projectId, requestId: method === 'POST' ? watch.requestId : undefined },
    );
  } catch {
    signal.throwIfAborted();
    throw new Unavailable(unconfirmed);
  }
  signal.throwIfAborted();
  // A 409 can also mean the recording just finished. Confirm its status
  // independently, without interpreting the server's free-form explanation.
  if (method === 'DELETE' && response.status === 409) return request(watch, signal, 'GET');
  if (response.status === 403) throw new Error('Check your access to this project.');
  if (response.status >= 500) throw new Unavailable(unconfirmed);
  if (response.status !== 200 && !(method === 'POST' && response.status === 202)) throw new Error(unconfirmed);
  const data: unknown = await response.json().catch(() => {
    signal.throwIfAborted();
    throw new Error(unconfirmed);
  });
  signal.throwIfAborted();
  const job = receipt(data, watch);
  if (method === 'DELETE' && job.status !== 'cancelled') throw new Error(unconfirmed);
  return job;
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    function detach() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', detach);
      resolve();
    }, ms);
    signal.addEventListener('abort', detach, { once: true });
  });
}

export async function startTake(
  projectId: string, accountId: string, kind: Capability, opts: GenerateOptions, signal: AbortSignal,
  onUpdate: (job: ProjectJob) => void,
): Promise<ProjectJob> {
  signal = AbortSignal.any([signal, accountSignal()]);
  const watch: Watch = {
    accountId, projectId, signal, kind: kind === 'voice' ? 'speech' : kind, provider: opts.provider, requestId: newId(),
  };
  let job = await request(watch, signal, 'POST', opts);
  watch.id = job.id;
  watch.provider = job.meta.provider as string;
  let wait = 500;
  let failingSince: number | undefined;
  while (true) {
    signal.throwIfAborted();
    watch.finished = job.status !== 'queued' && job.status !== 'running';
    if (!watch.finished) watches.set(job, watch);
    onUpdate(job);
    signal.throwIfAborted();
    if (watch.finished) return job;
    // Only status reads can be retried. An uncertain POST or DELETE may
    // already have committed to the catalog.
    for (;;) {
      await delay(wait, signal);
      try {
        job = await request(watch, signal, 'GET');
        failingSince = undefined;
        wait = Math.min(wait * 1.4, 3000);
        break;
      } catch (error) {
        if (!(error instanceof Unavailable)) throw error;
        failingSince ??= Date.now();
        if (Date.now() - failingSince >= 60000) throw error;
        wait = Math.min(wait * 2, 10000);
      }
    }
  }
}

export async function cancelTake(
  projectId: string, accountId: string, job: ProjectJob, signal: AbortSignal,
): Promise<Cancellation> {
  const watch = watches.get(job);
  if (!watch || watch.finished || watch.accountId !== accountId || watch.projectId !== projectId ||
      watch.id !== job.id || watch.requestId !== job.request_id) throw new Error(unconfirmed);
  signal = AbortSignal.any([signal, watch.signal]);
  signal.throwIfAborted();
  watch.cancellation ??= request(watch, signal, 'DELETE').then(({ status }) => {
    if (status !== 'running' && status !== 'cancelled') throw new Error(unconfirmed);
    return status;
  });
  const result = await watch.cancellation;
  signal.throwIfAborted();
  return result;
}
