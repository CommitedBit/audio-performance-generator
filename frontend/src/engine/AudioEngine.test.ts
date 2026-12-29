import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Clip } from '../types/timeline';
import { AudioEngine, runPlayback } from './AudioEngine';
import { scheduleClip } from './schedule';

// -- a fake Web Audio graph -----------------------------------------------------
//
// Node has no AudioContext. The fake records what the engine asks of it and
// keeps a clock that only moves when a test says so, so a slow decode can be
// made to cost time.

/** Seconds of context time each decodeAudioData call takes. */
let decodeCost = 0;

class FakeNode {
  outputs: unknown[] = [];
  connect<T>(node: T): T {
    this.outputs.push(node);
    return node;
  }
  disconnect() {
    this.outputs = [];
  }
}

class FakeParam {
  // A source can start one frame before the first scheduled gain takes effect.
  value = 1;
  beforeFirstEvent?: number;
  events: [string, number, number][] = [];
  setValueAtTime(value: number, time: number) {
    if (!this.events.length) this.beforeFirstEvent = this.value;
    this.events.push(['set', value, time]);
  }
  linearRampToValueAtTime(value: number, time: number) {
    this.events.push(['ramp', value, time]);
  }
}

class FakeGain extends FakeNode {
  gain = new FakeParam();
}

class FakeSource extends FakeNode {
  ctx: FakeContext;
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  /** `now` is the context clock when start() was called. */
  started: { when: number; offset: number; duration: number; now: number } | null = null;
  stopped = false;
  private ended = false;
  constructor(ctx: FakeContext) {
    super();
    this.ctx = ctx;
  }
  start(when: number, offset: number, duration: number) {
    this.started = { when, offset, duration, now: this.ctx.currentTime };
  }
  stop() {
    this.stopped = true;
    this.finish();
  }
  /** The audio has run out (or been stopped): 'ended' fires, once and asynchronously, as in a browser. */
  finish() {
    if (this.ended) return;
    this.ended = true;
    queueMicrotask(() => this.onended?.());
  }
  /** When the audio really begins: a time already past means "now". */
  get sounds() {
    return Math.max(this.started!.when, this.started!.now);
  }
}

class FakeContext {
  static made: FakeContext[] = [];
  currentTime = 0;
  sampleRate = 48000;
  destination = new FakeNode();
  sources: FakeSource[] = [];
  resume = vi.fn(async () => {});
  constructor() {
    FakeContext.made.push(this);
  }
  /** The "audio" is its own length in seconds, as text. */
  async decodeAudioData(data: ArrayBuffer) {
    this.currentTime += decodeCost;
    return { duration: Number(new TextDecoder().decode(data)) };
  }
  createBufferSource() {
    const s = new FakeSource(this);
    this.sources.push(s);
    return s;
  }
  createGain() {
    return new FakeGain();
  }
}

const ctx = () => FakeContext.made[0];

/** Every scheduled clip runs out of audio. */
const finishAll = () => ctx().sources.forEach(s => s.finish());

function clip(extra: Partial<Clip> = {}): Clip {
  return { id: 'c1', trackId: 'track-voice', blobId: 'b1', start: 0, offset: 0, duration: 2, ...extra };
}

/** Every clip's source is 10 s long. */
const tenSeconds = vi.fn(async () => new Blob(['10']));

/** Let the engine get as far as it can: loading, decoding, scheduling. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
  FakeContext.made = [];
  decodeCost = 0;
  vi.stubGlobal('AudioContext', FakeContext);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// -- AudioContext ---------------------------------------------------------------

describe('the AudioContext', () => {
  // One made at page load is born suspended under autoplay policy.
  it('is not made until the first play()', () => {
    new AudioEngine(tenSeconds);
    expect(FakeContext.made).toHaveLength(0);
  });

  // Browsers only let a page start audio during a user gesture. The old
  // engine never resumed its context, so Play could be silent with no error.
  it('is resumed before play() first yields, while still inside the click', () => {
    const engine = new AudioEngine(tenSeconds);
    void engine.play([clip()]);
    expect(ctx().resume).toHaveBeenCalledOnce();
    engine.stop();
  });

  // Resumed by every play(), not only the one that made it: a browser can
  // suspend the context again later (iOS Safari does on an interruption), and
  // only a Play click is allowed to bring it back.
  it('is the same one for every play(), and every play() resumes it', async () => {
    const engine = new AudioEngine(tenSeconds);
    for (let i = 0; i < 3; i++) {
      const done = engine.play([clip()]);
      expect(ctx().resume).toHaveBeenCalledTimes(i + 1);
      await settle();
      finishAll();
      await done;
    }
    expect(FakeContext.made).toHaveLength(1);
    expect(ctx().sources).toHaveLength(3);
  });
});

// -- scheduling -----------------------------------------------------------------

describe('play', () => {
  // Voice and a music bed both at 0, and an effect 0.5 s in. Decoding takes
  // 1 s each; the old engine read the clock before decoding, so the bed came
  // in a second after the voice.
  it('decodes everything before reading the clock, so a slow decode delays all clips together', async () => {
    decodeCost = 1;
    const clips = [
      clip({ id: 'voice', blobId: 'v' }),
      clip({ id: 'bed', blobId: 'm' }),
      clip({ id: 'door', blobId: 'd', start: 0.5 }),
    ];
    const engine = new AudioEngine(tenSeconds);
    void engine.play(clips);
    await settle();

    const [voice, bed, door] = ctx().sources;
    for (const s of ctx().sources) expect(s.started!.when).toBeGreaterThan(s.started!.now);
    expect(bed.sounds).toBe(voice.sounds);
    expect(door.sounds - voice.sounds).toBeCloseTo(0.5);
    engine.stop();
  });

  // The old engine scheduled each clip as it loaded, so the clips before a
  // missing one played on under the error.
  it("schedules nothing when any clip's audio cannot be loaded", async () => {
    const load = vi.fn(async (c: Clip) => {
      if (c.blobId === 'gone') throw new Error('audio missing');
      return new Blob(['10']);
    });
    const engine = new AudioEngine(load);
    await expect(engine.play([clip(), clip({ id: 'c2', blobId: 'gone' })])).rejects.toThrow('audio missing');
    expect(ctx().sources).toHaveLength(0);
  });

  it('tries a failed load again on the next play()', async () => {
    const load = vi.fn(async () => new Blob(['10'])).mockRejectedValueOnce(new Error('server unreachable'));
    const engine = new AudioEngine(load);
    await expect(engine.play([clip()])).rejects.toThrow('server unreachable');

    const done = engine.play([clip()]);
    await settle();
    expect(ctx().sources).toHaveLength(1);
    finishAll();
    await done;
  });

  it('decodes a source shared by two clips once', async () => {
    const engine = new AudioEngine(tenSeconds);
    tenSeconds.mockClear();
    const done = engine.play([clip(), clip({ id: 'c2', start: 3 })]);
    await settle();
    expect(tenSeconds).toHaveBeenCalledOnce();
    expect(ctx().sources).toHaveLength(2);
    finishAll();
    await done;
  });

  // The buffers are decoded all together and matched back to their clips by
  // index. Off by one, or the plan's offset and duration dropped on the way
  // to start(), and a clip plays the wrong audio, or ignores its trims: a
  // left-trimmed clip would play its source from 0.
  it("starts each clip's own audio at the clip's offset, for the clip's duration", async () => {
    const lengths: Record<string, number> = { a: 5, b: 9 };
    const load = async (c: Clip) => new Blob([String(lengths[c.blobId])]);
    const clips = [
      clip({ id: 'a', blobId: 'a', start: 0, offset: 1, duration: 2 }),
      // 4 s from 3 s in: all of it from b's 9 s, but only 2 s of a's 5 s.
      clip({ id: 'b', blobId: 'b', start: 1, offset: 3, duration: 4 }),
    ];
    const engine = new AudioEngine(load);
    void engine.play(clips);
    await settle();

    const [a, b] = ctx().sources;
    expect(a.buffer).toEqual({ duration: 5 });
    expect(b.buffer).toEqual({ duration: 9 });
    const t0 = a.started!.when;
    expect(a.started).toMatchObject({ when: t0, offset: 1, duration: 2 });
    expect(b.started).toMatchObject({ when: t0 + 1, offset: 3, duration: 4 });
    engine.stop();
  });

  it.each([
    ['muted', { gain: 0 }, 0],
    ['fading in', { gain: 0.875, fadeIn: 0.05, fadeOut: 0.125 }, 0],
    ['steady', { gain: 0.375 }, 0.375],
    ['fading out', { gain: 0.625, fadeOut: 0.075 }, 0.625],
    ['default', {}, 1],
  ] as const)('initializes the %s trim before the first gain event on play and replay', async (_, levels, expected) => {
    const engine = new AudioEngine(tenSeconds);
    const trimmed = clip({ start: 0.45, offset: 0.1, duration: 0.5, ...levels });
    for (let i = 0; i < 2; i++) {
      const done = engine.play([trimmed]);
      await settle();
      const source = ctx().sources[i];
      expect(source.started).toMatchObject({ when: 0.55, offset: 0.1, duration: 0.5 });
      const { gain } = source.outputs[0] as FakeGain;
      expect(gain.beforeFirstEvent).toBe(expected);
      expect(gain.events[0]).toEqual(['set', expected, 0.55]);
      finishAll();
      await done;
    }
  });

  it("sends each clip through its own GainNode carrying the clip's gain and fades", async () => {
    const faded = clip({ start: 1, duration: 4, gain: 0.5, fadeIn: 0.5, fadeOut: 1 });
    const engine = new AudioEngine(tenSeconds);
    void engine.play([faded, clip({ id: 'c2' })]);
    await settle();

    const [a, b] = ctx().sources;
    const gain = a.outputs[0] as FakeGain;
    expect(gain).toBeInstanceOf(FakeGain);
    expect(gain.outputs).toEqual([ctx().destination]);
    expect(b.outputs[0]).not.toBe(gain);

    const t0 = a.started!.when - faded.start;
    const plan = scheduleClip(faded, t0, 10)!;
    expect(gain.gain.events).toEqual(plan.gain.map(p => [p.kind, p.value, p.time]));
    expect(gain.gain.events.at(-1)).toEqual(['ramp', 0, a.started!.when + 4]);
    engine.stop();
  });

  it('keeps the longer clip playing when the short source fires ended twice', async () => {
    const engine = new AudioEngine(tenSeconds);
    const clips = [clip({ duration: 1 }), clip({ id: 'c2', blobId: 'b2', duration: 5 })];
    let settled = false;
    const done = engine.play(clips).then(() => (settled = true));
    await settle();
    const [short, long] = ctx().sources;

    short.finish();
    await settle();
    // Chromium can deliver a second ended event that the fake's finish() filters out.
    short.onended?.();
    await settle();
    expect(long.stopped).toBe(false);
    expect(settled).toBe(false);

    long.finish();
    await done;
    expect(settled).toBe(true);
  });

  // The playing flag follows this promise, so it must not settle while
  // anything is still sounding.
  it('settles only when the last clip has ended', async () => {
    const engine = new AudioEngine(tenSeconds);
    let settled = false;
    const done = engine.play([clip(), clip({ id: 'c2', blobId: 'b2', start: 1 })]).then(() => (settled = true));
    await settle();
    const [a, b] = ctx().sources;

    a.finish();
    await settle();
    expect(settled).toBe(false);

    b.finish();
    await done;
    expect(settled).toBe(true);
  });
});

// -- timeline headroom ----------------------------------------------------------

describe('timeline headroom', () => {
  function recordings(...tracks: number[][][]) {
    const decoded = tracks.map(track => ({
      sampleRate: 48000,
      numberOfChannels: track.length,
      duration: track[0].length / 48000,
      length: track[0].length,
      getChannelData: vi.fn((i: number) => Float32Array.from(track[i])),
    }));
    vi.spyOn(FakeContext.prototype, 'decodeAudioData').mockImplementation(async data =>
      decoded[Number(new TextDecoder().decode(data))]);
    return new AudioEngine(async clip => new Blob([clip.blobId]));
  }

  afterEach(() => vi.restoreAllMocks());

  it('keeps the original voices and fades but lowers the entire stereo performance on overload', async () => {
    const engine = recordings([[0, 0, 0, 0], [0, -0.75, 0, 0]], [[0, -0.5, 0, 0]]);
    const clips = [
      clip({ blobId: '0', gain: 2, fadeIn: 1 / 48000 }),
      clip({ blobId: '1', id: 'mono' }),
      clip({ blobId: '1', id: 'later', start: 5, gain: 0.5 }),
    ];
    const original = structuredClone(clips);
    const done = engine.play(clips);
    await settle();
    const voices = ctx().sources.map(source => source.outputs[0] as FakeGain);
    const master = voices[0].outputs[0] as FakeGain;
    expect(master).toBeInstanceOf(FakeGain);
    expect(master.outputs).toEqual([ctx().destination]);
    expect(master.gain.value).toBeCloseTo(10 ** (-1 / 20) / 2, 7);
    expect(voices.every(gain => gain.outputs[0] === master)).toBe(true);
    expect(voices.map(gain => gain.gain.events.at(-1)?.[1])).toEqual([2, 1, 0.5]);
    expect(clips).toEqual(original);
    engine.stop();
    await done;
    expect(master.outputs).toHaveLength(0);

    // Replaying a subset reuses the decode but must forget the old attenuation.
    const replay = engine.play([clips[1]]);
    await settle();
    expect((ctx().sources.at(-1)!.outputs[0] as FakeGain).outputs).toEqual([ctx().destination]);
    finishAll();
    await replay;
  });

  it.each([
    { layout: 'quad', samples: [0, 0.75, 0, 0.5], peak: 1.25, mode: 'speakers' },
    { layout: '5.1 center', samples: [0, 0, 0.9375, 0.75, 0, 0], peak: Math.SQRT2 * 0.9375, mode: 'speakers' },
    { layout: '5.1 left surround', samples: [0.5, 0, 0.25, 0, 0.75, 0], peak: 1 + Math.SQRT2, mode: 'speakers' },
    { layout: 'three discrete channels', samples: [0.625, 0, 1], peak: 1.25, mode: 'discrete' },
  ])('measures the same stereo downmix as the graph for $layout', async ({ samples, peak, mode }) => {
    const engine = recordings(samples.map(x => [x]));
    const done = engine.play([clip({ blobId: '0' }), clip({ blobId: '0', id: 'second' })]);
    await settle();
    const voice = ctx().sources[0].outputs[0] as FakeGain;
    const master = voice.outputs[0] as FakeGain;
    expect(master).toBeInstanceOf(FakeGain);
    expect(master.gain.value).toBeCloseTo(10 ** (-1 / 20) / peak, 7);
    expect(voice).toMatchObject({ channelCount: 2, channelCountMode: 'explicit', channelInterpretation: mode });
    finishAll();
    await done;
  });

  it('starts on the measured frame grid even when 100 ms is half a frame off', async () => {
    const engine = new AudioEngine(tenSeconds);
    const done = engine.play([clip()]);
    ctx().sampleRate = 11025;
    await settle();
    expect(ctx().sources[0].started!.when * ctx().sampleRate).toBeCloseTo(1103, 8);
    finishAll();
    await done;
  });

  it('leaves a safe sum alone even when the individual peaks would add to more than unity', async () => {
    const engine = recordings([[0.875, 0.25, -0.75]], [[-0.875, 0.25, 0.75]]);
    const done = engine.play([clip({ blobId: '0' }), clip({ id: 'second', blobId: '1' })]);
    await settle();
    for (const source of ctx().sources) {
      expect((source.outputs[0] as FakeGain).outputs).toEqual([ctx().destination]);
    }
    finishAll();
    await done;
  });
});

// -- stop -----------------------------------------------------------------------

describe('stop', () => {
  it('stops every scheduled source and settles play()', async () => {
    const engine = new AudioEngine(tenSeconds);
    const done = engine.play([clip(), clip({ id: 'c2', blobId: 'b2', start: 5 })]);
    await settle();
    expect(ctx().sources).toHaveLength(2);

    engine.stop();
    for (const s of ctx().sources) expect(s.stopped).toBe(true);
    await expect(done).resolves.toBeUndefined();
  });

  // A server fetch for an evicted clip can take a while. Stop pressed
  // meanwhile must win: nothing may start once it lands.
  it('pressed while audio is still loading, starts nothing', async () => {
    let release = () => {};
    const slow = () => new Promise<Blob>(resolve => (release = () => resolve(new Blob(['10']))));
    const engine = new AudioEngine(slow);
    const done = engine.play([clip()]);
    await settle();

    engine.stop();
    await done;
    release();
    await settle();
    expect(ctx().sources).toHaveLength(0);
  });

  // The old request may never settle. Replay must start before it does,
  // and a late result must neither replace nor evict the new buffer.
  it.each(['resolves', 'rejects'])('replays a stalled source even if the old load later %s', async outcome => {
    let finishOld!: () => void;
    const stalled = new Promise<Blob>((resolve, reject) => {
      finishOld = outcome === 'resolves' ? () => resolve(new Blob(['3'])) : () => reject(new Error('offline'));
    });
    const load = vi.fn(async () => new Blob(['10'])).mockReturnValueOnce(stalled);
    const engine = new AudioEngine(load);
    const first = engine.play([clip()]);
    await settle();
    engine.stop();
    const replay = engine.play([clip(), clip({ id: 'c2', start: 3 })]);
    await first;
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(ctx().sources).toHaveLength(2);
    const decoded = ctx().sources[0].buffer;
    expect(decoded).toEqual({ duration: 10 });
    expect(ctx().sources[1].buffer).toBe(decoded);

    finishOld();
    await settle();
    expect(ctx().sources.map(s => s.stopped)).toEqual([false, false]);
    finishAll();
    await replay;

    const again = engine.play([clip()]);
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(ctx().sources[2].buffer).toBe(decoded);
    finishAll();
    await again;
  });

  it('a stalled decode finishing after replay cannot replace the new buffer', async () => {
    let finishOld!: () => void;
    const stalled = new Promise<{ duration: number }>(resolve => {
      finishOld = () => resolve({ duration: 3 });
    });
    const decode = vi.spyOn(FakeContext.prototype, 'decodeAudioData').mockReturnValueOnce(stalled);
    try {
      const engine = new AudioEngine(tenSeconds);
      const first = engine.play([clip()]);
      await settle();
      expect(decode).toHaveBeenCalledOnce();
      engine.stop();
      await first;

      const replay = engine.play([clip()]);
      await settle();
      expect(ctx().sources).toHaveLength(1);
      const decoded = ctx().sources[0].buffer;
      expect(decoded).toEqual({ duration: 10 });
      finishAll();
      await replay;

      finishOld();
      await settle();
      const again = engine.play([clip()]);
      await settle();
      expect(decode).toHaveBeenCalledTimes(2);
      expect(ctx().sources).toHaveLength(2);
      expect(ctx().sources[1].buffer).toBe(decoded);
      finishAll();
      await again;
    } finally {
      decode.mockRestore();
    }
  });

  it('keeps already decoded clips when Stop abandons a different load', async () => {
    const load = vi.fn((c: Clip) => c.blobId === 'slow' ? new Promise<Blob>(() => {}) : tenSeconds());
    const engine = new AudioEngine(load);
    const first = engine.play([clip(), clip({ id: 'c2', blobId: 'slow' })]);
    await settle();
    engine.stop();
    await first;

    const replay = engine.play([clip()]);
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(ctx().sources).toHaveLength(1);
    finishAll();
    await replay;
  });

  it('never schedules after Stop, even when the buffers just became ready', async () => {
    const engine = new AudioEngine(tenSeconds);
    const warm = engine.play([clip()]);
    await settle();
    finishAll();
    await warm;

    // Exercise each boundary between a cache hit, Promise.all, the race
    // and scheduling. Stop can arrive after the buffers won the race.
    for (let delay = 0; delay <= 6; delay++) {
      const done = engine.play([clip()]);
      for (let i = 0; i < delay; i++) await Promise.resolve();
      const count = ctx().sources.length;
      engine.stop();
      await done;
      expect(ctx().sources).toHaveLength(count);
    }
  });

  it('is what a second play() does to the first, and the second still plays', async () => {
    const engine = new AudioEngine(tenSeconds);
    const first = engine.play([clip()]);
    await settle();
    void engine.play([clip({ id: 'c2', blobId: 'b2' })]);
    await expect(first).resolves.toBeUndefined();
    expect(ctx().sources[0].stopped).toBe(true);

    // The first play()'s cleanup must leave the second alone: stopping
    // whatever is current, it stopped the second while it was still loading,
    // and that one settled having played nothing.
    await settle();
    expect(ctx().sources).toHaveLength(2);
    expect(ctx().sources[1].stopped).toBe(false);
    engine.stop();
  });
});

// -- runPlayback ----------------------------------------------------------------

describe('runPlayback', () => {
  it('sets playing while play() runs and clears it when it settles', async () => {
    const setPlaying = vi.fn();
    let finish = () => {};
    const done = runPlayback(() => new Promise<void>(resolve => (finish = resolve)), setPlaying);
    expect(setPlaying.mock.calls).toEqual([[true]]);
    finish();
    await done;
    expect(setPlaying.mock.calls).toEqual([[true], [false]]);
  });

  // It used to stay set forever, and the Play button with it.
  it('clears playing when play() throws', async () => {
    const setPlaying = vi.fn();
    await expect(
      runPlayback(() => Promise.reject(new Error('audio missing')), setPlaying)
    ).rejects.toThrow('audio missing');
    expect(setPlaying).toHaveBeenLastCalledWith(false);
  });

  // An await before play() would end the click's user activation first.
  it('calls play() before awaiting anything', () => {
    const play = vi.fn(async () => {});
    void runPlayback(play, () => {});
    expect(play).toHaveBeenCalledOnce();
  });
});

describe('saved project recordings', () => {
  const one = clip({ id: 'first', blobId: 'p:a', projectId: 'p', audioId: 'a', sourceDuration: 10 });
  const two = clip({ id: 'second', blobId: 'p:b', projectId: 'p', audioId: 'b', start: 3,
    offset: 1, duration: 2, sourceDuration: 10 });
  const wav = (duration: number) => new Blob([String(duration)], { type: 'audio/wav' });

  async function attempt(engine: AudioEngine, ready: () => void, clips = [one, two]) {
    // Settle even an incorrect partial performance so the test can report its sources.
    const result = engine.play(clips, ready).then(() => null, error => error);
    await settle();
    finishAll();
    return result;
  }

  it.each([
    ['unavailable', async () => { throw new Error('private/path.wav'); }],
    ['damaged', async () => wav(NaN)],
    ['damaged', async () => new Blob(['Infinity'], { type: 'audio/mpeg' })],
    ['damaged', async () => wav(0)],
    ['damaged', async () => wav(0.8)],
    ['damaged', async () => wav(5)],
    ['damaged', async () => wav(11)],
    ['damaged', async () => new Blob([])],
  ] as const)('blocks an %s source before any scheduling and retries after exact repair (%#)', async (reason, fault) => {
    let repaired = false;
    const load = vi.fn(async (c: Clip) => c === two && !repaired ? fault() : wav(10));
    const engine = new AudioEngine(load);
    const ready = vi.fn();
    const error = await attempt(engine, ready);
    expect(ctx().sources).toHaveLength(0);
    expect(ready).not.toHaveBeenCalled();
    expect(error).toMatchObject({ name: 'ClipAudioError', clip: two, reason });
    expect(String(error)).not.toContain('private/path');
    repaired = true;
    expect(await attempt(engine, ready)).toBeNull();
    expect(load).toHaveBeenCalledTimes(4);
    expect(ready).toHaveBeenCalledOnce();
    expect(ctx().sources.map(s => s.started?.when)).toEqual([0.1, 3.1]);
  });

  it('attributes native decoder failure to the right clip without showing its details', async () => {
    const decoder = vi.spyOn(FakeContext.prototype, 'decodeAudioData').mockRejectedValueOnce(
      new DOMException('sensitive filename', 'EncodingError'));
    try {
      const ready = vi.fn();
      const error = await attempt(new AudioEngine(tenSeconds), ready, [two]);
      expect(error).toMatchObject({ reason: 'damaged', clip: two });
      expect(String(error)).not.toContain('sensitive filename');
      expect(ready).not.toHaveBeenCalled();
      expect(ctx().sources).toHaveLength(0);
    } finally {
      decoder.mockRestore();
    }
  });

  it('revalidates a previously decoded project recording on every play, once per source', async () => {
    const load = vi.fn(async () => wav(10));
    const engine = new AudioEngine(load);
    const repeated = [one, { ...one, id: 'third', start: 1 }];
    const ready = vi.fn(() => expect(ctx().sources).toHaveLength(2));
    expect(await attempt(engine, ready, repeated)).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
    load.mockRejectedValueOnce(new Error('offline'));
    expect(await attempt(engine, ready, repeated)).toMatchObject({ clip: one, reason: 'unavailable' });
    expect(load).toHaveBeenCalledTimes(2);
    expect(ready).toHaveBeenCalledOnce();
    expect(ctx().sources).toHaveLength(2);
  });

  it('never silently drops a saved trim outside a decoded MP3', async () => {
    const engine = new AudioEngine(async c => new Blob([c === two ? '1' : '10'], { type: 'audio/mpeg' }));
    const ready = vi.fn();
    expect(await attempt(engine, ready)).toMatchObject({ clip: two, reason: 'damaged' });
    expect(ctx().sources).toHaveLength(0);
    expect(ready).not.toHaveBeenCalled();
  });

  it('checks every placement even when two trims share one decode', async () => {
    const load = vi.fn(async () => new Blob(['9.976'], { type: 'audio/mpeg' }));
    const engine = new AudioEngine(load);
    const ready = vi.fn();
    const last = { ...one, id: 'tail', offset: 9.99, duration: 0.01 };
    expect(await attempt(engine, ready, [one, last])).toMatchObject({ clip: last, reason: 'damaged' });
    expect(load).toHaveBeenCalledTimes(1);
    expect(ctx().sources).toHaveLength(0);
    expect(ready).not.toHaveBeenCalled();
  });

  it('allows one resampled WAV frame and ordinary MP3 encoder padding', async () => {
    const decode = vi.spyOn(FakeContext.prototype, 'decodeAudioData').mockImplementation(async data => ({
      duration: Number(new TextDecoder().decode(data)), sampleRate: 24000,
    }));
    try {
      const engine = new AudioEngine(async c => c === one ? wav(10 - 1 / 24000) : new Blob(['9.976'], { type: 'audio/mpeg' }));
      const ready = vi.fn();
      expect(await attempt(engine, ready)).toBeNull();
      expect(ready).toHaveBeenCalledOnce();
      expect(ctx().sources).toHaveLength(2);
      const shorter = new AudioEngine(async () => wav(10 - 2 / 24000));
      expect(await attempt(shorter, ready, [one])).toMatchObject({ clip: one, reason: 'damaged' });
      expect(ctx().sources).toHaveLength(2);
    } finally {
      decode.mockRestore();
    }
  });

  it('never announces readiness when stopped during a load', async () => {
    let release!: (blob: Blob) => void;
    const engine = new AudioEngine(() => new Promise(resolve => { release = resolve; }));
    const ready = vi.fn();
    const done = engine.play([one], ready);
    engine.stop();
    release(wav(10));
    await done;
    await settle();
    expect(ready).not.toHaveBeenCalled();
    expect(ctx().sources).toHaveLength(0);
  });
});
