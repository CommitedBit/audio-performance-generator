"""Black-box checks for the offline native WAV receipt."""
import hashlib
import json
import runpy
import struct
import subprocess
import sys
import wave
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "verify_native_wav.py"


def recording(tmp_path, samples, channels=1, rate=24000):
    path = tmp_path / "private recording.wav"
    with wave.open(str(path), "wb") as writer:
        writer.setparams((channels, 2, rate, 0, "NONE", ""))
        writer.writeframes(struct.pack(f"<{len(samples)}h", *samples))
    return path


def check(path, *args, ok=False):
    result = subprocess.run([sys.executable, SCRIPT, path, *args], capture_output=True, text=True, timeout=15)
    assert result.returncode == (0 if ok else 1), result
    assert path.name not in result.stdout + result.stderr
    assert str(path.parent) not in result.stdout + result.stderr
    report = json.loads(result.stdout)
    assert report["ok"] is ok
    assert bool(report["errors"]) != ok
    assert report["listening"] == "not_assessed"
    return report


def test_stereo_levels_and_digest_include_late_signal(tmp_path):
    # 1 MiB of silence, then the right channel alone carries sound.
    path = recording(tmp_path, [0] * 524288 + [0, -16384, 0, 16384] * 256, channels=2)
    report = check(path, ok=True)
    assert report["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
    assert report["frames"] == 262656
    assert report["sample_rate"] == 24000
    assert report["channels"] == 2
    assert report["duration"] == 262656 / 24000
    assert report["peak"] == 0.5
    assert report["rms"] == pytest.approx(0.5 * (512 / 525312) ** 0.5)
    assert report["max_channel_std"] == pytest.approx(0.5 * (512 / 262656) ** 0.5)
    assert report["possible_clipping"] is False


def test_clipping_warns_on_both_provider_rails(tmp_path):
    report = check(recording(tmp_path, [-32768, -32767, 0, 32767]), ok=True)
    assert report["peak"] == 1
    assert report["full_scale_fraction"] == 0.75
    assert report["possible_clipping"] is True


def test_duration_tolerance_in_seconds(tmp_path):
    path = recording(tmp_path, [-500, 500] * 12000)
    check(path, "--seconds", "1.15", ok=True)
    assert "duration" in check(path, "--seconds", "1.16")["errors"]
    check(path, "--seconds", "0.8", "--tolerance", ".2", ok=True)
    assert "duration" in check(path, "--seconds", "0.8", "--tolerance", ".19")["errors"]
    # 1.1 minus 0.15 rounds to just above 0.95 in binary floating point.
    check(recording(tmp_path, [-500, 500] * 11400), "--seconds", "1.1", ok=True)


@pytest.mark.parametrize("args", [
    ("--unknown", "arg"), ("--seconds", "bad"), ("--seconds", "nan"), ("--seconds", "0"), ("--seconds", "1", "--tolerance", "inf"),
    ("--seconds", "1", "--tolerance", "-1"),
])
def test_invalid_limits_cannot_disable_checks(tmp_path, args):
    check(recording(tmp_path, [-500, 500]), *args)


@pytest.mark.parametrize(("samples", "channels"), [
    ([], 1), ([0, 0], 1), ([-20, 20], 1), ([500, 500], 1), ([500, -500] * 32, 2),
    ([-500, 500] * 3, 3),
])
def test_empty_quiet_dc_or_unsupported_channels(tmp_path, samples, channels):
    check(recording(tmp_path, samples, channels))


@pytest.mark.parametrize("damage", [
    "missing", "garbage", "truncated", "partial", "float", "codec", "rate", "bits", "align", "byte_rate", "data_size",
])
def test_bad_files_fail_without_disclosing_paths(tmp_path, damage):
    path = recording(tmp_path, [-500, 500] * 64)
    data = bytearray(path.read_bytes())
    if damage == "missing":
        path.unlink()
    else:
        if damage == "garbage":
            data = b"bad"
        elif damage == "truncated":
            del data[-2:]
        elif damage == "partial":
            struct.pack_into("<I", data, 40, len(data) - 45)
        elif damage == "float":
            struct.pack_into("<HHIIHH", data, 20, 3, 1, 24000, 96000, 4, 32)
            struct.pack_into("<f", data, 44, float("nan"))
        elif damage == "codec":
            struct.pack_into("<H", data, 20, 6)
        elif damage == "rate":
            struct.pack_into("<II", data, 24, 384000, 768000)
        elif damage == "bits":
            struct.pack_into("<H", data, 34, 12)
        elif damage == "align":
            struct.pack_into("<IH", data, 28, 24000, 1)
        elif damage == "byte_rate":
            struct.pack_into("<I", data, 28, 48001)
        elif damage == "data_size":
            struct.pack_into("<I", data, 40, len(data) - 43)
        path.write_bytes(data)
    check(path)


def test_padded_metadata_is_hashed_but_never_echoed(tmp_path):
    path = recording(tmp_path, [-500, 500] * 64)
    data = bytearray(path.read_bytes())
    data[12:12] = struct.pack("<4sI", b"JUNK", 7) + b"private\0"
    struct.pack_into("<I", data, 4, len(data) - 8)
    path.write_bytes(data)
    report = check(path, ok=True)
    assert "private" not in json.dumps(report)
    assert report["sha256"] == hashlib.sha256(data).hexdigest()
    assert report["frames"] == 128


def windows(level, count):
    """Synthetic 100 ms blocks at 8 kHz."""
    return [-level, level] * (400 * count)


def test_music_rejects_collapsed_tail_without_changing_default(tmp_path):
    path = recording(tmp_path, windows(500, 55) + windows(24, 45), rate=8000)
    default = check(path, "--seconds", "10", ok=True)
    assert "music" not in default
    report = check(path, "--seconds", "10", "--music")
    assert report["sha256"] == default["sha256"]
    assert set(report["errors"]) == {"music_coverage", "music_tail", "music_gap"}
    assert report["music"]["active_fraction"] == 0.55
    assert report["music"]["tail_active_seconds"] == 0
    assert report["music"]["longest_quiet_seconds"] == 4.5
    assert report["music"]["threshold_rms"] == pytest.approx(10 ** (-55 / 20))


@pytest.mark.parametrize("tail", [
    windows(100, 16),  # Above the absolute floor but more than 38 dB down.
    [16000] * 12800,  # A stuck nonzero decoder is still quiet.
])
def test_music_tail_requires_signal_beyond_four_windows(tmp_path, tail):
    path = recording(tmp_path, windows(16000, 84) + tail, rate=8000)
    report = check(path, "--music")
    assert report["errors"] == ["music_tail"]
    assert report["music"]["tail_active_seconds"] == 0.4


def test_music_gap_cannot_hide_behind_good_total_and_tail(tmp_path):
    path = recording(tmp_path, windows(500, 60) + windows(0, 31) + windows(500, 60), rate=8000)
    assert check(path, "--music")["errors"] == ["music_gap"]


def test_music_sparse_intervals_fail_even_with_active_ending(tmp_path):
    path = recording(tmp_path, (windows(0, 10) + windows(500, 10)) * 5, rate=8000)
    assert check(path, "--music")["errors"] == ["music_coverage"]


def test_music_inclusive_boundaries_and_partial_final_window(tmp_path):
    path = recording(tmp_path, windows(0, 30) + windows(500, 70), rate=8000)
    assert check(path, "--music", ok=True)["music"]["active_fraction"] == 0.7
    path = recording(tmp_path, windows(500, 85) + windows(0, 15), rate=8000)
    assert check(path, "--music", ok=True)["music"]["tail_active_seconds"] == 0.5
    # A partial final window shifts the last two seconds by exactly its length.
    path = recording(tmp_path, windows(500, 85) + windows(0, 15) + [0] * 80, rate=8000)
    assert check(path, "--music")["music"]["tail_active_seconds"] == 0.49


def test_music_stereo_offsets_cannot_hide_a_quiet_tail(tmp_path):
    # In-phase sound, then different constant levels on left and right.
    path = recording(tmp_path, [-500, -500, 500, 500] * 32000 + [500, -500] * 16000, channels=2, rate=8000)
    verify = runpy.run_path(str(SCRIPT))["verify"]
    assert verify(path)["ok"]
    assert verify(path, music=True)["errors"] == ["music_tail"]
