"""Single-use ACE-Step 1.5 Turbo decoder for the offline Apple Silicon studio."""
from __future__ import annotations

import copy
import math
import os
from importlib.util import find_spec
from pathlib import Path

from ..config import get_settings
from .base import AudioResult, Capability, GenerateRequest, ParamSpec, Provider, check_audio_sane
from .native_files import verify_files
from .native_levels import native_wav

_MANIFEST = Path(__file__).with_name("acestep_native_weights.json")
_REQUIRED = {
    "ACESTEP_REQUIRE_MLX": "1", "ACESTEP_MODEL": "acestep-v15-turbo",
    "ACESTEP_LM_MODEL": "none", "ACESTEP_BACKEND": "mlx-staged", "DEVICE": "mps",
    "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1",
}


def _require_gpu():
    import mlx.core as mx

    if not mx.metal.is_available() or mx.default_device().type != mx.gpu:
        raise RuntimeError("ACE-Step requires the MLX Metal GPU")
    return mx


class _Loaded:
    def __init__(self, audio, checkpoints):
        self.audio = audio
        self.checkpoints = checkpoints
        self.stage = None
        # Observe the actual embedding, velocity and waveform calls. Do not
        # retain a reference to Qwen after the one forward pass, or the staged
        # decoder cannot reclaim its memory before the first diffusion step.
        audio.text.forward = self._observe("text_encoder", audio.text.forward)
        audio.velocity = self._observe("dit", audio.velocity)
        audio.vae.decode = self._observe("vae", audio.vae.decode)

    def _observe(self, key, run):
        target = [run]

        def wrapper(*args, **kwargs):
            mx = _require_gpu()
            if key == "dit" and self.audio.text is not None:
                raise RuntimeError("ACE-Step did not release the text model")
            if key == "vae" and self.audio.w:
                raise RuntimeError("ACE-Step did not release the diffusion model")
            call = target[0] if key == "dit" else target.pop()
            result = call(*args, **kwargs)
            _require_gpu()
            self.stage[key] = ["mlx-gpu"]
            if key == "dit":
                self.stage["steps"] += 1
            if key != "dit" or self.stage["steps"] in (1, 8):
                self.stage["active_bytes"][key] = mx.get_active_memory()
                print("ACE-Step", key, self.stage["steps"], "peak bytes", mx.get_peak_memory(), flush=True)
            return result

        return wrapper


class AceMlxProvider(Provider):
    id = "acestep"
    name = "ACE-Step 1.5 Turbo (MLX)"
    capability = Capability.MUSIC
    license = "Apache-2.0 code, MIT weights"
    description = "Original instrumental, 5 to 30 seconds in stereo using the Apple GPU."

    def available(self) -> bool:
        return not self.unavailable_reason()

    def unavailable_reason(self) -> str:
        settings = get_settings()
        if not _REQUIRED.items() <= os.environ.items():
            return "ACE-Step MLX requires the dedicated offline profile"
        if (settings.providers.strip() != self.id or settings.device != "mps" or settings.dev_stub
                or settings.allow_cloud_default or settings.max_concurrent_jobs != 1):
            return "ACE-Step MLX requires one local worker and no cloud or stub providers"
        root = Path(os.environ.get("ACESTEP_PROJECT_ROOT", ""))
        if not root.is_absolute() or not (root / "checkpoints/acestep-v15-turbo").is_dir():
            return "ACE-Step MLX requires a local checkpoint directory"
        if any(find_spec(pkg) is None for pkg in ("acemusic", "mlx", "transformers")):
            return "Incomplete ACE-Step MLX runtime"
        return ""

    def _load(self) -> _Loaded:
        if issue := self.unavailable_reason():
            raise RuntimeError(issue)
        mx = _require_gpu()
        mx.set_cache_limit(128 * 1024 * 1024)
        root = Path(os.environ["ACESTEP_PROJECT_ROOT"]) / "checkpoints"
        checkpoints = verify_files(root, _MANIFEST)
        from acemusic.backend.step15.mlx import Audio

        audio = Audio(root, "turbo", staged=True)
        _require_gpu()
        if not audio.staged or audio.params != dict(num_inference_steps=8, guidance_scale=1.0, shift=3.0):
            raise RuntimeError("unexpected ACE-Step sampling recipe")
        return _Loaded(audio, checkpoints)

    def info(self) -> dict:
        info = super().info()
        loaded = self._model
        info["execution"] = copy.deepcopy({
            "requested_device": "mps", "mlx_default_device": "gpu", "backend": "mlx-staged",
            "checkpoints": loaded.checkpoints, "last_generation": loaded.stage,
        }) if loaded else None
        return info

    def params(self) -> list[ParamSpec]:
        return [ParamSpec("seconds", "float", 10.0, 5.0, 30.0, "Instrumental length in seconds")]

    def generate(self, req: GenerateRequest) -> AudioResult:
        import numpy as np

        if (req.capability != self.capability or not req.prompt.strip() or len(req.prompt) > 800
                or type(req.seconds) not in (int, float) or not 5 <= req.seconds <= 30
                or type(req.seed) is not int or not 0 <= req.seed < 2**31
                or not req.params.items() <= {"inference_steps": 8, "guidance_scale": 1.0}.items()):
            raise ValueError("expected a seeded 5 to 30 second instrumental")
        loaded = self.load()
        if loaded.stage is not None:
            raise RuntimeError("the staged ACE-Step decoder is single-use")
        # The unplanned Turbo model can finish several seconds before its
        # conditioning length. Render through the cut, then fade only the edge.
        frames = round(req.seconds * 48000)
        seconds = frames / 48000
        source_seconds = math.ceil(req.seconds) + 10
        stage = loaded.stage = {"status": "failed", "steps": 0, "active_bytes": {},
                                "source_seconds": source_seconds, "output_seconds": seconds}
        data = {"think": False, "lyrics": "[Instrumental]",
                "metadata": {"duration": source_seconds, "caption": req.prompt.strip(), "language": "unknown"}}
        _require_gpu()
        pcm = loaded.audio.offline(data, req.seed, None)
        _require_gpu()
        if (stage["steps"] != 8 or any(stage.get(name) != ["mlx-gpu"] for name in ("text_encoder", "dit", "vae"))
                or pcm.shape != (source_seconds * 48000, 2) or not np.isfinite(pcm).all()):
            raise RuntimeError("ACE-Step did not produce a complete native stereo take")
        take = pcm[:frames].astype(np.float32, copy=True)
        take[:240] *= np.linspace(0, 1, 240, dtype=np.float32)[:, None]
        take[-9600:] *= np.cos(np.linspace(0, np.pi / 2, 9600))[:, None] ** 2
        wav = native_wav(take.T, 48000)
        check_audio_sane(wav)
        stage["status"] = "succeeded"
        return AudioResult(wav, 48000, float(seconds), self.id)
