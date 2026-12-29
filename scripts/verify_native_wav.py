#!/usr/bin/env python3
"""Check a local Story provider's PCM16 WAV without playing it. Requires NumPy.

Run with the base backend environment. Levels are linear fractions of full scale.
A full-scale sample flags possible clipping for inspection. Music mode screens
for sustained signal in 100 ms windows, with DC removed per channel. It can
reject intentional pauses and fades. Listening remains a separate check.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import struct
from collections.abc import Callable
from pathlib import Path
from typing import BinaryIO

import numpy as np


def measure(stream: BinaryIO, *, music: bool = False) -> dict:
    # Read the same bytes we hash. wave.open rounds partial samples up to a
    # whole byte and trusts inconsistent block alignments and byte rates.
    digest = hashlib.sha256()

    def read(size: int) -> bytes:
        chunk = stream.read(size)
        if len(chunk) != size:
            raise ValueError("short WAV")
        digest.update(chunk)
        return chunk

    before = os.fstat(stream.fileno())
    riff, size, kind = struct.unpack("<4sI4s", read(12))
    if riff != b"RIFF" or kind != b"WAVE" or size + 8 != before.st_size:
        raise ValueError("invalid RIFF")
    channels = rate = 0
    result = None
    while stream.tell() < before.st_size:
        tag, length = struct.unpack("<4sI", read(8))
        if tag == b"fmt ":
            if channels or length not in (16, 18):
                raise ValueError("invalid format chunk")
            codec, channels, rate, byte_rate, align, bits = struct.unpack("<HHIIHH", read(16))
            # Only Story's integer PCM16 format can pass. This excludes NaN/Inf.
            if (codec != 1 or bits != 16 or channels not in (1, 2) or not 8000 <= rate <= 192000
                    or align != channels * 2 or byte_rate != rate * align
                    or (length == 18 and read(2) != b"\0\0")):
                raise ValueError("unsupported WAV")
        elif tag == b"data":
            if result is not None or not channels or not length or length % (2 * channels):
                raise ValueError("invalid data chunk")
            result = levels(read, length // (2 * channels), channels, rate, music=music)
        else:
            # Metadata is private. Include padding in the hash, never in the report.
            remaining = length + length % 2
            while remaining:
                remaining -= len(read(min(remaining, 65536)))

    after = os.fstat(stream.fileno())
    if result is None or (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise ValueError("missing or changing audio")
    return {**result, "sha256": digest.hexdigest()}


def music_coverage(windows: list[float], window: int, frames: int, rate: int) -> dict:
    # Decoder residue may fluctuate above zero even after the music stops.
    threshold = max(10 ** (-55 / 20), max(windows) * 10 ** (-38 / 20))
    tail = min(frames, 2 * rate)
    active = tail_active = quiet = longest = 0
    for index, rms in enumerate(windows):
        start = index * window
        end = min(frames, start + window)
        if rms >= threshold:
            active += end - start
            tail_active += max(0, end - max(start, frames - tail))
            quiet = 0
        else:
            quiet += end - start
            longest = max(longest, quiet)
    return {
        "window_seconds": window / rate, "threshold_rms": threshold, "loudest_window_rms": max(windows),
        "active_fraction": active / frames, "longest_quiet_seconds": longest / rate,
        "tail_seconds": tail / rate, "tail_active_seconds": tail_active / rate,
    }


def levels(read: Callable[[int], bytes], frames: int, channels: int, rate: int, *, music: bool = False) -> dict:
    total = np.zeros(channels)
    energy = np.zeros(channels)
    peak = full_scale = 0
    window = rate // 10 if music else 65536
    windows = []
    for start in range(0, frames, window):
        count = min(window, frames - start)
        raw = read(count * channels * 2)
        samples = np.frombuffer(raw, dtype="<i2").reshape(count, channels).astype(np.float64)
        if music:
            windows.append(math.sqrt(samples.var(axis=0).mean()) / 32768)
        total += samples.sum(axis=0)
        energy += np.square(samples).sum(axis=0)
        magnitude = np.abs(samples)
        peak = max(peak, float(magnitude.max()))
        # pcm_to_wav maps -1 to -32767 as well as +1 to +32767.
        full_scale += int(np.count_nonzero(magnitude >= 32767))

    # Distinct DC offsets in left and right channels are still silence.
    variance = energy / frames - np.square(total / frames)
    result = {
        "frames": frames, "sample_rate": rate, "channels": channels,
        "duration": frames / rate, "peak": peak / 32768,
        "rms": math.sqrt(energy.mean() / frames) / 32768,
        "max_channel_std": math.sqrt(max(0.0, float(variance.max()))) / 32768,
        "full_scale_fraction": full_scale / (frames * channels), "possible_clipping": full_scale > 0,
    }
    if music:
        result["music"] = music_coverage(windows, window, frames, rate)
    return result


def verify(path: Path, seconds: float | None = None, tolerance: float = 0.15, *, music: bool = False) -> dict:
    errors = []
    report = {"listening": "not_assessed", "errors": errors, "ok": False}
    if (seconds is not None and (not math.isfinite(seconds) or seconds <= 0)
            or not math.isfinite(tolerance) or tolerance < 0):
        errors.append("invalid_limits")
        return report

    try:
        with path.open("rb") as stream:
            report.update(measure(stream, music=music))
    except (OSError, ValueError):
        # File system exceptions may contain private file names.
        errors.append("invalid_wav")
        return report

    if seconds is not None:
        report.update(expected_seconds=seconds, tolerance=tolerance)
        # Decimal endpoints can round one float apart. Keep zero tolerance exact.
        margin = tolerance + math.ulp(seconds) if tolerance else 0
        if abs(report["duration"] - seconds) > margin:
            errors.append("duration")
    # Keep the same floors as smoke_gpu.py.
    if report["rms"] < 1e-3:
        errors.append("silent")
    elif report["max_channel_std"] < 1e-4:
        errors.append("constant")
    if music:
        coverage = report["music"]
        if coverage["active_fraction"] < 0.70:
            errors.append("music_coverage")
        if coverage["tail_active_seconds"] < coverage["tail_seconds"] / 4:
            errors.append("music_tail")
        if coverage["longest_quiet_seconds"] > 3:
            errors.append("music_gap")
    report["ok"] = not errors
    return report


class ReceiptParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        # Python 3.10/3.11 can echo private arguments even with exit_on_error=False.
        raise argparse.ArgumentError(None, "invalid arguments")


def main() -> int:
    parser = ReceiptParser(description=__doc__)
    parser.add_argument("path", type=Path)
    parser.add_argument("--music", action="store_true", help=(
        "require 70%% active overall, 25%% active in the final 2 s and no quiet run over 3 s "
        "(active RMS at least -55 dBFS and within 38 dB of the loudest window)"
    ))
    parser.add_argument("--seconds", type=float, help="expected duration in seconds")
    parser.add_argument("--tolerance", type=float, default=0.15, help="absolute tolerance in seconds (default 0.15)")
    try:
        args = parser.parse_args()
        report = verify(args.path, args.seconds, args.tolerance, music=args.music)
    except argparse.ArgumentError:
        report = {"ok": False, "errors": ["invalid_arguments"], "listening": "not_assessed"}
    print(json.dumps(report, allow_nan=False))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
