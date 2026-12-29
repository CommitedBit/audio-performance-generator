"""Native MOSS profile, with a tiny stand-in for the pinned MLX pipeline."""
from __future__ import annotations

import hashlib
import importlib.machinery
import io
import json
import sys
import wave
from pathlib import Path
from types import ModuleType, SimpleNamespace

import numpy as np
import pytest
from helpers import reload_settings, wait_for_job

from app import registry
from app.providers.base import Capability, GenerateRequest, SilentOutputError

PROVIDER = "moss-sfx-mlx"
PROFILE = Path(__file__).resolve().parents[2] / "profiles/native-moss.env"


def test_explicit_moss_opt_in(monkeypatch):
    for providers, opt_in, expected in [
        ("auto", "1", False), ("acestep", "1", False), (PROVIDER, "0", False),
        (PROVIDER, None, False), (PROVIDER, "1", True), ("acestep, " + PROVIDER, "1", True),
    ]:
        reload_settings(monkeypatch, PROVIDERS=providers, MOSS_REQUIRE_MLX=opt_in)
        assert (registry.Registry().get(PROVIDER) is not None) == expected


def _decode(latents):
    # Depend on both edges of the pinned DAC receptive field. A missing
    # halo would otherwise pass a shape check and make audible seams.
    x = latents[:, :1, :]
    padded = np.pad(x, ((0, 0), (0, 0), (10, 10)))
    values = x + 0.3 * padded[..., :-20] - 0.2 * padded[..., 20:]
    return np.repeat(values * 0.5, 960, axis=-1)


@pytest.fixture
def native(monkeypatch, tmp_path):
    from app.providers import moss_sfx

    env = dict(line.split("=", 1) for line in PROFILE.read_text().splitlines() if line and not line.startswith("#"))
    assert env["PROVIDERS"] == env["REQUIRED_PROVIDERS"] == PROVIDER
    assert env["MOSS_LOCAL_DIR"] == "./backend/models/moss-native"
    root = tmp_path / "weights"
    manifest = json.loads(moss_sfx._MANIFEST.read_text())
    for entry in manifest["files"]:
        path = root / entry["path"]
        path.parent.mkdir(exist_ok=True, parents=True)
        payload = entry["path"].encode()
        path.write_bytes(payload)
        entry.update(bytes=len(payload), sha256=hashlib.sha256(payload).hexdigest())
    manifest["total_bytes"] = sum(entry["bytes"] for entry in manifest["files"])
    local = tmp_path / "test-weights.json"
    local.write_text(json.dumps(manifest))
    monkeypatch.setattr(moss_sfx, "_MANIFEST", local)
    env.update(DATA_DIR=str(tmp_path / "data"), MOSS_LOCAL_DIR=str(root))
    reload_settings(monkeypatch, **env)
    state = SimpleNamespace(root=root, manifest=manifest, device="gpu", metal=True, cleared=[], loads=[], calls=[], offline=True,
                            skip="", invalid="", fail_device_at="", rate=48000, cache_limits=[],
                            decoded=[], evaluated=[], fail_tile=0)

    def decode(z):
        state.decoded.append(z.shape[-1])
        if state.fail_tile == len(state.decoded):
            state.device = "cpu"
        audio = _decode(z)
        if state.invalid == "tile":
            return audio[..., :-1]
        return audio

    class Pipeline:
        @classmethod
        def from_pretrained(cls, *, model_dir):
            assert Path(model_dir) == root
            state.loads.append(model_dir)
            pipe = cls()
            pipe.sample_rate = state.rate
            pipe.engine = SimpleNamespace(prompter=SimpleNamespace(text_encoder=lambda: None),
                                          dit=lambda: None, vae=SimpleNamespace(decode=decode))
            return pipe

        def __call__(self, *, prompt, seconds, num_inference_steps, cfg_scale, seed, max_inference_seconds):
            state.calls.append((prompt, seconds, num_inference_steps, cfg_scale, seed, max_inference_seconds))
            frames = max_inference_seconds * 50
            state.latents = np.broadcast_to(np.sin(np.arange(frames) * 0.37), (1, 128, frames))
            audio = _decode(state.latents) if state.skip == "vae" else None
            for name, run in [("text_encoder", self.engine.prompter.text_encoder),
                              ("dit", self.engine.dit), ("vae", self.engine.vae.decode)]:
                if state.fail_device_at == name:
                    state.device = "cpu"
                if state.skip != name:
                    if name == "vae":
                        audio = run(state.latents)
                    else:
                        run()
                state.device = "gpu"
            audio = audio[..., :int(self.sample_rate * round(float(seconds), 1))]
            if state.invalid == "nan":
                audio[0, 0, 0] = np.nan
            elif state.invalid == "overload":
                audio[0, 0, :4] = [-2, 1.25, 0.5, -0.25]
            elif state.invalid == "short":
                audio = audio[:, :, :-1]
            elif state.invalid == "stereo":
                audio = np.repeat(audio, 2, axis=1)
            elif state.invalid == "silent":
                audio.fill(0)
            elif state.invalid in {"faint", "quiet"}:
                # One below and one above the native verification floor.
                audio *= 0.001 if state.invalid == "faint" else 0.01
            return audio

    for name, contents in {
        "mlx": {},
        "mlx.core": {"gpu": "gpu", "default_device": lambda: SimpleNamespace(type=state.device),
                     "metal": SimpleNamespace(is_available=lambda: state.metal),
                     "set_cache_limit": state.cache_limits.append, "concatenate": np.concatenate,
                     "eval": lambda x: state.evaluated.append(x.shape[-1]),
                     "clear_cache": lambda: state.cleared.append(True)},
        "moss_sfx_mlx": {}, "moss_sfx_mlx.pipeline_mlx": {"MossSoundEffectPipeline": Pipeline},
        "huggingface_hub.constants": {"HF_HUB_OFFLINE": True},
        "transformers.utils.hub": {"is_offline_mode": lambda: state.offline},
    }.items():
        module = ModuleType(name)
        module.__spec__ = importlib.machinery.ModuleSpec(name, None)
        module.__dict__.update(contents)
        monkeypatch.setitem(sys.modules, name, module)
    return state


def provider():
    return registry.get_registry().get(PROVIDER)


def test_native_profile_roundtrip(native, api):
    assert api.get("/health").json()["capabilities"]["sfx"]["status"] == "ok"
    models = api.get("/v1/models").json()
    assert models["defaults"]["sfx"] == PROVIDER
    assert [p["id"] for p in models["providers"]] == [PROVIDER]
    assert not native.loads
    response = api.post("/v1/audio/sfx", json={"prompt": "rain", "seconds": 2.76, "seed": 0,
                                              "params": {"inference_steps": 16, "guidance_scale": 5.5}})
    assert response.status_code == 202
    result = wait_for_job(api, response.json()["id"])
    assert result["status"] == "done"
    assert native.calls == [("rain", 2.8, 16, 5.5, 0, 30)]
    execution = api.get("/v1/models").json()["providers"][0]["execution"]
    assert execution["checkpoints"]["revision"] == native.manifest["revision"]
    assert execution["checkpoints"]["verified_files"] == len(native.manifest["files"])
    assert execution["last_generation"] == {
        "status": "succeeded", "text_encoder": ["mlx-gpu"], "dit": ["mlx-gpu"], "vae": ["mlx-gpu"],
    }
    audio = provider().generate(GenerateRequest("door", Capability.SFX, seed=1))
    assert native.calls[-1] == ("door", 3.0, 100, 4.0, 1, 30)
    assert len(native.loads) == 1
    assert audio.duration == 3 and audio.provider_id == PROVIDER
    with wave.open(io.BytesIO(audio.audio), "rb") as wav:
        assert (wav.getnchannels(), wav.getframerate(), wav.getnframes()) == (1, 48000, 144000)
    provider().unload()
    assert provider().info()["execution"] is None
    assert native.cleared == [True]


@pytest.mark.parametrize(("name", "value"), [
    ("PROVIDERS", PROVIDER + ",elevenlabs-sfx"), ("DEVICE", "cpu"), ("MAX_CONCURRENT_JOBS", "2"), ("DEV_STUB", "1"), ("ALLOW_CLOUD_DEFAULT", "1"),
    ("HF_HUB_OFFLINE", "0"), ("TRANSFORMERS_OFFLINE", "0"), ("MOSS_LOCAL_DIR", ""),
])
def test_unsafe_profile_never_loads(native, monkeypatch, name, value):
    reload_settings(monkeypatch, **{name: value})
    assert not provider().available()
    with pytest.raises(RuntimeError, match=name):
        provider().load()
    assert not native.loads


@pytest.mark.parametrize("issue", ["hub", "transformers", "cpu", "no_metal", "weights", "extra_shard", "rate"])
def test_block_load(native, monkeypatch, issue):
    if issue == "hub":
        monkeypatch.setattr(sys.modules["huggingface_hub.constants"], "HF_HUB_OFFLINE", False)
    elif issue == "transformers":
        native.offline = False
    elif issue == "cpu":
        native.device = "cpu"
    elif issue == "no_metal":
        native.metal = False
    elif issue == "rate":
        native.rate = 44100
    elif issue == "extra_shard":
        (native.root / "text_encoder/model-extra.safetensors").write_bytes(b"untrusted")
    else:
        shard = native.root / "mlx/dit.safetensors"
        shard.write_bytes(b"x" * shard.stat().st_size)
    with pytest.raises(RuntimeError):
        provider().load()
    assert not provider().available() and not provider().loaded
    if issue != "rate":
        assert not native.loads


@pytest.mark.parametrize("name", ["text_encoder", "dit", "vae"])
@pytest.mark.parametrize("issue", ["fail_device_at", "skip"])
def test_generation_requires_observed_mlx_components(native, name, issue):
    setattr(native, issue, name)
    with pytest.raises(RuntimeError):
        provider().generate(GenerateRequest("rain", Capability.SFX))
    assert provider().info()["execution"]["last_generation"]["status"] == "failed"


@pytest.mark.parametrize("invalid", ["nan", "short", "stereo", "silent"])
def test_reject_bad_output(native, invalid):
    native.invalid = invalid
    with pytest.raises(RuntimeError):
        provider().generate(GenerateRequest("rain", Capability.SFX))
    assert provider().info()["execution"]["last_generation"]["status"] == "failed"


def test_overloaded_effect_retains_peak_ratios(native):
    native.invalid = "overload"
    result = provider().generate(GenerateRequest("tap", Capability.SFX, seed=7))
    with wave.open(io.BytesIO(result.audio)) as track:
        assert np.frombuffer(track.readframes(4), dtype="<i2").tolist() == [-29203, 18252, 7300, -3650]


def test_faint_effect_uses_silence_diagnostic(native):
    native.invalid = "faint"
    with pytest.raises(SilentOutputError, match="effectively silent"):
        provider().generate(GenerateRequest("tap", Capability.SFX, seed=7))
    assert provider().info()["execution"]["last_generation"]["status"] == "failed"


def test_quiet_effect_still_works(native):
    native.invalid = "quiet"
    result = provider().generate(GenerateRequest("tap", Capability.SFX, seed=7))
    assert result.duration == 3


@pytest.mark.parametrize(("key", "value"), [
    ("seconds", 0.01), ("seconds", 30.1), ("inference_steps", 0), ("inference_steps", 101),
    ("inference_steps", 1.5), ("inference_steps", True), ("guidance_scale", 16),
])
def test_reject_invalid_controls_before_loading(native, api, key, value):
    params = {key: value}
    assert api.post("/v1/audio/sfx", json={"prompt": "rain", "params": params}).status_code == 422
    with pytest.raises(ValueError):
        provider().generate(GenerateRequest("rain", Capability.SFX, params=params))
    assert not native.loads


def test_gateway_native_shortest_clip(native, monkeypatch):
    import httpx
    from fastapi.testclient import TestClient

    from app import gateway, main
    from app.jobs import JobQueue

    monkeypatch.setattr(main, "queue", JobQueue())
    real = httpx.AsyncClient
    transport = httpx.ASGITransport(app=main.app)
    monkeypatch.setattr(gateway.httpx, "AsyncClient", lambda **kw: real(transport=transport, **kw))
    monkeypatch.setattr(gateway, "UPSTREAMS", {"moss": "http://moss:8000"})
    monkeypatch.setattr(gateway, "_LAST_OWNER", {})
    monkeypatch.setattr(gateway, "_REQUIRED_SEEN", {})
    monkeypatch.setattr(gateway, "_CACHE", None)
    monkeypatch.setattr(gateway, "REQUIRED_PROVIDERS", [PROVIDER])
    with TestClient(gateway.app) as client:
        assert client.get("/health/ready").status_code == 200
        response = client.post("/v1/audio/sfx", json={"prompt": "tap", "seconds": 0.1, "seed": 1})
        assert response.status_code == 202
        job = wait_for_job(client, response.json()["id"])
        assert job["status"] == "done" and job["id"].startswith("moss:")
        with wave.open(io.BytesIO(client.get(job["audio_url"]).content)) as wav:
            assert wav.getnframes() == 4800


@pytest.mark.parametrize("seconds", [.1, 3, 6.7, 12, 30])
def test_short_effect_conditions_on_duration_without_shortening_diffusion(native, seconds):
    from app.providers.base import pcm_to_wav

    result = provider().generate(GenerateRequest("rain", Capability.SFX, seconds=seconds, seed=7))
    assert native.calls == [("rain", seconds, 100, 4.0, 7, 30)]
    assert result.duration == pytest.approx(seconds)
    full = _decode(native.latents)[0, 0, :int(seconds * 48000)].astype(np.float32)
    assert result.audio == pcm_to_wav(full, 48000)
    assert native.decoded == [116] + [132] * 13 + [116]
    assert native.evaluated == [96000] * 15
    assert provider().info()["execution"]["last_generation"]["vae"] == ["mlx-gpu"]


@pytest.mark.parametrize("frames", [1, 100, 101, 247, 350])
def test_tiled_decode_with_partial_last_block(native, frames):
    from app.providers.moss_sfx import _decode_tiled

    latents = np.broadcast_to(np.sin(np.arange(frames) * 0.37), (1, 128, frames))
    result = _decode_tiled(_decode, latents)
    np.testing.assert_array_equal(result, _decode(latents))
    assert native.evaluated == [96000] * (frames // 100) + (
        [(frames % 100) * 960] if frames % 100 else [])


def test_dac_aborts_on_gpu_change_inside_tile(native):
    native.fail_tile = 2
    with pytest.raises(RuntimeError, match="GPU"):
        provider().generate(GenerateRequest("rain", Capability.SFX, seconds=9))
    assert len(native.decoded) == 2
    observed = provider().info()["execution"]["last_generation"]
    assert observed["status"] == "failed" and not observed["vae"]


def test_cap_mlx_cache_at_load(native):
    provider().load()
    assert native.cache_limits and max(native.cache_limits) <= 128 * 1024 * 1024


def test_reject_corrupt_halo_before_cropping(native):
    native.invalid = "tile"
    with pytest.raises(RuntimeError, match="tile shape"):
        provider().generate(GenerateRequest("rain", Capability.SFX, seconds=6))
    assert len(native.decoded) == 1
    assert provider().info()["execution"]["last_generation"]["status"] == "failed"
