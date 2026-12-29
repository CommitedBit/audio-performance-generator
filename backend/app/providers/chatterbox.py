"""Chatterbox TTS (Resemble AI) -- the local 'voice' backend.

Zero-shot voice cloning: pass a reference sample and it mimics the speaker,
no fine-tuning. `exaggeration` controls emotional intensity, which is the
feature that makes it interesting versus a flat local TTS.
"""
from __future__ import annotations

import copy
import importlib.util
import logging
import threading
from contextlib import contextmanager, nullcontext

from .. import storage
from ..config import _bool, get_settings
from . import chatterbox_native
from .base import (
    AudioResult,
    Capability,
    GenerateRequest,
    ParamSpec,
    Provider,
    VoiceInfo,
    pcm_to_wav,
)
from .native_levels import native_wav

log = logging.getLogger(__name__)


class ChatterboxProvider(Provider):
    id = "chatterbox"
    name = "Chatterbox (Resemble AI)"
    capability = Capability.VOICE
    # MIT for BOTH code and weights -- confirmed against the repo LICENSE, the
    # HF cardData license field and the PyPI package metadata. No separate
    # weights terms and no gated download, which is rare in this tier: every
    # clearly better-sounding expressive cloning model ships non-commercial
    # weights. That is why this is the default despite not topping the arena.
    license = "MIT (code and weights)"
    requires_gpu = False          # runs on CPU, just slowly
    description = "Expressive English TTS with zero-shot voice cloning from a short reference sample."

    def __init__(self, *, native: bool = False) -> None:
        super().__init__()
        self._voice_lock = threading.RLock()
        self.require_mps = native or _bool("CHATTERBOX_REQUIRE_MPS")
        self._execution: dict | None = None
        if self.require_mps:
            self.requires_gpu = True
            self.description = "English text to speech with the built-in voice on Apple Silicon."

    @contextmanager
    def in_use(self):
        # Wait before the worker's final permission check. The idle sweep
        # never takes this lock.
        with self._voice_lock, super().in_use():
            yield self

    def available(self) -> bool:
        return importlib.util.find_spec("chatterbox") is not None

    def unavailable_reason(self) -> str:
        if self.available():
            return ""
        return "chatterbox-tts is not installed in this image (pip install chatterbox-tts)"

    def load_failure(self) -> str | None:
        failure = super().load_failure()
        # Discovery and health include the failure text. Third-party loaders
        # can embed private checkpoint paths in their exceptions.
        if self.require_mps and failure:
            return "native Chatterbox failed to load"
        return failure

    def info(self) -> dict:
        info = super().info()
        if self.require_mps:
            info["execution"] = copy.deepcopy(self._execution) if self.loaded else None
        return info

    def _load(self):
        if self.require_mps:
            model, self._execution = chatterbox_native.load()
            return model

        from chatterbox.tts import ChatterboxTTS

        device = get_settings().device
        log.info("loading Chatterbox on %s (first run downloads weights)", device)
        return ChatterboxTTS.from_pretrained(device=device)

    def voices(self) -> list[VoiceInfo]:
        # The built-in voice plus every uploaded clone reference.
        out = [VoiceInfo(id="default", name="Chatterbox default", description="Built-in voice")]
        if self.require_mps:
            return out
        for rec in storage.list_voice_references():
            out.append(
                VoiceInfo(id=rec["id"], name=rec.get("name", rec["id"]), description="Cloned", cloned=True)
            )
        return out

    def params(self) -> list[ParamSpec]:
        return [
            ParamSpec("exaggeration", "float", 0.5, 0.0, 2.0, "Emotional intensity; above ~1.0 gets unstable"),
            # In 0.1.7 T3 always doubles the BOS embedding but tts.py only
            # doubles text for positive CFG. Zero yields mismatched batches.
            ParamSpec("cfg_weight", "float", 0.5, 0.01 if self.require_mps else 0.0, 1.0,
                      "Prompt adherence. Lower values sound looser."),
            ParamSpec("temperature", "float", 0.8, 0.05, 2.0, "Sampling randomness"),
        ]

    def generate(self, req: GenerateRequest) -> AudioResult:
        with self._voice_lock:
            return self._generate(req)

    def _generate(self, req: GenerateRequest) -> AudioResult:
        controls = ("exaggeration", "cfg_weight", "temperature")
        if self.require_mps and (req.voice_id not in (None, "default") or req.params.keys() - controls):
            raise ValueError("native Chatterbox accepts only the built-in voice")
        cfg = req.params.get("cfg_weight", 0.5)
        if self.require_mps and (type(cfg) not in (float, int) or not 0.01 <= cfg <= 1):
            raise ValueError("Apple Chatterbox cfg_weight must be between 0.01 and 1")
        model = self.load()

        kwargs: dict = {}
        if req.voice_id and req.voice_id != "default":
            ref = storage.voice_reference_path(req.voice_id)
            if ref is None:
                raise ValueError(f"unknown voice reference: {req.voice_id}")
            kwargs["audio_prompt_path"] = str(ref)

        for key in controls:
            if key in req.params and req.params[key] is not None:
                kwargs[key] = float(req.params[key])

        text = req.prompt.strip()
        if not text:
            raise ValueError("prompt is empty")

        if req.seed is not None:
            import torch

            # Chatterbox takes no seed argument and samples from PyTorch's
            # global generator throughout (T3 torch.multinomial, S3Gen
            # randn/rand); its only Python `random` use is in training-only
            # compute_loss. So seeding the global generator makes the output
            # reproducible. The job runner holds the RNG scope exclusively for
            # a seeded job, so nothing else draws from it between here and the
            # last sample. Seeds CPU and every CUDA device.
            torch.manual_seed(int(req.seed))

        # Chatterbox 0.1.7 replaces self.conds when given a reference, then
        # reuses it for the next built-in request, even across accounts.
        original = getattr(model, "conds", None)
        with chatterbox_native.synthesis(model, self._execution) if self.require_mps else nullcontext():
            try:
                wav = model.generate(text, **kwargs)
            finally:
                if "audio_prompt_path" in kwargs:
                    model.conds = original
            # Validate the watermarked output before marking synthesis successful.
            return self._encode(wav, int(getattr(model, "sr", 24000)))

    def _encode(self, wav, sr: int) -> AudioResult:
        # Chatterbox returns a torch tensor shaped (1, n).
        arr = wav.detach().cpu().numpy() if hasattr(wav, "detach") else wav
        if getattr(arr, "ndim", 1) == 2 and arr.shape[0] == 1:
            arr = arr[0]

        audio = native_wav(arr, sr) if self.require_mps else pcm_to_wav(arr, sr)
        return AudioResult(
            audio=audio,
            sample_rate=sr,
            # Samples are the last axis; len() would count channels if the
            # output were ever multi-channel.
            duration=arr.shape[-1] / sr,
            provider_id=self.id,
        )
