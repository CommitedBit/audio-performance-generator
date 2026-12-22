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

const move = { ...trim, kind: 'move', before: 10, after: 15, editId: '5bffce45-11f0-4bad-9acd-b98f2e8c0aa4' } as const;
const last = { ...move, before: 15, after: 18, editId: '5bffce45-11f0-4bad-9acd-b98f2e8c0aa5' };
const queue = [move, gain, last, trim];
const position = { editId: move.editId, clipId: clip.id, saved: 14, mine: 18, revision: 2, etag: tag(2) };
const mine = { ...position, requestId: '5bffce45-11f0-4bad-9acd-b98f2e8c0aa6', use: 'mine' } as const;
const saved = { ...mine, use: 'saved' } as const;
const resolved = { ...move, editId: mine.requestId, baseRevision: 2, before: 14, after: 18 };

function conflict(start = 14, revision = 2, edit: string = move.editId, from = 1, changes = {}) {
  const headers = reply().headers;
  headers.delete('X-Story-Edit-Revision');
  headers.set('X-Story-Edit-Id', edit);
  headers.set('X-Story-Base', tag(from));
  headers.set('ETag', tag(revision));
  headers.set('X-Story-Conflict', 'move');
  headers.set('Cache-Control', 'no-store');
  return Response.json(doc({ start, ...changes }), { status: 412, headers });
}

it('compares the final local position with the latest saved position at the first disputed move', async () => {
  send.mockResolvedValueOnce(conflict(14, 2, move.editId, 1, { fadeIn: 2 }));
  await expect(syncEdits(base, queue, signal)).rejects.toMatchObject({ move: { ...position, label: 'Line' } });
  expect(sent(1)).toEqual([move]);
});

it('recovers the preceding gain receipt before comparing a stale move at that same revision', async () => {
  send.mockResolvedValueOnce(reply(gain, 1, 3, { gain: .3, start: 14 }))
    .mockResolvedValueOnce(conflict(14, 3, move.editId, 3, { gain: .3 }));
  await expect(syncEdits(base, [gain, move, last], signal)).rejects.toMatchObject({
    move: { ...position, revision: 3, etag: tag(3), label: 'Line' },
  });
  expect(sent(1, 3)).toEqual([gain, move]);
});

it('accepts an equal final position silently and preserves the other queued changes', async () => {
  send.mockResolvedValueOnce(conflict(18))
    .mockResolvedValueOnce(reply(gain, 1, 3, { start: 18, gain: .3 }))
    .mockResolvedValueOnce(reply(trim, 3, 4, { start: 18, gain: .3, duration: 5 }));
  const decision = await matchingDecision(syncEdits(base, queue, signal));
  expect(decision).toMatchObject({ editId: move.editId, mine: 18, saved: 18, savedDuration: 6, use: 'saved' });
  expect(await syncEdits(base, queue, signal, [decision])).toBe(4);
  expect(sent(1, 1, 3)).toEqual([move, gain, trim]);
});

it('retains the checked revision for a saved choice without writing a move', async () => {
  expect(await syncEdits(base, [move, last], signal, [saved])).toBe(2);
  expect(send).not.toHaveBeenCalled();
});

it.each([mine, saved])('applies $use while preserving the original base for later controls and cuts', async choice => {
  const own = choice.use === 'mine';
  const start = own ? 18 : 14;
  const rev = own ? 4 : 3;
  if (own) send.mockResolvedValueOnce(reply(resolved, 2, 3, { start }));
  send.mockResolvedValueOnce(reply(gain, 1, rev, { start, gain: .3 }))
    .mockResolvedValueOnce(reply(trim, rev, rev + 1, { start, gain: .3, duration: 5 }));
  expect(await syncEdits(base, queue, signal, [choice])).toBe(rev + 1);
  if (own) expect(sent(2, 1, rev)).toEqual([resolved, gain, trim]);
  else expect(sent(1, rev)).toEqual([gain, trim]);
});

it('recovers the exact chosen request after a lost reply and a later remote move', async () => {
  send.mockRejectedValueOnce(new TypeError('lost reply'));
  await expect(syncEdits(base, queue, signal, [mine])).rejects.toThrow();
  send.mockResolvedValueOnce(reply(resolved, 2, 3, { start: 20 }, 4))
    .mockResolvedValueOnce(reply(gain, 1, 5, { start: 20, gain: .3 }))
    .mockResolvedValueOnce(reply(trim, 5, 6, { start: 20, gain: .3, duration: 5 }));
  expect(await syncEdits(base, queue, signal, [mine])).toBe(6);
  expect(sent(2, 2, 1, 5)).toEqual([resolved, resolved, gain, trim]);
});

it('refreshes the original comparison if a third edit beats the chosen request', async () => {
  send.mockResolvedValueOnce(conflict(21, 3, mine.requestId, 2));
  await expect(syncEdits(base, queue, signal, [mine])).rejects.toMatchObject({
    move: { ...position, saved: 21, revision: 3, etag: tag(3), label: 'Line' },
  });
  expect(sent(2)).toEqual([resolved]);
});

it('resolves only the identified clip and leaves a second clip move untouched', async () => {
  const other = { ...move, editId: last.editId, clipId: 'two', after: 11 };
  const project = { ...base.project, clips: [...base.project.clips, { ...base.project.clips[0], id: 'two' }] };
  const body = doc({ start: 14 });
  body.project.clips.push({ ...clip, id: 'two', start: 11 });
  send.mockResolvedValueOnce(Response.json(body, { headers: reply(other, 1, 3).headers }));
  expect(await syncEdits({ ...base, project }, [move, other], signal, [{ ...saved, mine: 15 }])).toBe(3);
  expect(sent(1)).toEqual([other]);
});

it.each(['role','tag','base','edit','marker','commit','proof','range','unchanged','metadata','offset','left trim'])(
  'offers no position choice for an unsafe comparison (%s)', async fault => {
    const response = conflict(14, 2, move.editId, 1, fault === 'metadata' ? { audioId: 'b' } :
      fault === 'unchanged' ? { start: 10 } : fault === 'offset' ? { offset: 1.5 } : {});
    const headers = response.headers;
    if (fault === 'role') headers.set('X-Story-Role', 'owner');
    if (fault === 'tag') headers.set('ETag', tag(1));
    if (fault === 'base') headers.set('X-Story-Base', tag(2));
    if (fault === 'edit') headers.set('X-Story-Edit-Id', gain.editId);
    if (fault === 'marker') headers.set('X-Story-Conflict', 'timing');
    if (fault === 'commit') headers.set('X-Story-Edit-Revision', '2');
    if (fault === 'proof') headers.set('X-Story-Committed-ETag', tag(2));
    if (fault === 'range') headers.set('Content-Range', 'bytes 0-2/8');
    const edits: TimelineEdit[] = fault === 'left trim'
      ? [move, { ...trim, kind: 'trimStart', before: 1.25, after: 1.5 }] : queue;
    send.mockResolvedValueOnce(response);
    const pending = syncEdits(base, edits, signal);
    await expect(pending).rejects.toThrow();
    await expect(pending).rejects.not.toMatchObject({ move: expect.anything() });
    expect(send).toHaveBeenCalledOnce();
  });

const left = { ...trim, kind: 'trimStart', before: 1.25, after: 2.25 } as const;
const leftCut = { start: 11, offset: 2.25, duration: 5 };
const rightCut = { start: 10, offset: 1.25, duration: 5 };
const joint = { ...leftCut, duration: 4 };
const edge = { editId: trim.editId, clipId: 'line', kind: 'edges', revision: 2, etag: tag(2),
  saved: rightCut, combined: joint } as const;
function edges(changes: object = rightCut) {
  const response = conflict(10, 2, trim.editId, 1, changes);
  response.headers.set('X-Story-Conflict', 'edges');
  return response;
}

it.each([{ edit: left, remote: rightCut }, { edit: trim, remote: leftCut }])(
  'validates opposing edges for $edit.kind before proposing a durable timing request', async ({ edit, remote }) => {
    const changes = { ...remote, fadeOut: .5 };
    send.mockResolvedValueOnce(edges(changes));
    await expect(syncEdits(base, [edit, gain], signal)).rejects.toMatchObject({
      edges: { decision: { ...edge, saved: remote }, snapshot: timeline(doc(changes), 'harbor') },
    });
    expect(sent(1)).toEqual([edit]);
  });

it('replays the same combined request after a lost reply and leaves a later remote cut intact', async () => {
  const edits = [left, gain];
  const original = structuredClone(edits);
  const request = { ...left, baseRevision: 2, kind: 'timing', before: rightCut, after: joint };
  send.mockRejectedValueOnce(new TypeError('lost'));
  await expect(syncEdits(base, edits, signal, [edge])).rejects.toThrow();
  const now = { ...joint, duration: 3 };
  send.mockResolvedValueOnce(reply(left, 2, 3, now, 4))
    .mockResolvedValueOnce(reply(gain, 1, 5, { ...now, gain: .3 }));
  expect(await syncEdits(base, edits, signal, [structuredClone(edge)])).toBe(5);
  expect(sent(2, 2, 1)).toEqual([request, request, gain]);
  expect(send.mock.calls[0][1]?.body).toEqual(send.mock.calls[1][1]?.body);
  expect(edits).toEqual(original);
});

it.each(['timing', 'edges', 'move', 'wrong receipt'])(
  'never writes over another change or advances after a combined request gets %s', async issue => {
    const answer = issue === 'wrong receipt' ? reply(left, 2, 3, leftCut) : edges({ ...rightCut, duration: 3 });
    if (answer.status === 412) {
      answer.headers.set('X-Story-Base', tag(2));
      answer.headers.set('ETag', tag(3));
      answer.headers.set('X-Story-Conflict', issue);
    }
    send.mockResolvedValueOnce(answer);
    const result = syncEdits(base, [left, gain], signal, [edge]);
    await expect(result).rejects.toThrow();
    await expect(result).rejects.not.toMatchObject({ edges: expect.anything() });
    expect(sent(2)).toEqual([{ ...left, baseRevision: 2, kind: 'timing', before: rightCut, after: joint }]);
  });

it.each(['crossed', 'too short', 'same edge', 'unchanged', 'moved', 'new media', 'later drag', 'range',
  'base', 'role', 'id', 'receipt', 'cache', 'edits', 'marker', 'wrong kind'])(
  'never proposes an unsafe edge resolution (%s)', async fault => {
    const answer = edges(fault === 'crossed' ? { duration: 1 } : fault === 'too short' ? { duration: 1.05 } :
      fault === 'same edge' ? leftCut : fault === 'unchanged' ? {} : fault === 'moved' ? { ...rightCut, start: 12 } :
        fault === 'new media' ? { ...rightCut, audioId: 'replacement' } : rightCut);
    const h = answer.headers;
    if (fault === 'range') h.set('Content-Range', 'bytes 1-2/3');
    if (fault === 'base') h.set('X-Story-Base', tag(2));
    if (fault === 'role') h.set('X-Story-Role', 'owner');
    if (fault === 'id') h.set('X-Story-Edit-Id', gain.editId);
    if (fault === 'receipt') h.set('X-Story-Edit-Revision', '2');
    if (fault === 'cache') h.delete('Cache-Control');
    if (fault === 'edits') h.delete('X-Story-Edits');
    if (fault === 'marker') h.set('X-Story-Conflict', 'timing');
    send.mockResolvedValueOnce(answer);
    const result = syncEdits(base, [fault === 'wrong kind' ? { ...gain, editId: left.editId } : left,
      fault === 'later drag' ? { ...cut, after: 3 } : gain], signal);
    await expect(result).rejects.toThrow();
    await expect(result).rejects.not.toMatchObject({ edges: expect.anything() });
    expect(send).toHaveBeenCalledOnce();
  });

it('recovers a prefix before combining edges and keeps its tag for the next unrelated edit', async () => {
  const first = { ...gain, clipId: 'other', editId: cut.editId };
  const project = { ...base.project, clips: [...base.project.clips, { ...base.project.clips[0], id: 'other' }] };
  const edits = [first, left, gain];
  const decision = { ...edge, revision: 3, etag: tag(3) };
  const answer = (response: Response, changes: object) => {
    const body = doc(changes);
    body.project.clips.push({ ...clip, id: 'other', gain: .3 });
    return Response.json(body, { headers: response.headers, status: response.status });
  };
  const prefix = () => answer(reply(first, 1, 3), rightCut);
  const dispute = edges();
  dispute.headers.set('ETag', tag(3));
  dispute.headers.set('X-Story-Base', tag(3));
  send.mockResolvedValueOnce(prefix()).mockResolvedValueOnce(answer(dispute, rightCut));
  await expect(syncEdits({ ...base, project }, edits, signal)).rejects.toMatchObject({ edges: { decision } });
  send.mockResolvedValueOnce(prefix()).mockResolvedValueOnce(answer(reply(left, 3, 4), joint))
    .mockResolvedValueOnce(answer(reply(gain, 3, 5), { ...joint, gain: .3 }));
  expect(await syncEdits({ ...base, project }, edits, signal, [decision])).toBe(5);
  expect(sent(1, 3, 1, 3, 3)).toEqual([first, left, first,
    { ...left, kind: 'timing', before: rightCut, after: joint, baseRevision: 3 }, gain]);
});

const third = { ...rightCut, duration: 3 };
const refreshed = { editId: left.editId, clipId: 'line', kind: 'timing', revision: 3, etag: tag(3),
  saved: third, mine: joint, initial: rightCut } as const;

function dispute(revision = 3, id = left.editId, changes = third) {
  const answer = conflict(10, revision, id, revision - 1, changes);
  answer.headers.set('X-Story-Conflict', 'timing');
  return answer;
}

it('compares the combined cut to a new peer trim and offers another choice after a further race', async () => {
  send.mockResolvedValueOnce(dispute());
  await expect(syncEdits(base, [left, gain], signal, [edge])).rejects.toMatchObject({
    timing: { comparison: { ...refreshed, label: 'Line' }, snapshot: timeline(doc(third), 'harbor') },
  });
  const decision = { ...refreshed, use: 'mine', requestId: cut.editId } as const;
  const latest = { ...third, duration: 2 };
  send.mockResolvedValueOnce(dispute(4, cut.editId, latest));
  await expect(syncEdits(base, [left, gain], signal, [decision])).rejects.toMatchObject({
    timing: { comparison: { ...refreshed, label: 'Line', saved: latest, revision: 4, etag: tag(4) } },
  });
  expect(sent(2, 3)[1]).toEqual({ ...left, editId: cut.editId, kind: 'timing', baseRevision: 3,
    before: third, after: joint });
});

it.each(['mine', 'saved'] as const)('applies %s timing and keeps the original parent for queued gain', async use => {
  const decision = { ...refreshed, use, requestId: cut.editId };
  const own = use === 'mine';
  const current = own ? joint : third;
  if (own) {
    send.mockRejectedValueOnce(new TypeError('lost'));
    await expect(syncEdits(base, [left, gain], signal, [decision])).rejects.toThrow('lost');
    send.mockResolvedValueOnce(reply(cut, 3, 4, current));
  }
  const rev = own ? 5 : 4;
  send.mockResolvedValueOnce(reply(gain, 1, rev, { ...current, gain: .3 }));
  expect(await syncEdits(base, [left, gain], signal, [decision])).toBe(rev);
  const replacement = { ...left, editId: cut.editId, baseRevision: 3, kind: 'timing', before: third, after: joint };
  if (own) expect(sent(3, 3, 1)).toEqual([replacement, replacement, gain]);
  else expect(sent(1)).toEqual([gain]);
});

it.each(['marker', 'cache', 'base', 'id', 'proof', 'role', 'clip', 'unchanged'])(
  'rejects an unverified timing comparison (%s)', async fault => {
    const response = dispute(3, left.editId, fault === 'clip' ? { ...third, audioId: 'new' } as typeof third :
      fault === 'unchanged' ? rightCut : third);
    const h = response.headers;
    if (fault === 'marker') h.set('X-Story-Conflict', 'edges');
    if (fault === 'cache') h.delete('Cache-Control');
    if (fault === 'base') h.set('X-Story-Base', tag(1));
    if (fault === 'id') h.set('X-Story-Edit-Id', gain.editId);
    if (fault === 'proof') h.set('X-Story-Committed-ETag', tag(2));
    if (fault === 'role') h.set('X-Story-Role', 'viewer');
    send.mockResolvedValueOnce(response);
    const attempt = syncEdits(base, [left, gain], signal, [edge]);
    await expect(attempt).rejects.toThrow();
    await expect(attempt).rejects.not.toMatchObject({ timing: expect.anything() });
    expect(send).toHaveBeenCalledOnce();
  });

it.each(['crossed', 'same edge'])('offers full timing when the initial trim cannot combine (%s)', async problem => {
  const remote = problem === 'crossed' ? { ...rightCut, duration: 1 } : { start: 12, offset: 3.25, duration: 4 };
  const answer = edges(remote);
  if (problem === 'same edge') answer.headers.set('X-Story-Conflict', 'timing');
  send.mockResolvedValueOnce(answer);
  await expect(syncEdits(base, [left], signal)).rejects.toMatchObject({
    timing: { comparison: { kind: 'timing', initial: null, mine: leftCut, saved: remote, revision: 2 } },
  });
});

it('finishes an identical trim without a timing prompt or duplicate write', async () => {
  const answer = edges(leftCut);
  answer.headers.set('X-Story-Conflict', 'timing');
  send.mockResolvedValueOnce(answer);
  expect(await syncEdits(base, [left], signal)).toBe(2);
  expect(sent(1)).toEqual([left]);
});

const furtherLeft = { ...left, editId: cut.editId, before: 2.25, after: 3.25 };
const furtherMove = { ...move, before: 11 };
it.each([
  { edits: [left, gain, furtherLeft], remote: rightCut, combined: { start: 12, offset: 3.25, duration: 3 } },
  { edits: [trim, gain, cut], remote: leftCut, combined: { ...joint, duration: 3 } },
  { edits: [left, gain, furtherMove], remote: rightCut, combined: { ...joint, start: furtherMove.after } },
])('combines repeated gestures for $combined and replays only the covered placement on a lost reply',
  async ({ edits, remote, combined }) => {
    const decision = { ...edge, saved: remote, combined, covered: [edits[2].editId] };
    send.mockResolvedValueOnce(edges(remote));
    await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({ edges: { decision } });
    send.mockRejectedValueOnce(new TypeError('lost'));
    await expect(syncEdits(base, edits, signal, [decision])).rejects.toThrow('lost');
    const newer = { ...combined, duration: 2 };
    send.mockResolvedValueOnce(reply(left, 2, 3, newer, 4))
      .mockResolvedValueOnce(reply(gain, 1, 5, { ...newer, gain: .3 }));
    expect(await syncEdits(base, edits, signal, [structuredClone(decision)])).toBe(5);
    const request = { ...left, kind: 'timing', baseRevision: 2, before: remote, after: combined };
    expect(sent(1, 2, 2, 1)).toEqual([edits[0], request, request, gain]);
  });

it.each(['mine', 'saved'] as const)('compares a later conflicting right cut in full and applies %s once', async use => {
  const local = { ...leftCut, duration: 2 };
  const edits = [left, gain, { ...cut, after: local.duration }];
  const comparison = { ...refreshed, revision: 2, etag: tag(2), saved: rightCut,
    mine: local, initial: null, covered: [cut.editId] };
  send.mockResolvedValueOnce(edges());
  await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({ timing: { comparison } });
  const decision = { ...comparison, use, requestId: mine.requestId };
  const own = use === 'mine';
  if (own) send.mockResolvedValueOnce(reply({ ...left, editId: mine.requestId }, 2, 3, local));
  send.mockResolvedValueOnce(reply(gain, 1, own ? 4 : 3, { ...(own ? local : rightCut), gain: .3 }));
  expect(await syncEdits(base, edits, signal, [decision])).toBe(own ? 4 : 3);
  expect(sent(...(own ? [1, 2, 1] : [1, 1]))).toEqual([left, ...(own ? [
    { ...left, editId: mine.requestId, kind: 'timing', baseRevision: 2, before: rightCut, after: local },
  ] : []), gain]);
});

it('carries the exact later gestures into a second timing dispute without applying them twice', async () => {
  const edits = [left, gain, furtherMove, furtherLeft];
  const decision = { ...edge, combined: { start: 16, offset: 3.25, duration: 3 }, covered: [move.editId, cut.editId] };
  send.mockResolvedValueOnce(edges()).mockResolvedValueOnce(dispute());
  await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({ edges: { decision } });
  await expect(syncEdits(base, edits, signal, [decision])).rejects.toMatchObject({
    timing: { comparison: { ...refreshed, mine: decision.combined, covered: decision.covered } },
  });
  expect(sent(1, 2)).toHaveLength(2);
});

it('does not send a placement for missing, reordered or unrelated gesture IDs', async () => {
  const edits = [left, gain, furtherMove, furtherLeft];
  for (const covered of [undefined, [gain.editId], [cut.editId, move.editId], [move.editId]]) {
    const decision = { ...edge, combined: { start: 16, offset: 3.25, duration: 3 }, covered };
    await expect(syncEdits(base, edits, signal, [decision])).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it('does not clamp a final crossed handle or drop later work when the first cut would have fit', async () => {
  const saved = { ...rightCut, duration: 2 };
  const edits = [left, gain, furtherLeft];
  send.mockResolvedValueOnce(edges(saved));
  await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({
    timing: { comparison: { saved, mine: { start: 12, offset: 3.25, duration: 4 }, covered: [cut.editId] } },
  });
});

it('recognizes an undone cut without a redundant timing request', async () => {
  const edits = [left, gain, { ...furtherLeft, after: 1.25 }];
  send.mockResolvedValueOnce(edges()).mockResolvedValueOnce(reply(gain, 1, 3, { ...rightCut, gain: .3 }));
  expect(await syncEdits(base, edits, signal)).toBe(3);
  expect(sent(1, 1)).toEqual([left, gain]);
});

it.each([
  { edits: [left, cut], remote: rightCut },
  { edits: [trim, { ...left, editId: cut.editId }], remote: leftCut },
])('combines matching final handle changes over $remote without asking again', async ({ edits, remote }) => {
  send.mockResolvedValueOnce(edges(remote));
  await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({
    edges: { decision: { ...edge, saved: remote, combined: joint, covered: [cut.editId] } },
  });
});

const moved = { start: 14, offset: 1.25, duration: 6 };
const placement = { ...leftCut, start: 16 };
const movedAndCut = { ...position, kind: 'timing', saved: moved, mine: placement, initial: null,
  covered: [left.editId] } as const;

it.each(['mine', 'saved'] as const)(
  'compares the complete moved and trimmed clip, chooses %s and preserves the gain and other clip', async use => {
    const other = { ...move, editId: last.editId, clipId: 'two', after: 11 };
    const project = { ...base.project, clips: [...base.project.clips, { ...base.project.clips[0], id: 'two' }] };
    const edits = [move, gain, left, other];
    const answer = (response: Response, changes: object, start = 10) => {
      const body = doc(changes);
      body.project.clips.push({ ...clip, id: 'two', start });
      return Response.json(body, { status: response.status, headers: response.headers });
    };
    send.mockResolvedValueOnce(answer(conflict(), moved));
    await expect(syncEdits({ ...base, project }, edits, signal)).rejects.toMatchObject({
      timing: { comparison: { ...movedAndCut, label: 'Line' } },
    });
    const decision = { ...movedAndCut, use, requestId: mine.requestId };
    const request = { ...move, editId: mine.requestId, baseRevision: 2, kind: 'timing',
      before: moved, after: placement } as const;
    const own = use === 'mine';
    const current = own ? { ...placement, start: 17 } : moved;
    if (own) {
      send.mockRejectedValueOnce(new TypeError('lost'));
      await expect(syncEdits({ ...base, project }, edits, signal, [decision])).rejects.toThrow('lost');
      send.mockResolvedValueOnce(answer(reply(request, 2, 3, current, 4), current));
    }
    const rev = own ? 5 : 3;
    const quieter = { ...current, gain: .3 };
    send.mockResolvedValueOnce(answer(reply(gain, 1, rev), quieter))
      .mockResolvedValueOnce(answer(reply(other, rev, rev + 1), quieter, other.after));
    expect(await syncEdits({ ...base, project }, edits, signal, [structuredClone(decision)])).toBe(rev + 1);
    expect(sent(...(own ? [1, 2, 2, 1, rev] : [1, 1, rev]))).toEqual(
      [move, ...(own ? [request, request] : []), gain, other]);
  });

it('refreshes a move plus left trim against a changed peer cut and another replacement race', async () => {
  const newer = { ...moved, offset: 1.75, duration: 5.5 };
  const latest = { ...newer, start: 21 };
  const edits = [move, left, gain];
  const decision = { ...movedAndCut, use: 'mine', requestId: mine.requestId } as const;
  const next = { ...decision, requestId: cut.editId, revision: 3, etag: tag(3), saved: newer };
  send.mockResolvedValueOnce(dispute(2, move.editId, newer))
    .mockResolvedValueOnce(dispute(3, decision.requestId, newer))
    .mockResolvedValueOnce(dispute(4, next.requestId, latest));
  await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({
    timing: { comparison: { ...movedAndCut, saved: newer } },
  });
  await expect(syncEdits(base, edits, signal, [decision])).rejects.toMatchObject({
    timing: { comparison: { ...movedAndCut, revision: 3, etag: tag(3), saved: newer } },
  });
  await expect(syncEdits(base, edits, signal, [next])).rejects.toMatchObject({
    timing: { comparison: { ...movedAndCut, revision: 4, etag: tag(4), saved: latest } },
  });
  expect(sent(1, 2, 3)).toEqual([move,
    { ...move, editId: decision.requestId, kind: 'timing', before: moved, after: placement, baseRevision: 2 },
    { ...move, editId: next.requestId, kind: 'timing', before: newer, after: placement, baseRevision: 3 }]);
});

it('skips an already identical moved and trimmed placement and still sends the later gain', async () => {
  send.mockResolvedValueOnce(dispute(2, move.editId, placement))
    .mockResolvedValueOnce(reply(gain, 1, 3, { ...placement, gain: .3 }));
  expect(await syncEdits(base, [move, gain, left], signal)).toBe(3);
  expect(sent(1, 1)).toEqual([move, gain]);
});

it.each(['offset', 'unchanged', 'cache', 'wrong marker', 'media'])(
  'rejects an unproven coupled move without presenting timing (%s)', async issue => {
    const response = conflict(issue === 'unchanged' ? 10 : 14, 2, move.editId, 1,
      issue === 'offset' ? { offset: 2 } : issue === 'media' ? { audioId: 'other' } : {});
    if (issue === 'cache') response.headers.delete('Cache-Control');
    if (issue === 'wrong marker') response.headers.set('X-Story-Conflict', 'edges');
    send.mockResolvedValueOnce(response);
    const result = syncEdits(base, [move, left, gain], signal);
    await expect(result).rejects.toThrow();
    await expect(result).rejects.not.toMatchObject({ timing: expect.anything() });
    expect(sent(1)).toEqual([move]);
  });

const controls = ['gain', 'fadeIn', 'fadeOut'] as const;
type Control = typeof controls[number];
function settingConflict(setting: Control, value: number, revision = 2, parent = 1, id = gain.editId, start = 10) {
  const response = conflict(start, revision, id, parent, { [setting]: value });
  response.headers.set('X-Story-Conflict', 'setting');
  return response;
}

it.each(controls)('accepts an equal final %s and preserves the interleaved move', async setting => {
  const first = { ...gain, kind: setting, before: clip[setting], after: .6 };
  const second = { ...first, editId: cut.editId, before: .6, after: .9 };
  send.mockResolvedValueOnce(settingConflict(setting, .9))
    .mockResolvedValueOnce(reply(move, 1, 3, { [setting]: .9, start: 15 }));
  expect(await syncEdits(base, [first, move, second], signal)).toBe(3);
  expect(sent(1, 1)).toEqual([first, move]);
});

for (const setting of controls) {
  const first = { ...gain, kind: setting, before: clip[setting], after: .6 };
  const second = { ...first, editId: cut.editId, before: .6, after: .9 };
  const comparison = { setting, editId: first.editId, clipId: clip.id, saved: .8, mine: .9, covered: [second.editId] };
  it.each(['mine', 'saved'] as const)('resolves ' + setting + ' before a move using %s and survives a lost reply', async use => {
    const edits = [first, move, second];
    send.mockResolvedValueOnce(settingConflict(setting, .8));
    await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({
      setting: { comparison: { ...comparison, label: 'Line', revision: 2, etag: tag(2) },
        snapshot: timeline(doc({ [setting]: .8 }), 'harbor') },
    });
    const decision = { ...comparison, use, requestId: mine.requestId, revision: 2, etag: tag(2) };
    const replacement = { ...first, editId: mine.requestId, before: .8, after: .9, baseRevision: 2 };
    const own = use === 'mine';
    if (own) {
      send.mockRejectedValueOnce(new TypeError('lost'));
      await expect(syncEdits(base, edits, signal, [decision])).rejects.toThrow('lost');
      send.mockResolvedValueOnce(reply(replacement, 2, 3, { [setting]: .4 }, 4));
    }
    const rev = own ? 5 : 3;
    send.mockResolvedValueOnce(reply(move, 1, rev, { start: 15, [setting]: own ? .4 : .8 }));
    expect(await syncEdits(base, edits, signal, [structuredClone(decision)])).toBe(rev);
    expect(sent(...(own ? [1, 2, 2, 1] : [1, 1]))).toEqual(
      [first, ...(own ? [replacement, replacement] : []), move]);
  });

  it.each(['mine', 'saved'] as const)('checks the confirmed move prefix before choosing %s for ' + setting, async use => {
    const edits = [move, first, second];
    const prefix = () => reply(move, 1, 3, { start: 15, [setting]: .8 });
    send.mockResolvedValueOnce(prefix()).mockResolvedValueOnce(settingConflict(setting, .8, 3, 3, first.editId, 15));
    const dispute = { ...comparison, revision: 3, etag: tag(3) };
    await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({ setting: { comparison: dispute } });
    const decision = { ...dispute, use, requestId: mine.requestId };
    const replacement = { ...first, editId: mine.requestId, before: .8, after: .9, baseRevision: 3 };
    const own = use === 'mine';
    send.mockResolvedValueOnce(prefix());
    if (own) send.mockResolvedValueOnce(reply(replacement, 3, 4, { start: 15, [setting]: .9 }));
    expect(await syncEdits(base, edits, signal, [decision])).toBe(own ? 4 : 3);
    expect(sent(...(own ? [1, 3, 1, 3] : [1, 3, 1]))).toEqual([move, first, move, ...(own ? [replacement] : [])]);
  });
}

it('rechecks a replacement gain after another peer edit and preserves the fade on agreement', async () => {
  const decision = { setting: 'gain', editId: gain.editId, clipId: clip.id, saved: .8, mine: .3, revision: 2,
    etag: tag(2), requestId: mine.requestId, use: 'mine' } as const;
  const fade = { ...gain, editId: last.editId, kind: 'fadeIn', before: .1, after: .7 } as const;
  const edits = [gain, fade];
  send.mockResolvedValueOnce(settingConflict('gain', .5, 3, 2, decision.requestId));
  await expect(syncEdits(base, edits, signal, [decision])).rejects.toMatchObject({
    setting: { comparison: { setting: 'gain', editId: gain.editId, mine: .3, saved: .5, revision: 3 } },
  });
  const next = { ...decision, requestId: cut.editId, revision: 3, etag: tag(3), saved: .5 };
  send.mockResolvedValueOnce(settingConflict('gain', .3, 4, 3, next.requestId))
    .mockResolvedValueOnce(reply(fade, 1, 5, { gain: .3, fadeIn: .7 }));
  expect(await syncEdits(base, edits, signal, [next])).toBe(5);
  expect(sent(2, 3, 1)).toEqual([{ ...gain, editId: decision.requestId, baseRevision: 2, before: .8 },
    { ...gain, editId: next.requestId, baseRevision: 3, before: .5 }, fade]);
});

it.each(['unchanged', 'cache', 'wrong field', 'receipt', 'base', 'id', 'wrong clip'])(
  'keeps unverified setting replies pending (%s)', async issue => {
    const response = settingConflict('gain', issue === 'unchanged' ? .75 : .3, 2, issue === 'base' ? 2 : 1,
      issue === 'id' || issue === 'wrong field' ? move.editId : gain.editId);
    if (issue === 'cache') response.headers.delete('Cache-Control');
    if (issue === 'receipt') response.headers.set('X-Story-Edit-Revision', '2');
    send.mockResolvedValueOnce(issue === 'wrong clip'
      ? Response.json(doc({ gain: .3, audioId: 'other' }), { headers: response.headers, status: 412 }) : response);
    const result = syncEdits(base, issue === 'wrong field' ? [move, gain] : [gain, move], signal);
    await expect(result).rejects.toThrow();
    await expect(result).rejects.not.toMatchObject({ setting: expect.anything() });
    expect(send).toHaveBeenCalledOnce();
  });

it('keeps an undone setting pending when only one revision claims a round trip', async () => {
  const undo = { ...gain, editId: cut.editId, before: gain.after, after: gain.before };
  const response = settingConflict('gain', gain.before, 2);
  response.headers.set('X-Story-Conflict', 'setting-return');
  send.mockResolvedValueOnce(response);
  await expect(syncEdits(base, [gain, undo], signal)).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
});

it('accepts only a proved return to the submitted setting, including a later replacement', async () => {
  const initial = settingConflict('gain', .75, 3);
  initial.headers.set('X-Story-Conflict', 'setting-return');
  send.mockResolvedValueOnce(initial);
  await expect(syncEdits(base, [gain], signal)).rejects.toMatchObject({
    setting: { comparison: { setting: 'gain', saved: .75, mine: .3 } },
  });
  const decision = { setting: 'gain', editId: gain.editId, clipId: clip.id, saved: .8, mine: .3, revision: 2,
    etag: tag(2), requestId: mine.requestId, use: 'mine' } as const;
  const returned = settingConflict('gain', .8, 4, 2, decision.requestId);
  returned.headers.set('X-Story-Conflict', 'setting-return');
  send.mockResolvedValueOnce(returned);
  await expect(syncEdits(base, [gain], signal, [decision])).rejects.toMatchObject({
    setting: { comparison: { setting: 'gain', saved: .8, mine: .3, revision: 4 } },
  });
  const forged = settingConflict('gain', .75, 4, 2, decision.requestId);
  forged.headers.set('X-Story-Conflict', 'setting-return');
  send.mockResolvedValueOnce(forged);
  await expect(syncEdits(base, [gain], signal, [decision])).rejects.not.toMatchObject({ setting: expect.anything() });
});

it.each(['earlier', 'different value', 'different tag'])(
  'does not retire an equal setting inconsistent with the latest access check (%s)', async issue => {
    const checked = { revision: issue === 'earlier' ? 3 : 2,
      etag: issue === 'different tag' ? tag(2).replace('a', 'b') : tag(2),
      project: timeline(doc({ gain: issue === 'different value' ? .4 : .3 }), base.ref.id) };
    send.mockResolvedValueOnce(settingConflict('gain', .3));
    await expect(syncEdits(base, [gain], signal, [], checked)).rejects.toThrow();
  });

it.each(['mine', 'saved'] as const)('compares a move against a peer left trim and applies %s without losing Bed', async use => {
  const bed = { ...move, clipId: 'bed', editId: last.editId, after: 12 };
  const project = { ...base.project, clips: [...base.project.clips, { ...base.project.clips[0], id: 'bed' }] };
  const edits = [move, bed];
  const local = { start: 15, offset: 1.25, duration: 6 };
  const comparison = { ...position, kind: 'timing', initial: leftCut, saved: leftCut, mine: local } as const;
  const answer = (response: Response, changes: object, start = 10) => {
    const body = doc(changes);
    body.project.clips.push({ ...clip, id: 'bed', start });
    return Response.json(body, { status: response.status, headers: response.headers });
  };
  send.mockResolvedValueOnce(answer(dispute(2, move.editId, leftCut), leftCut));
  await expect(syncEdits({ ...base, project }, edits, signal)).rejects.toMatchObject({
    timing: { comparison: { ...comparison, label: 'Line' } },
  });
  const own = use === 'mine';
  const decision = { ...comparison, use, requestId: mine.requestId };
  const request = { ...move, editId: decision.requestId, kind: 'timing', before: leftCut, after: local, baseRevision: 2 } as const;
  if (own) {
    send.mockRejectedValueOnce(new TypeError('lost'));
    await expect(syncEdits({ ...base, project }, edits, signal, [decision])).rejects.toThrow('lost');
    send.mockResolvedValueOnce(answer(reply(request, 2, 3), local));
  }
  const revision = own ? 4 : 3;
  send.mockResolvedValueOnce(answer(reply(bed, 1, revision), own ? local : leftCut, bed.after));
  expect(await syncEdits({ ...base, project }, edits, signal, [structuredClone(decision)])).toBe(revision);
  expect(sent(...(own ? [1, 2, 2, 1] : [1, 1]))).toEqual([move, ...(own ? [request, request] : []), bed]);
});

it('escalates a position to timing over a new peer trim and retains the final queued right handle', async () => {
  const edits = [move, gain, last, trim];
  const remote = { ...leftCut, start: 15 };
  const comparison = { ...position, kind: 'timing', initial: remote, saved: remote, mine: { ...rightCut, start: 18 },
    covered: [last.editId, trim.editId], revision: 3, etag: tag(3) } as const;
  const restored = { ...moved, start: 21 };
  const next = { ...comparison, use: 'mine', requestId: cut.editId } as const;
  send.mockResolvedValueOnce(dispute(3, mine.requestId, remote)).mockResolvedValueOnce(dispute(4, next.requestId, restored));
  await expect(syncEdits(base, edits, signal, [mine])).rejects.toMatchObject({ timing: { comparison } });
  await expect(syncEdits(base, edits, signal, [next])).rejects.toMatchObject({
    timing: { comparison: { ...comparison, revision: 4, etag: tag(4), saved: restored } },
  });
  expect(sent(2, 3)).toEqual([resolved, { ...move, kind: 'timing', editId: cut.editId, baseRevision: 3,
    before: remote, after: comparison.mine }]);
});

it('does not widen a position-only dispute without evidence of changed source boundaries', async () => {
  send.mockResolvedValueOnce(dispute(2, move.editId, moved));
  await expect(syncEdits(base, [move, gain], signal)).rejects.not.toMatchObject({ timing: expect.anything() });
  expect(sent(1)).toEqual([move]);
});

it.each([3, 4])('keeps the Bed receipt parent for a queued trim comparison at R%i', async revision => {
  const bed = { ...move, clipId: 'bed', editId: last.editId, after: 12 };
  const project = { ...base.project, clips: [...base.project.clips, { ...base.project.clips[0], id: 'bed' }] };
  const first = revision === 3 ? { ...trim, after: 4 } : left;
  const edits = [bed, first, gain];
  const remote = revision === 3 ? rightCut : third;
  const local = revision === 3 ? { ...rightCut, duration: 4 } : leftCut;
  const answer = (response: Response, changes: object) => {
    const body = doc(changes);
    body.project.clips.push({ ...clip, id: 'bed', start: bed.after });
    return Response.json(body, { status: response.status, headers: response.headers });
  };
  const prefix = () => answer(reply(bed, 1, 3, remote, revision), remote);
  const conflict = dispute(revision, first.editId, remote);
  conflict.headers.set('X-Story-Base', tag(3));
  send.mockResolvedValueOnce(prefix()).mockResolvedValueOnce(answer(conflict, remote));
  const comparison = { editId: first.editId, clipId: clip.id, revision, etag: tag(revision), kind: 'timing',
    mine: local, saved: remote, initial: null } as const;
  await expect(syncEdits({ ...base, project }, edits, signal)).rejects.toMatchObject({ timing: { comparison } });
  const decision = { ...comparison, use: 'mine', requestId: mine.requestId } as const;
  const request = { ...first, editId: mine.requestId, kind: 'timing', before: remote, after: local,
    baseRevision: revision } as const;
  send.mockResolvedValueOnce(prefix()).mockResolvedValueOnce(answer(reply(request, revision, revision + 1), local))
    .mockResolvedValueOnce(answer(reply(gain, 3, revision + 2), { ...local, gain: .3 }));
  expect(await syncEdits({ ...base, project }, edits, signal, [decision])).toBe(revision + 2);
  expect(sent(1, 3, 1, revision, 3)).toEqual([bed, first, bed, request, gain]);
});

it('combines a left handle after an acknowledged move over a peer right cut', async () => {
  const remote = { ...rightCut, start: 15 };
  const combined = { ...joint, start: 16 };
  const edits = [move, left, gain];
  const dispute = edges(remote);
  dispute.headers.set('ETag', tag(3));
  dispute.headers.set('X-Story-Base', tag(3));
  const prefix = () => reply(move, 1, 3, remote);
  send.mockResolvedValueOnce(prefix()).mockResolvedValueOnce(dispute);
  const decision = { ...edge, revision: 3, etag: tag(3), saved: remote, combined };
  await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({ edges: { decision } });
  const request = { ...left, kind: 'timing', before: remote, after: combined, baseRevision: 3 } as const;
  send.mockResolvedValueOnce(prefix()).mockResolvedValueOnce(reply(request, 3, 4, combined))
    .mockResolvedValueOnce(reply(gain, 3, 5, { ...combined, gain: .3 }));
  expect(await syncEdits(base, edits, signal, [decision])).toBe(5);
  expect(sent(1, 3, 1, 3, 3)).toEqual([move, left, move, request, gain]);
});

const origin = { start: 10, offset: 1.25, duration: 6 };
function restoredMarker(kind: 'timing-return' | 'move-return', id: string, timing = origin, revision = 3, parent = 1) {
  const answer = conflict(timing.start, revision, id, parent, timing);
  answer.headers.set('X-Story-Conflict', kind);
  return answer;
}

const bed = { ...move, clipId: 'bed', editId: last.editId, after: 12 };
const withBed = { ...base, project: { ...base.project, clips: [...base.project.clips,
  { ...base.project.clips[0], id: bed.clipId }] } };
function bedReply(response: Response, changes: object, start = 10) {
  const body = doc(changes);
  body.project.clips.push({ ...clip, id: bed.clipId, start });
  return Response.json(body, { status: response.status, headers: response.headers });
}

for (const first of [move, left, trim]) {
  it.each(['mine', 'saved'] as const)(
    'presents a fresh ' + first.kind + ' choice when the peer restores the original and applies %s before Bed', async use => {
      const positional = first.kind === 'move';
      const marker = positional ? 'move-return' : 'timing-return';
      const local = positional ? { ...origin, start: first.after } : first.kind === 'trimStart' ? leftCut : rightCut;
      const edits = [first, bed];
      const fields = { editId: first.editId, clipId: clip.id, revision: 3, etag: tag(3) };
      const comparison = positional ? { ...fields, mine: first.after, saved: origin.start } :
        { ...fields, kind: 'timing' as const, initial: null, mine: local, saved: origin };
      send.mockResolvedValueOnce(bedReply(restoredMarker(marker, first.editId), origin));
      await expect(syncEdits(withBed, edits, signal)).rejects.toMatchObject(
        positional ? { move: comparison } : { timing: { comparison } });
      const decision = { ...comparison, requestId: mine.requestId, use };
      const own = use === 'mine';
      const request = { ...first, editId: decision.requestId, baseRevision: 3,
        ...(positional ? {} : { kind: 'timing', before: origin, after: local }) };
      if (own) {
        send.mockRejectedValueOnce(new TypeError('lost'));
        await expect(syncEdits(withBed, edits, signal, [decision])).rejects.toThrow('lost');
        send.mockResolvedValueOnce(bedReply(reply({ ...first, editId: mine.requestId }, 3, 4), local));
      }
      const rev = own ? 5 : 4;
      send.mockResolvedValueOnce(bedReply(reply(bed, 1, rev), own ? local : origin, bed.after));
      expect(await syncEdits(withBed, edits, signal, [structuredClone(decision)])).toBe(rev);
      expect(sent(...(own ? [1, 3, 3, 1] : [1, 1]))).toEqual([first, ...(own ? [request, request] : []), bed]);
    });
}

it('checks a timing return against the attempted replacement, including a previous automatic pair', async () => {
  const revised = { ...refreshed, revision: 4, etag: tag(4), saved: rightCut };
  send.mockResolvedValueOnce(restoredMarker('timing-return', left.editId, rightCut, 4, 2));
  await expect(syncEdits(base, [left], signal, [edge])).rejects.toMatchObject({ timing: { comparison: revised } });
  const pick = { ...revised, use: 'mine', requestId: mine.requestId } as const;
  send.mockResolvedValueOnce(restoredMarker('timing-return', pick.requestId, rightCut, 6, 4));
  await expect(syncEdits(base, [left], signal, [pick])).rejects.toMatchObject({
    timing: { comparison: { ...revised, revision: 6, etag: tag(6) } },
  });
  expect(sent(2, 4).map(edit => edit.editId)).toEqual([left.editId, pick.requestId]);
});

it('verifies a move return after an independent right cut and a peer left undo during the choice', async () => {
  const peer = { ...origin, duration: 4 };
  const comparison = { ...position, saved: origin.start, savedDuration: peer.duration, revision: 4, etag: tag(4) };
  send.mockResolvedValueOnce(restoredMarker('move-return', move.editId, peer, 4));
  await expect(syncEdits(base, [move, last], signal)).rejects.toMatchObject({ move: comparison });
  const selected = { ...comparison, use: 'mine', requestId: mine.requestId } as const;
  send.mockResolvedValueOnce(restoredMarker('timing-return', selected.requestId, peer, 6, 4));
  await expect(syncEdits(base, [move, last], signal, [selected])).rejects.toMatchObject({
    move: { ...comparison, revision: 6, etag: tag(6) },
  });
  send.mockResolvedValueOnce(restoredMarker('timing-return', selected.requestId, origin, 6, 4));
  const forged = syncEdits(base, [move, last], signal, [selected]);
  await expect(forged).rejects.toThrow();
  await expect(forged).rejects.not.toMatchObject({ move: expect.anything() });
});

it('offers full timing for a coupled move return but only start for a pure move after a peer left undo', async () => {
  send.mockResolvedValueOnce(restoredMarker('move-return', move.editId));
  await expect(syncEdits(base, [move, left], signal)).rejects.toMatchObject({
    timing: { comparison: { mine: placement, saved: origin, covered: [left.editId] } },
  });
  send.mockResolvedValueOnce(restoredMarker('timing-return', move.editId));
  await expect(syncEdits(base, [move], signal)).rejects.toMatchObject({ move: { mine: 15, saved: 10 } });
});

it.each(['move value', 'move offset', 'timing value', 'version', 'wrong kind', 'missing cache', 'proof'])(
  'rejects unproved restored timing (%s)', async issue => {
    const edit = issue.startsWith('move') ? move : left;
    const response = restoredMarker(edit.kind === 'move' || issue === 'wrong kind' ? 'move-return' : 'timing-return',
      edit.editId, issue === 'move offset' ? { ...origin, offset: 2 } :
        issue.endsWith('value') ? moved : origin, issue === 'version' ? 2 : 3);
    if (issue === 'missing cache') response.headers.delete('Cache-Control');
    if (issue === 'proof') response.headers.set('X-Story-Edit-Revision', '3');
    send.mockResolvedValueOnce(response);
    const result = syncEdits(base, [edit, gain], signal);
    await expect(result).rejects.toThrow();
    await expect(result).rejects.not.toMatchObject({ move: expect.anything() });
    await expect(result).rejects.not.toMatchObject({ timing: expect.anything() });
    expect(sent(1)).toEqual([edit]);
  });

async function matchingDecision(attempt: Promise<number>) {
  try { await attempt; }
  catch (error) {
    if (error instanceof OfflineConflict && error.edges && 'matched' in error.edges.decision) return error.edges.decision;
    throw error;
  }
  throw new Error('Expected a durable match before the next gesture');
}

it.each([false, true])('retires only matching right cuts, keeping the same-clip move and Bed (repeated trim %s)', async repeated => {
  const final = repeated ? { ...rightCut, duration: cut.after } : rightCut;
  const current = { ...final, start: move.after };
  const edits = [trim, move, ...(repeated ? [cut] : []), bed];
  send.mockResolvedValueOnce(bedReply(dispute(2, trim.editId, final), final))
    .mockResolvedValueOnce(bedReply(reply(move, 1, 3), current))
    .mockRejectedValueOnce(new TypeError('lost'));
  const decision = await matchingDecision(syncEdits(withBed, edits, signal));
  expect(decision).toMatchObject({ editId: trim.editId, rightOnly: true, use: 'saved', mine: final, saved: final });
  if (!('kind' in decision)) throw new Error('Expected a matching end');
  expect(decision.covered).toEqual(repeated ? [cut.editId] : undefined);
  await expect(syncEdits(withBed, edits, signal, [decision])).rejects.toThrow('lost');
  send.mockResolvedValueOnce(bedReply(reply(move, 1, 3, current, 4), current, bed.after))
    .mockResolvedValueOnce(bedReply(reply(bed, 3, 4), current, bed.after));
  expect(await syncEdits(withBed, edits, signal, [structuredClone(decision)])).toBe(4);
  expect(sent(1, 1, 3, 1, 3)).toEqual([trim, move, bed, move, bed]);
});

it('settles duration four to three independently of moves one to two and Bed 0.6 to 0.8', async () => {
  const body = (duration: number, start: number, bedStart: number) => {
    const data = doc({ start, duration, offset: 0 });
    data.project.clips.push({ ...clip, id: 'bed', start: bedStart });
    return data;
  };
  const project = timeline(body(4, 1, .6), 'harbor');
  const right = { ...trim, before: 4, after: 3 };
  const shift = { ...move, before: 1, after: 2 };
  const other = { ...bed, before: .6, after: .8 };
  send.mockResolvedValueOnce(Response.json(body(3, 1, .6), { status: 412, headers: dispute(2).headers }))
    .mockResolvedValueOnce(Response.json(body(3, 2, .6), { headers: reply(shift, 1, 3).headers }))
    .mockResolvedValueOnce(Response.json(body(3, 2, .8), { headers: reply(other, 3, 4).headers }));
  const edits = [right, shift, other];
  const decision = await matchingDecision(syncEdits({ ...base, project }, edits, signal));
  expect(await syncEdits({ ...base, project }, edits, signal, [decision])).toBe(4);
  expect(sent(1, 1, 3)).toEqual([right, shift, other]);
});

const peerEnd = { ...moved, duration: 4 };
const rightChoice = { ...position, editId: trim.editId, revision: 3, etag: tag(3), kind: 'timing',
  rightOnly: true, initial: null, mine: { ...moved, duration: 5 }, saved: peerEnd } as const;
function endConflict(saved: typeof peerEnd & { gain?: number } = peerEnd, revision = 3, parent = 1, id = trim.editId) {
  const answer = dispute(revision, id, saved);
  answer.headers.set('X-Story-Base', tag(parent));
  return answer;
}

it.each(['mine', 'saved'] as const)('keeps a peer move when choosing %s duration before gain', async use => {
  const edits = [trim, gain];
  send.mockResolvedValueOnce(endConflict());
  await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({ timing: { comparison: rightChoice } });
  const decision = { ...rightChoice, use, requestId: mine.requestId };
  const request = { ...trim, before: 4, editId: mine.requestId, baseRevision: 3 };
  const own = use === 'mine';
  const current = own ? rightChoice.mine : peerEnd;
  if (own) send.mockResolvedValueOnce(reply(request, 3, 4, current));
  send.mockResolvedValueOnce(reply(gain, 1, own ? 5 : 4, { ...current, gain: .3 }));
  expect(await syncEdits(base, edits, signal, [decision])).toBe(own ? 5 : 4);
  expect(sent(...(own ? [1, 3, 1] : [1, 1]))).toEqual([trim, ...(own ? [request] : []), gain]);
});

it.each(['mine', 'saved'] as const)('keeps a queued move and gain between right cuts when selecting %s', async use => {
  const edits = [trim, { ...move, after: 14 }, gain, { ...cut, after: 3 }];
  const remote = { ...peerEnd, start: 10 };
  const comparison = { ...rightChoice, revision: 2, etag: tag(2), saved: remote, mine: third, covered: [cut.editId] };
  send.mockResolvedValueOnce(endConflict(remote, 2));
  await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({ timing: { comparison } });
  const decision = { ...comparison, requestId: mine.requestId, use };
  const request = { ...trim, editId: mine.requestId, before: 4, after: 3, baseRevision: 2 };
  const own = use === 'mine';
  if (own) send.mockResolvedValueOnce(reply(request, 2, 3, third));
  const rev = own ? 4 : 3;
  const current = { ...peerEnd, duration: own ? 3 : 4 };
  send.mockResolvedValueOnce(reply(edits[1], 1, rev, current))
    .mockResolvedValueOnce(reply(gain, rev, rev + 1, { ...current, gain: .3 }));
  expect(await syncEdits(base, edits, signal, [decision])).toBe(rev + 1);
  expect(sent(...(own ? [1, 2, 1, rev] : [1, 1, rev]))).toEqual([trim, ...(own ? [request] : []), edits[1], gain]);
});

it('rebases a disputed end on the latest move after a second race and replays its exact lost receipt', async () => {
  const edits = [gain, trim];
  const peer = { ...peerEnd, start: 16, duration: 3 };
  const prefix = () => reply(gain, 1, 3, { ...peer, gain: .3 }, 5);
  const first = { ...rightChoice, use: 'mine', requestId: mine.requestId } as const;
  const newer = { ...first, revision: 5, etag: tag(5), mine: { ...peer, duration: 5 }, saved: peer, requestId: cut.editId };
  send.mockResolvedValueOnce(prefix()).mockResolvedValueOnce(endConflict({ ...peer, gain: .3 }, 5, 3, first.requestId));
  await expect(syncEdits(base, edits, signal, [first])).rejects.toMatchObject({
    timing: { comparison: { rightOnly: true, mine: newer.mine, saved: peer, revision: 5 } },
  });
  send.mockResolvedValueOnce(prefix()).mockRejectedValueOnce(new TypeError('lost'));
  await expect(syncEdits(base, edits, signal, [newer])).rejects.toThrow('lost');
  const now = { ...peer, gain: .3, start: 18, duration: 2 };
  send.mockResolvedValueOnce(reply(gain, 1, 3, now, 7)).mockResolvedValueOnce(reply(cut, 5, 6, now, 7));
  expect(await syncEdits(base, edits, signal, [structuredClone(newer)])).toBe(7);
  const request = { ...trim, before: 3, editId: cut.editId, baseRevision: 5 };
  expect(sent(1, 3, 1, 5, 1, 5)).toEqual([gain, { ...trim, before: 4, editId: first.requestId,
    baseRevision: 3 }, gain, request, gain, request]);
});

it.each(['merged', 'replay', 'choice', 'old choice', 'absent', 'stale', 'changed media'])(
  'checks the title proof on offline sync (%s)', async mode => {
    const reissue = mode === 'choice' || mode === 'old choice';
    const request = reissue ? { ...trim, editId: mine.requestId, before: 4, baseRevision: 3 } : trim;
    const current = doc({ start: 14, duration: 5 });
    current.project.name = 'New title';
    if (mode === 'changed media') current.project.clips[0].audioId = 'foreign';
    const headers = reply(request, reissue ? 3 : 1, mode === 'replay' ? 2 : 4, {}, 4).headers;
    if (mode !== 'absent' && !reissue) headers.set('X-Story-Title-ETag', tag(mode === 'stale' ? 3 : 4));
    send.mockResolvedValueOnce(Response.json(current, { headers }));
    const decision = { ...rightChoice, use: 'mine', requestId: mine.requestId,
      ...(mode === 'choice' && { savedTitle: current.project.name }) } as const;
    const result = syncEdits(base, [trim], signal, reissue ? [decision] : [],
      reissue ? { revision: 4, etag: tag(4), project: timeline(current, 'harbor') } : undefined);
    if (['old choice', 'absent', 'stale', 'changed media'].includes(mode)) await expect(result).rejects.toThrow();
    else expect(await result).toBe(4);
    expect(sent(reissue ? 3 : 1)).toEqual([request]);
  });

it('accepts a verified rename on the conflicting revision before comparing a right cut', async () => {
  const current = doc(peerEnd);
  current.project.name = 'New title';
  const headers = endConflict().headers;
  headers.set('X-Story-Title-ETag', tag(3));
  send.mockResolvedValueOnce(Response.json(current, { status: 412, headers }));
  await expect(syncEdits(base, [trim], signal)).rejects.toMatchObject({
    timing: { comparison: { ...rightChoice, savedTitle: current.project.name }, snapshot: timeline(current, 'harbor') },
  });
});

it('checks a new opposing handle against the last selected end before offering the combined duration', async () => {
  const current = { start: 15, offset: 2.25, duration: 3 };
  const chosen = { ...rightChoice, use: 'mine', requestId: mine.requestId } as const;
  const opposing = (timing: typeof current) => {
    const response = endConflict(timing, 4, 3, chosen.requestId);
    response.headers.set('X-Story-Conflict', 'edges');
    return response;
  };
  send.mockResolvedValueOnce(opposing(current)).mockResolvedValueOnce(opposing({ ...current, start: 11 }));
  await expect(syncEdits(base, [trim], signal, [chosen])).rejects.toMatchObject({
    timing: { comparison: { mine: { ...current, duration: 4 }, saved: current, rightOnly: true, initial: current } },
  });
  await expect(syncEdits(base, [trim], signal, [chosen])).rejects.toThrow(/could not be verified/);
  const combined = { ...chosen, mine: { ...current, duration: 4 }, saved: current, initial: current,
    requestId: cut.editId, revision: 4, etag: tag(4) };
  send.mockResolvedValueOnce(reply(cut, 4, 5, combined.mine));
  expect(await syncEdits(base, [trim], signal, [combined])).toBe(5);
  expect(sent(3, 3, 4)[2]).toEqual({ ...trim, before: 3, after: 4, baseRevision: 4, editId: cut.editId });
});

it.each(['mine', 'saved'] as const)('preserves a move and gain prefix before choosing %s duration', async use => {
  const edits = [move, gain, trim];
  const remote = { ...peerEnd, start: move.after, gain: .3 };
  const first = () => reply(move, 1, 3, remote, 4);
  const second = () => reply(gain, 3, 4, remote);
  send.mockResolvedValueOnce(first()).mockResolvedValueOnce(second()).mockResolvedValueOnce(endConflict(remote, 4, 4));
  const comparison = { ...rightChoice, saved: { ...peerEnd, start: move.after }, revision: 4, etag: tag(4),
    mine: { ...rightChoice.mine, start: move.after } };
  await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({ timing: { comparison } });
  const chosen = { ...comparison, requestId: mine.requestId, use };
  const request = { ...trim, editId: chosen.requestId, baseRevision: 4, before: 4 };
  send.mockResolvedValueOnce(first()).mockResolvedValueOnce(second());
  const own = use === 'mine';
  if (own) send.mockResolvedValueOnce(reply(request, 4, 5, { ...remote, duration: 5 }));
  expect(await syncEdits(base, edits, signal, [chosen])).toBe(own ? 5 : 4);
  expect(sent(1, 3, 4, 1, 3, ...(own ? [4] : []))).toEqual([...edits, move, gain, ...(own ? [request] : [])]);
});

it('keeps a single local move from 10 to 14 after accepting the saved end at four', async () => {
  const edits = [trim, { ...move, after: 14 }];
  const remote = { ...peerEnd, start: 10 };
  const comparison = { ...rightChoice, revision: 2, etag: tag(2), saved: remote, mine: rightCut };
  send.mockResolvedValueOnce(endConflict(remote, 2));
  await expect(syncEdits(base, edits, signal)).rejects.toMatchObject({ timing: { comparison } });
  send.mockResolvedValueOnce(reply(edits[1], 1, 3, peerEnd));
  expect(await syncEdits(base, edits, signal, [{ ...comparison, requestId: mine.requestId, use: 'saved' }])).toBe(3);
  expect(sent(1, 1)).toEqual(edits);
});

it('rechecks a restored end against the selected placement, even after a move', async () => {
  const first = { ...rightChoice, use: 'mine', requestId: mine.requestId } as const;
  send.mockResolvedValueOnce(restoredMarker('timing-return', first.requestId, first.saved, 5, 3));
  await expect(syncEdits(base, [trim], signal, [first])).rejects.toMatchObject({
    timing: { comparison: { ...rightChoice, revision: 5, etag: tag(5) } },
  });
  send.mockResolvedValueOnce(restoredMarker('timing-return', first.requestId, origin, 5, 3));
  await expect(syncEdits(base, [trim], signal, [first])).rejects.toThrow(/could not confirm/i);
});

it.each(['mine', 'saved'] as const)('keeps the selected duration when a new left trim races a queued move (%s)', async use => {
  const edits = [trim, move];
  const first = { ...rightChoice, saved: { ...peerEnd, start: 10 }, mine: rightCut, revision: 2, etag: tag(2),
    use: 'saved', requestId: mine.requestId } as const;
  const peer = { ...leftCut, duration: 3 };
  const comparison = { ...position, kind: 'timing', initial: peer, saved: peer, mine: { ...first.saved, start: 15 },
    revision: 3, etag: tag(3) } as const;
  send.mockResolvedValueOnce(endConflict(peer, 3, 1, move.editId));
  await expect(syncEdits(base, edits, signal, [first])).rejects.toMatchObject({ timing: { comparison } });
  const second = { ...comparison, use, requestId: cut.editId };
  const own = use === 'mine';
  if (own) send.mockResolvedValueOnce(reply(cut, 3, 4, comparison.mine));
  expect(await syncEdits(base, edits, signal, structuredClone([first, second]))).toBe(own ? 4 : 3);
  expect(sent(...(own ? [1, 3] : [1]))).toEqual([move, ...(own ? [
    { ...move, editId: cut.editId, kind: 'timing', baseRevision: 3, before: peer, after: comparison.mine },
  ] : [])]);
});

it.each(['mine', 'saved'] as const)('keeps a move separate after a second, opposing %s cut', async use => {
  const peer = { ...leftCut, duration: 3 };
  const chosen = { ...rightChoice, use, requestId: mine.requestId, initial: peer, saved: peer, mine: joint };
  const own = use === 'mine';
  const newer = own ? 4 : 3;
  const current = chosen[use];
  const prefix = () => {
    if (own) send.mockResolvedValueOnce(reply({ ...trim, editId: chosen.requestId }, 3, 4, joint));
  };
  prefix();
  send.mockResolvedValueOnce(endConflict(current, newer, 1, move.editId));
  const drag = { ...position, saved: 11, mine: 15, revision: newer, etag: tag(newer) };
  await expect(syncEdits(base, [trim, move], signal, [chosen])).rejects.toMatchObject({ move: drag });
  const decision = { ...drag, use: 'mine', requestId: cut.editId } as const;
  prefix();
  send.mockResolvedValueOnce(reply(cut, newer, newer + 1, { ...current, start: 15 }));
  expect(await syncEdits(base, [trim, move], signal, [chosen, decision])).toBe(newer + 1);
  expect(sent(...(own ? [3, 1, 3, 4] : [1, 3])).at(-1)).toEqual({
    ...move, editId: cut.editId, baseRevision: newer, before: 11,
  });
});

it('keeps the selected peer start in a full comparison if the next opposing cut crosses the chosen end', async () => {
  const chosen = { ...rightChoice, mine: { ...rightChoice.mine, duration: 2 }, use: 'mine', requestId: mine.requestId } as const;
  const peer = { start: 17, offset: 4.25, duration: 1 };
  const response = endConflict(peer, 4, 3, chosen.requestId);
  response.headers.set('X-Story-Conflict', 'edges');
  send.mockResolvedValueOnce(response);
  await expect(syncEdits(base, [{ ...trim, after: 2 }], signal, [chosen])).rejects.toMatchObject({
    timing: { comparison: { mine: chosen.mine, saved: peer, initial: chosen.mine } },
  });
});

it('never reclaims an interleaved move after both position and end match', async () => {
  const edits = [move, trim, last, gain];
  const current = { ...rightCut, start: last.after };
  send.mockResolvedValueOnce(conflict(last.after, 3, move.editId, 1, current))
    .mockResolvedValueOnce(endConflict(current))
    .mockResolvedValueOnce(reply(gain, 1, 4, { ...current, gain: gain.after }));
  const decision = await matchingDecision(syncEdits(base, edits, signal));
  expect(await syncEdits(base, edits, signal, [decision])).toBe(4);
  expect(sent(1, 1, 1)).toEqual([move, trim, gain]);
});

it('keeps the final matching start if a new left cut races the independent end', async () => {
  const edits = [move, trim, last, gain];
  const current = { ...leftCut, start: 19 };
  send.mockResolvedValueOnce(conflict(last.after)).mockResolvedValueOnce(endConflict(current));
  const decision = await matchingDecision(syncEdits(base, edits, signal));
  const result = syncEdits(base, edits, signal, [decision]);
  await expect(result).rejects.toMatchObject({ timing: { comparison: {
    editId: trim.editId, mine: { ...rightCut, start: last.after }, saved: current,
  } } });
  await expect(result).rejects.not.toMatchObject({ timing: { comparison: { covered: expect.anything() } } });
  expect(sent(1, 1)).toEqual([move, trim]);
});
