import { describe, expect, it, vi } from 'vitest';
import { scheduleClip } from './schedule';
import { playbackGain } from './mixGain';
import type { Clip } from '../types/timeline';

const rate = 44100;
const target = 10 ** (-1 / 20);

function voice(samples: number[] | Float32Array, options: Partial<Clip> = {}) {
  const channel = Float32Array.from(samples);
  const data: AudioBuffer = {
    length: channel.length, duration: channel.length / rate, sampleRate: rate,
    numberOfChannels: 1, getChannelData: () => channel,
    copyFromChannel: vi.fn(), copyToChannel: vi.fn(),
  };
  const plan = scheduleClip({
    id: 'c', blobId: 'b', trackId: 't', start: 0, duration: data.duration, offset: 0, ...options,
  }, 0, data.duration);
  return { plan, data };
}

function gain(...clips: ReturnType<typeof voice>[]) {
  return playbackGain(clips.map(c => c.plan), clips.map(c => c.data), new AbortController().signal);
}

describe('playback peak measurement', () => {
  it('measures the sum after all cancellations and preserves legal negative full scale', async () => {
    expect(await gain(voice([0.75]), voice([0.75]), voice([-0.75]))).toBe(1);
    expect(await gain(voice([-1]))).toBe(1);
    expect(await gain(voice([0.5]), voice([0.5]))).toBeCloseTo(target);
    expect(await gain(voice([-0.75]), voice([-0.75]))).toBeCloseTo(target / 1.5);
  });

  it('honors trims, silences, muted clips and non-overlapping peaks', async () => {
    expect(await gain(voice([0.875, 0.125, 0.875], { offset: 1 / rate, duration: 1 / rate }),
      voice([0.75, 0.75]), voice([3, 4], { gain: 0 }), voice([0.75], { start: 2 / rate }),
      voice([8], { offset: 1 }))).toBe(1);
    expect(await gain(voice([1.5], { gain: 0.5 }))).toBe(1);
    expect(await gain(voice([1.5]))).toBeCloseTo(target / 1.5);
  });

  it('measures the real fade overlap, including fades shortened by a trim', async () => {
    const flags = { fadeIn: 2, fadeOut: 2 };
    expect(await gain(voice([0.875, 0.875, 0.125, 0.875], flags), voice([0.5, 0.5, 0.5, 0.5]))).toBe(1);
    expect(await gain(voice([0.875, 0.875, 0.125, 0.875], flags), voice([0.75, 0.75, 0.75, 0.75]))).toBeCloseTo(target / 1.1875);
  });

  it('interpolates a fractional start at the decoded sample rate', async () => {
    const late = voice([0.25, 0.75, 0], { start: 0.5 / rate });
    expect(await gain(late, voice([0, 0.75, 0]))).toBeCloseTo(target / 1.25);
  });

  it('covers both renderers when a fractional cut plays one more or one fewer frame', async () => {
    const trim = { start: 0.4 / rate, offset: 0.25 / rate, duration: 2.4 / rate };
    const last = [0, 0, 0.75, 0.75];
    expect(await gain(voice(last, trim), voice(last, trim))).toBeCloseTo(target / 1.5);
    // An omitted last frame can remove a cancellation as well as a peak.
    const shorter = { start: 0.9 / rate, duration: 2.25 / rate };
    expect(await gain(voice([0, 0, -0.75, -0.75], shorter),
      voice([1.5], { start: 3 / rate }))).toBeCloseTo(target / 1.5);
  });

  it('skips large gaps and retains peaks across blocks without changing a source', async () => {
    const samples = new Float32Array(rate * 2);
    samples[65536] = 0.75;
    const long = voice(samples, { start: 36000 });
    expect(await gain(voice([0.25]), long, voice([0.75], { start: 36000 + 65536 / rate }))).toBeCloseTo(target / 1.5);
    expect(long.data.getChannelData(0)).toEqual(samples);
  });

  it('allows Stop to interrupt a long measurement', async () => {
    const { plan, data } = voice(new Float32Array(5 * rate));
    const controller = new AbortController();
    let time = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => time += 100);
    try {
      const scan = playbackGain([plan], [data], controller.signal);
      controller.abort();
      await expect(scan).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      now.mockRestore();
    }
  });
});
