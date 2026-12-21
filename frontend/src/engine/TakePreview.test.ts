import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TakePreview } from './TakePreview';

function context() {
  const source = {
    buffer: null,
    onended: null as (() => void) | null,
    connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(),
  };
  return {
    source,
    destination: {},
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    createBufferSource: vi.fn(() => source),
    decodeAudioData: vi.fn(async (bytes: ArrayBuffer) => ({ bytes })),
  };
}

let first: ReturnType<typeof context>;
let second: ReturnType<typeof context>;
let preview: TakePreview;
let visit: AbortController;
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

// A request that ignores abort must not keep the UI waiting for network or Web Audio.
async function settled(play: Promise<void>) {
  expect(await Promise.race([play.then(() => true), tick().then(() => false)])).toBe(true);
}

beforeEach(() => {
  first = context();
  second = context();
  const contexts = [first, second];
  vi.stubGlobal('AudioContext', function () { return contexts.shift(); });
  preview = new TakePreview();
  visit = new AbortController();
});

afterEach(() => {
  preview.stop();
  vi.unstubAllGlobals();
});

it('resumes during the click, plays through the end and fetches fresh bytes on replay', async () => {
  const load = vi.fn(async () => new Blob(['take']));
  for (const ctx of [first, second]) {
    const finished = vi.fn();
    const playing = vi.fn();
    const play = preview.play(load, visit.signal, playing).then(finished);
    expect(ctx.resume).toHaveBeenCalledOnce();
    await tick();
    expect(ctx.decodeAudioData).toHaveBeenCalledOnce();
    expect(ctx.source.buffer).toEqual({ bytes: await new Blob(['take']).arrayBuffer() });
    expect(ctx.source.connect).toHaveBeenCalledWith(ctx.destination);
    expect(ctx.source.start).toHaveBeenCalledOnce();
    expect(ctx.source.start).toHaveBeenCalledBefore(playing);
    expect(playing).toHaveBeenCalledOnce();
    expect(finished).not.toHaveBeenCalled();
    ctx.source.onended!();
    await settled(play);
    expect(ctx.source.onended).toBeNull();
    expect(ctx.source.disconnect).toHaveBeenCalledOnce();
    expect(ctx.close).toHaveBeenCalledOnce();
  }
  expect(load).toHaveBeenCalledTimes(2);
});

it('stops the prior take synchronously and ignores old end events and old access loss', async () => {
  const load = async () => new Blob(['take']);
  const current = new AbortController();
  const old = preview.play(load, visit.signal, vi.fn());
  await tick();
  const late = first.source.onended!;
  const next = preview.play(load, current.signal, vi.fn());
  expect(first.source.stop).toHaveBeenCalledOnce();
  expect(first.source.disconnect).toHaveBeenCalledOnce();
  expect(first.close).toHaveBeenCalledOnce();
  await settled(old);
  await tick();
  late();
  visit.abort();
  expect(second.source.start).toHaveBeenCalledOnce();
  expect(second.source.stop).not.toHaveBeenCalled();
  expect(second.close).not.toHaveBeenCalled();
  current.abort();
  expect(second.source.stop).toHaveBeenCalledOnce();
  expect(second.source.disconnect).toHaveBeenCalledOnce();
  expect(second.close).toHaveBeenCalledOnce();
  await settled(next);
  preview.stop();
  expect(second.close).toHaveBeenCalledOnce();
});

it.each(['resume', 'load', 'bytes', 'decode'])('retires a stuck %s and ignores its late result', async stage => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const steps: string[] = [];
  const step = async (name: string) => {
    steps.push(name);
    if (stage === name) await held;
  };
  first.resume.mockImplementation(() => step('resume'));
  first.decodeAudioData.mockImplementation(async bytes => {
    await step('decode');
    return { bytes };
  });
  const load = vi.fn<(signal: AbortSignal) => Promise<Blob>>(async () => {
    await step('load');
    return Object.assign(new Blob(['private']), {
      arrayBuffer: async () => { await step('bytes'); return new ArrayBuffer(8); },
    });
  });
  const playing = vi.fn();
  const old = preview.play(load, visit.signal, playing);
  await tick();
  expect(steps.at(-1)).toBe(stage);
  const before = [...steps];
  if (stage === 'load' || stage === 'resume') preview.stop();
  else visit.abort();
  await settled(old);
  if (load.mock.calls.length) expect(load.mock.calls[0][0].aborted).toBe(true);
  expect(first.close).toHaveBeenCalledOnce();
  const fresh = preview.play(async () => new Blob(['fresh']), new AbortController().signal, vi.fn());
  release();
  await tick();
  expect(steps).toEqual(before);
  expect(load).toHaveBeenCalledTimes(stage === 'resume' ? 0 : 1);
  expect(first.source.start).not.toHaveBeenCalled();
  expect(playing).not.toHaveBeenCalled();
  expect(second.source.start).toHaveBeenCalledOnce();
  expect(second.close).not.toHaveBeenCalled();
  preview.stop();
  await settled(fresh);
});

it('ignores a late loader rejection when a newer take has already started', async () => {
  let fail!: (e: Error) => void;
  const load = vi.fn<(signal: AbortSignal) => Promise<Blob>>(() =>
    new Promise<Blob>((_, reject) => { fail = reject; }),
  );
  const old = preview.play(load, visit.signal, vi.fn());
  await tick();
  expect(load.mock.calls[0][0].aborted).toBe(false);
  const fresh = preview.play(async () => new Blob(['new']), visit.signal, vi.fn());
  await settled(old);
  expect(load.mock.calls[0][0].aborted).toBe(true);
  fail(new Error('stale'));
  await tick();
  expect(second.source.start).toHaveBeenCalledOnce();
  expect(second.source.stop).not.toHaveBeenCalled();
  second.source.onended!();
  await settled(fresh);
});

it('does nothing with an expired signal', async () => {
  const load = vi.fn();
  visit.abort();
  await settled(preview.play(load, visit.signal, vi.fn()));
  expect(load).not.toHaveBeenCalled();
  expect(first.resume).not.toHaveBeenCalled();
});

it.each(['resume', 'load', 'decode', 'start'])('rejects a live %s error and releases resources', async stage => {
  const error = new Error('failed');
  const load = vi.fn(async () => new Blob(['take']));
  if (stage === 'resume') first.resume.mockRejectedValue(error);
  if (stage === 'load') load.mockRejectedValue(error);
  if (stage === 'decode') first.decodeAudioData.mockRejectedValue(error);
  if (stage === 'start') first.source.start.mockImplementation(() => { throw error; });
  const playing = vi.fn();
  await expect(preview.play(load, visit.signal, playing)).rejects.toBe(error);
  expect(playing).not.toHaveBeenCalled();
  expect(first.close).toHaveBeenCalledOnce();
  if (stage === 'start') expect(first.source.disconnect).toHaveBeenCalledOnce();
});

it('disconnects on Stop even if WebKit rejects stop and closing the context stalls', async () => {
  first.source.stop.mockImplementation(() => { throw new DOMException('ended', 'InvalidStateError'); });
  first.close.mockReturnValue(new Promise(() => {}));
  const play = preview.play(async () => new Blob(['take']), visit.signal, vi.fn());
  await tick();
  preview.stop();
  expect(first.source.disconnect).toHaveBeenCalledOnce();
  expect(first.close).toHaveBeenCalledOnce();
  await settled(play);
});

it('silences the source if the playing callback fails', async () => {
  const error = new Error('view removed');
  await expect(preview.play(async () => new Blob(['take']), visit.signal, () => { throw error; }))
    .rejects.toBe(error);
  expect(first.source.stop).toHaveBeenCalledOnce();
  expect(first.source.disconnect).toHaveBeenCalledOnce();
  expect(first.close).toHaveBeenCalledOnce();
});
