"""The Apple backend must actually call all three GPU stages, on the pinned files."""
import io
import math
import sys
import wave
from types import ModuleType, SimpleNamespace

import numpy as np
import pytest
from helpers import reload_settings

from app.providers.base import Capability, GenerateRequest


@pytest.fixture
def model(monkeypatch, tmp_path):
    from app.providers import acestep_mlx as am
    from app.providers.native_process import worker_env

    root = tmp_path / "backend/models/acestep-native/checkpoints"
    (root / "acestep-v15-turbo").mkdir(parents=True)
    reload_settings(monkeypatch, **worker_env("acestep", tmp_path, tmp_path / "work"))
    state = SimpleNamespace(gpu=True, calls=[], missing=None, root=root)
    monkeypatch.setattr(am, "verify_files", lambda d, m: state.calls.append(("verified", d)) or {"verified_files": 14})
    monkeypatch.setattr(am, "find_spec", lambda name: True)
    for name in ("mlx", "mlx.core", "acemusic", "acemusic.backend", "acemusic.backend.step15",
                 "acemusic.backend.step15.mlx"):
        monkeypatch.setitem(sys.modules, name, ModuleType(name))
    mx = sys.modules["mlx.core"]
    sys.modules["mlx"].core = mx
    mx.gpu = "gpu"
    mx.default_device = lambda: SimpleNamespace(type="gpu" if state.gpu else "cpu")
    mx.metal = SimpleNamespace(is_available=lambda: state.gpu)
    mx.clear_cache = lambda: None
    mx.set_cache_limit = lambda size: None
    mx.get_active_memory = lambda: 10
    mx.get_peak_memory = lambda: 100

    class FakeAudio:
        def __init__(self, folder, dit, *, staged):
            state.calls.append(("loaded", folder, dit, staged))
            self.text = SimpleNamespace(forward=lambda tokens: None)
            self.vae = SimpleNamespace(decode=lambda x: None)
            self.params = dict(num_inference_steps=8, guidance_scale=1.0, shift=3.0)
            self.w = {"key": 0}
            self.staged = staged

        def velocity(self, *args):
            if state.missing == "change_device":
                state.gpu = False

        def offline(self, data, seed, cancelled):
            state.calls.append(("offline", data, seed, cancelled))
            if state.missing != "text":
                self.text.forward([1])
            self.text = None
            for _ in range(7 if state.missing == "dit" else 8):
                self.velocity(1, 2, 3, 4)
            if state.missing != "release":
                self.w.clear()
            if state.missing != "vae":
                self.vae.decode(None)
            frames = 200 if state.missing == "duration" else data["metadata"]["duration"] * 48000
            wave = np.tile(np.array([.2, -.1], dtype=np.float32), frames // 2)
            return np.stack((wave, -wave), axis=1)

    sys.modules["acemusic.backend.step15.mlx"].Audio = FakeAudio
    return am.AceMlxProvider(), state


def request():
    return GenerateRequest("  original instrumental  ", Capability.MUSIC, seconds=10, seed=0,
                           params={"inference_steps": 8, "guidance_scale": 1.0})


def test_original_weights_no_planning_and_staged_music(model):
    provider, state = model
    from app.registry import Registry
    assert isinstance(Registry().resolve(Capability.MUSIC, "acestep"), type(provider))
    assert provider.available() and provider.name
    result = provider.generate(request())
    assert state.calls[:2] == [("verified", state.root), ("loaded", state.root, "turbo", True)]
    assert state.calls[-1] == ("offline", {"think": False, "lyrics": "[Instrumental]",
                                           "metadata": {"caption": "original instrumental", "duration": 20,
                                                        "language": "unknown"}}, 0, None)
    stages = provider.info()["execution"]["last_generation"]
    assert stages["steps"] == 8 and stages["status"] == "succeeded"
    assert stages["text_encoder"] == stages["dit"] == stages["vae"] == ["mlx-gpu"]
    with wave.open(io.BytesIO(result.audio)) as track:
        assert track.getnchannels() == 2 and track.getnframes() == 480000
        assert track.getframerate() == 48000 and track.getsampwidth() == 2
        track.setpos(48000)
        assert np.frombuffer(track.readframes(1), dtype="<i2").tolist() == [6553, -6553]
        track.setpos(479999)
        assert track.readframes(1) == bytes(4)
    assert stages["source_seconds"] == 20 and stages["output_seconds"] == 10
    provider.unload()
    assert not provider.loaded


def test_overloaded_music_uses_one_gain_after_cut_and_fades(model):
    provider, _ = model
    audio = provider.load().audio
    offline = audio.offline

    def loud(*args):
        samples = offline(*args)
        samples[0] = samples[-1] = 8  # Faded or discarded, neither should lower the take.
        samples[48000:48002] = [[2, -0.5], [1.25, 0.25]]
        return samples

    audio.offline = loud
    result = provider.generate(request())
    with wave.open(io.BytesIO(result.audio)) as track:
        track.setpos(48000)
        # A peak of -1 dBFS, with the quieter channel still one quarter as loud.
        assert np.frombuffer(track.readframes(2), dtype="<i2").tolist() == [29203, -7300, 18252, 3650]


@pytest.mark.parametrize("seconds", [5, 8.5, 8.51, 18, 29.99999, 30])
def test_longer_context_no_padding_or_repetitions(model, seconds):
    provider, state = model
    req = request()
    req.seconds = seconds
    result = provider.generate(req)
    assert state.calls[-1][1]["metadata"]["duration"] == math.ceil(seconds) + 10
    with wave.open(io.BytesIO(result.audio)) as track:
        assert track.getnframes() == round(seconds * 48000)


@pytest.mark.parametrize("missing", ["text", "dit", "vae", "change_device", "duration", "release"])
def test_rejects_incomplete_music(model, missing):
    provider, state = model
    state.missing = missing
    with pytest.raises(RuntimeError):
        provider.generate(request())
    assert provider.info()["execution"]["last_generation"]["status"] == "failed"


@pytest.mark.parametrize("flag", ["ACESTEP_REQUIRE_MLX", "ACESTEP_MODEL", "ACESTEP_LM_MODEL", "ACESTEP_BACKEND",
                                  "HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "DEVICE"])
def test_no_cloud_or_ambiguous_runtime(model, monkeypatch, flag):
    provider, state = model
    monkeypatch.setenv(flag, "wrong")
    assert not provider.available()
    with pytest.raises(RuntimeError):
        provider.load()
    assert state.calls == []


def test_no_cpu_or_download(model):
    provider, state = model
    state.gpu = False
    with pytest.raises(RuntimeError):
        provider.load()
    assert state.calls == []


@pytest.mark.parametrize("field,value", [("prompt", "  "), ("seconds", 60), ("seed", -1),
                                         ("params", {"lyrics": "anything"}), ("params", {"inference_steps": 2})])
def test_extra_controls_rejected_before_loading(model, field, value):
    provider, state = model
    req = request()
    setattr(req, field, value)
    with pytest.raises(ValueError):
        provider.generate(req)
    assert state.calls == []
