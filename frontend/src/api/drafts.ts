import { accountRequest } from './accounts';
import { newId } from '../lib/id';

export type DraftKind = 'voice' | 'music' | 'sfx';
export type DraftValue = { text: string; settings: { model: string; voice: string; seconds: number | null } };
export type Variant = DraftValue & { id: string; revision: number };
export type Target = { id: string | null; revision: number };
export type Submission = Target & { requestId: string; value: DraftValue };

export function submission(value: DraftValue, base: Target): Submission {
  return { id: base.id, revision: base.revision, requestId: newId(), value };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validString(value: unknown, limit: number) {
  return typeof value === 'string' && !value.includes('\0') && [...value].length <= limit;
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function variant(item: unknown): item is Variant {
  if (!record(item) || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id) ||
    !positive(item.revision) || !validString(item.text, 10000) || !record(item.settings)) return false;
  const { model, voice, seconds } = item.settings;
  return validString(model, 128) && validString(voice, 128) &&
    (seconds === null || (positive(seconds) && seconds <= 600));
}

export function validVariants(value: unknown): value is Variant[] {
  return Array.isArray(value) && value.every(variant) && new Set(value.map(d => d.id)).size === value.length;
}

export class AccessDenied extends Error {}

export function sameValue(a: DraftValue, b: DraftValue) {
  return a.text === b.text && a.settings.voice === b.settings.voice &&
    a.settings.model === b.settings.model && a.settings.seconds === b.settings.seconds;
}

export async function requestDrafts(
  project: string, author: string, kind: DraftKind, signal: AbortSignal, sent?: Submission,
) {
  const body = sent && JSON.stringify({
    id: sent.id, revision: sent.revision, requestId: sent.requestId, text: sent.value.text,
    settings: sent.value.settings,
  });
  const response = await accountRequest(`projects/${project}/drafts/${kind}`, sent ? 'PUT' : 'GET',
    body, signal, author);
  if (response.status === 403 || response.status === 401) throw new AccessDenied();
  if (response.status !== 200) throw new Error('Draft request failed');
  const result: unknown = await response.json();
  signal.throwIfAborted();
  if (!record(result) || !validVariants(result.drafts)) throw new Error('Invalid drafts');
  const variants: Variant[] = result.drafts;
  if (!sent) return { variants };

  // A replay can return the original receipt alongside a newer revision.
  // Never use that other device's revision to save our pending keystrokes.
  const { savedId, savedRevision } = result;
  const saved = variants.find(d => d.id === savedId);
  if (!saved || !positive(savedRevision) || savedRevision > saved.revision ||
      savedRevision !== (sent.id === savedId ? sent.revision + 1 : 1) ||
      (savedRevision === saved.revision && !sameValue(saved, sent.value))) {
    throw new Error('Unconfirmed draft');
  }
  return { variants, receipt: { id: saved.id, revision: savedRevision } };
}
