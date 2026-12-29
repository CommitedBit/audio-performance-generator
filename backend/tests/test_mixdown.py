"""Mix a pinned recording, never the discarded part of a take."""
from __future__ import annotations

import hashlib
import io
import shutil
import subprocess
import wave

import numpy as np
import pytest

from app import mixdown, storage, story_audio
from app.providers.base import mp3_duration


def attach(samples, *, rate=44100, width=2):
    samples = np.asarray(samples)
    data = io.BytesIO()
    with wave.open(data, "wb") as wav:
        wav.setparams((1 if samples.ndim == 1 else samples.shape[1], width, rate, 0, "NONE", ""))
        raw = samples.astype("<i4").view("u1").reshape(-1, 4)[:, :width]
        wav.writeframes(raw.tobytes())
    audio = data.getvalue()
    source = storage.save_audio(audio)
    return story_audio.Attachment(source, len(samples) / rate, (".wav", hashlib.sha256(audio).hexdigest()))


def place(item, **changes):
    return dict({"audioId": item.source, "start": 0, "offset": 0, "duration": item.duration,
                 "sourceDuration": item.duration, "gain": 1, "fadeIn": 0, "fadeOut": 0}, **changes)


def result(*items, clips=None):
    body = mixdown.render(clips if clips is not None else [place(i) for i in items],
                          {i.source: i for i in items})
    with wave.open(io.BytesIO(body), "rb") as wav:
        assert wav.getparams()[:3] == (2, 2, 44100)
        assert len(body) == 44 + 4 * wav.getnframes()
        return np.frombuffer(wav.readframes(wav.getnframes()), "<i2").reshape(-1, 2)


def test_repeated_source_uses_one_verified_copy_for_every_cut(monkeypatch):
    voice = attach(np.repeat([4000, -27000, 8000], 441))
    bed = attach(np.tile([1000, -2000], (882, 1)))
    calls = []
    measure = story_audio.Attachment.measure

    def replace_after_copy(self, snapshot):
        info = measure(self, snapshot)
        storage.audio_path(self.source).write_bytes(b"unexpected replacement")
        calls.append(self.source)
        return info

    monkeypatch.setattr(story_audio.Attachment, "measure", replace_after_copy)
    out = result(voice, bed, clips=[
        place(voice, start=0.01, duration=0.01, gain=0.5),
        place(bed, start=0.01),
        place(voice, start=0.04, duration=0.01, offset=0.02, gain=1.25),
    ])
    assert sorted(calls) == sorted([voice.source, bed.source])
    expected = [[0, 0], [3000, 0], [1000, -2000], [0, 0], [10000, 10000]]
    np.testing.assert_array_equal(out, np.repeat(expected, 441, axis=0))


def test_shorten_long_fades_in_proportion_and_keep_the_peak():
    item = attach(np.full(4410, 12000))
    short = result(item, clips=[place(item, gain=0.5, fadeIn=0.08, fadeOut=0.12)])
    assert short[[0, 882, 1764, 3087, 4409], 0].tolist() == [0, 3000, 6000, 3000, 2]
    normal = result(item, clips=[place(item, fadeIn=0.02, fadeOut=0.02)])
    assert normal[[441, 882, 2205, 3528, 3969], 1].tolist() == [6000, 12000, 12000, 12000, 6000]


def test_quantize_only_after_summing_and_leave_safe_cancellation_alone():
    a = attach([32000, -32000, 1, 3, -1, -3])
    b = attach([32000, -32000, 1, 3, -1, -3])
    c = attach([-32000, 32000, 0, 0, 0, 0])
    out = result(a, b, c, clips=[place(a, gain=0.5), place(b), place(c)])
    assert out[:, 0].tolist() == [16000, -16000, 2, 4, -2, -4]
    assert not result(a, clips=[place(a, gain=0)]).any()


@pytest.mark.parametrize("sign", [1, -1])
def test_late_overlap_turns_down_the_entire_stereo_mix_once(sign):
    # The loudest sample is in the second output block, on the right.
    bed = attach(np.tile([10000, -20000 * sign], (44103, 1)))
    hit = attach([[0, -20000 * sign], [0, -16000 * sign], [-10000, 0]])
    clips = [place(bed), place(hit, start=1)]
    out = result(bed, hit, clips=clips)
    # -1 dBFS at the 40000 peak. The quieter overloaded peak must
    # remain distinct, and the opposite speaker must keep its balance.
    assert out.shape == (44103, 2)
    assert out[[0, 44099, 44100, 44101, 44102]].tolist() == [
        [7301, -14602 * sign], [7301, -14602 * sign], [7301, -29205 * sign],
        [7301, -26284 * sign], [0, -14602 * sign],
    ]
    assert clips == [place(bed), place(hit, start=1)]


@pytest.mark.parametrize("gain", [2, 1e100])
def test_single_loud_clip_is_scaled_before_pcm_conversion(gain):
    item = attach([16384, -16384, 8192, 0])
    out = result(item, clips=[place(item, gain=gain)])
    assert out[:, 0].tolist() == [29205, -29205, 14602, 0]


def test_resampling_can_overload_a_single_unamplified_clip():
    # A band-limited step overshoots even though no input sample is too loud.
    item = attach(np.repeat([0, 30000, 0], 800), rate=24000)
    out = result(item)
    assert out.max() == 29205
    assert 0 < out[2205, 0] < 29205


@pytest.mark.parametrize("value", [np.nan, np.inf, -np.inf])
def test_nonfinite_samples_cannot_silence_or_bypass_peak_check(value):
    with pytest.raises(ValueError):
        mixdown._wave(np.array([[40000.0, value]]))


@pytest.mark.parametrize(("width", "values", "expected"), [
    (1, [0, 128, 255], [-32768, 0, 32512]),
    (2, [-32768, 0, 32767], [-32768, 0, 32767]),
    (3, [-8388608, 256, 8388607], [-32768, 1, 32767]),
    (4, [-2147483648, -65536, 2147483647], [-32768, -1, 32767]),
])
def test_signed_pcm_and_unsigned_eight_bit(width, values, expected):
    assert result(attach(values, width=width))[:, 1].tolist() == expected


@pytest.mark.parametrize("rate", [16000, 24000, 48000])
def test_convert_rate_without_using_a_single_sample_outside_either_trim(rate):
    length = rate // 10
    tone = np.rint(6000 * np.sin(np.arange(length) * (2 * np.pi * 330 / rate)))
    hidden = np.full(rate // 100, 32000)
    outputs = []
    for sign in (1, -1):
        item = attach(np.concatenate([sign * hidden, tone, sign * hidden]), rate=rate)
        outputs.append(result(item, clips=[place(item, offset=0.01, duration=0.1)]))
    assert outputs[0].shape == (4410, 2)
    np.testing.assert_array_equal(*outputs)
    expected = 6000 * np.sin(np.arange(4410) * (2 * np.pi * 330 / 44100))
    assert np.max(np.abs(outputs[0][300:-300, 1] - expected[300:-300])) < 3


def test_nearly_integral_offset_does_not_shift_when_a_resampling_phase_repeats():
    # A saved offset one float below 10 ms still selects source frame 240.
    # Adding a whole number of periods must not round up its base index
    # while the repeated kernel continues to use a phase just below one.
    item = attach(np.rint(10000 * np.sin(np.arange(24000) * (2 * np.pi * 3100 / 24000))), rate=24000)
    exact = result(item, clips=[place(item, offset=0.01, duration=0.5)])
    near = result(item, clips=[place(item, offset=0.009999999999999998, duration=0.5)])
    assert np.max(np.abs(near - exact)) <= 1


def test_no_ultrasonic_fold_into_the_audible_band():
    tone = 20000 * np.sin(np.arange(9600) * (2 * np.pi * 23000 / 48000))
    out = result(attach(np.rint(tone), rate=48000))
    assert np.max(np.abs(out[500:-500, 0])) < 20


def test_reject_missing_changed_and_damaged_sources_even_at_zero_gain():
    item = attach([100, 200, 300])
    file = storage.audio_path(item.source)
    for data in [file.read_bytes()[:-1] + b"\x12", b"invalid", None]:
        if data is None:
            file.unlink()
        else:
            file.write_bytes(data)
        with pytest.raises(mixdown.RecordingError) as problem:
            result(item, clips=[place(item, gain=0)])
        assert problem.value.source == item.source


def test_no_fallback_for_unsupported_channels_or_unpinned_audio():
    item = attach([[4, 5, 6]] * 10)
    with pytest.raises(mixdown.RecordingError):
        result(item)
    mono = attach([1] * 50)
    with pytest.raises(mixdown.RecordingError):
        result(story_audio.Attachment(mono.source, mono.duration, None))


def test_bound_output_duration_and_source_bytes_before_returning_a_wave(monkeypatch):
    item = attach(np.full(4410, 1200))
    for clips in ([], [place(item, start=1e300)], [place(item, start=600)], [place(item)] * 2049):
        with pytest.raises(ValueError):
            result(item, clips=clips)
    with pytest.raises(ValueError):
        mixdown.render([place(item)], {})
    monkeypatch.setattr(mixdown, "_MAX_BYTES", 64)
    with pytest.raises(ValueError):
        result(item)


def test_budget_is_shared_by_distinct_takes_only(monkeypatch):
    a = attach([1, 2, 3])
    b = attach([1, 2, 3])
    monkeypatch.setattr(mixdown, "_MAX_BYTES", 50)
    assert result(a, clips=[place(a), place(a)])[:3, 0].tolist() == [2, 4, 6]
    with pytest.raises(mixdown.RecordingError) as bad:
        result(a, b)
    assert bad.value.source == b.source


def test_reject_excess_work_before_reading_any_recordings(monkeypatch):
    item = attach([10, 20])
    def fail(*args):
        pytest.fail("No storage I/O expected")
    monkeypatch.setattr(story_audio.Attachment, "measure", fail)
    with pytest.raises(ValueError, match="exceeds limits"):
        result(item, clips=[place(item, duration=60)] * 61)
    with pytest.raises(ValueError, match="Invalid mix size"):
        mixdown.render([place(item)], {str(i): item for i in range(257)})


def test_trims_with_no_addressable_frames_cannot_produce_a_partial_mix():
    item = attach([7, 8, 9, 10])
    with pytest.raises(mixdown.RecordingError):
        result(item, clips=[place(item), place(item, offset=0.000001, duration=0.000001)])


def test_mp3_requires_a_working_local_decoder(monkeypatch):
    # Strict catalog timing can be valid even if decoding is unavailable.
    data = (b"\xff\xfb\x90\x00" + bytes(413)) * 10
    source = storage.save_audio(data, suffix=".mp3")
    item = story_audio.Attachment(source, mp3_duration(data), (".mp3", hashlib.sha256(data).hexdigest()))
    monkeypatch.setenv("PATH", "")
    with pytest.raises(mixdown.RecordingError):
        result(item)


def test_local_mp3_when_lame_encoder_is_installed(tmp_path):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg or b"libmp3lame" not in subprocess.check_output([ffmpeg, "-hide_banner", "-encoders"]):
        pytest.skip("Local FFmpeg with libmp3lame required for synthetic MP3")
    item = attach(np.rint(10000 * np.sin(np.arange(22050) * (2 * np.pi * 330 / 44100))))
    target = tmp_path / "source.mp3"
    subprocess.run([ffmpeg, "-v", "error", "-i", storage.audio_path(item.source), "-c:a", "libmp3lame", target],
                   check=True)
    data = target.read_bytes()
    source = storage.save_audio(data, suffix=".mp3")
    mp3 = story_audio.Attachment(source, mp3_duration(data, strict=True),
                                 (".mp3", hashlib.sha256(data).hexdigest()))
    out = result(mp3)
    assert out.shape == (22050, 2)
    assert np.max(np.abs(out[:, 0])) > 8000
    np.testing.assert_array_equal(out[:, 0], out[:, 1])
