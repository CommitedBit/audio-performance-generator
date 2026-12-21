import { accountRequest, currentSession } from './accounts';
import { parseVersion } from './library';
import { checkedWave, privateResponse, type MixScope } from './mixes';

export type SavedVersion = {
  revision: number;
  version: string;
  name: string | null;
  supersededAt: number | null;
};
export class HistoryError extends Error {}

export function validName(value: string) {
  return !!value && value === value.trim() && [...value].length <= 80 && !/[\p{Cc}\p{Cs}]/u.test(value);
}

async function request(
  { id, accountId, signal }: MixScope, suffix: string, item?: SavedVersion, name?: string,
) {
  signal.throwIfAborted();
  if (typeof currentSession !== 'object' || currentSession.id !== accountId || !/^[\w-]{1,64}$/.test(id)) {
    throw new HistoryError('access');
  }
  const body = name === undefined ? undefined : JSON.stringify({ name, previousName: item?.name ?? '' });
  const response = await accountRequest(`projects/${id}/versions${suffix}`,
    item ? 'POST' : 'GET', body, signal, accountId, { projectId: id, ifMatch: item?.version });
  signal.throwIfAborted();
  if (response.status === 401 || response.status === 403) throw new HistoryError('access');
  if ([404, 409, 412].includes(response.status)) throw new HistoryError('changed');
  if (response.status === 422 && name === undefined && item) throw new HistoryError('recording');
  if (response.status !== (name === undefined ? 200 : 204)) throw new HistoryError('unavailable');
  privateResponse(response);
  return response;
}

export async function versions(scope: MixScope, before?: number) {
  const response = await request(scope, before ? '?before=' + before : '');
  const data = await response.json();
  scope.signal.throwIfAborted();
  const rows: SavedVersion[] = data.versions;
  if (!Array.isArray(rows) || rows.length > 20 || typeof data.more !== 'boolean' || (data.more && !rows.length)) {
    throw new HistoryError('unavailable');
  }
  let previous = before ?? Infinity;
  for (const row of rows) {
    const stamp = row.supersededAt;
    if (!Number.isSafeInteger(row.revision) || row.revision < 1 || row.revision >= previous ||
      typeof row.version !== 'string' || parseVersion(row.version).revision !== row.revision ||
      (row.name !== null && (typeof row.name !== 'string' || !validName(row.name))) ||
      (previous === Infinity ? stamp !== null : typeof stamp !== 'number' || !Number.isFinite(stamp) ||
        stamp < 0 || stamp > 8_640_000_000_000)) throw new HistoryError('unavailable');
    previous = row.revision;
  }
  return { rows, more: data.more as boolean };
}

export async function nameVersion(scope: MixScope, item: SavedVersion, name: string) {
  if (name !== '' && !validName(name)) throw new HistoryError('name');
  await request(scope, '/' + item.revision + '/name', item, name);
}

export async function playVersion(scope: MixScope, item: SavedVersion) {
  const response = await request(scope, '/' + item.revision + '/play', item);
  const hash = response.headers.get('X-Story-Mix-SHA256');
  if (response.headers.get('X-Story-Version') !== item.version || !hash || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new HistoryError('unavailable');
  }
  return checkedWave(response, scope.signal, hash);
}
