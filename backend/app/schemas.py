"""Request/response models for the HTTP API."""
from __future__ import annotations

import math
import os
from typing import Any, Literal

from fastapi import HTTPException
from pydantic import BaseModel, Field, model_validator


def _nonfinite(value: Any) -> bool:
    # Walk nested params without adding Python stack frames per container.
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
        elif isinstance(item, float) and not math.isfinite(item):
            return True
    return False


class GenerateBody(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=5000, description="Text to speak, or a description of the audio")
    provider: str | None = Field(None, description="Provider id; omitted means the server's default for this capability")
    voice_id: str | None = None
    # Keep the alias long enough to reject a clone sent to a non-speech route.
    voice: str | None = Field(None, exclude=True)
    # No global upper bound: providers advertise their own (ACE-Step 600 s,
    # Stable Audio 3 medium 380 s, ElevenLabs SFX 22 s) and the model service
    # validates against the resolved provider's `seconds` param. A single cap
    # here was wrong both ways -- it rejected lengths providers support and
    # accepted lengths they do not.
    seconds: float | None = Field(
        None, gt=0, allow_inf_nan=False,
        description="Clip length; must fit the provider's advertised range. Ignored by providers that take no duration.",
    )
    seed: int | None = None
    params: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="before")
    @classmethod
    def _finite_numbers(cls, data: Any) -> Any:
        # JSON exponents like 1e999 can decode to infinity. Neither forwarding
        # the body nor serializing a validation error containing it is safe.
        if _nonfinite(data):
            raise HTTPException(422, "Generation numbers must be finite")
        if isinstance(data, dict) and isinstance(data.get("seconds"), bool):
            raise HTTPException(422, "seconds must be a number")
        # Native workers require numeric JSON controls. Check before Pydantic
        # turns a boolean seed into an integer or a quoted length into a float.
        if isinstance(data, dict) and "STORY_NATIVE_ROOT" in os.environ:
            if data.get("seed") is not None and type(data["seed"]) is not int:
                raise HTTPException(422, "Native seed must be an integer")
            if data.get("seconds") is not None and type(data["seconds"]) not in (int, float):
                raise HTTPException(422, "Native seconds must be a number")
        return data


class SpeechBody(GenerateBody):
    """OpenAI-ish shape so existing TTS clients mostly work unchanged.

    Either `prompt` or its OpenAI alias `input` must carry the text, so `prompt`
    is overridden as optional here -- inheriting it as required meant a plain
    {"input": ..., "voice": ...} request failed validation before the alias was
    ever consulted.
    """
    prompt: str | None = Field(None, max_length=5000, description="Text to speak")
    voice: str | None = Field(None, description="Alias for voice_id, for OpenAI compatibility")
    input: str | None = Field(None, max_length=5000, description="Alias for prompt, for OpenAI compatibility")

    def _first_text(self) -> str:
        """The first of `input` / `prompt` with real content.

        Whitespace does not count, so a blank `input` sent alongside a real
        `prompt` falls through to the prompt instead of shadowing it. The
        OpenAI alias wins only when both carry text. Validation and resolution
        both use this, so they cannot disagree.
        """
        for value in (self.input, self.prompt):
            if value and value.strip():
                return value
        return ""

    @model_validator(mode="after")
    def _require_text(self) -> SpeechBody:
        if not self._first_text():
            raise ValueError("either prompt or input must contain text")
        return self

    def resolved_prompt(self) -> str:
        return self._first_text()

    def resolved_voice(self) -> str | None:
        return self.voice or self.voice_id

    def project_voice(self) -> str | None:
        # OpenAI clients may leave voice_id at its default alongside voice.
        # Never let the alias silently hide a specific request, even at the
        # gateway where only the resolved field goes on to the worker.
        if self.voice and self.voice_id and self.voice_id not in ("default", self.voice):
            raise ValueError("conflicting voices")
        return self.resolved_voice()


class JobRef(BaseModel):
    id: str
    kind: str
    status: str
    audio_url: str | None = None


class VoiceRef(BaseModel):
    id: str
    name: str
    bytes: int
    created_at: float


class CapabilityHealth(BaseModel):
    # ok: a local model can serve it; cloud: only a cloud provider; stub: only
    # a placeholder (dev); down: nothing.
    status: Literal["ok", "cloud", "stub", "down"]
    available: list[str]


class RequiredHealth(BaseModel):
    status: Literal["ok", "unavailable", "missing"]
    reason: str = ""


class HealthResponse(BaseModel):
    """Liveness plus detail. Always HTTP 200: readiness is /health/ready."""
    status: Literal["ok", "stub", "degraded", "down"]
    version: str                                       # app.__version__ of the answering service
    device: str
    providers_available: int
    providers_total: int
    capabilities: dict[str, CapabilityHealth]
    gpu: dict[str, Any] | None = None
    jobs: dict[str, Any] | None = None                 # model services only
    upstreams: dict[str, str] | None = None            # gateway only
    required: dict[str, RequiredHealth] | None = None  # gateway only
