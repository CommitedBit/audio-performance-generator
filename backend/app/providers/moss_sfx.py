"""Explicitly selected, offline MOSS-SoundEffect v2.0 on Apple Silicon."""
from __future__ import annotations

import copy
import importlib.util
import os
import secrets
from pathlib import Path

from ..config import get_settings
from .base import AudioResult, Capability, GenerateRequest, ParamSpec, Provider, check_audio_sane
from .native_files import verify_files
from .native_levels import native_wav

_MANIFEST = Path(__file__).with_name("moss_native_weights.json")


def _require_gpu() -> None:
    import mlx.core as mx

    if not mx.metal.is_available() or mx.default_device().type != mx.gpu:
        raise RuntimeError("MOSS requires Metal and MLX's default GPU device")


def _preflight() -> None:
    import mlx.core as mx
    from huggingface_hub.constants import HF_HUB_OFFLINE
    from transformers.utils.hub import is_offline_mode

    # Both libraries cache offline mode at import. Environment changes made
    # after boot cannot reliably disable downloads by the tokenizer.
    if not HF_HUB_OFFLINE or not is_offline_mode():
        raise RuntimeError("MOSS requires effective HF/Transformers offline mode; restart the worker")
    _require_gpu()
    # Keep the dedicated worker from retaining the DiT's free buffers through decode.
    mx.set_cache_limit(128 * 1024 * 1024)


def _decode_tiled(decode, z):
    import mlx.core as mx

    # The pinned 48 kHz DAC has a 960-sample hop. Its 7-tap convolutions
    # and residual blocks (dilations 1, 3, 9) reach at most ten latent
    # frames either way across strides 8, 5, 4, 3, 2. Decode with spare
    # context, retaining exactly the core so no crossfade changes the signal.
    hop, core, halo = 960, 100, 16
    frames = z.shape[-1]
    pieces = []
    for start in range(0, frames, core):
        end = min(start + core, frames)
        left, right = max(0, start - halo), min(frames, end + halo)
        _require_gpu()
        tile = decode(z[..., left:right])
        if tile.shape != (1, 1, (right - left) * hop):
            raise RuntimeError("MOSS DAC returned an unexpected tile shape")
        piece = tile[..., (start - left) * hop:(end - left) * hop]
        # MLX is lazy. Without this barrier, every tile's activation graph
        # survives until the pipeline evaluates the final waveform.
        mx.eval(piece)
        _require_gpu()
        pieces.append(piece)
    return mx.concatenate(pieces, axis=-1)


class _Loaded:
    def __init__(self, pipe, checkpoints):
        self.pipe = pipe
        self.checkpoints = checkpoints
        self.last_generation = None
        # The pinned prompter keeps its own reference to the encoder. Guard
        # the actual call sites, including the separate codec decode method.
        engine = pipe.engine
        engine.prompter.text_encoder = self._observe("text_encoder", engine.prompter.text_encoder)
        engine.dit = self._observe("dit", engine.dit)
        engine.vae.decode = self._observe("vae", engine.vae.decode)

    def _observe(self, component, run):
        def guarded(*args, **kwargs):
            _require_gpu()
            result = _decode_tiled(run, *args, **kwargs) if component == "vae" else run(*args, **kwargs)
            _require_gpu()
            self.last_generation[component] = ["mlx-gpu"]
            return result

        return guarded


class MossSfxProvider(Provider):
    id = "moss-sfx-mlx"
    name = "MOSS SoundEffect v2.0 (MLX)"
    capability = Capability.SFX
    license = "Apache-2.0"
    description = "Local Apple GPU sound effects and ambience. 48 kHz mono, up to 30 seconds."

    def available(self) -> bool:
        return not self.unavailable_reason()

    def unavailable_reason(self) -> str:
        settings = get_settings()
        if os.getenv("MOSS_REQUIRE_MLX") != "1" or settings.providers.strip() != self.id:
            return f"MOSS requires MOSS_REQUIRE_MLX=1 and PROVIDERS={self.id}"
        if settings.device != "mps" or os.getenv("DEVICE") != "mps" or settings.max_concurrent_jobs != 1:
            return "MOSS requires DEVICE=mps and MAX_CONCURRENT_JOBS=1"
        if settings.dev_stub or settings.allow_cloud_default:
            return "MOSS requires DEV_STUB=0 and ALLOW_CLOUD_DEFAULT=0"
        if os.getenv("HF_HUB_OFFLINE") != "1" or os.getenv("TRANSFORMERS_OFFLINE") != "1":
            return "MOSS requires HF_HUB_OFFLINE=1 and TRANSFORMERS_OFFLINE=1"
        directory = os.getenv("MOSS_LOCAL_DIR")
        if not directory or not (Path(directory) / "model_index.json").is_file():
            return "MOSS_LOCAL_DIR must point to the local MOSS checkpoint"
        for package in ("mlx", "moss_sfx_mlx"):
            if importlib.util.find_spec(package) is None:
                return f"MOSS requires {package} in the native environment"
        return ""

    def _load(self) -> _Loaded:
        if problem := self.unavailable_reason():
            raise RuntimeError(problem)
        _preflight()
        root = Path(os.environ["MOSS_LOCAL_DIR"])
        checkpoints = verify_files(root, _MANIFEST)
        from moss_sfx_mlx.pipeline_mlx import MossSoundEffectPipeline

        # Passing model_dir explicitly bypasses upstream's Hub snapshot path.
        pipe = MossSoundEffectPipeline.from_pretrained(model_dir=root)
        _require_gpu()
        if pipe.sample_rate != 48000:
            raise RuntimeError("MOSS requires the 48 kHz checkpoint")
        return _Loaded(pipe, checkpoints)

    def unload(self) -> None:
        if self.loaded:
            import mlx.core as mx

            super().unload()
            mx.clear_cache()

    def info(self) -> dict:
        info = super().info()
        loaded = self._model
        info["execution"] = copy.deepcopy({
            "requested_device": "mps", "mlx_default_device": "gpu",
            "checkpoints": loaded.checkpoints, "last_generation": loaded.last_generation,
        }) if loaded else None
        return info

    def params(self) -> list[ParamSpec]:
        return [
            ParamSpec("seconds", "float", 3.0, 0.1, 30.0, "Clip length, rounded to tenths of a second"),
            ParamSpec("inference_steps", "int", 100, 1, 100, "Denoising steps"),
            ParamSpec("guidance_scale", "float", 4.0, 1.0, 15.0, "Prompt adherence"),
        ]

    def generate(self, req: GenerateRequest) -> AudioResult:
        import numpy as np

        prompt = req.prompt.strip()
        if not prompt:
            raise ValueError("prompt is empty")
        # Direct native probes bypass the API's control validation.
        controls = {}
        for spec in self.params():
            value = req.params.get(spec.name, spec.default)
            if spec.name == "seconds" and req.seconds is not None:
                value = req.seconds
            if (type(value) not in (float, int) or not spec.minimum <= value <= spec.maximum
                    or (spec.type == "int" and int(value) != value)):
                raise ValueError(f"invalid {spec.name} for MOSS")
            controls[spec.name] = value
        seconds = round(float(controls["seconds"]), 1)
        steps = int(controls["inference_steps"])
        guidance = float(controls["guidance_scale"])
        seed = req.seed if req.seed is not None else secrets.randbits(32)

        loaded = self.load()
        pipe = loaded.pipe
        observed = loaded.last_generation = {"status": "running", "text_encoder": [], "dit": [], "vae": []}
        try:
            if problem := self.unavailable_reason():
                raise RuntimeError(problem)
            _preflight()
            # Shortening the latent sequence for an isolated knock can yield
            # silence or a distorted rumble. Keep the model's 30-second context
            # and let the pinned pipeline crop after memory-bounded DAC decode.
            audio = pipe(prompt=prompt, seconds=seconds, num_inference_steps=steps, cfg_scale=guidance,
                         seed=seed, max_inference_seconds=30)
            _require_gpu()
            if not all(observed[name] for name in ("text_encoder", "dit", "vae")):
                raise RuntimeError("MOSS could not verify all MLX synthesis components")
            rate = pipe.sample_rate
            if audio.shape != (1, 1, int(rate * seconds)):
                raise RuntimeError("MOSS returned unexpected channels or duration")
            mono = np.array(audio[0, 0], dtype=np.float32)
            wav = native_wav(mono, rate)
            # Keep near-silent effects below the native smoke test's signal
            # floor out of the project. Preserve the typed silence diagnostic.
            check_audio_sane(wav, rms_floor=1e-3)
            observed["status"] = "succeeded"
            return AudioResult(audio=wav, sample_rate=rate, duration=len(mono) / rate, provider_id=self.id)
        except Exception:
            observed["status"] = "failed"
            raise
