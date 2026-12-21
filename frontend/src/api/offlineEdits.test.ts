import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { requestSession } from './accounts';
import { resetAccountScope } from './accountScope';
import { timeline } from './library';
import { OfflineConflict, syncEdits } from './offlineEdits';
import type { WorkBase } from './offlineWork';
import type { TimelineEdit } from '../store/timelineEdits';

const actor = { id: 'rae', name: 'Rae', kind: 'guest', admin: false };
const clip = { id: 'line', trackId: 't', label: 'Line', audioId: 'a', start: 10, offset: 1.25,
  duration: 6, sourceDuration: 9, gain: .75, fadeIn: .1, fadeOut: .2 };
const doc = (changes = {}) => ({ schemaVersion: 1, project: {
  id: 'harbor', name: 'Harbor', tracks: [{ id: 't', type: 'voice', name: 'Voice' }], clips: [{ ...clip, ...changes }],
} });
const tag = (n: number) => '"' + n + '-' + 'a'.repeat(64) + '"';
const base: WorkBase = {
  accountId: actor.id, etag: tag(1), project: timeline(doc(), 'harbor'),
  ref: { id: 'harbor', title: 'Harbor', role: 'editor', revision: 1, integrity: 'b'.repeat(64) },
  drafts: { voice: [], music: [], sfx: [] },
};
const trim: TimelineEdit = { editId: '5bffce45-11f0-4bad-9acd-b98f2e8c0aa1', baseRevision: 1,
  projectId: 'harbor', clipId: 'line', kind: 'trimEnd', before: 6, after: 5 };
const gain: TimelineEdit = { ...trim, editId: '5bffce45-11f0-4bad-9acd-b98f2e8c0aa2', kind: 'gain', before: .75, after: .3 };
const cut: TimelineEdit = { ...trim, editId: '5bffce45-11f0-4bad-9acd-b98f2e8c0aa3', before: 5, after: 4 };
const signal = new AbortController().signal;
const send = vi.fn<typeof fetch>();

function reply(edit = trim, from = 1, commit = 2, changes: object = { duration: 5 }, latest = commit) {
  const headers = new Headers({
    ETag: tag(latest), 'X-Story-Role': 'editor', 'X-Story-Base': tag(from), 'X-Story-Edits': '1',
    'X-Story-Edit-Id': edit.editId, 'X-Story-Edit-Revision': String(commit),
  });
  if (commit !== latest) headers.set('X-Story-Committed-ETag', tag(commit));
  return Response.json(doc(changes), { headers });
}

beforeEach(async () => {
  vi.stubGlobal('fetch', send.mockReset().mockResolvedValueOnce(Response.json(actor)));
  await requestSession('GET');
  send.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

function sent(...parents: number[]) {
  expect(send).toHaveBeenCalledTimes(parents.length);
  return send.mock.calls.map(([path, init], i) => {
    expect(path).toBe('/api/v1/projects/harbor/edits');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
    const h = new Headers(init?.headers);
    expect(h.get('X-Story-Account')).toBe(actor.id);
    expect(h.get('X-Story-Project')).toBe('harbor');
    expect(h.get('X-Story-Base')).toBe(tag(parents[i]));
    expect(h.get('X-Story-Recover')).toBe('1');
    expect(h.has('If-Match')).toBe(false);
    return JSON.parse(String(init?.body));
  });
}

it('sends each original gesture in order across a live move and dependent cuts', async () => {
  const merged = { start: 14, duration: 5 };
  send.mockResolvedValueOnce(reply(trim, 1, 3, merged))
    .mockResolvedValueOnce(reply(cut, 3, 4, { ...merged, duration: 4 }))
    .mockResolvedValueOnce(reply(gain, 4, 5, { start: 14, duration: 4, gain: .3 }));
  const edits = [trim, cut, gain];
  const original = structuredClone({ base, edits });
  expect(await syncEdits(base, edits, signal)).toBe(5);
  expect(sent(1, 3, 4)).toEqual(original.edits);
  expect({ base, edits }).toEqual(original);
});

it('replays lost replies against the actual commits even after later changes to the same field', async () => {
  const now = { duration: 3, start: 16 };
  send.mockRejectedValueOnce(new Error('lost reply'));
  await expect(syncEdits(base, [trim, cut, gain], signal)).rejects.toThrow();
  expect(sent(1)).toEqual([trim]);
  send.mockResolvedValueOnce(reply(trim, 1, 3, now, 5))
    .mockResolvedValueOnce(reply(cut, 3, 4, now, 5))
    .mockResolvedValueOnce(reply(gain, 4, 6, { ...now, gain: .3 }));
  await syncEdits(base, [trim, cut, gain], signal);
  expect(sent(1, 1, 3, 4)).toEqual([trim, trim, cut, gain]);
});

it.each([412, 409])('stops after a %i on a queued cut without adopting the intervening revision', async status => {
  send.mockResolvedValueOnce(reply(gain, 1, 2, { gain: .3, duration: 4 }, 3))
    .mockResolvedValueOnce(new Response('private details', { status }));
  await expect(syncEdits(base, [gain, trim, cut], signal)).rejects.toBeInstanceOf(OfflineConflict);
  expect(sent(1, 2)).toEqual([gain, trim]);
});

it('accepts an Owner receipt and sends no request for a draft-only change', async () => {
  expect(await syncEdits(base, [], signal)).toBe(1);
  expect(send).not.toHaveBeenCalled();
  const answer = reply();
  answer.headers.set('X-Story-Role', 'owner');
  send.mockResolvedValueOnce(answer);
  await syncEdits({ ...base, ref: { ...base.ref, role: 'owner' } }, [trim], signal);
  expect(sent(1)).toEqual([trim]);
});

it.each([
  ['X-Story-Role', 'owner'], ['ETag', 'W/' + tag(2)], ['ETag', tag(1)], ['X-Story-Base', tag(2)],
  ['X-Story-Edit-Id', gain.editId], ['X-Story-Edit-Revision', '02'], ['X-Story-Conflict', 'move'],
  ['X-Story-Committed-ETag', tag(2)], ['Content-Range', 'bytes 0-5/10'],
])('rejects an invalid receipt with %s = %s before advancing', async (header, value) => {
  const answer = reply();
  answer.headers.set(header, value);
  send.mockResolvedValueOnce(answer);
  await expect(syncEdits(base, [trim, gain], signal)).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
});

it.each(['missing', 'old', 'future', 'malformed', 'wrong revision'])('rejects %s replay proof', async issue => {
  const answer = reply(trim, 1, 2, { duration: 3 }, 4);
  const proof = 'X-Story-Committed-ETag';
  if (issue === 'old' || issue === 'future') answer.headers.set('X-Story-Edit-Revision', issue === 'old' ? '1' : '5');
  if (issue === 'missing') answer.headers.delete(proof);
  else answer.headers.set(proof, issue === 'old' ? tag(1) : issue === 'future' ? tag(5) :
    issue === 'malformed' ? 'bad' : tag(3));
  send.mockResolvedValueOnce(answer);
  await expect(syncEdits(base, [trim], signal)).rejects.toThrow();
});

it.each(['wrong story', 'invalid clip', 'missing trim', 'other media', 'unexplained change', 'partial'])(
  'never retires an edit on a response with %s', async issue => {
    const body = doc({ duration: 5 });
    if (issue === 'wrong story') body.project.id = 'another';
    if (issue === 'invalid clip') body.project.clips[0].start = -1;
    if (issue === 'missing trim') body.project.clips[0].duration = 6;
    if (issue === 'other media') body.project.clips[0].audioId = 'other';
    if (issue === 'unexplained change') body.project.clips[0].start = 8;
    const headers = reply(trim, 1, issue === 'unexplained change' ? 2 : 3).headers;
    send.mockResolvedValueOnce(Response.json(body, { headers, status: issue === 'partial' ? 206 : 200 }));
    await expect(syncEdits(base, [trim], signal)).rejects.toThrow();
  });

it.each(['older', 'different body', 'different tag'])('refuses an inconsistent latest story on replay with %s', async issue => {
  const second = reply(gain, 2, 3, { duration: 5, gain: .3, start: issue === 'different body' ? 9 : 10 },
    issue === 'older' ? 3 : 4);
  if (issue === 'different tag') second.headers.set('ETag', tag(4).replaceAll('a', 'b'));
  send.mockResolvedValueOnce(reply(trim, 1, 2, { duration: 5, gain: .3 }, 4)).mockResolvedValueOnce(second);
  await expect(syncEdits(base, [trim, gain], signal)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(['cancel', 'switch'])('does not acknowledge or continue across a %s while reading the reply', async change => {
  const visit = new AbortController();
  const answer = reply();
  vi.spyOn(answer, 'json').mockImplementation(async () => {
    if (change === 'switch') resetAccountScope();
    else visit.abort();
    return doc({ duration: 5 });
  });
  send.mockResolvedValueOnce(answer);
  await expect(syncEdits(base, [trim], visit.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(send).toHaveBeenCalledOnce();
});

it('refuses an account, project or base mismatch before sending work', async () => {
  for (const wrong of [{ accountId: 'other' }, { etag: tag(2) }]) {
    await expect(syncEdits({ ...base, ...wrong }, [trim], signal)).rejects.toThrow();
  }
  for (const wrong of [{ baseRevision: 2 }, { projectId: 'other' }, { clipId: 'unknown' }]) {
    await expect(syncEdits(base, [trim, { ...gain, ...wrong }], signal)).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it('returns the latest server revision when the last acknowledgement is older', async () => {
  send.mockResolvedValueOnce(reply(trim, 1, 2, { duration: 3 }, 4));
  expect(await syncEdits(base, [trim], signal)).toBe(4);
});

it.each([403, 500])('retains work on HTTP %i without exposing response text or requesting a choice', async status => {
  send.mockResolvedValueOnce(new Response('private details', { status }));
  const failure = syncEdits(base, [trim, gain], signal);
  await expect(failure).rejects.not.toBeInstanceOf(OfflineConflict);
  await expect(failure).rejects.not.toThrow(/private details/);
  expect(send).toHaveBeenCalledOnce();
});

it('checks abort before submitting and rejects any duplicate intent identity up front', async () => {
  await expect(syncEdits(base, [trim], AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  await expect(syncEdits(base, [trim, trim], signal)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});
