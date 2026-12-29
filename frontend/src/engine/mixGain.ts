import type { ClipSchedule } from './schedule';

// Match the server's one linked -1 dBFS correction. Keep already safe mixes
// at unity, including negative full scale, which is representable in PCM.
const TARGET = 10 ** (-1 / 20);
const BLOCK = 16384;

// A timestamp such as 0.07 s can multiply out a fraction above a whole
// frame. Don't shift the clip a frame later for a floating point residue.
const frame = (time: number) => Math.ceil(time - 1e-7);

function placement(plan: ClipSchedule, buffer: AudioBuffer) {
  // decodeAudioData resamples to the playback context's clock. Web Audio
  // rounds the source offset but interpolates from a fractional start.
  const rate = buffer.sampleRate;
  const start = plan.when * rate;
  const first = frame(start);
  const offset = Math.round(plan.offset * rate);
  // Chromium ends on the timeline clock. WebKit rounds both source
  // boundaries. A fractional cut can differ by a frame in either direction.
  const limit = first + buffer.length - offset;
  const clockEnd = Math.min(limit, frame((plan.when + plan.duration) * rate));
  const trimEnd = Math.min(limit, first + Math.round((plan.offset + plan.duration) * rate) - offset);
  const end = Math.max(clockEnd, trimEnd);
  const points = plan.gain;
  const level = Math.max(...points.map(p => p.value));
  if (!(end > first) || !level) return;
  if (!Number.isSafeInteger(end)) throw new Error('Playback too long.');
  const last = points.length - 1;
  const rise = points[0].value ? 0 : (points[1].time - plan.when) * rate;
  const fall = points[last].value ? 0 : (points[last].time - points[last - 1].time) * rate;
  const left = buffer.getChannelData(0);
  const channels = buffer.numberOfChannels;
  const right = channels === 1 ? left : buffer.getChannelData(1);
  // Match the explicit stereo input in AudioEngine. Other discrete
  // layouts route their first two channels directly.
  const surround = channels === 4 || channels === 6 ? {
    left: buffer.getChannelData(channels - 2), right: buffer.getChannelData(channels - 1),
    center: channels === 6 ? buffer.getChannelData(2) : null,
  } : null;
  return {
    first, end, clockEnd, trimEnd, offset, phase: Math.max(0, first - start), left, right,
    surround, level, rise, fall, length: plan.duration * rate,
  };
}

type Placement = NonNullable<ReturnType<typeof placement>>;

function sample(data: Float32Array, i: number, phase: number) {
  if (!phase) return data[i];
  // At the end of the buffer, the browser extends the last slope.
  const delta = i + 1 < data.length ? data[i + 1] - data[i] : data[i] - (data[i - 1] ?? data[i]);
  return data[i] + phase * delta;
}

type Edges = Map<number, [number, number]>;

function add(clip: Placement, from: number, left: Float32Array, right: Float32Array, edges: Edges) {
  const { first, end, offset, phase, rise, fall, level, length } = clip;
  const to = Math.min(end, from + BLOCK);
  for (let n = Math.max(first, from); n < to; n++) {
    const elapsed = n - first + phase;
    let gain = level;
    if (rise && elapsed < rise) gain *= elapsed / rise;
    if (fall && length - elapsed < fall) gain *= Math.max(0, length - elapsed) / fall;
    const i = n - from;
    const index = offset + (n - first);
    let l = sample(clip.left, index, phase);
    let r = sample(clip.right, index, phase);
    if (clip.surround) {
      // Web Audio §4.5 folds quad or 5.1 into stereo, omitting the LFE.
      const sl = sample(clip.surround.left, index, phase);
      const sr = sample(clip.surround.right, index, phase);
      if (clip.surround.center) {
        const c = sample(clip.surround.center, index, phase);
        l += Math.SQRT1_2 * (c + sl);
        r += Math.SQRT1_2 * (c + sr);
      } else {
        l = (l + sl) / 2;
        r = (r + sr) / 2;
      }
    }
    l *= gain;
    r *= gain;
    if (n < clip.clockEnd) {
      left[i] += l;
      right[i] += r;
    }
    // Keep only the difference at disputed endpoints. Dropping a sample
    // can also remove a cancellation, so just taking the longer cut fails.
    if (n >= clip.clockEnd || n >= clip.trimEnd) {
      const [dl, dr] = edges.get(i) ?? [0, 0];
      const sign = n < clip.trimEnd ? 1 : -1;
      edges.set(i, [dl + sign * l, dr + sign * r]);
    }
  }
}

/** Measure after summing, so opposing samples and staggered peaks stay intact. */
export async function playbackGain(
  plans: (ClipSchedule | null)[], buffers: AudioBuffer[], signal: AbortSignal,
): Promise<number> {
  const clips: Placement[] = [];
  plans.forEach((plan, i) => {
    const clip = plan && placement(plan, buffers[i]);
    if (clip) clips.push(clip);
  });
  if (!clips.length) return 1;

  // Two small blocks regardless of the timeline length. Skip empty gaps and
  // yield even inside dense overlaps so Stop can cancel before we schedule.
  clips.sort((a, b) => a.first - b.first);
  const left = new Float32Array(BLOCK);
  const right = new Float32Array(BLOCK);
  const edges: Edges = new Map();
  let high = 0, low = 0;
  let next = 0, from = clips[0].first;
  let active: Placement[] = [];
  let resume = performance.now();
  while (active.length || next < clips.length) {
    if (!active.length) from = clips[next].first;
    const to = from + BLOCK;
    while (next < clips.length && clips[next].first < to) active.push(clips[next++]);
    edges.clear();
    left.fill(0);
    right.fill(0);
    for (const clip of active) {
      if (performance.now() - resume >= 12) {
        await new Promise(resolve => setTimeout(resolve, 0));
        resume = performance.now();
      }
      signal.throwIfAborted();
      add(clip, from, left, right, edges);
    }
    for (let i = 0; i < BLOCK; i++) {
      high = Math.max(high, left[i], right[i]);
      low = Math.min(low, left[i], right[i]);
    }
    for (const [i, [dl, dr]] of edges) {
      high = Math.max(high, left[i] + dl, right[i] + dr);
      low = Math.min(low, left[i] + dl, right[i] + dr);
    }
    active = active.filter(clip => clip.end > to);
    from = to;
  }
  if (!Number.isFinite(high) || !Number.isFinite(low)) throw new Error('Invalid audio level.');
  return high >= 1 || low < -1 ? TARGET / Math.max(high, -low) : 1;
}
