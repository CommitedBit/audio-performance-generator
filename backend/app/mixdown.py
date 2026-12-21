"""Render only the selected saved cuts. No browser buffers, drafts or provider calls."""
from __future__ import annotations

import io
import math
import subprocess
import tempfile
import wave
from fractions import Fraction
from pathlib import Path

import numpy as np

from . import story_audio

_RATE = 44_100
_MAX_BYTES = 512 * 1024 * 1024
_MAX_SECONDS = 600
_BLOCK = 1024


class RecordingError(ValueError):
    def __init__(self, source: str):
        super().__init__("Recording unavailable")
        self.source = source


class _Copy(io.BufferedWriter):
    """Bound the copy during verification, before an oversized file can fill the disk."""

    def __init__(self, path: Path, remaining: int):
        super().__init__(io.FileIO(path, "xb"))
        self.remaining = remaining

    def write(self, data: bytes) -> int:
        if len(data) > self.remaining:
            raise ValueError("Recording budget exceeded")
        self.remaining -= len(data)
        return super().write(data)


def _decode_mp3(path: Path) -> Path:
    # Only the gateway image's local decoder can read compressed takes.
    # A seekable copy lets it honour encoder delay and end padding. Preserve
    # the native channels and sample rate until after trimming.
    output = path.with_suffix(".wav")
    limit = 256 * 1024 * 1024
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file",
        "-f", "mp3", "-i", str(path), "-map", "0:a:0", "-map_metadata", "-1",
        "-c:a", "pcm_s16le", "-fs", str(limit), str(output),
    ], check=True, timeout=60, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if output.stat().st_size >= limit:
        raise ValueError("Decoded recording too large")
    return output


def _samples(reader: wave.Wave_read, start: int, count: int) -> np.ndarray:
    reader.setpos(start)
    raw = reader.readframes(count)
    width, channels = reader.getsampwidth(), reader.getnchannels()
    if len(raw) != count * channels * width:
        raise ValueError("Truncated recording")
    # Work in signed 16-bit units, but retain fractional bits until the final sum.
    if width == 1:
        values = (np.frombuffer(raw, "u1").astype(np.float64) - 128) * 256
    elif width == 3:
        octets = np.frombuffer(raw, "u1").reshape(-1, 3)
        values = octets[:, 2].view("i1").astype(np.float64) * 256 + octets[:, 1] + octets[:, 0] / 256
    else:
        values = np.frombuffer(raw, f"<i{width}").astype(np.float64) / (1 << (8 * (width - 2)))
    return values.reshape(count, channels)


def _resample(reader: wave.Wave_read, first: int, end: int, origin: Fraction, n: int):
    """Convert only the selected passage, padding the filter with silence at either cut."""
    rate = reader.getframerate()
    if rate == _RATE and origin == first:
        for i in range(0, n, _BLOCK):
            yield i, _samples(reader, first + i, min(n - i, _BLOCK))
        return

    # A windowed sinc attenuates content above the lower Nyquist limit.
    # Common rates repeat after a handful of fractional phases. Bound the
    # table even when an imported rate is relatively prime to 44100.
    cutoff = min(1.0, _RATE / rate)
    radius = math.ceil(96 / cutoff)
    taps = np.arange(1 - radius, radius + 1)
    period = _RATE // math.gcd(_RATE, rate)
    # Keep the sample index and phase on the same integer clock. Adding a
    # period to a floating offset just below an integer may round it up and
    # reuse the old filter one frame late.
    whole, remainder = divmod(origin * _RATE, 1)

    def kernel(ticks: np.ndarray) -> np.ndarray:
        phase = ((whole + ticks * rate) % _RATE + float(remainder)) / _RATE
        distance = taps - phase[:, None]
        angle = np.pi * distance / radius
        window = 0.42 + 0.5 * np.cos(angle) + 0.08 * np.cos(2 * angle)
        weights = cutoff * np.sinc(cutoff * distance) * window
        return weights / weights.sum(axis=1, keepdims=True)

    bank = kernel(np.arange(min(period, n))) if period <= _BLOCK else None
    for i in range(0, n, _BLOCK):
        ticks = np.arange(i, min(n, i + _BLOCK))
        base = (whole + ticks * rate) // _RATE
        kernels = bank[ticks % period] if bank is not None else kernel(ticks)
        low = max(first, int(base[0]) + 1 - radius)
        high = min(end, int(base[-1]) + radius + 1)
        block = _samples(reader, low, high - low)
        indices = base[:, None] + taps
        # Never interpolate against trimmed speech, including at a fractional offset.
        valid = (indices >= low) & (indices < high)
        data = block[np.clip(indices - low, 0, len(block) - 1)]
        yield i, np.einsum("ij,ijk->ik", kernels * valid, data)


def _place(track: np.ndarray, reader: wave.Wave_read, clip: dict) -> int:
    rate = reader.getframerate()
    # Half-open cuts use the stored decimal times. Rounding 0.1 + 0.2 up
    # to the next input frame would include the very first excluded sample.
    start, offset, duration = (Fraction(str(clip[k])) for k in ("start", "offset", "duration"))
    duration = min(duration, Fraction(reader.getnframes(), rate) - offset)
    first = math.ceil(offset * rate)
    end = math.ceil((offset + duration) * rate)
    begin = math.ceil(start * _RATE)
    finish = math.ceil((start + duration) * _RATE)
    if first >= end or begin >= finish or finish > len(track):
        raise ValueError("Empty recording interval")

    rise, fall = (Fraction(str(clip[k])) for k in ("fadeIn", "fadeOut"))
    if rise + fall > duration:
        scale = duration / (rise + fall)
        rise, fall = rise * scale, fall * scale
    lead = Fraction(begin, _RATE) - start
    origin = (offset + lead) * rate
    for i, block in _resample(reader, first, end, origin, finish - begin):
        # A single channel broadcasts to both speakers without attenuation.
        t = np.arange(i, i + len(block)) + float(lead * _RATE)
        level = np.full(len(block), clip["gain"], dtype=np.float64)
        if rise:
            level *= np.minimum(1, t / float(rise * _RATE))
        if fall:
            level *= np.minimum(1, (float(duration * _RATE) - t) / float(fall * _RATE))
        track[begin + i:begin + i + len(block)] += block * level[:, None]
    return finish


def _wave(track: np.ndarray) -> bytes:
    data = io.BytesIO()
    with wave.open(data, "wb") as wav:
        wav.setparams((2, 2, _RATE, 0, "NONE", ""))
        for i in range(0, len(track), _RATE):
            block = track[i:i + _RATE]
            wav.writeframesraw(np.clip(np.rint(block), -32768, 32767).astype("<i2").tobytes())
    return data.getvalue()


def render(clips: list[dict], sources: dict[str, story_audio.Attachment]) -> bytes:
    """Mix a validated story snapshot. Nothing is published or returned until every take succeeds."""
    if not clips or len(clips) > 2048 or len(sources) > 256:
        raise ValueError("Invalid mix size")
    groups: dict[str, list[dict]] = {}
    end = total = Fraction(0)
    for clip in clips:
        start, duration = Fraction(str(clip["start"])), Fraction(str(clip["duration"]))
        end = max(end, start + duration)
        total += duration
        if end > _MAX_SECONDS or total > 3600 or clip["gain"] > 1e100:
            raise ValueError("Mix exceeds limits")
        groups.setdefault(clip["audioId"], []).append(clip)
    if groups.keys() != sources.keys():
        raise ValueError("Recording set changed")

    track = np.zeros((math.ceil(end * _RATE), 2), dtype=np.float64)
    remaining = _MAX_BYTES
    finish = 0
    for source, placements in groups.items():
        item = sources[source]
        if item.source != source or not item.pin:
            raise RecordingError(source)
        try:
            with tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "take"
                with _Copy(path, remaining) as copy:
                    suffix, _, size = item.measure(copy)
                remaining -= size
                if suffix == ".mp3":
                    path = _decode_mp3(path)
                with wave.open(str(path), "rb") as reader:
                    if (reader.getnchannels() not in (1, 2) or reader.getsampwidth() not in (1, 2, 3, 4)
                            or not 0 < reader.getframerate() <= 192000):
                        raise ValueError("Unsupported recording")
                    # MP3 timing includes the header frame and codec padding.
                    if abs(reader.getnframes() / reader.getframerate() - item.duration) > 0.15:
                        raise ValueError("Incomplete decoding")
                    for clip in placements:
                        finish = max(finish, _place(track, reader, clip))
        except (FileNotFoundError, EOFError, wave.Error, ValueError, subprocess.SubprocessError):
            raise RecordingError(source) from None
    return _wave(track[:finish])
