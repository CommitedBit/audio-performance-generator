import { beforeEach, expect, it } from 'vitest';
import store from './useProjectStore';
import { trimClip } from '../lib/trim';

const line = { id: 'line', trackId: 'voice', audioId: 'recording', projectId: 'harbor', blobId: 'cache',
  label: 'A private prompt', start: 10, offset: 2, duration: 6, sourceDuration: 9, gain: 1, fadeIn: 0, fadeOut: 0 };
const project = { ...store.getInitialState().project, id: 'harbor', clips: [line] };
const server = { id: project.id, role: 'editor' as const, accountId: 'a', revision: 5, etag: 'five', clean: project };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const edits = () => store.getState().pendingEdits;

beforeEach(() => {
  store.setState({ ...store.getInitialState(), project, server }, true);
});

it.each([
  ['move', { start: 14 }, 10, 14],
  ['trimEnd', trimClip(line, 'right', -1), 6, 5],
  ['trimStart', trimClip(line, 'left', 1), 2, 3],
  ['gain', { gain: 0 }, 1, 0],
  ['fadeIn', { fadeIn: 0.5 }, 0, 0.5],
  ['fadeOut', { fadeOut: 0.3 }, 0, 0.3],
] as const)('records just the %s intent and its starting revision', (kind, patch, before, after) => {
  store.getState().updateClip('line', patch);
  expect(edits()).toEqual([{ editId: expect.stringMatching(uuid), projectId: 'harbor', clipId: 'line',
    baseRevision: 5, kind, before, after }]);
  expect(store.getState().project.clips).toEqual([{ ...line, ...patch }]);
  expect(store.getState().server).toBe(server);
});

it('keeps actual, clamped handle values, including when an earlier trim is undone', () => {
  const { updateClip } = store.getState();
  updateClip('line', trimClip(line, 'right', -20));
  const short = store.getState().project.clips[0];
  updateClip('line', trimClip(short, 'right', 30));
  expect(edits()).toMatchObject([
    { kind: 'trimEnd', before: 6, after: 0.1 }, { kind: 'trimEnd', before: 0.1, after: 7 },
  ]);
});

it('keeps distinct identities for repeated gestures and each independent setting', () => {
  const { moveClip, updateClip } = store.getState();
  moveClip('line', 14);
  const first = edits()[0];
  moveClip('line', 10);
  moveClip('line', 14);
  updateClip('line', { gain: 1, fadeOut: 0.25, fadeIn: 0.5 });
  expect(edits()[0]).toBe(first);
  expect(edits().map(e => [e.kind, e.before, e.after])).toEqual([
    ['move', 10, 14], ['move', 14, 10], ['move', 10, 14], ['fadeIn', 0, 0.5], ['fadeOut', 0, 0.25],
  ]);
  expect(new Set(edits().map(e => e.editId)).size).toBe(5);
});

it('never records local-only, locked, missing or unchanged edits', () => {
  const { moveClip, updateClip } = store.getState();
  moveClip('absent', 12);
  updateClip('line', trimClip(line, 'right', 0));
  moveClip('line', 10);
  store.setState({ server: { ...server, role: 'viewer' } });
  moveClip('line', 12);
  expect(store.getState().project).toBe(project);
  store.setState({ server: undefined });
  moveClip('line', 8);
  expect(store.getState().project.clips[0].start).toBe(8);
  expect(edits()).toEqual([]);
});
