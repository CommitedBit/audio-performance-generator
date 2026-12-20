"""A provider must return a complete, playable take before the job can succeed."""
from __future__ import annotations

import io
import shutil
import subprocess
import wave
from uuid import uuid4

import pytest
from helpers import make_wav, wait_for_job
from test_private_jobs import story as story

from app import catalog, main, pcm
from app.config import get_settings
from app.jobs import JobQueue
from app.providers.base import AudioResult, mp3_duration, pcm_to_wav


def field(data, index, value):
    return data[:index] + value.to_bytes(4, "little") + data[index + 4:]


def recording(samples, width=2):
    stream = io.BytesIO()
    with wave.open(stream, "wb") as out:
        out.setparams((1, width, 24000, 0, "NONE", ""))
        out.writeframes(samples)
    return stream.getvalue()


def submit(api, story, monkeypatch, data, mime):
    calls = []

    def generate(req):
        calls.append(req)
        return AudioResult(data, 24000, 999, story.voice.id, mime)

    monkeypatch.setattr(story.voice, "generate", generate)
    url = "/v1/audio/speech?wait=false"
    body = {"input": "Listen"}
    headers = {"X-Story-Request": str(uuid4())}
    response = api.post(url, headers=headers, json=body)
    assert response.status_code == 202
    job = wait_for_job(api, response.json()["id"])
    # A duplicate submission must give the same durable outcome after a restart.
    monkeypatch.setattr(main, "queue", JobQueue())
    assert api.post(url, headers=headers, json=body).json() == job
    assert len(calls) == 1
    return job


def rejected(api, story, monkeypatch, data, mime="audio/wav"):
    job = submit(api, story, monkeypatch, data, mime)
    assert job["status"] == "error" and job["error"] == "generation failed"
    assert job["audio_id"] is None and job["audio_url"] is None
    assert not list(get_settings().audio_dir.iterdir())
    with catalog.connect(story.path) as db:
        row, = db.execute("SELECT status, audio_id FROM generation_jobs")
        assert tuple(row) == ("error", None)
        for table in ("private_takes", "take_placements", "recording_hashes"):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()


_tone = make_wav(0.25)
_frame = b"\xff\xfb\x90\x00" + bytes(413)


@pytest.mark.parametrize("data", [
    pytest.param(_tone[:-2], id="cut"),
    pytest.param(field(_tone[:-2], 4, len(_tone) - 10), id="short-data"),
    pytest.param(field(_tone, 4, len(_tone)), id="short-riff"),
    pytest.param(field(field(_tone + b"\0", 4, len(_tone) - 7), 40, len(_tone) - 43), id="half-sample"),
    pytest.param(field(_tone, 24, 0), id="zero-rate"),
    pytest.param(_tone[:32] + b"\x08\x00" + _tone[34:], id="alignment"),
    pytest.param(field(_tone, 28, 12), id="byte-rate"),
    pytest.param(field(_tone + b"JUNK\x07\0\0\0part", 4, len(_tone) + 4), id="short-tag"),
    pytest.param(field(_tone + _tone[36:], 4, 2 * len(_tone) - 44), id="two-data-chunks"),
    pytest.param(pcm_to_wav([[0.5] * 100, [-0.5] * 100], 24000), id="stereo-dc"),
    pytest.param(recording(b"\x80" * 501, 1), id="silent-8"),
    pytest.param(recording(b"\0\0\x20" * 1024, 3), id="constant-24"),
])
def test_invalid_wav_never_publishes(api, story, monkeypatch, data):
    rejected(api, story, monkeypatch, data)


def test_wrong_type_cannot_bypass_validation(api, story, monkeypatch):
    rejected(api, story, monkeypatch, _tone, "text/plain")


def test_stereo_preserves_a_quiet_channel_and_late_signal(api, story, monkeypatch):
    # A long pause and a silent channel are both legal.
    right = [0.0] * 100000 + [0.5, -0.5] * 100
    data = pcm_to_wav([[0.0] * len(right), right], 24000)
    job = submit(api, story, monkeypatch, data, "audio/wav")
    assert job["status"] == "done"
    assert job["meta"]["duration"] == len(right) / 24000


def test_mp3_needs_local_decoding(api, story, monkeypatch):
    monkeypatch.setenv("PATH", "")
    rejected(api, story, monkeypatch, _frame * 4, "audio/mpeg")


@pytest.mark.parametrize("header,flags,count", [
    (b"Info", 1, 4), (b"Xing", 2, 417 * 6),
])
def test_mp3_declared_totals_checked_before_decode(api, story, monkeypatch, header, flags, count):
    # Every remaining frame is intact, but the encoder announced more.
    data = bytearray(_frame * 4)
    data[36:48] = header + flags.to_bytes(4, "big") + count.to_bytes(4, "big")
    calls = []

    def unexpected_decode(*args, **kwargs):
        calls.append(True)
        raise AssertionError("decoded incomplete frames")

    monkeypatch.setattr(subprocess, "run", unexpected_decode)
    rejected(api, story, monkeypatch, bytes(data), "audio/mpeg")
    assert not calls


def test_only_complete_frames_reach_local_decoder(api, story, monkeypatch):
    calls = []

    def decoded(path):
        calls.append(path)
        output = path.with_suffix(".wav")
        output.write_bytes(make_wav(0.1))
        return output

    monkeypatch.setattr(pcm, "decode_mp3", decoded)
    rejected(api, story, monkeypatch, _frame * 4 + _frame[:3], "audio/mpeg")
    assert not calls


@pytest.mark.parametrize("case", ["valid", "silence", "short-frame", "missing-frame"])
def test_real_mp3_output(api, story, monkeypatch, tmp_path, case):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg or b"libmp3lame" not in subprocess.check_output([ffmpeg, "-hide_banner", "-encoders"]):
        pytest.skip("Local FFmpeg with libmp3lame required for synthetic MP3")
    path = tmp_path / "output.mp3"
    subprocess.run([ffmpeg, "-v", "error", "-f", "wav", "-i", "pipe:0",
                    "-c:a", "libmp3lame", "-b:a", "64k", path],
                   input=make_wav(0.5, silent=case == "silence"), check=True)
    data = path.read_bytes()
    if case == "valid":
        job = submit(api, story, monkeypatch, data, "audio/mpeg")
        assert job["status"] == "done"
        assert job["meta"]["duration"] == mp3_duration(data, strict=True)
        assert (get_settings().audio_dir / (job["audio_id"] + ".mp3")).read_bytes() == data
    else:
        # At 64 kbps, 24 kHz MPEG-2 frames are exactly 192 bytes.
        if case == "missing-frame":
            assert b"Info" in data[:160] and data[-192] == 0xff
            data = data[:-192]
        if case == "short-frame":
            data = data[:-1]
        rejected(api, story, monkeypatch, data, "audio/mpeg")
