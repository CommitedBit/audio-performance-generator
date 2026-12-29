"""Exercise the English-only, offline Chatterbox worker with tiny local files."""
from __future__ import annotations

import hashlib
import json
import sys
from importlib.machinery import ModuleSpec
from pathlib import Path
from types import ModuleType, SimpleNamespace

import numpy as np
import pytest

from app import storage
from app.providers.base import Capability, GenerateRequest, check_audio_sane, pcm_to_wav
from app.providers.chatterbox import ChatterboxProvider

FILES = ("ve.safetensors", "t3_cfg.safetensors", "s3gen.safetensors", "tokenizer.json", "conds.pt")


def _request(voice_id=None, **params):
    return GenerateRequest(" A short line. ", Capability.VOICE, voice_id=voice_id, params=params)


def test_native_never_lists_or_opens_references(monkeypatch):
    monkeypatch.setenv("CHATTERBOX_REQUIRE_MPS", "1")
    monkeypatch.setattr(storage, "list_voice_references", lambda: pytest.fail("listed references"))
    monkeypatch.setattr(storage, "voice_reference_path", lambda _: pytest.fail("resolved reference"))
    provider = ChatterboxProvider()
    monkeypatch.setattr(provider, "load", lambda: pytest.fail("loaded model for forbidden reference"))
    assert [v.id for v in provider.voices()] == ["default"]
    for req in (
        _request("clone:private"), _request("sample"), _request(audio_prompt_path="sample"),
        _request(reference_audio="sample"), _request(language_id="fr"),
    ):
        with pytest.raises(ValueError, match="built-in"):
            provider.generate(req)


def _tensor(device="mps"):
    return SimpleNamespace(device=SimpleNamespace(type=device))


@pytest.fixture
def model(monkeypatch):
    calls = []
    t3 = SimpleNamespace(parameters=lambda: [_tensor()], output="mps", inference=lambda: _tensor(t3.output))
    s3gen = SimpleNamespace(parameters=lambda: [_tensor()], output="mps", inference=lambda: (_tensor(s3gen.output), None))

    def generate(text, **kwargs):
        calls.append(("generate", text, kwargs))
        t3.inference()
        s3gen.inference()
        # Perth watermarking receives CPU audio after synthesis.
        return model.samples

    model = SimpleNamespace(
        device="mps", sr=24000, conds=object(), t3=t3, s3gen=s3gen, generate=generate,
        ve=SimpleNamespace(parameters=lambda: [_tensor()]), calls=calls,
        samples=np.array([[0.0, 0.4, -0.4, 0.0]], dtype=np.float32),
    )

    class ChatterboxTTS:
        @classmethod
        def from_local(cls, ckpt_dir, device):
            calls.append(("local", ckpt_dir, device))
            return model

        @classmethod
        def from_pretrained(cls, device):
            calls.append(("pretrained", device))
            return model

    for name, attributes in {
        "chatterbox": {},
        "chatterbox.tts": {"ChatterboxTTS": ChatterboxTTS},
        "huggingface_hub.constants": {"HF_HUB_OFFLINE": True},
        "transformers.utils.hub": {"is_offline_mode": lambda: True},
    }.items():
        module = ModuleType(name)
        module.__spec__ = ModuleSpec(name, None)
        module.__dict__.update(attributes)
        monkeypatch.setitem(sys.modules, name, module)
    return model


def test_cuda_still_uses_pretrained_and_references(monkeypatch, model, tmp_path):
    monkeypatch.delenv("CHATTERBOX_REQUIRE_MPS", raising=False)
    monkeypatch.setenv("DEVICE", "cuda")
    reference = tmp_path / "sample.wav"
    monkeypatch.setattr(storage, "voice_reference_path", lambda _: reference)
    provider = ChatterboxProvider()
    provider.generate(_request("sample"))
    assert model.calls == [
        ("pretrained", "cuda"), ("generate", "A short line.", {"audio_prompt_path": str(reference)}),
    ]
    assert not provider.requires_gpu
    assert "execution" not in provider.info()


@pytest.fixture
def native(tmp_path, monkeypatch, fake_torch, model):
    from app.providers import chatterbox_native

    directory = tmp_path / "checkpoints"
    directory.mkdir()
    for name, value in {
        "CHATTERBOX_REQUIRE_MPS": "1", "CHATTERBOX_LOCAL_DIR": str(directory),
        "DEVICE": "mps", "MAX_CONCURRENT_JOBS": "1", "PROVIDERS": "chatterbox",
        "DEV_STUB": "0", "ALLOW_CLOUD_DEFAULT": "0", "PYTORCH_ENABLE_MPS_FALLBACK": "0",
        "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1",
    }.items():
        monkeypatch.setenv(name, value)
    fake_torch.backends = SimpleNamespace(mps=SimpleNamespace(is_available=lambda: True))
    monkeypatch.setattr(chatterbox_native, "version", lambda name: "0.1.7")
    files = []
    for name in FILES:
        payload = name.encode()
        (directory / name).write_bytes(payload)
        files.append({"path": name, "bytes": len(payload), "sha256": hashlib.sha256(payload).hexdigest(),
                      "git_blob_sha1": None})
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({
        "repository": "ResembleAI/chatterbox", "revision": "a" * 40, "public": True, "gated": False,
        "files": files, "total_bytes": sum(entry["bytes"] for entry in files),
    }))
    monkeypatch.setattr(chatterbox_native, "_MANIFEST_PATH", manifest)
    return ChatterboxProvider()


@pytest.mark.parametrize("peak", [0.05, 0.9, 1.0, 1.0001, 2.0])
def test_native_speech_preserves_safe_samples_and_scales_only_overload(native, model, peak):
    shape = np.array([1, -0.75, 0.5, -0.25], dtype=np.float32)
    model.samples = (shape * peak)[None, :]
    result = native.generate(_request())
    expected_peak = 10 ** (-1 / 20) if peak > 1 else peak
    assert result.audio == pcm_to_wav(shape * expected_peak, 24000)
    assert result.duration == 4 / 24000


@pytest.mark.parametrize("invalid", [np.nan, np.inf, -np.inf])
def test_native_speech_rejects_nonfinite_samples_before_success(native, model, invalid):
    model.samples[0, 1] = invalid
    with pytest.raises(RuntimeError, match="non-finite"):
        native.generate(_request())
    assert native.info()["execution"]["last_generation"]["status"] == "failed"


@pytest.mark.parametrize("samples", [np.array([1, -1, 0.5], dtype=np.float16),
                                     np.array([30000, -32768, 17000], dtype=np.int16)])
def test_native_speech_keeps_full_scale_polarity_and_integer_pcm(native, model, samples):
    model.samples = samples[None, :]
    expected = samples.astype(np.float32) if samples.dtype == np.float16 else samples
    assert native.generate(_request()).audio == pcm_to_wav(expected, 24000)


def test_cuda_speech_keeps_existing_encoding(monkeypatch, model):
    monkeypatch.delenv("CHATTERBOX_REQUIRE_MPS", raising=False)
    monkeypatch.setenv("DEVICE", "cuda")
    model.samples *= 4
    expected = pcm_to_wav(model.samples, 24000)
    assert ChatterboxProvider().generate(_request()).audio == expected


def test_local_builtin_only_and_generation_evidence(native, tmp_path, model):
    assert native.requires_gpu and native.info()["execution"] is None
    native.load()
    assert native.info()["execution"]["last_generation"] is None
    result = native.generate(_request("default", temperature=0.7))
    check_audio_sane(result.audio)
    assert result.sample_rate == 24000
    assert model.calls == [("local", tmp_path / "checkpoints", "mps"), ("generate", "A short line.", {"temperature": 0.7})]
    info = native.info()
    assert str(tmp_path) not in json.dumps(info)
    proof = info["execution"]
    assert proof["requested_device"] == "mps"
    assert proof["parameter_devices"] == {"t3": ["mps"], "s3gen": ["mps"], "ve": ["mps"]}
    assert proof["checkpoints"]["verified_files"] == 5
    assert proof["last_generation"] == {"status": "succeeded", "t3": "mps", "s3gen": "mps"}
    proof["last_generation"]["status"] = "changed"
    assert native.info()["execution"]["last_generation"]["status"] == "succeeded"
    native.unload()
    assert native.info()["execution"] is None


@pytest.mark.parametrize(("name", "value"), [
    ("DEVICE", "cpu"), ("DEVICE", "cuda"), ("DEVICE", "auto"), ("MAX_CONCURRENT_JOBS", "2"),
    ("PROVIDERS", "auto"), ("DEV_STUB", "1"), ("ALLOW_CLOUD_DEFAULT", "1"),
    ("PYTORCH_ENABLE_MPS_FALLBACK", "1"), ("PYTORCH_ENABLE_MPS_FALLBACK", "false"),
    ("HF_HUB_OFFLINE", "0"), ("TRANSFORMERS_OFFLINE", "0"), ("CHATTERBOX_LOCAL_DIR", ""),
])
def test_native_rejects_unsafe_environment(native, model, monkeypatch, name, value):
    monkeypatch.setenv(name, value)
    with pytest.raises(RuntimeError, match=name):
        native.load()
    assert not model.calls


@pytest.mark.parametrize("reason", ["offline_hf", "offline_transformers", "mps", "version"])
def test_native_rejects_unsafe_runtime(native, model, monkeypatch, fake_torch, reason):
    from app.providers import chatterbox_native

    if reason == "offline_hf":
        monkeypatch.setattr(sys.modules["huggingface_hub.constants"], "HF_HUB_OFFLINE", False)
    elif reason == "offline_transformers":
        monkeypatch.setattr(sys.modules["transformers.utils.hub"], "is_offline_mode", lambda: False)
    elif reason == "mps":
        fake_torch.backends.mps.is_available = lambda: False
    else:
        monkeypatch.setattr(chatterbox_native, "version", lambda name: "0.1.6")
    with pytest.raises(RuntimeError, match="offline|MPS|0.1.7"):
        native.load()
    assert not model.calls


@pytest.mark.parametrize("name", FILES)
def test_native_validates_every_file_before_loading(native, model, tmp_path, name):
    (tmp_path / "checkpoints" / name).write_bytes(b"?" * len(name))
    with pytest.raises(RuntimeError, match="hash mismatch"):
        native.load()
    assert not model.calls


@pytest.mark.parametrize("component", ["t3", "s3gen", "ve", "device", "conds"])
def test_native_rejects_partial_or_unconditioned_model(native, model, component):
    if component == "device":
        model.device = "cpu"
    elif component == "conds":
        model.conds = None
    else:
        getattr(model, component).parameters = lambda: [_tensor(), _tensor("cpu")]
    with pytest.raises(RuntimeError, match="MPS|built-in"):
        native.load()
    assert not native.loaded


@pytest.mark.parametrize("component", ["t3", "s3gen", "skipped", "moved"])
def test_native_rechecks_warm_model_and_observes_both_inferences(native, model, component):
    original = model.t3.inference, model.s3gen.inference
    native.generate(_request())
    assert (model.t3.inference, model.s3gen.inference) == original
    if component == "skipped":
        model.generate = lambda text: np.zeros((1, 4))
    elif component == "moved":
        model.t3.parameters = lambda: [_tensor("cpu")]
    else:
        # Move the returned tensor off MPS without changing the parameter devices.
        getattr(model, component).output = "cpu"
    with pytest.raises(RuntimeError, match="MPS"):
        native.generate(_request())
    assert native.info()["execution"]["last_generation"]["status"] == "failed"
    assert (model.t3.inference, model.s3gen.inference) == original


def test_failed_native_load_keeps_paths_out_of_discovery_and_health(native, tmp_path, monkeypatch):
    def fail(*args, **kwargs):
        raise OSError(f"private checkpoint at {tmp_path}")

    monkeypatch.setattr(sys.modules["chatterbox.tts"].ChatterboxTTS, "from_local", fail)
    with pytest.raises((OSError, RuntimeError)):
        native.load()
    assert not native.available()
    assert str(tmp_path) not in native.unavailable_reason()
    assert str(tmp_path) not in json.dumps(native.info())


def test_native_restores_class_method_lookup_even_when_decoder_raises(native, model):
    class Decoder:
        def parameters(self):
            return [_tensor()]

        def inference(self):
            raise RuntimeError("interrupted decoder")

    model.s3gen = Decoder()

    def decode(text):
        model.t3.inference()
        model.s3gen.inference()

    model.generate = decode
    with pytest.raises(RuntimeError, match="interrupted decoder"):
        native.generate(_request())
    assert "inference" not in vars(model.s3gen)
    assert native.info()["execution"]["last_generation"] == {"status": "failed", "t3": "mps"}


def test_native_manifest_and_profile_match_pinned_english_loader():
    root = Path(__file__).resolve().parents[2]
    manifest = json.loads((root / "backend/app/providers/chatterbox_native_weights.json").read_text())
    assert manifest["repository"] == "ResembleAI/chatterbox"
    assert manifest["revision"] == "5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18"
    assert sorted(f["path"] for f in manifest["files"]) == sorted(FILES)
    assert sum(f["bytes"] for f in manifest["files"]) == manifest["total_bytes"]
    profile = (root / "profiles/native-chatterbox.env").read_text()
    for setting in ("CHATTERBOX_REQUIRE_MPS=1", "PROVIDERS=chatterbox", "REQUIRED_PROVIDERS=chatterbox",
                    "DEV_STUB=0", "ALLOW_CLOUD_DEFAULT=0", "DEVICE=mps", "MAX_CONCURRENT_JOBS=1",
                    "HF_HUB_OFFLINE=1", "TRANSFORMERS_OFFLINE=1", "PYTORCH_ENABLE_MPS_FALLBACK=0"):
        assert setting in profile.splitlines()


def test_zero_cfg_is_not_advertised_or_loaded_on_mac(native, model):
    provider = ChatterboxProvider()
    control = next(spec for spec in provider.params() if spec.name == "cfg_weight")
    assert control.minimum == .01
    with pytest.raises(ValueError, match="cfg_weight"):
        provider.generate(_request(cfg_weight=0))
    assert not model.calls
