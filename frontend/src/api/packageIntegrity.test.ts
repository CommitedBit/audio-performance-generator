import { afterEach, expect, it, vi } from 'vitest';
import type { Package } from './downloads';
import { normalizeRecovery, recoveryPackage, sealPackage, verifyPackage, verifyRecovery } from './packageIntegrity';

const signal = new AbortController().signal;
const hash = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const blob = (data = 'abc', type = 'audio/wav') => new Blob([data], { type });
const tag = '"3-' + 'a'.repeat(64) + '"';

function sample(): Package {
  const clip = { id: 'c', trackId: 't', audioId: 'a', label: 'Waves', start: 2, offset: 1, duration: 2,
    sourceDuration: 7, gain: .5, fadeIn: 0, fadeOut: 0 };
  return {
    format: 1, accountId: 'ada', projectId: 'sea', role: 'editor', checkedAt: 150, revision: 3, etag: tag,
    document: { schemaVersion: 1, project: { id: 'sea', name: 'Sea',
      tracks: [{ id: 't', name: 'Sound', type: 'sfx' }],
      clips: [clip, { ...clip, id: 'd', offset: 3 }, { ...clip, id: 'e', audioId: 'b' }] } },
    drafts: { voice: [{ id: 'line', revision: 2, text: ' 🎧\n', settings: { model: 'm', voice: '', seconds: null } }],
      music: [], sfx: [] },
    audio: ['a', 'b'].map(audioId => ({ audioId, bytes: 3, duration: 7, sha256: hash, blob: blob() })),
  };
}
const read = (value: unknown) => verifyPackage(value, 'ada', 'sea', signal);
afterEach(() => { vi.restoreAllMocks(); });

it('seals normalized metadata once and reads each distinct full source once on verification', async () => {
  const source = sample();
  const reads = source.audio.map(a => vi.spyOn(a.blob, 'arrayBuffer'));
  const value = await sealPackage(source, signal);
  reads.forEach(read => expect(read).not.toHaveBeenCalled());
  // Pin the digest across releases and across different object-key orderings.
  expect(value.integrity).toBe('b472e792964acae0bc7ab31deeda8975343270341bfb3cd645009d1767cd52be');
  const line = value.drafts.voice[0];
  line.settings = { seconds: null, voice: '', model: 'm' };
  const reordered = Object.fromEntries(Object.entries(value).reverse());
  await expect(read(reordered)).resolves.toEqual(value);
  reads.forEach(read => expect(read).toHaveBeenCalledTimes(1));
});

it('keeps the original seal with the work but never copies a recording into recovery metadata', async () => {
  const source = await sealPackage(sample(), signal);
  const copy = recoveryPackage(source);
  expect(copy.audio).toEqual(source.audio.map(({ blob, ...fields }) => ({ ...fields, type: blob.type })));
  expect(copy.integrity).toBe('b472e792964acae0bc7ab31deeda8975343270341bfb3cd645009d1767cd52be');
  expect(await verifyRecovery(structuredClone(copy), 'ada', 'sea', signal)).toEqual(copy);
  await expect(read(copy)).rejects.toThrow();
  expect(() => normalizeRecovery({ ...copy, integrity: 'unknown' })).toThrow();
  await expect(verifyRecovery(source, 'ada', 'sea', signal)).rejects.toThrow();
  expect(() => normalizeRecovery({ ...copy, audio: [source.audio[0], copy.audio[1]] })).toThrow();
  await expect(verifyRecovery(copy, 'other', 'sea', signal)).rejects.toThrow();
  await expect(verifyRecovery(copy, 'ada', 'another', signal)).rejects.toThrow();
  await expect(verifyRecovery(copy, 'ada', 'sea', AbortSignal.abort())).rejects.toThrow();
});

it.each(['mime','hash','take','clip','grant','draft','extra','type','version','length','missing'])(
  'refuses modified recovery metadata (%s)', async fault => {
    const copy = recoveryPackage(await sealPackage(sample(), signal));
    if (fault === 'mime') copy.audio[0].type = 'audio/mpeg';
    if (fault === 'type') copy.audio[0].type = 'text/plain';
    if (fault === 'hash') copy.audio[0].sha256 = 'f'.repeat(64);
    if (fault === 'take') copy.audio[0].audioId = 'unknown';
    if (fault === 'clip') copy.document.project.clips[0].start += 1;
    if (fault === 'grant') copy.checkedAt++;
    if (fault === 'draft') copy.drafts.voice[0].text = 'another';
    if (fault === 'version') Object.assign(copy, { format: 9 });
    if (fault === 'extra') Object.assign(copy.audio[0], { blob: blob() });
    if (fault === 'length') copy.audio[0].bytes--;
    if (fault === 'missing') copy.audio.pop();
    await expect(verifyRecovery(copy, 'ada', 'sea', signal)).rejects.toThrow();
  });

it('verifies an empty title-only project for its owner', async () => {
  const source = sample();
  source.document.project.clips = [];
  Object.assign(source, { role: 'owner', revision: 0, etag: tag.replace('3-', '0-'), audio: [] });
  const value = await sealPackage(source, signal);
  await expect(read(value)).resolves.toEqual(value);
});

it('requires the correct account, project and original seal even for well-formed files', async () => {
  const value = await sealPackage(sample(), signal);
  await expect(verifyPackage(value, 'bee', 'sea', signal)).rejects.toThrow();
  await expect(verifyPackage(value, 'ada', 'lake', signal)).rejects.toThrow();
  await expect(read(sample())).rejects.toThrow();
  await expect(read({ ...value, privateTakes: [] })).rejects.toThrow();
  await expect(read({ ...value, integrity: '0'.repeat(64) })).rejects.toThrow();
});

it('detects changed metadata even when all changed files and descriptors agree', async () => {
  const value = await sealPackage(sample(), signal);
  const { document, drafts, audio } = value;
  for (const patch of [
    { role: 'owner' }, { checkedAt: 151 }, { etag: tag.replace('a', 'b') },
    { document: { ...document, project: { ...document.project, name: 'Bay' } } },
    { drafts: { ...drafts, voice: [] } },
    { audio: audio.map(a => ({ ...a, blob: blob('abc', 'audio/mpeg') })) },
    { audio: audio.map(a => ({ ...a, blob: blob('xyz'),
      sha256: '3608bca1e44ea6c4d268eb6db02260269892c0b42b86bbf1e77a6fa16c3c9282' })) },
  ]) await expect(read({ ...value, ...patch })).rejects.toThrow();
  drafts.voice[0].text = 'Changed';
  await expect(read(value)).rejects.toThrow();
});

it('refuses malformed headers, draft variants and invalid timelines even before sealing', async () => {
  const source = sample();
  const { document, drafts } = source;
  const [line] = drafts.voice;
  for (const patch of [
    { format: 2 }, { accountId: ' ' }, { role: 'viewer' }, { checkedAt: 0 }, { checkedAt: 9e15 }, { revision: 2 },
    { revision: 0, etag: tag.replace('3-', '0-') }, { etag: tag.slice(0, -1) },
    { etag: tag.replace('3-', '03-') }, { projectId: 'other' }, { samples: [] },
    { document: { ...document, project: { ...document.project, clips: new Array(1) } } },
    { drafts: { ...drafts, voice: Object.assign([line], { extra: true }) } },
    { drafts: { ...drafts, voice: [line, line] } }, { drafts: { ...drafts, extra: [] } },
    { drafts: { ...drafts, voice: [{ ...line, text: '\ud800' }] } },
    { drafts: { ...drafts, voice: [{ ...line, author: 'x' }] } },
    { drafts: { ...drafts, voice: [{ ...line, settings: { ...line.settings, extra: '' } }] } },
  ]) await expect(sealPackage({ ...source, ...patch } as Package, signal)).rejects.toThrow();
});

it('requires a one-to-one match with complete recordings for every trim', async () => {
  const source = sample();
  const [a, b] = source.audio;
  for (const audio of [
    [a], [a, a, b], [a, b, { ...b, audioId: 'take' }], [a, { ...b, duration: 2 }],
    [a, { ...b, sha256: hash.toUpperCase() }], [a, { ...b, blob: blob('ab') }],
    [a, { ...b, blob: blob('abc', 'text/plain') }], [a, { ...b, blob: {} }],
    [a, { ...b, bytes: 0, blob: blob('') }], [a, { ...b, other: true }],
  ]) await expect(sealPackage({ ...source, audio } as Package, signal)).rejects.toThrow();
});

it('rejects equal-size corruption in the last recording, and unreadable bytes', async () => {
  const value = await sealPackage(sample(), signal);
  value.audio[1].blob = blob('bad');
  await expect(read(value)).rejects.toMatchObject({ name: 'RecordingIntegrityError', audioId: 'b', label: 'Waves' });
  vi.spyOn(value.audio[1].blob, 'arrayBuffer').mockRejectedValue(new Error('unavailable'));
  await expect(read(value)).rejects.toMatchObject({ name: 'RecordingIntegrityError', audioId: 'b', label: 'Waves' });
});

it('rejects short reads before passing partial bytes to the digest', async () => {
  const value = await sealPackage(sample(), signal);
  vi.spyOn(value.audio[0].blob, 'arrayBuffer').mockResolvedValue(await blob('ab').arrayBuffer());
  const digest = vi.spyOn(crypto.subtle, 'digest');
  await expect(read(value)).rejects.toThrow();
  expect(digest).toHaveBeenCalledTimes(1);
});

it('stops checking files on cancellation during a read', async () => {
  const value = await sealPackage(sample(), signal);
  const cancel = new AbortController();
  const next = vi.spyOn(value.audio[1].blob, 'arrayBuffer');
  const digest = vi.spyOn(crypto.subtle, 'digest');
  vi.spyOn(value.audio[0].blob, 'arrayBuffer').mockImplementation(async () => {
    cancel.abort();
    return blob().arrayBuffer();
  });
  await expect(verifyPackage(value, 'ada', 'sea', cancel.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(next).not.toHaveBeenCalled();
  expect(digest).toHaveBeenCalledTimes(1);
});

it('cannot publish after cancellation during the final digest', async () => {
  const value = await sealPackage(sample(), signal);
  const cancel = new AbortController();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let count = 0;
  vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (name, data) => {
    const result = await digest(name, data);
    if (++count === 3) cancel.abort();
    return result;
  });
  await expect(verifyPackage(value, 'ada', 'sea', cancel.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(sealPackage(value, cancel.signal)).rejects.toBe(cancel.signal.reason);
});
