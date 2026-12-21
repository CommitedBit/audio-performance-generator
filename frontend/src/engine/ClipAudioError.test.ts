import { expect, it } from 'vitest';
import { ClipAudioError, decodeClip, OfflineFileError } from './ClipAudioError';

it('keeps a project-wide offline error separate from individual clip problems', async () => {
  const first = { id: 'a', projectId: 'story', trackId: 't', blobId: 'a', start: 0, offset: 0, duration: 1 };
  const issue = new OfflineFileError('Reconnect to check access.');
  await expect(decodeClip({} as AudioContext, first, async () => { throw issue; })).rejects.toBe(issue);
});

it('keeps the actual damaged clip when one offline inspection rejects several loads', async () => {
  const first = { id: 'a', projectId: 'story', trackId: 't', blobId: 'a', start: 0, offset: 0, duration: 1 };
  const issue = new ClipAudioError({ ...first, id: 'b', blobId: 'b' }, 'damaged');
  await expect(decodeClip({} as AudioContext, first, async () => { throw issue; })).rejects.toBe(issue);
});
