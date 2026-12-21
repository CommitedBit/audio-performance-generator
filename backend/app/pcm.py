"""Shared local decoding and PCM measurements for provider output and mix rendering."""
from __future__ import annotations

import subprocess
import wave
from pathlib import Path

import numpy as np


def check_format(reader: wave.Wave_read) -> None:
    if (reader.getnchannels() not in (1, 2) or reader.getsampwidth() not in (1, 2, 3, 4)
            or not 0 < reader.getframerate() <= 192000):
        raise ValueError("Unsupported recording")


def check_duration(reader: wave.Wave_read, expected: float) -> None:
    # MP3 timing includes the header frame and codec padding.
    if abs(reader.getnframes() / reader.getframerate() - expected) > 0.15:
        raise ValueError("Incomplete decoding")


def decode_mp3(path: Path) -> Path:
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


def samples(reader: wave.Wave_read, start: int, count: int) -> np.ndarray:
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
